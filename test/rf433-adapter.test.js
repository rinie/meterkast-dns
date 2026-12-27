import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import rf433Adapter, {
  normalizeRfAddress,
  rfAddress,
  eventMatches,
  pollRfBoard,
  resolveLocalUrl,
  discoverRf,
  unclaimedRfButtons,
} from "../src/adapters/rf433-adapter.js";
import { flattenRemotes } from "../src/core/playlist.js";
import { flattenDisplayFields, loadDisplayFields } from "../src/core/display-fields.js";

// Event shapes as served by a pulsetape board, with made-up ids.
const kakuOn = { seq: 1, ageMs: 3000, repeats: 5, proto: "kaku", id: "C", unit: 3, cmd: "on" };
const newKakuOn = { seq: 2, ageMs: 2000, repeats: 4, proto: "newkaku", id: "0139FA2", unit: 3, cmd: "on" };
const groupOff = { seq: 3, ageMs: 1000, repeats: 4, proto: "newkaku", id: "0139FA2", group: true, cmd: "off" };
const sonoff = { seq: 4, ageMs: 500, repeats: 3, proto: "ev1527", id: "0A1B2", data: 1 };

// A board that honours `since` the way the firmware does.
async function withBoard(board, run) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (board.down) return void res.writeHead(500).end();
    const seq = board.events.at(-1)?.seq ?? 0;
    const asked = Number(url.searchParams.get("since"));
    const since = asked > seq ? 0 : asked;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ boot: board.boot, seq, events: board.events.filter((event) => event.seq > since) }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("rf addresses: every protocol, and hand-written variants of the same button", () => {
  assert.equal(rfAddress(kakuOn), "kaku:C:3");
  assert.equal(rfAddress(newKakuOn), "newkaku:0139FA2:3");
  assert.equal(rfAddress(groupOff), "newkaku:0139FA2:all");
  assert.equal(rfAddress(sonoff), "ev1527:0A1B2:1");
  assert.equal(normalizeRfAddress("NewKaku:0x139fa2:3"), "newkaku:0139FA2:3");
  assert.equal(normalizeRfAddress("kaku:c:3"), "kaku:C:3");
});

test("a group command matches every unit of its own transmitter only", () => {
  assert.equal(eventMatches(groupOff, "newkaku:0139FA2:1"), true);
  assert.equal(eventMatches(groupOff, "newkaku:0139FA2:all"), true);
  assert.equal(eventMatches(groupOff, "newkaku:1111111:1"), false);
  assert.equal(eventMatches(newKakuOn, "newkaku:0139FA2:1"), false);
  assert.equal(eventMatches(newKakuOn, "newkaku:0139FA2:all"), false);
});

test("rf433Adapter yields the last known commands, then new presses", async () => {
  const board = { boot: "A", events: [kakuOn, newKakuOn, groupOff, sonoff] };
  const records = {
    lamp: { transport: "rf433", address: "newkaku:0139FA2:3" },
    button: { transport: "rf433", address: "ev1527:0A1B2:1" },
    other: { transport: "dns", address: "x" },
  };
  await withBoard(board, async (url) => {
    const readings = rf433Adapter(records, { boardUrls: [url], intervalMs: 5 });
    const first = (await readings.next()).value;
    assert.equal(first.name, "lamp");
    assert.equal(first.address, "newkaku:0139FA2:3");
    assert.equal(first.meta.on, true);
    assert.ok(Math.abs(Date.now() - 2000 - Date.parse(first.meta.heardAt)) < 1000);

    const second = (await readings.next()).value;
    assert.deepEqual([second.name, second.meta.command, second.meta.on, second.meta.group], ["lamp", "off", false, true]);

    const third = (await readings.next()).value;
    assert.deepEqual([third.name, third.meta.data, "on" in third.meta], ["button", 1, false]);

    board.events.push({ ...newKakuOn, seq: 5, cmd: "dim", level: 10 });
    const fourth = (await readings.next()).value;
    assert.deepEqual([fourth.name, fourth.meta.on, fourth.meta.level], ["lamp", true, 10]);
    await readings.return();
  });
});

test("rf433Adapter without a board: silent when nothing is configured, clear when something is", async () => {
  assert.equal((await rf433Adapter({ other: { transport: "dns" } }).next()).done, true);
  await assert.rejects(rf433Adapter({ lamp: { transport: "rf433", address: "kaku:C:3" } }).next(), /METERKAST_RF_HOSTS/);
});

test("pollRfBoard starts over after a board restart, even when numbering has passed our position", async () => {
  const board = { boot: "A", events: [kakuOn] };
  await withBoard(board, async (url) => {
    const state = { baseUrl: url, seq: 0 };
    assert.equal((await pollRfBoard(state)).length, 1);
    assert.equal((await pollRfBoard(state)).length, 0);
    board.boot = "B";
    board.events = [kakuOn, newKakuOn];
    assert.deepEqual((await pollRfBoard(state)).map((event) => event.seq), [1, 2]);
  });
});

test("pollRfBoard survives an unreachable board and keeps its position", async () => {
  const board = { boot: "A", events: [kakuOn] };
  await withBoard(board, async (url) => {
    const state = { baseUrl: url, seq: 0 };
    await pollRfBoard(state);
    board.down = true;
    assert.deepEqual(await pollRfBoard(state), []);
    assert.equal(state.down, true);
    board.down = false;
    board.events.push(newKakuOn);
    assert.deepEqual((await pollRfBoard(state)).map((event) => event.seq), [2]);
    assert.equal(state.down, false);
  });
});

test("discoverRf throws only when no board answers", async () => {
  await withBoard({ boot: "A", events: [sonoff] }, async (url) => {
    const events = await discoverRf(["http://127.0.0.1:1", url]);
    assert.deepEqual(events, [{ ...sonoff, sourceProxy: url }]);
  });
  await assert.rejects(discoverRf(["http://127.0.0.1:1"]), /no RF board reachable/);
});

test("unclaimedRfButtons: one candidate per button, latest first, without claimed ones", () => {
  const events = [kakuOn, newKakuOn, groupOff, sonoff, { ...kakuOn, seq: 5, ageMs: 100, cmd: "off" }];
  const candidates = unclaimedRfButtons(events, { lamp: { transport: "rf433", address: "newkaku:139fa2:3" } });
  assert.deepEqual(
    candidates.map(({ address, suggestedName, meta }) => [address, suggestedName, meta.command]),
    [
      ["kaku:C:3", "kaku-c-3", "off"],
      ["ev1527:0A1B2:1", "ev1527-0a1b2-1", "button 1"],
      ["newkaku:0139FA2:all", "newkaku-0139fa2-all", "off"],
    ],
  );
});

test("flattenRemotes names each unit and writes the address once", () => {
  const remotes = {
    "newkaku-livingroom": {
      protocol: "newkaku",
      address: "0x0139FA2",
      units: { 3: { name: "newspaper-reading-lamp" }, 1: { name: "floor-lamp", excludeDisplayFields: ["Last Heard"] }, 2: {} },
    },
    "rc5-tv": { protocol: "rc5", address: 0, commands: { power: 12 } },
  };
  assert.deepEqual(flattenRemotes(remotes), {
    "newspaper-reading-lamp": { transport: "rf433", address: "newkaku:0x0139FA2:3" },
    "newkaku-livingroom-2": { transport: "rf433", address: "newkaku:0x0139FA2:2" },
    "floor-lamp": { transport: "rf433", address: "newkaku:0x0139FA2:1", excludeDisplayFields: ["Last Heard"] },
  });
  assert.deepEqual(flattenRemotes(undefined), {});
});

test("rf433 display fields show codes and dim levels as whole numbers", async () => {
  const { rf433 } = await loadDisplayFields(new URL("../display-fields/", import.meta.url));
  assert.deepEqual(flattenDisplayFields(rf433, { on: true, level: 10 }), [
    { label: "Last Command", display: "On" },
    { label: "Dim Level (0-15)", display: "10" },
  ]);
  assert.deepEqual(flattenDisplayFields(rf433, { data: 1 }), [{ label: "Button Code", display: "1" }]);
});

test("resolveLocalUrl looks up .local names over IPv4 only", async () => {
  const asked = [];
  const lookup = async (host, options) => {
    asked.push([host, options]);
    return { address: "192.0.2.7", family: 4 };
  };
  assert.equal(await resolveLocalUrl("http://pulsetape.local:80", lookup), "http://192.0.2.7");
  assert.equal(await resolveLocalUrl("http://pulsetape.local:8080", lookup), "http://192.0.2.7:8080");
  assert.deepEqual(asked[0], ["pulsetape.local", { family: 4 }]);

  asked.length = 0;
  assert.equal(await resolveLocalUrl("http://192.0.2.9:80", lookup), "http://192.0.2.9:80");
  assert.equal(asked.length, 0);

  const failing = async () => {
    throw new Error("ENOTFOUND");
  };
  assert.equal(await resolveLocalUrl("http://never-seen.local:80", failing), "http://never-seen.local:80");
});

test("resolveLocalUrl uses the last known address while a lookup fails", async () => {
  let address = "192.0.2.10";
  const lookup = async () => {
    if (!address) throw new Error("ENOTFOUND");
    return { address, family: 4 };
  };
  assert.equal(await resolveLocalUrl("http://moving.local:8080", lookup), "http://192.0.2.10:8080");
  address = null;
  assert.equal(await resolveLocalUrl("http://moving.local:8080", lookup), "http://192.0.2.10:8080");
  assert.equal(await resolveLocalUrl("http://other.local:8080", lookup), "http://other.local:8080");
  address = "192.0.2.11"; // new address from the router
  assert.equal(await resolveLocalUrl("http://moving.local:8080", lookup), "http://192.0.2.11:8080");
  address = null;
  assert.equal(await resolveLocalUrl("http://moving.local:8080", lookup), "http://192.0.2.11:8080");
});

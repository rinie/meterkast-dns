// 433 MHz switch remotes (KlikAanKlikUit old and new, EV1527 such as
// Sonoff), received and decoded by a pulsetape board
// (https://github.com/rinie/pulsetape) and polled from its GET /scan/rf.
// See README.md "Extending to 433MHz/IR remotes".
//
// A record is one button pair of one transmitter: "newkaku:0139FA2:3" is
// protocol, id, unit. A remote only sends, so meta is the last command
// heard, not the state of whatever it switches.
import { lookup as dnsLookup } from "node:dns/promises";
import { log } from "../core/log.js";
import { slugify } from "../core/naming.js";

const FETCH_TIMEOUT_MS = 5000;

// Playlists are hand-written: "newkaku:0x139fa2:3" and
// "newkaku:0139FA2:3" are the same button.
export function normalizeRfAddress(address) {
  const [protocol, id = "", unit = ""] = String(address).trim().split(":");
  const proto = protocol.toLowerCase();
  let normalizedId = id.replace(/^0x/i, "").toUpperCase();
  if (proto === "newkaku") normalizedId = normalizedId.replace(/^0+/, "").padStart(7, "0");
  if (proto === "ev1527") normalizedId = normalizedId.replace(/^0+/, "").padStart(5, "0");
  return `${proto}:${normalizedId}:${unit.toLowerCase()}`;
}

// The last part is the unit, "all" for a NewKAKU group command, or the
// button code for EV1527, which has no units.
export function rfAddress(event) {
  const last = event.proto === "ev1527" ? event.data : event.group ? "all" : event.unit;
  return normalizeRfAddress(`${event.proto}:${event.id}:${last}`);
}

// A group command reaches every unit of its transmitter, so it counts as
// a command for each of them.
export function eventMatches(event, address) {
  const own = rfAddress(event);
  const wanted = normalizeRfAddress(address);
  if (own === wanted) return true;
  return event.group === true && wanted.startsWith(own.slice(0, own.lastIndexOf(":") + 1));
}

function toMeta(event, sourceProxy, now) {
  return {
    ...(event.cmd === undefined ? {} : { command: event.cmd, on: event.cmd !== "off" }),
    ...(event.level === undefined ? {} : { level: event.level }),
    ...(event.data === undefined ? {} : { data: event.data }),
    ...(event.group ? { group: true } : {}),
    heardAt: new Date(now - event.ageMs).toISOString(),
    repeats: event.repeats,
    sourceProxy,
  };
}

// The board has no IPv6 address, and Windows can then fail a combined
// IPv4+IPv6 lookup of its .local name (ENOTFOUND, every time, while an
// IPv4-only lookup of the same name works). fetch() always asks for both,
// so .local names are looked up here first.
//
// That lookup also fails now and then, for up to half a minute at a time.
// The board has not moved then, so its last known address is used: fetch()'s
// own lookup can take longer than FETCH_TIMEOUT_MS.
const lastAddresses = new Map(); // .local name -> IPv4 address

export async function resolveLocalUrl(baseUrl, lookup = dnsLookup) {
  const url = new URL(baseUrl);
  if (!url.hostname.endsWith(".local")) return baseUrl;
  const name = url.hostname;
  try {
    lastAddresses.set(name, (await lookup(name, { family: 4 })).address);
  } catch {
    if (!lastAddresses.has(name)) return baseUrl; // leave it to fetch, which may still know better
  }
  url.hostname = lastAddresses.get(name);
  return url.origin;
}

async function fetchRf(baseUrl, since) {
  const res = await fetch(`${await resolveLocalUrl(baseUrl)}/scan/rf?since=${since}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// One poll of one board. `state` ({baseUrl, boot, seq, down}) carries the
// position between polls. Logs only when a board goes away or comes back:
// at one poll a second, a line per failure would bury everything else.
export async function pollRfBoard(state) {
  let result;
  try {
    result = await fetchRf(state.baseUrl, state.seq);
    // Numbering restarts when the board does, and can already have passed
    // our old position: start over instead of skipping those presses.
    if (state.boot !== undefined && result.boot !== state.boot) {
      state.seq = 0;
      result = await fetchRf(state.baseUrl, 0);
    }
  } catch (error) {
    if (!state.down) log("warn", `RF board ${state.baseUrl} unreachable: ${error.message}`);
    state.down = true;
    return [];
  }
  if (state.down) log("info", `RF board ${state.baseUrl} is back`);
  state.down = false;

  const firstSeq = result.events[0]?.seq;
  if (state.seq > 0 && firstSeq > state.seq + 1) {
    log("warn", `RF board ${state.baseUrl}: missed ${firstSeq - state.seq - 1} press(es)`);
  }
  state.boot = result.boot;
  state.seq = result.seq;
  return result.events;
}

// The first poll returns what the board still remembers (up to 32
// presses), so a restart here keeps the last known commands. Consumers
// that act on a press should check meta.heardAt.
export default async function* rf433Adapter(records, { boardUrls = [], intervalMs = 1000 } = {}) {
  const targets = Object.entries(records).filter(([, record]) => record.transport === "rf433");
  if (targets.length === 0) return;
  if (boardUrls.length === 0) throw new Error("METERKAST_RF_HOSTS is not set (see README.md)");

  const boards = boardUrls.map((baseUrl) => ({ baseUrl, seq: 0 }));
  while (true) {
    const polled = await Promise.all(boards.map(pollRfBoard));
    const now = Date.now();
    for (const [i, events] of polled.entries()) {
      for (const event of events) {
        for (const [name, record] of targets) {
          if (!eventMatches(event, record.address)) continue;
          yield { ...record, name, meta: toMeta(event, boards[i].baseUrl, now) };
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// Buttons pressed recently that no playlist entry names yet, latest press
// first: press the button, then scan. Unlike the adapter this throws when
// no board answers, so the screen does not show "nothing found" instead.
export async function discoverRf(boardUrls) {
  const results = await Promise.allSettled(boardUrls.map((baseUrl) => fetchRf(baseUrl, 0)));
  if (results.every((result) => result.status === "rejected")) {
    throw new Error(`no RF board reachable: ${results.map((result) => result.reason.message).join(", ")}`);
  }
  return results.flatMap((result, i) =>
    result.status === "rejected" ? [] : result.value.events.map((event) => ({ ...event, sourceProxy: boardUrls[i] })),
  );
}

export function unclaimedRfButtons(events, configuredRecords) {
  const claimed = new Set(
    Object.values(configuredRecords)
      .filter((record) => record.transport === "rf433")
      .map((record) => normalizeRfAddress(record.address)),
  );
  const byAddress = new Map();
  for (const event of [...events].sort((a, b) => a.ageMs - b.ageMs)) {
    const address = rfAddress(event);
    if (claimed.has(address) || byAddress.has(address)) continue;
    byAddress.set(address, {
      transport: "rf433",
      address,
      suggestedName: slugify(address),
      meta: { command: event.cmd ?? `button ${event.data}`, secondsAgo: Math.round(event.ageMs / 1000), sourceProxy: event.sourceProxy },
    });
  }
  return [...byAddress.values()];
}

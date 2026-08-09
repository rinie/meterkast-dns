import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  listWindowsSerialPorts,
  listWindowsSerialFriendlyNames,
  parseRegQueryOutput,
  parseWmicCsvOutput,
  mergeSerialPorts,
  markSerialPortIgnoreStatus,
} from "../src/adapters/serial-windows-adapter.js";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

async function loadRegQueryFixture() {
  return readFile(join(FIXTURES_DIR, "reg-query-serialcomm.txt"), "utf8");
}

async function loadWmicCsvFixture() {
  return readFile(join(FIXTURES_DIR, "wmic-serial-ports.csv"), "utf8");
}

function withPlatform(platform, run) {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: platform });
  return Promise.resolve()
    .then(run)
    .finally(() => Object.defineProperty(process, "platform", { value: original }));
}

test("parseRegQueryOutput extracts every COM port from real reg query output, skips the header", async () => {
  const stdout = await loadRegQueryFixture();
  const entries = parseRegQueryOutput(stdout);
  assert.deepEqual(entries, [
    { devicePath: "\\Device\\Serial0", comPort: "COM3" },
    { devicePath: "\\Device\\BthModem1", comPort: "COM6" },
    { devicePath: "\\Device\\BthModem0", comPort: "COM5" },
  ]);
});

test("parseRegQueryOutput returns an empty array for output with no matching lines", () => {
  assert.deepEqual(parseRegQueryOutput("\nHKEY_LOCAL_MACHINE\\SOMETHING\\ELSE\n\n"), []);
});

test("parseWmicCsvOutput extracts comPort/caption/deviceId from real wmic /format:csv output, skips the header row", async () => {
  const stdout = await loadWmicCsvFixture();
  const entries = parseWmicCsvOutput(stdout);
  assert.deepEqual(
    entries.map((e) => e.comPort),
    ["COM6", "COM5", "COM3"],
  );
  const sol = entries.find((e) => e.comPort === "COM3");
  assert.equal(sol.caption, "Intel(R) Active Management Technology - SOL (COM3)");
});

test("parseWmicCsvOutput skips a row whose Caption has no trailing (COMn)", () => {
  const stdout = "Node,Caption,DeviceID\nHOST,Some Other Device,DEV\\1234";
  assert.deepEqual(parseWmicCsvOutput(stdout), []);
});

test("mergeSerialPorts joins by comPort, sorted numerically (not lexically), no wmic match leaves friendlyName undefined", () => {
  const regEntries = [
    { devicePath: "\\Device\\Serial10", comPort: "COM10" },
    { devicePath: "\\Device\\Serial2", comPort: "COM2" },
  ];
  const wmicEntries = [{ comPort: "COM2", caption: "USB-SERIAL CH340 (COM2)", deviceId: "USB\\VID_1A86" }];

  const merged = mergeSerialPorts(regEntries, wmicEntries);

  assert.deepEqual(merged, [
    { comPort: "COM2", devicePath: "\\Device\\Serial2", friendlyName: "USB-SERIAL CH340 (COM2)" },
    { comPort: "COM10", devicePath: "\\Device\\Serial10", friendlyName: undefined },
  ]);
});

test("markSerialPortIgnoreStatus annotates rather than filters -- an ignored port stays in the result, just flagged", () => {
  const ports = [
    { comPort: "COM3", devicePath: "\\Device\\Serial0", friendlyName: "Intel SOL" },
    { comPort: "COM5", devicePath: "\\Device\\BthModem0", friendlyName: undefined },
  ];

  const annotated = markSerialPortIgnoreStatus(ports, ["com3"]); // lowercase on purpose -- case-insensitive match

  assert.equal(annotated.length, 2);
  assert.equal(annotated.find((p) => p.comPort === "COM3").ignored, true);
  assert.equal(annotated.find((p) => p.comPort === "COM5").ignored, false);
});

test("listWindowsSerialPorts rejects on a non-Windows platform with a clear message", () =>
  withPlatform("linux", () =>
    assert.rejects(() => listWindowsSerialPorts({ exec: async () => ({ stdout: "" }) }), /Windows-only/),
  ));

test("listWindowsSerialPorts parses a real exec result on win32", () =>
  withPlatform("win32", async () => {
    const stdout = await loadRegQueryFixture();
    const ports = await listWindowsSerialPorts({ exec: async () => ({ stdout }) });
    assert.equal(ports.length, 3);
  }));

test("listWindowsSerialPorts returns an empty array when the registry key doesn't exist -- real reg query exit shape, not an error", () =>
  withPlatform("win32", async () => {
    const exec = async () => {
      throw Object.assign(new Error("Command failed"), {
        code: 1,
        stderr: "ERROR: The system was unable to find the specified registry key or value.\r\n",
      });
    };
    const ports = await listWindowsSerialPorts({ exec });
    assert.deepEqual(ports, []);
  }));

test("listWindowsSerialPorts rethrows a genuine, unrelated failure rather than swallowing it as \"no ports\"", () =>
  withPlatform("win32", async () => {
    const exec = async () => {
      throw Object.assign(new Error("Command failed"), { code: 1, stderr: "ERROR: Access is denied.\r\n" });
    };
    // execFile's own real error shape puts the actual stderr text on
    // `.stderr`, not `.message` (that's usually just "Command failed") --
    // asserting on the identical rethrown error object, not a message
    // regex, matches what listWindowsSerialPorts actually does: rethrow
    // unchanged rather than wrap or reword it.
    await assert.rejects(() => listWindowsSerialPorts({ exec }), (error) => {
      assert.equal(error.stderr, "ERROR: Access is denied.\r\n");
      return true;
    });
  }));

test("listWindowsSerialFriendlyNames rejects on a non-Windows platform with a clear message", () =>
  withPlatform("linux", () =>
    assert.rejects(() => listWindowsSerialFriendlyNames({ exec: async () => ({ stdout: "" }) }), /Windows-only/),
  ));

test("listWindowsSerialFriendlyNames degrades gracefully (empty array, not a throw) when wmic itself fails or is missing", () =>
  withPlatform("win32", async () => {
    const exec = async () => {
      throw new Error("spawn wmic ENOENT");
    };
    const names = await listWindowsSerialFriendlyNames({ exec });
    assert.deepEqual(names, []);
  }));

test("listWindowsSerialFriendlyNames parses a real exec result on win32", () =>
  withPlatform("win32", async () => {
    const stdout = await loadWmicCsvFixture();
    const names = await listWindowsSerialFriendlyNames({ exec: async () => ({ stdout }) });
    assert.equal(names.length, 3);
  }));

// Real process spawn against this machine's own real reg.exe -- same
// "real local infrastructure over mocks" standard the rest of this
// project holds to. Only meaningful on Windows; skipped elsewhere rather
// than failing for an environment this feature was never meant to
// support. Restrained assertions only (shape, not this-machine-specific
// device names), matching usb-windows-adapter.test.js's own portability
// discipline.
test(
  "listWindowsSerialPorts shells out to the real reg.exe and returns real, currently-registered COM ports",
  { skip: process.platform !== "win32" },
  async () => {
    const ports = await listWindowsSerialPorts();
    assert.ok(Array.isArray(ports));
    for (const port of ports) {
      assert.ok(/^COM\d+$/.test(port.comPort));
      assert.ok(typeof port.devicePath === "string" && port.devicePath.length > 0);
    }
  },
);

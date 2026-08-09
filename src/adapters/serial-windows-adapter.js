// Local COM-port visibility for this Windows machine -- born from a real,
// concrete annoyance: flashing one of ~10 physical meterkast-proxy ESP32
// boards means first figuring out which COM port Windows just assigned it,
// with a real, noisy virtual port (this machine's own Intel(R) Active
// Management Technology - SOL, COM3) cluttering any picker with something
// that will never be a real board. No PowerShell (a real, stated user
// preference) and no native Node addon (the `serialport` npm package's own
// node-gyp risk, already ruled out for the same reason
// bluetooth-windows-adapter.js/usb-windows-adapter.js avoid it) -- two
// plain executables instead, called via execFile with an args array (no
// shell string interpolation), confirmed for real on this machine before
// committing to either:
//
// `reg query "HKLM\HARDWARE\DEVICEMAP\SERIALCOMM"` -- ~50ms, always
// available (a pure registry read, nothing to deprecate), the
// authoritative list of currently-active COM ports. No friendly name.
//
// `wmic path Win32_PnPEntity where "Caption like '%(COM%'" get
// Caption,DeviceID /format:csv` -- ~1s, real friendly names. `/format:csv`
// specifically: the default table format and `/format:list` both emit
// UTF-16LE, confirmed via a raw byte dump to be the cause of what looks
// like garbled "spaced out" text in a UTF-8 terminal; `/format:csv` emits
// clean single-byte ASCII/UTF-8. `wmic` itself is Microsoft-deprecated and
// may not exist on a future Windows -- best-effort enrichment only, never
// a hard dependency. A missing/failing wmic just means every port shows up
// with no friendly name, not a broken feature.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { log } from "../core/log.js";

const execFileAsync = promisify(execFile);

// One line per registered port, e.g. "    \Device\Serial0    REG_SZ    COM3".
// The header line ("HKEY_LOCAL_MACHINE\...") and blank lines simply don't
// match REG_SZ, so no special-casing is needed to skip them.
export function parseRegQueryOutput(stdout) {
  const entries = [];
  for (const line of stdout.split("\n")) {
    const match = line.match(/^\s*(\S+)\s+REG_SZ\s+(COM\d+)\s*$/);
    if (match) entries.push({ devicePath: match[1], comPort: match[2] });
  }
  return entries;
}

export async function listWindowsSerialPorts({ exec = execFileAsync } = {}) {
  if (process.platform !== "win32") {
    throw new Error("Serial port listing via the Windows registry is Windows-only");
  }
  let stdout;
  try {
    ({ stdout } = await exec("reg", ["query", "HKLM\\HARDWARE\\DEVICEMAP\\SERIALCOMM"]));
  } catch (error) {
    // A real, expected outcome on a machine with literally zero serial
    // ports ever registered (rare, but possible) -- `reg query` exits 1
    // with "ERROR: The system was unable to find the specified registry
    // key or value." rather than an empty success. Checked on both the
    // exit code and the message, not just the code alone, since other
    // genuine failures could also exit 1.
    if (error.code === 1 && /unable to find/i.test(error.stderr ?? "")) return [];
    throw error;
  }
  return parseRegQueryOutput(stdout);
}

// One data row per port, e.g.
// "9809HS3,Intel(R) Active Management Technology - SOL (COM3),PCI\VEN_..."
// -- Node (hostname), Caption, DeviceID. The header row ("Node,Caption,
// DeviceID") and the leading blank line are skipped positionally (first
// non-blank line is always the header, per real observed wmic output).
// The COM number is pulled from the trailing "(COMn)" on Caption rather
// than trusted to a fixed column position -- if a caption ever contained
// an unescaped comma (wmic's CSV output doesn't quote-escape), the
// mismatched split just fails this regex and that one entry is silently
// skipped, not corrupted.
export function parseWmicCsvOutput(stdout) {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const entries = [];
  for (const line of lines.slice(1)) {
    const [, caption, deviceId] = line.split(",");
    const match = caption?.match(/\((COM\d+)\)\s*$/);
    if (match) entries.push({ comPort: match[1], caption, deviceId });
  }
  return entries;
}

export async function listWindowsSerialFriendlyNames({ exec = execFileAsync } = {}) {
  if (process.platform !== "win32") {
    throw new Error("Serial port friendly-name lookup via wmic is Windows-only");
  }
  try {
    const { stdout } = await exec("wmic", [
      "path",
      "Win32_PnPEntity",
      "where",
      "Caption like '%(COM%'",
      "get",
      "Caption,DeviceID",
      "/format:csv",
    ]);
    return parseWmicCsvOutput(stdout);
  } catch (error) {
    log("warn", `wmic serial-port lookup failed (friendly names unavailable): ${error.message}`);
    return [];
  }
}

// Pure join by comPort -- reg query's own list is authoritative (every
// currently-active port), wmic's is enrichment-only (a friendly name where
// available). Sorted numerically by COM number, not lexically ("COM10"
// before "COM2" would be wrong).
export function mergeSerialPorts(regEntries, wmicEntries) {
  const friendlyByPort = new Map(wmicEntries.map((entry) => [entry.comPort, entry.caption]));
  return regEntries
    .map((entry) => ({
      comPort: entry.comPort,
      devicePath: entry.devicePath,
      friendlyName: friendlyByPort.get(entry.comPort),
    }))
    .sort((a, b) => Number(a.comPort.slice(3)) - Number(b.comPort.slice(3)));
}

// An annotator, not a filter -- deliberately not shaped/named like this
// project's unclaimedXxx functions, which drop matches entirely (the point
// of a discover screen is "show me only what's new"). An ignored port
// still needs to be reachable so its own Unignore action works -- see
// public/screens.js's mountSerialPortsGrid, which splits on `ignored`
// client-side rather than the server ever hiding a row outright.
export function markSerialPortIgnoreStatus(mergedPorts, ignoreList) {
  const ignoredSet = new Set(ignoreList.map((port) => port.toUpperCase()));
  return mergedPorts.map((port) => ({ ...port, ignored: ignoredSet.has(port.comPort.toUpperCase()) }));
}

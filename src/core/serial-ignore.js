// Read/write for serial-ignore.toml -- a small, disposable, gitignored
// blacklist of local COM ports to hide from the Serial Ports screen (see
// src/adapters/serial-windows-adapter.js). Deliberately not part of
// device-playlist.toml: that file is real, hand-annotated data, and a
// programmatic write there strips every comment and reformats the whole
// file (see README.md's own documented cost of `addPlaylistEntry`) --
// tolerable for the rare "Add to playlist" click, not for an
// Ignore/Unignore toggle a user might click several times in a row while
// sorting out which port is which board. This file has no human
// commentary to lose, so blast-rewriting it on every click costs nothing
// -- no backup/versioning machinery needed the way writePlaylist has.
import { readFile, writeFile, rename } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "smol-toml";

function toPathString(path) {
  return path instanceof URL ? fileURLToPath(path) : path;
}

export async function readSerialIgnore(path) {
  let text;
  try {
    text = await readFile(toPathString(path), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const data = parse(text);
  return Array.isArray(data.serialIgnore) ? data.serialIgnore : [];
}

async function writeSerialIgnore(rawPath, list) {
  const path = toPathString(rawPath);
  const tempPath = `${path}.tmp`;
  await writeFile(tempPath, stringify({ serialIgnore: list }), "utf8");
  await rename(tempPath, path);
}

// Serializes concurrent add/remove calls -- two rapid clicks on two
// different ports (both reads landing before either write) could
// otherwise silently lose one of them, a real risk for a toggle UI in a
// way it wasn't for playlist.js's own "type a name, click Save once."
// One failed write doesn't jam the queue for the next call.
let writeQueue = Promise.resolve();
function enqueue(task) {
  const result = writeQueue.then(task);
  writeQueue = result.catch(() => {});
  return result;
}

export function addSerialIgnoreEntry(path, comPort) {
  return enqueue(async () => {
    const list = await readSerialIgnore(path);
    const normalized = comPort.toUpperCase();
    if (list.some((entry) => entry.toUpperCase() === normalized)) return list;
    const updated = [...list, normalized];
    await writeSerialIgnore(path, updated);
    return updated;
  });
}

export function removeSerialIgnoreEntry(path, comPort) {
  return enqueue(async () => {
    const list = await readSerialIgnore(path);
    const normalized = comPort.toUpperCase();
    if (!list.some((entry) => entry.toUpperCase() === normalized)) return list;
    const updated = list.filter((entry) => entry.toUpperCase() !== normalized);
    await writeSerialIgnore(path, updated);
    return updated;
  });
}

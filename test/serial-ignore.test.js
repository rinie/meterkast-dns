import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSerialIgnore, addSerialIgnoreEntry, removeSerialIgnoreEntry } from "../src/core/serial-ignore.js";

test("readSerialIgnore returns an empty array when the file doesn't exist yet", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterkast-"));
  const path = join(dir, "serial-ignore.toml");
  try {
    assert.deepEqual(await readSerialIgnore(path), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("addSerialIgnoreEntry creates the file and adds an entry, uppercased", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterkast-"));
  const path = join(dir, "serial-ignore.toml");
  try {
    const updated = await addSerialIgnoreEntry(path, "com3");
    assert.deepEqual(updated, ["COM3"]);
    assert.deepEqual(await readSerialIgnore(path), ["COM3"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("addSerialIgnoreEntry is idempotent -- adding the same port twice (any case) doesn't duplicate it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterkast-"));
  const path = join(dir, "serial-ignore.toml");
  try {
    await addSerialIgnoreEntry(path, "COM3");
    const updated = await addSerialIgnoreEntry(path, "com3");
    assert.deepEqual(updated, ["COM3"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("removeSerialIgnoreEntry removes an entry, case-insensitively", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterkast-"));
  const path = join(dir, "serial-ignore.toml");
  try {
    await addSerialIgnoreEntry(path, "COM3");
    await addSerialIgnoreEntry(path, "COM5");
    const updated = await removeSerialIgnoreEntry(path, "com3");
    assert.deepEqual(updated, ["COM5"]);
    assert.deepEqual(await readSerialIgnore(path), ["COM5"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("removeSerialIgnoreEntry is a no-op when the port isn't in the list", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterkast-"));
  const path = join(dir, "serial-ignore.toml");
  try {
    const updated = await removeSerialIgnoreEntry(path, "COM3");
    assert.deepEqual(updated, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("addSerialIgnoreEntry never leaves a .tmp file behind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterkast-"));
  const path = join(dir, "serial-ignore.toml");
  try {
    await addSerialIgnoreEntry(path, "COM3");
    await assert.rejects(() => readFile(`${path}.tmp`));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// The real point of this one: without the internal write-queue, three
// concurrent adds racing read-modify-write would very likely lose one or
// two of them (two reads landing before either write, second write
// clobbering the first's change). This proves the queue actually
// prevents that, not just that it exists.
test("concurrent add calls for different ports don't lose an update -- the write queue serializes them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterkast-"));
  const path = join(dir, "serial-ignore.toml");
  try {
    await Promise.all([addSerialIgnoreEntry(path, "COM3"), addSerialIgnoreEntry(path, "COM5"), addSerialIgnoreEntry(path, "COM6")]);
    const final = await readSerialIgnore(path);
    assert.deepEqual(final.slice().sort(), ["COM3", "COM5", "COM6"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

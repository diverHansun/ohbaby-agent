import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveSessionStorageDir } from "../../paths/session-storage.js";
import { hasBlob, pruneBlobs, readBlob, storeBlob } from "./blobs.js";

let home: string;
let dir: string;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-blobs-"));
  vi.stubEnv("OHBABY_HOME", home);
  dir = path.join(resolveSessionStorageDir("s"), "file-history");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

it("shares identical bytes without replacing an existing blob and protects each pending reference", async () => {
  const content = "\uFEFFone\r\n";
  const hash = createHash("sha256").update(content).digest("hex");
  const first = await storeBlob("s", content);
  const file = path.join(dir, hash);
  const inode = (await fs.stat(file)).ino;
  const second = await storeBlob("s", Buffer.from(content));
  expect(first.hash).toBe(hash);
  expect(second.hash).toBe(hash);
  expect((await fs.stat(file)).ino).toBe(inode);
  expect(await fs.readdir(dir)).toEqual([hash]);
  first.release();
  await pruneBlobs("s", () => new Set());
  expect(await fs.readFile(file)).toEqual(Buffer.from(content));
  second.release();
  await pruneBlobs("s", () => new Set([hash]));
  expect(await fs.readdir(dir)).toEqual([hash]);
  await pruneBlobs("s", () => new Set());
  expect(await fs.readdir(dir)).toEqual([]);
});

it("checks presence without reading content, verifies on restore and repairs a corrupt duplicate", async () => {
  const original = await storeBlob("s", "before");
  original.release();
  const file = path.join(dir, original.hash);
  await fs.writeFile(file, "broken");
  expect(await hasBlob("s", original.hash)).toBe(true);
  await expect(readBlob("s", original.hash)).rejects.toThrow(
    "File backup changed",
  );
  const repaired = await storeBlob("s", "before");
  repaired.release();
  expect(await readBlob("s", original.hash)).toEqual(Buffer.from("before"));
  expect(await fs.readdir(dir)).toEqual([original.hash]);
  await fs.rm(file);
  await fs.mkdir(file);
  expect(await hasBlob("s", original.hash)).toBe(false);
});

it("does not sweep temporary files or a different session's content", async () => {
  const [a, b] = await Promise.all([
    storeBlob("s", "one"),
    storeBlob("other", "one"),
  ]);
  a.release();
  b.release();
  await fs.writeFile(path.join(dir, ".pending.tmp"), "pending");
  await pruneBlobs("s", () => new Set());
  expect(await fs.readdir(dir)).toEqual([".pending.tmp"]);
  expect(
    await fs.readFile(
      path.join(resolveSessionStorageDir("other"), "file-history", b.hash),
      "utf8",
    ),
  ).toBe("one");
});

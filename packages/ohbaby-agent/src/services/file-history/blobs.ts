import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveSessionStorageDir } from "../../paths/session-storage.js";

const inFlight = new Map<string, number>();
const deleting = new Map<string, Promise<void>>();

function directory(sessionId: string): string {
  return path.join(resolveSessionStorageDir(sessionId), "file-history");
}

export function contentHash(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function storeBlob(
  sessionId: string,
  bytes: Buffer | string,
): Promise<{ hash: string; release(): void }> {
  const dir = directory(sessionId);
  const hash = contentHash(bytes);
  const file = path.join(dir, hash);
  inFlight.set(file, (inFlight.get(file) ?? 0) + 1);
  function release(): void {
    const count = inFlight.get(file) ?? 0;
    if (count <= 1) inFlight.delete(file);
    else inFlight.set(file, count - 1);
  }
  try {
    // A previous sweep may already have issued the unlink.
    await deleting.get(file);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(dir)).isDirectory())
      throw new Error("Invalid file history directory");
    try {
      if (!(await fs.lstat(file)).isFile())
        throw new Error("Invalid file history blob");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const temp = path.join(dir, `.${randomUUID()}.tmp`);
      try {
        await fs.writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
        await fs.rename(temp, file);
      } catch (error) {
        await fs.rm(temp, { force: true });
        throw error;
      }
    }
    return { hash, release };
  } catch (error) {
    release();
    throw error;
  }
}

export async function pruneBlobs(
  sessionId: string,
  getReferenced: () => ReadonlySet<string>,
): Promise<void> {
  const dir = directory(sessionId);
  let names: string[];
  try {
    if (!(await fs.lstat(dir)).isDirectory())
      throw new Error("Invalid file history directory");
    names = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  // Take the DB snapshot after listing, then register all unlinks without yielding.
  const referenced = getReferenced();
  const removals: Promise<void>[] = [];
  for (const hash of names) {
    if (!/^[a-f0-9]{64}$/u.test(hash) || referenced.has(hash)) continue;
    const file = path.join(dir, hash);
    if (inFlight.has(file) || deleting.has(file)) continue;
    const removal = fs
      .rm(file, { force: true })
      .finally(() => deleting.delete(file));
    deleting.set(file, removal);
    removals.push(removal);
  }
  await Promise.all(removals);
}

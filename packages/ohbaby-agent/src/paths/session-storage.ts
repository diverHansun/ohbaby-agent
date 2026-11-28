import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveOhbabyHome, type OhbabyPathOptions } from "./ohbaby-home.js";

export const SUBAGENTS_DIR = "subagents";
export const SCRATCH_DIR = "scratch";
export const TOOL_RESULTS_DIR = "tool-results";

export class InvalidSessionStorageIdError extends Error {
  constructor() {
    super(
      "Session storage ID must contain 1–128 letters, digits, underscores or hyphens",
    );
    this.name = "InvalidSessionStorageIdError";
  }
}

export function resolveSessionStorageRoot(
  options: OhbabyPathOptions = {},
): string {
  return path.join(resolveOhbabyHome(options), "sessions");
}

export function resolveSessionStorageDir(
  ownerSessionId: string,
  options: OhbabyPathOptions = {},
): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(ownerSessionId))
    throw new InvalidSessionStorageIdError();
  return path.join(resolveSessionStorageRoot(options), ownerSessionId);
}

export async function ensureSessionStorage(
  ownerSessionId: string,
  options: OhbabyPathOptions = {},
): Promise<string> {
  // Validate the ID before creating any directory. The configured home may
  // itself be an alias; all three levels below its real path must be directories.
  resolveSessionStorageDir(ownerSessionId, options);
  const home = resolveOhbabyHome(options);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const canonicalHome = await fs.realpath(home);
  let current = canonicalHome;
  for (const part of ["sessions", ownerSessionId, SCRATCH_DIR]) {
    current = path.join(current, part);
    try {
      await fs.mkdir(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = await fs.lstat(current);
    if (!stat.isDirectory() || (await fs.realpath(current)) !== current)
      throw new Error(`Invalid session storage directory: ${current}`);
    if (
      process.platform !== "win32" &&
      current !== path.join(canonicalHome, "sessions") &&
      (stat.mode & 0o777) !== 0o700
    ) {
      const directory = await fs.open(
        current,
        constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await directory.chmod(0o700);
      } finally {
        await directory.close();
      }
    }
  }
  return path.dirname(current);
}

import { lstatSync, realpathSync, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  realpathNative,
  verifyToolResultsDirectory,
  verifyToolResultsDirectorySync,
} from "../services/session-storage.js";
import { resolveToolPath } from "../utils/path-canonicalize.js";
import type { ToolExecutionEnvironment } from "../execution/types.js";

function changed(): never {
  throw new Error(
    "Session output path changed or is outside the approved directory",
  );
}

// Compare actual native spellings. path.relative folds case on Windows even
// when the volume contains a case-sensitive directory.
function assertInside(root: string, target: string): void {
  if (target !== root && !target.startsWith(root + path.sep)) changed();
}

// Capture identity at containment verification; an unprovable identity cannot
// grant the exemption. Recheck on execution in case the path changed after approval.
async function verifyExistingTarget(
  root: string,
  target: string,
): Promise<Stats> {
  assertInside(root, target);
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink() || (await realpathNative(target)) !== target)
    changed();
  if (
    stat.isFile() &&
    (!Number.isSafeInteger(stat.dev) ||
      !Number.isSafeInteger(stat.ino) ||
      !stat.ino)
  )
    changed();
  return stat;
}

export async function verifiedToolResultsRoot(
  environment: Pick<ToolExecutionEnvironment, "trustedRoots" | "fs">,
  target: string,
): Promise<string | undefined> {
  try {
    if (environment.fs.id !== "local") return undefined;
    const root = await verifyToolResultsDirectory(environment);
    await verifyExistingTarget(root, target);
    return root;
  } catch {
    return undefined;
  }
}

export function createToolResultsReadEnvironment(
  environment: ToolExecutionEnvironment,
  root: string,
): ToolExecutionEnvironment {
  if (environment.fs.id !== "local") changed();
  let identity: { path: string; dev: number; ino: number } | undefined;
  function resolve(input: string): string {
    const target = resolveToolPath(
      environment.workdir,
      input,
      environment.fs.paths,
    );
    assertInside(root, target);
    return target;
  }

  return {
    ...environment,
    resolvePath(input): string {
      if (verifyToolResultsDirectorySync(environment) !== root) changed();
      const target = resolve(input);
      let current = target;
      // lstat also sees dangling symlinks. Never mistake one for a missing leaf.
      while (!lstatSync(current, { throwIfNoEntry: false })) {
        if (current === root) changed();
        current = path.dirname(current);
      }
      const physical = realpathSync.native(current);
      if (physical !== current) changed();
      return path.join(physical, path.relative(current, target));
    },
    async resolvePathForExisting(input): Promise<string> {
      if ((await verifyToolResultsDirectory(environment)) !== root) changed();
      const target = resolve(input);
      const stat = await verifyExistingTarget(root, target);
      if (stat.isFile()) {
        if (
          identity &&
          (identity.path !== target ||
            identity.dev !== stat.dev ||
            identity.ino !== stat.ino)
        )
          changed();
        identity = { path: target, dev: stat.dev, ino: stat.ino };
      }
      return target;
    },
    expectedReadIdentity(target): { dev: number; ino: number } {
      if (identity?.path !== target) changed();
      return identity;
    },
  };
}

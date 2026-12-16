import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

export interface TargetPaths {
  readonly platform: "win32" | "posix";
  readonly home: string;
  readonly caseSensitive: boolean;
}
export const localPaths: TargetPaths = {
  platform: process.platform === "win32" ? "win32" : "posix",
  get home() {
    return os.homedir();
  },
  caseSensitive: process.platform !== "win32",
};
export function pathFor(rules: TargetPaths = localPaths) {
  return rules.platform === "win32" ? path.win32 : path.posix;
}
export function pathKey(
  value: string,
  rules: TargetPaths = localPaths,
): string {
  const p = pathFor(rules);
  let key = rules === localPaths ? p.resolve(value) : p.normalize(value);
  if (key.length > p.parse(key).root.length && key.endsWith(p.sep))
    key = key.slice(0, -1);
  return rules.caseSensitive ? key : key.toLowerCase();
}
export function resolveToolPath(
  workdir: string,
  inputPath: string,
  rules: TargetPaths = localPaths,
): string {
  const p = pathFor(rules);
  if (inputPath === "~") return rules.home;
  if (
    inputPath.startsWith("~/") ||
    (rules.platform === "win32" && inputPath.startsWith("~\\"))
  )
    return p.join(rules.home, inputPath.slice(2));
  if (rules.platform === "win32" && /^[a-z]:(?![\\/])/iu.test(inputPath))
    throw new Error("Drive-relative path requires a known drive directory");
  return p.resolve(workdir, inputPath);
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function isMissingPathError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

export async function canonicalizePathTarget(
  inputPath: string,
  checkBudget?: () => void,
): Promise<string> {
  const absolutePath = path.resolve(inputPath);
  const suffix: string[] = [];
  let current = absolutePath;

  for (;;) {
    checkBudget?.();
    try {
      const realPath = await fs.realpath(current);
      return suffix.length > 0
        ? path.join(realPath, ...suffix.reverse())
        : realPath;
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }

      const parent = path.dirname(current);
      if (parent === current) {
        return absolutePath;
      }
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

async function resourceCaseSensitive(
  device: number,
  existingPath: string,
  volumes: Map<number, Promise<boolean>>,
  checkBudget?: () => void,
): Promise<boolean> {
  const cached = volumes.get(device);
  if (cached) return cached;
  const probe = (async (): Promise<boolean> => {
    let current = existingPath;
    while (path.dirname(current) !== current) {
      const parent = path.dirname(current);
      checkBudget?.();
      const parentStat = await fs.stat(parent);
      const name = path.basename(current);
      const alternate = name.replace(/[a-zA-Z]/u, (letter) =>
        letter === letter.toLowerCase()
          ? letter.toUpperCase()
          : letter.toLowerCase(),
      );
      if (parentStat.dev === device && alternate !== name) {
        checkBudget?.();
        const original = await fs.stat(current);
        checkBudget?.();
        try {
          const alias = await fs.stat(path.join(parent, alternate));
          return alias.dev !== original.dev || alias.ino !== original.ino;
        } catch (error) {
          if (errorCode(error) === "ENOENT") return true;
          return false;
        }
      }
      if (parentStat.dev !== device) return false;
      current = parent;
    }
    return false;
  })().catch(() => {
    checkBudget?.();
    return false;
  });
  volumes.set(device, probe);
  return probe;
}

/** Share volume probes only between resource keys governed by the same I/O budget. */
export function createResourcePathCanonicalizer(
  checkBudget?: () => void,
): (inputPath: string) => Promise<string> {
  const volumes = new Map<number, Promise<boolean>>();
  return (inputPath) => resourcePath(inputPath, volumes, checkBudget);
}

/** Canonical resource identity, never a path to pass to filesystem operations. */
export const canonicalizeResourcePath = createResourcePathCanonicalizer();

async function resourcePath(
  inputPath: string,
  volumes: Map<number, Promise<boolean>>,
  checkBudget?: () => void,
): Promise<string> {
  const target = await canonicalizePathTarget(inputPath, checkBudget);
  if (process.platform === "win32") return target.toLowerCase();
  if (process.platform !== "darwin") return target;

  let existing = target;
  const missing: string[] = [];
  let existingStat;
  for (;;) {
    checkBudget?.();
    try {
      existingStat = await fs.stat(existing);
      break;
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const sensitive = await resourceCaseSensitive(
    existingStat.dev,
    existing,
    volumes,
    checkBudget,
  );
  const parts = missing.map((part) => (sensitive ? part : part.toLowerCase()));
  let current = existing;
  while (path.dirname(current) !== current) {
    const parent = path.dirname(current);
    checkBudget?.();
    const parentStat = await fs.stat(parent);
    const parentSensitive = await resourceCaseSensitive(
      parentStat.dev,
      current,
      volumes,
      checkBudget,
    );
    const name = path.basename(current);
    parts.unshift(parentSensitive ? name : name.toLowerCase());
    current = parent;
  }
  return path.join(current, ...parts);
}

/** Only filesystem facts needed to check sandbox boundaries and command paths. */
export interface PathQueries {
  sensitiveLocations?(): import("../sandbox/denylist.js").SensitiveLocations;
  readonly id: string;
  readonly paths: TargetPaths;
  realpath(path: string): Promise<string>;
  targetPath(path: string): Promise<string>;
  stat(path: string): Promise<{ isDirectory(): boolean }>;
}

export const localPathQueries: PathQueries = {
  id: "local",
  paths: localPaths,
  realpath: (path) => fs.realpath(path),
  targetPath: canonicalizePathTarget,
  stat: (path) => fs.stat(path),
};

export async function externalPermissionAskPattern(
  absolutePath: string,
  files: Pick<PathQueries, "stat" | "paths">,
): Promise<string> {
  const path = pathFor(files.paths);
  try {
    if ((await files.stat(absolutePath)).isDirectory())
      return path.join(absolutePath, "**");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  return path.join(path.dirname(absolutePath), "**");
}

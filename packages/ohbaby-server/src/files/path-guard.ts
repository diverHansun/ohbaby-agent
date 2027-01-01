import fs from "node:fs/promises";
import { constants, type Stats } from "node:fs";
import path from "node:path";
import { resolveOhbabyHome } from "ohbaby-agent";
import { FILE_ERROR_CODES, isValidFilePath, type FileRoot } from "ohbaby-sdk";
import { errnoCode, fileError, rethrowFileError } from "./errors.js";

/** A physical root resolved by the server. */
export interface ResolvedRoot {
  readonly kind: FileRoot | "host";
  /** Canonical absolute path. */
  readonly path: string;
  /** Only workspace roots may follow links that stay inside. */
  readonly followLinks: boolean;
}

export interface ResolvedEntry {
  /** Canonical physical path inside the root. */
  readonly physical: string;
  readonly stats: Stats;
}

export interface VerifiedFile {
  readonly handle: fs.FileHandle;
  readonly stats: Stats;
  readonly physical: string;
}

const OPEN_FLAGS =
  process.platform === "win32"
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

export function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** Inside `root` by path boundary, so `/repo-a` never admits `/repo-a-secret`. */
export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/** Validates a protocol path once; the HTTP layer has already decoded it. */
export function parseRelativePath(value: unknown, allowRoot: boolean): string {
  if (!isValidFilePath(value, allowRoot))
    throw fileError(
      FILE_ERROR_CODES.INVALID_FILE_PATH,
      "Expected a relative POSIX path without traversal or platform-specific forms",
    );
  return value as string;
}

/** Accepts a native absolute path without traversal, UNC or device prefixes. */
export function parseAbsolutePath(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): string {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  if (
    typeof value !== "string" ||
    value.includes("\0") ||
    !paths.isAbsolute(value) ||
    /^[\\/]{2}/u.test(value) ||
    (windows && !/^[a-z]:[\\/]/iu.test(value)) ||
    value.split(/[\\/]/u).some((part) => part === "." || part === "..")
  ) {
    throw fileError(
      FILE_ERROR_CODES.INVALID_FILE_PATH,
      "Expected a local absolute path without traversal",
    );
  }
  return value;
}

/** Resolve the supplied file alias once, then use the existing root checks. */
export async function resolveHostFile(absolutePath: string): Promise<{
  readonly root: ResolvedRoot;
  readonly relative: string;
}> {
  try {
    const real = await fs.realpath(absolutePath);
    return {
      root: { kind: "host", path: path.dirname(real), followLinks: false },
      relative: path.basename(real),
    };
  } catch (error) {
    return rethrowFileError(error);
  }
}

function outside(): never {
  throw fileError(
    FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
    "Path is redirected outside its root",
  );
}

/** Accept the volume's spelling of this direct child without following a link. */
async function unlinkedChild(
  parent: string,
  child: string,
  stats: Stats,
): Promise<string> {
  const real = await fs.realpath(child);
  if (
    real !== child &&
    (path.dirname(real) !== parent ||
      !sameFile(await fs.lstat(real), stats) ||
      (await fs.lstat(child)).isSymbolicLink())
  )
    outside();
  return real;
}

/**
 * The owner's scratch below the canonical home, rejecting any redirect at
 * `sessions/<ownerId>/scratch`. Undefined when it was never created; watch
 * and list must not create it.
 */
export async function resolveScratchRoot(
  ownerId: string,
): Promise<ResolvedRoot | undefined> {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(ownerId))
    throw fileError(FILE_ERROR_CODES.FILE_NOT_FOUND, "Session not found");
  let current: string;
  try {
    current = await fs.realpath(resolveOhbabyHome());
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw error;
  }
  for (const part of ["sessions", ownerId, "scratch"]) {
    const child = path.join(current, part);
    let stats: Stats;
    try {
      stats = await fs.lstat(child);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return undefined;
      throw error;
    }
    if (!stats.isDirectory()) outside();
    current = await unlinkedChild(current, child, stats);
  }
  return { kind: "session", path: current, followLinks: false };
}

/** Display path of the scratch root, whether or not it exists yet. */
export async function scratchDisplayPath(ownerId: string): Promise<string> {
  // Match session storage before the first write too. A cached scope must not
  // change from /var to /private/var when the scratch directory appears.
  const home = resolveOhbabyHome();
  const parent = await fs.realpath(home).catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT") return home;
    throw error;
  });
  return path.join(parent, "sessions", ownerId, "scratch");
}

export async function resolveWorkspaceRoot(
  workspaceDirectory: string,
): Promise<ResolvedRoot> {
  try {
    const canonical = await fs.realpath(workspaceDirectory);
    if (!(await fs.stat(canonical)).isDirectory())
      throw fileError(FILE_ERROR_CODES.FILE_NOT_FOUND, "Workspace not found");
    return { kind: "workspace", path: canonical, followLinks: true };
  } catch (error) {
    return rethrowFileError(error);
  }
}

/**
 * Walks `relative` one name at a time below the root. Only workspace may
 * follow links whose targets stay inside the root.
 */
export async function resolveEntry(
  root: ResolvedRoot,
  relative: string,
): Promise<ResolvedEntry> {
  try {
    let current = root.path;
    let stats = await fs.lstat(current);
    if (!stats.isDirectory()) outside();
    const parts = relative === "" ? [] : relative.split("/");
    for (const part of parts) {
      if (!stats.isDirectory())
        throw fileError(FILE_ERROR_CODES.FILE_NOT_FOUND, "File not found");
      const parent = current;
      current = path.join(parent, part);
      stats = await fs.lstat(current);
      if (stats.isSymbolicLink()) {
        if (!root.followLinks) outside();
        const target = await fs.realpath(current);
        if (!isInside(root.path, target)) outside();
        current = target;
        stats = await fs.stat(current);
      } else if (!root.followLinks) {
        current = await unlinkedChild(parent, current, stats);
      }
    }
    // A parent swapped for a link after we passed it shows up here.
    const real = await fs.realpath(current);
    if (!isInside(root.path, real) || (!root.followLinks && real !== current))
      outside();
    return { physical: real, stats };
  } catch (error) {
    return rethrowFileError(error);
  }
}

export async function resolveDirectory(
  root: ResolvedRoot,
  relative: string,
): Promise<ResolvedEntry> {
  const entry = await resolveEntry(root, relative);
  if (!entry.stats.isDirectory())
    throw fileError(FILE_ERROR_CODES.FILE_NOT_FOUND, "Directory not found");
  return entry;
}

/**
 * Opens a regular file and proves the handle is the file the path names.
 * Callers read only from the handle; nothing reopens by path.
 */
export async function openVerifiedFile(
  root: ResolvedRoot,
  relative: string,
): Promise<VerifiedFile> {
  const entry = await resolveEntry(root, relative);
  if (!entry.stats.isFile())
    throw fileError(FILE_ERROR_CODES.FILE_NOT_FOUND, "Not a regular file");
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(entry.physical, OPEN_FLAGS);
  } catch (error) {
    return rethrowFileError(error);
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || !sameFile(entry.stats, opened)) outside();
    return { handle, stats: opened, physical: entry.physical };
  } catch (error) {
    await handle.close().catch(() => undefined);
    return rethrowFileError(error);
  }
}

/** After reading: the path still names the open handle's file. */
export async function reverifyFile(
  root: ResolvedRoot,
  relative: string,
  file: VerifiedFile,
): Promise<void> {
  const again = await resolveEntry(root, relative);
  if (!again.stats.isFile() || !sameFile(again.stats, file.stats)) outside();
  if (!sameFile(await file.handle.stat(), file.stats)) outside();
}

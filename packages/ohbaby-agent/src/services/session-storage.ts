import fs from "node:fs/promises";
import { createResourcePathCanonicalizer } from "../utils/path-canonicalize.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { resolveSessionToolResultsDir } from "../sandbox/trusted-roots.js";
import {
  constants,
  lstatSync,
  realpath,
  realpathSync,
  type Stats,
} from "node:fs";
import type { ToolExecutionEnvironment } from "../core/tool-scheduler/types.js";
import {
  InvalidSessionStorageIdError,
  resolveSessionStorageDir,
  SCRATCH_DIR,
  TOOL_RESULTS_DIR,
} from "../paths/session-storage.js";
import { resolveOhbabyHome } from "../paths/ohbaby-home.js";
import { isProbablyBinaryTextFile } from "../tools/utils/text-files.js";
import {
  CappedOutputFile,
  type OutputFileSnapshot,
} from "../utils/capped-output-file.js";

export function realpathNative(target: string): Promise<string> {
  return promisify(realpath.native)(target);
}

type StorageEnvironment = Pick<
  ToolExecutionEnvironment,
  "trustedRoots" | "outputRoot"
>;

function toolResultsDirectory(environment: StorageEnvironment): string {
  const dir = resolveSessionToolResultsDir(environment.trustedRoots?.() ?? []);
  if (!dir) throw new Error("Session storage is unavailable");
  return dir;
}

/** Read admission must never create a missing directory or follow a redirected owner. */
export async function verifyToolResultsDirectory(
  environment: StorageEnvironment,
): Promise<string> {
  const dir = toolResultsDirectory(environment);
  for (const component of [path.dirname(dir), dir]) {
    if (
      !(await fs.lstat(component)).isDirectory() ||
      (await realpathNative(component)) !== component
    )
      throw new Error("Session output directory is redirected");
  }
  return dir;
}

export function verifyToolResultsDirectorySync(
  environment: StorageEnvironment,
): string {
  const dir = toolResultsDirectory(environment);
  for (const component of [path.dirname(dir), dir]) {
    if (
      !lstatSync(component).isDirectory() ||
      realpathSync.native(component) !== component
    )
      throw new Error("Session output directory is redirected");
  }
  return dir;
}

/** Use the already prepared owner root; execution session IDs can belong to a child. */
export async function prepareToolOutputDirectory(
  environment?: Pick<ToolExecutionEnvironment, "trustedRoots" | "outputRoot">,
): Promise<string | undefined> {
  try {
    const root =
      environment?.outputRoot ??
      environment
        ?.trustedRoots?.()
        .find((root) => root.kind === "session-storage")?.path;
    if (
      !root ||
      !(await fs.lstat(root)).isDirectory() ||
      (await fs.realpath(root)) !== root
    )
      return undefined;
    const directory = path.join(root, TOOL_RESULTS_DIR);
    await fs.mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "EEXIST"
      )
        throw error;
    });
    return await validate(directory);
  } catch {
    return undefined;
  }
  async function validate(directory: string): Promise<string | undefined> {
    if (
      !(await fs.lstat(directory)).isDirectory() ||
      (await fs.realpath(directory)) !== directory
    )
      return undefined;
    if (process.platform !== "win32") await fs.chmod(directory, 0o700);
    return directory;
  }
}

export async function writeToolOutput(input: {
  readonly environment?: Pick<
    ToolExecutionEnvironment,
    "trustedRoots" | "outputRoot" | "approvedRead" | "assertCurrent"
  >;
  readonly callId: string;
  readonly text: string;
}): Promise<OutputFileSnapshot> {
  const { environment } = input;
  if (environment?.approvedRead) environment.assertCurrent?.();
  const directory = await prepareToolOutputDirectory(environment);
  if (environment?.approvedRead) environment.assertCurrent?.();
  if (!directory) return { status: "unavailable" };
  const stem =
    input.callId.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 128) || "call";
  const file = new CappedOutputFile(
    path.join(directory, `${stem}-${randomUUID()}.txt`),
  );
  file.append(Buffer.from(input.text, "utf8"));
  file.finish(true);
  return file.snapshot();
}

/** Persist an already budgeted MCP resource byte-for-byte. */
export async function writeToolBinaryOutput(
  environment:
    | Pick<ToolExecutionEnvironment, "trustedRoots" | "outputRoot">
    | undefined,
  bytes: Buffer,
  mimeType: string,
): Promise<string | undefined> {
  const directory = await prepareToolOutputDirectory(environment);
  if (!directory) return undefined;
  const extension = mimeType === "application/pdf" ? ".pdf" : ".bin";
  const target = path.join(directory, `mcp-${randomUUID()}${extension}`);
  const file = await fs.open(target, "wx", 0o600).catch(() => undefined);
  if (!file) return undefined;
  try {
    await file.writeFile(bytes);
    await file.close();
    return target;
  } catch {
    await file.close().catch(() => undefined);
    await fs.rm(target, { force: true }).catch(() => undefined);
    return undefined;
  }
}

export const SESSION_TEXT_FILE_MAX_BYTES = 1024 * 1024;
export const SESSION_IMAGE_FILE_MAX_BYTES = 10 * 1024 * 1024;

export interface SessionFileEntry {
  readonly path: string;
  readonly size: number;
  readonly modifiedAt: string;
}
export type SessionFileContent =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "image";
      readonly contentType: string;
      readonly bytes: Uint8Array<ArrayBuffer>;
    };
export type SessionFileErrorCode =
  | "INVALID_PATH"
  | "FILE_NOT_FOUND"
  | "FILE_TOO_LARGE"
  | "UNSUPPORTED_FILE_TYPE";

export class SessionFileError extends Error {
  constructor(
    readonly code: SessionFileErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SessionFileError";
  }
}

function fileError(error: unknown): never {
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  if (code === "ENOENT")
    throw new SessionFileError("FILE_NOT_FOUND", "Session file not found");
  if (
    error instanceof InvalidSessionStorageIdError ||
    code === "ELOOP" ||
    code === "ENOTDIR"
  )
    throw new SessionFileError("INVALID_PATH", "Invalid session file path");
  throw error;
}

function invalidPath(): never {
  throw new SessionFileError(
    "INVALID_PATH",
    "Session file path is redirected or is not a regular file",
  );
}

/** Canonicalize the configured home alias, but never accept redirects below it. */
async function sessionScratch(
  ownerSessionId: string,
  checkBudget?: () => void,
): Promise<string> {
  resolveSessionStorageDir(ownerSessionId);
  checkBudget?.();
  let current = await fs.realpath(resolveOhbabyHome());
  for (const part of ["sessions", ownerSessionId, SCRATCH_DIR]) {
    current = path.join(current, part);
    checkBudget?.();
    const stats = await fs.lstat(current);
    if (!stats.isDirectory()) invalidPath();
    checkBudget?.();
    if ((await fs.realpath(current)) !== current) invalidPath();
  }
  return current;
}

function relativeFilePath(relativePath: string): string {
  if (
    !relativePath ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    path.isAbsolute(relativePath) ||
    path.win32.parse(relativePath).root ||
    relativePath.split("/").includes("..")
  )
    throw new SessionFileError(
      "INVALID_PATH",
      "Expected a nonempty relative file path without traversal",
    );
  const normalized = path.posix.normalize(relativePath);
  if (normalized === ".") invalidPath();
  return normalized;
}

async function scratchEntry(
  scratch: string,
  relativePath: string,
): Promise<Stats> {
  let current = scratch;
  const parts = relativePath.split("/");
  let stats = await fs.lstat(current);
  for (const [index, part] of parts.entries()) {
    if (!stats.isDirectory()) invalidPath();
    current = path.join(current, part);
    stats = await fs.lstat(current);
    if (stats.isSymbolicLink() || (await fs.realpath(current)) !== current)
      invalidPath();
    if (index < parts.length - 1 && !stats.isDirectory()) invalidPath();
  }
  return stats;
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function forEachSessionFile(
  ownerSessionId: string,
  onFile: (relativePath: string, stats: Stats) => void,
  signal?: AbortSignal,
): Promise<void> {
  try {
    signal?.throwIfAborted();
    let scratch: string;
    try {
      scratch = await sessionScratch(ownerSessionId);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      )
        return;
      throw error;
    }
    async function visit(
      directory: string,
      relativeDirectory: string,
    ): Promise<void> {
      signal?.throwIfAborted();
      const before = await fs.lstat(directory);
      if (!before.isDirectory() || (await fs.realpath(directory)) !== directory)
        invalidPath();
      for (const entry of await fs.readdir(directory, {
        withFileTypes: true,
      })) {
        signal?.throwIfAborted();
        if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()))
          continue;
        const relative = relativeDirectory
          ? `${relativeDirectory}/${entry.name}`
          : entry.name;
        const stats = await scratchEntry(scratch, relative);
        if (stats.isDirectory())
          await visit(path.join(scratch, relative), relative);
        else if (stats.isFile()) onFile(relative, stats);
        else invalidPath();
      }
      if (
        !sameFile(before, await fs.lstat(directory)) ||
        (await fs.realpath(directory)) !== directory
      )
        invalidPath();
    }
    await visit(scratch, "");
    if ((await sessionScratch(ownerSessionId)) !== scratch) invalidPath();
    signal?.throwIfAborted();
  } catch (error) {
    fileError(error);
  }
}

export async function countSessionFiles(
  ownerSessionId: string,
  signal?: AbortSignal,
): Promise<number> {
  let count = 0;
  await forEachSessionFile(
    ownerSessionId,
    () => {
      count += 1;
    },
    signal,
  );
  return count;
}

export async function listSessionFiles(
  ownerSessionId: string,
  signal?: AbortSignal,
): Promise<readonly SessionFileEntry[]> {
  const files: SessionFileEntry[] = [];
  await forEachSessionFile(
    ownerSessionId,
    (path, stats) => {
      files.push({
        path,
        size: stats.size,
        modifiedAt: stats.mtime.toISOString(),
      });
    },
    signal,
  );
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export interface ScratchManifestInput {
  readonly ownerSessionId: string;
  readonly cwd?: string;
  readonly scratchIsWorkingDirectory?: boolean;
  readonly priorityRelativePaths?: readonly string[];
  readonly maxEntries?: number;
  readonly maxVisited?: number;
  readonly maxDepth?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ScratchManifestEntry {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface ScratchManifest {
  readonly entries: readonly ScratchManifestEntry[];
  readonly truncated: boolean;
  readonly partialFailure: boolean;
  readonly aborted: boolean;
  readonly scannedCount: number;
}

/** A bounded metadata sample. One outstanding OS call may finish after the deadline. */
export async function listSessionScratchManifest(
  input: ScratchManifestInput,
): Promise<ScratchManifest> {
  function limit(value: number | undefined, maximum: number): number {
    return value === undefined || !Number.isFinite(value)
      ? maximum
      : Math.max(0, Math.min(Math.floor(value), maximum));
  }
  const deadline = performance.now() + limit(input.timeoutMs, 50);
  const visitLimit = limit(input.maxVisited, 128);
  const depthLimit = limit(input.maxDepth, 4);
  const entryLimit = limit(input.maxEntries, 20);
  const priority = new Map<string, ScratchManifestEntry>();
  const sampled = new Map<string, ScratchManifestEntry>();
  let scannedCount = 0;
  const state = { truncated: false, partialFailure: false };

  function timeRemaining(): boolean {
    if (input.signal?.aborted) return false;
    if (performance.now() >= deadline) {
      state.truncated = true;
      return false;
    }
    return true;
  }
  const stopped = new Error("Scratch manifest scan stopped");
  function checkTime(): void {
    if (!timeRemaining()) throw stopped;
  }
  function withinBudget(): boolean {
    if (!timeRemaining()) return false;
    if (scannedCount >= visitLimit) {
      state.truncated = true;
      return false;
    }
    return true;
  }
  function missing(error: unknown): boolean {
    return (
      !!error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    );
  }
  async function sample(root: string): Promise<void> {
    let restricted = input.scratchIsWorkingDirectory ?? true;
    if (
      input.scratchIsWorkingDirectory === undefined &&
      input.cwd &&
      path.isAbsolute(input.cwd)
    ) {
      try {
        const canonicalize = createResourcePathCanonicalizer(checkTime);
        const cwd = await canonicalize(input.cwd);
        const scratch = await canonicalize(root);
        restricted = cwd === scratch;
      } catch (error) {
        if (error === stopped) return;
        // An unknown identity must never authorize enumeration of the workspace.
        state.partialFailure = true;
      }
    }

    for (const candidate of input.priorityRelativePaths ?? []) {
      if (!withinBudget()) break;
      scannedCount++;
      try {
        const relative = relativeFilePath(candidate);
        if (relative.split("/").length > depthLimit) {
          state.truncated = true;
          continue;
        }
        let target = root;
        let stats: Stats | undefined;
        for (const [index, part] of relative.split("/").entries()) {
          if (index > 0) {
            if (!withinBudget()) {
              stats = undefined;
              break;
            }
            scannedCount++;
          }
          target = path.join(target, part);
          stats = await fs.lstat(target);
          if (
            stats.isSymbolicLink() ||
            (await fs.realpath(target)) !== target
          ) {
            stats = undefined;
            break;
          }
        }
        if (stats?.isFile())
          priority.set(relative, {
            path: relative,
            size: stats.size,
            mtimeMs: stats.mtimeMs,
          });
      } catch (error) {
        if (!missing(error) && !(error instanceof SessionFileError))
          state.partialFailure = true;
      }
    }

    async function visit(
      relative: string,
      depth: number,
      optional = false,
    ): Promise<void> {
      // Once an unvisited entry is known, no further EOF check is needed at the limit.
      if (state.truncated && scannedCount >= visitLimit) return;
      if (!timeRemaining()) return;
      const directory = path.join(root, relative);
      try {
        const before = await fs.lstat(directory).catch((error: unknown) => {
          if (optional && missing(error)) return undefined;
          throw error;
        });
        if (
          !before?.isDirectory() ||
          (await fs.realpath(directory)) !== directory
        )
          return;
        if (!timeRemaining()) return;
        const handle = await fs.opendir(directory);
        try {
          while (
            !(state.truncated && scannedCount >= visitLimit) &&
            timeRemaining()
          ) {
            const entry = await handle.read().catch(() => {
              state.partialFailure = true;
              return null;
            });
            if (!entry) break;
            // At the visit limit, distinguish EOF from a pending entry before processing it.
            if (scannedCount >= visitLimit) {
              state.truncated = true;
              break;
            }
            scannedCount++;
            if (depth >= depthLimit) {
              state.truncated = true;
              break;
            }
            if (
              entry.isSymbolicLink() ||
              (!relative && entry.name === "handoffs" && entry.isDirectory())
            )
              continue;
            const name = relative ? relative + "/" + entry.name : entry.name;
            if (entry.isDirectory()) {
              await visit(name, depth + 1);
            } else if (entry.isFile() && !priority.has(name)) {
              const target = path.join(root, name);
              try {
                const stat = await fs.lstat(target);
                if (stat.isFile() && (await fs.realpath(target)) === target)
                  sampled.set(name, {
                    path: name,
                    size: stat.size,
                    mtimeMs: stat.mtimeMs,
                  });
              } catch {
                state.partialFailure = true;
              }
            }
          }
        } finally {
          await handle.close();
        }
        if (
          !sameFile(before, await fs.lstat(directory)) ||
          (await fs.realpath(directory)) !== directory
        )
          invalidPath();
      } catch {
        state.partialFailure = true;
        for (const key of sampled.keys()) {
          if (!relative || key.startsWith(relative + "/")) sampled.delete(key);
        }
      }
    }
    if (withinBudget()) {
      scannedCount++;
      await visit("handoffs", 1, true);
    }
    if (!restricted) await visit("", 0);
  }
  if (withinBudget()) {
    try {
      const root = await sessionScratch(input.ownerSessionId, checkTime);
      await sample(root);
    } catch (error) {
      if (error !== stopped && !missing(error)) state.partialFailure = true;
    }
  }
  const all = [
    ...priority.values(),
    ...[...sampled.values()].sort(
      (a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path),
    ),
  ];
  return {
    entries: all.slice(0, entryLimit),
    truncated: state.truncated || all.length > entryLimit,
    partialFailure: state.partialFailure,
    aborted: input.signal?.aborted ?? false,
    scannedCount,
  };
}

function imageContentType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    return "image/png";
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return "image/jpeg";
  const gif = bytes.subarray(0, 6).toString("latin1");
  if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  )
    return "image/webp";
  return undefined;
}

/**
 * An image an answer shows by path. Exports embed it in a file that may be
 * shared, so it must really be an image and lie, with links resolved, in the
 * session's own storage or in one of its local `workspaces`. The first
 * workspace, or else the session's scratch folder, is the base of relative
 * paths.
 */
export async function readLinkedImage(
  href: string,
  ownerSessionId: string,
  workspaces: readonly string[],
): Promise<{ readonly mimeType: string; readonly bytes: Uint8Array }> {
  try {
    const target = decodeURIComponent(href);
    // Two letters or more: a single one is a Windows drive.
    if (/^(?:[a-z][a-z0-9+.-]+:|~|\/\/|\\\\)/iu.test(target)) invalidPath();
    const storage = resolveSessionStorageDir(ownerSessionId);
    const file = await fs.realpath(
      path.resolve(workspaces.at(0) ?? path.join(storage, SCRATCH_DIR), target),
    );
    const roots = await Promise.all(
      [storage, ...workspaces].map((root) =>
        fs.realpath(root).catch(() => undefined),
      ),
    );
    const isInside = (root: string | undefined): boolean => {
      if (root === undefined) return false;
      const relative = path.relative(root, file);
      return (
        relative !== "" &&
        relative.split(path.sep)[0] !== ".." &&
        !path.isAbsolute(relative)
      );
    };
    if (!roots.some(isInside)) invalidPath();
    const flags =
      process.platform === "win32"
        ? constants.O_RDONLY
        : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    const handle = await fs.open(file, flags);
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) invalidPath();
      if (stats.size > SESSION_IMAGE_FILE_MAX_BYTES)
        throw new SessionFileError("FILE_TOO_LARGE", "Image is too large");
      const bytes = await handle.readFile();
      const mimeType = imageContentType(bytes);
      if (mimeType === undefined)
        throw new SessionFileError(
          "UNSUPPORTED_FILE_TYPE",
          "File is not a supported image",
        );
      return { mimeType, bytes };
    } finally {
      await handle.close();
    }
  } catch (error) {
    fileError(error);
  }
}

export async function readSessionFile(
  ownerSessionId: string,
  relativePath: string,
  signal?: AbortSignal,
): Promise<SessionFileContent> {
  try {
    const relative = relativeFilePath(relativePath);
    signal?.throwIfAborted();
    const scratch = await sessionScratch(ownerSessionId);
    const before = await scratchEntry(scratch, relative);
    if (!before.isFile()) invalidPath();
    const target = path.resolve(scratch, relative);
    const fromScratch = path.relative(scratch, target);
    if (
      fromScratch === ".." ||
      fromScratch.startsWith(`..${path.sep}`) ||
      path.isAbsolute(fromScratch) ||
      !fromScratch
    )
      invalidPath();
    // Like bounded tool reads, nonblocking open avoids hanging if replaced with a FIFO.
    const flags =
      process.platform === "win32"
        ? constants.O_RDONLY
        : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    const handle = await fs.open(target, flags);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || !sameFile(before, opened)) invalidPath();
      const header = Buffer.alloc(12);
      let headerBytes = 0;
      while (headerBytes < header.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(
          header,
          headerBytes,
          header.length - headerBytes,
          headerBytes,
        );
        if (!bytesRead) break;
        headerBytes += bytesRead;
      }
      const contentType = imageContentType(header.subarray(0, headerBytes));
      const limit = contentType
        ? SESSION_IMAGE_FILE_MAX_BYTES
        : SESSION_TEXT_FILE_MAX_BYTES;
      if (opened.size > limit)
        throw new SessionFileError(
          "FILE_TOO_LARGE",
          "Session file exceeds its read limit",
        );
      // Fixed capacity also bounds actual reads when the file grows after fstat.
      const buffer = Buffer.alloc(limit + 1);
      let offset = 0;
      while (offset < buffer.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          Math.min(64 * 1024, buffer.length - offset),
          offset,
        );
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > limit)
        throw new SessionFileError(
          "FILE_TOO_LARGE",
          "Session file exceeds its read limit",
        );
      if ((await sessionScratch(ownerSessionId)) !== scratch) invalidPath();
      const after = await scratchEntry(scratch, relative);
      if (
        !after.isFile() ||
        !sameFile(opened, after) ||
        !sameFile(opened, await handle.stat())
      )
        invalidPath();
      signal?.throwIfAborted();
      const bytes = buffer.subarray(0, offset);
      // A changing header must never turn unrelated bytes into an image response.
      if (contentType && imageContentType(bytes) === contentType)
        return { kind: "image", contentType, bytes };
      if (contentType || isProbablyBinaryTextFile(relative, bytes))
        throw new SessionFileError(
          "UNSUPPORTED_FILE_TYPE",
          "Session file type is unsupported",
        );
      try {
        return {
          kind: "text",
          text: new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(bytes),
        };
      } catch {
        throw new SessionFileError(
          "UNSUPPORTED_FILE_TYPE",
          "Session file is not valid UTF-8",
        );
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    fileError(error);
  }
}

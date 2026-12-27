import { submitRemoteWrite } from "../../services/remote-writes.js";
import { pathFor } from "../../utils/path-canonicalize.js";
import {
  assertMutationBudget,
  EDIT_MAX_BYTES,
  WRITE_MAX_BYTES,
} from "./mutation-budgets.js";
import {
  fileVersion,
  assertFileVersion,
  type FileVersion,
} from "./file-versions.js";
import { canonicalizePathTarget } from "../../utils/path-canonicalize.js";
import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { ToolExecutionContext } from "../../core/tool-scheduler/index.js";
import type {
  ToolExecutionEnvironment,
  RemoteWriteProgress,
  WorkspaceFiles,
} from "../../execution/types.js";
import { requireEnvironment, resolvePath } from "./context.js";
import { ToolParameterError } from "./params.js";

export const DEFAULT_READ_LIMIT = 2_000;
export const DEFAULT_SEARCH_LIMIT = 100;
export const MAX_READ_LIMIT = 20_000;
export const TEXT_FILE_SAMPLE_BYTES = 4_096;

export const FILE_PATH_SCHEMA = {
  type: "string",
  description:
    "Absolute path on the device, ~/, or a path relative to the chosen workspace.",
};

export type LineEnding = "CRLF" | "LF" | "mixed" | "none";

export interface TextFileContent {
  readonly original: Buffer;
  readonly bom: boolean;
  readonly encoding: "utf8";
  readonly lineEnding: LineEnding;
  readonly mtimeMs: number;
  readonly path: string;
  readonly sizeBytes: number;
  readonly text: string;
  readonly version: FileVersion;
}

export class BinaryTextFileError extends Error {
  constructor(inputPath: string) {
    super(`Binary files cannot be read as text: ${inputPath}.`);
    this.name = "BinaryTextFileError";
  }
}

const BINARY_EXTENSIONS = new Set([
  ".7z",
  ".a",
  ".avi",
  ".bin",
  ".bmp",
  ".br",
  ".bz2",
  ".class",
  ".db",
  ".dll",
  ".dmg",
  ".doc",
  ".docx",
  ".dylib",
  ".exe",
  ".gif",
  ".gz",
  ".ico",
  ".jar",
  ".jpeg",
  ".jpg",
  ".lib",
  ".mov",
  ".mp3",
  ".mp4",
  ".o",
  ".obj",
  ".otf",
  ".parquet",
  ".pdf",
  ".png",
  ".psd",
  ".pyc",
  ".pyo",
  ".rar",
  ".so",
  ".sqlite",
  ".tar",
  ".ttf",
  ".wasm",
  ".webp",
  ".woff",
  ".woff2",
  ".xls",
  ".xlsx",
  ".xz",
  ".zip",
]);

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function hasUtf8Bom(buffer: Buffer): boolean {
  return (
    buffer.length >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
  );
}

function stripUtf8Bom(buffer: Buffer): {
  readonly bom: boolean;
  readonly textBuffer: Buffer;
} {
  if (!hasUtf8Bom(buffer)) {
    return { bom: false, textBuffer: buffer };
  }

  return { bom: true, textBuffer: buffer.subarray(3) };
}

function detectBinarySample(buffer: Buffer): boolean {
  if (buffer.includes(0)) {
    return true;
  }
  if (buffer.length === 0) {
    return false;
  }

  let suspiciousBytes = 0;
  for (const byte of buffer) {
    if (byte < 7 || (byte > 14 && byte < 32)) {
      suspiciousBytes += 1;
    }
  }

  return suspiciousBytes / buffer.length > 0.3;
}

export function detectLineEnding(text: string): LineEnding {
  let crlfCount = 0;
  let lfCount = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") {
      if (text[index - 1] === "\r") crlfCount += 1;
      else lfCount += 1;
    }
  }
  if (crlfCount === 0 && lfCount === 0) {
    return "none";
  }
  if (crlfCount > 0 && lfCount > 0) {
    return "mixed";
  }

  return crlfCount > 0 ? "CRLF" : "LF";
}

export function convertToLineEnding(
  text: string,
  lineEnding: LineEnding,
  budget?: { readonly label: string; readonly limit: number },
): string {
  if (budget) {
    let bytes = Buffer.byteLength(text);
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] === "\r" && text[index + 1] === "\n") {
        if (lineEnding !== "CRLF") bytes -= 1;
        index += 1;
      } else if (
        lineEnding === "CRLF" &&
        (text[index] === "\r" || text[index] === "\n")
      )
        bytes += 1;
    }
    assertMutationBudget(budget.label, bytes, budget.limit);
  }
  const normalized = text.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  if (lineEnding === "CRLF") {
    return normalized.replace(/\n/gu, "\r\n");
  }

  return normalized;
}

export function withUtf8Bom(text: string, bom: boolean): string {
  if (!bom) {
    return text;
  }
  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;

  return `\uFEFF${withoutBom}`;
}

export function isProbablyBinaryTextFile(
  filePath: string,
  sample: Buffer,
): boolean {
  if (BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
    return true;
  }

  return detectBinarySample(sample);
}

export function getDryRunParam(params: Record<string, unknown>): boolean {
  const value = params.dry_run ?? false;
  if (typeof value !== "boolean") {
    throw new ToolParameterError(
      'Expected parameter "dry_run" to be a boolean.',
    );
  }

  return value;
}

export async function readTextFileContent(
  files: WorkspaceFiles,
  filePath: string,
  inputPath = filePath,
  signal?: AbortSignal,
  expectedDeviceInode?: FileOpenOptions["expectedDeviceInode"],
): Promise<TextFileContent> {
  const { version } = await files.stat(filePath);
  const bytes = await files.readBounded({
    filePath,
    limit: EDIT_MAX_BYTES,
    label: "Edit original",
    noFollow: true,
    expectedDeviceInode,
    signal,
    expected: version,
  });
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    buffer.includes(0) ||
    isProbablyBinaryTextFile(
      filePath,
      buffer.subarray(0, TEXT_FILE_SAMPLE_BYTES),
    )
  ) {
    throw new BinaryTextFileError(inputPath);
  }
  const stripped = stripUtf8Bom(buffer);
  const text = decodeUtf8(stripped.textBuffer);
  return {
    original: buffer,
    version,
    bom: stripped.bom,
    encoding: "utf8",
    lineEnding: detectLineEnding(text),
    mtimeMs: Number(version[3]) / 1e6,
    path: filePath,
    sizeBytes: buffer.length,
    text,
  };
}

export function decodeUtf8(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      buffer,
    );
  } catch {
    throw new Error(
      "File is not valid UTF-8. Use Bash with an explicit encoding if needed.",
    );
  }
}

export interface FileOpenOptions {
  readonly noFollow?: boolean;
  readonly expectedDeviceInode?: {
    readonly dev: number | string;
    readonly ino: number | string;
  };
}

export function regularReadFlags(noFollow = false): number {
  return process.platform === "win32"
    ? constants.O_RDONLY
    : constants.O_RDONLY |
        constants.O_NONBLOCK |
        (noFollow ? constants.O_NOFOLLOW : 0);
}

export function assertOpenedIdentity(
  stats: BigIntStats,
  expected?: FileOpenOptions["expectedDeviceInode"],
): void {
  if (
    expected &&
    (stats.dev !== BigInt(expected.dev) || stats.ino !== BigInt(expected.ino))
  )
    throw new Error("File changed before it could be opened");
}

async function openRegularFile(
  filePath: string,
  signal?: AbortSignal,
  options?: FileOpenOptions,
): Promise<{ handle: FileHandle; stats: BigIntStats }> {
  signal?.throwIfAborted();
  const beforeOpen = await fs.stat(filePath);
  if (!beforeOpen.isFile()) throw new Error(`Path is not a file: ${filePath}`);
  signal?.throwIfAborted();
  // A FIFO may replace the regular path between stat and open. On POSIX,
  // nonblocking open lets fstat reject it without waiting for an external writer.
  const handle = await fs.open(filePath, regularReadFlags(options?.noFollow));
  try {
    signal?.throwIfAborted();
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile()) throw new Error(`Path is not a file: ${filePath}`);
    signal?.throwIfAborted();
    assertOpenedIdentity(stats, options?.expectedDeviceInode);
    return { handle, stats };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readBoundedFile(
  filePath: string,
  limit: number,
  label: string,
  signal?: AbortSignal,
  expected?: FileVersion,
  options?: FileOpenOptions,
): Promise<Buffer> {
  const { handle, stats } = await openRegularFile(filePath, signal, options);
  const size = Number(stats.size);
  try {
    if (expected) assertFileVersion(filePath, fileVersion(stats), expected);
    assertMutationBudget(label, size, limit);
    // A fixed capacity read also bounds allocation if the file grows after stat.
    const buffer = Buffer.alloc(Math.min(size + 1, limit + 1));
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
    assertMutationBudget(label, offset, limit);
    if (offset > size)
      throw new Error("File changed while reading; retry the operation.");
    signal?.throwIfAborted();
    if (expected)
      assertFileVersion(
        filePath,
        fileVersion(await handle.stat({ bigint: true })),
        expected,
      );
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export function readBackupBytes(
  filePath: string,
  version: FileVersion,
): Promise<Buffer> {
  return readBoundedFile(
    filePath,
    WRITE_MAX_BYTES,
    "File backup",
    undefined,
    version,
    { noFollow: true },
  );
}

export async function verifyFileParent(filePath: string): Promise<boolean> {
  const parent = path.dirname(filePath);
  try {
    return (await canonicalizePathTarget(parent)) === parent;
  } catch (error) {
    if (isNodeErrorCode(error, "ELOOP") || isNodeErrorCode(error, "ENOTDIR"))
      return false;
    throw error;
  }
}

export async function filePathKind(
  filePath: string,
): Promise<"file" | "absent" | "other"> {
  try {
    return (await fs.lstat(filePath)).isFile() ? "file" : "other";
  } catch (error) {
    if (isNodeErrorCode(error, "ENOTDIR") || isNodeErrorCode(error, "ELOOP"))
      return "other";
    if (isNodeErrorCode(error, "ENOENT")) return "absent";
    throw error;
  }
}

/** Callers checking multiple files can share one buffer across the whole pass. */
export async function hashFile(
  filePath: string,
  buffer: Buffer = Buffer.alloc(64 * 1024),
): Promise<{ hash: string; version: FileVersion; mode: number }> {
  const { handle, stats } = await openRegularFile(filePath, undefined, {
    noFollow: true,
  });
  try {
    const version = fileVersion(stats);
    const hash = createHash("sha256");
    const size = Number(stats.size);
    let position = 0;
    while (position < size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, size - position),
        position,
      );
      if (!bytesRead)
        throw new Error("File changed while reading; retry the operation.");
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    assertFileVersion(
      filePath,
      fileVersion(await handle.stat({ bigint: true })),
      version,
    );
    return {
      hash: hash.digest("hex"),
      version,
      mode: Number(stats.mode) & 0o777,
    };
  } finally {
    await handle.close();
  }
}

export async function deleteFileIfUnchanged(
  filePath: string,
  previous: FileVersion,
): Promise<void> {
  const stats = await fs.lstat(filePath, { bigint: true });
  if (!stats.isFile()) throw new Error(`Path is not a file: ${filePath}`);
  assertFileVersion(filePath, fileVersion(stats), previous);
  await fs.unlink(filePath);
}

// Validate the entire old target, including bytes beyond the optional diff preview.
export async function readWriteTarget(
  filePath: string,
  previewBudget: number,
  signal?: AbortSignal,
  options?: FileOpenOptions,
): Promise<{
  bom: boolean;
  mtimeMs: number;
  version: FileVersion;
  previewText?: string;
}> {
  const { handle, stats } = await openRegularFile(filePath, signal, options);
  try {
    const version = fileVersion(stats);
    const size = Number(stats.size);
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let previewText = size <= previewBudget ? "" : undefined;
    const buffer = Buffer.alloc(64 * 1024);
    let position = 0;
    let bom = false;
    if (isProbablyBinaryTextFile(filePath, Buffer.alloc(0)))
      throw new BinaryTextFileError(filePath);
    while (position < size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, size - position),
        position,
      );
      if (!bytesRead)
        throw new Error("File changed while reading; retry the operation.");
      const bytes = buffer.subarray(0, bytesRead);
      if (
        bytes.includes(0) ||
        (position === 0 &&
          detectBinarySample(bytes.subarray(0, TEXT_FILE_SAMPLE_BYTES)))
      )
        throw new BinaryTextFileError(filePath);
      if (position === 0) bom = hasUtf8Bom(bytes);
      const chunk = decoder.decode(bytes, { stream: true });
      if (previewText !== undefined) previewText += chunk;
      position += bytesRead;
    }
    decoder.decode();
    assertFileVersion(
      filePath,
      fileVersion(await handle.stat({ bigint: true })),
      version,
    );
    return { bom, mtimeMs: Number(stats.mtimeNs) / 1e6, version, previewText };
  } finally {
    await handle.close();
  }
}

export async function resolveWritableFile(
  environment: ToolExecutionEnvironment,
  inputPath: string,
): Promise<string> {
  const writePath = await environment.resolvePathForWrite(inputPath);
  try {
    await environment.fs.stat(writePath, { noFollow: true });
    return await environment.resolvePathForExisting(inputPath);
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) {
      return writePath;
    }
    throw error;
  }
}

/** Presence can change after approval, so this always queries the filesystem. */
export async function resolveExistingFileIfPresent(
  environment: ToolExecutionEnvironment,
  inputPath: string,
): Promise<string | undefined> {
  try {
    return await environment.resolvePathForExisting(inputPath, { fresh: true });
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

export async function resolveWritablePreview(
  environment: ToolExecutionEnvironment,
  inputPath: string,
): Promise<string> {
  const path = pathFor(environment.fs.paths);
  let candidate = inputPath;
  const suffix: string[] = [];
  for (;;) {
    try {
      return path.join(
        await environment.resolvePathForWrite(candidate),
        ...suffix,
      );
    } catch (error) {
      if (!isNodeErrorCode(error, "ENOENT")) throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      suffix.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
}

export function resolvePreviewPath(
  context: ToolExecutionContext,
  inputPath: string,
): string {
  return resolvePath(context, inputPath);
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stats = await fs.stat(filePath);
    return stats.isFile();
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

export async function writeWithFileHistory(
  context: ToolExecutionContext,
  filePath: string,
  content: string,
  previous: FileVersion | undefined,
  original?: Buffer | string,
): ReturnType<WorkspaceFiles["writeAtomic"]> {
  const environment = requireEnvironment(context);
  const files = environment.fs;
  const approved = environment.approvedWrite;
  if (approved || (environment.workspace && files.id !== "local")) {
    if (
      !approved ||
      JSON.stringify(approved.scope.version) !== JSON.stringify(previous)
    )
      throw new Error(
        "Approved version changed. Read the original file again.",
      );
    await approved.check();
  }
  if (environment.workspace && files.id !== "local") {
    return submitRemoteWrite(context, environment, {
      filePath,
      content,
      previous,
      signal: context.signal,
    });
  }
  const pending =
    files.id === "local"
      ? await context.fileHistory?.prepare({
          owner: context.owner,
          path: filePath,
          version: previous,
          original,
          readBounded: (input) =>
            files.readBounded({ ...input, signal: context.signal }),
        })
      : undefined;
  let written;
  try {
    if (pending) await approved?.check();
    context.signal.throwIfAborted();
    environment.assertCurrent?.();
    if (approved) approved.scope.sent = true;
    written = await files.writeAtomic({
      beforePublish: approved?.check,
      progress: approved?.progress,
      filePath,
      content,
      previous,
      signal: context.signal,
    });
  } catch (error) {
    await pending?.discard();
    throw error;
  }
  if (approved && written.metadataWarning)
    approved.progress.metadataWarning = written.metadataWarning;
  await pending?.commit(content);
  return written;
}

export async function writeTextFileAtomic(
  filePath: string,
  content: string | Buffer,
  previous: FileVersion | undefined,
  signal?: AbortSignal,
  mode?: number,
  beforePublish?: () => Promise<void>,
  progress?: RemoteWriteProgress,
): Promise<{
  version: FileVersion;
  mtimeMs?: number;
  sizeBytes: number;
  metadataWarning?: string;
}> {
  signal?.throwIfAborted();
  const directory = path.dirname(filePath);
  if (!beforePublish) await fs.mkdir(directory, { recursive: true });
  const tempPath = path.join(
    directory,
    `.ohbaby-tmp-${randomUUID()}-${path.basename(filePath)}`,
  );
  const sizeBytes = Buffer.byteLength(content);
  const parent = await fs.lstat(directory, { bigint: true });
  const temp = await fs.open(tempPath, "wx");
  let opened: BigIntStats | undefined;
  let staged: FileVersion;
  const checkStage = async (): Promise<void> => {
    const dir = await fs.lstat(directory, { bigint: true });
    const file = await fs.lstat(tempPath, { bigint: true });
    if (
      dir.dev !== parent.dev ||
      dir.ino !== parent.ino ||
      file.dev !== opened?.dev ||
      file.ino !== opened.ino
    )
      throw new Error("Temporary file or its parent changed.");
  };
  const cleanup = async (): Promise<boolean> => {
    try {
      await checkStage();
      await fs.unlink(tempPath);
      return true;
    } catch {
      return false;
    }
  };
  const warning = "Temporary file cleanup is unconfirmed.";
  try {
    try {
      opened = await temp.stat({ bigint: true });
      await temp.writeFile(content, "utf8");
      if (previous) {
        const target = await fs.stat(filePath, { bigint: true });
        assertFileVersion(filePath, fileVersion(target), previous);
        const currentMode = Number(target.mode);
        await temp.chmod(
          Buffer.isBuffer(content) ? currentMode & 0o777 : currentMode,
        );
      } else if (mode !== undefined) {
        await temp.chmod(mode & 0o777);
      }
    } finally {
      await temp.close();
    }
    staged = fileVersion(await fs.stat(tempPath, { bigint: true }));
    if (previous) {
      assertFileVersion(
        filePath,
        fileVersion(await fs.stat(filePath, { bigint: true })),
        previous,
      );
    }
    if (beforePublish) await beforePublish();
    await checkStage();
    signal?.throwIfAborted();
    if (progress) progress.status = "submitted";
    if (previous) await fs.rename(tempPath, filePath);
    else await fs.link(tempPath, filePath);
    if (progress) progress.status = "committed";
  } catch (error) {
    if (progress) progress.status = "rejected";
    if (!(await cleanup()))
      throw Object.assign(
        new Error("The file was not committed. " + warning, { cause: error }),
        {
          metadata: { stagingCleanupUnconfirmed: true },
        },
      );
    throw error;
  }
  // A successful hard link leaves a second name for the same inode.
  const leftover = !previous && !(await cleanup());
  try {
    const current = fileVersion(await fs.stat(filePath, { bigint: true }));
    // Publishing changes ctime. The inode, size and mtime must still be ours.
    if (staged.slice(0, 4).every((field, i) => field === current[i]))
      return {
        version: current,
        sizeBytes,
        mtimeMs: Number(current[3]) / 1e6,
        ...(leftover && { metadataWarning: warning }),
      };
  } catch {
    // The commit already succeeded even if metadata is no longer available.
  }
  return {
    // Retain our staged identity so another writer cannot become an unseen first write.
    version: staged,
    sizeBytes,
    metadataWarning:
      "Change committed; post-write metadata unavailable." +
      (leftover ? " " + warning : ""),
  };
}

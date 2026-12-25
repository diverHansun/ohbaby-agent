import fs from "node:fs/promises";
import path from "node:path";
import type { Stats } from "node:fs";
import {
  FILE_DOWNLOAD_MAX_BYTES,
  FILE_ERROR_CODES,
  FILE_IMAGE_PREVIEW_MAX_BYTES,
  FILE_LIST_MAX_ENTRIES,
  FILE_TEXT_PREVIEW_MAX_BYTES,
  isValidFileName,
  type DirectoryEntry,
  type FileImageMimeType,
} from "ohbaby-sdk";
import { errnoCode, fileError } from "./errors.js";
import {
  isInside,
  openVerifiedFile,
  resolveDirectory,
  reverifyFile,
  sameFile,
  type ResolvedRoot,
  type VerifiedFile,
} from "./path-guard.js";

const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
const STAT_CONCURRENCY = 16;
const CHUNK_BYTES = 64 * 1024;

/** Directories first, then case-insensitive natural order, raw name last. */
export function compareEntries(
  left: { readonly name: string; readonly directory: boolean },
  right: { readonly name: string; readonly directory: boolean },
): number {
  if (left.directory !== right.directory) return left.directory ? -1 : 1;
  return (
    collator.compare(left.name, right.name) ||
    (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
  );
}

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  map: (item: T) => Promise<R | undefined>,
): Promise<R[]> {
  const results: (R | undefined)[] = new Array<R | undefined>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      signal?.throwIfAborted();
      const index = next++;
      results[index] = await map(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results.filter((item): item is R => item !== undefined);
}

async function symlinkTargetKind(
  root: ResolvedRoot,
  physical: string,
): Promise<NonNullable<DirectoryEntry["symlinkTargetKind"]>> {
  try {
    const target = await fs.realpath(physical);
    if (!isInside(root.path, target)) return "outside";
    const stats = await fs.stat(target);
    return stats.isDirectory() ? "directory" : "file";
  } catch {
    return "broken";
  }
}

export interface DirectoryRead {
  readonly entries: readonly DirectoryEntry[];
  readonly truncated: boolean;
}

/** One level of a directory, bounded before any per-entry metadata I/O. */
export async function listDirectory(
  root: ResolvedRoot,
  dir: string,
  signal?: AbortSignal,
): Promise<DirectoryRead> {
  const directory = await resolveDirectory(root, dir);
  signal?.throwIfAborted();
  const dirents = await fs.readdir(directory.physical, { withFileTypes: true });
  // Names the protocol would reject later never become FileRefs.
  const candidates = dirents
    .filter((entry) => isValidFileName(entry.name))
    .filter((entry) => root.followLinks || !entry.isSymbolicLink())
    .map((entry) => ({
      name: entry.name,
      directory: entry.isDirectory(),
    }))
    .sort(compareEntries);
  const selected = candidates.slice(0, FILE_LIST_MAX_ENTRIES);
  const entries = await mapLimited(
    selected,
    STAT_CONCURRENCY,
    signal,
    async ({ name }): Promise<DirectoryEntry | undefined> => {
      const physical = path.join(directory.physical, name);
      let stats: Stats;
      try {
        stats = await fs.lstat(physical);
      } catch (error) {
        // Removed between readdir and lstat.
        if (errnoCode(error) === "ENOENT") return undefined;
        throw error;
      }
      const relative = dir === "" ? name : `${dir}/${name}`;
      const base = {
        name,
        path: relative,
        size: stats.size,
        modifiedAt: Math.trunc(stats.mtimeMs),
      };
      if (stats.isSymbolicLink()) {
        if (!root.followLinks) return undefined;
        return {
          ...base,
          kind: "symlink",
          symlinkTargetKind: await symlinkTargetKind(root, physical),
        };
      }
      if (stats.isDirectory()) return { ...base, kind: "directory" };
      if (stats.isFile()) return { ...base, kind: "file" };
      return undefined;
    },
  );
  signal?.throwIfAborted();
  const after = await resolveDirectory(root, dir);
  if (
    after.physical !== directory.physical ||
    !sameFile(after.stats, directory.stats)
  )
    throw fileError(
      FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
      "Directory changed while it was listed",
    );
  return { entries, truncated: candidates.length > selected.length };
}

export function rasterMimeType(bytes: Buffer): FileImageMimeType | undefined {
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

async function readUpTo(
  file: VerifiedFile,
  limit: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  // One extra byte proves growth past the limit after fstat.
  let buffer = Buffer.allocUnsafe(Math.min(file.stats.size, limit) + 1);
  let offset = 0;
  while (offset <= limit) {
    signal?.throwIfAborted();
    if (offset === buffer.length) {
      // The probe byte was present: the file grew after it was opened.
      const capacity = Math.min(limit + 1, Math.max(CHUNK_BYTES, offset * 2));
      const grown = Buffer.allocUnsafe(capacity);
      buffer.copy(grown);
      buffer = grown;
    }
    const { bytesRead } = await file.handle.read(
      buffer,
      offset,
      Math.min(CHUNK_BYTES, buffer.length - offset),
      offset,
    );
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

export type FilePreview =
  | {
      readonly kind: "text";
      readonly size: number;
      readonly modifiedAt: number;
      readonly text: string;
    }
  | {
      readonly kind: "image";
      readonly size: number;
      readonly modifiedAt: number;
      readonly mimeType: FileImageMimeType;
      readonly bytes: Uint8Array<ArrayBuffer>;
    }
  | {
      readonly kind: "binary" | "too-large";
      readonly size: number;
      readonly modifiedAt: number;
    };

function decodeText(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return undefined;
  }
}

/** The same magic-byte and UTF-8 rules apply to remote and local data. */
export function previewBytes(
  bytes: Buffer,
  meta: { size: number; modifiedAt: number },
  expectedMime = rasterMimeType(bytes),
): FilePreview {
  const limit = expectedMime
    ? FILE_IMAGE_PREVIEW_MAX_BYTES
    : FILE_TEXT_PREVIEW_MAX_BYTES;
  if (bytes.length > limit) return { kind: "too-large", ...meta };
  if (expectedMime && rasterMimeType(bytes) === expectedMime)
    return {
      kind: "image",
      ...meta,
      mimeType: expectedMime,
      bytes: new Uint8Array(bytes),
    };
  const text = expectedMime ? undefined : decodeText(bytes);
  return text === undefined
    ? { kind: "binary", ...meta }
    : { kind: "text", ...meta, text };
}

/**
 * Preview from the verified handle. Only magic-number raster images are
 * images; SVG and HTML are text, so they never render as active content.
 */
export async function readPreview(
  root: ResolvedRoot,
  relative: string,
  signal?: AbortSignal,
): Promise<FilePreview> {
  const file = await openVerifiedFile(root, relative);
  try {
    const meta = {
      size: file.stats.size,
      modifiedAt: Math.trunc(file.stats.mtimeMs),
    };
    const header = Buffer.alloc(12);
    const { bytesRead } = await file.handle.read(header, 0, 12, 0);
    const mimeType = rasterMimeType(header.subarray(0, bytesRead));
    const limit = mimeType
      ? FILE_IMAGE_PREVIEW_MAX_BYTES
      : FILE_TEXT_PREVIEW_MAX_BYTES;
    let result: FilePreview;
    if (file.stats.size > limit) result = { kind: "too-large", ...meta };
    else {
      const bytes = await readUpTo(file, limit, signal);
      if (bytes.length !== file.stats.size) {
        const latest = await file.handle.stat();
        meta.size =
          bytes.length > limit
            ? Math.max(bytes.length, latest.size)
            : bytes.length;
        meta.modifiedAt = Math.trunc(latest.mtimeMs);
      }
      result = previewBytes(bytes, meta, mimeType);
    }
    signal?.throwIfAborted();
    await reverifyFile(root, relative, file);
    return result;
  } finally {
    await file.handle.close().catch(() => undefined);
  }
}

export interface FileDownload {
  readonly size: number;
  readonly modifiedAt: number;
  readonly stream: ReadableStream<Uint8Array>;
}

/**
 * A download sends exactly the size seen at open time, never a grown tail.
 * `stillValid` runs before the first byte and before every chunk; a revoked
 * scope, client cancel, or early EOF stops the stream and closes the handle.
 */
export async function openDownload(
  root: ResolvedRoot,
  relative: string,
  stillValid: () => Promise<void> | void,
  signal?: AbortSignal,
): Promise<FileDownload> {
  signal?.throwIfAborted();
  const file = await openVerifiedFile(root, relative);
  let closing: Promise<void> | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const close = (): Promise<void> => {
    signal?.removeEventListener("abort", onAbort);
    return (closing ??= file.handle.close().catch(() => undefined));
  };
  const onAbort = (): void => {
    controller?.error(signal?.reason);
    void close();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    if (file.stats.size > FILE_DOWNLOAD_MAX_BYTES)
      throw fileError(
        FILE_ERROR_CODES.DOWNLOAD_TOO_LARGE,
        "File exceeds the 200 MiB download limit",
      );
    await reverifyFile(root, relative, file);
    await stillValid();
    signal?.throwIfAborted();
  } catch (error) {
    await close();
    throw error;
  }
  const size = file.stats.size;
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      async start(streamController): Promise<void> {
        controller = streamController;
        if (size === 0) {
          controller.close();
          await close();
        }
      },
      pull: async (controller): Promise<void> => {
        try {
          await stillValid();
          signal?.throwIfAborted();
          const chunk = new Uint8Array(Math.min(CHUNK_BYTES, size - offset));
          const { bytesRead } = await file.handle.read(
            chunk,
            0,
            chunk.length,
            offset,
          );
          await stillValid();
          if (closing) return;
          if (!bytesRead) throw new Error("File ended before its opened size");
          offset += bytesRead;
          controller.enqueue(chunk.subarray(0, bytesRead));
          if (offset === size) {
            controller.close();
            await close();
          }
        } catch (error) {
          controller.error(error);
          await close();
        }
      },
      cancel: close,
    },
    { highWaterMark: 0 },
  );
  return { size, modifiedAt: Math.trunc(file.stats.mtimeMs), stream };
}

/** RFC 5987 attachment header: ASCII fallback plus UTF-8 `filename*`. */
export function contentDisposition(fileName: string): string {
  const ascii =
    fileName.replace(/[^\x20-\x7e]|["\\%;]/gu, "_").trim() || "download";
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/gu,
    (character) =>
      `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

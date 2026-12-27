import { containsOrEqualPath } from "../../sandbox/boundary.js";
import { readRemoteSnapshot } from "../snapshot.js";
import type { RemoteBinding } from "./environment.js";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import { assertMutationBudget } from "../../tools/utils/mutation-budgets.js";
import { ToolParameterError } from "../../tools/utils/params.js";
import { MAX_READ_OUTPUT_BYTES } from "../../tools/utils/read-file-page.js";
import {
  BinaryTextFileError,
  decodeUtf8,
  detectLineEnding,
  isProbablyBinaryTextFile,
  type LineEnding,
  TEXT_FILE_SAMPLE_BYTES,
} from "../../tools/utils/text-files.js";
import {
  pathFor,
  pathKey,
  type TargetPathResult,
  type TargetPaths,
} from "../../utils/path-canonicalize.js";
import type {
  DirectoryEntry,
  FileInfo,
  FilePage,
  FileType,
  FileVersion,
  PageRequest,
  PathStat,
  ReadTarget,
  WorkspaceFiles,
  WriteResult,
  WriteTarget,
} from "../types.js";
import {
  ExecError,
  POST_WRITE_WARNING,
  type ExecClient,
  type ExecRequestOptions,
} from "./client.js";
import {
  directoryReceipt,
  type Fields,
  MAX_TARGET_PATHS,
  type PathStatReply,
  reportedError,
  type TargetPathReplies,
} from "./protocol.js";

type Client = Pick<ExecClient, "request" | "protocolError"> & {
  readonly info: Pick<
    ExecClient["info"],
    "platform" | "home" | "caseSensitive"
  > &
    Partial<Pick<ExecClient["info"], "ohbabyHome" | "capabilities">>;
};

function fileType(kind: unknown): FileType {
  return {
    isFile: () => kind === "file",
    isDirectory: () => kind === "directory",
    isSymbolicLink: () => kind === "symlink",
  };
}

function fileInfo(result: Fields): FileInfo {
  const version = result.version as FileVersion;
  return {
    ...fileType(result.kind),
    dev: Number(version[0]),
    ino: Number(version[1]),
    size: Number(version[2]),
    mtimeMs: Number(version[3]) / 1e6,
    version,
  };
}

function identity(
  expected: PageRequest["expectedDeviceInode"],
  version?: FileVersion,
): Fields | undefined {
  if (!expected) return undefined;
  const { dev, ino } = expected;
  if (
    [dev, ino].some((part) =>
      typeof part === "number"
        ? !Number.isSafeInteger(part)
        : !field.safeParse(part).success,
    )
  )
    throw new ExecError(
      "EINVAL",
      "Cannot represent the expected file identity exactly",
    );
  if (version && (String(dev) !== version[0] || String(ino) !== version[1]))
    throw new ExecError("VERSION_CONFLICT", "File identity changed");
  return { dev: String(dev), ino: String(ino) };
}

const CURSOR_LIMIT = 2048;
const BODY_LIMIT = MAX_READ_OUTPUT_BYTES - CURSOR_LIMIT - 256;
const field = z.string().regex(/^-?\d{1,40}$/u);
const cursor = z.object({
  v: z.literal(1),
  target: z.string(),
  version: z.tuple([field, field, field, field, field]),
  position: z.number().int().safe().positive(),
  line: z.number().int().safe().positive(),
  partial: z.boolean(),
});
type Cursor = z.infer<typeof cursor>;

function encode(value: Cursor): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function invalidCursor(): never {
  throw new ToolParameterError(
    "Invalid Read cursor. Pass the returned cursor unchanged.",
  );
}

function decode(raw: string, target: string): Cursor {
  if (raw.length > CURSOR_LIMIT) invalidCursor();
  let value: Cursor;
  try {
    value = cursor.parse(
      JSON.parse(Buffer.from(raw, "base64url").toString("utf8")),
    );
  } catch {
    invalidCursor();
  }
  if (
    target !== value.target ||
    value.line > value.position + 1 ||
    encode(value) !== raw
  )
    invalidCursor();
  return value;
}

interface ReadResult {
  bytes: Buffer;
  version: FileVersion;
  startByte: number;
  eof: boolean;
  bom: boolean;
  lineCount?: number;
  skippedLineEnding?: LineEnding;
}

// The executor finds the first line. The host accounts for line numbers and
// continuation labels before choosing the exact byte to resume at.
function page(
  input: PageRequest,
  target: string,
  prior: Cursor | undefined,
  result: ReadResult,
): FilePage {
  const { bytes, version, startByte } = result;
  const size = Number(version[2]);
  const firstLine = prior?.line ?? input.offset;
  let line = firstLine;
  let partial = prior?.partial ?? false;
  let used =
    startByte === 0 && bytes.subarray(0, 3).equals(Buffer.from("\uFEFF"))
      ? 3
      : 0;
  const rows: string[] = [];
  let budget = BODY_LIMIT;
  while (used < bytes.length && rows.length < input.limit) {
    const prefix = `${String(line)}${partial ? " [continued]" : ""}: `;
    if (budget < prefix.length + 5) break;
    budget -= prefix.length + (rows.length ? 1 : 0);
    const lf = bytes.indexOf(10, used);
    const end =
      lf < 0 ? bytes.length : lf > used && bytes[lf - 1] === 13 ? lf - 1 : lf;
    let stop = Math.min(end, used + budget);
    while (stop < end && (bytes[stop] & 0xc0) === 0x80) stop--;
    rows.push(prefix + bytes.toString("utf8", used, stop));
    budget -= stop - used;
    partial = stop < end || lf < 0;
    used = partial ? stop : lf + 1;
    if (partial) break;
    line++;
  }
  const position = startByte + used;
  const hasMore = position < size;
  const nextCursor = hasMore
    ? encode({ v: 1, target, version, position, line, partial })
    : undefined;
  const lineCount = rows.length
    ? line - (partial ? 0 : 1)
    : (result.lineCount ?? 0);
  // Count the skipped prefix, but not bytes left for the next formatted page.
  const skipped = result.skippedLineEnding;
  let lineEnding = detectLineEnding(bytes.toString("utf8", 0, used));
  if (skipped && skipped !== lineEnding)
    lineEnding = lineEnding === "none" ? skipped : "mixed";
  return {
    output:
      rows.join("\n") +
      (nextCursor
        ? `\n\n[More content${partial ? "; current line is partial" : ""}. Continue with cursor: ${nextCursor}]`
        : ""),
    version:
      rows.length || size === 0 || (size === 3 && firstLine === 1)
        ? version
        : undefined,
    metadata: {
      encoding: "utf8",
      hasMore,
      ...(!hasMore ? { lineCount } : {}),
      lineEnding,
      lineEndingScope: "scanned",
      mtimeMs: Number(version[3]) / 1e6,
      nextCursor,
      nextOffset: hasMore ? line : undefined,
      path: input.filePath,
      startLine: firstLine,
      shownLineCount: rows.length,
      sizeBytes: size,
    },
  };
}

// Only the host knows whether both spellings fit the same original root.
// Keep the request rooted at the approved object, even on a volume without
// stable file IDs. An external read must never opt into those legacy semantics.
export function directoryReadIdentity(
  access: ReadTarget,
  windows: boolean,
): Fields {
  const { dev, ino } = access.identity;
  return windows && !access.external
    ? { dev, ino, withinRoot: true }
    : { dev, ino };
}

export function remoteFiles(
  client: Client,
  {
    fsId,
    root,
    rootFor,
    scratch,
    read: access,
    planningWrite,
    write,
    ensureScratch,
    workspace,
    workspaceGrant,
    revoked,
    disconnected,
    check,
  }: RemoteBinding,
): WorkspaceFiles {
  const { platform, home, caseSensitive } = client.info;
  const paths: TargetPaths = {
    platform: platform === "win32" ? "win32" : "posix",
    home,
    caseSensitive,
  };
  const p = pathFor(paths);
  if (!fsId || fsId === "local" || !p.isAbsolute(root))
    throw new ExecError(
      "EINVAL",
      "Missing remote file system identity or absolute root",
    );

  if (write?.parent && !client.info.capabilities?.includes("fs.parentIdentity"))
    throw new ExecError(
      "PARENT_IDENTITY_UNSUPPORTED",
      "Parent identity is unavailable",
    );

  function approvedFile(path: string, expected: Fields | undefined): boolean {
    return (
      !!access &&
      access !== "metadata" &&
      access.kind === "file" &&
      access.path === path &&
      expected?.dev === access.identity.dev &&
      expected.ino === access.identity.ino
    );
  }

  function assertTarget(path: string): void {
    if (!p.isAbsolute(path))
      throw new ExecError("EINVAL", "Expected an absolute target path");
    if (access && platform === "win32" && !/^[a-z]:[\\/]/iu.test(path))
      throw new ExecError("EINVAL", "Expected a local drive");
  }

  async function request(
    op: string,
    path: string,
    params: Fields,
    options?: ExecRequestOptions,
  ): Promise<Fields> {
    assertTarget(path);
    let selected = rootFor?.(path) ?? root;
    if (access) {
      if (op === "fs.path" || op === "fs.stat" || op === "fs.pathStat") {
        // Only planning a direct scratch operation may prepare that directory.
        if (
          !planningWrite &&
          selected === scratch &&
          params.mode === "resourcePath"
        )
          await ensureScratch?.();
        selected = p.parse(path).root;
      } else if (write) {
        const { parent, version } = write;
        if (op === "fs.read" && path === write.path && version) {
          selected = path;
          params = {
            ...params,
            noFollow: true,
            expected: version,
            expectedDeviceInode: { dev: version[0], ino: version[1] },
          };
        } else if (
          (op === "fs.writeAtomic" &&
            path === write.path &&
            JSON.stringify(params.previous) === JSON.stringify(version)) ||
          (op === "fs.mkdir" &&
            (parent
              ? write.missingParents.includes(path)
              : p.dirname(write.path) === path &&
                !!write.missingParents.length))
        ) {
          if (parent) {
            if (p.dirname(path) !== parent.path || params.recursive)
              throw new ExecError("EINVAL", "Unapproved write parent");
            selected = parent.path;
            params = { ...params, parentIdentity: parent.identity };
          } else {
            if (!containsOrEqualPath(selected, path, paths))
              throw new ExecError("EACCES", "Path outside selected workspace");
            if (selected === scratch) await ensureScratch?.();
          }
        } else throw new ExecError("EACCES", "Unapproved write target");
      } else {
        if (access === "metadata" || access.path !== path)
          throw new ExecError("EACCES", "Unapproved read");
        selected = path;
        if (op === "fs.readdir" && access.kind === "directory") {
          if (client.info.capabilities?.includes("fs.readIdentity"))
            params = {
              ...params,
              expectedDeviceInode: directoryReadIdentity(
                access,
                platform === "win32",
              ),
            };
          else if (access.external)
            throw new ExecError(
              "READ_IDENTITY_UNSUPPORTED",
              "External directory identity unavailable",
            );
        } else if (
          op !== "fs.read" ||
          !params.noFollow ||
          !approvedFile(path, params.expectedDeviceInode as Fields | undefined)
        ) {
          throw new ExecError("EACCES", "Unapproved operation");
        }
      }
    } else {
      if (!containsOrEqualPath(selected, path, paths))
        throw new ExecError("EACCES", "Path outside selected workspace");
      if (selected === scratch) await ensureScratch?.();
    }
    return send(op, { ...params, root: selected, path }, options);
  }

  async function send(
    op: string,
    params: Fields,
    options?: ExecRequestOptions,
  ): Promise<Fields> {
    const targetRevoked = write?.targetRevoked;
    const result = await client.request(op, params, {
      ...options,
      dispatch:
        op === "fs.mkdir" || op === "fs.writeAtomic" ? write : undefined,
      check,
      revoked:
        targetRevoked && revoked
          ? AbortSignal.any([revoked, targetRevoked])
          : (targetRevoked ?? revoked),
      signal:
        disconnected && options?.signal
          ? AbortSignal.any([options.signal, disconnected])
          : (disconnected ?? options?.signal),
    });
    // A grant may expire after the final frame and before tool delivery.
    if (access && op !== "fs.writeAtomic" && op !== "fs.mkdir") {
      check?.();
      revoked?.throwIfAborted();
      disconnected?.throwIfAborted();
      options?.signal?.throwIfAborted();
    }
    return result;
  }

  async function query(path: string, mode: string): Promise<string> {
    const result = (await request("fs.path", path, { mode })).path as string;
    return verified(path, result);
  }

  function verified(path: string, result: string): string {
    if (
      access &&
      (!p.isAbsolute(result) ||
        (platform === "win32" &&
          (!/^[a-z]:[\\/]/iu.test(result) ||
            p.parse(result).root.toLowerCase() !==
              p.parse(path).root.toLowerCase())))
    )
      throw new ExecError("EINVAL", "Unverified drive transition");
    return result;
  }

  async function pathStat(
    target: string,
    mode: "realpath" | "targetPath",
  ): Promise<PathStat> {
    const result = await request("fs.pathStat", target, { mode });
    const { path: resolved, error } = result as PathStatReply;
    const path = verified(target, resolved);
    return error
      ? { path, error: reportedError(error) }
      : { path, info: fileInfo(result) };
  }

  async function settle(
    lookup: () => string | Promise<string>,
  ): Promise<TargetPathResult> {
    try {
      return { path: await lookup() };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { error };
    }
  }

  async function targetPaths(
    targets: readonly string[],
  ): Promise<TargetPathResult[]> {
    if (targets.length <= 1)
      return Promise.all(
        targets.map((path) => settle(() => query(path, "targetPath"))),
      );
    let size = MAX_TARGET_PATHS;
    if (targets.length <= size) {
      const items = targets.map((path) => {
        assertTarget(path);
        return { root: p.parse(path).root, path };
      });
      try {
        const reply = await send("fs.targetPaths", { items });
        const results = reply.results as TargetPathReplies;
        return await Promise.all(
          results.map((result, i) =>
            settle(() => {
              if (result.error) throw reportedError(result.error);
              return verified(targets[i], result.path);
            }),
          ),
        );
      } catch (error) {
        // Only an oversized batch frame, in either direction, reports this.
        if (!(error instanceof ExecError) || error.code !== "LIMIT_EXCEEDED")
          throw error;
        size = Math.ceil(targets.length / 2);
      }
    }
    return [
      ...(await targetPaths(targets.slice(0, size))),
      ...(await targetPaths(targets.slice(size))),
    ];
  }

  async function read(
    path: string,
    params: Fields,
    budget: number,
    signal?: AbortSignal,
  ): Promise<ReadResult> {
    signal?.throwIfAborted();
    if (
      params.mode !== "bytes" &&
      isProbablyBinaryTextFile(path, Buffer.alloc(0))
    )
      throw new BinaryTextFileError(path);
    const chunks: Buffer[] = [];
    let total = 0;
    let result: Fields;
    try {
      result = await request("fs.read", path, params, {
        signal,
        onEvent(_kind, data): void {
          const chunk = Buffer.from(data.base64 as string, "base64");
          total += chunk.length;
          if (total > budget)
            client.protocolError("Read exceeded requested byte budget");
          chunks.push(chunk);
        },
      });
    } catch (err) {
      if (err instanceof ExecError && err.code === "INVALID_CURSOR")
        invalidCursor();
      if (err instanceof ExecError && err.code === "BINARY_FILE")
        throw new BinaryTextFileError(path);
      throw err;
    }
    const version = result.version as FileVersion;
    const expectedId = params.expectedDeviceInode as Fields | undefined;
    if (
      expectedId &&
      (expectedId.dev !== version[0] || expectedId.ino !== version[1])
    )
      throw new ExecError("VERSION_CONFLICT", "File identity changed");
    const size = Number(version[2]);
    const startByte = result.startByte as number;
    const eof = result.eof === true;
    const omitted = params.mode === "writeTarget" && size > budget;
    if (
      !Number.isSafeInteger(size) ||
      startByte + total > size ||
      ((params.mode === "writeTarget" || params.startLine === 1) &&
        startByte !== 0) ||
      (params.offset !== undefined && startByte !== params.offset) ||
      (omitted ? total !== 0 || !eof : eof !== (startByte + total === size)) ||
      (!eof && total === 0 && params.mode === "lines")
    )
      client.protocolError("Inconsistent read receipt");
    const expected = params.expected as FileVersion | undefined;
    if (expected?.some((field, i) => version[i] !== field))
      throw new ExecError(
        "VERSION_CONFLICT",
        "File has changed. Read the file again.",
      );
    const bytes = Buffer.concat(chunks, total);
    if (
      params.mode !== "bytes" &&
      (bytes.includes(0) ||
        (startByte === 0 &&
          (eof || bytes.length >= TEXT_FILE_SAMPLE_BYTES) &&
          isProbablyBinaryTextFile(
            path,
            bytes.subarray(0, TEXT_FILE_SAMPLE_BYTES),
          )))
    )
      throw new BinaryTextFileError(path);
    if (params.mode === "lines" && !isUtf8(bytes))
      client.protocolError("Invalid text page");
    return {
      bytes,
      startByte,
      version,
      eof,
      lineCount: result.lineCount as number | undefined,
      skippedLineEnding: result.skippedLineEnding as LineEnding | undefined,
      bom: result.bom === true,
    };
  }

  return {
    id: fsId,
    verifiesSearchIdentity:
      client.info.capabilities?.includes("fs.readIdentity"),
    paths,
    ...(access && {
      sensitiveLocations: () => ({
        config: p.join(home, ".ohbaby"),
        data: client.info.ohbabyHome,
      }),
      ...(client.info.capabilities?.includes("fs.targetPaths") && {
        targetPaths,
      }),
      ...(client.info.capabilities?.includes("fs.pathStat") && { pathStat }),
    }),
    realpath: (path) => query(path, "realpath"),
    targetPath: (path) => query(path, "targetPath"),
    resourcePath: (path) => query(path, "resourcePath"),
    async stat(path, options): Promise<FileInfo> {
      return fileInfo(
        await request("fs.stat", path, {
          noFollow: options?.noFollow ?? false,
        }),
      );
    },
    async mkdir(path, options): Promise<void> {
      const receipt = await request(
        "fs.mkdir",
        path,
        {
          recursive: options?.recursive ?? false,
        },
        { signal: options?.signal, writeProgress: options?.progress },
      );
      if (write?.parent) {
        const parsed = directoryReceipt.safeParse(receipt);
        if (!parsed.success || parsed.data.path !== path)
          throw new ExecError(
            "PROTOCOL_ERROR",
            "Missing directory identity",
            true,
          );
        write.parent = parsed.data;
      }
    },
    async readdir(path, limit = Infinity): Promise<DirectoryEntry[]> {
      const entries: DirectoryEntry[] = [];
      const result = await request(
        "fs.readdir",
        path,
        {},
        {
          onEvent(_kind, data): void {
            for (const entry of data.entries as {
              name: string;
              kind: string;
            }[]) {
              if (entries.length >= limit) break;
              entries.push({ name: entry.name, ...fileType(entry.kind) });
            }
          },
        },
      );
      return result.skipped
        ? Object.assign(entries, { skipped: result.skipped as number })
        : entries;
    },
    async digest(path, expected, signal): Promise<string> {
      const hash = createHash("sha256");
      let offset = 0;
      for (;;) {
        const { bytes, eof } = await read(
          path,
          {
            mode: "bytes",
            offset,
            limit: 1024 * 1024,
            expected,
            expectedDeviceInode:
              access && access !== "metadata"
                ? identity(access.identity, expected)
                : undefined,
            noFollow: true,
          },
          1024 * 1024,
          signal,
        );
        hash.update(bytes);
        offset += bytes.length;
        if (eof) return hash.digest("hex");
        if (!bytes.length) client.protocolError("Incomplete verification read");
      }
    },
    async readSnapshot(input, identity): Promise<FilePage> {
      if (!approvedFile(input.filePath, identity))
        throw new ExecError("EACCES", "Unapproved read");
      return readRemoteSnapshot(client, input, identity, {
        check,
        revoked,
        disconnected,
      });
    },
    async readPage(input): Promise<FilePage> {
      const { filePath, offset, limit, signal, expectedDeviceInode } = input;
      signal.throwIfAborted();
      const target = createHash("sha256")
        .update(
          JSON.stringify([
            fsId,
            root,
            workspace,
            workspaceGrant,
            pathKey(filePath, paths),
          ]),
        )
        .digest("hex");
      const prior =
        input.cursor === undefined ? undefined : decode(input.cursor, target);
      const result = await read(
        filePath,
        {
          mode: "lines",
          lineLimit: limit,
          byteLimit: MAX_READ_OUTPUT_BYTES,
          expectedDeviceInode: identity(expectedDeviceInode, prior?.version),
          noFollow: expectedDeviceInode !== undefined,
          ...(prior
            ? {
                offset: prior.position,
                partial: prior.partial,
                expected: prior.version,
              }
            : { startLine: offset }),
        },
        MAX_READ_OUTPUT_BYTES,
        signal,
      );
      return page(input, target, prior, result);
    },
    async readBounded(input): Promise<Uint8Array> {
      const {
        filePath,
        limit,
        signal,
        expected,
        expectedDeviceInode,
        noFollow,
      } = input;
      const result = await read(
        filePath,
        {
          mode: "bytes",
          offset: 0,
          limit,
          noFollow: noFollow ?? false,
          expected,
          expectedDeviceInode: identity(expectedDeviceInode, expected),
        },
        limit,
        signal,
      );
      assertMutationBudget(input.label, Number(result.version[2]), limit);
      if (!result.eof) client.protocolError("Incomplete bounded read");
      return result.bytes;
    },
    async readWriteTarget({
      filePath,
      previewBudget,
      signal,
      noFollow,
      expectedDeviceInode,
    }): Promise<WriteTarget> {
      // The new content alone may already exceed the combined diff budget.
      const budget = Math.max(0, previewBudget);
      const { version, bytes, bom, eof } = await read(
        filePath,
        {
          mode: "writeTarget",
          previewBudget: budget,
          noFollow,
          expectedDeviceInode: identity(expectedDeviceInode),
        },
        budget,
        signal,
      );
      if (!eof) client.protocolError("Incomplete write target scan");
      return {
        version,
        mtimeMs: Number(version[3]) / 1e6,
        bom,
        previewText:
          Number(version[2]) <= previewBudget ? decodeUtf8(bytes) : undefined,
      };
    },
    async writeAtomic({
      progress,
      filePath,
      content,
      previous,
      mode,
      signal,
    }): Promise<WriteResult> {
      signal?.throwIfAborted();
      const upload =
        typeof content === "string"
          ? Buffer.from(content, "utf8")
          : Buffer.from(content);
      const { version, metadataWarning } = await request(
        "fs.writeAtomic",
        filePath,
        { sizeBytes: upload.length, previous, mode },
        { signal, upload, writeProgress: progress },
      );
      const value = version as FileVersion;
      return {
        version: value,
        sizeBytes: upload.length,
        ...(metadataWarning !== undefined
          ? {
              metadataWarning: POST_WRITE_WARNING,
            }
          : { mtimeMs: Number(value[3]) / 1e6 }),
      };
    },
  };
}

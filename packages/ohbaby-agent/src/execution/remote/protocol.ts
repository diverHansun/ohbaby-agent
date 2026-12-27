import { posix, win32 } from "node:path";
import { z } from "zod";
import {
  MAX_READ_OUTPUT_BYTES,
  MAX_READ_SCAN_BYTES,
} from "../../tools/utils/read-limits.js";

export type Fields = Record<string, unknown>;
export const SEND_BYTES = 64 * 1024;
const MAX_BODY = 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class ExecError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly sent = false,
    readonly outcomeUnknown = false,
    readonly path?: string,
    readonly syscall?: string,
    readonly protocol?: number,
    readonly origin?: "os" | "constraint",
  ) {
    super(message);
    this.name = "ExecError";
  }
}

const id = z.number().int().safe().positive();
const size = z.number().int().safe().nonnegative();
const fields = z.record(z.unknown());
const failure = {
  code: z.string().min(1),
  message: z.string(),
  path: z.string().optional(),
  syscall: z.string().optional(),
  origin: z.enum(["os", "constraint"]).optional().catch(undefined),
};
const reply = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping") }).strict(),
  z.object({ type: z.literal("event"), id, kind: z.string(), data: fields }),
  z.object({ type: z.literal("result"), id, value: fields }),
  z.object({
    type: z.literal("error"),
    id,
    ...failure,
    protocol: id.optional(),
  }),
]);
export type Reply = z.infer<typeof reply>;

/** A failure reported by the executor, for a whole request or one batch item. */
export function reportedError(
  error: z.infer<z.ZodObject<typeof failure>> & { protocol?: number },
): ExecError {
  return new ExecError(
    error.code,
    error.message,
    true,
    false,
    error.path,
    error.syscall,
    error.protocol,
    error.origin,
  );
}

const info = z.object({
  protocol: z.literal(1),
  executorVersion: z.string().min(1),
  platform: z.enum(["darwin", "linux", "win32"]),
  arch: z.enum(["x64", "arm64"]),
  home: z.string(),
  ohbabyHome: z.string().optional(),
  caseSensitive: z.boolean(),
  shellPath: z.string().nullable(),
  cleanupMode: z.enum([
    "linuxSupervisor",
    "processGroup",
    "windowsJob",
    "none",
  ]),
  capabilities: z.array(z.string()),
  writeWindowBytes: id.optional(),
  heartbeatMs: id.max(Math.floor(0x7fffffff / 3)),
});
export type ExecInfo = z.infer<typeof info>;
export type ExpectedTarget = Pick<
  ExecInfo,
  "executorVersion" | "platform" | "arch"
>;

export function validateHello(
  value: Fields,
  expected: ExpectedTarget,
): ExecInfo {
  const data = info.parse(value);
  const paths = data.platform === "win32" ? win32 : posix;
  if (
    data.executorVersion !== expected.executorVersion ||
    data.platform !== expected.platform ||
    data.arch !== expected.arch ||
    !paths.isAbsolute(data.home) ||
    (data.shellPath !== null && !paths.isAbsolute(data.shellPath)) ||
    (data.capabilities.includes("exec") &&
      (!data.shellPath || data.cleanupMode === "none")) ||
    (data.capabilities.includes("fs.writeAtomic") && !data.writeWindowBytes)
  ) {
    throw new ExecError(
      "INVALID_HELLO",
      "Executor identity or capabilities do not match",
    );
  }
  // An unsupported scratch root must not disable unrelated workspace tools.
  // A trailing separator is valid in a directory name. Keep its canonical
  // spelling for both sensitive-data filtering and scratch ownership.
  const root = data.ohbabyHome;
  if (
    root &&
    paths.isAbsolute(root) &&
    !root.includes("\0") &&
    (data.platform !== "win32" || /^[a-z]:[\\/]/iu.test(root)) &&
    !root.split(paths === win32 ? /[\\/]/u : /\//u).includes("..")
  ) {
    data.ohbabyHome = paths.resolve(root);
  } else {
    delete data.ohbabyHome;
  }
  return data;
}

export function encodeFrame(value: Fields): Buffer {
  let body: string;
  try {
    // JSON.stringify escapes lone UTF-16 surrogates, which Rust cannot decode.
    // Reject only this request before it can damage a shared stream.
    body = JSON.stringify(value, (key, item: unknown) => {
      if (
        /\p{Surrogate}/u.test(key) ||
        (typeof item === "string" && /\p{Surrogate}/u.test(item))
      )
        throw new Error("Invalid Unicode");
      return item;
    });
  } catch {
    throw new ExecError("EINVAL", "Cannot encode execution request");
  }
  const length = Buffer.byteLength(body);
  if (length + 4 > SEND_BYTES) {
    throw new ExecError(
      "LIMIT_EXCEEDED",
      "Execution request exceeds the frame budget",
    );
  }
  const frame = Buffer.allocUnsafe(length + 4);
  frame.writeUInt32BE(length);
  frame.write(body, 4);
  return frame;
}

/** Keep only the current partial frame. Never scan past a corrupt header. */
export class FrameDecoder {
  private readonly header = Buffer.allocUnsafe(4);
  private buffer = this.header;
  private offset = 0;

  finish(): void {
    if (this.offset || this.buffer !== this.header)
      throw new ExecError("PROTOCOL_ERROR", "Incomplete execution frame");
  }

  push(bytes: Uint8Array, receive: (reply: Reply) => void): void {
    let pos = 0;
    while (pos < bytes.length) {
      const count = Math.min(
        bytes.length - pos,
        this.buffer.length - this.offset,
      );
      this.buffer.set(bytes.subarray(pos, pos + count), this.offset);
      pos += count;
      this.offset += count;
      if (this.offset !== this.buffer.length) continue;
      this.offset = 0;
      if (this.buffer === this.header) {
        const length = this.header.readUInt32BE();
        if (!length || length > MAX_BODY) {
          throw new ExecError("PROTOCOL_ERROR", "Invalid frame length");
        }
        this.buffer = Buffer.allocUnsafe(length);
      } else {
        const body = this.buffer;
        this.buffer = this.header;
        receive(reply.parse(JSON.parse(utf8.decode(body))));
      }
    }
  }
}

const device = z.string().regex(/^-?\d{1,40}$/u);
export const directoryReceipt = z.object({
  path: z.string(),
  identity: z.object({
    dev: device,
    ino: z.string().regex(/^[1-9]\d{0,39}$/u),
  }),
});
export const MAX_TARGET_PATHS = 16;
/** One entry per requested item, in order. Never both a path and an error. */
const targetPathResults = z
  .array(
    z.union([
      z.object({ path: z.string(), error: z.undefined() }),
      z.object({ path: z.undefined(), error: z.object(failure) }),
    ]),
  )
  .min(1)
  .max(MAX_TARGET_PATHS);
export type TargetPathReplies = z.infer<typeof targetPathResults>;
const version = z.array(z.string().regex(/^-?\d+$/)).length(5);
const kind = z.enum(["file", "directory", "symlink", "other"]);
/** The path resolved, with either its state or why that state is unknown. */
const pathStat = z.union([
  z.object({ path: z.string(), kind, version, error: z.undefined() }),
  z.object({
    path: z.string(),
    kind: z.undefined(),
    version: z.undefined(),
    error: z.object(failure),
  }),
]);
export type PathStatReply = z.infer<typeof pathStat>;
const exit = z.object({
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
});
const output = z.object({ outputComplete: z.boolean() });
const command = exit.merge(output).extend({
  cleanup: z.enum(["confirmed", "unconfirmed"]),
  terminatedChildren: z.boolean(),
});
const read = z.object({
  startByte: size,
  sizeBytes: size,
  version,
  eof: z.boolean(),
  skippedLineEnding: z.enum(["LF", "CRLF", "mixed"]).optional(),
});
export const snapshotReceipt = z
  .object({
    startByte: size.max(MAX_READ_SCAN_BYTES),
    sizeBytes: size.max(MAX_READ_OUTPUT_BYTES),
    scannedBytes: size.max(MAX_READ_SCAN_BYTES),
    stopReason: z.enum(["eof", "lineLimit", "byteLimit"]),
  })
  .strict();
const written = z.object({
  version,
  sizeBytes: size,
  metadataWarning: z.string().optional(),
});
const entries = z.array(z.object({ name: z.string(), kind }));

function check(valid: boolean): asserts valid {
  if (!valid)
    throw new ExecError("PROTOCOL_ERROR", "Invalid execution response");
}

function binary(value: unknown): number {
  check(typeof value === "string");
  const bytes = Buffer.from(value, "base64");
  check(bytes.length > 0 && bytes.toString("base64") === value);
  return bytes.length;
}

/** Validate stream order while retaining only counters, never file contents. */
export class ResponseState {
  private exit?: z.infer<typeof exit>;
  private complete?: boolean;
  private start?: number;
  private count = 0;

  constructor(
    private readonly op: string,
    private readonly mode: unknown,
    /** The created directory, or how many targets must be answered. */
    private readonly expected?: unknown,
  ) {}

  event(name: string, data: Fields): void {
    switch (this.op) {
      case "exec":
        if (name === "exit") {
          check(!this.exit);
          this.exit = exit.parse(data);
        } else if (name === "outputClosed") {
          check(this.complete === undefined);
          this.complete = output.parse(data).outputComplete;
        } else {
          check(
            (name === "stdout" || name === "stderr") &&
              this.complete === undefined,
          );
          binary(data.base64);
        }
        break;
      case "fs.readdir":
        check(name === "entries");
        this.count += entries.parse(data.entries).length;
        break;
      case "fs.readSnapshot":
      case "fs.read":
        check(name === "fileChunk");
        this.start ??= size.parse(data.offset);
        check(data.offset === this.start + this.count);
        this.count += binary(data.base64);
        if (this.op === "fs.readSnapshot")
          check(
            this.count <= MAX_READ_OUTPUT_BYTES &&
              this.start + this.count <= MAX_READ_SCAN_BYTES,
          );
        break;
      case "search.grep":
        check(name === "matches" || name === "fileCounts");
        break;
      case "search.glob":
        check(name === "paths");
        break;
      default:
        check(false);
    }
  }

  result(value: Fields): void {
    switch (this.op) {
      case "exec": {
        const result = command.parse(value);
        check(
          result.exitCode === this.exit?.exitCode &&
            result.signal === this.exit.signal &&
            result.outputComplete === this.complete,
        );
        break;
      }
      case "fs.path":
        z.string().parse(value.path);
        break;
      case "fs.targetPaths": {
        const results = targetPathResults.parse(value.results);
        check(results.length === this.expected);
        value.results = results;
        break;
      }
      case "fs.pathStat":
        value.error = pathStat.parse(value).error;
        break;
      case "fs.stat":
        kind.parse(value.kind);
        version.parse(value.version);
        break;
      case "fs.readSnapshot": {
        const { startByte, sizeBytes, scannedBytes, stopReason } =
          snapshotReceipt.parse(value);
        const end = startByte + sizeBytes;
        check(this.start === undefined || this.start === startByte);
        check(this.count === sizeBytes && end <= scannedBytes);
        if (stopReason === "eof") check(end === scannedBytes);
        else {
          check(sizeBytes > 0);
          // At the scan ceiling there may be no room for an EOF probe.
          if (stopReason === "lineLimit") check(end < scannedBytes);
          else
            check(
              scannedBytes === MAX_READ_SCAN_BYTES ||
                (end < scannedBytes && sizeBytes >= MAX_READ_OUTPUT_BYTES - 3),
            );
        }
        break;
      }
      case "fs.read": {
        const result = read.parse(value);
        check(this.start === undefined || this.start === result.startByte);
        check(result.sizeBytes === this.count);
        if (this.mode === "writeTarget") z.boolean().parse(value.bom);
        break;
      }
      case "fs.readdir":
        size.optional().parse(value.skipped);
        check(value.count === this.count);
        break;
      case "fs.mkdir":
        if (this.expected !== undefined)
          check(directoryReceipt.parse(value).path === this.expected);
        break;
      case "fs.writeAtomic": {
        written.parse(value);
        break;
      }
    }
  }
}

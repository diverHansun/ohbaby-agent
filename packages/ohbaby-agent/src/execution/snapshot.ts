import { isUtf8 } from "node:buffer";
import { ToolParameterError } from "../tools/utils/params.js";
import { MAX_READ_OUTPUT_BYTES } from "../tools/utils/read-limits.js";
import {
  BinaryTextFileError,
  isProbablyBinaryTextFile,
  MAX_READ_LIMIT,
  TEXT_FILE_SAMPLE_BYTES,
} from "../tools/utils/text-files.js";
import type { FilePage, PageRequest } from "./types.js";
import { ExecError, snapshotReceipt, type Fields } from "./remote/protocol.js";
import type { ExecClient } from "./remote/client.js";
import type { RemoteBinding } from "./remote/environment.js";
import { SnapshotError } from "./remote/diagnostics.js";

const MODEL = "/sys/firmware/devicetree/base/model";
const DEADLINE_MS = 5000;

export interface SnapshotIdentity {
  readonly dev: string;
  readonly ino: string;
}

// Unknown procfs/sysfs nodes may block or consume events even when stat
// reports a regular file. Do not send them to the static reader.
export function isLinuxSystemPath(platform: string, path: string): boolean {
  return (
    platform === "linux" &&
    (path.startsWith("/proc/") || path.startsWith("/sys/"))
  );
}

// Only the canonical object approved by the caller is eligible. The reader
// additionally checks the mount, file type and pinned handle before reading.
export function isSnapshotTarget(platform: string, path: string): boolean {
  return (
    platform === "linux" &&
    (path === "/proc/cpuinfo" ||
      path === MODEL ||
      /^\/sys\/devices\/(?:[^/]+\/)*thermal_zone[0-9]+\/temp$/u.test(path))
  );
}

export type SnapshotReader = (
  params: Fields,
  signal: AbortSignal,
  receive: (data: Fields) => void,
) => Promise<Fields>;

export async function snapshotPage(
  input: PageRequest,
  identity: SnapshotIdentity,
  read: SnapshotReader,
  invalid: (message: string) => never,
): Promise<FilePage> {
  const { filePath, offset, limit } = input;
  input.signal.throwIfAborted();
  if (input.cursor !== undefined)
    throw new ToolParameterError(
      "Snapshots cannot resume from a cursor. Read again for a new sample.",
    );
  const model = filePath === MODEL;
  const timer = new AbortController();
  const deadline = performance.now() + DEADLINE_MS;
  const timeout = setTimeout(() => {
    timer.abort(new SnapshotError("TIMEOUT"));
  }, DEADLINE_MS);
  const signal = AbortSignal.any([input.signal, timer.signal]);
  const chunks: Buffer[] = [];
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = (): void => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Snapshot cancelled"),
      );
    };
    signal.addEventListener("abort", abort, { once: true });
  });
  let raw: Fields;
  try {
    raw = await Promise.race([
      stopped,
      read(
        {
          root: filePath,
          path: filePath,
          expectedDeviceInode: identity,
          startLine: model ? 1 : offset,
          lineLimit: model ? MAX_READ_LIMIT : limit,
        },
        signal,
        (data) => {
          if (!signal.aborted)
            chunks.push(Buffer.from(data.base64 as string, "base64"));
        },
      ),
    ]);
  } catch (error) {
    if (timer.signal.aborted) throw new SnapshotError("TIMEOUT");
    if (error instanceof ExecError && error.code === "BINARY_FILE")
      throw new BinaryTextFileError(filePath);
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    clearTimeout(timeout);
  }
  input.signal.throwIfAborted();
  if (performance.now() >= deadline || timer.signal.aborted)
    throw new SnapshotError("TIMEOUT");
  const receipt = snapshotReceipt.parse(raw);
  const { startByte, sizeBytes, scannedBytes, stopReason } = receipt;
  let bytes = Buffer.concat(chunks);
  if (
    bytes.length !== sizeBytes ||
    (model || offset === 1
      ? startByte !== 0
      : sizeBytes > 0 && startByte < offset - 1) ||
    (model && stopReason !== "eof")
  )
    invalid("Inconsistent snapshot selection");
  if (model && bytes.at(-1) === 0) bytes = bytes.subarray(0, -1);
  if (
    (model && !bytes.length) ||
    bytes.includes(0) ||
    !isUtf8(bytes) ||
    // Match static reads. A short selection may not represent the initial
    // sample the executor used to determine the control character ratio.
    (startByte === 0 &&
      (stopReason === "eof" || bytes.length >= TEXT_FILE_SAMPLE_BYTES) &&
      isProbablyBinaryTextFile(
        filePath,
        bytes.subarray(0, TEXT_FILE_SAMPLE_BYTES),
      ))
  )
    throw new BinaryTextFileError(filePath);
  const text = bytes.toString("utf8");
  const lines = (startByte === 0 ? text.replace(/^\uFEFF/u, "") : text).split(
    "\n",
  );
  const ended = lines.at(-1) === "";
  if (ended) lines.pop();
  if (
    !model &&
    (lines.length > limit ||
      (stopReason === "lineLimit" && (!ended || lines.length !== limit)))
  )
    invalid("Inconsistent snapshot line limit");
  // Keep the transmission counts intact when selecting a validated property
  // or shortening a page to account for line numbers and the notice.
  const from = model ? offset - 1 : 0;
  const rows: string[] = [];
  let reason = stopReason;
  let partial = reason === "byteLimit" && !ended;
  let budget = MAX_READ_OUTPUT_BYTES - 128;
  for (let i = from; i < lines.length; i++) {
    if (rows.length === limit) {
      reason = "lineLimit";
      break;
    }
    const prefix = String(offset + rows.length) + ": ";
    const line =
      ended || i < lines.length - 1 ? lines[i].replace(/\r$/u, "") : lines[i];
    const available = budget - prefix.length - Number(rows.length > 0);
    const length = Buffer.byteLength(line);
    if (length > available) {
      reason = "byteLimit";
      partial = false;
      if (available > 0) {
        const buffer = Buffer.from(line);
        let end = available;
        while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
        if (end > 0) {
          rows.push(prefix + buffer.toString("utf8", 0, end));
          partial = true;
        }
      }
      break;
    }
    rows.push(prefix + line);
    budget = available - length;
  }
  const hasMore = reason !== "eof";
  const notice = hasMore
    ? "\n\n[Snapshot truncated" +
      (partial ? "; last line is incomplete" : "") +
      ". Read again for a new sample.]"
    : "";
  return {
    output: rows.join("\n") + notice,
    metadata: {
      path: filePath,
      snapshot: true,
      encoding: "utf8",
      startLine: offset,
      shownLineCount: rows.length,
      startByte,
      returnedBytes: sizeBytes,
      scannedBytes,
      stopReason: reason,
      hasMore,
      partialLine: partial,
    },
  };
}

export async function readRemoteSnapshot(
  client: Pick<ExecClient, "request" | "protocolError"> & {
    info: Pick<ExecClient["info"], "platform"> &
      Partial<Pick<ExecClient["info"], "capabilities">>;
  },
  input: PageRequest,
  identity: SnapshotIdentity,
  binding: Pick<RemoteBinding, "check" | "revoked" | "disconnected">,
): Promise<FilePage> {
  if (!isSnapshotTarget(client.info.platform, input.filePath))
    throw new ExecError("UNSUPPORTED", "Unsupported snapshot target");
  if (!client.info.capabilities?.includes("fs.readSnapshot"))
    throw new SnapshotError("UNSUPPORTED");
  const signals = [input.signal];
  if (binding.revoked) signals.push(binding.revoked);
  if (binding.disconnected) signals.push(binding.disconnected);
  const signal = AbortSignal.any(signals);
  binding.check?.();
  const dispatch = { sent: false };
  const read: SnapshotReader = (params, signal, receive) =>
    client.request("fs.readSnapshot", params, {
      signal,
      dispatch,
      check: binding.check,
      revoked: binding.revoked,
      onEvent(_kind, data) {
        receive(data);
      },
    });
  try {
    const page = await snapshotPage(
      { ...input, signal },
      identity,
      read,
      (message) => client.protocolError(message),
    );
    signal.throwIfAborted();
    binding.check?.();
    return page;
  } catch (error) {
    // Closing the channel or retiring a binding can abort several requests
    // with the same reason, even after receipt. Never mutate that reason.
    if (
      signal.aborted &&
      signal.reason === error &&
      error instanceof Error &&
      error.name === "AbortError"
    )
      throw new ExecError("CANCELLED", "Snapshot cancelled", dispatch.sent);
    if (error instanceof ExecError) {
      if (error instanceof SnapshotError && error.code === "TIMEOUT")
        throw new SnapshotError("TIMEOUT", dispatch.sent || error.sent);
      if (
        dispatch.sent &&
        !error.sent &&
        (error.code === "TIMEOUT" ||
          error.code === "DISCONNECTED" ||
          error.code === "CANCELLED" ||
          error.code === "PROTOCOL_ERROR")
      )
        throw new ExecError(error.code, error.message, true);
    }
    throw error;
  }
}

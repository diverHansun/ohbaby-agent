import { SnapshotError } from "./diagnostics.js";
import type { RemoteWriteProgress } from "../types.js";
import { uptime } from "node:os";
import type { Readable, Writable } from "node:stream";
import {
  encodeFrame,
  ExecError,
  type ExecInfo,
  type ExpectedTarget,
  type Fields,
  FrameDecoder,
  type Reply,
  ResponseState,
  SEND_BYTES,
  validateHello,
} from "./protocol.js";

export { ExecError, type ExecInfo } from "./protocol.js";
export const POST_WRITE_WARNING =
  "Change committed, post-write metadata unavailable.";

export interface ExecChannel {
  readable: Readable;
  writable: Writable;
  /** Process exit can precede the final bytes on readable. */
  exited?: Promise<unknown>;
  close?(): void | Promise<void>;
}

export interface ExecClientOptions extends ExpectedTarget {
  handshakeTimeoutMs?: number;
  closeTimeoutMs?: number;
  check?(): void;
}

export interface ExecRequestOptions {
  signal?: AbortSignal;
  /** Retiring this binding must not stop an already dispatched command. */
  revoked?: AbortSignal;
  check?(): void;
  onEvent?(kind: string, data: Fields): void;
  upload?: Uint8Array;
  writeProgress?: RemoteWriteProgress;
  /** Updated before handing the request to the transport, even under backpressure. */
  dispatch?: { sent: boolean };
}

interface Pending {
  id: number;
  op: string;
  frame?: Buffer;
  options: Omit<ExecRequestOptions, "upload">;
  upload?: Uint8Array;
  size?: number;
  sentBytes: number;
  acknowledged: number;
  cancelled?: boolean;
  callbackError?: Error;
  response: ResponseState;
  dispose(): void;
  resolve(value: Fields): void;
  reject(error: Error): void;
}

// One encoded request per slot, plus one active write. Uploads are encoded
// only as the channel accepts them, never copied into an outbound frame queue.
const MAX_PENDING = 32;
const MAX_CHUNK = 48 * 1024 - 256; // Leave room for the JSON envelope after Base64.
const lost = (): ExecError =>
  new ExecError("DISCONNECTED", "Execution channel closed");

// Unlike some monotonic clocks this includes host sleep, and unlike Date.now()
// it ignores clock changes. Some systems only report whole seconds.
const UPTIME_ERROR_MS = 1000;
function hostUptime(): number {
  try {
    return uptime() * 1000;
  } catch {
    return performance.now();
  }
}

export class ExecClient {
  private readonly decoder = new FrameDecoder();
  private readonly pending = new Map<number, Pending>();
  private readonly cancels = new Set<number>();
  private nextId = 1;
  private writing = false;
  private draining = false;
  private stopped = false;
  private loss?: ExecError;
  private deadline?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private lastReceived = 0;
  private lastUptime = 0;
  private lastSent = 0;
  private pingDue = false;
  private hello?: ExecInfo;
  private readonly binding = new AbortController();
  /** Pause, loss or close: no new work here. Dispatched requests still settle. */
  readonly revoked = this.binding.signal;
  private resolveClosed!: () => void;
  readonly closed = new Promise<void>((resolve) => {
    this.resolveClosed = resolve;
  });

  private constructor(
    private readonly channel: ExecChannel,
    private readonly options: ExecClientOptions,
  ) {}

  static async connect(
    channel: ExecChannel,
    options: ExecClientOptions,
  ): Promise<ExecClient> {
    const client = new ExecClient(channel, options);
    const timeout = options.handshakeTimeoutMs ?? 10_000;
    const deadline = performance.now() + timeout;
    const timer = setTimeout(() => {
      client.finish(new ExecError("TIMEOUT", "Executor handshake timed out"));
    }, timeout);
    try {
      // Each pipe can still emit its own error after the other pipe fails.
      // Keep both listeners until their respective close events.
      channel.readable
        .on("error", client.onEnd)
        .once("close", () => {
          channel.readable.off("error", client.onEnd);
        })
        .on("end", client.onEnd)
        .on("close", client.onEnd)
        .on("data", client.onData);
      channel.writable.on("error", client.onExit).once("close", () => {
        channel.writable.off("error", client.onExit);
        client.onExit();
      });
      void channel.exited?.then(client.onExit, client.onExit);
      if (
        channel.readable.destroyed ||
        !channel.writable.writable ||
        client.stopped
      )
        throw lost();
      if (timeout <= 0)
        throw new ExecError("TIMEOUT", "Executor handshake timed out");
      await client.enqueue("hello", { protocol: 1 }, {});
      if (client.loss) throw client.loss;
      // After a pause, the reply can run before the overdue timer.
      if (performance.now() >= deadline)
        throw new ExecError("TIMEOUT", "Executor handshake timed out");
      return client;
    } catch (error) {
      client.finish(lost());
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  get info(): ExecInfo {
    if (!this.hello) throw lost();
    return this.hello;
  }

  /** Throw unless new work may start. Timers can lag behind an approval, so measure now. */
  check(): void {
    this.inspect();
    this.revoked.throwIfAborted();
    if (!this.canWrite()) throw lost();
  }

  async request(
    op: string,
    params: Fields,
    options: ExecRequestOptions = {},
  ): Promise<Fields> {
    this.check();
    if (op === "hello" || !this.info.capabilities.includes(op)) {
      throw new ExecError(
        "UNSUPPORTED",
        "Executor does not support this operation",
      );
    }
    if (
      this.pending.size >= MAX_PENDING ||
      !Number.isSafeInteger(this.nextId)
    ) {
      throw new ExecError("BUSY", "Too many outstanding execution requests");
    }
    return this.enqueue(op, params, options);
  }

  private enqueue(
    op: string,
    params: Fields,
    { upload, ...options }: ExecRequestOptions,
  ): Promise<Fields> {
    if (options.signal?.aborted || options.revoked?.aborted) {
      throw new ExecError("CANCELLED", "Request cancelled before dispatch");
    }
    const id = this.nextId++;
    const request = { type: "request", id, op, params };
    let frame = encodeFrame(request);
    const size = upload?.length;
    if (op === "fs.writeAtomic") {
      if (
        !upload ||
        params.sizeBytes !== upload.length ||
        params.base64 !== undefined
      ) {
        throw new ExecError("EINVAL", "Invalid upload");
      }
      if (frame.length + 12 + Math.ceil(upload.length / 3) * 4 <= SEND_BYTES) {
        frame = encodeFrame({
          ...request,
          params: { ...params, base64: Buffer.from(upload).toString("base64") },
        });
        upload = undefined;
      } else if (!upload.length) {
        throw new ExecError(
          "LIMIT_EXCEEDED",
          "Empty upload exceeds the frame budget",
        );
      }
    } else if (upload) {
      throw new ExecError("EINVAL", "Unexpected upload");
    }

    return new Promise<Fields>((resolve, reject) => {
      const abort = (): void => {
        this.cancel(entry);
      };
      const revoke = (): void => {
        if (entry.frame || entry.upload || op === "fs.readSnapshot")
          this.cancel(entry);
      };
      const entry: Pending = {
        id,
        op,
        frame,
        options,
        upload,
        size,
        sentBytes: 0,
        acknowledged: 0,
        response: new ResponseState(
          op,
          params.mode,
          op === "fs.mkdir" && params.parentIdentity ? params.path : undefined,
        ),
        resolve,
        reject,
        dispose() {
          options.signal?.removeEventListener("abort", abort);
          options.revoked?.removeEventListener("abort", revoke);
        },
      };
      this.pending.set(id, entry);
      options.signal?.addEventListener("abort", abort, { once: true });
      options.revoked?.addEventListener("abort", revoke, { once: true });
      this.pump();
    });
  }

  private remove(p: Pending): void {
    this.pending.delete(p.id);
    this.cancels.delete(p.id);
    p.dispose();
  }

  private cancel(p: Pending, error?: Error): void {
    if (p.cancelled || !this.pending.has(p.id)) return;
    p.cancelled = true;
    p.upload = undefined;
    if (p.frame) {
      this.remove(p);
      p.reject(
        error ??
          new ExecError("CANCELLED", "Request cancelled before dispatch"),
      );
    } else {
      if (p.op === "fs.readSnapshot") {
        // Release the caller immediately. Keep validating this ID until the
        // peer sends its one terminal frame, even after a local deadline.
        p.options.onEvent = undefined;
        p.reject(
          error instanceof ExecError
            ? new ExecError(error.code, error.message, true)
            : (error ?? new ExecError("CANCELLED", "Snapshot cancelled", true)),
        );
      }
      this.cancels.add(p.id);
      this.pump();
    }
  }

  private canWrite(): boolean {
    return !this.loss && this.channel.writable.writable;
  }

  private pump(): void {
    if (this.writing || !this.canWrite()) return;
    this.writing = true;
    try {
      if (!this.inspect()) {
        this.writing = false;
        return;
      }
      const cancel = this.cancels.values().next().value;
      if (cancel !== undefined) {
        this.cancels.delete(cancel);
        this.write(encodeFrame({ type: "cancel", id: cancel }));
        return;
      }
      if (this.pingDue) {
        this.pingDue = false;
        this.write(encodeFrame({ type: "ping" }));
        return;
      }
      const outstanding = [...this.pending.values()];
      const p =
        outstanding.find((p) => p.frame) ??
        outstanding.find(
          (p) =>
            p.upload &&
            p.sentBytes - p.acknowledged < (this.info.writeWindowBytes ?? 0),
        );
      if (!p) {
        this.writing = false;
        if (this.draining && !this.pending.size) this.endInput();
        return;
      }

      try {
        if (p.id !== 1) this.options.check?.();
        p.options.check?.();
      } catch (err) {
        this.cancel(
          p,
          err instanceof Error
            ? err
            : new ExecError("CANCELLED", "Authority revoked"),
        );
      }
      if (p.cancelled || !this.pending.has(p.id) || !this.canWrite()) {
        this.writing = false;
        this.pump();
        return;
      }
      // Record progress *before* handing bytes to the transport. The peer can
      // reply even while the transport's write callback is still blocked.
      if (p.frame) {
        const frame = p.frame;
        p.frame = undefined;
        if (p.options.dispatch) {
          p.options.dispatch.sent = true;
          if (p.upload && p.options.writeProgress)
            p.options.writeProgress.stagingCleanupUnconfirmed = true;
        }
        if (p.op === "fs.mkdir" && p.options.writeProgress)
          p.options.writeProgress.parents = "creating";
        if (!p.upload && p.size !== undefined) {
          p.sentBytes = p.size;
          if (p.options.writeProgress)
            p.options.writeProgress.status = "submitted";
        }
        this.write(frame);
      } else if (p.upload) {
        const offset = p.sentBytes;
        const credit =
          (this.info.writeWindowBytes ?? 0) - (offset - p.acknowledged);
        const block = p.upload.subarray(
          offset,
          offset + Math.min(credit, MAX_CHUNK),
        );
        const frame = encodeFrame({
          type: "event",
          id: p.id,
          kind: "writeChunk",
          data: { offset, base64: Buffer.from(block).toString("base64") },
        });
        p.sentBytes += block.length;
        if (p.sentBytes === p.size) {
          p.upload = undefined;
          if (p.options.writeProgress)
            p.options.writeProgress.status = "submitted";
        }
        // Rotate bulk transfers, keeping the unsent requests in ID order.
        this.pending.delete(p.id);
        this.pending.set(p.id, p);
        this.write(frame);
      }
    } catch {
      this.onExit();
    }
  }

  private write(frame: Buffer): void {
    this.lastSent = performance.now();
    this.channel.writable.write(frame, (err) => {
      this.writing = false;
      if (err) this.onExit();
      else this.pump();
    });
  }

  private readonly onData = (chunk: Uint8Array): void => {
    try {
      // A buffered frame must not hide a pause that happened before we read it.
      this.inspect();
      this.decoder.push(chunk, (reply) => {
        this.receive(reply);
      });
    } catch (error) {
      this.finish(
        error instanceof ExecError
          ? error
          : new ExecError("PROTOCOL_ERROR", "Malformed executor reply"),
      );
    }
  };

  private receive(msg: Reply): void {
    this.lastReceived = performance.now();
    if (msg.type === "ping") {
      if (!this.hello) this.protocolError("Heartbeat before handshake");
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p || p.frame) this.protocolError("Unexpected reply ID");

    if (msg.type === "event") {
      const { kind, data } = msg;
      if (p.op === "fs.writeAtomic" && kind === "writeProgress") {
        const n = data.writtenBytes;
        if (
          typeof n !== "number" ||
          !Number.isSafeInteger(n) ||
          n < p.acknowledged ||
          n > p.sentBytes
        ) {
          this.protocolError("Invalid write progress");
        }
        p.acknowledged = n;
      } else {
        p.response.event(kind, data);
      }
      try {
        p.options.onEvent?.(kind, data);
      } catch {
        p.options.onEvent = undefined;
        p.callbackError = new ExecError(
          "CALLBACK_ERROR",
          "Execution event handler failed",
          true,
          p.op === "exec",
        );
        this.cancel(p);
      }
      this.pump();
      return;
    }

    let error: Error | undefined;
    if (msg.type === "error") {
      if (
        msg.code === "PROTOCOL_MISMATCH" &&
        (p.id !== 1 || !msg.protocol || msg.protocol === 1)
      ) {
        this.protocolError("Invalid protocol mismatch");
      }
      // Keep snapshot failures distinct from a channel timeout or a
      // static file's editable version conflict.
      error =
        p.op === "fs.readSnapshot" &&
        (msg.code === "TIMEOUT" ||
          msg.code === "VERSION_CONFLICT" ||
          msg.code === "UNSUPPORTED")
          ? new SnapshotError(msg.code, true)
          : new ExecError(
              msg.code,
              msg.message,
              true,
              false,
              msg.path,
              msg.syscall,
              msg.protocol,
              msg.origin,
            );
    } else if (p.id === 1) {
      this.hello = validateHello(msg.value, this.options);
      this.lastSent = this.lastReceived;
      this.lastUptime = hostUptime();
      this.tick();
    } else {
      p.response.result(msg.value);
      if (
        p.size !== undefined &&
        (p.sentBytes !== p.size || msg.value.sizeBytes !== p.size)
      ) {
        this.protocolError("Incomplete write receipt");
      }
    }
    // Cancellation can win the scheduler race before promise continuations run.
    // Publish only a validated final receipt, never a progress acknowledgement.
    if (
      p.op === "fs.mkdir" &&
      p.options.writeProgress &&
      msg.type === "result"
    ) {
      const progress = p.options.writeProgress;
      progress.parents = "created";
      if (msg.value.identity)
        progress.createdCount = (progress.createdCount ?? 0) + 1;
    }
    if (p.size !== undefined && p.options.writeProgress) {
      p.options.writeProgress.status =
        msg.type === "result" ? "committed" : "rejected";
      if (msg.type === "error" && msg.code === "STAGE_CLEANUP_UNCONFIRMED")
        p.options.writeProgress.stagingCleanupUnconfirmed = true;
      else delete p.options.writeProgress.stagingCleanupUnconfirmed;
      if (msg.type === "result" && msg.value.metadataWarning !== undefined)
        p.options.writeProgress.metadataWarning = POST_WRITE_WARNING;
    }
    this.remove(p);
    // A progress observer cannot turn a confirmed commit into a failed write.
    if (p.callbackError && p.op !== "fs.writeAtomic") p.reject(p.callbackError);
    else if (msg.type === "result") p.resolve(msg.value);
    else if (error) p.reject(error);
    this.pump();
  }

  /** Withdraw unsent work after a long pause, then apply the original heartbeat deadline. */
  private inspect(): boolean {
    if (this.loss || this.stopped) return false;
    if (!this.hello) return true;
    const limit = 3 * this.hello.heartbeatMs;
    const up = hostUptime();
    const slept = up - this.lastUptime - UPTIME_ERROR_MS;
    this.lastUptime = up;
    if (performance.now() - this.lastReceived >= limit) {
      this.beginDrain(new ExecError("TIMEOUT", "Executor heartbeat expired"));
      return false;
    }
    if (slept >= limit)
      this.revoke(
        new ExecError(
          "CANCELLED",
          "The host was suspended. Start the operation again.",
        ),
      );
    return true;
  }

  private revoke(reason: ExecError): void {
    for (const p of [...this.pending.values()]) {
      if (p.frame || p.upload || p.op === "fs.readSnapshot")
        this.cancel(p, reason);
    }
    this.binding.abort(reason);
  }

  private readonly tick = (): void => {
    if (!this.inspect()) return;
    const now = performance.now();
    const t = this.info.heartbeatMs;
    const remaining = 3 * t - (now - this.lastReceived);
    if (now - this.lastSent >= t) {
      this.pingDue = true;
      this.pump();
    }
    const next = this.pingDue ? t : t - (now - this.lastSent);
    this.heartbeat = setTimeout(
      this.tick,
      Math.max(1, Math.ceil(Math.min(remaining, next))),
    );
  };

  protocolError(message: string): never {
    const err = new ExecError("PROTOCOL_ERROR", message);
    this.finish(err);
    throw err;
  }

  /** Withdraw unsent work, then wait for receipts before closing stdin, under a single deadline. */
  close(): Promise<void> {
    this.beginDrain();
    return this.closed;
  }

  private readonly onExit = (): void => {
    this.beginDrain(lost());
  };
  private readonly onEnd = (): void => {
    this.finish(this.loss ?? lost());
  };

  private endInput(): void {
    clearTimeout(this.heartbeat);
    if (this.channel.writable.writable) this.channel.writable.end();
  }

  private beginDrain(failure?: ExecError): void {
    if (this.stopped) return;
    this.draining = true;
    this.loss ??= failure;
    this.limitClose();
    this.revoke(this.loss ?? lost());
    if (this.loss || !this.pending.size) this.endInput();
  }

  private limitClose(): void {
    this.deadline ??= setTimeout(() => {
      this.onEnd();
      this.resolveClosed();
    }, this.options.closeTimeoutMs ?? 2000);
  }

  private finish(failure: ExecError): void {
    if (this.stopped) return;
    this.stopped = true;
    this.loss = failure;
    clearTimeout(this.heartbeat);
    for (const p of this.pending.values()) {
      this.remove(p);
      const sent = !p.frame;
      const unknown =
        sent &&
        (p.op === "exec" ||
          p.op === "fs.mkdir" ||
          (p.size !== undefined && p.sentBytes === p.size));
      p.reject(new ExecError(failure.code, failure.message, sent, unknown));
    }
    this.binding.abort(failure);

    const { readable, writable } = this.channel;
    readable
      .off("data", this.onData)
      .off("end", this.onEnd)
      .off("close", this.onEnd);
    readable.destroy();
    writable.destroy();
    this.limitClose();
    void Promise.resolve()
      .then(() => this.channel.close?.())
      .catch(() => undefined)
      .then(() => {
        clearTimeout(this.deadline);
        this.resolveClosed();
      });
  }
}

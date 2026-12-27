import { remoteFailure } from "./diagnostics.js";
import { readRemoteSnapshot } from "../snapshot.js";
import { remoteFiles } from "./files.js";
import { PassThrough, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExecClient,
  ExecError,
  type ExecChannel,
  type ExecInfo,
} from "./client.js";
import { encodeFrame, type Fields, SEND_BYTES } from "./protocol.js";

const host = vi.hoisted(() => ({ uptime: 1000 }));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  uptime: (): number => host.uptime,
}));

const target = {
  executorVersion: "0.1.0",
  platform: "linux",
  arch: "arm64",
} as const;
const hello: ExecInfo = {
  ...target,
  protocol: 1,
  home: "/home/pi",
  caseSensitive: true,
  shellPath: "/bin/bash",
  cleanupMode: "processGroup",
  capabilities: ["exec", "fs.path", "fs.mkdir", "fs.writeAtomic"],
  heartbeatMs: 5000,
  writeWindowBytes: 49152,
};
const version = ["1", "2", "3", "4", "5"];
const path = { root: "/app", path: "/app/test" };
const exit = { exitCode: 0, signal: null };
const outcome = {
  ...exit,
  cleanup: "confirmed",
  outputComplete: true,
  terminatedChildren: false,
};

function fakePeer(): {
  channel: ExecChannel;
  frames: Fields[];
  onClose: () => void;
  start: (overrides?: Partial<ExecInfo>) => Promise<ExecClient>;
  send: (value: Fields) => void;
  event: (id: number, kind: string, data: Fields) => void;
  result: (id: number, value: Fields) => void;
  block: () => void;
  unblock: () => void;
  end: () => void;
} {
  const readable = new PassThrough();
  const frames: Fields[] = [];
  let waiting: (() => void) | undefined;
  let blocked = false;
  const writable = new Writable({
    highWaterMark: 1,
    write(frame: Buffer, _encoding, done): void {
      expect(frame.length).toBeLessThanOrEqual(SEND_BYTES);
      expect(frame.readUInt32BE()).toBe(frame.length - 4);
      frames.push(JSON.parse(frame.toString("utf8", 4)) as Fields);
      if (blocked) waiting = done;
      else done();
    },
  });
  const onClose = vi.fn();
  const channel: ExecChannel = { readable, writable, close: onClose };
  const send = (value: Fields): void => {
    readable.write(encodeFrame(value));
  };
  const result = (id: number, value: Fields): void => {
    send({ type: "result", id, value });
  };
  const event = (id: number, kind: string, data: Fields): void => {
    send({ type: "event", id, kind, data });
  };
  async function start(overrides: Partial<ExecInfo> = {}): Promise<ExecClient> {
    const client = ExecClient.connect(channel, {
      ...target,
      closeTimeoutMs: 50,
    });
    expect(frames).toEqual([
      { type: "request", id: 1, op: "hello", params: { protocol: 1 } },
    ]);
    result(1, { ...hello, ...overrides });
    await setImmediate();
    return client;
  }
  return {
    channel,
    frames,
    onClose,
    start,
    send,
    event,
    result,
    block(): void {
      blocked = true;
    },
    unblock(): void {
      blocked = false;
      waiting?.();
      waiting = undefined;
    },
    end(): void {
      readable.end();
    },
  };
}

// Resume with timers still pending, as when I/O runs first after a pause.
function skipClock(ms: number): void {
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + ms);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ExecClient handshake and channel lifetime", () => {
  it("absorbs a simultaneous pipe failure on both streams during handshake", async () => {
    const readable = new PassThrough();
    const writable = new PassThrough();
    const opened = ExecClient.connect({ readable, writable }, target);
    readable.destroy(new Error("ECONNRESET"));
    writable.destroy(new Error("EPIPE"));
    await expect(opened).rejects.toMatchObject({ code: "DISCONNECTED" });
    await setImmediate();
    expect(readable.listenerCount("error")).toBe(0);
    expect(writable.listenerCount("error")).toBe(0);
  });

  it.each([
    { platform: "darwin" },
    { arch: "x64" },
    { executorVersion: "newer" },
    { shellPath: null },
    { cleanupMode: "none" },
    { writeWindowBytes: 0 },
    { heartbeatMs: 0 },
    { heartbeatMs: 0x7fffffff },
  ] as const)("rejects incompatible hello %#", async (fields) => {
    const peer = fakePeer();
    const opened = ExecClient.connect(peer.channel, target);
    peer.result(1, { ...hello, ...fields });
    await expect(opened).rejects.toThrow();
    expect(peer.frames).toHaveLength(1);
  });

  it("reserves PROTOCOL_MISMATCH for an explicit version refusal", async () => {
    const peer = fakePeer();
    const opened = ExecClient.connect(peer.channel, target);
    peer.send({
      type: "error",
      id: 1,
      code: "PROTOCOL_MISMATCH",
      message: "incompatible",
      protocol: 2,
    });
    await expect(opened).rejects.toMatchObject({
      code: "PROTOCOL_MISMATCH",
      protocol: 2,
    });
  });

  it("rejects only unsupported operations when the target lacks a shell", async () => {
    const peer = fakePeer();
    const client = await peer.start({
      capabilities: ["fs.path"],
      shellPath: null,
      cleanupMode: "none",
    });
    await expect(client.request("exec", {})).rejects.toMatchObject({
      code: "UNSUPPORTED",
      sent: false,
    });
    await expect(
      client.request("fs.path", { path: '"'.repeat(SEND_BYTES) }),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", sent: false });
    const request = client.request("fs.path", path);
    peer.result(3, { path: path.path });
    await expect(request).resolves.toEqual({ path: path.path });
    peer.end();
    await client.closed;
  });

  it("limits a blocked handshake, with no runtime heartbeat", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const peer = fakePeer();
    peer.block();
    const opened = ExecClient.connect(peer.channel, {
      ...target,
      handshakeTimeoutMs: 20,
    });
    const rejected = expect(opened).rejects.toMatchObject({ code: "TIMEOUT" });
    await vi.advanceTimersByTimeAsync(21);
    await rejected;
    expect(peer.frames).toHaveLength(1);
    peer.unblock();
  });

  it("does not echo ping or extend liveness for fragments and still drains a final frame", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const peer = fakePeer();
    const client = await peer.start({ heartbeatMs: 100 });
    const request = client.request("fs.path", path);
    await vi.advanceTimersByTimeAsync(50);
    peer.send({ type: "ping" });
    expect(peer.frames).toHaveLength(2);
    const bytes = encodeFrame({
      type: "result",
      id: 2,
      value: { path: "/app/a" },
    });
    await vi.advanceTimersByTimeAsync(250);
    peer.channel.readable.push(bytes.subarray(0, 3));
    await vi.advanceTimersByTimeAsync(51);
    expect(peer.frames.filter((m) => m.type === "ping")).toHaveLength(3);
    await expect(client.request("fs.path", path)).rejects.toMatchObject({
      sent: false,
    });
    peer.channel.readable.push(bytes.subarray(3));
    await expect(request).resolves.toEqual({ path: "/app/a" });
    await vi.advanceTimersByTimeAsync(50);
    await client.closed;
  });

  it("does not treat process exit as the end of the readable pipe", async () => {
    const peer = fakePeer();
    let exitProcess!: () => void;
    peer.channel.exited = new Promise<void>((resolve) => {
      exitProcess = resolve;
    });
    const client = await peer.start();
    const request = client.request("fs.path", path);
    exitProcess();
    await setImmediate();
    peer.result(2, { path: "/app/late" });
    peer.end();
    await expect(request).resolves.toEqual({ path: "/app/late" });
    await Promise.all([client.closed, client.close(), client.close()]);
    expect(peer.onClose).toHaveBeenCalledOnce();
  });

  it.each([
    {},
    { path: path.path, identity: { dev: "1", ino: "0" } },
    { path: "/app/other", identity: { dev: "1", ino: "2" } },
  ])("does not count an invalid scoped mkdir receipt %j", async (value) => {
    const peer = fakePeer();
    const client = await peer.start();
    const writeProgress = { createdCount: 1 };
    const request = client.request(
      "fs.mkdir",
      {
        ...path,
        parentIdentity: { dev: "1", ino: "1" },
      },
      { writeProgress },
    );
    peer.result(2, value);
    await expect(request).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
    expect(writeProgress).toEqual({ parents: "creating", createdCount: 1 });
    peer.end();
    await client.closed;
  });

  it("waits for a final receipt before closing stdin", async () => {
    const peer = fakePeer();
    const client = await peer.start();
    const writeProgress = {};
    const request = client.request("fs.mkdir", path, { writeProgress });
    expect(writeProgress).toEqual({ parents: "creating" });
    const closed = client.close();
    expect(peer.channel.writable.writableEnded).toBe(false);
    await expect(client.request("fs.path", path)).rejects.toMatchObject({
      sent: false,
    });
    peer.result(2, {});
    expect(writeProgress).toEqual({ parents: "created" });
    await request;
    await setImmediate();
    expect(peer.channel.writable.writableEnded).toBe(true);
    peer.end();
    await closed;
    expect(peer.channel.readable.listenerCount("data")).toBe(0);
  });

  it("accepts a single terminal then discards everything after a duplicate", async () => {
    const peer = fakePeer();
    const client = await peer.start();
    const first = client.request("fs.path", path);
    const second = client.request("exec", { root: "/app" });
    await setImmediate();
    const terminal = encodeFrame({
      type: "result",
      id: 2,
      value: { path: "ok" },
    });
    peer.channel.readable.push(
      Buffer.concat([
        terminal,
        terminal,
        encodeFrame({ type: "error", id: 3, code: "BUSY", message: "busy" }),
      ]),
    );
    await expect(first).resolves.toEqual({ path: "ok" });
    await expect(second).rejects.toMatchObject({
      code: "PROTOCOL_ERROR",
      sent: true,
      outcomeUnknown: true,
    });
    await client.closed;
  });
});

describe("ExecClient cancellation and writes", () => {
  it("withdraws unsent requests and prioritizes cancellation, preserving terminal receipts", async () => {
    const peer = fakePeer();
    const client = await peer.start();
    peer.block();
    const a = new AbortController(),
      b = new AbortController();
    const sent = client.request("exec", { root: "/app" }, { signal: a.signal });
    const writeProgress = {};
    const queued = client.request("fs.mkdir", path, {
      signal: b.signal,
      writeProgress,
    });
    const other = client.request("fs.path", path);
    b.abort();
    a.abort();
    await expect(queued).rejects.toMatchObject({
      sent: false,
      code: "CANCELLED",
    });
    peer.unblock();
    await setImmediate();
    expect(writeProgress).toEqual({});
    expect(peer.frames.slice(1).map(({ type, id }) => [type, id])).toEqual([
      ["request", 2],
      ["cancel", 2],
      ["request", 4],
    ]);
    peer.result(4, { path: "/app/test" });
    await expect(other).resolves.toEqual({ path: "/app/test" });
    peer.event(2, "exit", exit);
    peer.event(2, "outputClosed", { outputComplete: true });
    peer.result(2, outcome);
    await expect(sent).resolves.toEqual(outcome);
    peer.end();
    await client.closed;
  });

  it("accepts old and future error origins without losing the request or channel", async () => {
    const peer = fakePeer();
    const client = await peer.start();
    let id = 2;
    for (const origin of ["os", "constraint", undefined, "future", 1]) {
      const failed = client.request("fs.path", path);
      await setImmediate();
      peer.send({
        type: "error",
        id: id++,
        code: "EACCES",
        message: "denied",
        origin,
      });
      await expect(failed).rejects.toMatchObject({
        code: "EACCES",
        sent: true,
        outcomeUnknown: false,
        origin: origin === "os" || origin === "constraint" ? origin : undefined,
      });
    }
    const next = client.request("fs.path", path);
    await setImmediate();
    peer.result(id, { path: path.path });
    await expect(next).resolves.toEqual({ path: path.path });
    peer.end();
    await client.closed;
  });

  it("isolates a throwing observer and preserves remote error fields", async () => {
    const peer = fakePeer();
    const client = await peer.start();
    const handler = vi.fn(() => {
      throw new Error("observer failed");
    });
    const failed = client.request(
      "exec",
      { root: "/app" },
      { onEvent: handler },
    );
    const missing = client.request("fs.path", path);
    await setImmediate();
    peer.event(2, "stdout", { base64: "YQ==" });
    peer.event(2, "stdout", { base64: "Yg==" });
    expect(handler).toHaveBeenCalledOnce();
    expect(peer.frames.at(-1)).toEqual({ type: "cancel", id: 2 });
    peer.event(2, "exit", exit);
    peer.event(2, "outputClosed", { outputComplete: true });
    peer.result(2, outcome);
    peer.send({
      type: "error",
      id: 3,
      code: "ENOENT",
      message: "missing",
      path: path.path,
      syscall: "open",
    });
    await expect(failed).rejects.toMatchObject({
      code: "CALLBACK_ERROR",
      outcomeUnknown: true,
    });
    await expect(missing).rejects.toMatchObject({
      code: "ENOENT",
      path: path.path,
      syscall: "open",
    });
    peer.end();
    await client.closed;
  });

  it("rejects lone surrogates before dispatch and keeps valid Unicode intact", async () => {
    const peer = fakePeer();
    const client = await peer.start();
    await expect(
      client.request("fs.path", { path: "/\ud800" }),
    ).rejects.toMatchObject({ code: "EINVAL", sent: false });
    const valid = client.request("fs.path", { path: "/🍃" });
    expect(peer.frames[1]).toMatchObject({ id: 3, params: { path: "/🍃" } });
    peer.result(3, { path: "/🍃" });
    await expect(valid).resolves.toEqual({ path: "/🍃" });
    peer.end();
    await client.closed;
  });

  it("preserves the write receipt when the progress observer throws", async () => {
    const peer = fakePeer();
    const client = await peer.start({ writeWindowBytes: 64000 });
    const written = client.request(
      "fs.writeAtomic",
      { ...path, sizeBytes: 60000 },
      {
        upload: Buffer.alloc(60000),
        onEvent(): void {
          throw new Error("observer failed");
        },
      },
    );
    await setImmediate();
    peer.event(2, "writeProgress", { writtenBytes: 40000 });
    peer.result(2, { sizeBytes: 60000, version });
    await expect(written).resolves.toEqual({ sizeBytes: 60000, version });
    peer.end();
    await client.closed;
  });

  it("applies progress credit per upload and lets a metadata request pass", async () => {
    const peer = fakePeer();
    const client = await peer.start({ writeWindowBytes: 32_000 });
    const upload = Buffer.alloc(51_000, 67);
    const writeProgress = {};
    const written = client.request(
      "fs.writeAtomic",
      { ...path, sizeBytes: upload.length },
      { upload, writeProgress },
    );
    await setImmediate();
    expect(writeProgress).toEqual({});
    expect(peer.frames).toHaveLength(3);
    expect(peer.frames[2]).toMatchObject({
      id: 2,
      kind: "writeChunk",
      data: { offset: 0, base64: upload.subarray(0, 32000).toString("base64") },
    });
    const other = client.request("fs.path", path);
    peer.result(3, { path: path.path });
    await expect(other).resolves.toEqual({ path: path.path });
    peer.event(2, "writeProgress", { writtenBytes: 100 });
    await setImmediate();
    expect(peer.frames.at(-1)).toMatchObject({
      data: {
        offset: 32000,
        base64: upload.subarray(32000, 32100).toString("base64"),
      },
    });
    peer.event(2, "writeProgress", { writtenBytes: 32000 });
    await setImmediate();
    expect(peer.frames.at(-1)).toMatchObject({ data: { offset: 32100 } });
    expect(writeProgress).toEqual({ status: "submitted" });
    peer.result(2, {
      sizeBytes: upload.length,
      version,
      metadataWarning: "SECRET",
    });
    expect(writeProgress).toEqual({
      status: "committed",
      metadataWarning: "Change committed, post-write metadata unavailable.",
    });
    await expect(written).resolves.toEqual({
      sizeBytes: upload.length,
      version,
      metadataWarning: "SECRET",
    });
    peer.end();
    await client.closed;
  });

  it("checks revocation again before the last block, keeping an active command alive", async () => {
    const peer = fakePeer();
    const client = await peer.start({ writeWindowBytes: 32_000 });
    const upload = Buffer.alloc(51_000);
    const binding = new AbortController();
    const check = vi.fn(() => {
      if (check.mock.calls.length === 3) binding.abort();
    });
    const command = client.request(
      "exec",
      { root: "/app" },
      { revoked: binding.signal },
    );
    const written = client.request(
      "fs.writeAtomic",
      { ...path, sizeBytes: upload.length },
      { upload, check, revoked: binding.signal },
    );
    await setImmediate();
    peer.event(3, "writeProgress", { writtenBytes: 32000 });
    await setImmediate();
    expect(peer.frames.slice(1).map(({ type, id }) => [type, id])).toEqual([
      ["request", 2],
      ["request", 3],
      ["event", 3],
      ["cancel", 3],
    ]);
    peer.send({ type: "error", id: 3, code: "CANCELLED", message: "stopped" });
    await expect(written).rejects.toMatchObject({
      code: "CANCELLED",
      outcomeUnknown: false,
    });
    peer.event(2, "outputClosed", { outputComplete: true });
    peer.event(2, "exit", exit);
    peer.result(2, outcome);
    await expect(command).resolves.toEqual(outcome);
    peer.end();
    await client.closed;
  });

  it.each([
    [0, true],
    [4, true],
    [51_000, false],
    [51_001, true],
  ] as const)(
    "marks unknown only after the committing frame was handed over (%i bytes)",
    async (sizeBytes, unknown) => {
      const peer = fakePeer();
      const client = await peer.start({ writeWindowBytes: 32_000 });
      const revoked = new AbortController();
      const writeProgress = {};
      const written = client.request(
        "fs.writeAtomic",
        { ...path, sizeBytes },
        {
          upload: Buffer.alloc(sizeBytes),
          revoked: revoked.signal,
          writeProgress,
        },
      );
      await setImmediate();
      if (sizeBytes < 5)
        expect(peer.frames[1]).toMatchObject({
          params: { base64: Buffer.alloc(sizeBytes).toString("base64") },
        });
      if (sizeBytes === 51_001) {
        peer.block();
        peer.event(2, "writeProgress", { writtenBytes: 32000 });
        expect(peer.frames.at(-1)).toMatchObject({ data: { offset: 32000 } });
      }
      revoked.abort();
      expect(writeProgress).toEqual(unknown ? { status: "submitted" } : {});
      peer.end();
      await expect(written).rejects.toMatchObject({
        sent: true,
        outcomeUnknown: unknown,
      });
      peer.unblock();
      await client.closed;
    },
  );

  it("records a rejection synchronously, even when cancellation comes first", async () => {
    const peer = fakePeer();
    const client = await peer.start();
    const controller = new AbortController();
    const writeProgress = {};
    const pending = client.request(
      "fs.writeAtomic",
      { ...path, sizeBytes: 0 },
      { upload: Buffer.alloc(0), signal: controller.signal, writeProgress },
    );
    controller.abort();
    expect(writeProgress).toEqual({ status: "submitted" });
    peer.send({
      type: "error",
      id: 2,
      code: "CANCELLED",
      message: "cancelled",
    });
    expect(writeProgress).toEqual({ status: "rejected" });
    await expect(pending).rejects.toMatchObject({ outcomeUnknown: false });
    peer.end();
    await client.closed;
  });

  it("fails closed on over-acknowledgement before the last chunk", async () => {
    const peer = fakePeer();
    const client = await peer.start({ writeWindowBytes: 1024 });
    const upload = Buffer.alloc(50000);
    const written = client.request(
      "fs.writeAtomic",
      { ...path, sizeBytes: upload.length },
      { upload },
    );
    await setImmediate();
    peer.event(2, "writeProgress", { writtenBytes: 1025 });
    await expect(written).rejects.toMatchObject({
      code: "PROTOCOL_ERROR",
      outcomeUnknown: false,
    });
    await client.closed;
  });
});

describe("ExecClient after a host pause", () => {
  it("withdraws unsent work after host sleep and lets dispatched work finish", async () => {
    const peer = fakePeer();
    const client = await peer.start({ writeWindowBytes: 32_000 });
    const command = client.request(
      "exec",
      { root: "/app" },
      { revoked: client.revoked },
    );
    const partial = client.request(
      "fs.writeAtomic",
      { ...path, sizeBytes: 51_000 },
      { upload: Buffer.alloc(51_000) },
    );
    await setImmediate();
    peer.block();
    const whole = client.request(
      "fs.writeAtomic",
      { ...path, sizeBytes: 4 },
      { upload: Buffer.alloc(4) },
    );
    const queued = client.request("fs.mkdir", path);
    const sent = peer.frames.length;

    // The monotonic clock stood still. The write side becomes ready first.
    host.uptime += 17;
    peer.unblock();
    await expect(queued).rejects.toMatchObject({
      code: "CANCELLED",
      sent: false,
    });
    expect(client.revoked.aborted).toBe(true);
    expect(() => {
      client.check();
    }).toThrow("suspended");
    await expect(client.request("fs.path", path)).rejects.toMatchObject({
      sent: false,
    });
    await setImmediate();
    expect(peer.frames.slice(sent)).toEqual([{ type: "cancel", id: 3 }]);

    peer.send({ type: "error", id: 3, code: "CANCELLED", message: "stopped" });
    peer.result(4, { sizeBytes: 4, version });
    peer.event(2, "exit", exit);
    peer.event(2, "outputClosed", { outputComplete: true });
    peer.result(2, outcome);
    await expect(partial).rejects.toMatchObject({
      code: "CANCELLED",
      outcomeUnknown: false,
    });
    await expect(whole).resolves.toMatchObject({ sizeBytes: 4 });
    await expect(command).resolves.toEqual(outcome);
    peer.end();
    await client.closed;
  });

  it("does not revoke below the pause limit, allowing for coarse uptime", async () => {
    const peer = fakePeer();
    const client = await peer.start();
    host.uptime += 15;
    client.check();
    expect(client.revoked.aborted).toBe(false);
    peer.end();
    await client.closed;
  });

  it("keeps the original heartbeat deadline when a receipt is read before the timer", async () => {
    const peer = fakePeer();
    const client = await peer.start();
    const read = client.request("fs.path", path);
    await setImmediate();
    peer.block();
    const command = client.request("exec", { root: "/app" });
    const queued = client.request("fs.mkdir", path);
    const failed = Promise.all([
      expect(queued).rejects.toMatchObject({ code: "TIMEOUT", sent: false }),
      expect(command).rejects.toMatchObject({
        code: "TIMEOUT",
        sent: true,
        outcomeUnknown: true,
      }),
    ]);
    const sent = peer.frames.length;
    skipClock(15_000);
    peer.result(2, { path: path.path });
    await expect(read).resolves.toEqual({ path: path.path });
    expect(client.revoked.aborted).toBe(true);
    peer.unblock();
    await failed;
    await client.closed;
    expect(peer.frames).toHaveLength(sent);
  });

  it("measures the pause in check, before any timer or I/O runs", async () => {
    const peer = fakePeer();
    const client = await peer.start();
    skipClock(15_000);
    expect(client.revoked.aborted).toBe(false);
    expect(() => {
      client.check();
    }).toThrow("heartbeat");
    expect(client.revoked.aborted).toBe(true);
    await client.closed;
  });

  it("rejects a handshake reply read after its deadline", async () => {
    const peer = fakePeer();
    const opened = ExecClient.connect(peer.channel, target);
    skipClock(10_000);
    peer.result(1, { ...hello });
    await expect(opened).rejects.toMatchObject({ code: "TIMEOUT" });
  });
});

describe("snapshot cancellation", () => {
  it.each(["suspend", "close", "timeout", "queued"] as const)(
    "reports whether the request reached the transport on %s",
    async (action) => {
      const peer = fakePeer();
      const client = await peer.start({
        capabilities: ["fs.readSnapshot", "fs.path"],
      });
      vi.useFakeTimers();
      peer.block();
      const queued = action === "queued";
      const first = queued ? client.request("fs.path", path) : undefined;
      const pending = readRemoteSnapshot(
        client,
        {
          filePath: "/proc/cpuinfo",
          offset: 1,
          limit: 1,
          signal: new AbortController().signal,
        },
        { dev: "1", ino: "2" },
        { revoked: client.revoked },
      );
      const check = expect(pending).rejects.toMatchObject({
        code:
          action === "close"
            ? "DISCONNECTED"
            : action === "suspend"
              ? "CANCELLED"
              : "TIMEOUT",
        sent: !queued,
      });
      if (action === "close") void client.close();
      else if (action === "suspend") {
        host.uptime += 17;
        expect(() => {
          client.check();
        }).toThrow("suspended");
      } else vi.advanceTimersByTime(5000);
      await check;
      await expect(pending).rejects.not.toThrow(
        "before this operation was sent",
      );
      expect(peer.frames.some((f) => f.op === "fs.readSnapshot")).toBe(!queued);
      peer.unblock();
      if (first) {
        peer.result(2, { path: path.path });
        await first;
      } else
        peer.send({
          type: "error",
          id: 2,
          code: "CANCELLED",
          message: "stopped",
        });
      peer.end();
      await client.closed;
    },
  );
  it.each(["signal", "revoked"] as const)(
    "stops a dispatched read on %s but drains and checks late replies",
    async (key) => {
      const peer = fakePeer();
      const client = await peer.start({
        capabilities: ["fs.readSnapshot", "fs.path"],
      });
      const controller = new AbortController();
      const onEvent = vi.fn();
      const pending = client.request(
        "fs.readSnapshot",
        {},
        { [key]: controller.signal, onEvent },
      );
      controller.abort();
      await expect(pending).rejects.toMatchObject({
        code: "CANCELLED",
        sent: true,
      });
      await setImmediate();
      expect(peer.frames.filter((f) => f.type === "cancel")).toEqual([
        { type: "cancel", id: 2 },
      ]);
      const other = client.request("fs.path", path);
      peer.result(3, { path: path.path });
      await expect(other).resolves.toEqual({ path: path.path });
      peer.event(2, "fileChunk", { offset: 0, base64: "YQ==" });
      peer.result(2, {
        startByte: 0,
        scannedBytes: 1,
        sizeBytes: 1,
        stopReason: "eof",
      });
      expect(onEvent).not.toHaveBeenCalled();
      expect(client.revoked.aborted).toBe(false);
      await client.close();
    },
  );
  it("still treats a late gap as a protocol error", async () => {
    const peer = fakePeer();
    const client = await peer.start({
      capabilities: ["fs.readSnapshot", "fs.path"],
    });
    const controller = new AbortController();
    const pending = client.request(
      "fs.readSnapshot",
      {},
      { signal: controller.signal },
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    await setImmediate();
    const other = client.request("fs.path", path);
    peer.event(2, "fileChunk", { offset: 0, base64: "YQ==" });
    peer.event(2, "fileChunk", { offset: 2, base64: "YQ==" });
    await expect(other).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
    await client.closed;
  });
});

it("leaves List and static reads available on an older executor without requesting a fallback", async () => {
  const peer = fakePeer();
  const client = await peer.start({
    capabilities: ["fs.readdir", "fs.read", "exec"],
  });
  const root = "/sys/firmware/devicetree/base";
  const list = client.request("fs.readdir", { root, path: root });
  peer.event(2, "entries", {
    entries: [
      { name: "model", kind: "file" },
      { name: "note", kind: "file" },
    ],
  });
  peer.result(2, { count: 2 });
  await expect(list).resolves.toEqual({ count: 2 });
  const read = readRemoteSnapshot(
    client,
    {
      filePath: root + "/model",
      offset: 1,
      limit: 10,
      signal: new AbortController().signal,
    },
    { dev: "1", ino: "2" },
    {},
  );
  await expect(read).rejects.toMatchObject({
    code: "UNSUPPORTED",
    sent: false,
  });
  await setImmediate();
  const plain = client.request("fs.read", {
    root,
    path: root + "/note",
    mode: "lines",
    startLine: 1,
    lineLimit: 1,
    byteLimit: 51200,
  });
  peer.event(3, "fileChunk", { offset: 0, base64: "b2sK" });
  peer.result(3, { startByte: 0, sizeBytes: 3, version, eof: true });
  await expect(plain).resolves.toMatchObject({ sizeBytes: 3 });
  expect(peer.frames.map((f) => f.op)).toEqual([
    "hello",
    "fs.readdir",
    "fs.read",
  ]);
  await client.close();
});

it("reports a dispatched snapshot when the peer returns the wrong selection", async () => {
  const peer = fakePeer();
  const client = await peer.start({ capabilities: ["fs.readSnapshot"] });
  const read = readRemoteSnapshot(
    client,
    {
      filePath: "/proc/cpuinfo",
      offset: 1,
      limit: 1,
      signal: new AbortController().signal,
    },
    { dev: "1", ino: "2" },
    {},
  );
  peer.event(2, "fileChunk", { offset: 1, base64: "YQ==" });
  peer.result(2, {
    startByte: 1,
    sizeBytes: 1,
    scannedBytes: 2,
    stopReason: "eof",
  });
  await expect(read).rejects.toMatchObject({
    code: "PROTOCOL_ERROR",
    sent: true,
  });
  await client.closed;
});

it.each(["signal", "check"] as const)(
  "keeps dispatch status if %s revokes delivery after a valid snapshot receipt",
  async (stage) => {
    const peer = fakePeer();
    const client = await peer.start({ capabilities: ["fs.readSnapshot"] });
    const revoked = new AbortController();
    const reason = new ExecError("CANCELLED", "Binding retired");
    let retired = false;
    const read = readRemoteSnapshot(
      client,
      {
        filePath: "/proc/cpuinfo",
        offset: 1,
        limit: 1,
        signal: new AbortController().signal,
      },
      { dev: "1", ino: "2" },
      {
        revoked: revoked.signal,
        check() {
          if (retired) throw reason;
        },
      },
    );
    peer.event(2, "fileChunk", { offset: 0, base64: "YQ==" });
    peer.result(2, {
      startByte: 0,
      sizeBytes: 1,
      scannedBytes: 1,
      stopReason: "eof",
    });
    if (stage === "signal")
      queueMicrotask(() => {
        revoked.abort(reason);
      });
    else retired = true;
    await expect(read).rejects.toMatchObject({ code: "CANCELLED", sent: true });
    expect(reason.sent).toBe(false);
    await client.close();
  },
);

it.each(["revoked", "heartbeat", "worker"] as const)(
  "distinguishes snapshot cancellation and timeout sources on %s",
  async (cause) => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const peer = fakePeer();
    const client = await peer.start({
      capabilities: ["fs.readSnapshot"],
      heartbeatMs: 100,
    });
    const revoked = new AbortController();
    const error = readRemoteSnapshot(
      client,
      {
        filePath: "/proc/cpuinfo",
        offset: 1,
        limit: 1,
        signal: new AbortController().signal,
      },
      { dev: "1", ino: "2" },
      { revoked: revoked.signal },
    ).catch((e: unknown) => e);
    if (cause === "revoked") revoked.abort();
    else if (cause === "heartbeat") await vi.advanceTimersByTimeAsync(301);
    else
      peer.send({
        type: "error",
        id: 2,
        code: "TIMEOUT",
        message: "untrusted",
      });
    const failure = await error;
    peer.end();
    await client.closed;
    expect(failure).toMatchObject({
      code: cause === "revoked" ? "CANCELLED" : "TIMEOUT",
      sent: true,
    });
    const wording = {
      revoked: "request was cancelled",
      heartbeat: "executor stopped responding",
      worker: "snapshot read timed out",
    };
    expect(remoteFailure(failure, "w", "read", "execution")).toContain(
      wording[cause],
    );
  },
);

it.each([
  [
    "fs.readSnapshot",
    "VERSION_CONFLICT",
    "The snapshot target changed. Read it again for a new sample.",
  ],
  ["fs.readSnapshot", "UNSUPPORTED", "This target does not support snapshots."],
  [
    "fs.read",
    "VERSION_CONFLICT",
    "The remote target changed. Read it again without a cursor.",
  ],
] as const)(
  "uses the correct advice for %s returning %s",
  async (op, code, advice) => {
    const peer = fakePeer();
    const client = await peer.start({
      capabilities: ["fs.readSnapshot", "fs.read"],
    });
    const request = client.request(op, path);
    peer.send({
      type: "error",
      id: 2,
      code,
      message: "untrusted advice to edit or upgrade",
    });
    const error: unknown = await request.catch((e: unknown) => e);
    expect(error).toMatchObject({ code, sent: true });
    expect(remoteFailure(error, "w", "read", "execution")).toBe(
      advice +
        `\nWorkspace w · Read · ${code}. The operation failed during execution.`,
    );
    await client.close();
  },
);

it("P2 sends an item alone when only the batch envelope is too large", async () => {
  const peer = fakePeer();
  const client = await peer.start({
    capabilities: ["fs.path", "fs.targetPaths"],
  });
  const files = remoteFiles(client, {
    root: "/app",
    fsId: "ssh:pi",
    read: "metadata",
  });
  const single = { root: "/", path: "/", mode: "targetPath" };
  const envelope = encodeFrame({
    type: "request",
    id: 99,
    op: "fs.path",
    params: single,
  }).length;
  const long = "/" + "x".repeat(SEND_BYTES - envelope);
  const pending = files.targetPaths?.([long, "/b"]);
  await setImmediate();
  expect(peer.frames.at(-1)).toMatchObject({
    op: "fs.path",
    params: { ...single, path: long },
  });
  peer.result(peer.frames.at(-1)?.id as number, { path: "/long" });
  await setImmediate();
  peer.result(peer.frames.at(-1)?.id as number, { path: "/b" });
  expect(await pending).toEqual([{ path: "/long" }, { path: "/b" }]);
  expect(peer.frames.map((frame) => frame.op)).toEqual([
    "hello",
    "fs.path",
    "fs.path",
  ]);

  const batch = files.targetPaths?.(["/a", "/b"]);
  await setImmediate();
  peer.result(peer.frames.at(-1)?.id as number, { results: [{ path: "/a" }] });
  await expect(batch).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
  await client.closed;
});

it("P3 ends the channel on a damaged combined reply without asking again", async () => {
  const peer = fakePeer();
  const client = await peer.start({
    capabilities: ["fs.path", "fs.stat", "fs.pathStat"],
  });
  const files = remoteFiles(client, {
    root: "/app",
    fsId: "ssh:pi",
    read: "metadata",
  });
  const pending = files.pathStat?.("/app/a", "targetPath");
  await setImmediate();
  // Neither a state nor a failure. This must not read as a missing file.
  peer.result(peer.frames.at(-1)?.id as number, { path: "/app/a" });
  await expect(pending).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
  await client.closed;
  expect(peer.frames.map((frame) => frame.op)).toEqual([
    "hello",
    "fs.pathStat",
  ]);
});

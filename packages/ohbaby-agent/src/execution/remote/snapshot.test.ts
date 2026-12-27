import { afterEach, expect, it, vi } from "vitest";
import {
  isLinuxSystemPath,
  isSnapshotTarget,
  readRemoteSnapshot,
} from "../snapshot.js";
import { BinaryTextFileError } from "../../tools/utils/text-files.js";
import { MAX_READ_OUTPUT_BYTES } from "../../tools/utils/read-limits.js";
import { ExecError, type ExecClient } from "./client.js";
import { remoteFailure } from "./diagnostics.js";
import { ResponseState } from "./protocol.js";

const cpu = "/proc/cpuinfo";
const temp = "/sys/devices/virtual/thermal/thermal_zone0/temp";
const model = "/sys/firmware/devicetree/base/model";
const input = {
  filePath: cpu,
  offset: 1,
  limit: 2,
  signal: new AbortController().signal,
};
const identity = { dev: "123", ino: "9007199254740993" };

class Fixture {
  info = { platform: "linux" as const, capabilities: ["fs.readSnapshot"] };
  request = vi.fn<ExecClient["request"]>();
  protocolError(message: string): never {
    throw new ExecError("PROTOCOL_ERROR", message);
  }
  reply(raw: Buffer, start = 0, reason = "eof", extra = 0): void {
    this.request.mockImplementationOnce((op, _params, options) => {
      const state = new ResponseState(op, undefined);
      let offset = start;
      for (const piece of [raw.subarray(0, -1), raw.subarray(-1)]) {
        if (!piece.length) continue;
        const data = { offset, base64: piece.toString("base64") };
        state.event("fileChunk", data);
        options?.onEvent?.("fileChunk", data);
        offset += piece.length;
      }
      const result = {
        startByte: start,
        sizeBytes: raw.length,
        scannedBytes: offset + extra,
        stopReason: reason,
      };
      state.result(result);
      return Promise.resolve(result);
    });
  }
}
afterEach(() => {
  vi.useRealTimers();
});

it("keeps unknown Linux system nodes out of static reads without matching similar directory names", () => {
  for (const path of ["/proc/uptime", "/sys/kernel/tracing/trace_pipe"]) {
    expect(isLinuxSystemPath("linux", path)).toBe(true);
    expect(isSnapshotTarget("linux", path)).toBe(false);
    expect(isLinuxSystemPath("darwin", path)).toBe(false);
  }
  for (const path of ["/process/cpuinfo", "/system/model", "/tmp/sys/temp"])
    expect(isLinuxSystemPath("linux", path)).toBe(false);
});

it("only selects canonical Linux CPU, temperature and model candidates", () => {
  for (const path of [cpu, temp, model]) {
    expect(isSnapshotTarget("linux", path)).toBe(true);
    expect(isSnapshotTarget("darwin", path)).toBe(false);
  }
  for (const path of [
    "/proc/kmsg",
    "/proc/self/environ",
    "/sys/devices/thermal_zoneX/temp",
    "/tmp/model",
    "/tmp/temp",
    "/tmp/cpuinfo",
    "/dev/tty",
  ])
    expect(isSnapshotTarget("linux", path)).toBe(false);
});

it("preserves identity strings, reports real counts, and samples again", async () => {
  const client = new Fixture();
  for (const value of ["45000", "44001"]) {
    client.reply(Buffer.from(value + "\n"));
    const page = await readRemoteSnapshot(
      client,
      { ...input, filePath: temp },
      identity,
      {},
    );
    expect(page.output).toBe("1: " + value);
    expect(page.metadata).toMatchObject({
      snapshot: true,
      hasMore: false,
      returnedBytes: 6,
      scannedBytes: 6,
    });
    expect(page.version).toBeUndefined();
    expect(page.metadata).not.toHaveProperty("nextCursor");
    expect(page.metadata).not.toHaveProperty("sizeBytes");
  }
  expect(client.request).toHaveBeenCalledTimes(2);
  expect(client.request.mock.calls[0].slice(0, 2)).toEqual([
    "fs.readSnapshot",
    {
      root: temp,
      path: temp,
      expectedDeviceInode: identity,
      startLine: 1,
      lineLimit: 2,
    },
  ]);
  await expect(
    readRemoteSnapshot(client, { ...input, cursor: "static" }, identity, {}),
  ).rejects.toThrow(/cursor/u);
  expect(client.request).toHaveBeenCalledTimes(2);
});

it.each(["Board", "Board\0", "型号\0"])(
  "validates the whole property then removes a single split NUL %#",
  async (text) => {
    const client = new Fixture();
    const bytes = Buffer.from(text);
    client.reply(bytes);
    const page = await readRemoteSnapshot(
      client,
      { ...input, filePath: model },
      identity,
      {},
    );
    expect(page.output).toBe("1: " + text.replace(/\0$/u, ""));
    expect(page.metadata.returnedBytes).toBe(bytes.length);
    client.reply(bytes);
    const past = await readRemoteSnapshot(
      client,
      { ...input, filePath: model, offset: 3 },
      identity,
      {},
    );
    expect(past.output).toBe("");
    expect(client.request.mock.calls[1][1].startLine).toBe(1);
  },
);
it.each([
  Buffer.from("a\0b"),
  Buffer.from("b\0\0"),
  Buffer.from([255, 0]),
  Buffer.from("\0"),
  Buffer.alloc(0),
])("does not show invalid model %#", async (bytes) => {
  const client = new Fixture();
  client.reply(bytes);
  await expect(
    readRemoteSnapshot(client, { ...input, filePath: model }, identity, {}),
  ).rejects.toBeInstanceOf(BinaryTextFileError);
});
it("requires complete receipt even for valid-looking model prefixes and never removes CPU NULs", async () => {
  const client = new Fixture();
  client.reply(Buffer.from("a\n"), 0, "lineLimit", 2);
  await expect(
    readRemoteSnapshot(client, { ...input, filePath: model }, identity, {}),
  ).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
  client.reply(Buffer.from("a\0"));
  await expect(
    readRemoteSnapshot(client, input, identity, {}),
  ).rejects.toBeInstanceOf(BinaryTextFileError);
});
it("distinguishes skipped ranges, read-ahead, CRLF, EOF and partial UTF-8 lines", async () => {
  const client = new Fixture();
  client.reply(Buffer.from("第二行\r\n"), 3, "lineLimit", 4);
  const page = await readRemoteSnapshot(
    client,
    { ...input, offset: 2, limit: 1 },
    identity,
    {},
  );
  expect(page.output).toContain(
    "2: 第二行\n\n[Snapshot truncated. Read again for a new sample.]",
  );
  expect(page.metadata).toMatchObject({
    startByte: 3,
    returnedBytes: 11,
    scannedBytes: 18,
    stopReason: "lineLimit",
    partialLine: false,
  });
  client.reply(Buffer.alloc(0), 3);
  expect(
    (await readRemoteSnapshot(client, { ...input, offset: 8 }, identity, {}))
      .output,
  ).toBe("");
  const text = Buffer.from("🍃".repeat(MAX_READ_OUTPUT_BYTES / 4));
  for (const reason of ["eof", "byteLimit"]) {
    client.reply(text, 0, reason, reason === "eof" ? 0 : 1);
    const truncated = await readRemoteSnapshot(client, input, identity, {});
    expect(Buffer.byteLength(truncated.output)).toBeLessThanOrEqual(
      MAX_READ_OUTPUT_BYTES,
    );
    expect(truncated.output).not.toMatch(/�|cursor/iu);
    expect(truncated.output).toContain("last line is incomplete");
    expect(truncated.metadata).toMatchObject({
      hasMore: true,
      stopReason: "byteLimit",
      partialLine: true,
    });
  }
});
it("rejects invented selection offsets or line-limit receipts", async () => {
  const client = new Fixture();
  for (const start of [0, 1]) {
    client.reply(Buffer.from("a"), start, "lineLimit", 1);
    await expect(
      readRemoteSnapshot(client, input, identity, {}),
    ).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
  }
  client.reply(Buffer.from("a\nb\nc"));
  await expect(
    readRemoteSnapshot(client, input, identity, {}),
  ).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
});
it("fails before dispatch on denial or missing capability and gives a targeted upgrade hint", async () => {
  const client = new Fixture();
  await expect(
    readRemoteSnapshot(client, input, identity, {
      check() {
        throw new Error("denied");
      },
    }),
  ).rejects.toThrow("denied");
  client.info.capabilities = ["fs.read", "exec"];
  const error: unknown = await readRemoteSnapshot(
    client,
    input,
    identity,
    {},
  ).catch((e: unknown) => e);
  expect(error).toMatchObject({ code: "UNSUPPORTED", sent: false });
  expect(remoteFailure(error, "w", "read", "execution")).toContain(
    "upgraded executor",
  );
  expect(client.request).not.toHaveBeenCalled();
});

it.each(["timeout", "signal", "revoked"] as const)(
  "stops delivery at %s before a delayed peer settles",
  async (kind) => {
    vi.useFakeTimers();
    const client = new Fixture();
    const stop = new AbortController();
    let release!: () => void;
    client.request.mockImplementation(
      (_op, _params, options) =>
        new Promise((resolve) => {
          release = (): void => {
            options?.onEvent?.("fileChunk", { offset: 0, base64: "YQ==" });
            resolve({
              startByte: 0,
              scannedBytes: 1,
              sizeBytes: 1,
              stopReason: "eof",
            });
          };
        }),
    );
    const read = readRemoteSnapshot(
      client,
      { ...input, signal: kind === "signal" ? stop.signal : input.signal },
      identity,
      { revoked: kind === "revoked" ? stop.signal : undefined },
    );
    const done = vi.fn();
    const settled = read.then(done, (error: unknown) => error);
    if (kind === "timeout") {
      await vi.advanceTimersByTimeAsync(4999);
      expect(client.request.mock.calls[0][2]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await settled).toMatchObject({ code: "TIMEOUT" });
    } else {
      stop.abort(new Error("stopped"));
      expect(await settled).toMatchObject({ message: "stopped" });
    }
    expect(client.request.mock.calls[0][2]?.signal?.aborted).toBe(true);
    release();
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
  },
);

it("only applies the control-byte ratio to a complete initial sample", async () => {
  const client = new Fixture();
  const short = Buffer.from("\x01\x01a\n");
  client.reply(short, 0, "lineLimit", 4096);
  await expect(
    readRemoteSnapshot(client, { ...input, limit: 1 }, identity, {}),
  ).resolves.toMatchObject({
    metadata: { shownLineCount: 1, stopReason: "lineLimit" },
  });
  client.reply(short, 4096);
  await expect(
    readRemoteSnapshot(client, { ...input, offset: 2 }, identity, {}),
  ).resolves.toMatchObject({
    metadata: { startByte: 4096, stopReason: "eof" },
  });
  client.reply(short);
  await expect(
    readRemoteSnapshot(client, input, identity, {}),
  ).rejects.toBeInstanceOf(BinaryTextFileError);
});

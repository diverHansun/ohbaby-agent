import { encodeFrame, FrameDecoder, type Reply } from "./protocol.js";
import { createHash } from "node:crypto";
import { open, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readLocalSnapshot } from "../local-snapshot.js";
import { readRemoteSnapshot } from "../snapshot.js";
import * as release from "../ssh/release.js";
import { createToolHost } from "./host.test-utils.js";
import { binary, PipeFixture } from "./pipe.test-utils.js";

const input = {
  filePath: "/proc/cpuinfo",
  offset: 1,
  limit: 1,
  signal: new AbortController().signal,
};
let pipes: PipeFixture | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await pipes?.close();
  pipes = undefined;
});

async function useBinary(file: string): Promise<void> {
  const sha256 = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
  vi.spyOn(release, "readRelease").mockReturnValue({
    version: "0.1.26",
    root: dirname(file),
    targets: [
      {
        platform: "linux",
        arch: process.arch as "x64" | "arm64",
        path: basename(file),
        sha256,
      },
    ],
  });
}

it("declares snapshots only on Linux and keeps regular files independent", async () => {
  pipes = await PipeFixture.create();
  const client = await pipes.connect();
  expect(client.info.capabilities.includes("fs.readSnapshot")).toBe(
    process.platform === "linux",
  );
  for (const name of ["cpuinfo", "temp", "model"]) {
    const path = join(pipes.root, name);
    await writeFile(path, "plain\n");
    const info = await stat(path, { bigint: true });
    const expectedDeviceInode = {
      dev: String(info.dev),
      ino: String(info.ino),
    };
    await expect(
      client.request("fs.readSnapshot", {
        root: path,
        path,
        startLine: 1,
        lineLimit: 1,
        expectedDeviceInode,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    const result = await client.request("fs.read", {
      root: path,
      path,
      mode: "lines",
      startLine: 1,
      lineLimit: 1,
      byteLimit: 51200,
      expectedDeviceInode,
    });
    expect(result.version).toHaveLength(5);
    expect(result).toMatchObject({
      sizeBytes: 6,
      eof: true,
    });
  }
});

it.runIf(process.platform === "linux")(
  "compares the actual Linux CPU field on a pipe and a one-shot local reader",
  async () => {
    pipes = await PipeFixture.create();
    const client = await pipes.connect();
    await useBinary(binary);
    const file = await stat(input.filePath, { bigint: true });
    const id = { dev: String(file.dev), ino: String(file.ino) };
    const direct = await readFile(input.filePath, "utf8");
    const field = direct.split(":")[0];
    expect(field.trim().length).toBeGreaterThan(0);
    const [local, remote] = await Promise.all([
      readLocalSnapshot(input, id),
      readRemoteSnapshot(client, input, id, {}),
    ]);
    for (const page of [local, remote]) {
      expect(page.output.startsWith("1: " + field)).toBe(true);
      expect(page.output).toContain("new sample");
      expect(page.version).toBeUndefined();
      expect(page.metadata).toMatchObject({
        snapshot: true,
        hasMore: true,
        stopReason: "lineLimit",
      });
      expect(page.metadata.nextCursor).toBeUndefined();
    }
    const changed = { ...id, ino: "0" };
    await expect(readLocalSnapshot(input, changed)).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      message: "Snapshot target changed",
    });
    await expect(
      readRemoteSnapshot(client, input, changed, {}),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT", sent: true });
    expect((await readRemoteSnapshot(client, input, id, {})).output).toContain(
      field,
    );
  },
);

it.runIf(process.platform === "linux")(
  "S5 routes an approved local Read through the bundled Linux reader",
  async () => {
    pipes = await PipeFixture.create();
    await useBinary(binary);
    const root = pipes.root;
    const target = {
      id: "host",
      fsId: "local",
      root,
      revoked: new AbortController().signal,
    };
    const { execute } = createToolHost(root, {
      defaultId: "host",
      list: () => [target],
    });
    const result = await execute("local", "read", {
      file_path: input.filePath,
      limit: 1,
    });
    expect(result.status, result.error?.message).toBe("success");
    expect(result.output).toContain(
      "1: " + (await readFile(input.filePath, "utf8")).split(":")[0],
    );
    expect(result.metadata).toMatchObject({
      snapshot: true,
      path: input.filePath,
      shownLineCount: 1,
    });
  },
);

it.runIf(process.platform === "linux")(
  "kills a blocked local reader before a queued reader can start",
  async () => {
    pipes = await PipeFixture.create();
    const file = join(pipes.root, "reader");
    const marker = join(pipes.root, "pid");
    await writeFile(
      file,
      `#!/usr/bin/env node
const fs = require("node:fs");
const marker = ${JSON.stringify(marker)};
if (fs.existsSync(marker)) {
  try { process.kill(Number(fs.readFileSync(marker)),0); process.exit(3); }
  catch { fs.writeFileSync(marker, "reaped"); process.exit(2); }
}
process.stdout.write(Buffer.from([0,0]));
fs.writeFileSync(marker,String(process.pid));
const timer=setInterval(()=>{ if(fs.existsSync(marker+".release"))process.exit(1); },20);
setTimeout(()=>process.exit(1),15000);
`,
      { mode: 0o755 },
    );
    await useBinary(file);
    const stop = new AbortController();
    const id = { dev: "1", ino: "2" };
    const first = readLocalSnapshot({ ...input, signal: stop.signal }, id);
    try {
      await expect
        .poll(async () => readFile(marker, "utf8").catch(() => ""))
        .toMatch(/^\d+$/u);
      const next = readLocalSnapshot(input, id);
      const check = expect(next).rejects.toMatchObject({ code: "EIO" });
      stop.abort(new Error("stop now"));
      await expect(first).rejects.toThrow("stop now");
      await check;
      expect(await readFile(marker, "utf8")).toBe("reaped");
    } finally {
      stop.abort();
      await writeFile(marker + ".release", "");
    }
  },
);

it.runIf(process.platform === "linux")(
  "validates local raw frames before exposing a model",
  async () => {
    pipes = await PipeFixture.create();
    const file = join(pipes.root, "model-reader");
    const model = { ...input, filePath: "/sys/firmware/devicetree/base/model" };
    const id = { dev: "1", ino: "2" };
    for (const [body, tail] of [
      ["Board", false],
      ["Bo\0ard", false],
      ["Board\0", false],
      ["Board", true],
    ] as const) {
      const bytes = Buffer.from(body);
      const chunk = (offset: number, base64: string): Buffer =>
        encodeFrame({
          id: 1,
          type: "event",
          kind: "fileChunk",
          data: { offset, base64 },
        });
      const output = Buffer.concat([
        chunk(0, bytes.toString("base64")),
        chunk(bytes.length, "AA=="),
        encodeFrame({
          id: 1,
          type: "result",
          value: {
            startByte: 0,
            scannedBytes: bytes.length + 1,
            sizeBytes: bytes.length + 1,
            stopReason: "eof",
          },
        }),
        tail ? Buffer.from([0]) : Buffer.alloc(0),
      ]);
      await writeFile(
        file,
        `#!/usr/bin/env node\nprocess.stdout.write(Buffer.from("${output.toString("base64")}","base64"));\n`,
        { mode: 0o755 },
      );
      await useBinary(file);
      const sample = readLocalSnapshot(model, id);
      if (tail)
        await expect(sample).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
      else if (body.includes("\0"))
        await expect(sample).rejects.toThrow(/Binary files/u);
      else
        await expect(sample).resolves.toMatchObject({
          output: "1: Board",
          metadata: { returnedBytes: 6 },
        });
    }
    await writeFile(file, "changed");
    await expect(readLocalSnapshot(model, id)).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
  },
);

it.runIf(process.platform === "linux")(
  "distinguishes a killed local worker from an incompatible bundle",
  async () => {
    pipes = await PipeFixture.create();
    const file = join(pipes.root, "reader");
    for (const [command, code] of [
      ["process.kill(process.pid, 'SIGKILL')", "EIO"],
      [
        "console.error('Invalid executor installation'); process.exit(1)",
        "UNSUPPORTED",
      ],
    ] as const) {
      await writeFile(file, `#!/usr/bin/env node\n${command}\n`, {
        mode: 0o755,
      });
      await useBinary(file);
      const sample = readLocalSnapshot(input, { dev: "1", ino: "2" });
      await expect(sample).rejects.toMatchObject({ code });
      if (code === "EIO") await expect(sample).rejects.not.toThrow("Upgrade");
      else await expect(sample).rejects.toThrow("Upgrade");
    }
  },
);

it.runIf(process.platform === "linux").each(["invalid", "busy"] as const)(
  "reports a bundled worker that is %s without running fallback code",
  async (state) => {
    pipes = await PipeFixture.create();
    const file = join(pipes.root, "reader");
    await writeFile(
      file,
      state === "busy" ? "#!/usr/bin/env node\n" : "invalid-image\n",
      { mode: 0o755 },
    );
    await useBinary(file);
    const held = state === "busy" ? await open(file, "r+") : undefined;
    try {
      await expect(
        readLocalSnapshot(input, { dev: "1", ino: "2" }),
      ).rejects.toMatchObject({
        code: state === "busy" ? "BUSY" : "UNSUPPORTED",
      });
    } finally {
      await held?.close();
    }
  },
);

it.runIf(process.platform === "linux")(
  "S5 cancels a sent snapshot once under pipe backpressure and drops its unsent neighbor",
  async () => {
    pipes = await PipeFixture.create();
    const { client, child, closed } = await pipes.open();
    const file = join(pipes.root, "plain");
    const limit = 2 * 1024 * 1024;
    await writeFile(file, Buffer.alloc(limit, 97));
    const cpu = await stat(input.filePath, { bigint: true });
    const params = {
      root: input.filePath,
      path: input.filePath,
      expectedDeviceInode: { dev: String(cpu.dev), ino: String(cpu.ino) },
      startLine: 1,
      lineLimit: 1,
    };
    // Observe the wire independently of the client's late-event suppression.
    const decoder = new FrameDecoder();
    const replies: Reply[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      decoder.push(chunk, (reply) => {
        if (reply.type !== "ping" && (reply.id === 3 || reply.id === 4))
          replies.push(reply);
      });
    });
    const plain = { root: file, path: file, mode: "bytes" };
    const onEvent = vi.fn();
    // Stop draining a real multi-frame read (ID 2) until the pipe backs up.
    child.stdout.pause();
    const busy = client.request("fs.read", { ...plain, limit });
    try {
      await expect
        .poll(() => child.stdout.readableLength)
        .toBeGreaterThanOrEqual(child.stdout.readableHighWaterMark);
      const writes = vi.spyOn(child.stdin, "write");
      const sent = new AbortController();
      const queued = new AbortController();
      // The first write occupies the transport until uncork. ID 4 cannot leave.
      child.stdin.cork();
      const first = client.request("fs.readSnapshot", params, {
        signal: sent.signal,
        onEvent,
      });
      const second = client.request("fs.readSnapshot", params, {
        signal: queued.signal,
        onEvent,
      });
      queued.abort();
      await expect(second).rejects.toMatchObject({
        code: "CANCELLED",
        sent: false,
      });
      child.stdin.uncork();
      await expect.poll(() => child.stdin.writableLength).toBe(0);
      sent.abort();
      await expect(first).rejects.toMatchObject({
        code: "CANCELLED",
        sent: true,
      });
      await expect.poll(() => writes.mock.calls.length).toBe(2);
      await expect.poll(() => child.stdin.writableLength).toBe(0);
      expect(writes.mock.calls.map(([frame]): unknown => frame)).toEqual([
        encodeFrame({ type: "request", id: 3, op: "fs.readSnapshot", params }),
        encodeFrame({ type: "cancel", id: 3 }),
      ]);
      writes.mockRestore();
    } finally {
      child.stdin.uncork();
      child.stdout.resume();
    }
    await expect(busy).resolves.toMatchObject({ sizeBytes: limit, eof: true });
    const chunks: string[] = [];
    const after = await client.request(
      "fs.read",
      { ...plain, limit: 2 },
      {
        onEvent(_kind, data) {
          chunks.push(String(data.base64));
        },
      },
    );
    expect(after.sizeBytes).toBe(2);
    expect(chunks).toEqual(["YWE="]);
    await client.close();
    await closed;
    decoder.finish();
    expect(onEvent).not.toHaveBeenCalled();
    expect(replies).toEqual([
      expect.objectContaining({ id: 3, type: "error", code: "CANCELLED" }),
    ]);
  },
);

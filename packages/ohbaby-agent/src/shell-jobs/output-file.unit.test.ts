import { serializeHistory } from "../core/context/serialization.js";
import { serializeHistoryMessages } from "../core/context/serializer.js";
import type { MessageWithParts } from "../core/message/types.js";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TestShellJobRegistry as ShellJobRegistry,
  type ShellJobSnapshot,
} from "../execution/process.test-utils.js";

class Child extends EventEmitter {
  readonly pid = 42;
  readonly stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  readonly stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  readonly stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });
}
describe("shell output files", () => {
  let directory: string;
  let child: Child;
  let registry: ShellJobRegistry;
  beforeEach(async () => {
    directory = await fsp.realpath(
      await fsp.mkdtemp(path.join(os.tmpdir(), "ohbaby-shell-log-")),
    );
    child = new Child();
    registry = new ShellJobRegistry({
      createJobId: (): string => "job",
      killTree: (): { status: "confirmed" } => ({ status: "confirmed" }),
      probeTree: (): "stopped" => "stopped",
      outputDrainMs: 10,
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await registry.dispose();
    await fsp.rm(directory, { recursive: true, force: true });
  });
  function start(): Promise<ShellJobSnapshot> {
    return registry.start({
      child: () => child as unknown as ChildProcess,
      sessionId: "session",
      timeoutMs: 1000,
      outputDirectory: directory,
    });
  }
  function close(): void {
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  }
  it("writes raw split UTF-8 and both streams before publishing a complete pointer", async () => {
    await start();
    const bytes = Buffer.from("😀");
    child.stdout.emit("data", Buffer.from("a".repeat(40_000)));
    child.stdout.emit("data", bytes.subarray(0, 2));
    child.stdout.emit("data", bytes.subarray(2));
    child.stderr.emit("data", Buffer.from("stderr-tail"));
    expect(registry.get("job", "session").metadata.outputFile).toMatchObject({
      status: "in-progress",
    });
    close();
    const result = await registry.waitForTerminal("job", "session");
    expect(result.metadata.outputFile).toMatchObject({
      status: "full",
      path: path.join(directory, "job.log"),
    });
    expect(await fsp.readFile(path.join(directory, "job.log"), "utf8")).toBe(
      "a".repeat(40_000) + "😀stderr-tail",
    );
  });
  it.each([
    ["ASCII", "x", 50_000],
    ["CJK", "界", 50_000],
    ["100 KiB line", "x", 102_400],
    ["metadata and status overflow", "x", 31_950],
    ["user cancelled", "x", 50_000],
  ] as const)(
    "fits one %s result in chat and summary, including file, status and metadata",
    async (label, character, count) => {
      await start();
      const cancelled = label === "user cancelled";
      const stdout = "BEGIN " + character.repeat(count);
      const stderr =
        " unique stderr error\nExit code: 1" +
        (cancelled ? "\nCommand was cancelled." : "");
      const source = stdout + stderr;
      child.stdout.emit("data", stdout);
      child.stderr.emit("data", stderr);
      if (cancelled) await registry.kill("job", "session", undefined, "user");
      child.emit("exit", 1, null);
      child.emit("close", 1, null);
      const result = await registry.waitForTerminal("job", "session");
      expect(result.output.match(/Exit code: 1/gu)).toHaveLength(1);
      const history: MessageWithParts[] = [
        {
          info: {
            id: "msg",
            sessionId: "session",
            role: "assistant",
            agent: "main",
            time: { created: 1 },
            finish: "tool_calls",
          },
          parts: [
            {
              id: "part",
              messageId: "msg",
              sessionId: "session",
              orderIndex: 0,
              type: "tool",
              tool: "bash",
              callId: "call",
              state: {
                input: {},
                ...(cancelled
                  ? ({
                      status: "aborted",
                      error: "Tool execution aborted by user",
                    } as const)
                  : ({ status: "completed" } as const)),
                output: result.output,
                metadata: result.metadata,
              },
            },
          ],
        },
      ];
      const chat = serializeHistoryMessages(history).find(
        (message) => message.role === "tool",
      )?.content;
      if (typeof chat !== "string") throw new Error("Missing chat result");
      expect(
        serializeHistory(history, { includeToolContext: true })
          .split("\n")
          .slice(1)
          .join("\n"),
      ).toBe(chat);
      expect(chat.length).toBeLessThanOrEqual(32_000);
      expect(Buffer.byteLength(chat)).toBeLessThanOrEqual(65_536);
      expect(chat).toContain("<tool_metadata>");
      expect(chat).toContain(path.join(directory, "job.log"));
      expect(chat).toContain("unique stderr error");
      expect(chat).toContain(result.output);
      expect(chat.match(/Exit code: 1/gu)).toHaveLength(2);
      if (cancelled) {
        expect(chat.match(/Tool execution aborted by user/gu)).toHaveLength(1);
        expect(chat.match(/Command was cancelled\./gu)).toHaveLength(1);
      }
      const parts =
        /^([\s\S]+)\n\.\.\. \[results truncated: (\d+) UTF-16 units omitted\] \.\.\.\n([\s\S]+?)\n\n(?:Full|Partial) output/u.exec(
          chat,
        );
      if (!parts) throw new Error("Missing bounded head/tail preview");
      expect(parts[1]).toMatch(/^BEGIN /u);
      expect(source.endsWith(parts[3])).toBe(true);
      expect(parts[1].length + Number(parts[2]) + parts[3].length).toBe(
        source.length,
      );
      expect(parts[1].length / (parts[1].length + parts[3].length)).toBeCloseTo(
        0.3,
        1,
      );
    },
  );

  it.each([false, true])(
    "cleans interleaved UTF-8 and ANSI independently on each pipe (split ANSI %s)",
    async (split) => {
      await start();
      const emoji = Buffer.from("😀");
      const han = Buffer.from("中");
      const chunks: ["stdout" | "stderr", Buffer][] = [
        ["stdout", emoji.subarray(0, 2)],
        ["stderr", han.subarray(0, 1)],
        ["stdout", emoji.subarray(2)],
        ["stderr", han.subarray(1)],
        ["stdout", Buffer.from(split ? "\x1b[3" : "\x1b[31m")],
        ["stderr", Buffer.from("between")],
        ["stdout", Buffer.from((split ? "1m" : "") + "color\x1b[0m\0\uFFF9!")],
      ];
      for (const [pipe, bytes] of chunks) child[pipe].emit("data", bytes);
      close();
      const result = await registry.waitForTerminal("job", "session");
      expect(result.output).toBe("😀中betweencolor!");
      expect(await fsp.readFile(path.join(directory, "job.log"))).toEqual(
        Buffer.concat(chunks.map(([, bytes]) => bytes)),
      );
    },
  );
  it("retains a partial file within 10 MiB, including its marker, at a multibyte boundary", async () => {
    await start();
    child.stdout.emit("data", Buffer.from("😀".repeat(3_000_000)));
    child.stderr.emit("data", Buffer.from("unpersisted-tail"));
    close();
    const result = registry.get("job", "session");
    expect(result.status).toBe("completed");
    expect(result.metadata.outputFile).toMatchObject({
      status: "partial",
      reason: "size-limit",
    });
    expect(result.output).toContain("Partial output");
    expect(result.output).toContain("only the first 10 MiB were kept");
    expect(result.output).toContain("unpersisted-tail");
    const bytes = await fsp.readFile(path.join(directory, "job.log"));
    expect(bytes.length).toBeLessThanOrEqual(10_485_760);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    expect(text).toContain("output truncated");
    expect(text).not.toContain("unpersisted-tail");
  });
  it("does not label a logical cancellation complete before late stdio closes", async () => {
    await start();
    child.stdout.emit("data", "a".repeat(40_000));
    const killed = await registry.kill("job", "session");
    expect(killed.status).toBe("cancelled");
    expect(killed.metadata.outputFile).toMatchObject({ status: "partial" });
    expect(killed.output).not.toContain("Full output");
    child.stderr.emit("data", Buffer.from("late-stream"));
    child.emit("close", null, "SIGTERM");
    const final = registry.get("job", "session");
    expect(final.metadata.outputFile).toMatchObject({ status: "partial" });
    expect(
      await fsp.readFile(path.join(directory, "job.log"), "utf8"),
    ).toContain("late-stream");
  });
  it("ends an abandoned split UTF-8 character before its incomplete marker", async () => {
    await start();
    child.stdout.emit("data", "a".repeat(40_000));
    child.stdout.emit("data", Buffer.from("😀").subarray(0, 2));
    await expect(registry.dispose()).rejects.toThrow("unconfirmed");
    const bytes = await fsp.readFile(path.join(directory, "job.log"));
    expect(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ).not.toThrow();
    expect(bytes.toString("utf8")).toContain("output incomplete");
    child.emit("close", 0, null);
  });
  it("keeps exactly 10 MiB complete and handles short filesystem writes", async () => {
    const write = fs.writeSync.bind(fs);
    vi.spyOn(fs, "writeSync").mockImplementation(
      (...args: unknown[]): number => {
        const [fd, buffer, offset, length, position] = args;
        if (
          typeof fd !== "number" ||
          !Buffer.isBuffer(buffer) ||
          typeof offset !== "number" ||
          typeof length !== "number" ||
          typeof position !== "number"
        )
          throw new Error("Unexpected write signature");
        return write(fd, buffer, offset, Math.min(length, 16_384), position);
      },
    );
    await start();
    child.stdout.emit("data", Buffer.alloc(10_485_760, 120));
    close();
    expect(registry.get("job", "session").metadata.outputFile).toMatchObject({
      status: "full",
      sizeBytes: 10_485_760,
    });
    const bytes = await fsp.readFile(path.join(directory, "job.log"));
    expect(bytes.length).toBe(10_485_760);
    expect(bytes.every((byte) => byte === 120)).toBe(true);
  });
  it("caps the first byte beyond exactly 10 MiB and closes its writer", async () => {
    const fd = observeLogDescriptor();
    await start();
    child.stdout.emit("data", Buffer.alloc(10_485_760, 120));
    child.stdout.emit("data", Buffer.from("!"));
    expect(() => fs.fstatSync(fd())).toThrow(/bad file descriptor|EBADF/i);
    close();
    const file = await fsp.readFile(path.join(directory, "job.log"));
    expect(file.length).toBe(10_485_760);
    expect(file.toString("utf8")).toContain("output truncated");
    expect(registry.get("job", "session").metadata.outputFile).toMatchObject({
      status: "partial",
      reason: "size-limit",
    });
  });
  function observeLogDescriptor(match = "job.log"): () => number {
    const open = fs.openSync.bind(fs);
    let descriptor: number | undefined;
    vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode): number => {
      const fd = open(file, flags, mode);
      if (String(file).endsWith(match)) descriptor = fd;
      return fd;
    });
    return (): number => {
      if (descriptor === undefined) throw new Error("Log did not open");
      return descriptor;
    };
  }
  it("releases the descriptor on dispose even when process cleanup remains unconfirmed", async () => {
    registry = new ShellJobRegistry({
      createJobId: (): string => "job",
      killTree: (): {
        status: "unconfirmed";
        reason: "observation-expired";
      } => ({ status: "unconfirmed", reason: "observation-expired" }),
      probeTree: (): "running" => "running",
    });
    const fd = observeLogDescriptor();
    await start();
    child.stdout.emit("data", "x".repeat(40_000));
    await expect(registry.dispose()).rejects.toThrow("cleanup is unconfirmed");
    expect(() => fs.fstatSync(fd())).toThrow(/bad file descriptor|EBADF/i);
    const before = await fsp.readFile(path.join(directory, "job.log"));
    child.stdout.emit("data", "too-late");
    expect(await fsp.readFile(path.join(directory, "job.log"))).toEqual(before);
    expect(registry.get("job", "session").metadata.outputFile).toMatchObject({
      status: "partial",
    });
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    registry = new ShellJobRegistry({ killTree: vi.fn() });
  });
  it("retains responsibility for an unfinished log until its output drains", async () => {
    let next = 0;
    registry = new ShellJobRegistry({
      createJobId: (): string => `job-${String(next++)}`,
      killTree: (): { status: "confirmed" } => ({ status: "confirmed" }),
      probeTree: (): "stopped" => "stopped",
      outputDrainMs: 1000,
    });
    const fd = observeLogDescriptor("job-0.log");
    await start();
    child.stdout.emit("data", "x".repeat(40_000));
    await registry.kill("job-0", "session");
    for (let index = 0; index < 100; index++) {
      const later = new Child();
      await registry.start({
        child: () => later as unknown as ChildProcess,
        sessionId: "session",
        timeoutMs: 1000,
        outputDirectory: directory,
      });
      later.emit("exit", 0, null);
      later.emit("close", 0, null);
    }
    expect(registry.get("job-0", "session").status).toBe("cancelled");
    expect(fs.fstatSync(fd()).isFile()).toBe(true);
    const file = path.join(directory, "job-0.log");
    const before = await fsp.readFile(file);
    expect(before.toString("utf8")).toContain("x");
    child.emit("close", 0, null);
    expect(() => fs.fstatSync(fd())).toThrow(/bad file descriptor|EBADF/i);
  });
  it("closes an incomplete log when the existing output-drain budget expires", async () => {
    await start();
    child.stdout.emit("data", "a".repeat(40_000));
    child.emit("exit", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const result = registry.get("job", "session");
    expect(result.status).toBe("completed");
    expect(result.metadata.outputFile).toMatchObject({
      status: "partial",
      reason: "stdio-incomplete",
    });
    const before = await fsp.readFile(path.join(directory, "job.log"));
    child.stdout.emit("data", "ignored-late");
    child.emit("close", 0, null);
    expect(await fsp.readFile(path.join(directory, "job.log"))).toEqual(before);
    expect(registry.get("job", "session").output).not.toContain("Full output");
  });
  it.each(["openSync", "writeSync", "closeSync"] as const)(
    "keeps command success truthful after %s fails",
    async (method) => {
      const original = fs[method];
      let failed = false;
      vi.spyOn(fs, method).mockImplementationOnce((...args: unknown[]) => {
        failed = true;
        if (method === "closeSync") Reflect.apply(original, fs, args);
        throw new Error("disk failure");
      });
      await start();
      child.stdout.emit("data", "a".repeat(40_000));
      close();
      const result = registry.get("job", "session");
      expect(failed).toBe(true);
      expect(result.status).toBe("completed");
      expect(result.exitCode).toBe(0);
      expect(result.metadata.outputFile).toEqual({ status: "unavailable" });
      expect(result.output).toContain("could not be saved");
      expect(result.output).not.toContain("saved to");
    },
  );
  it("stops writing after a partial write failure and releases its descriptor", async () => {
    const fd = observeLogDescriptor();
    await start();
    child.stdout.emit("data", Buffer.from("saved-prefix"));
    vi.spyOn(fs, "writeSync").mockImplementationOnce((): number => {
      throw new Error("disk full");
    });
    child.stdout.emit("data", "x".repeat(40_000));
    child.stderr.emit("data", "not-written-after-failure");
    close();
    const result = registry.get("job", "session");
    expect(result.status).toBe("completed");
    expect(result.exitCode).toBe(0);
    expect(result.metadata.outputFile).toEqual({ status: "unavailable" });
    expect(result.output).toContain("could not be saved");
    expect(result.output).not.toContain("saved to");
    expect(await fsp.readFile(path.join(directory, "job.log"), "utf8")).toBe(
      "saved-prefix",
    );
    expect(() => fs.fstatSync(fd())).toThrow(/bad file descriptor|EBADF/i);
  });
  it("does not follow a planted log symlink or overwrite its target", async (context) => {
    const target = path.join(directory, "untouched");
    await fsp.writeFile(target, "original");
    try {
      await fsp.symlink(target, path.join(directory, "job.log"));
    } catch (error) {
      if (
        process.platform === "win32" &&
        (error as NodeJS.ErrnoException).code === "EPERM"
      ) {
        context.skip();
        return;
      }
      throw error;
    }
    await start();
    child.stdout.emit("data", "a".repeat(40_000));
    close();
    expect(registry.get("job", "session").metadata.outputFile).toEqual({
      status: "unavailable",
    });
    expect(await fsp.readFile(target, "utf8")).toBe("original");
  });
});

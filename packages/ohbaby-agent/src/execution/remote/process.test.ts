import { afterEach, expect, it, vi } from "vitest";
import type { ProcessEvents } from "../types.js";
import { type ExecClient, ExecError } from "./client.js";
import { remoteProcess } from "./process.js";

const command = {
  file: "/bin/bash",
  args: ["-c", "exit 7"],
  cwd: "/work",
  env: { SET: "v", EMPTY: "", DROP: undefined },
};
const exit = { exitCode: 7, signal: null };
const completed = {
  ...exit,
  outputComplete: true,
  cleanup: "confirmed",
  terminatedChildren: false,
};

class Fixture {
  private resolve!: (result: Record<string, unknown>) => void;
  private reject!: (error: Error) => void;
  readonly request = vi.fn<ExecClient["request"]>().mockImplementation(
    () =>
      new Promise((ok, fail) => {
        this.resolve = ok;
        this.reject = fail;
      }),
  );
  readonly events = {
    stdout: vi.fn(),
    stderr: vi.fn(),
    exit: vi.fn(),
    close: vi.fn(),
    cleanup: vi.fn(),
    error: vi.fn(),
  } satisfies ProcessEvents;
  readonly binding = {
    root: "/work",
    check: vi.fn(),
    revoked: new AbortController().signal,
  };
  readonly process = remoteProcess(
    {
      request: this.request,
      info: { platform: "linux", shellPath: "/bin/bash" },
    },
    this.binding,
  );
  readonly handle = this.process.spawn(command);

  emit(kind: string, data: Record<string, unknown>): void {
    this.request.mock.calls[0][2]?.onEvent?.(kind, data);
  }
  async finish(result = completed): Promise<void> {
    this.resolve(result);
    await Promise.resolve();
  }
  async fail(error: Error): Promise<void> {
    this.reject(error);
    await Promise.resolve();
  }
}

it("preserves an explicitly empty POSIX PATH for the relative lookup check", async () => {
  const f = new Fixture();
  const search = f.process.searchPath?.();
  f.emit("stdout", { base64: Buffer.from("\n").toString("base64") });
  f.emit("exit", { ...exit, exitCode: 0 });
  f.emit("outputClosed", { outputComplete: true });
  await f.finish({ ...completed, exitCode: 0 });
  await expect(search).resolves.toBe("");
});

it("skips the POSIX PATH probe on Windows", async () => {
  const request = vi
    .fn<ExecClient["request"]>()
    .mockRejectedValue(new ExecError("EINVAL", "invalid executable"));
  const remote = remoteProcess(
    {
      request,
      info: {
        platform: "win32",
        shellPath:
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      },
    },
    { root: "C:\\project" },
  );
  await expect(remote.searchPath?.()).resolves.toBeUndefined();
  expect(request).not.toHaveBeenCalled();
});

afterEach(() => {
  vi.useRealTimers();
});

it("subscribes before sending, preserves env deletions and waits for cleanup after exit and EOF", async () => {
  const f = new Fixture();
  expect(f.process.shellPath).toBe(command.file);
  expect(f.handle.local).toBeUndefined();
  expect(f.request).not.toHaveBeenCalled();
  f.handle.observe(f.events);
  expect(() => {
    f.handle.observe(f.events);
  }).toThrow();
  expect(f.request).toHaveBeenCalledOnce();
  expect(f.request).toHaveBeenCalledWith(
    "exec",
    { ...command, root: "/work", env: { SET: "v", EMPTY: "", DROP: null } },
    expect.objectContaining({
      check: f.binding.check,
      revoked: f.binding.revoked,
    }),
  );
  f.emit("exit", exit);
  f.emit("stderr", { base64: "AP8=" });
  f.emit("outputClosed", { outputComplete: true });
  expect(f.events.exit).toHaveBeenCalledOnce();
  expect(f.events.exit).toHaveBeenCalledWith(7, null);
  expect(f.events.stderr).toHaveBeenCalledWith(Buffer.from([0, 255]));
  expect(f.handle.probeTree()).toBe("unknown");
  expect(f.events.close).not.toHaveBeenCalled();
  await f.finish({
    ...completed,
    cleanup: "unconfirmed",
    terminatedChildren: true,
  });
  expect(f.events.close).toHaveBeenCalledOnce();
  expect(f.events.close).toHaveBeenCalledWith(7, null, {
    outputComplete: true,
    outcomeUnknown: false,
    cleanup: "unconfirmed",
    terminatedChildren: true,
  });
  expect(f.events.error).not.toHaveBeenCalled();
  expect(f.handle.probeTree()).toBe("unknown");
});

it("allows both pipes to close before a long-running command exits", async () => {
  vi.useFakeTimers();
  const f = new Fixture();
  f.handle.observe(f.events);
  f.emit("outputClosed", { outputComplete: true });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.events.close).not.toHaveBeenCalled();
  f.emit("exit", exit);
  await f.finish();
  expect(f.handle.probeTree()).toBe("stopped");
});

it.each([false, true])(
  "does not report a confirmed cancellation as a launch rejection (sent=%s)",
  async (sent) => {
    const f = new Fixture();
    f.handle.observe(f.events);
    const stopped = f.handle.stop();
    await f.fail(new ExecError("CANCELLED", "cancelled", sent));
    expect(await stopped).toEqual({ status: "confirmed" });
    expect(f.events.close).toHaveBeenCalledOnce();
    expect(f.events.close).toHaveBeenCalledWith(null, null, {
      cleanup: "confirmed",
      outputComplete: false,
      outcomeUnknown: false,
      delivery: sent ? undefined : "not-sent",
    });
    expect(f.events.error).not.toHaveBeenCalled();
    expect(f.events.exit).not.toHaveBeenCalled();
  },
);

it("stops an unobserved command without ever sending it", async () => {
  const f = new Fixture();
  expect(await f.handle.stop()).toEqual({ status: "confirmed" });
  f.handle.observe(f.events);
  expect(f.request).not.toHaveBeenCalled();
  expect(f.events.close).toHaveBeenCalledOnce();
  expect(f.handle.probeTree()).toBe("stopped");
});

it("does not dispatch a command if attaching its observer fails", () => {
  const f = new Fixture();
  Object.defineProperty(f.events, "exit", { value: null });
  expect(() => {
    f.handle.observe(f.events);
  }).toThrow();
  expect(f.request).not.toHaveBeenCalled();
});

it("cancels on a failed output callback without losing the cleanup receipt", async () => {
  const f = new Fixture();
  const error = new Error("Output sink failed");
  f.events.stdout.mockImplementation(() => {
    throw error;
  });
  f.handle.observe(f.events);
  f.emit("stdout", { base64: "QQ==" });
  expect(f.request.mock.calls[0][2]?.signal?.aborted).toBe(true);
  expect(f.events.error).toHaveBeenCalledWith(error, "stdout");
  const stop = f.handle.stop();
  f.emit("exit", exit);
  f.emit("outputClosed", { outputComplete: true });
  await f.finish();
  expect(await stop).toEqual({ status: "confirmed" });
  expect(f.events.close).toHaveBeenCalledWith(
    7,
    null,
    expect.objectContaining({
      outputComplete: false,
      cleanup: "confirmed",
    }),
  );
});

it("stopping output locally never upgrades dropped logs to complete", async () => {
  const f = new Fixture();
  f.handle.observe(f.events);
  f.handle.closeOutput();
  f.emit("stdout", { base64: "QQ==" });
  f.emit("outputClosed", { outputComplete: true });
  f.emit("exit", exit);
  expect(f.request.mock.calls[0][2]?.signal?.aborted).toBe(false);
  await f.finish();
  expect(f.events.stdout).not.toHaveBeenCalled();
  expect(f.events.close).toHaveBeenCalledWith(
    7,
    null,
    expect.objectContaining({
      outputComplete: false,
      cleanup: "confirmed",
    }),
  );
});

it("distinguishes launch refusal from missing confirmation", async () => {
  const f = new Fixture();
  f.handle.observe(f.events);
  const failure = new ExecError("SPAWN_ERROR", "bad executable", true);
  await f.fail(failure);
  expect(f.events.error).toHaveBeenCalledWith(failure, "spawn");
  expect(f.events.exit).not.toHaveBeenCalled();
  expect(f.events.close).toHaveBeenCalledWith(
    null,
    null,
    expect.objectContaining({
      outcomeUnknown: false,
      cleanup: "confirmed",
    }),
  );
  expect(await f.handle.stop()).toEqual({ status: "confirmed" });
});

it.each([false, true])(
  "retains only known results on loss (exited %s)",
  async (exited) => {
    const f = new Fixture();
    f.handle.observe(f.events);
    if (exited) f.emit("exit", exit);
    await f.fail(new ExecError("LOST", "channel lost", true, true));
    expect(f.events.close).toHaveBeenCalledOnce();
    expect(f.events.close).toHaveBeenCalledWith(exited ? 7 : null, null, {
      outputComplete: false,
      delivery: "disconnected",
      outcomeUnknown: !exited,
      cleanup: "unconfirmed",
    });
    expect(f.events.error).not.toHaveBeenCalled();
    expect(f.handle.probeTree()).toBe("unknown");
  },
);

it("shares cancellation and keeps the original receipt after stop times out", async () => {
  vi.useFakeTimers();
  const f = new Fixture();
  f.handle.observe(f.events);
  const wait = f.handle.stop();
  expect(f.handle.stop()).toBe(wait);
  expect(f.request.mock.calls[0][2]?.signal?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(1500);
  expect(await wait).toMatchObject({ status: "unconfirmed" });
  expect(f.events.close).not.toHaveBeenCalled();
  f.emit("outputClosed", { outputComplete: true });
  f.emit("exit", exit);
  await f.finish();
  expect(f.events.close).toHaveBeenCalledOnce();
  expect(f.events.cleanup).not.toHaveBeenCalled();
  expect(f.handle.probeTree()).toBe("stopped");
  expect(vi.getTimerCount()).toBe(0);
});

it("delivers a late cleanup only after updating the probe and never repeats close", async () => {
  vi.useFakeTimers();
  const f = new Fixture();
  f.events.cleanup.mockImplementation(() => f.handle.probeTree());
  f.handle.observe(f.events);
  f.emit("exit", exit);
  f.emit("outputClosed", { outputComplete: true });
  await vi.advanceTimersByTimeAsync(6000);
  expect(f.events.close).toHaveBeenCalledOnce();
  expect(f.events.close).toHaveBeenCalledWith(7, null, {
    pending: true,
    cleanup: "unconfirmed",
    outputComplete: true,
    outcomeUnknown: false,
  });
  await f.finish({ ...completed, terminatedChildren: true });
  expect(f.events.cleanup).toHaveBeenCalledOnce();
  expect(f.events.cleanup).toHaveBeenCalledWith({
    cleanup: "confirmed",
    terminatedChildren: true,
  });
  expect(f.events.cleanup).toHaveReturnedWith("stopped");
  expect(f.events.close).toHaveBeenCalledOnce();
  expect(f.events.exit).toHaveBeenCalledOnce();
});

import { ShellJobRegistry } from "../../shell-jobs/registry.js";
import { InMemoryShellJobStore } from "../../shell-jobs/store.js";
it("B3 retains a timed-out request until the late receipt updates only its cleanup", async () => {
  vi.useFakeTimers();
  const f = new Fixture();
  const store = new InMemoryShellJobStore();
  const release = vi.fn();
  const registry = new ShellJobRegistry({ store });
  const { jobId } = await registry.start({
    sessionId: "s",
    metadata: { remoteWorkspace: "pi", remoteFsId: "device" },
    timeoutMs: null,
    spawn: () => f.handle,
    release,
  });
  f.emit("exit", exit);
  f.emit("outputClosed", { outputComplete: true });
  await vi.advanceTimersByTimeAsync(5100);
  const receipt = await registry.waitForForeground(jobId, "s", {
    signal: new AbortController().signal,
    onBackground: vi.fn(),
  });
  expect(receipt.snapshot.metadata).toMatchObject({
    exitCode: 7,
    cleanup: "unconfirmed",
    outputComplete: true,
  });
  const original = store.get(jobId);
  expect(release).not.toHaveBeenCalled();
  await f.finish({ ...completed, terminatedChildren: true });
  await vi.advanceTimersByTimeAsync(1);
  expect(release).toHaveBeenCalledOnce();
  expect(store.get(jobId)).toMatchObject({
    exitCode: 7,
    cleanup: "confirmed",
    outputComplete: true,
    terminatedChildren: true,
    resultReadyAt: original?.resultReadyAt,
  });
});

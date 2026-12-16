import path from "node:path";
import os from "node:os";
import { expect, it, vi } from "vitest";
import { ShellJobRegistry } from "../shell-jobs/registry.js";
import { InMemoryShellJobStore } from "../shell-jobs/store.js";
import { createBashFixture as createBashTool } from "../execution/process.test-utils.js";
import { createTaskTool } from "../tools/task.js";
import { createTestEnvironment } from "./testing.js";
import type {
  ProcessEvents,
  ProcessHandle,
  StopResult,
  WorkspaceProcess,
} from "./types.js";

class ControlledProcess implements ProcessHandle {
  events!: ProcessEvents;
  readonly observe = vi.fn((events: ProcessEvents) => {
    this.events = events;
  });
  readonly closeOutput = vi.fn();
  readonly stop = vi
    .fn<ProcessHandle["stop"]>()
    .mockResolvedValue({ status: "confirmed" });
  readonly probeTree = vi
    .fn<ProcessHandle["probeTree"]>()
    .mockReturnValue("unknown");
}

class BashFixture {
  readonly child = new ControlledProcess();
  readonly store = new InMemoryShellJobStore();
  readonly registry = new ShellJobRegistry({
    store: this.store,
    createJobId: (): string => "job",
    outputDrainMs: 30,
  });
  readonly workdir = path.join(os.tmpdir(), "target-process");
  readonly release = vi.fn();
  readonly retain = vi.fn(() => this.release);
  readonly controller = new AbortController();
  readonly spawn = vi.fn<WorkspaceProcess["spawn"]>(() => this.child);
  readonly environment = createTestEnvironment({
    workdir: this.workdir,
    process: { spawn: this.spawn },
    retain: this.retain,
    resolveCommandContext: () => ({
      kind: "host-local",
      cwd: this.workdir,
      commandPrefix: ["wrapper", "--"],
      env: { TARGET_MARK: "selected" },
    }),
  });
  readonly context = {
    environment: this.environment,
    signal: this.controller.signal,
    sessionId: "session",
    messageId: "message",
    callId: "call",
    owner: {
      sessionId: "session",
      rootRunId: "run",
      messageId: "message",
      callId: "call",
      workspaceKey: this.workdir,
    },
    reportCleanup: vi.fn(),
    detachCleanupOwnership: vi.fn(),
  };
  readonly preflight = vi.fn(() =>
    Promise.resolve({ cdTargets: [], resolvedPaths: [] }),
  );
  readonly bash = createBashTool({
    shell: { acceptable: () => "/bin/bash" },
    registry: this.registry,
    preflight: this.preflight,
  });
  execute(
    params: Record<string, unknown> = {},
  ): ReturnType<typeof this.bash.execute> {
    return this.bash.execute(
      { command: "echo fixture", ...params },
      this.context,
    );
  }
}

it.each(["cancel", "timeout", "stdin"] as const)(
  "T7 stops once on %s and waits for the output acknowledgement",
  async (reason) => {
    const f = new BashFixture();
    if (reason === "stdin")
      f.child.observe.mockImplementationOnce((events) => {
        f.child.events = events;
        events.error(new Error("stdin failed"), "stdin");
      });
    const result = f.execute({
      auto_background: false,
      timeout: reason === "timeout" ? 10 : 10000,
    });
    await vi.waitFor(() => {
      expect(f.child.observe).toHaveBeenCalledOnce();
    });
    if (reason === "cancel") f.controller.abort();
    const receipt = await result;
    expect(receipt.executionOutcome).toBe(
      reason === "timeout" ? "timed-out" : "cancelled",
    );
    if (reason === "stdin")
      expect(receipt.metadata?.error).toBe("stdin failed");
    expect(f.spawn).toHaveBeenCalledOnce();
    expect(f.retain).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(f.child.closeOutput).toHaveBeenCalledOnce();
    });
    expect(f.child.stop).toHaveBeenCalledOnce();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.context.reportCleanup).not.toHaveBeenCalledWith("confirmed");
    f.child.events.close(null, "SIGTERM");
    await f.registry.dispose();
    expect(f.context.reportCleanup).toHaveBeenLastCalledWith("confirmed");
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.store.get("job")).toMatchObject({
      outputComplete: false,
      cleanup: "confirmed",
    });
  },
);

it("T7 records a rejected launch without losing the reserved reference or retrying", async () => {
  const f = new BashFixture();
  f.spawn.mockImplementationOnce(() => {
    expect(f.store.get("job")).toMatchObject({ status: null, pid: null });
    throw new Error("target refused spawn");
  });
  await expect(f.execute()).rejects.toThrow("target refused spawn");
  expect(f.spawn).toHaveBeenCalledOnce();
  expect(f.release).toHaveBeenCalledOnce();
  expect(f.store.get("job")).toMatchObject({
    status: "failed",
    cleanup: "confirmed",
  });
  await f.registry.dispose();
});

it.each(["cancel", "close-admission"])(
  "T8 observes buffered events and closes both sides when the factory races %s",
  async (reason) => {
    const f = new BashFixture();
    f.child.observe.mockImplementationOnce((events) => {
      f.child.events = events;
      events.stdout(new TextEncoder().encode("early output"));
    });
    f.spawn.mockImplementationOnce(() => {
      if (reason === "cancel") f.controller.abort();
      else f.registry.closeAdmission();
      return f.child;
    });
    const result = await f.execute();
    expect(result.executionOutcome).toBe("cancelled");
    expect(result.output).toContain("early output");
    expect(f.store.get("job")?.stopReason).toBe(
      reason === "cancel" ? "user" : "shutdown",
    );
    expect(f.child.observe).toHaveBeenCalledOnce();
    expect(f.child.closeOutput).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(f.child.stop).toHaveBeenCalledOnce();
    });
    expect(f.release).not.toHaveBeenCalled();
    f.child.events.close(null, "SIGTERM");
    await f.registry.dispose();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.child.closeOutput).toHaveBeenCalledOnce();
  },
);

it("T8 promotes the same pidless process, reads later output, and holds the lease after exit and close until tree confirmation", async () => {
  const f = new BashFixture();
  let confirm!: (value: StopResult) => void;
  f.child.stop.mockReturnValue(
    new Promise((resolve) => {
      confirm = resolve;
    }),
  );
  const pending = f.execute({ wait_ms: 1 });
  const receipt = await pending;
  expect(receipt.metadata).toMatchObject({ mode: "background", jobId: "job" });
  expect(f.context.detachCleanupOwnership).toHaveBeenCalledOnce();
  expect(f.preflight).toHaveBeenCalledWith(
    expect.objectContaining({ cwd: f.workdir }),
  );
  expect(f.spawn).toHaveBeenCalledWith(
    expect.objectContaining({
      cwd: f.workdir,
      file: "wrapper",
      args: ["--", "/bin/bash", "-lc", "echo fixture"],
    }),
  );
  expect(f.spawn.mock.calls[0][0].env).toMatchObject({
    TARGET_MARK: "selected",
    OHBABY_WORKDIR: f.workdir,
  });
  f.registry.stopForeground("run", "owner-ended");
  f.controller.abort();
  expect(f.child.stop).not.toHaveBeenCalled();
  const task = createTaskTool(f.registry);
  const later = {
    ...f.context,
    signal: new AbortController().signal,
    callId: "later",
  };
  const output = (): ReturnType<typeof task.execute> =>
    task.execute({ action: "output", job_id: "job", block: false }, later);
  f.child.events.stdout(new TextEncoder().encode("after run"));
  expect((await output()).output).toContain("after run");
  f.child.events.stderr(new TextEncoder().encode(" and stderr"));
  expect((await output()).output).toContain("after run and stderr");
  await task.execute({ action: "stop", job_id: "job" }, later);
  await vi.waitFor(() => {
    expect(f.child.stop).toHaveBeenCalledOnce();
  });
  f.child.events.exit(null, "SIGTERM");
  expect(f.release).not.toHaveBeenCalled();
  f.child.events.close(null, "SIGTERM");
  await f.registry.refreshLocalOwner("session", null);
  expect(f.store.get("job")).toMatchObject({
    pid: null,
    pgid: null,
    cleanup: "in-progress",
    settledAt: null,
  });
  expect(f.release).not.toHaveBeenCalled();
  confirm({ status: "confirmed" });
  await f.registry.dispose();
  expect(f.child.stop).toHaveBeenCalledOnce();
  expect(f.release).toHaveBeenCalledOnce();
  expect(f.spawn).toHaveBeenCalledOnce();
});

it("T8 never infers cleanup from a missing pid, a process error or output closure", async () => {
  const f = new BashFixture();
  f.child.stop.mockResolvedValue({
    status: "unconfirmed",
    reason: "probe-failed",
  });
  const pending = f.execute({ auto_background: false });
  await vi.waitFor(() => {
    expect(f.child.observe).toHaveBeenCalledOnce();
  });
  f.child.events.error(new Error("execution failed"), "spawn");
  f.child.events.close(1, null);
  expect((await pending).executionOutcome).toBe("error");
  const cleanup = await f.registry.stopByRootRun("run", "owner-ended");
  expect(cleanup.confirmed).toBe(false);
  expect(f.release).not.toHaveBeenCalled();
  f.child.probeTree.mockReturnValue("stopped");
  await f.registry.refreshLocalOwner("session", null);
  await cleanup.settled;
  expect(f.release).toHaveBeenCalledOnce();
  expect(f.child.stop).toHaveBeenCalledOnce();
  await f.registry.dispose();
});

it("T8 closes an unobservable handle and releases only after stop succeeds", async () => {
  const f = new BashFixture();
  f.child.observe.mockImplementationOnce(() => {
    throw new Error("attach failed");
  });
  await expect(f.execute()).rejects.toThrow("attach failed");
  await f.registry.dispose();
  expect(f.child.stop).toHaveBeenCalledOnce();
  expect(f.child.closeOutput).toHaveBeenCalledOnce();
  expect(f.release).toHaveBeenCalledOnce();
  expect(f.store.get("job")).toMatchObject({
    outputComplete: false,
    cleanup: "confirmed",
  });
});

it("T7 rejects a managed launch without its environment before any process starts", async () => {
  const f = new BashFixture();
  await expect(
    f.bash.execute(
      { command: "echo fixture" },
      { ...f.context, environment: undefined },
    ),
  ).rejects.toThrow("requires a tool execution environment");
  expect(f.spawn).not.toHaveBeenCalled();
  expect(f.registry.hasActiveWork()).toBe(false);
});

it("T8 ignores a late stdin error after successful exit while draining output", async () => {
  const f = new BashFixture();
  f.child.observe.mockImplementationOnce((events) => {
    events.exit(0, null);
    events.error(new Error("late EPIPE"), "stdin");
    events.stdout(new TextEncoder().encode("last output"));
    f.child.probeTree.mockReturnValue("stopped");
    events.close(0, null);
  });
  const result = await f.execute();
  expect(result.executionOutcome).toBe("success");
  expect(result.output).toContain("last output");
  expect(f.child.stop).not.toHaveBeenCalled();
  await f.registry.dispose();
  expect(f.release).toHaveBeenCalledOnce();
});

it("T8 keeps draining after both output shutdown and its error observer throw", async () => {
  const f = new BashFixture();
  const failure = new Error("output close failed");
  f.child.closeOutput.mockImplementationOnce(() => {
    throw failure;
  });
  const reportCleanupError = vi.fn(() => {
    throw new Error("observer failed");
  });
  f.child.observe.mockImplementationOnce((events) => {
    f.child.events = events;
    f.child.probeTree.mockReturnValue("stopped");
    events.exit(0, null);
  });
  await f.bash.execute(
    { command: "echo fixture" },
    { ...f.context, reportCleanupError },
  );
  expect(reportCleanupError).toHaveBeenCalledWith(failure);
  expect(f.release).not.toHaveBeenCalled();
  f.child.events.close(0, null);
  await f.registry.dispose();
  expect(f.release).toHaveBeenCalledOnce();
});

it("B1 rejects missing process capabilities before Bash preparation or host spawn", async () => {
  const f = new BashFixture();
  await expect(
    f.bash.execute(
      { command: "echo fixture" },
      {
        ...f.context,
        environment: { ...f.environment, process: {} as WorkspaceProcess },
      },
    ),
  ).rejects.toThrow("Missing target command capabilities");
  expect(f.preflight).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  expect(f.retain).not.toHaveBeenCalled();
  await f.registry.dispose();
});

it("B8 releases the original job reference after replacing the same scope", async () => {
  const f = new BashFixture();
  const { createHostLocalSandboxManager } =
    await import("../adapters/ui-runtime/host-local-environment.js");
  const manager = createHostLocalSandboxManager(process.cwd());
  const scope = { sessionId: "session", workdir: process.cwd() };
  const nextRelease = vi.fn();
  try {
    const old = await manager.prepare(scope, f.environment);
    const running = f.bash.execute(
      { command: "echo old" },
      { ...f.context, environment: old },
    );
    await vi.waitFor(() => {
      expect(f.child.observe).toHaveBeenCalledOnce();
    });
    await manager.destroyContext(scope);
    const next = await manager.prepare(scope, {
      ...f.environment,
      retain: () => nextRelease,
    });
    if (!next.retain) throw new Error("Missing replacement retain");
    const release = next.retain();
    expect(old.scopeKey).toBe(next.scopeKey);
    expect(() => old.assertCurrent?.()).toThrow();
    f.child.probeTree.mockReturnValue("stopped");
    f.child.events.exit(0, null);
    f.child.events.close(0, null);
    await running;
    await f.registry.dispose();
    expect(f.release).toHaveBeenCalledOnce();
    expect(nextRelease).not.toHaveBeenCalled();
    expect(() => next.assertCurrent?.()).not.toThrow();
    await release();
    expect(nextRelease).toHaveBeenCalledOnce();
  } finally {
    await manager.dispose();
  }
});

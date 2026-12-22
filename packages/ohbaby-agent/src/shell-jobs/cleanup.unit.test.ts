import { getSourceCleanupState } from "../core/tool-scheduler/source-cleanup.js";
import { waitForCleanup } from "../core/tool-scheduler/run-cleanup.js";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shellJobFixture } from "./fixtures/shell-job.js";
import { ShellJobRecovery } from "./recovery.js";
import { InMemoryShellJobStore } from "./store.js";
import {
  TestShellJobRegistry as ShellJobRegistry,
  type ShellJobSnapshot,
} from "../execution/process.test-utils.js";

class Child extends EventEmitter {
  readonly pid = 424242;
  readonly stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  readonly stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });
}
const start = (
  registry: ShellJobRegistry,
  child: Child,
  extra = {},
): Promise<ShellJobSnapshot> =>
  registry.start({
    child: () => child as unknown as ChildProcess,
    sessionId: "cleanup-test",
    timeoutMs: 10000,
    ...extra,
  });
afterEach(() => vi.useRealTimers());
describe("shell job cleanup ownership", () => {
  it.each(["foreground", "background", "natural"] as const)(
    "keeps a naturally closed %s shell unblocked and releases its real cleanup guard",
    async (mode) => {
      const store = new InMemoryShellJobStore();
      let alive = true;
      const killTree = vi.fn(() => {
        alive = false;
        return {
          status: "confirmed" as const,
          terminatedChildren: true as const,
        };
      });
      const registry = new ShellJobRegistry({
        store,
        probeTree: (): "running" | "stopped" => (alive ? "running" : "stopped"),
        killTree,
      });
      const owner = {
        sessionId: "cleanup-test",
        rootSessionId: `close-${mode}`,
        rootRunId: `run-${mode}`,
        workspaceKey: `/close-${mode}`,
        messageId: "m",
        callId: "c",
      };
      const child = new Child();
      try {
        const job = await start(registry, child, {
          owner,
          background: mode !== "foreground",
        });
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
        expect(getSourceCleanupState(owner)).toBeUndefined();
        if (mode === "foreground")
          registry.stopForeground(owner.rootRunId, "owner-ended");
        else if (mode === "background")
          await registry.stopForUser(job.jobId, owner.sessionId, undefined);
        else alive = false;
        await vi.waitFor(() => {
          expect(store.get(job.jobId)).toMatchObject({
            status: "completed",
            stopReason: null,
            cleanup: "confirmed",
            terminatedChildren: mode !== "natural",
          });
        });
        expect(killTree).toHaveBeenCalledTimes(mode === "natural" ? 0 : 1);
        expect(getSourceCleanupState(owner)).toBeUndefined();
      } finally {
        await registry.dispose();
      }
    },
  );

  it("retains an unknown tree after exit and releases once on late evidence", async () => {
    vi.useFakeTimers();
    const killTree = vi.fn(() => ({
      status: "unconfirmed" as const,
      reason: "probe-failed" as const,
    }));
    const release = vi.fn();
    let stopped = false;
    const registry = new ShellJobRegistry({
      killTree,
      outputDrainMs: 25,
      probeTree: (): "stopped" | "unknown" => (stopped ? "stopped" : "unknown"),
    });
    const child = new Child();
    const job = await start(registry, child, { release, timeoutMs: 10 });
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    await vi.advanceTimersByTimeAsync(100);
    expect(registry.get(job.jobId, "cleanup-test")).toMatchObject({
      status: "completed",
      metadata: { cleanup: "unconfirmed", outputComplete: true },
    });
    expect(release).not.toHaveBeenCalled();
    stopped = true;
    await registry.refreshLocalOwner("cleanup-test", null);
    await registry.dispose();
    expect(release).toHaveBeenCalledOnce();
    expect(killTree).toHaveBeenCalledOnce();
  });

  it.each(["running", "unknown"] as const)(
    "lets a slow filter finish after an initial %s probe",
    async (initial) => {
      vi.useFakeTimers();
      const child = new Child();
      const killTree = vi.fn();
      let stopped = false;
      const registry = new ShellJobRegistry({
        killTree,
        outputDrainMs: 300,
        probeTree: (): "running" | "unknown" | "stopped" =>
          stopped ? "stopped" : initial,
      });
      const job = await start(registry, child);
      child.emit("exit", 0, null);
      if (initial === "unknown") child.emit("close", 0, null);
      await vi.advanceTimersByTimeAsync(120);
      stopped = true;
      if (initial === "running") {
        child.stdout.emit("data", Buffer.from("last line"));
        child.emit("close", 0, null);
      }
      await vi.advanceTimersByTimeAsync(300);
      const result = await registry.waitForTerminal(job.jobId, "cleanup-test");
      expect(result.metadata).toMatchObject({
        cleanup: "confirmed",
        outputComplete: true,
      });
      if (initial === "running") expect(result.output).toContain("last line");
      expect(killTree).not.toHaveBeenCalled();
      await registry.dispose();
    },
  );

  it("keeps a completed background notice when shutdown cuts output drain short", async () => {
    const store = new InMemoryShellJobStore();
    const child = new Child();
    const registry = new ShellJobRegistry({
      store,
      killTree: vi.fn(),
      probeTree: (): "stopped" => "stopped",
    });
    const job = await start(registry, child, { background: true });
    child.emit("exit", 0, null);
    const closing = registry.dispose();
    await vi.waitFor(() => {
      expect(store.get(job.jobId)).toMatchObject({
        status: "completed",
        noticeState: "pending",
        exitCode: 0,
        outputComplete: false,
      });
    });
    child.emit("close", 0, null);
    await closing;
  });

  it("cuts the grace period short at the output limit without cancelling the exited leader", async () => {
    vi.useFakeTimers();
    const killTree = vi.fn(() => ({ status: "confirmed" as const }));
    const registry = new ShellJobRegistry({
      maxOutputBytes: 4,
      killTree,
      probeTree: (): "running" => "running",
    });
    const child = new Child();
    const job = await start(registry, child);
    child.emit("exit", 0, null);
    child.stdout.emit("data", Buffer.from("tail"));
    expect(killTree).toHaveBeenCalledOnce();
    child.emit("close", 0, null);
    await vi.advanceTimersByTimeAsync(2000);
    const result = await registry.waitForTerminal(job.jobId, "cleanup-test");
    expect(result.metadata).toMatchObject({
      exitCode: 0,
      status: "completed",
      outputComplete: false,
    });
    expect(killTree).toHaveBeenCalledOnce();
    await registry.dispose();
  });

  it("records the trusted launch workspace independently of command cwd", async () => {
    const store = new InMemoryShellJobStore();
    const registry = new ShellJobRegistry({
      store,
      killTree: () => ({ status: "confirmed" }),
      probeTree: () => "stopped",
    });
    const child = new Child();
    const job = await start(registry, child, {
      owner: {
        sessionId: "cleanup-test",
        rootSessionId: "root",
        workspaceKey: "/trusted",
        messageId: "m",
        callId: "c",
      },
      metadata: { cwd: "/trusted/subdir" },
    });
    expect(store.get(job.jobId)).toMatchObject({
      workspaceKey: "/trusted",
      cwd: "/trusted/subdir",
    });
    child.emit("close", 0, null);
    await registry.dispose();
  });

  it("waits for a short delayed close and persisted settlement during disposal", async () => {
    const store = new InMemoryShellJobStore();
    const child = new Child();
    const registry = new ShellJobRegistry({
      store,
      killTree: () => ({ status: "confirmed" }),
      probeTree: () => "stopped",
      outputDrainMs: 100,
    });
    const job = await start(registry, child, { background: true });
    const closing = registry.dispose();
    setTimeout(() => child.emit("close", null, "SIGTERM"), 10);
    await expect(closing).resolves.toBeUndefined();
    expect(store.get(job.jobId)?.settledAt).not.toBeNull();
    expect(registry.hasActiveWork()).toBe(false);
  });

  it("does not report disposal confirmed while the output close and settlement are pending", async () => {
    const store = new InMemoryShellJobStore();
    const registry = new ShellJobRegistry({
      store,
      killTree: () => ({ status: "confirmed" }),
      probeTree: () => "stopped",
      outputDrainMs: 10,
    });
    const child = new Child();
    const job = await start(registry, child, { background: true });
    await expect(registry.dispose()).rejects.toThrow("unconfirmed");
    expect(store.get(job.jobId)?.settledAt).toBeNull();
    child.emit("close", null, "SIGTERM");
    await vi.waitFor(() => {
      expect(registry.hasActiveWork()).toBe(false);
    });
    await expect(registry.dispose()).resolves.toBeUndefined();
  });
  it("detaches bounded output and cleanup waiters after timeout or abort", async () => {
    const registry = new ShellJobRegistry({
      killTree: () => ({ status: "unconfirmed" }),
      probeTree: () => "running",
    });
    const child = new Child();
    const job = await start(registry, child, {
      owner: {
        sessionId: "cleanup-test",
        rootRunId: "run",
        messageId: "m",
        callId: "c",
      },
      background: true,
    });
    const internals = registry as unknown as {
      jobs: Map<
        string,
        { resultWaiters: Set<unknown>; confirmationWaiters?: Set<unknown> }
      >;
    };
    for (let n = 0; n < 10; n++)
      await registry.output(job.jobId, "cleanup-test", {
        block: true,
        waitMs: 1,
      });
    const controller = new AbortController();
    const aborted = registry.output(job.jobId, "cleanup-test", {
      block: true,
      waitMs: 1000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(aborted).rejects.toThrow("cancelled");
    expect(internals.jobs.get(job.jobId)?.resultWaiters.size).toBe(0);
    for (let n = 0; n < 10; n++) {
      const result = await registry.stopByRootRun("run", "rewound");
      if (!result.settled) throw new Error("expected pending cleanup");
      expect(await waitForCleanup(result.settled, 1, result.cancelWait)).toBe(
        false,
      );
    }
    expect(internals.jobs.get(job.jobId)?.confirmationWaiters?.size ?? 0).toBe(
      0,
    );
    child.emit("close", null, "SIGKILL");
    await expect(registry.dispose()).rejects.toThrow("unconfirmed");
  });

  it("reads raw live tails only within their owner scope", async () => {
    const store = new InMemoryShellJobStore();
    const registry = new ShellJobRegistry({
      store,
      killTree: () => ({ status: "confirmed" }),
      probeTree: () => "stopped",
    });
    const child = new Child();
    const job = await start(registry, child, {
      background: true,
      contextScopeId: "child-a",
    });
    try {
      child.stdout.emit("data", Buffer.from("raw-output"));
      expect(
        registry.getCurrentRecord(job.jobId, "cleanup-test", "child-a"),
      ).toMatchObject({
        source: "live",
        record: { outputTail: "raw-output", outputBytes: 10 },
      });
      expect(() =>
        registry.getCurrentRecord(job.jobId, "cleanup-test", "child-b"),
      ).toThrow();
      expect(() =>
        registry.getCurrentRecord(job.jobId, "different", "child-a"),
      ).toThrow();
      child.emit("close", 0, null);
    } finally {
      await registry.dispose();
    }
  });
  it("tolerates rows deleted during recovery observation but preserves real probe errors", async () => {
    const store = new InMemoryShellJobStore();
    await store.insert(shellJobFixture({ cleanup: "unconfirmed" }));
    const recovery = new ShellJobRecovery({
      store,
      backend: { ownerId: "new", pid: 1, startToken: "new" },
    });
    const registry = new ShellJobRegistry({
      store,
      recovery,
      killTree: () => ({ status: "confirmed" }),
    });
    const originalGet = store.get.bind(store);
    let deleted = false;
    vi.spyOn(store, "get").mockImplementation((id) =>
      deleted ? null : originalGet(id),
    );
    const probe = vi.spyOn(recovery, "refresh").mockImplementation(() => {
      deleted = true;
      return Promise.reject(new Error("Unknown shell job"));
    });
    await expect(registry.refreshRoot("s")).resolves.toBeUndefined();
    deleted = false;
    probe.mockRejectedValue(new Error("database unavailable"));
    await expect(registry.refreshRoot("s")).rejects.toThrow(
      "database unavailable",
    );
    probe.mockRestore();
    vi.restoreAllMocks();
    await registry.dispose();
  });

  it("refreshes an unconfirmed local group before admitting a new background job", async () => {
    let stopped = false;
    const store = new InMemoryShellJobStore();
    const killTree = vi.fn(() => ({ status: "unconfirmed" as const }));
    const registry = new ShellJobRegistry({
      store,
      killTree,
      backgroundLimit: () => Promise.resolve(1),
      probeTree: () => (stopped ? "stopped" : "running"),
    });
    const first = new Child();
    const job = await start(registry, first, { background: true });
    first.emit("close", 0, null);
    await registry.kill(job.jobId, "cleanup-test");
    await vi.waitFor(() => {
      expect(store.get(job.jobId)?.cleanup).toBe("unconfirmed");
    });
    stopped = true;
    const second = new Child();
    await start(registry, second, { background: true });
    expect(store.get(job.jobId)?.cleanup).toBe("confirmed");
    expect(killTree).toHaveBeenCalledTimes(1);
    second.emit("close", 0, null);
    await registry.dispose();
  });

  it("rechecks a retained group on a later rewind cleanup without another signal", async () => {
    let stopped = false;
    const killTree = vi.fn(() => ({ status: "unconfirmed" as const }));
    const registry = new ShellJobRegistry({
      killTree,
      probeTree: () => (stopped ? "stopped" : "running"),
    });
    const child = new Child();
    await start(registry, child, {
      owner: {
        rootRunId: "run",
        sessionId: "cleanup-test",
        messageId: "m",
        callId: "c",
      },
    });
    child.emit("close", 0, null);
    expect((await registry.stopByRootRun("run", "rewound")).confirmed).toBe(
      false,
    );
    stopped = true;
    expect((await registry.stopByRootRun("run", "rewound")).confirmed).toBe(
      true,
    );
    expect(killTree).toHaveBeenCalledTimes(1);
    await registry.dispose();
  });

  it("keeps naturally completed foreground descendants and resource release in the lease, excluding detached jobs", async () => {
    let stopped = false;
    const store = new InMemoryShellJobStore();
    const registry = new ShellJobRegistry({
      store,
      killTree: (): { status: "unconfirmed" } => ({ status: "unconfirmed" }),
      probeTree: (): "stopped" | "running" => (stopped ? "stopped" : "running"),
    });
    const owner = {
      rootRunId: "run",
      sessionId: "cleanup-test",
      messageId: "message",
      callId: "foreground",
    };
    let release!: () => void;
    const released = new Promise<void>((done) => {
      release = done;
    });
    const child = new Child();
    const detached = new Child();
    const foreground = await start(registry, child, {
      owner,
      release: () => released,
    });
    await start(registry, detached, { owner, background: true });
    child.emit("close", 0, null);
    await vi.waitFor(() => {
      expect(store.get(foreground.jobId)?.settledAt).toBeNull();
    });
    stopped = true;
    child.emit("exit", 0, null);
    expect(store.get(foreground.jobId)?.settledAt).toBeNull();
    release();
    await vi.waitFor(() => {
      expect(store.get(foreground.jobId)?.settledAt).not.toBeNull();
    });
    expect(registry.hasActiveWork("run")).toBe(true);
    detached.emit("close", 0, null);
    await registry.dispose();
  });
  it.each([
    { exitCode: 0, outcome: "completed", action: "kill" },
    { exitCode: 1, outcome: "failed", action: "timeout" },
  ] as const)(
    "retains $outcome after $action requests descendant cleanup",
    async ({ exitCode, outcome, action }) => {
      let stopped = false;
      const store = new InMemoryShellJobStore();
      const killTree = vi.fn(() => ({ status: "unconfirmed" as const }));
      const registry = new ShellJobRegistry({
        store,
        killTree,
        probeTree: (): "stopped" | "running" =>
          stopped ? "stopped" : "running",
      });
      const child = new Child();
      const job = await start(registry, child, {
        timeoutMs: action === "timeout" ? 100 : 10_000,
      });
      child.emit("close", exitCode, null);
      await vi.waitFor(() => {
        expect(store.get(job.jobId)?.status).toBe(outcome);
      });
      expect(registry.hasActiveWork()).toBe(true);
      if (action === "kill") await registry.kill(job.jobId, "cleanup-test");
      await vi.waitFor(() => {
        expect(killTree).toHaveBeenCalledOnce();
      });
      await vi.waitFor(() => {
        expect(store.get(job.jobId)).toMatchObject({
          status: outcome,
          stopReason: null,
          cleanup: "unconfirmed",
        });
      });
      expect(registry.get(job.jobId, "cleanup-test")).toMatchObject({
        status: outcome,
        metadata: { stopReason: null, cleanup: "unconfirmed" },
      });
      expect(registry.hasActiveWork()).toBe(true);
      stopped = true;
      child.emit("exit", exitCode, null);
      await vi.waitFor(() => {
        expect(registry.hasActiveWork()).toBe(false);
      });
      expect(store.get(job.jobId)).toMatchObject({
        status: outcome,
        stopReason: null,
        cleanup: "confirmed",
      });
    },
  );
  it("keeps execution cleanup unconfirmed until late process evidence arrives", async () => {
    let stopped = false;
    const registry = new ShellJobRegistry({
      killTree: (): { status: "unconfirmed" } => ({ status: "unconfirmed" }),
      probeTree: (): "stopped" | "running" => (stopped ? "stopped" : "running"),
    });
    const child = new Child();
    const sibling = new Child();
    const owner = {
      rootRunId: "child-run",
      sessionId: "cleanup-test",
      runId: "child-run",
      rootSessionId: "parent",
      runtimeGeneration: "runtime",
      workspaceKey: "workspace",
      messageId: "message",
      callId: "call",
    };
    await start(registry, child, { owner });
    const other = await start(registry, sibling, {
      owner: { ...owner, rootRunId: "sibling-run" },
    });
    const cleanup = await registry.stopByRootRun("child-run", "owner-ended");
    expect(cleanup.confirmed).toBe(false);
    let confirmed = false;
    void cleanup.settled?.then(() => {
      confirmed = true;
    });
    await Promise.resolve();
    expect(confirmed).toBe(false);
    expect(registry.get(other.jobId, "cleanup-test").status).toBe("running");
    stopped = true;
    child.emit("close", null, "SIGKILL");
    await cleanup.settled;
    expect(confirmed).toBe(true);
    expect(
      (await registry.stopByRootRun("child-run", "owner-ended")).confirmed,
    ).toBe(true);
    sibling.emit("close", 0, null);
    await registry.dispose();
  });
  it("returns the logical cancellation before cleanup and accepts late evidence without changing the outcome", async () => {
    vi.useFakeTimers();
    let state: "running" | "stopped" = "running";
    const killTree = vi.fn(
      () =>
        new Promise<void>(() => {
          /* Test-owned unresolved operation. */
        }),
    );
    const release = vi.fn();
    const registry = new ShellJobRegistry({
      killTree,
      probeTree: (): "running" | "stopped" | "unknown" => state,
      cleanupObservationMs: 50,
    });
    const child = new Child();
    const job = await start(registry, child, { release });
    const result = await registry.kill(job.jobId, "cleanup-test");
    expect(result.metadata).toMatchObject({
      status: "cancelled",
      cleanup: "in-progress",
    });
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
      "unconfirmed",
    );
    child.emit("close", 0, null);
    expect(release).not.toHaveBeenCalled();
    state = "stopped";
    child.emit("exit", 0, null);
    await Promise.resolve();
    expect(registry.get(job.jobId, "cleanup-test").metadata).toMatchObject({
      status: "cancelled",
      cleanup: "confirmed",
    });
    expect(release).toHaveBeenCalledTimes(1);
    await registry.kill(job.jobId, "cleanup-test");
    expect(killTree).toHaveBeenCalledTimes(1);
  });
  it("retains unconfirmed jobs through pruning and scope disposal without sending signals twice", async () => {
    let state: "running" | "stopped" = "running";
    const killTree = vi.fn(() => Promise.reject(new Error("kill failed")));
    const registry = new ShellJobRegistry({
      killTree,
      probeTree: (): "running" | "stopped" | "unknown" => state,
    });
    const child = new Child();
    const job = await start(registry, child);
    await registry.kill(job.jobId, "cleanup-test");
    await Promise.resolve();
    await registry.disposeSession("cleanup-test");
    expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
      "unconfirmed",
    );
    state = "stopped";
    for (let i = 0; i < 105; i++) {
      const done = new Child();
      await start(registry, done);
      done.emit("close", 0, null);
    }
    expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
      "unconfirmed",
    );
    expect(killTree).toHaveBeenCalledTimes(1);
    child.emit("close", 0, null);
    await vi.waitFor(() => {
      expect(registry.hasActiveWork()).toBe(false);
    });
  });
  it("confirms the stopped tree but retains the environment through output drain", async () => {
    vi.useFakeTimers();
    const killTree = vi.fn();
    const release = vi.fn();
    const registry = new ShellJobRegistry({
      killTree,
      probeTree: (): "stopped" => "stopped",
      outputDrainMs: 30,
    });
    const child = new Child();
    const job = await start(registry, child, { release });
    child.emit("exit", 0, null);
    await Promise.resolve();
    expect(release).not.toHaveBeenCalled();
    expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
      "confirmed",
    );
    await vi.advanceTimersByTimeAsync(30);
    expect(child.stdout.destroy).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    child.emit("close", 0, null);
    await Promise.resolve();
    expect(release).toHaveBeenCalledOnce();
    expect(registry.get(job.jobId, "cleanup-test").status).toBe("completed");
    expect(killTree).not.toHaveBeenCalled();
  });
  it("uses the terminator observation clock rather than an earlier registry deadline", async () => {
    vi.useFakeTimers();
    let complete!: (value: { status: "confirmed" }) => void;
    const registry = new ShellJobRegistry({
      killTree: (): Promise<{ status: "confirmed" }> =>
        new Promise((resolve) => {
          complete = resolve;
        }),
      terminationManagesObservation: true,
      probeTree: (): "running" => "running",
    });
    const child = new Child();
    const job = await start(registry, child);
    await registry.kill(job.jobId, "cleanup-test");
    await vi.advanceTimersByTimeAsync(1201);
    expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
      "in-progress",
    );
    await vi.waitFor(() => {
      expect(complete).toBeTypeOf("function");
    });
    complete({ status: "confirmed" });
    await vi.waitFor(() => {
      expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
        "confirmed",
      );
    });
    child.emit("close", null, "SIGKILL");
    expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
      "confirmed",
    );
  });
  it("preserves the normal shell result while unproven descendants retain lifetime cleanup", async () => {
    vi.useFakeTimers();
    let state: "unknown" | "stopped" = "unknown";
    const release = vi.fn();
    const killTree = vi.fn(() =>
      Promise.resolve({ status: "unconfirmed" as const }),
    );
    const registry = new ShellJobRegistry({
      killTree,
      probeTree: (): "running" | "stopped" | "unknown" => state,
    });
    const child = new Child();
    const job = await start(registry, child, { timeoutMs: 50, release });
    child.emit("close", 0, null);
    expect(registry.get(job.jobId, "cleanup-test").status).toBe("completed");
    expect(release).not.toHaveBeenCalled();
    expect(registry.hasActiveWork()).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(killTree).toHaveBeenCalledTimes(1);
    expect(registry.get(job.jobId, "cleanup-test").metadata).toMatchObject({
      status: "completed",
      cleanup: "unconfirmed",
    });
    await registry.disposeSession("cleanup-test");
    expect(killTree).toHaveBeenCalledTimes(1);
    state = "stopped";
    child.emit("exit", 0, null);
    await Promise.resolve();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("retains unconfirmed resource ownership after environment release fails, despite confirmed process exit", async () => {
    const failure = new Error("environment still owns physical resources");
    const destroy = vi.fn(() => Promise.reject(failure));
    const release = destroy;
    const reportCleanupError = vi.fn();
    const registry = new ShellJobRegistry({
      killTree: (): { status: "confirmed" } => ({ status: "confirmed" }),
      probeTree: (): "stopped" => "stopped",
    });
    const child = new Child();
    const job = await start(registry, child, {
      owner: {
        rootRunId: "root",
        sessionId: "cleanup-test",
        messageId: "message",
        callId: "call",
      },
      release,
      reportCleanupError,
    });
    child.emit("close", 0, null);
    await vi.waitFor(() => {
      expect(reportCleanupError).toHaveBeenCalledWith(failure);
    });
    expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
      "confirmed",
    );
    const cleanup = await registry.stopByRootRun("root", "owner-ended");
    expect(cleanup.confirmed).toBe(false);
    expect(registry.hasActiveWork("root")).toBe(true);
    await expect(registry.dispose()).rejects.toThrow("unconfirmed");
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(
      (await registry.stopByRootRun("root", "owner-ended")).confirmed,
    ).toBe(false);
  });

  it("reports environment disposal failure without retracting confirmed process cleanup", async () => {
    const reportCleanup =
      vi.fn<(state: "in-progress" | "confirmed" | "unconfirmed") => void>();
    const reportCleanupError = vi.fn();
    const failure = new Error("adapter disposal failed");
    const registry = new ShellJobRegistry({
      killTree: (): { status: "confirmed" } => ({ status: "confirmed" }),
      probeTree: (): "running" => "running",
    });
    const child = new Child();
    const job = await start(registry, child, {
      reportCleanup,
      reportCleanupError,
      release: () => Promise.reject(failure),
    });
    await registry.kill(job.jobId, "cleanup-test");
    child.emit("close", null, "SIGTERM");
    await vi.waitFor(() => {
      expect(reportCleanupError).toHaveBeenCalledWith(failure);
    });
    expect(reportCleanup.mock.calls.map(([state]) => state)).toEqual([
      "in-progress",
      "confirmed",
    ]);
    expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
      "confirmed",
    );
  });
  it("does not let an uncertain exit probe end the terminator's bounded observation", async () => {
    let complete!: (result: { status: "confirmed" }) => void;
    const registry = new ShellJobRegistry({
      killTree: (): Promise<{ status: "confirmed" }> =>
        new Promise((resolve) => {
          complete = resolve;
        }),
      terminationManagesObservation: true,
      probeTree: (): "unknown" => "unknown",
    });
    const child = new Child();
    const job = await start(registry, child);
    await registry.kill(job.jobId, "cleanup-test");
    child.emit("exit", null, "SIGTERM");
    expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
      "in-progress",
    );
    await vi.waitFor(() => {
      expect(complete).toBeTypeOf("function");
    });
    complete({ status: "confirmed" });
    await vi.waitFor(() => {
      expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
        "confirmed",
      );
    });
    child.emit("close", null, "SIGTERM");
    expect(registry.get(job.jobId, "cleanup-test").metadata.cleanup).toBe(
      "confirmed",
    );
  });
});

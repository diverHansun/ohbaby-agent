import { createTaskTool } from "../tools/task.js";
import { shellJobFixture } from "./fixtures/shell-job.js";
import { InMemoryShellJobStore } from "./store.js";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type {
  ShellJobSnapshot,
  TestRegistryOptions as ShellJobRegistryOptions,
} from "../execution/process.test-utils.js";
import type {
  ToolExecutionContext,
  ToolExecutionOwner,
} from "../core/tool-scheduler/index.js";
import type { KillTreeResult } from "../shell/process.js";
import { TestShellJobRegistry as ShellJobRegistry } from "../execution/process.test-utils.js";
import { unconfirmedSourceCleanupReasons } from "../core/tool-scheduler/source-cleanup.js";

class FakeChild extends EventEmitter {
  treeState: "running" | "stopped" = "running";
  readonly pid = 42;
  readonly stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  readonly stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  readonly stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });

  override emit(eventName: string | symbol, ...args: unknown[]): boolean {
    if (eventName === "exit") this.treeState = "stopped";
    const emitted = super.emit(eventName, ...args);
    if (eventName === "exit") {
      super.emit("close", ...args);
    }
    return emitted;
  }

  emitExit(exitCode: number | null, signal: NodeJS.Signals | null): void {
    this.treeState = "stopped";
    super.emit("exit", exitCode, signal);
    super.emit("close", exitCode, signal);
  }

  emitExitOnly(exitCode: number | null, signal: NodeJS.Signals | null): void {
    super.emit("exit", exitCode, signal);
  }
}

function context(
  sessionId = "session_1",
  contextScopeId?: string,
): ToolExecutionContext {
  return {
    callId: "call_1",
    ...(contextScopeId === undefined ? {} : { contextScopeId }),
    messageId: "message_1",
    sessionId,
    signal: new AbortController().signal,
  };
}

function startJob(
  registry: ShellJobRegistry,
  child: FakeChild,
  timeoutMs = 1_000,
  sessionId = "session_1",
  contextScopeId?: string,
): Promise<ShellJobSnapshot> {
  return registry.start({
    child: () => child as unknown as ChildProcess,
    ...(contextScopeId === undefined ? {} : { contextScopeId }),
    sessionId,
    timeoutMs,
  });
}

describe("ShellJobRegistry", () => {
  it("returns bounded task list summaries and follows its opaque next cursor", async () => {
    const store = new InMemoryShellJobStore();
    const registry = new ShellJobRegistry({ store, killTree: vi.fn() });
    const tool = createTaskTool(registry);
    const owner = context("s");
    try {
      const empty = await tool.execute({ action: "list" }, owner);
      expect(empty.metadata).toMatchObject({
        taskAction: "list",
        jobs: [],
        filteredCount: 0,
        hasMore: false,
        pendingStartCount: 0,
      });
      for (const jobId of ["one", "two"]) {
        await store.insert(
          shellJobFixture({
            jobId,
            status: "completed",
            cleanup: "confirmed",
            endedAt: 10,
            settledAt: 11,
            resultReadyAt: 11,
            outputTail: "private full output",
          }),
        );
      }
      const first = await tool.execute({ action: "list", limit: 1 }, owner);
      expect(first.metadata).toMatchObject({
        taskAction: "list",
        jobs: [
          expect.objectContaining({ status: "completed", mode: "background" }),
        ],
        filteredCount: 2,
        hasMore: true,
      });
      expect(first.metadata?.nextCursor).toEqual(expect.any(String));
      expect(first.metadata).not.toHaveProperty("jobId");
      expect(JSON.stringify(first)).not.toContain("private full output");
      const second = await tool.execute(
        { action: "list", limit: 1, cursor: first.metadata?.nextCursor },
        owner,
      );
      expect(second.metadata).toMatchObject({
        taskAction: "list",
        filteredCount: 2,
        hasMore: false,
      });
      const ids = [first, second].flatMap((result) =>
        (result.metadata?.jobs as { jobId: string }[]).map((job) => job.jobId),
      );
      expect(new Set(ids)).toEqual(new Set(["one", "two"]));
      for (const status of [
        "running",
        "completed",
        "failed",
        "timed_out",
        "cancelled",
        "lost",
      ] as const) {
        await store.update("one", { status });
        const filtered = await tool.execute({ action: "list", status }, owner);
        expect(filtered.metadata?.jobs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ jobId: "one", status }),
          ]),
        );
        expect(
          (filtered.metadata?.jobs as { status: string }[]).every(
            (job) => job.status === status,
          ),
        ).toBe(true);
      }
    } finally {
      await registry.dispose();
    }
  });

  it.each([
    [123, "tracking_released"],
    [null, "cleanup_pending"],
  ] as const)(
    "reports unresolved saved cleanup without claiming stop success: %s",
    async (trackingReleasedAt, stopResult) => {
      const store = new InMemoryShellJobStore();
      const killTree = vi.fn();
      const registry = new ShellJobRegistry({ store, killTree });
      await store.insert(
        shellJobFixture({
          jobId: "unresolved",
          status: "lost",
          cleanup: "unconfirmed",
          trackingReleasedAt,
        }),
      );
      const result = await createTaskTool(registry).execute(
        { action: "stop", job_id: "unresolved" },
        context("s"),
      );
      expect(result.metadata).toMatchObject({
        stopResult,
        status: "lost",
        cleanup: "unconfirmed",
        trackingReleasedAt,
      });
      expect(killTree).not.toHaveBeenCalled();
    },
  );

  it.each([
    {},
    { action: "unknown" },
    { action: "output", job_id: "" },
    { action: "stop", job_id: "   " },
    { action: "output", job_id: "job", wait_ms: 10 },
    { action: "output", job_id: "job", block: "true" },
    { action: "output", job_id: "job", block: true, wait_ms: 0 },
    { action: "output", job_id: "job", block: true, wait_ms: 600001 },
    { action: "output", job_id: "job", block: true, wait_ms: 1.5 },
    { action: "stop", job_id: "job", reason: "user" },
    { action: "stop", job_id: "job", signal: "SIGKILL" },
    { action: "stop", job_id: "job", session_id: "other" },
    { action: "list", command: "echo hidden" },
    { action: "list", status: "running", include_finished: false },
    { action: "list", limit: 101 },
  ])(
    "rejects invalid task input before any registry operation: %j",
    async (params) => {
      const registry = new ShellJobRegistry({ killTree: vi.fn() });
      const output = vi.spyOn(registry, "output");
      const kill = vi.spyOn(registry, "kill");
      await expect(
        createTaskTool(registry).execute(params, context()),
      ).rejects.toThrow();
      expect(output).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
      await registry.dispose();
    },
  );

  it("uses the same unavailable error for unknown and foreign job IDs", async () => {
    const child = new FakeChild();
    const registry = new ShellJobRegistry({
      createJobId: (): string => "private-job",
      killTree: vi.fn(),
      probeTree: (): "stopped" => "stopped",
    });
    const tool = createTaskTool(registry);
    try {
      for (const action of ["output", "stop"]) {
        await expect(
          tool.execute({ action, job_id: "private-job" }, context("other")),
        ).rejects.toThrow(
          'Shell job "private-job" is unavailable in this session/context scope.',
        );
      }
      await startJob(registry, child);
      for (const action of ["output", "stop"]) {
        await expect(
          tool.execute({ action, job_id: "private-job" }, context("other")),
        ).rejects.toThrow(
          'Shell job "private-job" is unavailable in this session/context scope.',
        );
      }
    } finally {
      child.emitExit(0, null);
      await registry.dispose();
    }
  });

  it("reports a repeated live stop as pending cleanup without sending another signal", async () => {
    const child = new FakeChild();
    let stopped = false;
    const killTree = vi.fn();
    const registry = new ShellJobRegistry({
      killTree,
      probeTree: (): "stopped" | "running" => (stopped ? "stopped" : "running"),
    });
    try {
      const started = await startJob(registry, child, 10000);
      const tool = createTaskTool(registry);
      const first = await tool.execute(
        { action: "stop", job_id: started.jobId },
        context(),
      );
      const second = await tool.execute(
        { action: "stop", job_id: started.jobId },
        context(),
      );
      expect(first.metadata).toMatchObject({ stopResult: "requested" });
      expect(second.metadata).toMatchObject({
        taskAction: "stop",
        stopResult: "cleanup_pending",
        status: "cancelled",
        cleanup: "in-progress",
      });
      expect(second.output).toContain("no new stop request was accepted");
      expect(killTree).toHaveBeenCalledOnce();
    } finally {
      stopped = true;
      child.emitExit(null, "SIGTERM");
      await registry.dispose();
    }
  });

  it("waits for output drain after stop without treating logical cancellation as result readiness", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    let stopped = false;
    const killTree = vi.fn();
    const registry = new ShellJobRegistry({
      killTree,
      probeTree: (): "stopped" | "running" => (stopped ? "stopped" : "running"),
    });
    try {
      const started = await startJob(registry, child, 10000);
      const tool = createTaskTool(registry);
      const stop = await tool.execute(
        { action: "stop", job_id: started.jobId },
        context(),
      );
      expect(stop.metadata).toMatchObject({
        taskAction: "stop",
        stopResult: "requested",
        status: "cancelled",
        stopReason: "model",
        cleanup: "in-progress",
        resultReadyAt: null,
      });
      let settled = false;
      const pending = Promise.resolve(
        tool.execute(
          {
            action: "output",
            job_id: started.jobId,
            block: true,
            wait_ms: 5000,
          },
          context(),
        ),
      ).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(settled).toBe(false);
      child.stdout.emit("data", "last output during cleanup");
      stopped = true;
      child.emitExit(null, "SIGTERM");
      const result = await pending;
      expect(result.output).toContain("last output during cleanup");
      expect(result.metadata).toMatchObject({
        taskAction: "output",
        status: "cancelled",
        waitReason: "ready",
        cleanup: "confirmed",
        outputComplete: true,
      });
      expect(result.metadata?.resultReadyAt).toEqual(expect.any(Number));
      expect(killTree).toHaveBeenCalledOnce();
    } finally {
      stopped = true;
      child.emitExit(null, "SIGTERM");
      await registry.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["cancel", "timeout"] as const)(
    "keeps drained output complete after %s and the old drain deadline",
    async (reason) => {
      vi.useFakeTimers();
      const child = new FakeChild();
      const store = new InMemoryShellJobStore();
      const registry = new ShellJobRegistry({
        store,
        killTree: (): KillTreeResult => ({ status: "confirmed" }),
        terminationManagesObservation: true,
      });
      try {
        const started = await startJob(registry, child, 10);
        if (reason === "cancel")
          await registry.kill(started.jobId, "session_1");
        await vi.advanceTimersByTimeAsync(10);
        expect(store.get(started.jobId)?.cleanup).toBe("confirmed");

        child.stdout.emit("data", "last output");
        child.emitExit(1, null);
        await vi.advanceTimersByTimeAsync(0);
        expect(store.get(started.jobId)?.outputComplete).toBe(true);

        await vi.advanceTimersByTimeAsync(1000);
        expect(store.get(started.jobId)).toMatchObject({
          status: reason === "cancel" ? "cancelled" : "timed_out",
          cleanup: "confirmed",
          outputComplete: true,
        });
        expect(child.stdout.destroy).not.toHaveBeenCalled();
        expect(child.stderr.destroy).not.toHaveBeenCalled();
      } finally {
        child.emitExit(1, null);
        await registry.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("only checkpoints background output after new bytes arrive", async () => {
    vi.useFakeTimers();
    const store = new InMemoryShellJobStore();
    const child = new FakeChild();
    const registry = new ShellJobRegistry({
      store,
      killTree: () => undefined,
      probeTree: () => "stopped",
    });
    try {
      await registry.start({
        child: () => child as unknown as ChildProcess,
        sessionId: "session_1",
        background: true,
        timeoutMs: null,
      });
      const changed = vi.fn();
      const unsubscribe = store.subscribe(changed);
      await vi.advanceTimersByTimeAsync(3000);
      expect(changed).not.toHaveBeenCalled();
      child.stdout.emit("data", "new output");
      await vi.advanceTimersByTimeAsync(1000);
      expect(changed).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3000);
      expect(changed).toHaveBeenCalledTimes(1);
      unsubscribe();
      child.emitExit(0, null);
      await registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["exited", "different-group"] as const)(
    "does not save a late or unrelated process identity (%s)",
    async (scenario) => {
      const store = new InMemoryShellJobStore();
      const child = new FakeChild();
      const registry = new ShellJobRegistry({
        store,
        killTree: () => undefined,
        probeTree: () => "stopped",
        readProcessIdentity: (pid) => {
          if (pid === child.pid && scenario === "exited")
            child.emitExit(0, null);
          return Promise.resolve({
            state: "present",
            pid,
            pgid:
              scenario === "different-group" && pid === child.pid ? 99 : pid,
            startToken: "native-birth",
          });
        },
      });
      try {
        const started = await registry.start({
          sessionId: "session_1",
          background: true,
          timeoutMs: null,
          child: () => child as unknown as ChildProcess,
        });
        expect(store.get(started.jobId)?.processStartToken).toBeNull();
        if (scenario !== "exited") child.emitExit(0, null);
      } finally {
        await registry.dispose();
      }
    },
  );

  it("preserves session, scope and binding checks when controlling a job from a sibling workspace", async () => {
    const store = new InMemoryShellJobStore();
    const daemonJobOwners: NonNullable<
      ShellJobRegistryOptions["daemonJobOwners"]
    > = new Map();
    const child = new FakeChild();
    const killTree = vi.fn((): void => {
      child.emitExit(null, "SIGTERM");
    });
    const owner = new ShellJobRegistry({
      store,
      ownerId: "a",
      daemonJobOwners,
      killTree,
      probeTree: (): typeof child.treeState => child.treeState,
    });
    const peer = new ShellJobRegistry({
      store,
      ownerId: "b",
      daemonJobOwners,
      killTree: vi.fn(),
    });
    const foreign = new ShellJobRegistry({
      store,
      ownerId: "c",
      daemonJobOwners: new Map(),
      killTree: vi.fn(),
    });
    try {
      const { jobId } = await startJob(owner, child, 10000, "session", "scope");
      child.stdout.emit("data", Buffer.from("live output"));
      expect(peer.getCurrentRecord(jobId, "session", "scope").source).toBe(
        "live",
      );
      expect(foreign.getCurrentRecord(jobId, "session", "scope").source).toBe(
        "saved",
      );
      await expect(peer.kill(jobId, "other", "scope")).rejects.toThrow(
        "unavailable",
      );
      await expect(
        peer.stopForUser(jobId, "session", undefined),
      ).rejects.toThrow("unavailable");
      await expect(
        peer.stopForUser(jobId, "session", "scope", () => {
          throw new Error("binding changed");
        }),
      ).rejects.toThrow("binding changed");
      expect(killTree).not.toHaveBeenCalled();
      const task = createTaskTool(peer);
      const caller = context("session", "scope");
      const output = await task.execute(
        { action: "output", job_id: jobId },
        caller,
      );
      expect(output.output).toContain("live output");
      const stopped = await task.execute(
        { action: "stop", job_id: jobId },
        caller,
      );
      expect(stopped.metadata).toMatchObject({
        status: "cancelled",
        stopResult: "requested",
      });
      expect(killTree).toHaveBeenCalledOnce();
      await vi.waitFor(() => {
        expect(daemonJobOwners.size).toBe(0);
      });
      expect(store.get(jobId)?.ownerId).toBe("a");
    } finally {
      await Promise.all([peer.dispose(), owner.dispose(), foreign.dispose()]);
    }
  });

  it("reports accepted only for the stop that starts cleanup", async () => {
    const child = new FakeChild();
    let stopped = false;
    const registry = new ShellJobRegistry({
      killTree: () => undefined,
      probeTree: () => (stopped ? "stopped" : "running"),
    });
    const started = await startJob(registry, child, 10000);
    await expect(
      registry.stopForUser(started.jobId, "session_1", undefined, () => {
        throw new Error("binding changed");
      }),
    ).rejects.toThrow("binding changed");
    expect(registry.get(started.jobId, "session_1").status).toBe("running");
    const first = await registry.stopForUser(
      started.jobId,
      "session_1",
      undefined,
    );
    const second = await registry.stopForUser(
      started.jobId,
      "session_1",
      undefined,
    );
    expect(first.outcome).toBe("accepted");
    expect(second.outcome).toBe("already-terminal");
    stopped = true;
    child.emitExit(0, null);
    await registry.dispose();
  });

  it("wakes a task wait on user steer without stopping its job", async () => {
    const child = new FakeChild();
    const killTree = vi.fn();
    const registry = new ShellJobRegistry({
      killTree,
      probeTree: () => "stopped",
    });
    const started = await startJob(registry, child, 10000);
    let wake!: () => void;
    const unsubscribe = vi.fn();
    const pending = createTaskTool(registry).execute(
      { action: "output", block: true, job_id: started.jobId, wait_ms: 5000 },
      {
        ...context(),
        subscribeSteer: (callback) => {
          wake = callback;
          return Promise.resolve(unsubscribe);
        },
      },
    );
    await vi.waitFor(() => {
      expect(wake).toBeDefined();
    });
    wake();
    expect((await pending).metadata).toMatchObject({
      taskAction: "output",
      status: "running",
      waitReason: "steer",
    });
    expect(killTree).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledOnce();
    child.emitExit(0, null);
    await registry.dispose();
  });

  it("seals a cancelled root before invoking a later spawn while allowing another root", async () => {
    const child = new FakeChild();
    const spawn = vi.fn(() => child as unknown as ChildProcess);
    let admitted = true;
    const registry = new ShellJobRegistry({
      killTree: vi.fn(),
      admitsOwner: (owner) => owner.runId !== "A" || admitted,
      probeTree: (): "stopped" => "stopped",
    });
    const input = {
      child: spawn,
      sessionId: "session",
      timeoutMs: 10_000,
      owner: {
        sessionId: "session",
        rootRunId: "A",
        runId: "A",
        messageId: "message",
        callId: "call",
      },
    };
    admitted = false;
    await expect(registry.start(input)).rejects.toThrow(/root run.*closed/i);
    expect(spawn).not.toHaveBeenCalled();
    expect(registry.hasActiveWork("A")).toBe(false);
    try {
      expect(
        (
          await registry.start({
            ...input,
            owner: { ...input.owner, rootRunId: "B", runId: "B" },
          })
        ).status,
      ).toBe("running");
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      child.emitExit(0, null);
      await registry.dispose();
    }
  });
  it("retains and cancels a root-owned process when admission closes during spawn", async () => {
    const child = new FakeChild();
    let stopped = false;
    const release = vi.fn();
    const killTree = vi.fn();
    let admitted = true;
    const registry = new ShellJobRegistry({
      killTree,
      admitsOwner: () => admitted,
      probeTree: (): "running" | "stopped" => (stopped ? "stopped" : "running"),
    });
    const owner = {
      sessionId: "session",
      rootRunId: "A",
      runId: "A",
      messageId: "message",
      callId: "call",
    };
    const launch = (): ChildProcess => {
      admitted = false;
      return child as unknown as ChildProcess;
    };
    try {
      const job = await registry.start({
        child: launch,
        owner,
        release,
        sessionId: "session",
        timeoutMs: 10_000,
      });
      expect(job.status).toBe("cancelled");
      expect(killTree).toHaveBeenCalledTimes(1);
      expect(registry.hasActiveWork("A")).toBe(true);
      expect(release).not.toHaveBeenCalled();
      registry.markRootRunStopped("A", "owner-ended");
      expect(killTree).toHaveBeenCalledTimes(1);
    } finally {
      stopped = true;
      child.emitExit(0, null);
      await registry.dispose();
    }
    expect(registry.hasActiveWork("A")).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
  });
  it("cancels only root-owned foreground and background jobs while retaining unfinished cleanup", async () => {
    const killed: ChildProcess[] = [];
    const stopped = new Set<ChildProcess>();
    let finishCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const killTree = vi.fn(async (child: ChildProcess): Promise<void> => {
      killed.push(child);
      await cleanupGate;
      stopped.add(child);
      (child as unknown as FakeChild).emitExit(null, "SIGTERM");
    });
    const registry = new ShellJobRegistry({
      killTree,
      probeTree: (child): "stopped" | "running" =>
        stopped.has(child) ? "stopped" : "running",
    });
    const jobs = await Promise.all(
      [
        {
          rootRunId: "A",
          executionId: "execution-A",
        },
        {
          rootRunId: "A",
          executionId: "execution-A2",
        },
        {
          rootRunId: "B",
          executionId: "execution-B",
        },
      ].map(async (identity, index) => {
        const child = new FakeChild();
        const release = vi.fn();
        const snapshot = await registry.start({
          child: () => child as unknown as ChildProcess,
          sessionId: "reused-child",
          contextScopeId: "reused-instance",
          timeoutMs: 10_000,
          release,
          owner: {
            ...identity,
            rootSessionId: "primary",
            sessionId: "reused-child",
            contextScopeId: "reused-instance",
            runId: `child-${String(index)}`,
            messageId: "message",
            callId: `call-${String(index)}`,
          },
        });
        return { child, release, snapshot };
      }),
    );
    try {
      expect(registry.hasActiveWork("missing")).toBe(false);
      registry.markRootRunStopped("missing", "owner-ended");
      registry.markRootRunStopped("A", "owner-ended");
      expect(
        jobs
          .slice(0, 2)
          .map(
            ({ snapshot }) =>
              registry.get(snapshot.jobId, "reused-child", "reused-instance")
                .status,
          ),
      ).toEqual(["cancelled", "cancelled"]);
      await vi.waitFor(() => {
        expect(killed).toHaveLength(2);
      });
      expect(killed).not.toContain(jobs[2].child);
      expect(
        registry.get(jobs[2].snapshot.jobId, "reused-child", "reused-instance")
          .status,
      ).toBe("running");
      expect(registry.hasActiveWork("A")).toBe(true);
      expect(jobs[0].release).not.toHaveBeenCalled();
      registry.markRootRunStopped("A", "owner-ended");
      expect(killTree).toHaveBeenCalledTimes(2);
      finishCleanup();
      await vi.waitFor(() => {
        expect(registry.hasActiveWork("A")).toBe(false);
        expect(jobs[0].release).toHaveBeenCalledTimes(1);
        expect(jobs[1].release).toHaveBeenCalledTimes(1);
      });
      registry.markRootRunStopped("A", "owner-ended");
      expect(killTree).toHaveBeenCalledTimes(2);
      expect(registry.hasActiveWork("B")).toBe(true);
    } finally {
      finishCleanup();
      await registry.dispose();
    }
  });
  it("does not stop a naturally exited job whose cleanup is already confirmed", async () => {
    const child = new FakeChild();
    const killTree = vi.fn();
    const registry = new ShellJobRegistry({
      killTree,
      probeTree: () => child.treeState,
    });
    const started = await registry.start({
      child: () => child as unknown as ChildProcess,
      sessionId: "session_1",
      timeoutMs: 10_000,
      owner: {
        rootRunId: "A",
        executionId: "execution-A",
        rootSessionId: "session_1",
        sessionId: "session_1",
        runId: "run",
        messageId: "message",
        callId: "call",
      },
    });
    try {
      child.emitExit(0, null);
      registry.stopForeground("A", "owner-ended");
      const snapshot = registry.get(started.jobId, "session_1");
      expect(snapshot.metadata).toMatchObject({
        cleanup: "confirmed",
        status: "completed",
      });
      expect(killTree).not.toHaveBeenCalled();
    } finally {
      await registry.dispose();
    }
  });

  it("freezes endedAt and records why cleanup stays unconfirmed", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const registry = new ShellJobRegistry({
      probeTree: () => "unknown",
      killTree: () =>
        Promise.resolve({
          status: "unconfirmed",
          reason: "native-unavailable",
          detail: "koffi missing",
        } as const),
    });
    const started = await registry.start({
      child: () => child as unknown as ChildProcess,
      sessionId: "session_1",
      timeoutMs: 10_000,
      owner: {
        rootRunId: "A",
        executionId: "execution-A",
        rootSessionId: "session_1",
        sessionId: "session_1",
        runId: "run",
        messageId: "message",
        callId: "call",
      },
    });
    try {
      child.emitExit(0, null);
      const endedAt = registry.get(started.jobId, "session_1").metadata.endedAt;
      expect(typeof endedAt).toBe("number");
      registry.stopForeground("A", "owner-ended");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(registry.get(started.jobId, "session_1").metadata).toMatchObject({
        endedAt,
        cleanup: "unconfirmed",
        cleanupReason: "native-unavailable",
      });
      expect(
        registry.getCurrentRecord(started.jobId, "session_1").cleanupReason,
      ).toBe("native-unavailable");
      expect(
        unconfirmedSourceCleanupReasons({
          rootRunId: "A",
          executionId: "execution-A",
          rootSessionId: "session_1",
          sessionId: "session_1",
          runId: "run",
          messageId: "message",
          callId: "call",
        }),
      ).toContain(`${started.jobId}: native-unavailable: koffi missing`);
    } finally {
      vi.useRealTimers();
      await registry.dispose().catch(() => undefined);
    }
  });

  it("counts background work until close drains its pipes, but ignores completed records", async () => {
    const child = new FakeChild();
    const registry = new ShellJobRegistry({
      probeTree: (): "stopped" => "stopped",
      createJobId: (): string => "activity",
      killTree: vi.fn(),
    });
    expect(registry.hasActiveWork()).toBe(false);
    await startJob(registry, child);
    expect(registry.hasActiveWork()).toBe(true);
    child.emitExitOnly(0, null);
    expect(registry.hasActiveWork()).toBe(true);
    child.emit("close", 0, null);
    await vi.waitFor(() => {
      expect(registry.hasActiveWork()).toBe(false);
    });
  });

  it("keeps a bounded background tail and marks it truncated", async () => {
    const child = new FakeChild();
    const registry = new ShellJobRegistry({
      probeTree: (): "stopped" => "stopped",
      createJobId: (): string => "job_1",
      killTree: vi.fn(),
    });
    const started = await registry.start({
      child: () => child as unknown as ChildProcess,
      sessionId: "session_1",
      background: true,
      timeoutMs: null,
    });

    child.stdout.emit("data", "a".repeat(40_000));
    child.stdout.emit("data", "tail");

    const snapshot = registry.get(started.jobId, "session_1");
    expect(snapshot.status).toBe("running");
    expect(snapshot.output).toContain("tail");
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.metadata).toMatchObject({
      jobId: "job_1",
      status: "running",
      truncated: true,
    });
  });

  it("lets the first termination reason win and waits for child exit", async () => {
    const child = new FakeChild();
    const killTree = vi.fn((): void => {
      child.emit("close", null, "SIGTERM");
    });
    const registry = new ShellJobRegistry({
      probeTree: (): "stopped" => "stopped",
      createJobId: (): string => "job_1",
      killTree,
    });
    const started = await startJob(registry, child, 10);

    const result = await registry.kill(started.jobId, "session_1");

    expect(result.metadata).toMatchObject({
      exitCode: null,
      signal: null,
      status: "cancelled",
    });
    await vi.waitFor(() => {
      expect(killTree).toHaveBeenCalledTimes(1);
    });
    child.emitExit(0, null);
    expect(registry.get(started.jobId, "session_1").status).toBe("cancelled");
  });

  it("persists stop intent before signalling when a store subscriber immediately stops a job", async () => {
    const child = new FakeChild();
    const store = new InMemoryShellJobStore();
    let recordAtSignal: ReturnType<InMemoryShellJobStore["get"]> = null;
    let stopping: Promise<ShellJobSnapshot> | undefined;
    const registry = new ShellJobRegistry({
      store,
      createJobId: (): string => "subscriber-stop",
      probeTree: (): "stopped" => "stopped",
      killTree: (): { status: "confirmed" } => {
        recordAtSignal = store.get("subscriber-stop");
        child.emitExit(null, "SIGTERM");
        return { status: "confirmed" };
      },
    });
    const unsubscribe = store.subscribe((record) => {
      if (record.status === "running" && !stopping)
        stopping = registry.kill(record.jobId, "session_1");
    });
    try {
      await startJob(registry, child);
      await stopping;
      expect(recordAtSignal).toMatchObject({
        status: "cancelled",
        cleanup: "in-progress",
        stopReason: "model",
      });
    } finally {
      unsubscribe();
      child.emitExit(null, "SIGTERM");
      await registry.dispose();
    }
  });

  it.each(["start", "stop"] as const)(
    "does not postpone %s behind continuing output checkpoints",
    async (operation) => {
      vi.useFakeTimers();
      class GatedStore extends InMemoryShellJobStore {
        slow = operation === "start";
        release: (() => void) | undefined;
        override async update(
          jobId: string,
          patch: Parameters<InMemoryShellJobStore["update"]>[1],
        ): Promise<void> {
          if (this.slow)
            await new Promise<void>((resolve) => {
              this.release = resolve;
            });
          await super.update(jobId, patch);
        }
      }
      const child = new FakeChild();
      const store = new GatedStore();
      let started = false;
      let signalled = false;
      const registry = new ShellJobRegistry({
        store,
        createJobId: (): string => "slow-writes",
        probeTree: (): "stopped" => "stopped",
        killTree: (): { status: "confirmed" } => {
          signalled = true;
          return { status: "confirmed" };
        },
      });
      const starting = registry
        .start({
          sessionId: "session_1",
          background: true,
          timeoutMs: null,
          child: () => child as unknown as ChildProcess,
        })
        .then(() => {
          started = true;
        });
      try {
        if (operation === "stop") await starting;
        else await vi.advanceTimersByTimeAsync(0);
        store.slow = true;
        child.stdout.emit("data", "initial output");
        await vi.advanceTimersByTimeAsync(1000);
        if (operation === "stop")
          await registry.kill("slow-writes", "session_1");
        for (let i = 0; i < 5; i++) {
          // Every pending write receives another checkpoint before it commits.
          child.stdout.emit("data", "continuing output");
          await vi.advanceTimersByTimeAsync(1000);
          const release = store.release;
          store.release = undefined;
          release?.();
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(store.get("slow-writes")?.status).toBe(
          operation === "start" ? "running" : "cancelled",
        );
        expect(operation === "start" ? started : signalled).toBe(true);
      } finally {
        store.slow = false;
        store.release?.();
        await vi.advanceTimersByTimeAsync(0);
        child.emitExit(null, "SIGTERM");
        await starting;
        await registry.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("coalesces concurrent termination requests", async () => {
    const child = new FakeChild();
    let releaseKill: (() => void) | undefined;
    const killGate = new Promise<void>((resolve) => {
      releaseKill = resolve;
    });
    const killTree = vi.fn(async (): Promise<void> => {
      await killGate;
      child.emit("close", null, "SIGTERM");
    });
    const registry = new ShellJobRegistry({
      probeTree: (): "stopped" => "stopped",
      createJobId: (): string => "job_1",
      killTree,
    });
    const started = await startJob(registry, child);

    const first = registry.kill(started.jobId, "session_1");
    const second = registry.kill(started.jobId, "session_1");
    await vi.waitFor(() => {
      expect(killTree).toHaveBeenCalledTimes(1);
    });
    releaseKill?.();
    await Promise.all([first, second]);

    expect(killTree).toHaveBeenCalledTimes(1);
    expect(registry.get(started.jobId, "session_1").status).toBe("cancelled");
  });

  it("disposes only jobs owned by the removed session", async () => {
    const removedSessionChild = new FakeChild();
    const removedTerminalChild = new FakeChild();
    const retainedSessionChild = new FakeChild();
    let nextJobId = 0;
    const killTree = vi.fn((child: ChildProcess): void => {
      (child as unknown as FakeChild).emit("close", null, "SIGTERM");
    });
    const registry = new ShellJobRegistry({
      probeTree: (): "stopped" => "stopped",
      createJobId: (): string => `job_${String(++nextJobId)}`,
      killTree,
    });
    const removedSessionJob = await startJob(
      registry,
      removedSessionChild,
      1_000_000,
      "session_removed",
    );
    const retainedSessionJob = await startJob(
      registry,
      retainedSessionChild,
      1_000_000,
      "session_retained",
    );
    const removedTerminalJob = await startJob(
      registry,
      removedTerminalChild,
      1_000_000,
      "session_removed",
    );
    removedTerminalChild.emitExit(0, null);

    try {
      await registry.disposeSession("session_removed");

      expect(
        registry.get(removedSessionJob.jobId, "session_removed").status,
      ).toBe("cancelled");
      expect(
        registry.get(removedTerminalJob.jobId, "session_removed").status,
      ).toBe("completed");
      expect(
        registry.get(retainedSessionJob.jobId, "session_retained").status,
      ).toBe("running");
      expect(killTree).toHaveBeenCalledTimes(1);
    } finally {
      retainedSessionChild.emitExit(0, null);
    }
  });

  it("disposes one subagent scope without affecting a sibling scope", async () => {
    const closedScopeChild = new FakeChild();
    const siblingScopeChild = new FakeChild();
    let nextJobId = 0;
    const killTree = vi.fn((child: ChildProcess): void => {
      (child as unknown as FakeChild).emit("close", null, "SIGTERM");
    });
    const registry = new ShellJobRegistry({
      probeTree: (): "stopped" => "stopped",
      createJobId: (): string => `job_${String(++nextJobId)}`,
      killTree,
    });
    const closedScopeJob = await startJob(
      registry,
      closedScopeChild,
      1_000_000,
      "child_session",
      "subagent_1",
    );
    const siblingScopeJob = await startJob(
      registry,
      siblingScopeChild,
      1_000_000,
      "child_session",
      "subagent_2",
    );

    try {
      await registry.disposeScope("child_session", "subagent_1");

      expect(
        registry.get(closedScopeJob.jobId, "child_session", "subagent_1")
          .status,
      ).toBe("cancelled");
      expect(
        registry.get(siblingScopeJob.jobId, "child_session", "subagent_2")
          .status,
      ).toBe("running");
      await expect(
        createTaskTool(registry).execute(
          { action: "output", job_id: siblingScopeJob.jobId },
          context("child_session", "subagent_1"),
        ),
      ).rejects.toThrow("unavailable in this session/context scope");
      expect(killTree).toHaveBeenCalledTimes(1);
    } finally {
      siblingScopeChild.emitExit(0, null);
    }
  });

  it("automatically marks a job timed_out", async () => {
    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      const killTree = vi.fn((): void => {
        child.emit("close", null, "SIGTERM");
      });
      const registry = new ShellJobRegistry({
        probeTree: (): "stopped" => "stopped",
        createJobId: (): string => "job_1",
        killTree,
      });
      const started = await startJob(registry, child, 10);

      await vi.advanceTimersByTimeAsync(10);

      expect(registry.get(started.jobId, "session_1").metadata).toMatchObject({
        status: "timed_out",
        exitCode: null,
        signal: "SIGTERM",
      });
      expect(killTree).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the execution timeout once the group stops even with open pipes", async () => {
    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      const killTree = vi.fn((): void => {
        child.emit("close", null, "SIGTERM");
      });
      const registry = new ShellJobRegistry({
        probeTree: (): "stopped" => "stopped",
        createJobId: (): string => "job_1",
        killTree,
      });
      const started = await startJob(registry, child, 10);

      child.emitExitOnly(0, null);
      await vi.advanceTimersByTimeAsync(10);

      expect(killTree).not.toHaveBeenCalled();
      expect(registry.get(started.jobId, "session_1").metadata.cleanup).toBe(
        "confirmed",
      );
      child.emit("close", 0, null);
      expect(registry.get(started.jobId, "session_1").status).toBe("completed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks task only for the current read", async () => {
    const child = new FakeChild();
    const registry = new ShellJobRegistry({
      probeTree: (): "stopped" => "stopped",
      createJobId: (): string => "job_1",
      killTree: vi.fn(),
    });
    const started = await startJob(registry, child);
    const outputTool = createTaskTool(registry);

    const pending = outputTool.execute(
      { action: "output", block: true, job_id: started.jobId, wait_ms: 10 },
      context(),
    );
    child.stdout.emit("data", "still running");
    const result = await pending;

    expect(result.metadata).toMatchObject({
      taskAction: "output",
      jobId: started.jobId,
      status: "running",
      waitReason: "timeout",
      truncated: false,
    });
    child.emitExit(0, null);
  });

  it("aborts a blocking task read without cancelling its job", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const controller = new AbortController();
    const registry = new ShellJobRegistry({
      probeTree: (): "stopped" => "stopped",
      createJobId: (): string => "job_1",
      killTree: vi.fn(),
    });
    const started = await startJob(registry, child, 1_000_000);
    const outputTool = createTaskTool(registry);
    try {
      const assertion = expect(
        outputTool.execute(
          {
            action: "output",
            block: true,
            job_id: started.jobId,
            wait_ms: 600_000,
          },
          { ...context(), signal: controller.signal },
        ),
      ).rejects.toThrow("cancelled");

      controller.abort();
      await vi.advanceTimersByTimeAsync(600_000);
      await assertion;
      expect(registry.get(started.jobId, "session_1").status).toBe("running");
    } finally {
      child.emitExit(0, null);
      vi.useRealTimers();
    }
  });

  it("finishes termination when the child never emits close", async () => {
    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      const registry = new ShellJobRegistry({
        probeTree: (): "stopped" => "stopped",
        createJobId: (): string => "job_1",
        killTree: vi.fn(),
      });
      const started = await startJob(registry, child, 10);

      await vi.advanceTimersByTimeAsync(1_010);

      expect(registry.get(started.jobId, "session_1").metadata).toMatchObject({
        exitCode: null,
        signal: null,
        status: "timed_out",
        outputComplete: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses terminal-status-specific text when a job has no output", async () => {
    const failedChild = new FakeChild();
    const cancelledChild = new FakeChild();
    let nextJobId = 0;
    const registry = new ShellJobRegistry({
      probeTree: (): "stopped" => "stopped",
      createJobId: (): string => `job_${String(++nextJobId)}`,
      killTree: (child): void => {
        (child as unknown as FakeChild).emit("close", null, "SIGTERM");
      },
    });
    const failed = await startJob(registry, failedChild);
    const cancelled = await startJob(registry, cancelledChild);

    failedChild.emitExit(1, null);
    const cancelledResult = await registry.kill(cancelled.jobId, "session_1");

    expect(registry.get(failed.jobId, "session_1").output).toBe(
      "Command failed with no output.",
    );
    expect(cancelledResult.output).toBe(
      "Command was cancelled with no output.",
    );
  });

  it("enforces session ownership and makes terminal kill idempotent", async () => {
    const child = new FakeChild();
    const killTree = vi.fn((): void => {
      child.emit("exit", 0, null);
    });
    const registry = new ShellJobRegistry({
      probeTree: (): "stopped" => "stopped",
      createJobId: (): string => "job_1",
      killTree,
    });
    const started = await startJob(registry, child);
    child.emitExit(0, null);
    const killTool = createTaskTool(registry);

    await expect(
      killTool.execute(
        { action: "stop", job_id: started.jobId },
        context("other"),
      ),
    ).rejects.toThrow("unavailable in this session/context scope");
    const first = await killTool.execute(
      { action: "stop", job_id: started.jobId },
      context(),
    );
    const second = await killTool.execute(
      { action: "stop", job_id: started.jobId },
      context(),
    );

    expect(first.metadata).toMatchObject({
      taskAction: "stop",
      status: "completed",
      stopResult: "already_finished",
    });
    expect(second.metadata).toMatchObject({
      taskAction: "stop",
      status: "completed",
      stopResult: "already_finished",
    });
    expect(killTree).not.toHaveBeenCalled();
  });
});

describe("foreground promotion", () => {
  it("keeps the same process, tail and hard deadline after detaching", async () => {
    vi.useFakeTimers();
    const store = new InMemoryShellJobStore();
    const child = new FakeChild();
    const controller = new AbortController();
    const release = vi.fn();
    const detached = vi.fn();
    const killTree = vi.fn(() => {
      child.emitExit(null, "SIGTERM");
      return { status: "confirmed" as const, terminationSucceeded: true };
    });
    const registry = new ShellJobRegistry({
      store,
      killTree,
      backgroundLimit: (): Promise<number> => Promise.resolve(1),
    });
    try {
      const started = await registry.start({
        child: () => child as unknown as ChildProcess,
        sessionId: "session_1",
        background: false,
        timeoutMs: 200,
        release,
      });
      child.stdout.emit("data", "x".repeat(15000) + "actual-tail");
      const waiting = registry.waitForForeground(started.jobId, "session_1", {
        waitMs: 100,
        signal: controller.signal,
        onBackground: detached,
      });
      await vi.advanceTimersByTimeAsync(100);
      const { snapshot: receipt, promotion } = await waiting;
      expect(promotion).toBe("converted");
      expect(receipt.jobId).toBe(started.jobId);
      expect(receipt.metadata.mode).toBe("background");
      expect(receipt.output).toContain("actual-tail");
      expect(receipt.truncated).toBe(false);
      child.stdout.emit("data", "x".repeat(25000));
      expect(store.get(started.jobId)?.outputTail).toContain("actual-tail");
      expect(receipt.metadata.deadline).toBe(
        (started.metadata.startedAt as number) + 200,
      );
      expect(detached).toHaveBeenCalledTimes(1);
      controller.abort();
      await vi.advanceTimersByTimeAsync(99);
      expect(killTree).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(killTree).toHaveBeenCalledTimes(1);
      expect(store.get(started.jobId)?.status).toBe("timed_out");
      expect(release).toHaveBeenCalledTimes(1);
      await registry.dispose();
      expect(registry.hasLocalHandle(started.jobId)).toBe(false);
      const saved = registry.get(started.jobId, "session_1");
      expect(saved.truncated).toBe(true);
      expect(saved.metadata.truncated).toBe(true);
      expect(saved.output).toContain("actual-tail");
    } finally {
      child.emitExit(0, null);
      await registry.dispose();
      vi.useRealTimers();
    }
  });

  it.each([50, 100])(
    "does not promote when hard timeout is %ims and wait is 100ms",
    async (timeoutMs) => {
      vi.useFakeTimers();
      const child = new FakeChild();
      const detached = vi.fn();
      const registry = new ShellJobRegistry({
        probeTree: () => child.treeState,
        killTree: (): ReturnType<ShellJobRegistryOptions["killTree"]> => {
          child.emitExit(null, "SIGTERM");
        },
      });
      try {
        const started = await startJob(registry, child, timeoutMs);
        const waiting = registry.waitForForeground(started.jobId, "session_1", {
          waitMs: 100,
          signal: new AbortController().signal,
          onBackground: detached,
        });
        await vi.advanceTimersByTimeAsync(100);
        await expect(waiting).resolves.toMatchObject({
          snapshot: { status: "timed_out" },
          promotion: "cancelled_before_commit",
        });
        expect(detached).not.toHaveBeenCalled();
      } finally {
        child.emitExit(0, null);
        await registry.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("keeps waiting when the foreground timer wakes before an equal hard deadline", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const detached = vi.fn();
    const registry = new ShellJobRegistry({
      probeTree: () => child.treeState,
      killTree: (): ReturnType<ShellJobRegistryOptions["killTree"]> => {
        child.emitExit(null, "SIGTERM");
      },
    });
    try {
      const started = await startJob(registry, child, 100);
      const output = registry.output.bind(registry);
      vi.spyOn(registry, "output").mockImplementationOnce(
        (jobId, sessionId, input, scope) =>
          output(
            jobId,
            sessionId,
            { ...input, waitMs: input.waitMs - 1 },
            scope,
          ),
      );
      const waiting = registry.waitForForeground(started.jobId, "session_1", {
        waitMs: 100,
        signal: new AbortController().signal,
        onBackground: detached,
      });
      await vi.advanceTimersByTimeAsync(99);
      expect(detached).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect((await waiting).snapshot.status).toBe("timed_out");
      expect(detached).not.toHaveBeenCalled();
    } finally {
      child.emitExit(0, null);
      await registry.dispose();
      vi.useRealTimers();
    }
  });

  it("does not promote an exited process while its output is draining", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const detached = vi.fn();
    const registry = new ShellJobRegistry({
      killTree: (): ReturnType<ShellJobRegistryOptions["killTree"]> =>
        undefined,
      probeTree: (): "stopped" => "stopped",
    });
    try {
      const started = await startJob(registry, child, 1000);
      const waiting = registry.waitForForeground(started.jobId, "session_1", {
        waitMs: 100,
        signal: new AbortController().signal,
        onBackground: detached,
      });
      child.emitExitOnly(0, null);
      await vi.advanceTimersByTimeAsync(100);
      expect(detached).not.toHaveBeenCalled();
      child.emit("close", 0, null);
      await expect(waiting).resolves.toMatchObject({
        snapshot: { status: "completed" },
        promotion: "already_finished",
      });
    } finally {
      child.emitExit(0, null);
      await registry.dispose();
      vi.useRealTimers();
    }
  });
});

describe("promotion commit ordering", () => {
  it.each(["abort", "exit", "timeout", "late-timer"] as const)(
    "rechecks %s after promotion waits for the writer",
    async (event) => {
      vi.useFakeTimers();
      const store = new InMemoryShellJobStore();
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      let unlock!: () => void;
      const lock = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      const promote = store.promote.bind(store);
      vi.spyOn(store, "promote").mockImplementation(async (...args) => {
        enter();
        await lock;
        return promote(...args);
      });
      const child = new FakeChild();
      const controller = new AbortController();
      const detached = vi.fn();
      const registry = new ShellJobRegistry({
        store,
        killTree: (): ReturnType<ShellJobRegistryOptions["killTree"]> => {
          child.emitExit(null, "SIGTERM");
          return { status: "confirmed", terminationSucceeded: true };
        },
      });
      try {
        const started = await registry.start({
          child: () => child as unknown as ChildProcess,
          sessionId: "session_1",
          timeoutMs: event === "timeout" || event === "late-timer" ? 200 : null,
        });
        const waiting = registry.waitForForeground(started.jobId, "session_1", {
          waitMs: 100,
          signal: controller.signal,
          onBackground: detached,
        });
        await vi.advanceTimersByTimeAsync(100);
        await entered;
        if (event === "abort") controller.abort();
        if (event === "exit") child.emitExit(0, null);
        if (event === "timeout") await vi.advanceTimersByTimeAsync(100);
        if (event === "late-timer") vi.setSystemTime(Date.now() + 100);
        unlock();
        const { snapshot: result } = await waiting;
        expect(result.status).toBe(
          event === "exit"
            ? "completed"
            : event === "timeout" || event === "late-timer"
              ? "timed_out"
              : "cancelled",
        );
        expect(detached).not.toHaveBeenCalled();
        expect(store.get(started.jobId)?.mode).toBe("foreground");
      } finally {
        unlock();
        child.emitExit(0, null);
        await registry.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("detaches before a committed-change observer cancels the old call", async () => {
    vi.useFakeTimers();
    const store = new InMemoryShellJobStore();
    const child = new FakeChild();
    const controller = new AbortController();
    const killTree = vi.fn(() => {
      child.emitExit(null, "SIGTERM");
    });
    const detached = vi.fn();
    const registry = new ShellJobRegistry({
      probeTree: () => child.treeState,
      store,
      killTree,
    });
    try {
      const started = await registry.start({
        child: () => child as unknown as ChildProcess,
        sessionId: "session_1",
        timeoutMs: null,
      });
      store.subscribe((row) => {
        if (row.mode === "background") controller.abort();
      });
      const waiting = registry.waitForForeground(started.jobId, "session_1", {
        waitMs: 100,
        signal: controller.signal,
        onBackground: detached,
      });
      await vi.advanceTimersByTimeAsync(100);
      expect((await waiting).snapshot.metadata.mode).toBe("background");
      expect(controller.signal.aborted).toBe(true);
      expect(detached).toHaveBeenCalledTimes(1);
      expect(killTree).not.toHaveBeenCalled();
    } finally {
      child.emitExit(0, null);
      await registry.dispose();
      vi.useRealTimers();
    }
  });

  it("reports persistence failure with existing output and retains unconfirmed cleanup", async () => {
    vi.useFakeTimers();
    const store = new InMemoryShellJobStore();
    vi.spyOn(store, "promote").mockRejectedValue(
      new Error("promotion write failed"),
    );
    const child = new FakeChild();
    const release = vi.fn();
    const detached = vi.fn();
    let stopped = false;
    const registry = new ShellJobRegistry({
      store,
      killTree: (): ReturnType<ShellJobRegistryOptions["killTree"]> => ({
        status: "unconfirmed",
        terminationSucceeded: false,
      }),
      probeTree: (): "stopped" | "unknown" => (stopped ? "stopped" : "unknown"),
    });
    try {
      const started = await registry.start({
        child: () => child as unknown as ChildProcess,
        sessionId: "session_1",
        timeoutMs: null,
        release,
      });
      child.stdout.emit("data", "known output");
      const waiting = registry.waitForForeground(started.jobId, "session_1", {
        waitMs: 100,
        signal: new AbortController().signal,
        onBackground: detached,
      });
      await vi.advanceTimersByTimeAsync(100);
      const { snapshot: result, promotion } = await waiting;
      expect(promotion).toBe("persistence_error");
      expect(result.status).toBe("cancelled");
      expect(result.metadata.stopReason).toBe("internal-error");
      expect(result.metadata.error).toBe("promotion write failed");
      expect(result.output).toContain("known output");
      expect(detached).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(registry.get(started.jobId, "session_1").metadata.cleanup).toBe(
        "unconfirmed",
      );
    } finally {
      stopped = true;
      child.emitExit(0, null);
      await registry.dispose();
      vi.useRealTimers();
    }
  });
});

describe("promotion outcomes and ownership", () => {
  const owner = (rootRunId: string): ToolExecutionOwner => ({
    sessionId: "session_1",
    rootSessionId: "session_1",
    rootRunId,
    runId: rootRunId,
    messageId: "message",
    callId: `call-${rootRunId}`,
  });
  const confirmKill = (child: ChildProcess): KillTreeResult => {
    (child as unknown as FakeChild).emitExit(null, "SIGTERM");
    return { status: "confirmed", terminationSucceeded: true };
  };

  it("stops a promoted job through its original root run", async () => {
    const store = new InMemoryShellJobStore();
    const killTree = vi.fn(confirmKill);
    const registry = new ShellJobRegistry({ store, killTree });
    const children = [new FakeChild(), new FakeChild()];
    try {
      const [promoted, other] = await Promise.all(
        (["A", "B"] as const).map((rootRunId, index) =>
          registry.start({
            child: () => children[index] as unknown as ChildProcess,
            sessionId: "session_1",
            timeoutMs: null,
            owner: owner(rootRunId),
          }),
        ),
      );
      const result = await registry.waitForForeground(
        promoted.jobId,
        "session_1",
        {
          waitMs: 10,
          signal: new AbortController().signal,
          onBackground: vi.fn(),
        },
      );
      expect(result.promotion).toBe("converted");

      registry.markRootRunStopped("A", "rewound");
      const cleanup = await registry.stopByRootRun("A", "rewound");
      if (!cleanup.confirmed) await cleanup.settled;

      expect(store.get(promoted.jobId)).toMatchObject({
        mode: "background",
        rootRunId: "A",
        status: "cancelled",
        stopReason: "rewound",
        cleanup: "confirmed",
      });
      expect(store.get(other.jobId)).toMatchObject({
        mode: "foreground",
        status: "running",
      });
      expect(killTree).toHaveBeenCalledTimes(1);
    } finally {
      for (const child of children) child.emitExit(0, null);
      await registry.dispose();
    }
  });

  it.each(["before", "during"] as const)(
    "stops with owner-ended instead of promoting when admission closes %s the capacity lookup",
    async (when) => {
      let admitted = true;
      let insidePromotion = false;
      const cleanupInsidePromotion: boolean[] = [];
      const store = new InMemoryShellJobStore();
      const promote = store.promote.bind(store);
      const promoteSpy = vi
        .spyOn(store, "promote")
        .mockImplementation((jobId, options) =>
          promote(jobId, {
            ...options,
            prepare: (): ReturnType<typeof options.prepare> => {
              insidePromotion = true;
              try {
                return options.prepare();
              } finally {
                insidePromotion = false;
              }
            },
          }),
        );
      const child = new FakeChild();
      const detached = vi.fn();
      const registry = new ShellJobRegistry({
        store,
        killTree: confirmKill,
        admitsOwner: (): boolean => admitted,
        backgroundLimit: (): Promise<number> => {
          if (when === "during") admitted = false;
          return Promise.resolve(10);
        },
      });
      try {
        const started = await registry.start({
          child: () => child as unknown as ChildProcess,
          sessionId: "session_1",
          timeoutMs: null,
          owner: owner("A"),
          reportCleanup: () => {
            cleanupInsidePromotion.push(insidePromotion);
          },
        });
        if (when === "before") admitted = false;
        const result = await registry.waitForForeground(
          started.jobId,
          "session_1",
          {
            waitMs: 10,
            signal: new AbortController().signal,
            onBackground: detached,
          },
        );
        expect(result).toMatchObject({
          promotion: "cancelled_before_commit",
          snapshot: {
            status: "cancelled",
            metadata: { mode: "foreground", stopReason: "owner-ended" },
          },
        });
        expect(detached).not.toHaveBeenCalled();
        expect(store.get(started.jobId)?.mode).toBe("foreground");
        expect(cleanupInsidePromotion.length).toBeGreaterThan(0);
        expect(cleanupInsidePromotion).not.toContain(true);
        expect(promoteSpy).toHaveBeenCalledTimes(when === "during" ? 1 : 0);
      } finally {
        child.emitExit(0, null);
        await registry.dispose();
      }
    },
  );

  it("stops a running job whose durable row no longer allows promotion", async () => {
    const store = new InMemoryShellJobStore();
    const child = new FakeChild();
    const detached = vi.fn();
    const registry = new ShellJobRegistry({ store, killTree: confirmKill });
    try {
      const started = await registry.start({
        child: () => child as unknown as ChildProcess,
        sessionId: "session_1",
        timeoutMs: null,
      });
      await store.update(started.jobId, { trackingReleasedAt: 1 });
      const result = await registry.waitForForeground(
        started.jobId,
        "session_1",
        {
          waitMs: 10,
          signal: new AbortController().signal,
          onBackground: detached,
        },
      );
      expect(result).toMatchObject({
        promotion: "persistence_error",
        snapshot: {
          status: "cancelled",
          metadata: {
            mode: "foreground",
            stopReason: "internal-error",
            error: `Shell job "${started.jobId}" record no longer allows promotion.`,
          },
        },
      });
      expect(detached).not.toHaveBeenCalled();
    } finally {
      child.emitExit(0, null);
      await registry.dispose();
    }
  });
});

it("B8 returns the reserved resource once and never spawns after a failed final check", async () => {
  const { ShellJobRegistry } = await import("./registry.js");
  const registry = new ShellJobRegistry();
  const spawn = vi.fn();
  const release = vi.fn();
  const reserved = vi.fn();
  await expect(
    registry.start({
      sessionId: "session",
      timeoutMs: 1000,
      release,
      spawn,
      onReserved: reserved,
      beforeSpawn: () => {
        expect(reserved).toHaveBeenCalledOnce();
        return Promise.reject(new Error("directory removed"));
      },
    }),
  ).rejects.toThrow("directory removed");
  expect(spawn).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
});

it("names a background command while it starts and until a failed start is recorded", async () => {
  const { ShellJobRegistry } = await import("./registry.js");
  const registry = new ShellJobRegistry({ createJobId: () => "job" });
  let fail!: (error: Error) => void;
  const checking = new Promise<void>((_resolve, reject) => {
    fail = reject;
  });
  const start = registry.start({
    background: true,
    sessionId: "session",
    timeoutMs: 1000,
    spawn: vi.fn(),
    beforeSpawn: () => checking,
  });
  expect(registry.getExitJobs()).toEqual([{ jobId: "job", background: true }]);
  fail(new Error("directory removed"));
  await expect(start).rejects.toThrow("directory removed");
  expect(registry.getExitJobs()).toEqual([]);
});

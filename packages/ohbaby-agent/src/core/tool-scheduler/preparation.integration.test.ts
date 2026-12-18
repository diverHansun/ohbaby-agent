import { ReviewBudgetError } from "../../permission/auto-review.js";
import { ShellPreflightError } from "../../shell/preflight.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBashTool } from "../../tools/bash.js";
import { createGrepTool } from "../../tools/grep.js";
import { createReadTool } from "../../tools/read.js";
import { createWriteTool } from "../../tools/write.js";
import {
  createHostLocalSandboxManager,
  createHostLocalEnvironment,
} from "../../adapters/ui-runtime/host-local-environment.js";
import { acquireResources } from "./resources.js";
import { describe, expect, it, vi } from "vitest";
import { createBus } from "../../bus/index.js";
import {
  createPermissionManager,
  PermissionEvent,
  type PermissionInfo,
  createPermissionState,
} from "../../permission/index.js";
import { createToolScheduler } from "./scheduler.js";
import {
  trustedToolAdmission,
  withToolAdmission,
  independentToolAdmission,
} from "./tool-admission.js";
import type {
  PermissionPort,
  ToolCallResult,
  ToolExecutionFact,
} from "./types.js";

function gate(): { promise: Promise<void>; release: () => void } {
  let release = (): void => {
    throw new Error("Gate not initialized");
  };
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}

describe("cancelable scheduler preparation", () => {
  it.each([
    ["accessGuard", "signal"],
    ["accessGuard", "scheduler"],
    ["agentTools", "signal"],
    ["agentTools", "scheduler"],
  ] as const)(
    "settles %s preparation cancellation via %s before the lookup completes",
    async (stage, cancellation) => {
      const bus = createBus();
      const pending = gate();
      const facts: ToolExecutionFact[] = [];
      let entered = false;
      let executed = 0;
      const scheduler = createToolScheduler({
        bus,
        permissionState: createPermissionState({
          bus,
          initialLevel: "full-access",
        }),
        onExecutionFact: (fact) => {
          facts.push(fact);
        },
        ...(stage === "accessGuard"
          ? {
              accessGuard: async (): Promise<undefined> => {
                entered = true;
                await pending.promise;
                return undefined;
              },
            }
          : {
              agentTools: {
                getAgentConfig: async (): Promise<Record<string, never>> => {
                  entered = true;
                  await pending.promise;
                  return {};
                },
              },
            }),
      });
      scheduler.register({
        name: "prepared",
        description: "controlled operation",
        source: "builtin",
        category: "readonly",
        parametersJsonSchema: { type: "object" },
        execute: () => {
          executed++;
          return { output: "unexpected" };
        },
      });
      const controller = new AbortController();
      const call = scheduler.execute({
        callId: "pending",
        sessionId: "session",
        messageId: "message",
        toolName: "prepared",
        params: {},
        signal: controller.signal,
      });
      let result: ToolCallResult | undefined;
      const observed = call.then((value) => {
        result = value;
      });
      try {
        await expect.poll(() => entered).toBe(true);
        if (cancellation === "signal") controller.abort();
        else expect(scheduler.cancel("pending")).toBe(true);
        await expect
          .poll(() => result?.status, { timeout: 250 })
          .toBe("cancelled");
        expect(executed).toBe(0);
        expect(facts.filter((f) => f.phase === "started")).toEqual([]);
        expect(result?.duration).toBeUndefined();
        pending.release();
        await observed;
        expect(executed).toBe(0);
      } finally {
        pending.release();
        await observed;
      }
    },
  );

  it.each(["accessGuard", "agentTools"] as const)(
    "an independent batch operation starts while another %s lookup is pending",
    async (stage) => {
      const bus = createBus();
      const pending = gate();
      let entered = false;
      const executed: string[] = [];
      const scheduler = createToolScheduler({
        bus,
        permissionState: createPermissionState({
          bus,
          initialLevel: "full-access",
        }),
        ...(stage === "accessGuard"
          ? {
              accessGuard: async ({
                request,
              }: {
                request: { callId: string };
              }): Promise<undefined> => {
                if (request.callId === "blocked") {
                  entered = true;
                  await pending.promise;
                }
                return undefined;
              },
            }
          : {
              agentTools: {
                getAgentConfig: async (
                  agentName?: string,
                ): Promise<Record<string, never>> => {
                  if (agentName === "slow") {
                    entered = true;
                    await pending.promise;
                  }
                  return {};
                },
              },
            }),
      });
      for (const name of ["blocked", "independent"])
        scheduler.register(
          withToolAdmission(
            {
              name,
              description: "independent scoped operation",
              source: "builtin",
              category: "readonly",
              parametersJsonSchema: { type: "object" },
              execute: () => {
                executed.push(name);
                return { output: name };
              },
            },
            independentToolAdmission,
          ),
        );
      const controller = new AbortController();
      const batch = scheduler.executeBatch({
        calls: [
          {
            callId: "blocked",
            agentName: "slow",
            toolName: "blocked",
            sessionId: "session",
            messageId: "message",
            params: {},
            signal: controller.signal,
          },
          {
            callId: "independent",
            agentName: "fast",
            toolName: "independent",
            sessionId: "session",
            messageId: "message",
            params: {},
          },
        ],
      });
      try {
        await expect.poll(() => entered).toBe(true);
        await expect
          .poll(() => executed, { timeout: 250 })
          .toEqual(["independent"]);
        controller.abort();
        const result = await batch;
        expect(result.map((item) => item.status)).toEqual([
          "cancelled",
          "success",
        ]);
        expect(executed).toEqual(["independent"]);
      } finally {
        controller.abort();
        pending.release();
        await batch;
      }
    },
  );
  it.each(["resource", "capacity"] as const)(
    "honors a deny added while an approved write waits for %s",
    async (reason) => {
      const root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), "c2-policy-")),
      );
      const target = path.join(root, "target.txt");
      const bus = createBus();
      const permissionState = createPermissionState({
        bus,
        initialLevel: "default",
      });
      permissionState.addSessionRule("session", {
        tool: "write",
        decision: "allow",
        scope: "session",
      });
      const facts: ToolExecutionFact[] = [];
      const pending = gate();
      const scheduler = createToolScheduler({
        bus,
        permissionState,
        config: { concurrency: { maxConcurrency: 1 } },
        onExecutionFact: (fact) => {
          facts.push(fact);
        },
      });
      scheduler.register(createWriteTool());
      scheduler.register(
        withToolAdmission(
          {
            name: "hold-capacity",
            description: "controlled capacity holder",
            source: "builtin",
            category: "readonly",
            parametersJsonSchema: { type: "object" },
            async execute() {
              await pending.promise;
              return { output: "released" };
            },
          },
          independentToolAdmission,
        ),
      );
      const lease =
        reason === "resource"
          ? await acquireResources([
              { kind: "file", path: target, scope: "file", mode: "write" },
            ])
          : undefined;
      const holder =
        reason === "capacity"
          ? scheduler.execute({
              callId: "holder",
              sessionId: "session",
              messageId: "message",
              toolName: "hold-capacity",
              params: {},
            })
          : undefined;
      let write: ReturnType<typeof scheduler.execute> | undefined;
      try {
        if (holder)
          await expect
            .poll(() =>
              facts.some(
                (f) => f.owner.callId === "holder" && f.phase === "started",
              ),
            )
            .toBe(true);
        write = scheduler.execute({
          callId: "guarded-write",
          sessionId: "session",
          messageId: "message",
          toolName: "write",
          params: { file_path: target, content: "must not be written" },
          environment: createHostLocalEnvironment(root),
        });
        await expect
          .poll(() =>
            facts.some(
              (f) => f.owner.callId === "guarded-write" && f.reason === reason,
            ),
          )
          .toBe(true);
        permissionState.addSessionRule("session", {
          tool: "write",
          decision: "deny",
          scope: "session",
          reason: "policy revoked while waiting",
        });
        lease?.release();
        pending.release();
        const result = await write;
        expect(result.status).toBe("rejected");
        expect(result.duration).toBeUndefined();
        expect(
          facts.some(
            (f) => f.owner.callId === "guarded-write" && f.phase === "started",
          ),
        ).toBe(false);
        await expect(fs.access(target)).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        lease?.release();
        pending.release();
        await Promise.allSettled([
          ...(holder ? [holder] : []),
          ...(write ? [write] : []),
        ]);
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
  it.each(["approval", "resource"] as const)(
    "keeps one approval when the execution mode changes during %s wait",
    async (stage) => {
      const root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-mode-wait-")),
      );
      const target = path.join(root, ".env");
      const bus = createBus();
      let mode: "auto" | "plan" = "auto";
      const permissionState = createPermissionState({
        bus,
        readSessionSettings: () => ({ mode, level: "default" }),
      });
      const approval = gate();
      const ask = vi.fn(async (): Promise<"once"> => {
        await approval.promise;
        return "once";
      });
      const facts: ToolExecutionFact[] = [];
      const scheduler = createToolScheduler({
        bus,
        permissionState,
        permission: { ask },
        onExecutionFact: (fact) => {
          facts.push(fact);
        },
      });
      scheduler.register(createWriteTool());
      const holder = await acquireResources([
        { kind: "file", path: target, scope: "file", mode: "write" },
      ]);
      const write = scheduler.execute({
        callId: "write",
        runId: "run",
        sessionId: "A",
        messageId: "msg",
        toolName: "write",
        params: { file_path: target, content: "approved once" },
        environment: createHostLocalEnvironment(root),
      });
      try {
        await expect.poll(() => ask.mock.calls.length).toBe(1);
        if (stage === "resource") {
          approval.release();
          await expect
            .poll(() => facts.some((f) => f.reason === "resource"))
            .toBe(true);
        }
        mode = "plan";
        approval.release();
        holder.release();
        expect((await write).status).toBe("success");
        expect(ask).toHaveBeenCalledTimes(1);
        expect(await fs.readFile(target, "utf8")).toBe("approved once");
      } finally {
        approval.release();
        holder.release();
        await write;
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps Full Access while waiting for resources after a downgrade", async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "c2-reauthorize-")),
    );
    const target = path.join(root, "target.txt");
    await fs.writeFile(target, "before");
    const bus = createBus();
    const state = createPermissionState({ bus, initialLevel: "full-access" });
    const facts: ToolExecutionFact[] = [];
    let asks = 0;
    const scheduler = createToolScheduler({
      bus,
      permissionState: state,
      config: { concurrency: { maxConcurrency: 1 } },
      permission: {
        ask(): "once" {
          asks++;
          return "once";
        },
      },
      onExecutionFact: (fact) => {
        facts.push(fact);
      },
    });
    scheduler.register(createWriteTool());
    const environment = createHostLocalEnvironment(root);
    const holder = await acquireResources([
      { kind: "file", path: target, scope: "file", mode: "write" },
    ]);
    const write = scheduler.execute({
      callId: "writer",
      runId: "run",
      messageId: "message",
      sessionId: "session",
      toolName: "write",
      params: {
        file_path: target,
        content: "after",
      },
      environment,
    });
    try {
      await expect
        .poll(() =>
          facts.some(
            (f) => f.owner.callId === "writer" && f.reason === "resource",
          ),
        )
        .toBe(true);
      state.setLevel("default");
      holder.release();
      expect((await write).status).toBe("success");
      expect(asks).toBe(0);
      expect(await fs.readFile(target, "utf8")).toBe("after");
    } finally {
      holder.release();
      await write;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("asks again when a symlink moves to another workspace target while its first approval is pending", async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "c2-retarget-")),
    );
    for (const folder of ["old", "new"])
      await fs.mkdir(path.join(root, folder));
    const link = path.join(root, "link");
    await fs.symlink(path.join(root, "old"), link);
    const bus = createBus();
    const state = createPermissionState({ bus });
    const approvals = [gate(), gate()];
    let asks = 0;
    const scheduler = createToolScheduler({
      bus,
      permissionState: state,
      permission: {
        async ask(): Promise<"once"> {
          if (asks >= approvals.length)
            throw new Error("Unexpected extra approval");
          const pending = approvals[asks++];
          await pending.promise;
          return "once";
        },
      },
    });
    scheduler.register(createWriteTool());
    const write = scheduler.execute({
      callId: "retarget",
      runId: "run",
      messageId: "message",
      sessionId: "session",
      toolName: "write",
      params: { file_path: path.join(link, ".env"), content: "new-target" },
      environment: createHostLocalEnvironment(root),
    });
    try {
      await expect.poll(() => asks).toBe(1);
      await fs.unlink(link);
      await fs.symlink(path.join(root, "new"), link);
      approvals[0]?.release();
      await expect.poll(() => asks).toBe(2);
      await expect(
        fs.access(path.join(root, "old", ".env")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        fs.access(path.join(root, "new", ".env")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      approvals[1]?.release();
      expect((await write).status).toBe("success");
      expect(await fs.readFile(path.join(root, "new", ".env"), "utf8")).toBe(
        "new-target",
      );
      await expect(
        fs.access(path.join(root, "old", ".env")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      for (const approval of approvals) approval.release();
      await write;
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("keeps Full Access during post-approval target validation", async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "c2-policy-revalidate-")),
    );
    const target = path.join(root, "target.txt");
    const bus = createBus();
    const state = createPermissionState({ bus, initialLevel: "full-access" });
    const validation = gate();
    let lookups = 0;
    let validationWaiting = false;
    let asks = 0;
    const realpath = fs.realpath.bind(fs);
    const spy = vi.spyOn(fs, "realpath").mockImplementation(async (...args) => {
      if (String(args[0]) === target && ++lookups === 2) {
        validationWaiting = true;
        await validation.promise;
      }
      return await realpath(...args);
    });
    const scheduler = createToolScheduler({
      bus,
      permissionState: state,
      permission: {
        ask: () => {
          asks++;
          return Promise.resolve("reject");
        },
      },
    });
    scheduler.register(createWriteTool());
    const write = scheduler.execute({
      callId: "policy-race",
      runId: "run",
      sessionId: "session",
      messageId: "message",
      toolName: "write",
      params: { file_path: target, content: "approved" },
      environment: createHostLocalEnvironment(root),
    });
    try {
      await expect.poll(() => validationWaiting).toBe(true);
      state.setLevel("default");
      validation.release();
      const result = await write;
      expect(asks).toBe(0);
      expect(result.status).toBe("success");
      expect(await fs.readFile(target, "utf8")).toBe("approved");
    } finally {
      validation.release();
      await write;
      spy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

it("freezes each call separately when a reused child changes level mid-batch", async () => {
  const bus = createBus();
  let elevated = true;
  const state = createPermissionState({
    bus,
    readSessionSettings: (id) => ({
      mode: "plan",
      level: id === "root" && elevated ? "full-access" : "default",
    }),
  });
  const asks: string[] = [];
  const scheduler = createToolScheduler({
    bus,
    permissionState: state,
    resolveOwner: ({ sessionId, messageId, callId }) => ({
      sessionId,
      messageId,
      callId,
      rootSessionId: "root",
    }),
    permission: {
      ask: ({ callId }) => {
        asks.push(callId);
        return "reject";
      },
    },
  });
  scheduler.register({
    name: "edit",
    description: "controlled",
    category: "write",
    source: "builtin",
    parametersJsonSchema: { type: "object" },
    execute: () => {
      elevated = false;
      return { output: "done" };
    },
  });
  const results = await scheduler.executeBatch({
    calls: ["first", "second"].map((callId) => ({
      sessionId: "child",
      messageId: "m",
      runId: "run",
      callId,
      toolName: "edit",
      params: {},
    })),
  });
  expect(results.map((r) => r.status)).toEqual(["success", "rejected"]);
  expect(asks).toEqual(["second"]);
  expect(state.getMode("root")).toBe("plan");
});

it("stops a full-access call if the parent changes before execution", async () => {
  const bus = createBus();
  const execute = vi.fn(() => ({ output: "unexpected" }));
  const scheduler = createToolScheduler({
    bus,
    permissionState: createPermissionState({
      bus,
      initialLevel: "full-access",
    }),
    resolveOwner: ({ sessionId, messageId, callId }) => ({
      sessionId,
      messageId,
      callId,
      rootSessionId: "root",
    }),
    permission: {
      ask: () => "reject",
      resolveSource: () =>
        Promise.resolve({
          rootSessionId: "other",
          ancestorSessionIds: ["other"],
        }),
    },
  });
  scheduler.register({
    name: "edit",
    description: "controlled",
    category: "write",
    source: "builtin",
    parametersJsonSchema: { type: "object" },
    execute,
  });
  expect(
    (
      await scheduler.execute({
        sessionId: "child",
        messageId: "m",
        runId: "run",
        callId: "c",
        toolName: "edit",
        params: {},
      })
    ).status,
  ).toBe("error");
  expect(execute).not.toHaveBeenCalled();
});

it("releases the unchanged file and only concurrency slot to a queued peer after a new deny", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "queued-deny-")),
  );
  const target = path.join(root, "same.txt");
  const bus = createBus();
  const state = createPermissionState({ bus });
  for (const sessionId of ["first", "peer"])
    state.addSessionRule(sessionId, {
      tool: "write",
      scope: "session",
      decision: "allow",
    });
  const waiting = new Set<string>();
  const started: string[] = [];
  const scheduler = createToolScheduler({
    bus,
    permissionState: state,
    config: { concurrency: { maxConcurrency: 1 } },
    onExecutionFact: (fact) => {
      if (fact.reason === "resource") waiting.add(fact.owner.callId);
      if (fact.phase === "started") started.push(fact.owner.callId);
    },
  });
  scheduler.register(createWriteTool());
  const environment = createHostLocalEnvironment(root);
  const write = (id: string): Promise<ToolCallResult> =>
    scheduler.execute({
      sessionId: id,
      callId: id,
      messageId: "m",
      toolName: "write",
      params: { file_path: target, content: id },
      environment,
    });
  const holder = await acquireResources([
    { kind: "file", path: target, scope: "file", mode: "write" },
  ]);
  try {
    const first = write("first");
    await expect.poll(() => waiting.has("first")).toBe(true);
    const peer = write("peer");
    await expect.poll(() => waiting.has("peer")).toBe(true);
    state.addSessionRule("first", {
      tool: "write",
      scope: "session",
      decision: "deny",
    });
    holder.release();
    await expect(first).resolves.toMatchObject({ status: "rejected" });
    await expect(peer).resolves.toMatchObject({ status: "success" });
    expect(started).toEqual(["peer"]);
    expect(await fs.readFile(target, "utf8")).toBe("peer");
  } finally {
    holder.release();
    await fs.rm(root, { recursive: true, force: true });
  }
});
function boundaryScheduler(
  ask: PermissionPort["ask"],
  level: "default" | "full-access" = "default",
): ReturnType<typeof createToolScheduler> {
  const bus = createBus();
  const scheduler = createToolScheduler({
    bus,
    permissionState: createPermissionState({ bus, initialLevel: level }),
    permission: { ask },
  });
  scheduler.register(createWriteTool());
  scheduler.register(createReadTool());
  scheduler.register(
    createBashTool({ shell: { acceptable: () => "/bin/bash" } }),
  );
  return scheduler;
}
const request = {
  sessionId: "session",
  runId: "run",
  messageId: "message",
  callId: "a",
};

it("reports a review budget failure without rejecting on the user's behalf or writing", async () => {
  const ask = vi.fn();
  const scheduler = createToolScheduler({
    bus: createBus(),
    policyLevel: "auto-review",
    permission: { ask },
    review: () => Promise.reject(new ReviewBudgetError()),
  });
  scheduler.register(createWriteTool());
  const target = path.join(os.tmpdir(), crypto.randomUUID());
  const [result] = await scheduler.executeBatch({
    observer: {
      onCallState: vi.fn().mockResolvedValue(undefined),
      onCallSettled: vi.fn().mockResolvedValue(undefined),
    },
    calls: [
      {
        ...request,
        environment: createHostLocalEnvironment(),
        toolName: "write",
        params: { file_path: target, content: "blocked" },
      },
    ],
  });
  const reason =
    "Auto-review context budget exceeded. Shorten the message, start a new session, or switch to Ask for approval.";
  expect(result).toMatchObject({
    status: "error",
    error: { type: "ExecutionError", message: reason + " Tool not executed." },
    execution: { review: { status: "failed", reason } },
  });
  expect(ask).not.toHaveBeenCalled();
  await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([".env", "ordinary.txt"])(
  "releases the file lock and confirms directory scope when queued grep target %s changes",
  async (name) => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "grep-replan-")),
    );
    const target = path.join(root, name);
    await fs.writeFile(target, "before");
    const resource = {
      kind: "file",
      path: target,
      scope: "file",
      mode: "write",
    } as const;
    const holder = await acquireResources([resource]);
    const bus = createBus();
    const waiting = gate();
    const ask = vi.fn<PermissionPort["ask"]>().mockImplementation(async () => {
      // Replanning must release the original read lock before asking again.
      (await acquireResources([resource])).release();
      return "once" as const;
    });
    if (name === ".env") ask.mockReturnValueOnce("once");
    const scheduler = createToolScheduler({
      bus,
      permissionState: createPermissionState({ bus }),
      config: { concurrency: { maxConcurrency: 1 } },
      permission: { ask },
      onExecutionFact: (fact) => {
        if (fact.reason === "resource") waiting.release();
      },
    });
    const grep = createGrepTool();
    const execute = vi
      .spyOn(grep, "execute")
      .mockImplementation((_, context) => ({
        metadata: { single: context.singleFileSearch },
      }));
    scheduler.register(grep);
    const result = scheduler.execute({
      ...request,
      toolName: "grep",
      params: { path: target, pattern: "test" },
      environment: createHostLocalEnvironment(root),
    });
    try {
      await waiting.promise;
      await fs.unlink(target);
      await fs.mkdir(target);
      holder.release();
      await expect(result).resolves.toMatchObject({
        status: "success",
        metadata: { single: false },
      });
      expect(ask).toHaveBeenCalledTimes(name === ".env" ? 2 : 1);
      const latest = ask.mock.calls.at(-1)?.[0];
      expect(latest?.rememberable).toBe(false);
      expect(latest?.reason).toContain("recursive search");
      expect(latest?.metadata?.summary).toContain(target);
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      holder.release();
      await result;
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it.each([false, true])(
  "B6 keeps concurrent once approvals separate, cancellation and replacement = %s",
  async (cancel) => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "once-")),
    );
    const workdir = path.join(root, "workspace");
    await fs.mkdir(workdir);
    const file = path.join(root, ".env");
    await fs.writeFile(file, "outside");
    const manager = createHostLocalSandboxManager(workdir);
    const scope = { sessionId: request.sessionId, workdir };
    const environment = await manager.prepare(scope);
    const pending = gate();
    const asked: string[] = [];
    const scheduler = boundaryScheduler(async (input) => {
      asked.push(input.callId);
      if (input.callId !== "a") return "reject";
      await pending.promise;
      return "once";
    });
    const read = vi.spyOn(environment.fs, "readPage");
    const input = {
      ...request,
      toolName: "read",
      environment,
      params: { file_path: file },
    };
    const a = scheduler.execute(input);
    try {
      await expect.poll(() => asked).toEqual(["a"]);
      let current = environment;
      if (cancel) {
        expect(scheduler.cancel("a")).toBe(true);
        await manager.destroyContext(scope);
        current = await manager.prepare(scope);
      }
      const b = scheduler.execute({
        ...input,
        callId: "b",
        environment: current,
      });
      if (!cancel) await expect.poll(() => asked).toEqual(["a", "b"]);
      pending.release();
      expect((await a).status).toBe(cancel ? "cancelled" : "success");
      expect((await b).status).toBe("rejected");
      expect(asked).toEqual(["a", "b"]);
      expect(read).toHaveBeenCalledTimes(cancel ? 0 : 1);
    } finally {
      pending.release();
      await a;
      read.mockRestore();
      await manager.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it("B5 bounds admission retries even when the initial access identity never agrees", async () => {
  const environment = createHostLocalEnvironment();
  const target = path.resolve("never-stable");
  let lookups = 0;
  const ask = vi.fn();
  const scheduler = boundaryScheduler(ask);
  const result = await scheduler.execute({
    ...request,
    toolName: "write",
    params: { file_path: target, content: "x" },
    environment: {
      ...environment,
      fs: {
        ...environment.fs,
        targetPath: async (p) =>
          p === target ? p + String(++lookups) : environment.fs.targetPath(p),
      },
    },
  });
  expect(result.status).toBe("error");
  expect(result.error?.message).toContain("3 attempts");
  expect(ask).not.toHaveBeenCalled();
  expect(lookups).toBe(6);
});

it.skipIf(process.platform === "win32")(
  "B5 tail runs once while a log is being appended across approval and spawn",
  async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "tail-")),
    );
    const file = path.join(root, ".env.log");
    await fs.writeFile(file, "line\n");
    const environment = createHostLocalEnvironment(root);
    const spawn = vi.fn(environment.process.spawn.bind(environment.process));
    const ask = vi.fn(async () => {
      await fs.appendFile(file, "line\n");
      return "once" as const;
    });
    const scheduler = boundaryScheduler(ask);
    const writerStop = new AbortController();
    const writer = (async (): Promise<void> => {
      while (!writerStop.signal.aborted) {
        await fs.appendFile(file, "line\n");
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    })();
    try {
      const result = await scheduler.execute({
        ...request,
        toolName: "bash",
        params: { command: "tail -n 1 .env.log" },
        environment: {
          ...environment,
          workspaces: () => [],
          process: { spawn },
        },
      });
      expect(result.status, result.error?.message).toBe("success");
      expect(result.output).toContain("line");
      expect(ask).toHaveBeenCalledOnce();
      expect(spawn).toHaveBeenCalledOnce();
    } finally {
      writerStop.abort();
      await writer;
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "B5 permits reads from character devices and stops writes before approval",
  async () => {
    const ask = vi.fn();
    const environment = createHostLocalEnvironment();
    for (const command of ["cat /dev/null", "head -c 4 /dev/urandom"]) {
      const result = await boundaryScheduler(ask, "full-access").execute({
        ...request,
        toolName: "bash",
        params: { command },
        environment,
      });
      expect(result.status, result.error?.message).toBe("success");
    }
    const result = await boundaryScheduler(ask).execute({
      ...request,
      toolName: "bash",
      params: { command: "tee /dev/null" },
      environment,
    });
    expect(result.error?.message).toMatch(/type or identity/u);
    expect(ask).not.toHaveBeenCalled();
  },
);
it.each([
  [
    "GH_TOKEN=secret123 git push origin main; echo end",
    "GH_TOKEN=[redacted] git push origin main; echo end",
  ],
  ["curl -H 'Cookie: sid=secret123'", "curl -H 'Cookie: [redacted]'"],
  ["curl -H 'Set-Cookie: sid=secret123'", "curl -H 'Set-Cookie: [redacted]'"],
  ["curl -b 'sid=secret123'", "curl -b '[redacted]'"],
  ["curl --cookie 'sid=secret123'", "curl --cookie '[redacted]'"],
])(
  "keeps raw Bash parameters for matching and publishes only the redacted command %#",
  async (command, display) => {
    const bus = createBus();
    const manager = createPermissionManager({ bus });
    const shown: PermissionInfo[] = [];
    bus.subscribe(PermissionEvent.Updated, ({ info }) => {
      shown.push(info);
      manager.respond(info.sessionId, info.id, { type: "reject" });
    });
    const scheduler = boundaryScheduler((input) => {
      expect(input.params.command).toBe(command);
      expect(input.displayCommand).toBe(display);
      return manager.ask({
        ...input,
        category: "dangerous",
        source: { rootSessionId: input.sessionId, ancestorSessionIds: [] },
      });
    });
    const result = await scheduler.execute({
      ...request,
      toolName: "bash",
      params: { command },
      environment: createHostLocalEnvironment(),
    });
    expect(result.status).toBe("rejected");
    expect(shown).toHaveLength(1);
    expect(JSON.stringify(shown)).not.toContain("secret123");
    expect(shown[0].metadata).toMatchObject({
      rememberable: false,
      params: { command: display },
    });
  },
);

it.each(["read", "write"])(
  "B5 admits %s once while the target log grows during approval",
  async (toolName) => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "busy-log-")),
    );
    const file = path.join(root, ".env.log");
    await fs.writeFile(file, "initial\n");
    const ask = vi.fn(async () => {
      for (let i = 0; i < 4; i++) await fs.appendFile(file, "appended\n");
      return "once" as const;
    });
    const scheduler = boundaryScheduler(ask);
    try {
      const result = await scheduler.execute({
        ...request,
        toolName,
        params:
          toolName === "read"
            ? { file_path: file }
            : { file_path: file, content: "replaced" },
        environment: {
          ...createHostLocalEnvironment(root),
          workspaces: () => [],
        },
      });
      expect(ask).toHaveBeenCalledOnce();
      expect(result.status, result.error?.message).toBe("success");
      if (toolName === "read") expect(result.output).toContain("appended");
      else expect(await fs.readFile(file, "utf8")).toContain("replaced");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it.each([1, 2])(
  "reports ShellPreflightError at Bash recheck %i as a refusal before spawn",
  async (failAt) => {
    const bus = createBus();
    const scheduler = createToolScheduler({
      bus,
      permissionState: createPermissionState({
        bus,
        initialLevel: "full-access",
      }),
    });
    const bash = createBashTool({ shell: { acceptable: () => "/bin/bash" } });
    const admission = trustedToolAdmission(bash);
    const prepare = admission?.prepareShell;
    if (!prepare) throw new Error("Bash admission missing");
    let checks = 0;
    scheduler.register(
      withToolAdmission(bash, {
        ...admission,
        prepareShell: async (...args) => {
          const prepared = await prepare(...args);
          const review = prepared.shellExecution.review?.bind(
            prepared.shellExecution,
          );
          if (!review) throw new Error("Bash review missing");
          prepared.shellExecution.review = (): ReturnType<typeof review> => {
            if (++checks === failAt)
              throw new ShellPreflightError("blocked at recheck");
            return review();
          };
          return prepared;
        },
      }),
    );
    const spawn = vi.fn();
    const result = await scheduler.execute({
      ...request,
      toolName: "bash",
      params: { command: "echo ok" },
      environment: { ...createHostLocalEnvironment(), process: { spawn } },
    });
    expect(checks).toBe(failAt);
    expect(spawn).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "rejected",
      error: { type: "PermissionDeniedError", message: "blocked at recheck" },
    });
  },
);

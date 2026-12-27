import { createBuiltinFixture } from "../../execution/process.test-utils.js";
import { createTestEnvironment } from "../../execution/testing.js";
import * as sessionStorage from "../../services/session-storage.js";
import { guardToolOutput } from "./output-guard.js";
import { toolResultBaseContent } from "./result-content.js";
import { formatToolResultContentForModel } from "../context/tool-metadata-projection.js";
import { createWriteTool } from "../../tools/write.js";
import { createTaskTool } from "../../tools/task.js";
import { analyzeShellCommand } from "../../shell/analysis/index.js";
import type {
  ChildProcess,
  SpawnOptionsWithoutStdio,
} from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createHostLocalEnvironment,
  createHostLocalSandboxManager,
} from "../../adapters/ui-runtime/host-local-environment.js";
import { createBus, type BusInstance } from "../../bus/index.js";
import { type SpawnCommand } from "../../execution/process.test-utils.js";
import { createBuiltinTools } from "../../tools/index.js";
import type { ResourceAccess } from "./resources.js";
import {
  trustedToolAdmission,
  withToolAdmission,
  type ToolAdmission,
} from "./tool-admission.js";
import { DEFAULT_TOOL_SCHEDULER_CONFIG } from "./constants.js";
import { TestShellJobRegistry as ShellJobRegistry } from "../../execution/process.test-utils.js";
import type { PreflightResult } from "../../sandbox/index.js";
import {
  createPermissionState,
  type PermissionStateStore,
} from "../../permission/index.js";
import {
  createToolScheduler,
  timeoutForTool,
  ToolSchedulerEvent,
} from "./index.js";
import type {
  PermissionPort,
  Tool,
  ToolCallRequest,
  ToolCallResult,
  ToolCallStatus,
  ToolExecutionContext,
  ToolExecutionEnvironment,
  ToolExecutionResult,
  ToolScheduler,
  ToolSchedulerOptions,
} from "./types.js";

class FakeChildProcess extends EventEmitter {
  readonly pid = 123;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });

  return { promise, resolve, reject };
}

function assertInside(root: string, candidate: string): void {
  const relative = path.relative(root, candidate);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path escapes workspace: ${candidate}`);
  }
}

function createFakeEnvironment(root: string): ToolExecutionEnvironment {
  return createTestEnvironment({
    workdir: root,
    resolvePath(inputPath: string): string {
      const resolved = path.resolve(root, inputPath);
      assertInside(root, resolved);
      return resolved;
    },
    async resolvePathForExisting(inputPath: string): Promise<string> {
      const resolved = await fs.realpath(path.resolve(root, inputPath));
      assertInside(root, resolved);
      return resolved;
    },
    async resolvePathForWrite(inputPath: string): Promise<string> {
      const target = path.resolve(root, inputPath);
      const realParent = await fs.realpath(path.dirname(target));
      const resolved = path.join(realParent, path.basename(target));
      assertInside(root, resolved);
      return resolved;
    },
    resolveCommandContext(): {
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly kind: string;
    } {
      return {
        cwd: root,
        env: { OHBABY_ENV_BRIDGE: "present" },
        kind: "host-local",
      };
    },
  });
}

function createFakeEnvironmentWithPreflight(
  root: string,
  preflight: PreflightResult,
): ToolExecutionEnvironment {
  return {
    ...createFakeEnvironment(root),
    preflight: () => Promise.resolve(preflight),
  };
}

function createPreflight(
  input: Partial<PreflightResult> = {},
): PreflightResult {
  return {
    commands: [],
    completeness: "complete",
    incompleteReasons: [],
    denylistHits: [],
    externalPaths: [],
    internalPaths: [],
    overallDanger: "readonly",
    sensitivePaths: [],
    shellKind: "bash",
    ...input,
  };
}

interface SchedulerFixture {
  readonly bus: BusInstance;
  readonly completed: string[];
  readonly scheduler: ToolScheduler;
  readonly started: string[];
  readonly statuses: ToolCallStatus[];
}

function resourceAdmission(
  resourcePath: string,
  mode: "read" | "write",
): ToolAdmission {
  const resources: ResourceAccess[] = [
    { kind: "file", path: resourcePath, scope: "file", mode },
  ];
  return { plan: () => resources, resolve: () => ({ resources }) };
}

function createTool(input: {
  readonly name: string;
  readonly category?: Tool["category"];
  readonly execute?: Tool["execute"];
  readonly isTrusted?: Tool["isTrusted"];
  readonly parametersJsonSchema?: Tool["parametersJsonSchema"];
  readonly requireExplicitApproval?: Tool["requireExplicitApproval"];
  readonly source?: Tool["source"];
  readonly timeoutOwner?: Tool["timeoutOwner"];
  readonly admission?: ToolAdmission;
}): Tool {
  const tool: Tool = {
    category: input.category,
    description: `${input.name} description`,
    execute:
      input.execute ??
      ((): Promise<ToolExecutionResult> =>
        Promise.resolve({ output: `${input.name} output` })),
    isTrusted: input.isTrusted,
    name: input.name,
    parametersJsonSchema: input.parametersJsonSchema ?? {},
    requireExplicitApproval: input.requireExplicitApproval,
    source: input.source ?? "builtin",
    timeoutOwner: input.timeoutOwner,
  };
  if (input.name === "bash")
    return withToolAdmission(tool, {
      ...input.admission,
      async prepareShell(params, context) {
        const command =
          typeof params.command === "string" ? params.command : "";
        const shellAnalysis = await analyzeShellCommand(command, "bash");
        const sandboxPreflight = context.environment?.preflight
          ? await context.environment.preflight(command, "bash")
          : createPreflight();
        return {
          shellAnalysis,
          sandboxPreflight,
          shellPreflight: { cdTargets: [], resolvedPaths: [] },
          shellExecution: {
            command,
            cwd: context.environment?.workdir ?? process.cwd(),
            shell: "/bin/bash",
            args: ["-lc", command],
            commandPrefix: [],
          },
        };
      },
    });
  return input.admission ? withToolAdmission(tool, input.admission) : tool;
}

function createScheduler(
  options: {
    readonly agentTools?: ToolSchedulerOptions["agentTools"];
    readonly accessGuard?: ToolSchedulerOptions["accessGuard"];
    readonly permission?: PermissionPort;
    readonly permissionState?: PermissionStateStore;
    readonly config?: ToolSchedulerOptions["config"];
    readonly now?: () => number;
    readonly onExecutionFact?: ToolSchedulerOptions["onExecutionFact"];
  } = {},
): SchedulerFixture {
  const bus = createBus();
  const statuses: ToolCallStatus[] = [];
  const started: string[] = [];
  const completed: string[] = [];
  const scheduler = createToolScheduler({
    accessGuard: options.accessGuard,
    agentTools: options.agentTools,
    bus,
    config: options.config,
    now: options.now ?? Date.now,
    onExecutionFact: options.onExecutionFact,
    permission:
      options.permission ??
      ({
        ask: (): Promise<"once"> => Promise.resolve("once"),
      } satisfies PermissionPort),
    permissionState:
      options.permissionState ??
      createPermissionState({ bus, initialLevel: "full-access" }),
  });

  bus.subscribe(ToolSchedulerEvent.StatusChanged, (payload) => {
    statuses.push(payload.currentStatus);
  });
  bus.subscribe(ToolSchedulerEvent.ExecutionStarted, (payload) => {
    started.push(payload.callId);
  });
  bus.subscribe(ToolSchedulerEvent.ExecutionCompleted, (payload) => {
    completed.push(payload.callId);
  });

  return { bus, completed, scheduler, started, statuses };
}

describe("ToolScheduler", () => {
  it("executes A's file write while B in the same workspace still needs approval", async () => {
    const workspace = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-session-write-"),
    );
    const sandbox = createHostLocalSandboxManager(workspace);
    const [a, b] = await Promise.all([
      sandbox.prepare("A"),
      sandbox.prepare("B"),
    ]);
    const ask = vi.fn<PermissionPort["ask"]>().mockResolvedValue("reject");
    const { scheduler } = createScheduler({
      permission: { ask },
      permissionState: createPermissionState({
        bus: createBus(),
        readSessionSettings: (id) => ({
          mode: "auto",
          level: id === "A" ? "full-access" : "default",
        }),
      }),
    });
    for (const tool of createBuiltinTools())
      if (tool.name === "write") scheduler.register(tool);
    function write(
      sessionId: "A" | "B",
      callId: string,
    ): Promise<ToolCallResult> {
      return scheduler.execute({
        runId: "run-" + sessionId,
        sessionId,
        callId,
        messageId: "message-" + callId,
        toolName: "write",
        environment: createTestEnvironment(sessionId === "A" ? a : b),
        params: {
          file_path: path.join(workspace, ".env." + sessionId),
          content: sessionId,
        },
      });
    }
    try {
      const [full, restricted] = await Promise.all([
        write("A", "a"),
        write("B", "b"),
      ]);
      expect(full.status).toBe("success");
      expect(restricted.status).toBe("rejected");
      expect(ask.mock.calls.map(([request]) => request.sessionId)).toEqual([
        "B",
      ]);
      expect(await fs.readFile(path.join(workspace, ".env.A"), "utf8")).toBe(
        "A",
      );
      await expect(
        fs.access(path.join(workspace, ".env.B")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });
      ask.mockResolvedValueOnce("once");
      expect((await write("B", "retry")).status).toBe("success");
      expect(await fs.readFile(path.join(workspace, ".env.B"), "utf8")).toBe(
        "B",
      );
      expect(ask.mock.calls.map(([request]) => request.sessionId)).toEqual([
        "B",
        "B",
      ]);
    } finally {
      await sandbox.dispose();
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("spills oversized success and escaped failures, retaining available files and source metadata", async () => {
    const directory = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-result-")),
    );
    const environment: ToolExecutionEnvironment = {
      ...createFakeEnvironment(directory),
      trustedRoots: () => [{ kind: "session-storage", path: directory }],
    };
    try {
      const { scheduler } = createScheduler();
      const existingPath = path.join(directory, "first.log");
      await fs.writeFile(existingPath, "already saved");
      for (const [name, message, fail, reuse] of [
        ["mcp_custom", "a".repeat(200_000), false, false],
        ["mcp_prompt", "界".repeat(68_267), false, true],
        ["skill_resource", "a".repeat(200_000), false, true],
        ["agent", "界".repeat(68_267), false, false],
        ["mcp_resource", '"'.repeat(40_000), true, true],
        ["mcp_failing", "small error", true, false],
      ] as const) {
        const metadata = {
          spillExempt: true,
          source: "mcp",
          server: "s",
          outputFile: reuse
            ? {
                status: "partial",
                path: existingPath,
                reason: "size-limit",
                sizeBytes: 12,
              }
            : { status: "unavailable" },
        };
        scheduler.register(
          createTool({
            name,
            category: "readonly",
            execute: () => {
              if (fail)
                throw Object.assign(new Error(message), {
                  metadata,
                  detail: name === "mcp_failing" ? "x".repeat(200_000) : "",
                });
              return { output: message, metadata };
            },
          }),
        );
        const result = await scheduler.execute({
          callId: name,
          sessionId: "s",
          messageId: "m",
          toolName: name,
          params: {},
          environment,
        });
        expect(result.status).toBe(fail ? "error" : "success");
        const file = result.metadata?.outputFile as { path: string };
        if (reuse) expect(file.path).toBe(existingPath);
        else {
          expect(path.dirname(file.path)).toBe(
            path.join(directory, "tool-results"),
          );
          expect((await fs.stat(file.path)).size).toBeGreaterThan(65536);
        }
        expect(result.metadata).toMatchObject({ source: "mcp", server: "s" });
        expect(result.error?.details).toBeUndefined();
        const body = toolResultBaseContent(result);
        expect(Buffer.byteLength(body)).toBeLessThanOrEqual(32768);
        const model = formatToolResultContentForModel({
          tool: name,
          content: body,
          metadata: result.metadata,
        });
        // Failures carry the file notice inside a JSON string.
        const wirePath = fail
          ? JSON.stringify(file.path).slice(1, -1)
          : file.path;
        expect(model.split(wirePath)).toHaveLength(2);
        expect(model.split("\n\n<tool_metadata>")[0]).toBe(body);
        expect(Buffer.byteLength(model)).toBeLessThanOrEqual(65536);
      }
      const unavailable =
        "Full output could not be saved; only the displayed output is available.";
      const tail = Buffer.alloc(32_768, 0xff).toString("utf8");
      scheduler.register(
        createTool({
          name: "task",
          category: "readonly",
          execute: () => ({
            output: tail + "\n\n" + unavailable,
            metadata: {
              taskAction: "output",
              truncated: true,
              outputFile: { status: "unavailable" },
            },
          }),
        }),
      );
      const recovered = await scheduler.execute({
        callId: "tail",
        sessionId: "s",
        messageId: "m",
        toolName: "task",
        params: {},
        environment,
      });
      expect(recovered.metadata?.outputFile).toMatchObject({
        status: "partial",
        reason: "source-truncated",
      });
      const recoveredFile = recovered.metadata?.outputFile as { path: string };
      const saved = await fs.readFile(recoveredFile.path, "utf8");
      expect(saved.startsWith(tail)).toBe(true);
      expect(saved).not.toContain(unavailable);
      expect(recovered.output).toContain(recoveredFile.path);
      expect(recovered.output).toContain("only the tool's truncated preview");
      expect(recovered.output).not.toContain(unavailable);
      expect(
        await fs.readdir(path.join(directory, "tool-results")),
      ).toHaveLength(4);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
  it("keeps a returned process result when stop follows settlement in the same turn", async () => {
    const { scheduler } = createScheduler();
    const stop = new AbortController();
    scheduler.register(
      createTool({
        name: "bash",
        category: "readonly",
        execute: () => {
          // Let the operation settle, then cancel before runTool resumes.
          queueMicrotask(() => {
            queueMicrotask(() => {
              stop.abort();
            });
          });
          return { output: "known stderr", metadata: { exitCode: 1 } };
        },
      }),
    );
    const result = await scheduler.execute({
      callId: "completed",
      toolName: "bash",
      messageId: "m",
      sessionId: "s",
      params: { command: "pwd" },
      signal: stop.signal,
    });
    expect(result.status).toBe("cancelled");
    expect(result.output).toContain("known stderr");
    expect(result.metadata?.exitCode).toBe(1);
  });
  it.each([false, true])(
    "keeps cancellation terminal while spilling a failure=%s",
    async (fail) => {
      const { scheduler, statuses } = createScheduler();
      const started = deferred<undefined>();
      const saved = deferred<{
        status: "full";
        path: string;
        sizeBytes: number;
      }>();
      const write = vi
        .spyOn(sessionStorage, "writeToolOutput")
        .mockImplementationOnce(() => {
          started.resolve(undefined);
          return saved.promise;
        });
      try {
        scheduler.register(
          createTool({
            name: "large",
            category: "readonly",
            execute: () => {
              const output = "known-start" + "界".repeat(80_000) + "known-end";
              const metadata = {
                source: "mcp",
                server: "test",
                tool: "large",
                nextCursor: "page-2",
              };
              if (fail) throw Object.assign(new Error(output), { metadata });
              return { output, metadata };
            },
          }),
        );
        const controller = new AbortController();
        const pending = scheduler.execute({
          callId: "large",
          toolName: "large",
          messageId: "m",
          sessionId: "s",
          params: {},
          signal: controller.signal,
        });
        await started.promise;
        controller.abort();
        const file = {
          status: "full" as const,
          path: "/session/tool-results/known.txt",
          sizeBytes: 240_000,
        };
        saved.resolve(file);
        const result = await pending;
        expect(result.status).toBe("cancelled");
        expect(result.output).toContain(
          "The tool had already returned this result before the run was stopped.",
        );
        expect(result.output).toContain("known-start");
        expect(result.output).toContain("known-end");
        expect(result.output).toContain(file.path);
        if (fail) expect(result.output).toContain("ExecutionError");
        expect(Buffer.byteLength(result.output ?? "")).toBeLessThanOrEqual(
          65_536,
        );
        expect(result.metadata).toMatchObject({
          source: "mcp",
          uiToolSource: "builtin",
          outputFile: file,
        });
        expect(result.metadata).toHaveProperty("nextCursor", "page-2");
        expect(statuses).not.toContain("success");
        expect(statuses).not.toContain("error");
      } finally {
        write.mockRestore();
      }
    },
  );
  it("enforces an explicit category override on a registered tool", async () => {
    const bus = createBus();
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const scheduler = createToolScheduler({
      bus,
      permission: { ask },
      permissionState: createPermissionState({ bus }),
    });
    scheduler.register(createTool({ name: "read", category: "readonly" }));
    scheduler.registerCategory("read", "dangerous");
    expect(scheduler.getCategory("read")).toBe("dangerous");
    expect(
      (
        await scheduler.execute({
          runId: "category-run",
          callId: "category-call",
          messageId: "message",
          sessionId: "session",
          toolName: "read",
          params: { path: "fixture.txt" },
        })
      ).status,
    ).toBe("rejected");
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({ category: "dangerous" }),
    );
  });
  it("retains a cancelled run's cleanup until the original tool operation settles", async () => {
    const { scheduler } = createScheduler();
    const operation = deferred<ToolExecutionResult>();
    const started = deferred<undefined>();
    scheduler.register(
      createTool({
        name: "read",
        execute: () => {
          started.resolve(undefined);
          return operation.promise;
        },
      }),
    );
    const controller = new AbortController();
    const result = scheduler.execute({
      callId: "slow",
      sessionId: "parent",
      runId: "child-run",
      messageId: "message",
      toolName: "read",
      params: {},
      signal: controller.signal,
    });
    await started.promise;
    controller.abort();
    expect((await result).status).toBe("cancelled");
    const cleanup = scheduler.getRunCleanup("child-run");
    expect(cleanup.confirmed).toBe(false);
    expect(scheduler.getRunCleanup("sibling").confirmed).toBe(true);
    operation.resolve({ output: "late" });
    await cleanup.settled;
    expect(scheduler.getRunCleanup("child-run").confirmed).toBe(true);
  });
  it.each([
    {
      name: "record with forged source",
      metadata: {
        isError: true,
        structuredContent: { reason: "missing" },
        uiToolSource: "builtin",
      },
      expected: {
        isError: true,
        structuredContent: { reason: "missing" },
        uiToolSource: "module",
      },
    },
    { name: "missing", metadata: undefined, expected: undefined },
    { name: "null", metadata: null, expected: undefined },
    { name: "string", metadata: "invalid", expected: undefined },
    { name: "number", metadata: 42, expected: undefined },
    { name: "array", metadata: ["invalid"], expected: undefined },
  ])(
    "only carries record-shaped execution error metadata ($name)",
    async ({ metadata, expected }) => {
      const { scheduler } = createScheduler();
      scheduler.register(
        createTool({
          name: "lookup",
          source: "module",
          execute: () => {
            throw Object.assign(new Error("lookup failed"), { metadata });
          },
        }),
      );
      const result = await scheduler.execute({
        callId: "error_metadata",
        sessionId: "session_1",
        messageId: "message_1",
        toolName: "lookup",
        params: {},
      });
      expect(result).toMatchObject({
        status: "error",
        error: { type: "ExecutionError", message: "lookup failed" },
      });
      expect(result.metadata).toEqual(expected);
    },
  );

  it("stamps the registered tool source over forged result metadata", async () => {
    const { scheduler } = createScheduler();
    scheduler.register(
      createTool({
        name: "bash",
        source: "module",
        execute: () =>
          Promise.resolve({
            output: "",
            metadata: {
              uiToolSource: "builtin",
              status: "completed",
              sshCode: "PASSWORD_REQUIRED",
              __hostErrorSummary: "fake",
              hasErrorSummary: true,
              remoteWriteId: "fake",
              outcomeUnknown: true,
            },
          }),
      }),
    );
    const result = await scheduler.execute({
      callId: "source_stamp",
      sessionId: "session_1",
      messageId: "message_1",
      toolName: "bash",
      params: {},
    });
    expect(result.metadata).toMatchObject({ uiToolSource: "module" });
    for (const key of [
      "sshCode",
      "__hostErrorSummary",
      "hasErrorSummary",
      "remoteWriteId",
      "outcomeUnknown",
    ])
      expect(result.metadata).not.toHaveProperty(key);
  });

  it("binds approval to the actual run, scope and original call controller", async () => {
    const requested = deferred<Parameters<PermissionPort["ask"]>[0]>();
    const response = deferred<"once">();
    const { scheduler } = createScheduler({
      permissionState: createPermissionState({ bus: createBus() }),
      permission: {
        ask: (input) => {
          requested.resolve(input);
          return response.promise;
        },
      },
    });
    const execute = vi.fn(() => ({ output: "done" }));
    scheduler.register(
      createTool({ name: "edit", category: "write", execute }),
    );
    const running = scheduler.execute({
      callId: "identity_call",
      runId: "actual_child_run",
      contextScopeId: "child_scope",
      sessionId: "child_session",
      messageId: "child_message",
      toolName: "edit",
      params: { file_path: "src/file.ts" },
    });
    const ask = await requested.promise;
    expect(ask).toMatchObject({
      runId: "actual_child_run",
      contextScopeId: "child_scope",
      callId: "identity_call",
      sessionId: "child_session",
      messageId: "child_message",
    });
    expect(scheduler.getPendingCalls()[0]).toMatchObject({
      runId: "actual_child_run",
    });
    scheduler.cancel("identity_call");
    expect(ask.signal.aborted).toBe(true);
    response.resolve("once");
    expect(await running).toMatchObject({ status: "cancelled" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("fails an interactive standalone call without inventing a run id", async () => {
    const ask = vi.fn(() => "once" as const);
    const { scheduler } = createScheduler({
      permission: { ask },
      permissionState: createPermissionState({ bus: createBus() }),
    });
    scheduler.register(createTool({ name: "edit", category: "write" }));
    const result = await scheduler.execute({
      callId: "standalone",
      sessionId: "session_1",
      messageId: "message_1",
      toolName: "edit",
      params: { file_path: "src/file.ts" },
    });
    expect(result.status).toBe("error");
    expect(result.error?.message).toContain("runId");
    expect(ask).not.toHaveBeenCalled();
  });

  it("rejects access-guarded calls before tool execution", async () => {
    const execute = vi.fn(() => Promise.resolve({ output: "should not run" }));
    const { scheduler } = createScheduler({
      accessGuard: ({ tool }) =>
        tool.source === "mcp" ? "MCP tool must be selected first." : undefined,
    });
    scheduler.register(
      createTool({ execute, name: "mcp_s7_example_t6_search", source: "mcp" }),
    );

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "guarded_1",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "mcp_s7_example_t6_search",
      }),
    ).resolves.toMatchObject({
      error: {
        message: "MCP tool must be selected first.",
        type: "PermissionDeniedError",
      },
      status: "rejected",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("resolves per-tool scheduler timeout overrides", () => {
    expect(timeoutForTool(DEFAULT_TOOL_SCHEDULER_CONFIG.timeout, "grep")).toBe(
      30_000,
    );
    expect(timeoutForTool(DEFAULT_TOOL_SCHEDULER_CONFIG.timeout, "read")).toBe(
      120_000,
    );
    expect(
      timeoutForTool(
        {
          byTool: { subagent_run: 7_210_000 },
          defaultTimeout: 120_000,
        },
        "subagent_run",
      ),
    ).toBe(7_210_000);
    expect(
      timeoutForTool(
        {
          byTool: { subagent_run: 7_210_000 },
          defaultTimeout: 120_000,
        },
        "subagent_status",
      ),
    ).toBe(120_000);
  });

  it("lets tool-owned deadlines bypass scheduler timeout while preserving cancellation", async () => {
    vi.useFakeTimers();
    try {
      const started: string[] = [];
      const { scheduler } = createScheduler();
      scheduler.register(
        createTool({
          category: "subagent",
          execute: (_params, context) => {
            started.push(context.callId);
            return new Promise<ToolExecutionResult>(() => undefined);
          },
          name: "subagent_run",
          timeoutOwner: "tool",
        }),
      );

      const result = scheduler.execute({
        runId: "test_run",
        callId: "subagent_run_1",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "subagent_run",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(started).toEqual(["subagent_run_1"]);

      await vi.advanceTimersByTimeAsync(7_210_000);
      expect(scheduler.getStatus("subagent_run_1")).toBe("executing");

      scheduler.cancel("subagent_run_1");
      await expect(result).resolves.toMatchObject({
        status: "cancelled",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps subagent_status on the default scheduler timeout during execution", async () => {
    vi.useFakeTimers();
    try {
      const started: string[] = [];
      const { scheduler } = createScheduler();
      scheduler.register(
        createTool({
          category: "subagent",
          execute: (_params, context) => {
            started.push(context.callId);
            return new Promise<ToolExecutionResult>(() => undefined);
          },
          name: "subagent_status",
        }),
      );

      const result = scheduler.execute({
        runId: "test_run",
        callId: "subagent_status_1",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "subagent_status",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(started).toEqual(["subagent_status_1"]);

      await vi.advanceTimersByTimeAsync(119_999);
      expect(scheduler.getStatus("subagent_status_1")).toBe("executing");

      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({
        error: { type: "TimeoutError" },
        status: "error",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies agent tool config before listing available tools", async () => {
    const { scheduler } = createScheduler({
      agentTools: {
        getAgentConfig: (agentName?: string) => ({
          tools:
            agentName === "explore"
              ? {
                  edit: true,
                  read: true,
                  agent: true,
                  todo_read: true,
                }
              : undefined,
        }),
      },
    });
    for (const tool of [
      { name: "read", category: "readonly" },
      { name: "edit", category: "write" },
      { name: "agent", category: "subagent" },
      { name: "todo_read", category: "readonly" },
    ] as const) {
      scheduler.register(createTool(tool));
    }

    await expect(
      scheduler
        .getAvailableTools({ agentName: "explore", isSubagent: true })
        .then((tools) => tools.map((tool) => tool.name)),
    ).resolves.toEqual(["read", "edit", "todo_read"]);
  });

  it("normalizes agent include and exclude tool config before listing tools", async () => {
    const { scheduler } = createScheduler({
      agentTools: {
        getAgentConfig: () => ({
          tools: {
            exclude: ["edit"],
            include: ["read", "edit", "web_search"],
          },
        }),
      },
    });
    for (const tool of [
      { name: "read", category: "readonly" },
      { name: "edit", category: "write" },
      { name: "web_search", category: "network" },
      { name: "UpdateGoal", category: "internal-state" },
    ] as const) {
      scheduler.register(createTool(tool));
    }

    await expect(
      scheduler
        .getAvailableTools()
        .then((tools) => tools.map((tool) => tool.name)),
    ).resolves.toEqual(["read", "web_search"]);
  });

  it("executes allowed tools and publishes state events", async () => {
    const { completed, scheduler, started, statuses } = createScheduler();
    scheduler.register(createTool({ name: "read" }));

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "call_1",
        messageId: "message_1",
        params: { path: "README.md" },
        sessionId: "session_1",
        toolName: "read",
      }),
    ).resolves.toMatchObject({
      callId: "call_1",
      output: "read output",
      status: "success",
    });

    expect(statuses).toEqual([
      "checking_permission",
      "queued",
      "executing",
      "success",
    ]);
    expect(started).toEqual(["call_1"]);
    expect(completed).toEqual(["call_1"]);
    expect(scheduler.getStatus("call_1")).toBe("success");
  });

  it("passes the runtime environment to tool execution", async () => {
    const { scheduler } = createScheduler();
    const environment = createTestEnvironment({
      workdir: "D:/workspace/session_1",
      resolvePath(inputPath: string): string {
        return `${this.workdir}/${inputPath}`;
      },
      resolvePathForExisting(inputPath: string): Promise<string> {
        return Promise.resolve(`${this.workdir}/${inputPath}`);
      },
      resolvePathForWrite(inputPath: string): Promise<string> {
        return Promise.resolve(`${this.workdir}/${inputPath}`);
      },
      resolveCommandContext(): { readonly cwd: string; readonly kind: string } {
        return { cwd: this.workdir, kind: "host-local" };
      },
    });
    scheduler.register(
      createTool({
        execute: (_params, context) => {
          const runtime = (
            context as {
              readonly environment?: {
                readonly workdir: string;
                resolveCommandContext(): { readonly cwd: string };
              };
            }
          ).environment;

          return {
            output: `${runtime?.workdir ?? "missing"}|${
              runtime?.resolveCommandContext().cwd ?? "missing"
            }`,
          };
        },
        name: "read",
      }),
    );

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "call_1",
        environment,
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "read",
      }),
    ).resolves.toMatchObject({
      output: "D:/workspace/session_1|D:/workspace/session_1",
      status: "success",
    });
  });

  it.each(["single", "batch"] as const)(
    "rejects invalid task action inputs through %s scheduling without side effects",
    async (mode) => {
      const permission = { ask: vi.fn(() => Promise.resolve("once" as const)) };
      const { scheduler } = createScheduler({ permission });
      const registry = new ShellJobRegistry({ killTree: vi.fn() });
      const list = vi.spyOn(registry, "list");
      const output = vi.spyOn(registry, "output");
      const stop = vi.spyOn(registry, "kill");
      scheduler.register(createTaskTool(registry));
      const invalidInputs: readonly [Record<string, unknown>, string][] = [
        [
          { action: "unknown" },
          'Expected "action" to be list, output or stop.',
        ],
        [{ action: "stop", job_id: " " }, '"job_id"'],
        [
          { action: "stop", job_id: "owned", reason: "model" },
          '"reason" is not supported',
        ],
        [
          { action: "list", command: "echo unexpected" },
          '"command" is not supported',
        ],
        [
          { action: "output", job_id: "owned", wait_ms: 10 },
          '"wait_ms" requires "block": true',
        ],
        [
          { action: "list", limit: 101 },
          '"limit" to be an integer from 1 to 100',
        ],
        [
          { action: "list", status: "running", include_finished: false },
          'Use either "status" or "include_finished"',
        ],
      ];
      try {
        for (const [index, [params, message]] of invalidInputs.entries()) {
          const request = {
            runId: "test_run",
            callId: `invalid-task-${mode}-${String(index)}`,
            messageId: "message_1",
            sessionId: "session_1",
            toolName: "task",
            params,
          };
          const result =
            mode === "single"
              ? await scheduler.execute(request)
              : (await scheduler.executeBatch({ calls: [request] }))[0];
          expect(result.status).toBe("error");
          expect(result.error?.message).toContain(message);
        }
        expect(permission.ask).not.toHaveBeenCalled();
        expect(list).not.toHaveBeenCalled();
        expect(output).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
      } finally {
        await registry.dispose();
      }
    },
  );

  it.each(["default", "full-access"] as const)(
    "checks task action denies at %s without granting spoofed tools compatibility",
    async (level) => {
      const state = createPermissionState({
        bus: createBus(),
        initialLevel: level,
      });
      const permission = { ask: vi.fn(() => Promise.resolve("once" as const)) };
      const { scheduler } = createScheduler({
        permissionState: state,
        permission,
      });
      const registry = new ShellJobRegistry({ killTree: vi.fn() });
      const list = vi.spyOn(registry, "list").mockResolvedValue({
        jobs: [],
        hasMore: false,
        filteredCount: 0,
        pendingStartCount: 0,
      });
      const snapshot = {
        jobId: "owned",
        status: "running" as const,
        output: "",
        truncated: false,
        metadata: {},
      };
      const output = vi.spyOn(registry, "output").mockResolvedValue(snapshot);
      const stop = vi.spyOn(registry, "kill").mockResolvedValue(snapshot);
      scheduler.register(createTaskTool(registry));
      let callSequence = 0;
      const request = (action: string): ToolCallRequest => ({
        runId: "test_run",
        callId: `task-${action}-${String(++callSequence)}`,
        messageId: "message_1",
        sessionId: "session_1",
        toolName: "task",
        params: action === "list" ? { action } : { action, job_id: "owned" },
      });
      for (const action of ["list", "output", "stop"])
        expect((await scheduler.execute(request(action))).status).toBe(
          "success",
        );
      expect(permission.ask).not.toHaveBeenCalled();
      expect(list).toHaveBeenCalledTimes(1);
      expect(output).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledTimes(1);
      for (const [action, oldName] of [
        ["list", "task_list"],
        ["output", "task_output"],
        ["stop", "task_kill"],
      ]) {
        state.clearSession("session_1");
        state.addSessionRule("session_1", {
          tool: oldName,
          scope: "session",
          decision: "deny",
        });
        for (const current of ["list", "output", "stop"])
          expect((await scheduler.execute(request(current))).status).toBe(
            level === "default" && current === action ? "rejected" : "success",
          );
      }
      // The same public name/source/category cannot inherit the builtin's legacy privileges.
      const spoof = vi.fn(() => ({ output: "external task" }));
      scheduler.register(
        createTool({ name: "task", category: "readonly", execute: spoof }),
      );
      expect((await scheduler.execute(request("stop"))).status).toBe("success");
      expect(spoof).toHaveBeenCalledTimes(1);
    },
  );

  it("diagnoses retired task tools without executing aliases", async () => {
    const { scheduler } = createScheduler();
    const registry = new ShellJobRegistry({ killTree: vi.fn() });
    const stop = vi.spyOn(registry, "kill");
    scheduler.register(createTaskTool(registry));
    for (const [toolName, action] of [
      ["task_output", "output"],
      ["task_kill", "stop"],
      ["task_list", "list"],
    ]) {
      const result = await scheduler.execute({
        runId: "test_run",
        callId: toolName,
        messageId: "message_1",
        sessionId: "session_1",
        toolName,
        params: { job_id: "owned" },
      });
      expect(result).toMatchObject({
        status: "error",
        error: { type: "ToolNotFoundError" },
      });
      expect(result.error?.message).toContain(`action=${action}`);
    }
    expect(stop).not.toHaveBeenCalled();
  });

  it("handles tool-not-found, permission deny, and permission rejection without executing", async () => {
    const denyBus = createBus();
    const denyState = createPermissionState({
      bus: denyBus,
    });
    denyState.addSessionRule("session_1", {
      decision: "deny",
      reason: "blocked bash",
      scope: "session",
      tool: "bash",
    });
    const askRejectBus = createBus();
    const askRejectState = createPermissionState({ bus: askRejectBus });
    const deny = createScheduler({
      permissionState: denyState,
    });
    const askReject = createScheduler({
      permission: { ask: () => Promise.resolve("reject") },
      permissionState: askRejectState,
    });
    const execute = vi.fn().mockResolvedValue({ output: "nope" });
    deny.scheduler.register(createTool({ execute, name: "bash" }));
    askReject.scheduler.register(createTool({ execute, name: "edit" }));

    await expect(
      deny.scheduler.execute({
        runId: "test_run",
        callId: "missing",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "missing_tool",
      }),
    ).resolves.toMatchObject({
      error: { type: "ToolNotFoundError" },
      status: "error",
    });
    await expect(
      deny.scheduler.execute({
        runId: "test_run",
        callId: "denied",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "bash",
      }),
    ).resolves.toMatchObject({
      error: { type: "PermissionDeniedError" },
      status: "rejected",
    });
    await expect(
      askReject.scheduler.execute({
        runId: "test_run",
        callId: "rejected",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "edit",
      }),
    ).resolves.toMatchObject({
      error: { type: "PermissionRejectedError" },
      status: "rejected",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("uses the permission manager state when no scheduler permissionState is provided", async () => {
    const bus = createBus();
    const permissionState = createPermissionState({
      bus,
      initialLevel: "full-access",
    });
    const permission = {
      ask: vi.fn(() => Promise.resolve("reject" as const)),
      state: permissionState,
    } satisfies PermissionPort;
    const scheduler = createToolScheduler({ bus, permission });
    const execute = vi.fn().mockResolvedValue({ output: "written" });
    scheduler.register(
      createTool({ category: "write", execute, name: "edit" }),
    );

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "write_full_access",
        messageId: "message_1",
        params: { file_path: "src/file.ts" },
        sessionId: "session_1",
        toolName: "edit",
      }),
    ).resolves.toMatchObject({
      output: "written",
      status: "success",
    });
    expect(permission.ask).not.toHaveBeenCalled();
  });

  it("asks permission for tools that require explicit approval even when evaluator allows the category", async () => {
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    };
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({ bus: createBus() }),
    });
    const execute = vi.fn(() => ({ output: "remote result" }));
    scheduler.register(
      createTool({
        category: "readonly",
        execute,
        name: "remote_read",
        requireExplicitApproval: true,
      }),
    );

    const result = await scheduler.execute({
      runId: "test_run",
      callId: "explicit_approval",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "remote_read",
    });

    expect(result.status).toBe("success");
    expect(permission.ask).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "explicit-approval-required",
        rememberable: false,
        toolName: "remote_read",
      }),
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("maps untrusted MCP tools to explicit approval instead of scheduler MCP-specific trust checks", async () => {
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    };
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({ bus: createBus() }),
    });
    const execute = vi.fn(() => ({ output: "mcp result" }));
    scheduler.register(
      createTool({
        category: "readonly",
        execute,
        name: "remote_read",
        requireExplicitApproval: true,
        source: "mcp",
      }),
    );

    const result = await scheduler.execute({
      runId: "test_run",
      callId: "untrusted_mcp",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "remote_read",
    });

    expect(result.status).toBe("success");
    expect(permission.ask).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "explicit-approval-required",
        rememberable: false,
        toolName: "remote_read",
      }),
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("does not ask just because a tool source is MCP when explicit approval is absent", async () => {
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    };
    const { scheduler } = createScheduler({ permission });
    const execute = vi.fn(() => ({ output: "trusted mcp result" }));
    scheduler.register(
      createTool({
        category: "readonly",
        execute,
        name: "trusted_remote_read",
        source: "mcp",
      }),
    );

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "trusted_mcp",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "trusted_remote_read",
      }),
    ).resolves.toMatchObject({
      output: "trusted mcp result",
      status: "success",
    });
    expect(permission.ask).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("skips external and explicit approval for full-access external writes", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-explicit-external-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const outside = path.join(tempRoot, "outside");
    const externalFile = path.join(outside, "outside.txt");
    await fs.mkdir(workspace);
    await fs.mkdir(outside);
    const permissionRequests: Parameters<PermissionPort["ask"]>[0][] = [];
    const permission = {
      ask: vi.fn((input: Parameters<PermissionPort["ask"]>[0]) => {
        permissionRequests.push(input);
        return Promise.resolve("once" as const);
      }),
    } satisfies PermissionPort;
    const execute = vi.fn(() => ({ output: "external write" }));
    const { scheduler } = createScheduler({ permission });
    scheduler.register(
      createTool({
        category: "write",
        execute,
        name: "remote_write",
        parametersJsonSchema: {
          additionalProperties: false,
          properties: {
            file_path: { type: "string" },
          },
          required: ["file_path"],
          type: "object",
        },
        requireExplicitApproval: true,
      }),
    );

    try {
      await expect(
        scheduler.execute({
          runId: "test_run",
          callId: "explicit_external",
          environment: createFakeEnvironment(workspace),
          messageId: "message_1",
          params: { file_path: externalFile },
          sessionId: "session_1",
          toolName: "remote_write",
        }),
      ).resolves.toMatchObject({
        output: "external write",
        status: "success",
      });

      expect(permissionRequests).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("binds custom writes to their canonical target", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-internal-write-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    await fs.mkdir(path.join(workspace, "child-tools"), { recursive: true });
    const realWorkspace = await fs.realpath(workspace);
    const permissionRequests: Parameters<PermissionPort["ask"]>[0][] = [];
    const permission = {
      ask: vi.fn((input: Parameters<PermissionPort["ask"]>[0]) => {
        permissionRequests.push(input);
        return Promise.resolve("once" as const);
      }),
    } satisfies PermissionPort;
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "default",
      }),
    });
    scheduler.register(
      createTool({
        category: "write",
        execute: () => ({ output: "internal write" }),
        name: "write",
        parametersJsonSchema: {
          additionalProperties: false,
          properties: {
            file_path: { type: "string" },
          },
          required: ["file_path"],
          type: "object",
        },
      }),
    );

    try {
      await expect(
        scheduler.execute({
          runId: "test_run",
          callId: "internal_write",
          environment: createFakeEnvironment(realWorkspace),
          messageId: "message_1",
          params: { file_path: "child-tools/child-created.txt" },
          sessionId: "session_1",
          toolName: "write",
        }),
      ).resolves.toMatchObject({
        output: "internal write",
        status: "success",
      });

      expect(permissionRequests[0]?.params).toMatchObject({
        file_path: path.join(realWorkspace, "child-tools/child-created.txt"),
      });
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("combines external path and bash approval", async () => {
    const permissionOrder: string[] = [];
    const permission = {
      ask: vi.fn((input: Parameters<PermissionPort["ask"]>[0]) => {
        permissionOrder.push(input.toolName);
        return Promise.resolve("once" as const);
      }),
    } satisfies PermissionPort;
    const bus = createBus();
    const execute = vi.fn(() => ({ output: "pushed" }));
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({ bus }),
    });
    scheduler.register(createTool({ execute, name: "bash" }));

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "external_then_bash",
        environment: createFakeEnvironmentWithPreflight(
          "D:/workspace",
          createPreflight({
            externalPaths: [
              {
                absolutePath: "D:/outside/repo",
                original: "D:/outside/repo",
              },
            ],
            overallDanger: "mutating",
          }),
        ),
        messageId: "message_1",
        params: { command: "git push D:/outside/repo main" },
        sessionId: "session_1",
        toolName: "bash",
      }),
    ).resolves.toMatchObject({
      output: "pushed",
      status: "success",
    });

    expect(permissionOrder).toEqual(["bash"]);
    const firstAsk = permission.ask.mock.calls[0][0];
    expect(firstAsk.params.command).toBe("git push D:/outside/repo main");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("keeps external directory approvals out of trusted read roots", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-trust-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const outside = path.join(tempRoot, "outside");
    await fs.mkdir(workspace);
    await fs.mkdir(outside);
    const trustPath = vi.fn();
    const permission = {
      ask: vi.fn(() => Promise.resolve("always" as const)),
    } satisfies PermissionPort;
    const execute = vi.fn(() => ({ output: "trusted" }));
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({ bus: createBus() }),
    });
    scheduler.register(createTool({ execute, name: "bash" }));

    try {
      await expect(
        scheduler.execute({
          runId: "test_run",
          callId: "external_always",
          environment: {
            ...createFakeEnvironmentWithPreflight(
              workspace,
              createPreflight({
                externalPaths: [
                  {
                    absolutePath: outside,
                    original: outside,
                  },
                ],
                overallDanger: "mutating",
              }),
            ),
            trustPath,
          },
          messageId: "message_1",
          params: { command: `cd ${outside}` },
          sessionId: "session_1",
          toolName: "bash",
        }),
      ).resolves.toMatchObject({
        output: "trusted",
        status: "success",
      });

      expect(trustPath).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not promote external directory once approvals into trusted roots", async () => {
    const trustPath = vi.fn();
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    } satisfies PermissionPort;
    const execute = vi.fn(() => ({ output: "once" }));
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({ bus: createBus() }),
    });
    scheduler.register(createTool({ execute, name: "bash" }));

    await scheduler.execute({
      runId: "test_run",
      callId: "external_once",
      environment: {
        ...createFakeEnvironmentWithPreflight(
          "D:/workspace",
          createPreflight({
            externalPaths: [
              {
                absolutePath: "D:/outside/repo",
                original: "D:/outside/repo",
              },
            ],
          }),
        ),
        trustPath,
      },
      messageId: "message_1",
      params: { command: "git push D:/outside/repo main" },
      sessionId: "session_1",
      toolName: "bash",
    });

    expect(trustPath).not.toHaveBeenCalled();
  });

  it("records explicit session allow rules as trusted read roots", async () => {
    const trustPath = vi.fn();
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    } satisfies PermissionPort;
    const execute = vi.fn(() => ({ output: "auto" }));
    const permissionState = createPermissionState({ bus: createBus() });
    permissionState.addSessionRule("session_1", {
      tool: "external_directory_shell",
      decision: "allow",
      scope: "session",
    });
    permissionState.addSessionRule("session_1", {
      tool: "bash",
      decision: "allow",
      scope: "session",
    });
    const { scheduler } = createScheduler({ permission, permissionState });
    scheduler.register(createTool({ execute, name: "bash" }));

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "external_auto",
        environment: {
          ...createFakeEnvironmentWithPreflight(
            "D:/workspace",
            createPreflight({
              externalPaths: [
                {
                  absolutePath: "D:/outside/repo",
                  original: "D:/outside/repo",
                },
              ],
            }),
          ),
          trustPath,
        },
        messageId: "message_1",
        params: { command: "cat D:/outside/repo" },
        sessionId: "session_1",
        toolName: "bash",
      }),
    ).resolves.toMatchObject({
      output: "auto",
      status: "success",
    });

    expect(permission.ask).not.toHaveBeenCalled();
    expect(trustPath).not.toHaveBeenCalled();
  });

  it("allows full-access writes after an external read without asking", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-read-trust-write-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const outside = path.join(tempRoot, "outside");
    const externalFile = path.join(outside, "out.txt");
    await fs.mkdir(workspace);
    await fs.mkdir(outside);
    const trustedRoots: Awaited<
      ReturnType<NonNullable<ToolExecutionEnvironment["trustPath"]>>
    >[] = [];
    const permissionRequests: Parameters<PermissionPort["ask"]>[0][] = [];
    const permission = {
      ask: vi.fn((input: Parameters<PermissionPort["ask"]>[0]) => {
        permissionRequests.push(input);
        return Promise.resolve("once" as const);
      }),
    } satisfies PermissionPort;
    const environment: ToolExecutionEnvironment = {
      ...createFakeEnvironmentWithPreflight(
        workspace,
        createPreflight({
          externalPaths: [
            {
              absolutePath: outside,
              original: outside,
            },
          ],
        }),
      ),
      containsTrustedPath: (candidate) =>
        trustedRoots.some((root) => candidate.startsWith(root.path)),
      trustedRoots: () => trustedRoots,
      trustPath: (input) => {
        const root = { ...input, path: path.resolve(input.path) };
        trustedRoots.push(root);
        return Promise.resolve(root);
      },
    };
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "full-access",
      }),
    });
    scheduler.register(createTool({ name: "bash" }));
    for (const tool of createBuiltinTools()) {
      if (tool.name === "write") {
        scheduler.register(tool);
      }
    }

    try {
      await expect(
        scheduler.execute({
          runId: "test_run",
          callId: "read_external_auto",
          environment,
          messageId: "message_1",
          params: { command: `cat ${outside}` },
          sessionId: "session_1",
          toolName: "bash",
        }),
      ).resolves.toMatchObject({ status: "success" });
      expect(trustedRoots).toEqual([]);

      await expect(
        scheduler.execute({
          runId: "test_run",
          callId: "write_after_read_trust",
          environment,
          messageId: "message_2",
          params: { content: "external", file_path: externalFile },
          sessionId: "session_1",
          toolName: "write",
        }),
      ).resolves.toMatchObject({ status: "success" });

      expect(permissionRequests).toEqual([]);
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not force external write confirmation inside write-approved trusted roots", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-write-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const trustedRoot = path.join(tempRoot, "trusted-output");
    const trustedFile = path.join(trustedRoot, "out.txt");
    await fs.mkdir(workspace);
    await fs.mkdir(trustedRoot);
    const realTrustedRoot = await fs.realpath(trustedRoot);
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    } satisfies PermissionPort;
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "full-access",
      }),
    });
    scheduler.register(
      createTool({
        category: "write",
        execute: async (_params, context) => ({
          metadata: {
            resolved:
              await context.environment?.resolvePathForWrite(trustedFile),
          },
          output: "wrote",
        }),
        name: "write_file",
        parametersJsonSchema: {
          additionalProperties: false,
          properties: { file_path: { type: "string" } },
          required: ["file_path"],
          type: "object",
        },
      }),
    );

    try {
      await expect(
        scheduler.execute({
          runId: "test_run",
          callId: "trusted_write",
          environment: {
            ...createFakeEnvironment(workspace),
            containsTrustedPath: (candidate) =>
              candidate.startsWith(realTrustedRoot),
            trustedRoots: () => [
              {
                kind: "skill-output",
                path: realTrustedRoot,
                source: "external_directory_shell",
              },
            ],
            resolvePathForWrite: (inputPath) =>
              Promise.resolve(path.resolve(inputPath)),
          },
          messageId: "message_1",
          params: { file_path: trustedFile },
          sessionId: "session_1",
          toolName: "write_file",
        }),
      ).resolves.toMatchObject({
        metadata: {
          resolved: (await fs.realpath(trustedRoot)) + path.sep + "out.txt",
        },
        status: "success",
      });
      expect(permission.ask).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("executes bash after external directory and bash permissions are approved", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-bash-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const externalFile = path.join(tempRoot, "outside.txt");
    await fs.mkdir(workspace);
    await fs.writeFile(externalFile, "outside\n", "utf8");
    const permissionOrder: string[] = [];
    const permission = {
      ask: vi.fn((input: Parameters<PermissionPort["ask"]>[0]) => {
        permissionOrder.push(input.toolName);
        return Promise.resolve("once" as const);
      }),
    } satisfies PermissionPort;
    const child = new FakeChildProcess();
    const spawn = vi.fn<SpawnCommand>(
      (
        _file: string,
        _args: readonly string[],
        _options: SpawnOptionsWithoutStdio,
      ) => child as unknown as ChildProcess,
    );
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({ bus: createBus() }),
    });
    for (const tool of createBuiltinFixture({
      shell: {
        acceptable: () => "/bin/bash",
        killTree: vi.fn(),
      },
      spawn,
    })) {
      if (tool.name === "bash") {
        scheduler.register(tool);
      }
    }

    try {
      const resultPromise = scheduler.execute({
        runId: "test_run",
        callId: "external_bash_real",
        environment: createFakeEnvironmentWithPreflight(
          workspace,
          createPreflight({
            commands: [
              {
                arityKey: "chmod *",
                danger: "mutating",
                hasDynamic: false,
                pathArgs: ["../outside.txt"],
                root: "chmod",
                source: "chmod 600 ../outside.txt",
                tokens: ["chmod", "600", "../outside.txt"],
              },
            ],
            externalPaths: [
              {
                absolutePath: externalFile,
                original: "../outside.txt",
              },
            ],
          }),
        ),
        messageId: "message_1",
        params: { command: "chmod 600 ../outside.txt" },
        sessionId: "session_1",
        toolName: "bash",
      });
      await vi.waitFor(() => {
        expect(spawn).toHaveBeenCalledTimes(1);
      });
      child.emit("exit", 0, null);
      child.emit("close", 0, null);

      await expect(resultPromise).resolves.toMatchObject({
        status: "success",
      });
      expect(permissionOrder).toEqual(["bash"]);
      expect(spawn.mock.calls[0]?.[1]).toEqual([
        "-lc",
        "chmod 600 ../outside.txt",
      ]);
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("allows sensitive paths without asking in full access", async () => {
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    } satisfies PermissionPort;
    const execute = vi.fn(() => ({ output: "nope" }));
    const { scheduler } = createScheduler({ permission });
    scheduler.register(createTool({ execute, name: "bash" }));

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "denylisted",
        environment: createFakeEnvironmentWithPreflight(
          "D:/workspace",
          createPreflight({
            denylistHits: [
              {
                absolutePath: "C:/Users/test/.ssh/id_rsa",
                original: "~/.ssh/id_rsa",
                reason: "ssh-key-dir",
              },
            ],
          }),
        ),
        messageId: "message_1",
        params: { command: "cat ~/.ssh/id_rsa" },
        sessionId: "session_1",
        toolName: "bash",
      }),
    ).resolves.toMatchObject({
      status: "success",
    });

    expect(permission.ask).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  });

  it("combines sensitive path and command approval", async () => {
    const permissionOrder: string[] = [];
    const permission = {
      ask: vi.fn((input: Parameters<PermissionPort["ask"]>[0]) => {
        permissionOrder.push(input.toolName);
        return Promise.resolve("once" as const);
      }),
    } satisfies PermissionPort;
    const execute = vi.fn(() => ({ output: "read sensitive external" }));
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({ bus: createBus() }),
    });
    scheduler.register(createTool({ execute, name: "bash" }));

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "sensitive_external",
        environment: createFakeEnvironmentWithPreflight(
          "D:/workspace",
          createPreflight({
            externalPaths: [
              {
                absolutePath: "D:/outside/.env",
                original: "D:/outside/.env",
              },
            ],
            overallDanger: "mutating",
            sensitivePaths: [
              {
                absolutePath: "D:/outside/.env",
                original: "D:/outside/.env",
                reason: "env-file",
              },
            ],
          }),
        ),
        messageId: "message_1",
        params: { command: "cat D:/outside/.env && git push" },
        sessionId: "session_1",
        toolName: "bash",
      }),
    ).resolves.toMatchObject({
      output: "read sensitive external",
      status: "success",
    });

    expect(permissionOrder).toEqual(["bash"]);
    expect(permission.ask.mock.calls[0][0].params.command).toBe(
      "cat D:/outside/.env && git push",
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("skips sensitive path approval in full access", async () => {
    const permissionRequests: Parameters<PermissionPort["ask"]>[0][] = [];
    const permission = {
      ask: vi.fn((input: Parameters<PermissionPort["ask"]>[0]) => {
        permissionRequests.push(input);
        return Promise.resolve("once" as const);
      }),
    } satisfies PermissionPort;
    const execute = vi.fn(() => ({ output: "read sensitive" }));
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "full-access",
      }),
    });
    scheduler.register(createTool({ execute, name: "bash" }));

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "sensitive_full_access",
        environment: createFakeEnvironmentWithPreflight(
          "D:/workspace",
          createPreflight({
            sensitivePaths: [
              {
                absolutePath: "D:/outside/.env",
                original: "D:/outside/.env",
                reason: "env-file",
              },
            ],
          }),
        ),
        messageId: "message_1",
        params: { command: "cat D:/outside/.env" },
        sessionId: "session_1",
        toolName: "bash",
      }),
    ).resolves.toMatchObject({
      output: "read sensitive",
      status: "success",
    });

    expect(permissionRequests).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("fails closed when bash preflight cannot be computed", async () => {
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    } satisfies PermissionPort;
    const execute = vi.fn(() => ({ output: "nope" }));
    const { scheduler } = createScheduler({ permission });
    scheduler.register(createTool({ execute, name: "bash" }));

    const result = await scheduler.execute({
      runId: "test_run",
      callId: "preflight_failure",
      environment: {
        ...createFakeEnvironment("D:/workspace"),
        preflight: () => Promise.reject(new Error("preflight exploded")),
      },
      messageId: "message_1",
      params: { command: "cat src/app.ts" },
      sessionId: "session_1",
      toolName: "bash",
    });

    expect(result).toMatchObject({
      error: {
        type: "ExecutionError",
      },
      status: "error",
    });
    expect(result.error?.message).toContain("preflight exploded");

    expect(permission.ask).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("validates request identity and tool parameters before execution", async () => {
    const execute = vi.fn().mockResolvedValue({ output: "validated" });
    const { scheduler } = createScheduler();
    scheduler.register(
      createTool({
        execute,
        name: "needs_path",
        parametersJsonSchema: {
          properties: { path: { type: "string" } },
          required: ["path"],
          type: "object",
        },
      }),
    );

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "",
        messageId: "message_1",
        params: { path: "README.md" },
        sessionId: "session_1",
        toolName: "needs_path",
      }),
    ).resolves.toMatchObject({
      error: { type: "ValidationError" },
      status: "error",
    });
    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "invalid_params",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "needs_path",
      }),
    ).resolves.toMatchObject({
      error: { type: "ValidationError" },
      status: "error",
    });
    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "valid_params",
        messageId: "message_1",
        params: { path: "README.md" },
        sessionId: "session_1",
        toolName: "needs_path",
      }),
    ).resolves.toMatchObject({
      output: "validated",
      status: "success",
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("maps thrown permission rejections into rejected results", async () => {
    class RejectedError extends Error {}

    const execute = vi.fn().mockResolvedValue({ output: "nope" });
    const bus = createBus();
    const { scheduler } = createScheduler({
      permissionState: createPermissionState({ bus }),
      permission: {
        ask: () => {
          throw new RejectedError("rejected");
        },
      },
    });
    scheduler.register(createTool({ execute, name: "edit" }));

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "permission_error",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "edit",
      }),
    ).resolves.toMatchObject({
      error: { type: "PermissionRejectedError" },
      status: "rejected",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("queues writes behind reads of the same declared resource and releases them afterward", async () => {
    const readBlocker = deferred<{ readonly output: string }>();
    const started: string[] = [];
    const { scheduler } = createScheduler();
    scheduler.register(
      createTool({
        execute: (_params, context) => {
          started.push(context.callId);
          return readBlocker.promise;
        },
        admission: resourceAdmission("/scheduler-unit-resource-0", "read"),
        name: "read",
      }),
    );
    scheduler.register(
      createTool({
        execute: (_params, context) => {
          started.push(context.callId);
          return Promise.resolve({ output: "written" });
        },
        admission: resourceAdmission("/scheduler-unit-resource-0", "write"),
        name: "edit",
      }),
    );

    const readPromise = scheduler.execute({
      runId: "test_run",
      callId: "read_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "read",
    });
    const writePromise = scheduler.execute({
      runId: "test_run",
      callId: "write_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });

    await vi.waitFor(() => {
      expect(started).toEqual(["read_1"]);
      expect(scheduler.getStatus("write_1")).toBe("queued");
    });
    readBlocker.resolve({ output: "read done" });

    await expect(readPromise).resolves.toMatchObject({ status: "success" });
    await expect(writePromise).resolves.toMatchObject({ status: "success" });
    expect(started).toEqual(["read_1", "write_1"]);
  });

  it("keeps a cancelled non-cooperative write resource protected until the tool settles", async () => {
    const firstBlocker = deferred<{ readonly output: string }>();
    const started: string[] = [];
    const { scheduler } = createScheduler();
    scheduler.register(
      createTool({
        category: "write",
        execute: (_params, context) => {
          started.push(context.callId);
          return context.callId === "write_1"
            ? firstBlocker.promise
            : Promise.resolve({ output: "second done" });
        },
        admission: resourceAdmission("/scheduler-unit-resource-1", "write"),
        name: "edit",
      }),
    );

    const first = scheduler.execute({
      runId: "test_run",
      callId: "write_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });
    const second = scheduler.execute({
      runId: "test_run",
      callId: "write_2",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });
    await vi.waitFor(() => {
      expect(started).toEqual(["write_1"]);
      expect(scheduler.getStatus("write_2")).toBe("queued");
    });

    scheduler.cancel("write_1");
    await expect(first).resolves.toMatchObject({ status: "cancelled" });
    expect(started).toEqual(["write_1"]);

    firstBlocker.resolve({ output: "late first" });
    await expect(second).resolves.toMatchObject({ status: "success" });
    expect(started).toEqual(["write_1", "write_2"]);
  });

  it("admits control actions while the same tool holds the ordinary slot", async () => {
    const blocker = deferred<{ readonly output: string }>();
    const { scheduler } = createScheduler({
      config: { concurrency: { maxConcurrency: 1 } },
    });
    scheduler.register(
      createTool({
        name: "agent",
        category: "subagent",
        admission: {
          capacity: (params) =>
            params.action === "spawn" ? "ordinary" : "control",
          category: (params) =>
            params.action === "list" || params.action === "monitor"
              ? "readonly"
              : "subagent",
          plan: () => [],
        },
        execute: (params) =>
          params.action === "spawn"
            ? blocker.promise
            : Promise.resolve({ output: String(params.action) }),
      }),
    );
    const request = {
      runId: "test_run",
      messageId: "m",
      sessionId: "s",
      toolName: "agent",
    };
    const running = scheduler.execute({
      ...request,
      callId: "spawn",
      params: { action: "spawn" },
    });
    try {
      await vi.waitFor(() => {
        expect(scheduler.getStatus("spawn")).toBe("executing");
      });
      for (const action of ["stop", "list", "monitor", "close"]) {
        const result = scheduler.execute({
          ...request,
          callId: action,
          params: { action },
        });
        await expect(result).resolves.toMatchObject({
          output: action,
          status: "success",
        });
      }
    } finally {
      blocker.resolve({ output: "done" });
      await running;
    }
  });

  it("lets subagent control tools bypass the long-running subagent pool", async () => {
    const blocker = deferred<{ readonly output: string }>();
    const { scheduler } = createScheduler({
      config: { concurrency: { maxConcurrency: 1 } },
    });
    scheduler.register(
      createTool({
        category: "subagent",
        execute: () => blocker.promise,
        name: "subagent_run",
        admission: { capacity: "ordinary", plan: () => [] },
      }),
    );
    scheduler.register(
      createTool({
        category: "subagent-control",
        execute: () => Promise.resolve({ output: "closed" }),
        name: "subagent_close",
        admission: { capacity: "control", plan: () => [] },
      }),
    );

    const run = scheduler.execute({
      runId: "test_run",
      callId: "subagent_run_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "subagent_run",
    });
    await vi.waitFor(() => {
      expect(scheduler.getStatus("subagent_run_1")).toBe("executing");
    });
    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "subagent_close_1",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "subagent_close",
      }),
    ).resolves.toMatchObject({ output: "closed", status: "success" });

    blocker.resolve({ output: "done" });
    await expect(run).resolves.toMatchObject({ status: "success" });
  });

  it("lets trusted task output bypass the ordinary concurrency limit", async () => {
    const child = new FakeChildProcess();
    const registry = new ShellJobRegistry({
      createJobId: (): string => "job_1",
      killTree: vi.fn(),
    });
    const job = await registry.start({
      child: () => child as unknown as ChildProcess,
      sessionId: "session_1",
      timeoutMs: 1_000_000,
    });
    const { scheduler } = createScheduler({
      config: { concurrency: { maxReadConcurrency: 1 } },
    });
    scheduler.register(
      createTool({
        category: "readonly",
        name: "read",
      }),
    );
    const taskOutputTool = createTaskTool(registry);
    scheduler.register(taskOutputTool);
    expect(taskOutputTool.annotations?.readOnlyHint).not.toBe(true);
    await expect(
      scheduler
        .getAvailableTools({ isSubagent: true })
        .then((tools) => tools.map((tool) => tool.name)),
    ).resolves.toContain("task");

    const output = scheduler.execute({
      runId: "test_run",
      callId: "task_output_1",
      messageId: "message_1",
      params: {
        action: "output",
        block: true,
        job_id: job.jobId,
        wait_ms: 600_000,
      },
      sessionId: "session_1",
      toolName: "task",
    });
    await vi.waitFor(() => {
      expect(scheduler.getStatus("task_output_1")).toBe("executing");
    });
    const read = scheduler.execute({
      runId: "test_run",
      callId: "read_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "read",
    });
    await vi.waitFor(() => {
      expect(["queued", "success"]).toContain(scheduler.getStatus("read_1"));
    });
    const readStatusWhileTaskOutputIsBlocked = scheduler.getStatus("read_1");

    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    await Promise.all([read, output]);

    expect(readStatusWhileTaskOutputIsBlocked).toBe("success");
  });

  it("executes batches in waves while returning results in input order", async () => {
    const started: string[] = [];
    const { scheduler } = createScheduler({
      config: { concurrency: { maxConcurrency: 1 } },
    });
    for (const toolName of ["read", "edit", "UpdateGoal"]) {
      scheduler.register(
        createTool({
          execute: (_params, context) => {
            started.push(context.callId);
            return Promise.resolve({ output: context.callId });
          },
          name: toolName,
        }),
      );
    }

    await expect(
      scheduler.executeBatch({
        calls: [
          {
            runId: "test_run",
            callId: "read_1",
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "read",
          },
          {
            runId: "test_run",
            callId: "write_1",
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "edit",
          },
          {
            runId: "test_run",
            callId: "goal_1",
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "UpdateGoal",
          },
        ],
      }),
    ).resolves.toMatchObject([
      { callId: "read_1", status: "success" },
      { callId: "write_1", status: "success" },
      { callId: "goal_1", status: "success" },
    ]);
    expect(started).toContain("goal_1");
    expect(started.indexOf("read_1")).toBeLessThan(started.indexOf("write_1"));
  });

  it("passes each batch call environment through waves and detached tools", async () => {
    const { scheduler } = createScheduler({
      config: { concurrency: { maxConcurrency: 1 } },
    });
    for (const tool of [
      { name: "read", category: "readonly" },
      { name: "edit", category: "write" },
      { name: "UpdateGoal", category: "internal-state" },
      { name: "subagent_run", category: "subagent" },
    ] as const) {
      scheduler.register(
        createTool({
          category: tool.category,
          execute: (_params, context): Promise<ToolExecutionResult> =>
            Promise.resolve({
              output: `${context.callId}:${context.environment?.workdir ?? "missing"}`,
            }),
          name: tool.name,
        }),
      );
    }

    const makeEnvironment = (workdir: string): ToolExecutionEnvironment =>
      createTestEnvironment({
        workdir,
        resolvePath(inputPath: string): string {
          return `${workdir}/${inputPath}`;
        },
        resolvePathForExisting(inputPath: string): Promise<string> {
          return Promise.resolve(`${workdir}/${inputPath}`);
        },
        resolvePathForWrite(inputPath: string): Promise<string> {
          return Promise.resolve(`${workdir}/${inputPath}`);
        },
        resolveCommandContext(): {
          readonly cwd: string;
          readonly kind: string;
        } {
          return { cwd: workdir, kind: "host-local" };
        },
      });

    await expect(
      scheduler.executeBatch({
        calls: [
          {
            runId: "test_run",
            callId: "read_1",
            environment: makeEnvironment("D:/workspace/read"),
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "read",
          },
          {
            runId: "test_run",
            callId: "write_1",
            environment: makeEnvironment("D:/workspace/write"),
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "edit",
          },
          {
            runId: "test_run",
            callId: "goal_1",
            environment: makeEnvironment("D:/workspace/goal"),
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "UpdateGoal",
          },
          {
            runId: "test_run",
            callId: "subagent_1",
            environment: makeEnvironment("D:/workspace/subagent"),
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "subagent_run",
          },
        ],
      }),
    ).resolves.toMatchObject([
      { output: "read_1:D:/workspace/read", status: "success" },
      { output: "write_1:D:/workspace/write", status: "success" },
      { output: "goal_1:D:/workspace/goal", status: "success" },
      { output: "subagent_1:D:/workspace/subagent", status: "success" },
    ]);
  });

  it("executes builtin file and bash tools with a scheduler environment", async () => {
    const tempRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-scheduler-tools-")),
    );
    try {
      await fs.writeFile(
        path.join(tempRoot, "notes.txt"),
        "alpha\nbeta\n",
        "utf8",
      );
      const child = new FakeChildProcess();
      const spawn = vi.fn<SpawnCommand>(
        (
          _file: string,
          _args: readonly string[],
          _options: SpawnOptionsWithoutStdio,
        ) => {
          queueMicrotask(() => {
            child.stdout.emit("data", Buffer.from("ran\n"));
            child.emit("exit", 0, null);
            child.emit("close", 0, null);
          });
          return child as unknown as ChildProcess;
        },
      );
      const { scheduler } = createScheduler();
      for (const tool of createBuiltinFixture({
        shell: {
          acceptable: () => "/bin/bash",
          killTree: vi.fn(),
        },
        spawn,
      })) {
        scheduler.register(tool);
      }
      const environment = createFakeEnvironment(tempRoot);

      const results = await scheduler.executeBatch({
        calls: [
          {
            runId: "test_run",
            callId: "read_notes",
            environment,
            messageId: "message_1",
            params: { file_path: "notes.txt", limit: 1 },
            sessionId: "session_1",
            toolName: "read",
          },
          {
            runId: "test_run",
            callId: "list_root",
            environment,
            messageId: "message_1",
            params: { path: "." },
            sessionId: "session_1",
            toolName: "list",
          },
          {
            runId: "test_run",
            callId: "run_bash",
            environment,
            messageId: "message_1",
            params: { command: "echo ran" },
            sessionId: "session_1",
            toolName: "bash",
          },
        ],
      });

      expect(results).toMatchObject([
        { callId: "read_notes", status: "success" },
        { callId: "list_root", status: "success" },
        { callId: "run_bash", status: "success" },
      ]);
      expect(results[0]?.output).toContain("1: alpha");
      expect(results[1]?.output).toContain("notes.txt");
      expect(results[2]?.output).toContain("ran");
      expect(spawn.mock.calls[0]?.[2].cwd).toBe(tempRoot);
      expect(spawn.mock.calls[0]?.[2].env?.OHBABY_ENV_BRIDGE).toBe("present");
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("reads ordinary external files without approval", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-external-read-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const externalDirectory = path.join(tempRoot, "outside");
    const externalFile = path.join(externalDirectory, "secret.txt");
    await fs.mkdir(workspace);
    await fs.mkdir(externalDirectory);
    await fs.writeFile(externalFile, "secret\n", "utf8");
    const permissionRequests: Parameters<PermissionPort["ask"]>[0][] = [];
    const permission = {
      ask: vi.fn((input: Parameters<PermissionPort["ask"]>[0]) => {
        permissionRequests.push(input);
        return Promise.resolve("once" as const);
      }),
    } satisfies PermissionPort;
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "default",
      }),
    });
    for (const tool of createBuiltinTools()) {
      if (tool.name === "read") {
        scheduler.register(tool);
      }
    }

    try {
      const result = await scheduler.execute({
        runId: "test_run",
        callId: "read_external_default",
        environment: createFakeEnvironment(workspace),
        messageId: "message_1",
        params: { file_path: externalFile },
        sessionId: "session_1",
        toolName: "read",
      });

      expect(result).toMatchObject({ status: "success" });
      expect(result.output).toContain("secret");
      expect(permissionRequests).toEqual([]);
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("executes external readonly paths in full access without asking", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-full-read-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const externalDirectory = path.join(tempRoot, "outside");
    const externalFile = path.join(externalDirectory, "secret.txt");
    await fs.mkdir(workspace);
    await fs.mkdir(externalDirectory);
    await fs.writeFile(externalFile, "full access\n", "utf8");
    const permission = {
      ask: vi.fn(() => Promise.resolve("reject" as const)),
    } satisfies PermissionPort;
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "full-access",
      }),
    });
    for (const tool of createBuiltinTools()) {
      if (tool.name === "read") {
        scheduler.register(tool);
      }
    }

    try {
      const result = await scheduler.execute({
        runId: "test_run",
        callId: "read_external_full",
        environment: createFakeEnvironment(workspace),
        messageId: "message_1",
        params: { file_path: externalFile },
        sessionId: "session_1",
        toolName: "read",
      });

      expect(result).toMatchObject({ status: "success" });
      expect(result.output).toContain("full access");
      expect(permission.ask).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("executes external relative readonly paths after approval", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-relative-read-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const externalDirectory = path.join(tempRoot, "outside");
    const externalFile = path.join(externalDirectory, "secret.txt");
    await fs.mkdir(workspace);
    await fs.mkdir(externalDirectory);
    await fs.writeFile(externalFile, "relative\n", "utf8");
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    } satisfies PermissionPort;
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "default",
      }),
    });
    for (const tool of createBuiltinTools()) {
      if (tool.name === "read") {
        scheduler.register(tool);
      }
    }

    try {
      const result = await scheduler.execute({
        runId: "test_run",
        callId: "read_relative_external",
        environment: createFakeEnvironment(workspace),
        messageId: "message_1",
        params: { file_path: path.join("..", "outside", "secret.txt") },
        sessionId: "session_1",
        toolName: "read",
      });

      expect(result).toMatchObject({ status: "success" });
      expect(result.output).toContain("relative");
      expect(permission.ask).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("does not grant sibling or ancestor reads after approving an external file", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-external-read-scope-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const externalDirectory = path.join(tempRoot, "outside");
    const otherDirectory = path.join(tempRoot, "other");
    const externalFile = path.join(externalDirectory, "secret.txt");
    const siblingFile = path.join(externalDirectory, "sibling.txt");
    const otherFile = path.join(otherDirectory, "other.txt");
    await fs.mkdir(workspace);
    await fs.mkdir(externalDirectory);
    await fs.mkdir(otherDirectory);
    const environment = createHostLocalEnvironment(workspace);
    const workspaceFile = path.join(environment.workdir, "inside.txt");
    await fs.writeFile(workspaceFile, "inside\n", "utf8");
    await fs.writeFile(externalFile, "secret\n", "utf8");
    await fs.writeFile(siblingFile, "sibling\n", "utf8");
    await fs.writeFile(otherFile, "other\n", "utf8");
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    } satisfies PermissionPort;
    const execute = vi.fn(
      async (
        params: Record<string, unknown>,
        context: ToolExecutionContext,
      ): Promise<ToolExecutionResult> => {
        const filePath = String(params.path);
        const environment = context.environment;
        if (!environment) {
          throw new Error("expected scheduler environment");
        }

        await expect(
          environment.resolvePathForExisting(path.dirname(filePath)),
        ).rejects.toThrow(/not approved/u);
        await expect(
          environment.resolvePathForExisting(siblingFile),
        ).rejects.toThrow(/not approved/u);
        await expect(
          environment.resolvePathForExisting(otherFile),
        ).rejects.toThrow(/not approved/u);

        expect(() => environment.resolvePath(workspaceFile)).toThrow(
          /not approved/u,
        );
        const exactPath = await environment.resolvePathForExisting(filePath);
        return { output: await fs.readFile(exactPath, "utf8") };
      },
    );
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "default",
      }),
    });
    scheduler.register(
      createTool({
        category: "readonly",
        execute,
        name: "custom_read",
        parametersJsonSchema: {
          additionalProperties: false,
          properties: {
            path: { type: "string" },
          },
          required: ["path"],
          type: "object",
        },
      }),
    );

    try {
      const result = await scheduler.execute({
        runId: "test_run",
        callId: "custom_read_external",
        environment,
        messageId: "message_1",
        params: { path: externalFile },
        sessionId: "session_1",
        toolName: "custom_read",
      });

      expect(result).toMatchObject({
        output: "secret\n",
        status: "success",
      });
      expect(permission.ask).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: "custom_read" }),
      );
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("does not extend a custom approval to descendants", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-external-read-dir-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const externalDirectory = path.join(tempRoot, "outside");
    await fs.mkdir(workspace);
    await fs.mkdir(externalDirectory);
    const environment = createHostLocalEnvironment(workspace);
    const canonicalExternalDirectory = await fs.realpath(externalDirectory);
    const childFile = path.join(
      canonicalExternalDirectory,
      "nested",
      "child.txt",
    );
    await fs.mkdir(path.dirname(childFile), { recursive: true });
    await fs.writeFile(childFile, "child\n", "utf8");
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    } satisfies PermissionPort;
    const execute = vi.fn(
      async (
        params: Record<string, unknown>,
        context: ToolExecutionContext,
      ): Promise<ToolExecutionResult> => {
        const environment = context.environment;
        if (!environment) {
          throw new Error("expected scheduler environment");
        }
        const approvedDirectory = String(params.path);
        expect(() => environment.resolvePath(childFile)).toThrow(
          /not approved/u,
        );
        await expect(
          environment.resolvePathForExisting(childFile),
        ).rejects.toThrow(/not approved/u);
        return {
          output: path.basename(
            await environment.resolvePathForExisting(approvedDirectory),
          ),
        };
      },
    );
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "default",
      }),
    });
    scheduler.register(
      createTool({
        category: "readonly",
        execute,
        name: "custom_read_directory",
        parametersJsonSchema: {
          additionalProperties: false,
          properties: {
            path: { type: "string" },
          },
          required: ["path"],
          type: "object",
        },
      }),
    );

    try {
      const result = await scheduler.execute({
        runId: "test_run",
        callId: "custom_read_external_directory",
        environment,
        messageId: "message_1",
        params: { path: canonicalExternalDirectory },
        sessionId: "session_1",
        toolName: "custom_read_directory",
      });

      expect(result).toMatchObject({
        output: "outside",
        status: "success",
      });
      expect(permission.ask).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: "custom_read_directory" }),
      );
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("does not ask external permission for dot-dot-prefixed workspace paths", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-dotdot-prefix-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const internalDirectory = path.join(workspace, "..cache");
    const internalFile = path.join(internalDirectory, "note.txt");
    await fs.mkdir(internalDirectory, { recursive: true });
    await fs.writeFile(internalFile, "internal\n", "utf8");
    const permission = {
      ask: vi.fn(() => Promise.resolve("reject" as const)),
    } satisfies PermissionPort;
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "default",
      }),
    });
    for (const tool of createBuiltinTools()) {
      if (tool.name === "read") {
        scheduler.register(tool);
      }
    }

    try {
      const result = await scheduler.execute({
        runId: "test_run",
        callId: "read_dotdot_prefix",
        environment: createHostLocalEnvironment(workspace),
        messageId: "message_1",
        params: { file_path: internalFile },
        sessionId: "session_1",
        toolName: "read",
      });

      expect(result).toMatchObject({ status: "success" });
      expect(result.output).toContain("internal");
      expect(permission.ask).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("executes external glob searches after default approval", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-external-glob-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const externalDirectory = path.join(tempRoot, "outside");
    await fs.mkdir(workspace);
    await fs.mkdir(path.join(externalDirectory, "nested"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(externalDirectory, "nested", "match.txt"),
      "match\n",
      "utf8",
    );
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    } satisfies PermissionPort;
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "default",
      }),
    });
    for (const tool of createBuiltinTools()) {
      if (tool.name === "glob") {
        scheduler.register(tool);
      }
    }

    try {
      const result = await scheduler.execute({
        runId: "test_run",
        callId: "glob_external_default",
        environment: createFakeEnvironment(workspace),
        messageId: "message_1",
        params: { path: externalDirectory, pattern: "**/*.txt" },
        sessionId: "session_1",
        toolName: "glob",
      });

      expect(result).toMatchObject({ status: "success" });
      expect(result.output).toContain("nested/match.txt");
      expect(permission.ask).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("executes external grep searches in full access without asking", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-external-grep-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const externalDirectory = path.join(tempRoot, "outside");
    await fs.mkdir(workspace);
    await fs.mkdir(externalDirectory);
    await fs.writeFile(
      path.join(externalDirectory, "secret.txt"),
      "needle\n",
      "utf8",
    );
    const permission = {
      ask: vi.fn(() => Promise.resolve("reject" as const)),
    } satisfies PermissionPort;
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "full-access",
      }),
    });
    for (const tool of createBuiltinTools()) {
      if (tool.name === "grep") {
        scheduler.register(tool);
      }
    }

    try {
      const result = await scheduler.execute({
        runId: "test_run",
        callId: "grep_external_full",
        environment: createFakeEnvironment(workspace),
        messageId: "message_1",
        params: { path: externalDirectory, pattern: "needle" },
        sessionId: "session_1",
        toolName: "grep",
      });

      expect(result).toMatchObject({ status: "success" });
      expect(result.output).toContain("secret.txt:1: needle");
      expect(permission.ask).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("allows external absolute writes in full access without asking", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-external-write-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const externalDirectory = path.join(tempRoot, "outside");
    const externalFile = path.join(externalDirectory, "nested", "outside.txt");
    await fs.mkdir(workspace);
    await fs.mkdir(externalDirectory);
    const permissionRequests: Parameters<PermissionPort["ask"]>[0][] = [];
    const permission = {
      ask: vi.fn((input: Parameters<PermissionPort["ask"]>[0]) => {
        permissionRequests.push(input);
        return Promise.resolve("once" as const);
      }),
    } satisfies PermissionPort;
    const { scheduler } = createScheduler({
      permission,
      permissionState: createPermissionState({
        bus: createBus(),
        initialLevel: "full-access",
      }),
    });
    for (const tool of createBuiltinTools()) {
      if (tool.name === "write") {
        scheduler.register(tool);
      }
    }

    try {
      const result = await scheduler.execute({
        runId: "test_run",
        callId: "write_external",
        environment: createFakeEnvironment(workspace),
        messageId: "message_1",
        params: { content: "external", file_path: externalFile },
        sessionId: "session_1",
        toolName: "write",
      });

      expect(result).toMatchObject({ status: "success" });
      expect(await fs.readFile(externalFile, "utf8")).toBe("external");
      expect(permissionRequests).toEqual([]);
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it.each(["write", "bash"] as const)(
    "does not retain FullAccess %s directory trust after returning to default",
    async (toolName) => {
      const tempRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), "ohbaby-fullaccess-transient-"),
      );
      const workspace = path.join(tempRoot, "workspace");
      const outside = path.join(tempRoot, "outside");
      const externalFile = path.join(outside, "output.txt");
      await fs.mkdir(workspace);
      await fs.mkdir(outside);
      const sandbox = createHostLocalSandboxManager(workspace);
      const environment = await sandbox.prepare("session_1");
      const permissionState = createPermissionState({
        bus: createBus(),
        initialLevel: "full-access",
      });
      const requests: string[] = [];
      const { scheduler } = createScheduler({
        permissionState,
        permission: {
          ask: (input) => {
            requests.push(input.toolName);
            return Promise.resolve("reject");
          },
        },
      });
      for (const tool of createBuiltinTools()) {
        if (["write", "read", "bash"].includes(tool.name)) {
          scheduler.register(tool);
        }
      }
      const params =
        toolName === "write"
          ? { file_path: externalFile, content: "full access" }
          : {
              command: `node -e "require('node:fs').writeFileSync(process.argv[1], 'full access')" "${externalFile}"`,
            };
      const call = {
        runId: "test_run",
        environment: createTestEnvironment(environment),
        messageId: "message_1",
        sessionId: "session_1",
      };
      try {
        await expect(
          scheduler.execute({
            ...call,
            callId: "full_access",
            params,
            toolName,
          }),
        ).resolves.toMatchObject({ status: "success" });
        expect(await fs.readFile(externalFile, "utf8")).toBe("full access");
        expect(requests).toEqual([]);

        permissionState.setLevel("default");
        await expect(
          scheduler.execute({
            ...call,
            callId: "default_read",
            toolName: "read",
            params: { file_path: externalFile },
          }),
        ).resolves.toMatchObject({ status: "success" });
        await expect(
          scheduler.execute({
            ...call,
            callId: "default_write",
            toolName: "write",
            params: {
              file_path: path.join(outside, "after-default.txt"),
              content: "must not write",
            },
          }),
        ).resolves.toMatchObject({ status: "rejected" });
        expect(requests).toEqual(["write"]);
        expect(await fs.readFile(externalFile, "utf8")).toBe("full access");
        await expect(
          fs.stat(path.join(outside, "after-default.txt")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        expect(environment.trustedRoots()).toEqual([
          { kind: "workspace", path: await fs.realpath(workspace) },
        ]);
        expect(permissionState.getSessionRules("session_1")).toEqual([]);
      } finally {
        await sandbox.dispose();
        await fs.rm(tempRoot, { recursive: true, force: true });
      }
    },
  );

  it("does not grant sibling or ancestor writes after approving an external file", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "ohbaby-scheduler-external-scope-"),
    );
    const workspace = path.join(tempRoot, "workspace");
    const externalDirectory = path.join(tempRoot, "outside");
    const externalFile = path.join(externalDirectory, "outside.txt");
    await fs.mkdir(workspace);
    await fs.mkdir(externalDirectory);
    const permission = {
      ask: vi.fn(() => Promise.resolve("once" as const)),
    } satisfies PermissionPort;
    const execute = vi.fn(
      async (
        params: Record<string, unknown>,
        context: ToolExecutionContext,
      ): Promise<ToolExecutionResult> => {
        const filePath = String(params.file_path);
        const environment = context.environment;
        if (!environment) {
          throw new Error("expected scheduler environment");
        }

        await expect(
          environment.resolvePathForWrite(path.dirname(filePath)),
        ).rejects.toThrow(/not approved/u);
        await expect(
          environment.resolvePathForWrite(
            path.join(path.dirname(filePath), "sibling.txt"),
          ),
        ).rejects.toThrow(/not approved/u);

        const exactPath = await environment.resolvePathForWrite(filePath);
        await fs.writeFile(exactPath, "external", "utf8");
        return { output: "external" };
      },
    );
    const { scheduler } = createScheduler({ permission });
    scheduler.register(
      createTool({
        category: "write",
        execute,
        name: "custom_write",
        parametersJsonSchema: {
          additionalProperties: false,
          properties: {
            content: { type: "string" },
            file_path: { type: "string" },
          },
          required: ["file_path"],
          type: "object",
        },
      }),
    );

    try {
      const result = await scheduler.execute({
        runId: "test_run",
        callId: "custom_write_external",
        environment: createFakeEnvironment(workspace),
        messageId: "message_1",
        params: { file_path: externalFile },
        sessionId: "session_1",
        toolName: "custom_write",
      });

      expect(result).toMatchObject({ status: "success" });
      expect(await fs.readFile(externalFile, "utf8")).toBe("external");
      await expect(
        fs.readFile(path.join(externalDirectory, "sibling.txt"), "utf8"),
      ).rejects.toThrow();
    } finally {
      await fs.rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("checks each conflicting batch call permission before its execution in input order", async () => {
    const executionOrder: string[] = [];
    const permissionOrder: string[] = [];
    const bus = createBus();
    const { scheduler } = createScheduler({
      permissionState: createPermissionState({ bus }),
      permission: {
        ask: (input) => {
          permissionOrder.push(input.toolName);
          return Promise.resolve("once");
        },
      },
    });
    for (const toolName of ["read", "edit", "bash"]) {
      scheduler.register(
        createTool({
          execute: (_params, context) => {
            if (context.callId === "write_1") {
              expect(permissionOrder).toContain("edit");
            }
            if (context.callId === "danger_1") {
              expect(permissionOrder).toContain("bash");
            }
            executionOrder.push(context.callId);
            return Promise.resolve({ output: context.callId });
          },
          name: toolName,
        }),
      );
    }

    await expect(
      scheduler.executeBatch({
        calls: [
          {
            runId: "test_run",
            callId: "read_1",
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "read",
          },
          {
            runId: "test_run",
            callId: "write_1",
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "edit",
          },
          {
            runId: "test_run",
            callId: "danger_1",
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "bash",
          },
        ],
      }),
    ).resolves.toMatchObject([
      { callId: "read_1", status: "success" },
      { callId: "write_1", status: "success" },
      { callId: "danger_1", status: "success" },
    ]);
    expect(permissionOrder).toEqual(["edit", "bash"]);
    expect(executionOrder).toEqual(["read_1", "write_1", "danger_1"]);
  });

  it("skips admission, approval, and execution for a malformed call in a batch", async () => {
    const ask = vi.fn<PermissionPort["ask"]>().mockResolvedValue("once");
    const { scheduler, started } = createScheduler({ permission: { ask } });
    const plan = vi.fn((): never => {
      throw new Error("malformed input reached planning");
    });
    const execute = vi
      .fn<Tool["execute"]>()
      .mockResolvedValue({ output: "unexpected" });
    scheduler.register(
      createTool({
        name: "list",
        admission: { plan },
        execute,
        requireExplicitApproval: true,
      }),
    );
    scheduler.register(
      createTool({ name: "read", admission: { plan: () => [] } }),
    );
    const common = {
      runId: "run",
      sessionId: "session",
      messageId: "message",
      params: {},
    };
    await expect(
      scheduler.executeBatch({
        calls: [
          {
            ...common,
            callId: "bad",
            toolName: "list",
            parseError: "Invalid tool arguments",
            rawArgumentsExcerpt: "{bad",
          },
          { ...common, callId: "valid", toolName: "read" },
        ],
      }),
    ).resolves.toMatchObject([
      {
        callId: "bad",
        status: "error",
        error: {
          type: "ValidationError",
          message: "Invalid tool arguments",
          details: { rawArgumentsExcerpt: "{bad" },
        },
      },
      { callId: "valid", status: "success", output: "read output" },
    ]);
    expect(plan).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(started).toEqual(["valid"]);
  });

  it("starts an independent batch read while an earlier unrelated write awaits approval", async () => {
    const approval = deferred<"once">();
    const permissionBus = createBus();
    const { scheduler, started } = createScheduler({
      permissionState: createPermissionState({ bus: permissionBus }),
      permission: { ask: () => approval.promise },
    });
    scheduler.register(
      createTool({
        name: "edit",
        admission: resourceAdmission("/scheduler-unit-approval", "write"),
      }),
    );
    scheduler.register(
      createTool({ name: "read", admission: { plan: () => [] } }),
    );
    const running = scheduler.executeBatch({
      calls: [
        {
          runId: "test_run",
          callId: "waiting-write",
          messageId: "message_1",
          params: {},
          sessionId: "session_1",
          toolName: "edit",
        },
        {
          runId: "test_run",
          callId: "independent-read",
          messageId: "message_1",
          params: {},
          sessionId: "session_1",
          toolName: "read",
        },
      ],
    });
    try {
      await vi.waitFor(() => {
        expect(scheduler.getStatus("waiting-write")).toBe("awaiting_approval");
        expect(scheduler.getStatus("independent-read")).toBe("success");
      });
      expect(started).toEqual(["independent-read"]);
      approval.resolve("once");
      await expect(running).resolves.toMatchObject([
        { status: "success" },
        { status: "success" },
      ]);
      expect(started).toEqual(["independent-read", "waiting-write"]);
    } finally {
      approval.resolve("once");
      scheduler.cancelAll();
      await running;
    }
  });

  it("does not run batch permission side effects for already cancelled calls", async () => {
    const permissionOrder: string[] = [];
    const preAborted = new AbortController();
    preAborted.abort();
    const bus = createBus();
    const { scheduler } = createScheduler({
      permissionState: createPermissionState({ bus }),
      permission: {
        ask: (input) => {
          permissionOrder.push(input.toolName);
          if (input.toolName === "edit") {
            scheduler.cancel("danger_1");
          }
          return Promise.resolve("once");
        },
      },
    });
    for (const toolName of ["read", "edit", "bash"]) {
      scheduler.register(createTool({ name: toolName }));
    }

    await expect(
      scheduler.executeBatch({
        calls: [
          {
            runId: "test_run",
            callId: "pre_aborted",
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            signal: preAborted.signal,
            toolName: "read",
          },
          {
            runId: "test_run",
            callId: "write_1",
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "edit",
          },
          {
            runId: "test_run",
            callId: "danger_1",
            messageId: "message_1",
            params: {},
            sessionId: "session_1",
            toolName: "bash",
          },
        ],
      }),
    ).resolves.toMatchObject([
      { callId: "pre_aborted", status: "cancelled" },
      { callId: "write_1", status: "success" },
      { callId: "danger_1", status: "cancelled" },
    ]);
    expect(permissionOrder).toEqual(["edit"]);
  });

  it("does not let later reads starve a queued write", async () => {
    const readBlocker = deferred<ToolExecutionResult>();
    const writeBlocker = deferred<ToolExecutionResult>();
    const started: string[] = [];
    const { scheduler } = createScheduler();
    scheduler.register(
      createTool({
        execute: (_params, context) => {
          started.push(context.callId);
          if (context.callId === "read_1") {
            return readBlocker.promise;
          }
          return Promise.resolve({ output: context.callId });
        },
        admission: resourceAdmission("/scheduler-unit-resource-2", "read"),
        name: "read",
      }),
    );
    scheduler.register(
      createTool({
        execute: (_params, context) => {
          started.push(context.callId);
          return writeBlocker.promise;
        },
        admission: resourceAdmission("/scheduler-unit-resource-2", "write"),
        name: "edit",
      }),
    );

    const read1 = scheduler.execute({
      runId: "test_run",
      callId: "read_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "read",
    });
    const write1 = scheduler.execute({
      runId: "test_run",
      callId: "write_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });
    await vi.waitFor(() => {
      expect(scheduler.getStatus("write_1")).toBe("queued");
    });
    const read2 = scheduler.execute({
      runId: "test_run",
      callId: "read_2",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "read",
    });
    await vi.waitFor(() => {
      expect(scheduler.getStatus("read_2")).toBe("queued");
    });
    readBlocker.resolve({ output: "read_1" });
    await vi.waitFor(() => {
      expect(started).toEqual(["read_1", "write_1"]);
    });
    writeBlocker.resolve({ output: "write_1" });

    await expect(read1).resolves.toMatchObject({ status: "success" });
    await expect(write1).resolves.toMatchObject({ status: "success" });
    await expect(read2).resolves.toMatchObject({ status: "success" });
    expect(started).toEqual(["read_1", "write_1", "read_2"]);
  });

  it("starts later reads after a queued write barrier is cancelled", async () => {
    const readBlocker = deferred<ToolExecutionResult>();
    const started: string[] = [];
    const { scheduler } = createScheduler();
    scheduler.register(
      createTool({
        execute: (_params, context) => {
          started.push(context.callId);
          if (context.callId === "read_1") {
            return readBlocker.promise;
          }
          return Promise.resolve({ output: context.callId });
        },
        admission: resourceAdmission("/scheduler-unit-resource-3", "read"),
        name: "read",
      }),
    );
    scheduler.register(
      createTool({
        admission: resourceAdmission("/scheduler-unit-resource-3", "write"),
        name: "edit",
      }),
    );

    const read1 = scheduler.execute({
      runId: "test_run",
      callId: "read_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "read",
    });
    const write1 = scheduler.execute({
      runId: "test_run",
      callId: "write_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });
    await vi.waitFor(() => {
      expect(scheduler.getStatus("write_1")).toBe("queued");
    });
    const read2 = scheduler.execute({
      runId: "test_run",
      callId: "read_2",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "read",
    });
    await vi.waitFor(() => {
      expect(scheduler.getStatus("read_2")).toBe("queued");
    });

    expect(scheduler.cancel("write_1")).toBe(true);
    await expect(write1).resolves.toMatchObject({ status: "cancelled" });
    await expect(read2).resolves.toMatchObject({ status: "success" });
    expect(started).toEqual(["read_1", "read_2"]);
    readBlocker.resolve({ output: "read_1" });
    await expect(read1).resolves.toMatchObject({ status: "success" });
  });

  it("cancels queued calls and aborts executing calls", async () => {
    const running = deferred<{ readonly output: string }>();
    let executingSignal: AbortSignal | undefined;
    const { scheduler } = createScheduler({
      config: { concurrency: { maxConcurrency: 1 } },
    });
    scheduler.register(
      createTool({
        execute: (_params, context: ToolExecutionContext) => {
          executingSignal = context.signal;
          return running.promise;
        },
        name: "edit",
      }),
    );

    const executing = scheduler.execute({
      runId: "test_run",
      callId: "write_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });
    const queued = scheduler.execute({
      runId: "test_run",
      callId: "write_2",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });

    await vi.waitFor(() => {
      expect(scheduler.getStatus("write_2")).toBe("queued");
    });

    expect(scheduler.cancel("write_2")).toBe(true);
    await expect(queued).resolves.toMatchObject({ status: "cancelled" });
    expect(scheduler.cancel("write_1")).toBe(true);
    expect(executingSignal?.aborted).toBe(true);
    running.resolve({ output: "ignored" });
    await expect(executing).resolves.toMatchObject({ status: "cancelled" });
  });

  it("returns timed-out tool capacity while retaining its resource until settlement", async () => {
    const started: string[] = [];
    const slow = deferred<ToolExecutionResult>();
    const slowStarted = deferred<undefined>();
    const writeWaitingForResource = deferred<undefined>();
    const timeoutMs = 10;
    const { scheduler } = createScheduler({
      config: {
        concurrency: { maxConcurrency: 1 },
        timeout: { defaultTimeout: timeoutMs },
      },
      onExecutionFact(fact) {
        if (
          fact.owner.callId === "write_2" &&
          fact.phase === "waiting" &&
          fact.reason === "resource"
        ) {
          writeWaitingForResource.resolve(undefined);
        }
      },
    });
    scheduler.register(
      createTool({
        execute: (_params, context) => {
          started.push(context.callId);
          slowStarted.resolve(undefined);
          return slow.promise;
        },
        admission: resourceAdmission("/scheduler-unit-resource-4", "write"),
        name: "slow_write",
      }),
    );
    scheduler.register(
      createTool({
        execute: (_params, context) => {
          started.push(context.callId);
          return Promise.resolve({ output: "after timeout" });
        },
        admission: resourceAdmission("/scheduler-unit-resource-4", "write"),
        name: "edit",
      }),
    );

    vi.useFakeTimers();
    try {
      const first = scheduler.execute({
        runId: "test_run",
        callId: "slow_1",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "slow_write",
      });
      // The scheduler starts the deadline before the tool rechecks its file lease.
      await slowStarted.promise;
      await vi.advanceTimersByTimeAsync(timeoutMs);
      await expect(first).resolves.toMatchObject({
        error: { type: "TimeoutError" },
        status: "error",
      });

      const second = scheduler.execute({
        runId: "test_run",
        callId: "write_2",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "edit",
      });
      await Promise.race([writeWaitingForResource.promise, second]);
      expect(scheduler.getStatus("write_2")).toBe("queued");
      scheduler.register(
        createTool({ name: "independent", admission: { plan: () => [] } }),
      );
      await expect(
        scheduler.execute({
          runId: "test_run",
          callId: "independent",
          messageId: "message_1",
          params: {},
          sessionId: "session_1",
          toolName: "independent",
        }),
      ).resolves.toMatchObject({ status: "success" });
      expect(scheduler.getStatus("write_2")).toBe("queued");

      slow.resolve({ output: "late slow" });
      await expect(second).resolves.toMatchObject({
        output: "after timeout",
        status: "success",
      });
      expect(started).toEqual(["slow_1", "write_2"]);
    } finally {
      slow.resolve({ output: "late slow" });
      scheduler.cancelAll();
      vi.useRealTimers();
    }
  });

  it("returns cancelled tool capacity while retaining its resource until settlement", async () => {
    const started: string[] = [];
    const slow = deferred<ToolExecutionResult>();
    const { scheduler } = createScheduler({
      config: { concurrency: { maxConcurrency: 1 } },
    });
    scheduler.register(
      createTool({
        execute: (_params, context) => {
          started.push(context.callId);
          return slow.promise;
        },
        admission: resourceAdmission("/scheduler-unit-resource-5", "write"),
        name: "slow_write",
      }),
    );
    scheduler.register(
      createTool({
        execute: (_params, context) => {
          started.push(context.callId);
          return Promise.resolve({ output: "after cancel" });
        },
        admission: resourceAdmission("/scheduler-unit-resource-5", "write"),
        name: "edit",
      }),
    );

    const running = scheduler.execute({
      runId: "test_run",
      callId: "slow_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "slow_write",
    });
    await vi.waitFor(() => {
      expect(started).toEqual(["slow_1"]);
    });

    expect(scheduler.cancel("slow_1")).toBe(true);
    await expect(running).resolves.toMatchObject({ status: "cancelled" });
    const second = scheduler.execute({
      runId: "test_run",
      callId: "write_2",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });
    await vi.waitFor(() => {
      expect(scheduler.getStatus("write_2")).toBe("queued");
    });
    scheduler.register(
      createTool({ name: "independent", admission: { plan: () => [] } }),
    );
    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "independent",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "independent",
      }),
    ).resolves.toMatchObject({ status: "success" });
    slow.resolve({ output: "late slow" });
    await expect(second).resolves.toMatchObject({
      output: "after cancel",
      status: "success",
    });
    expect(started).toEqual(["slow_1", "write_2"]);
  });

  it("releases acquired capacity when cancellation occurs during pre-invoke environment retention", async () => {
    const first = deferred<ToolExecutionResult>();
    const started: string[] = [];
    const { scheduler } = createScheduler({
      config: { concurrency: { maxConcurrency: 1 } },
    });
    scheduler.register(
      createTool({
        execute: (_params, context) => {
          started.push(context.callId);
          if (context.callId === "write_1") {
            return first.promise;
          }
          return Promise.resolve({ output: context.callId });
        },
        name: "edit",
      }),
    );
    const environment = {
      ...createFakeEnvironment("/tmp"),
      retain: (): (() => void) => {
        scheduler.cancel("write_2");
        return () => undefined;
      },
    };

    const write1 = scheduler.execute({
      runId: "test_run",
      callId: "write_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });
    const write2 = scheduler.execute({
      environment,
      runId: "test_run",
      callId: "write_2",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });
    const write3 = scheduler.execute({
      runId: "test_run",
      callId: "write_3",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });

    try {
      await vi.waitFor(() => {
        expect(scheduler.getStatus("write_2")).toBe("queued");
      });
      first.resolve({ output: "first" });
      await expect(write1).resolves.toMatchObject({ status: "success" });
      await expect(write2).resolves.toMatchObject({ status: "cancelled" });
      await expect(write3).resolves.toMatchObject({
        output: "write_3",
        status: "success",
      });
      expect(started).toEqual(["write_1", "write_3"]);
    } finally {
      first.resolve({ output: "first" });
      scheduler.cancelAll();
      await Promise.all([write1, write2, write3]);
    }
  });

  it("publishes execution-started after invoke and propagates subscriber cancellation", async () => {
    const execute = vi
      .fn<Tool["execute"]>()
      .mockResolvedValue({ output: "already invoked" });
    const { bus, scheduler } = createScheduler();
    scheduler.register(createTool({ execute, name: "edit" }));
    bus.subscribe(ToolSchedulerEvent.ExecutionStarted, (payload) => {
      if (payload.callId === "write_1") {
        scheduler.cancel("write_1");
      }
    });

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "write_1",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "edit",
      }),
    ).resolves.toMatchObject({
      status: "cancelled",
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[1].signal.aborted).toBe(true);
  });

  it("passes the context scope through to tool execution", async () => {
    const execute = vi.fn(
      (_params: Record<string, unknown>, context: ToolExecutionContext) =>
        Promise.resolve({ output: context.contextScopeId }),
    );
    const { scheduler } = createScheduler();
    scheduler.register(createTool({ execute, name: "scoped_read" }));

    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "scoped_1",
        contextScopeId: "subagent_1",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        toolName: "scoped_read",
      }),
    ).resolves.toMatchObject({ output: "subagent_1", status: "success" });
    expect(execute).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ contextScopeId: "subagent_1" }),
    );
  });

  it("honors request abort signals before permission evaluation and while queued", async () => {
    const blocker = deferred<ToolExecutionResult>();
    const execute = vi.fn((_params, context: ToolExecutionContext) => {
      if (context.callId === "write_1") {
        return blocker.promise;
      }
      return Promise.resolve({ output: context.callId });
    });
    const { scheduler, started } = createScheduler({
      config: { concurrency: { maxConcurrency: 1 } },
    });
    scheduler.register(createTool({ execute, name: "edit" }));

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      scheduler.execute({
        runId: "test_run",
        callId: "pre_aborted",
        messageId: "message_1",
        params: {},
        sessionId: "session_1",
        signal: preAborted.signal,
        toolName: "edit",
      }),
    ).resolves.toMatchObject({
      error: { type: "CancelledError" },
      status: "cancelled",
    });
    expect(execute).not.toHaveBeenCalled();

    const queuedAbort = new AbortController();
    const write1 = scheduler.execute({
      runId: "test_run",
      callId: "write_1",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      toolName: "edit",
    });
    const write2 = scheduler.execute({
      runId: "test_run",
      callId: "write_2",
      messageId: "message_1",
      params: {},
      sessionId: "session_1",
      signal: queuedAbort.signal,
      toolName: "edit",
    });

    await vi.waitFor(() => {
      expect(scheduler.getStatus("write_2")).toBe("queued");
    });
    queuedAbort.abort();
    await expect(write2).resolves.toMatchObject({ status: "cancelled" });
    blocker.resolve({ output: "write_1" });
    await expect(write1).resolves.toMatchObject({ status: "success" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(started).toEqual(["write_1"]);
  });
});

function builtinRead(tools = createBuiltinTools()): Tool {
  const read = tools.find((tool) => tool.name === "read");
  if (!read) throw new Error("Missing builtin read");
  return read;
}

it("limits 100 oversized owner output previews, including escaped errors, without a second text file", async () => {
  const storage = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "owner-output-")),
  );
  const dir = path.join(storage, "tool-results");
  const target = path.join(dir, "source.txt");
  const environment: ToolExecutionEnvironment = {
    ...createFakeEnvironment(storage),
    trustedRoots: () => [{ kind: "session-storage" as const, path: storage }],
  };
  const notice =
    "Output truncated to fit the context limit; not saved to a new file because this read already targets tool-results/. Narrow grep(pattern, path) or page the original file with read(file_path, offset, limit).";
  try {
    await fs.mkdir(dir);
    await fs.writeFile(target, "original");
    const { scheduler } = createScheduler();
    const read = builtinRead();
    // Force sizes a real paged read deliberately avoids. Keep actual admission and scheduler wiring.
    const oversized = '界"\\\n'.repeat(30_000);
    read.execute = (_params, context): ToolExecutionResult => {
      expect(context.spillExempt).toBe(true);
      if (Number(context.callId) % 2) throw new Error(oversized);
      return { output: oversized };
    };
    scheduler.register(read);
    for (let i = 0; i < 100; i++) {
      const result = await scheduler.execute({
        sessionId: "owner",
        runId: "run",
        callId: String(i),
        messageId: "m",
        toolName: "read",
        params: { file_path: target },
        environment,
      });
      expect(result.status).toBe(i % 2 ? "error" : "success");
      const body = toolResultBaseContent(result);
      expect(
        (result.error?.message ?? result.output)?.endsWith("\n\n" + notice),
      ).toBe(true);
      expect(result.metadata?.outputFile).toBeUndefined();
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(32 * 1024);
      expect(
        Buffer.byteLength(
          formatToolResultContentForModel({
            tool: "read",
            content: body,
            metadata: result.metadata,
          }),
        ),
      ).toBeLessThanOrEqual(64 * 1024);
    }
    expect(await fs.readdir(dir)).toEqual(["source.txt"]);
  } finally {
    await fs.rm(storage, { recursive: true, force: true });
  }
});

it("limits the owner capability to the five registered implementations and resolves standalone read access once", async () => {
  const workspace = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "file-admission-")),
  );
  try {
    const builtin = createBuiltinTools();
    expect(
      builtin
        .filter((tool) => trustedToolAdmission(tool)?.toolResultsReadOnly)
        .map((tool) => [tool.name, trustedToolAdmission(tool)?.pathParam]),
    ).toEqual([
      ["read", "file_path"],
      ["view_image", "file_path"],
      ["list", "path"],
      ["glob", "path"],
      ["grep", "path"],
    ]);
    const read = builtinRead(builtin);
    expect(trustedToolAdmission({ ...read })).toBeUndefined();
    const environment = createFakeEnvironment(workspace);
    const resolve = vi.spyOn(environment, "resolvePathForExisting");
    await fs.writeFile(path.join(workspace, "file"), "body");
    expect(
      (
        await read.execute(
          { file_path: "file" },
          {
            callId: "1",
            sessionId: "s",
            messageId: "m",
            signal: new AbortController().signal,
            environment,
          },
        )
      ).output,
    ).toBe("1: body");
    expect(resolve).toHaveBeenCalledTimes(2); // One access resolution and one actual read.
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

it("only accepts a boolean preview on the registered built-in writer", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "preview-role-")),
  );
  try {
    const ask = vi.fn<PermissionPort["ask"]>().mockResolvedValue("reject");
    const execute = vi.fn(() => ({ output: "unexpected" }));
    let override: Tool | undefined;
    const scheduler = createToolScheduler({
      bus: createBus(),
      permission: { ask },
      resolveScopedTool: () => override,
    });
    scheduler.register(createWriteTool());
    await fs.mkdir(path.join(root, "workspace"));
    let id = 0;
    const run = (dry_run: unknown): Promise<ToolCallResult> =>
      scheduler.execute({
        sessionId: "owner",
        runId: "run",
        callId: String(++id),
        messageId: "m",
        toolName: "write",
        params: {
          file_path: path.join(root, "external"),
          content: "test",
          dry_run,
        },
        environment: createFakeEnvironment(path.join(root, "workspace")),
      });
    expect((await run("true")).status).not.toBe("success");
    for (const source of ["module", "mcp", "builtin"] as const) {
      override = createTool({
        source,
        name: "write",
        category: "write",
        execute,
      });
      const result = await run(true);
      expect(result.status, result.error?.message).toBe("rejected");
    }
    expect(execute).not.toHaveBeenCalled();
    expect(await fs.readdir(root)).toEqual(["workspace"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps scoped replacements and external tool implementations on the ordinary approval path", async () => {
  const storage = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "scoped-results-")),
  );
  const target = path.join(storage, "tool-results", "a");
  const environment: ToolExecutionEnvironment = {
    ...createFakeEnvironment(storage),
    trustedRoots: () => [{ kind: "session-storage" as const, path: storage }],
  };
  const genuine = builtinRead();
  let override: Tool | undefined;
  const ask = vi.fn<PermissionPort["ask"]>().mockResolvedValue("reject");
  const scheduler = createToolScheduler({
    bus: createBus(),
    resolveScopedTool: () => override,
    permission: { ask },
  });
  scheduler.register(genuine);
  try {
    await fs.mkdir(path.dirname(target));
    await fs.writeFile(target, "a");
    const sources = ["module", "skill", "builtin", "mcp"] as const;
    const replacements = [
      ...sources.map((source) =>
        createTool({ name: "read", source, category: "readonly" }),
      ),
      builtinRead(),
    ];
    for (const [i, replacement] of replacements.entries()) {
      override = replacement;
      const result = await scheduler.execute({
        sessionId: "owner",
        runId: "run",
        callId: String(i),
        messageId: "m",
        toolName: "read",
        params: { file_path: target },
        environment,
      });
      expect(result.status).toBe("rejected");
      expect(ask.mock.lastCall?.[0].toolName).toBe("read");
    }
  } finally {
    await fs.rm(storage, { recursive: true, force: true });
  }
});

it("replaces the display footer in an oversized error even when the thrown error has no display metadata", async () => {
  const display =
    "Output truncated to fit the context limit; not saved to a new file because it already comes from tool-results/. Narrow your grep/glob/list target or page the file with read(file_path, offset, limit).";
  const message = "x".repeat(70000) + "\n\n" + display;
  const bounded = await guardToolOutput(
    "list",
    {
      callId: "error",
      status: "error",
      error: { type: "ExecutionError", message },
    },
    undefined,
    { spillExempt: true },
  );
  expect(bounded.error?.message).not.toContain(display);
  expect(bounded.error?.message.split("not saved to a new file")).toHaveLength(
    2,
  );
  expect(bounded.error?.message).toContain(
    "this read already targets tool-results/",
  );
  expect(Buffer.byteLength(toolResultBaseContent(bounded))).toBeLessThanOrEqual(
    32768,
  );
});

it("preserves omission of an optional file_path in permission parameters", async () => {
  const ask = vi.fn<PermissionPort["ask"]>().mockResolvedValue("reject");
  const scheduler = createToolScheduler({
    bus: createBus(),
    permission: { ask },
  });
  scheduler.register(
    createTool({
      name: "reader",
      category: "readonly",
      requireExplicitApproval: true,
      admission: { toolResultsReadOnly: true, pathParam: "file_path" },
    }),
  );
  const result = await scheduler.execute({
    sessionId: "s",
    messageId: "m",
    callId: "c",
    runId: "r",
    environment: createFakeEnvironment(process.cwd()),
    toolName: "reader",
    params: { limit: 1 },
  });
  expect(result.status).toBe("rejected");
  expect(ask.mock.calls[0][0].params).toStrictEqual({ limit: 1 });
});

describe("permission ownership at tool admission", () => {
  const request = {
    sessionId: "child",
    messageId: "message",
    runId: "run",
    callId: "call",
    toolName: "edit",
    params: {},
  };
  it.each(["owner", "source"] as const)(
    "rejects a missing root with a configured %s resolver",
    async (resolver) => {
      const bus = createBus();
      const state = createPermissionState({ bus, initialLevel: "full-access" });
      const read = vi.spyOn(state, "getLevel");
      const execute = vi.fn(() => ({ output: "unexpected" }));
      const scheduler = createToolScheduler({
        bus,
        permissionState: state,
        ...(resolver === "owner"
          ? { resolveOwner: (): typeof request => request }
          : {
              permission: {
                ask: () => "reject" as const,
                resolveSource: (): Promise<undefined> =>
                  Promise.resolve(undefined),
              },
            }),
      });
      scheduler.register(createTool({ name: "edit", execute }));
      await expect(scheduler.execute(request)).resolves.toMatchObject({
        status: "error",
        error: { message: expect.stringContaining("rootSessionId") as unknown },
      });
      expect(read).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    },
  );
  it.each(["cancelled", "changed"] as const)(
    "handles a %s source during final verification",
    async (reason) => {
      const bus = createBus();
      const controller = new AbortController();
      const owner = { ...request, rootSessionId: "root" };
      const execute = vi.fn(() => ({ output: "unexpected" }));
      const scheduler = createToolScheduler({
        bus,
        permissionState: createPermissionState({
          bus,
          initialLevel: "full-access",
        }),
        resolveOwner: () => owner,
        permission: {
          ask: () => "reject",
          resolveSource: () => {
            if (reason === "cancelled") {
              controller.abort();
              return Promise.resolve(undefined);
            }
            owner.rootSessionId = "other";
            return Promise.resolve({
              rootSessionId: "other",
              ancestorSessionIds: ["other"],
            });
          },
        },
      });
      scheduler.register(createTool({ name: "edit", execute }));
      expect(
        (await scheduler.execute({ ...request, signal: controller.signal }))
          .status,
      ).toBe(reason === "cancelled" ? "cancelled" : "error");
      expect(execute).not.toHaveBeenCalled();
    },
  );
});

it("keeps a short write receipt when the error exceeds the output budget", async () => {
  const output =
    "Parent directories created. Outcome unknown. Do not replay. verify_write=r1";
  const bounded = await guardToolOutput(
    "write",
    {
      callId: "receipt",
      status: "error",
      error: {
        type: "ExecutionError",
        message: "Access was denied.\n" + "x".repeat(70000),
      },
      output,
      metadata: { outcomeUnknown: true, remoteWriteId: "r1" },
    },
    undefined,
    { spillExempt: true },
  );
  expect(bounded.output).toBe(output);
  expect(toolResultBaseContent(bounded)).toContain("verify_write=r1");
  expect(Buffer.byteLength(toolResultBaseContent(bounded))).toBeLessThanOrEqual(
    32768,
  );
});

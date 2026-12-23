import { localExecution as fixtureExecution } from "../../../../packages/ohbaby-agent/src/execution/local.js";
import { createRunModel } from "../../../../packages/ohbaby-agent/src/adapters/ui-runtime/run-model.js";
import { testRunModel } from "../../../fixtures/model-fixtures.js";
import {
  createTestContextManager as createContextManager,
  type TestContextManager as ContextManager,
  TestLifecycle as Lifecycle,
  type TestLifecycleSessionParams as LifecycleSessionParams,
} from "../../../fixtures/model-fixtures.js";
import { createReminderCollector } from "../../../../packages/ohbaby-agent/src/services/reminder/index.js";
import { createEnvironmentReminderProvider } from "../../../../packages/ohbaby-agent/src/services/reminder/environment.js";
import { describe, expect, it, vi } from "vitest";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import { createBus } from "../../../../packages/ohbaby-agent/src/bus/index.js";

import type {
  PreparedStep,
  TokenCounter,
} from "../../../../packages/ohbaby-agent/src/core/context/index.js";
import type { LLMClientInstance } from "ohbaby-llm";
import {
  createInMemoryMessageStore,
  createMessageManager,
} from "../../../../packages/ohbaby-agent/src/core/message/index.js";
import type {
  BatchToolCallRequest,
  ToolCallResult,
  ToolDefinition,
  ToolSchedulerInstance,
} from "../../../../packages/ohbaby-agent/src/core/tool-scheduler/index.js";

import type {
  LifecycleEvent,
  LifecycleResult,
} from "../../../../packages/ohbaby-agent/src/core/lifecycle/index.js";
import { createAgentInstanceFactory } from "../../../../packages/ohbaby-agent/src/core/agents/instance.js";
import { createInMemoryRunLedger } from "../../../../packages/ohbaby-agent/src/runtime/run-ledger/index.js";
import {
  DEFAULT_RUN_POLICY,
  RunManager,
} from "../../../../packages/ohbaby-agent/src/runtime/run-manager/index.js";
import type {
  SessionEnvironment,
  SandboxManager,
} from "../../../../packages/ohbaby-agent/src/runtime/run-manager/index.js";
import { createInMemoryStreamBridge } from "../../../../packages/ohbaby-agent/src/runtime/stream-bridge/index.js";

interface FakeSdkClient {
  readonly kind: "fake";
}

type TokenBudget = ReturnType<NonNullable<TokenCounter["getBudget"]>>;

function providerStream(
  events: readonly InterfaceProviderStreamEvent[],
): AsyncGenerator<InterfaceProviderStreamEvent, void, unknown> {
  return (async function* (): AsyncGenerator<
    InterfaceProviderStreamEvent,
    void,
    unknown
  > {
    await Promise.resolve();
    for (const event of events) {
      yield event;
    }
  })();
}

function toolCallStep(
  index: number,
  inputTokens: number,
): InterfaceProviderStreamEvent {
  return {
    finishReason: "tool_calls",
    tokenUsage: {
      inputBreakdown: {
        cacheRead: inputTokens - 2,
        cacheWrite: 0,
        observed: { cacheRead: true, cacheWrite: false },
        uncached: 2,
      },
      inputTokens,
      outputTokens: 1,
      totalTokens: inputTokens + 1,
    },
    toolCallDeltas: [
      {
        argumentsDelta: JSON.stringify({ index }),
        id: `call_${String(index)}`,
        index: 0,
        name: "echo_context",
      },
    ],
  };
}

function createLongTaskLLMClient(input: {
  readonly requests: InterfaceProviderRequest[];
  readonly toolSteps: number;
  readonly underreport?: boolean;
  readonly onOverflow?: () => void;
}): LLMClientInstance<FakeSdkClient> {
  let nextStep = 0;
  return {
    provider: {
      id: "fake",
      kind: "openai-compatible",
      client: { kind: "fake" },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        const size = JSON.stringify(request.messages).length;
        if (size > 64000) {
          input.onOverflow?.();
          throw Object.assign(new Error("context length exceeded"), {
            code: "context_length_exceeded",
            status: 400,
          });
        }
        const inputTokens = input.underreport ? nextStep + 2 : size;
        input.requests.push(request);
        nextStep += 1;
        if (nextStep <= input.toolSteps) {
          return Promise.resolve(
            providerStream([toolCallStep(nextStep, inputTokens)]),
          );
        }
        return Promise.resolve(
          providerStream([
            {
              finishReason: "stop",
              textDelta: "long subagent complete",
              tokenUsage: {
                inputBreakdown: {
                  cacheRead: inputTokens - 2,
                  cacheWrite: 0,
                  observed: { cacheRead: true, cacheWrite: false },
                  uncached: 2,
                },
                inputTokens,
                outputTokens: 2,
                totalTokens: inputTokens + 2,
              },
            },
          ]),
        );
      },
      isAbortError(): boolean {
        return false;
      },
    },
    config: {
      apiKeyEnv: "FAKE_API_KEY",
      baseUrl: "https://api.openai.com/v1",
      interfaceProvider: "openai-compatible",
      maxTokens: 128,
      model: "fake-model",
      modelProfiles: [
        {
          model: "fake-model",
          contextWindowTokens: 128000,
          reasoningCapabilities: {
            mode: "none",
            wire: "none",
            supportsDisabled: true,
          },
        },
      ],
      provider: "openai",
      temperature: 0,
    },
  };
}

function createSmallBudgetTokenCounter(): TokenCounter {
  return {
    estimateTokens(content: string): number {
      return Math.max(1, Math.ceil(content.length));
    },
    getBudget(modelId, options): TokenBudget {
      const usedInputTokens = options?.usedInputTokens ?? 0;
      const contextWindowTokens = 64000;
      const reservedOutputTokens = options?.requestedOutputTokens ?? 32;
      const safetyMarginTokens = options?.safetyMarginTokens ?? 16;
      const inputBudgetTokens =
        contextWindowTokens - reservedOutputTokens - safetyMarginTokens;
      const remainingInputTokens = inputBudgetTokens - usedInputTokens;
      return {
        contextWindowTokens,
        inputBudgetTokens,
        maxOutputTokens: reservedOutputTokens,
        modelId,
        remainingInputTokens,
        reservedOutputTokens,
        safetyMarginTokens,
        usageRatio: usedInputTokens / inputBudgetTokens,
        usedInputTokens,
      };
    },
    getLimit(): number {
      return 64000;
    },
  };
}

async function deliverFixtureResults(
  batch: BatchToolCallRequest,
  results: ToolCallResult[],
): Promise<ToolCallResult[]> {
  for (const [index, result] of results.entries()) {
    const execution = {
      runId: batch.calls[index].runId,
      phase: "ended" as const,
      createdAt: 1,
      phaseStartedAt: 2,
      endedAt: 2,
      outcome: result.status,
    };
    await batch.observer?.onCallSettled(batch.calls[index], index, {
      ...result,
      execution,
    });
  }
  return results;
}

function createToolScheduler(): ToolSchedulerInstance {
  return {
    getRunCleanup: () => ({ confirmed: true }),
    cancel: vi.fn(),
    cancelAll: vi.fn(),
    execute: vi.fn(),
    executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(
      (input): Promise<ToolCallResult[]> =>
        deliverFixtureResults(
          input,
          input.calls.map((call) => {
            const index =
              typeof call.params.index === "number" ||
              typeof call.params.index === "string"
                ? call.params.index
                : "unknown";
            return {
              callId: call.callId,
              output: "tool output ".repeat(12) + `step=${String(index)}`,
              status: "success" as const,
            };
          }),
        ),
    ),
    get: vi.fn(),
    getAvailableTools: vi.fn<ToolSchedulerInstance["getAvailableTools"]>(() =>
      Promise.resolve([
        {
          category: "readonly",
          description: "Echo a large deterministic result.",
          name: "echo_context",
          parameters: {
            additionalProperties: false,
            properties: { index: { type: "number" } },
            required: ["index"],
            type: "object",
          },
          source: "builtin",
        },
      ] satisfies ToolDefinition[]),
    ),
    getCategory: vi.fn(),
    getPendingCalls: vi.fn(),
    getStatus: vi.fn(),
    register: vi.fn(),
    registerCategory: vi.fn(),
    unregister: vi.fn(),
  };
}

interface ToolSchedulerFixture {
  readonly executedCallIds: string[];
  readonly scheduler: ToolSchedulerInstance;
}

function createToolSchedulerFixture(): ToolSchedulerFixture {
  const executedCallIds: string[] = [];
  const scheduler = createToolScheduler();
  scheduler.executeBatch = vi.fn<ToolSchedulerInstance["executeBatch"]>(
    (input): Promise<ToolCallResult[]> => {
      executedCallIds.push(...input.calls.map((call) => call.callId));
      return deliverFixtureResults(
        input,
        input.calls.map((call) => {
          const index =
            typeof call.params.index === "number" ||
            typeof call.params.index === "string"
              ? call.params.index
              : "unknown";
          return {
            callId: call.callId,
            output: "tool output ".repeat(100) + `step=${String(index)}`,
            status: "success" as const,
          };
        }),
      );
    },
  );
  return { executedCallIds, scheduler };
}

type SandboxAcquireInput =
  | string
  | {
      readonly contextScopeId?: string;
      readonly sessionId: string;
    };

function sandboxInputSessionId(input: SandboxAcquireInput): string {
  return typeof input === "string" ? input : input.sessionId;
}

function sandboxInputScopeKey(input: SandboxAcquireInput): string {
  if (typeof input === "string") {
    return input;
  }
  return input.contextScopeId === undefined
    ? input.sessionId
    : `${input.sessionId}::${input.contextScopeId}`;
}

function sessionEnvironment(input: SandboxAcquireInput): SessionEnvironment {
  const sessionId = sandboxInputSessionId(input);
  const scopeKey = sandboxInputScopeKey(input);
  const workdir = `/repo/${scopeKey}`;
  return {
    ...fixtureExecution,
    fsId: "local",
    capabilities: {
      canExecCommands: true,
      isolation: "none",
      readOnly: false,
      supportsGit: false,
    },
    containsTrustedPath: () => true,
    contextId: `context_${scopeKey}`,
    contextScopeId:
      typeof input === "string" ? undefined : input.contextScopeId,
    preflight: () =>
      Promise.resolve({
        commands: [],
        completeness: "complete",
        incompleteReasons: [],
        denylistHits: [],
        externalPaths: [],
        internalPaths: [],
        overallDanger: "readonly",
        sensitivePaths: [],
        shellKind: "bash",
      }),

    resolveCommandContext: () => ({ cwd: workdir, kind: "host-local" }),
    resolvePath: (inputPath: string) => `${workdir}/${inputPath}`,
    resolvePathForExisting: (inputPath: string) =>
      Promise.resolve(`${workdir}/${inputPath}`),
    resolvePathForWrite: (inputPath: string) =>
      Promise.resolve(`${workdir}/${inputPath}`),
    sessionId,
    scopeKey,
    trustPath: (input) =>
      Promise.resolve({ kind: input.kind, path: input.path }),
    trustedRoots: () => [{ kind: "workspace", path: workdir }],
    workdir,
  };
}

function sandboxManager(): SandboxManager {
  return {
    prepare(input: SandboxAcquireInput): Promise<SessionEnvironment> {
      return Promise.resolve(sessionEnvironment(input));
    },
  };
}

function instrumentContextManager(manager: ContextManager): {
  readonly manager: ContextManager;
  readonly prepareCalls: number[];
  readonly compactionStatuses: string[];
} {
  const prepareCalls: number[] = [];
  const compactionStatuses: string[] = [];
  const originalPrepare = manager.prepareStep.bind(manager);
  return {
    manager: {
      ...manager,
      async prepareStep(input): Promise<PreparedStep> {
        prepareCalls.push(prepareCalls.length + 1);
        const prepared = await originalPrepare(input);
        if (prepared.compaction) {
          compactionStatuses.push(prepared.compaction.status);
        }
        return prepared;
      },
    },
    prepareCalls,
    compactionStatuses,
  };
}

describe("AgentInstance long task integration", () => {
  it("round-trips distinct initiating user ids for primary and subagent runs", async () => {
    const bus = createBus();
    const messageManager = createMessageManager({
      bus,
      store: createInMemoryMessageStore(),
    });
    const lifecycleCalls: LifecycleSessionParams[] = [];
    const inputReadyStatuses: string[] = [];
    const recordingLifecycle = {
      async *run(
        params: LifecycleSessionParams,
      ): AsyncGenerator<LifecycleEvent, LifecycleResult, void> {
        if (params.isSubagent) expect(inputReadyStatuses).toEqual(["running"]);
        lifecycleCalls.push(params);
        await Promise.resolve();
        yield {
          sessionId: params.sessionId,
          timestamp: 1,
          type: "llm:start",
        };
        return {
          finalResponse: "",
          finishReason: "stop",
          success: true,
        };
      },
    };
    let nextRunId = 1;
    const toolScheduler = createToolScheduler();
    const runManager = new RunManager({
      createRunId: (): string => {
        const runId = `identity_run_${String(nextRunId)}`;
        nextRunId += 1;
        return runId;
      },
      lifecycle: recordingLifecycle,
      policy: {
        defaults: {
          ...DEFAULT_RUN_POLICY.defaults,
          user: {
            disconnectMode: "continue",
            multitaskStrategy: "reject",
            permissionProfileId: "test",
          },
        },
      },
      runLedger: createInMemoryRunLedger(),
      sandboxManager: sandboxManager(),
      streamBridge: createInMemoryStreamBridge({ heartbeatIntervalMs: 0 }),
    });
    const factory = createAgentInstanceFactory({
      deps: {
        messageManager,
        runCoordinator: runManager,
        toolScheduler,
      },
    });
    const primary = factory.create({
      agentName: "build",
      instanceId: "primary_identity",
      modelId: "fake-model",
      projectRoot: "/repo",
      sessionId: "primary_identity",
      type: "primary",
    });
    const subagent = factory.create({
      agentName: "explore",
      contextScopeId: "subagent_identity",
      instanceId: "subagent_identity",
      modelId: "fake-model",
      parentSessionId: "primary_identity",
      projectRoot: "/repo",
      sessionId: "child_identity",
      type: "sub",
    });

    await primary.turn({
      triggerSource: "user",
      runModel: testRunModel("fake-model"),
      initialUserMessageId: "user_primary_identity",
      prompt: "primary turn",
      waitMode: "waitForCompletion",
    });
    await subagent.turn({
      triggerSource: "user",
      runModel: testRunModel("fake-model"),
      initialUserMessageId: "user_subagent_identity",
      prompt: "subagent turn",
      onInputReady: async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        inputReadyStatuses.push(
          runManager.get("identity_run_2")?.status ?? "missing",
        );
      },
      waitMode: "waitForCompletion",
    });

    expect(lifecycleCalls).toHaveLength(2);
    expect(inputReadyStatuses).toEqual(["running"]);
    expect(lifecycleCalls[0]).toMatchObject({
      initiatingUserMessageId: "user_primary_identity",
      parentMessageId: "user_primary_identity",
      sessionId: "primary_identity",
    });
    expect(lifecycleCalls[0]).not.toHaveProperty("contextScopeId");
    expect(lifecycleCalls[1]).toMatchObject({
      contextScopeId: "subagent_identity",
      initiatingUserMessageId: "user_subagent_identity",
      isSubagent: true,
      parentMessageId: "user_subagent_identity",
      sessionId: "child_identity",
    });
  });

  it("runs 50+ subagent tool steps through repeated prepareStep and compaction", () =>
    runLongTask("sub", false));
  it("runs 50+ primary tool steps through repeated prepareStep and compaction", () =>
    runLongTask("primary", false));
  it.each(["primary", "sub"] as const)(
    "recovers once and keeps compacting a %s run despite low usage",
    (type) => runLongTask(type, true),
  );

  async function runLongTask(
    type: "primary" | "sub",
    underreport: boolean,
  ): Promise<void> {
    const toolSteps = underreport ? 110 : 51;
    const contextScopeId = type === "sub" ? "subagent_ac6" : undefined;
    let overflows = 0;
    const bus = createBus();
    const messageManager = createMessageManager({
      bus,
      store: createInMemoryMessageStore(),
    });
    const requests: InterfaceProviderRequest[] = [];
    const llmClient = createLongTaskLLMClient({
      requests,
      toolSteps,
      underreport,
      onOverflow: () => {
        overflows++;
      },
    });
    const baseContextManager = createContextManager({
      bus,
      compactionThresholds: {
        summary: underreport ? 0.9 : 0.45,
      },
      llmClient: {
        generateSummary: (input) =>
          Promise.resolve({
            text: "compact long subagent history",
            summaryMessageId: input.summaryMessageId,
            requests: [],
          }),
      },
      messageManager,
      collectReminders: createReminderCollector([
        createEnvironmentReminderProvider(),
      ]),
      systemPromptProvider: {
        build: () => Promise.resolve("Subagent long task integration."),
        detectEnvironment: (input) =>
          Promise.resolve({
            cwd: input.directory,
            platform: "linux",
            date: "2026-10-19",
            isGitRepo: true,
          }),
      },
      tokenCounter: createSmallBudgetTokenCounter(),
    });
    const context = instrumentContextManager(baseContextManager);
    const toolScheduler = createToolSchedulerFixture();
    const lifecycle = new Lifecycle({
      contextManager: context.manager,
      llmClient,
      messageManager,
      toolScheduler: toolScheduler.scheduler,
    });
    const runManager = new RunManager({
      createRunId: (): string => `run_${String(requests.length + 1)}`,
      lifecycle,
      policy: {
        defaults: {
          ...DEFAULT_RUN_POLICY.defaults,
          user: {
            disconnectMode: "continue",
            multitaskStrategy: "reject",
            permissionProfileId: "test",
          },
        },
      },
      runLedger: createInMemoryRunLedger(),
      sandboxManager: sandboxManager(),
      streamBridge: createInMemoryStreamBridge({ heartbeatIntervalMs: 0 }),
    });
    const instance = createAgentInstanceFactory({
      deps: {
        messageManager,
        runCoordinator: runManager,
        toolScheduler: toolScheduler.scheduler,
      },
    }).create({
      agentName: type === "sub" ? "explore" : "build",
      contextScopeId,
      instanceId: "subagent_ac6",
      maxSteps: toolSteps + 9,
      modelId: "fake-model",
      parentSessionId: type === "sub" ? "parent_ac6" : undefined,
      projectRoot: "/repo",
      sessionId: "child_ac6",
      type,
    });

    const result = await instance.turn({
      triggerSource: "user",
      runModel: createRunModel("fixture", llmClient),
      prompt: "Run a long bounded subagent job.",
      waitMode: "waitForCompletion",
    });

    expect(result).toMatchObject({
      finalOutput: "long subagent complete",
      success: true,
    });
    expect(overflows).toBe(underreport ? 1 : 0);
    expect(context.prepareCalls.length).toBeGreaterThanOrEqual(
      toolSteps + 1 + overflows,
    );
    expect(
      context.compactionStatuses.filter((status) => status === "compacted")
        .length,
    ).toBeGreaterThanOrEqual(underreport ? 2 : 1);
    expect(context.compactionStatuses).not.toContain("failed");
    expect(context.compactionStatuses).not.toContain("inflated");
    expect(requests).toHaveLength(toolSteps + 1);
    expect(
      new Set(requests.map((request) => request.promptCache.key)).size,
    ).toBe(1);
    expect(requests.every((request) => request.purpose === "agent-step")).toBe(
      true,
    );
    expect(
      requests.every((request) => request.contextScopeId === contextScopeId),
    ).toBe(true);
    const runtimeMarker = "Current working directory:";
    expect(JSON.stringify(requests[0])).toContain(runtimeMarker);
    expect(
      requests.every(
        (request) => JSON.stringify(request).split(runtimeMarker).length <= 2,
      ),
    ).toBe(true);
    expect(toolScheduler.executedCallIds).toHaveLength(toolSteps);
    const scopedMessages = await messageManager.listBySession("child_ac6", {
      contextScopeId,
    });
    const toolOutputs = scopedMessages
      .flatMap((message) => message.parts)
      .flatMap((part) =>
        part.type === "tool" && part.state.status === "completed"
          ? [part.state.output]
          : [],
      );
    expect(toolOutputs).toHaveLength(toolSteps);
    expect(toolOutputs[0]).toContain("step=1");
    expect(toolOutputs.at(-1)).toContain(`step=${String(toolSteps)}`);
    expect(JSON.stringify(scopedMessages)).toContain('"tokenUsage"');
    expect(
      scopedMessages
        .flatMap((message) => message.parts)
        .filter(
          (part) =>
            part.type === "text" &&
            part.metadata?.kind === "model-context:runtime:v1",
        ),
    ).toHaveLength(0);
  }
});

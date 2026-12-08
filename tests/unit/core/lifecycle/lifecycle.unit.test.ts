import {
  encodeDiagnosticEvent,
  type Logger,
} from "../../../../packages/ohbaby-agent/src/observability/logger.js";
import { normalizeRunError } from "../../../../packages/ohbaby-agent/src/runtime/run-manager/error-detail.js";
import {
  TestLifecycle as Lifecycle,
  type TestContextManager as ContextManager,
  type TestLifecycleSessionParams as LifecycleSessionParams,
} from "../../../fixtures/model-fixtures.js";
import { RuntimeInputSnapshotChangedError } from "../../../../packages/ohbaby-agent/src/core/lifecycle/runtime-input-error.js";
import { createPromptCacheUsageTracker } from "../../../fixtures/cache-usage-observer.js";
import { describe, expect, it, vi, type Mock } from "vitest";
import * as llmStreaming from "ohbaby-llm";
import type { AgentStepRequestRecord } from "../../../../packages/ohbaby-agent/src/core/message/types.js";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import { createBus } from "../../../../packages/ohbaby-agent/src/bus/index.js";
import {
  createInMemoryMessageStore,
  createMessageManager,
  readTokenUsageMetadata,
} from "../../../../packages/ohbaby-agent/src/core/message/index.js";
import type { MessageIdGenerator } from "../../../../packages/ohbaby-agent/src/core/message/index.js";
import {
  DEFAULT_MAX_STEPS,
  DisplayReasoningOwner,
} from "../../../../packages/ohbaby-agent/src/core/lifecycle/index.js";
import {
  ProviderStreamInterruptedError,
  type LLMClientInstance,
  type TokenUsage,
} from "ohbaby-llm";
import type {
  BatchToolCallRequest,
  ToolCallResult,
  ToolSchedulerInstance,
} from "../../../../packages/ohbaby-agent/src/core/tool-scheduler/index.js";
import type {
  ContextUsage,
  PreparedModelRequest,
  PreparedStep,
} from "../../../../packages/ohbaby-agent/src/core/context/index.js";
import type {
  LifecycleEvent,
  LifecycleResult,
} from "../../../../packages/ohbaby-agent/src/core/lifecycle/index.js";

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

interface FakeSdkClient {
  readonly kind: "fake";
}

function createProviderStream(
  events: readonly InterfaceProviderStreamEvent[],
): AsyncGenerator<InterfaceProviderStreamEvent, void, unknown> {
  return (async function* (): AsyncGenerator<
    InterfaceProviderStreamEvent,
    void,
    unknown
  > {
    for (const event of events) {
      yield await Promise.resolve(event);
    }
  })();
}

function createSequentialFakeLLMClient(
  eventBatches: readonly (readonly InterfaceProviderStreamEvent[])[],
  requests: InterfaceProviderRequest[],
): LLMClientInstance<FakeSdkClient> {
  let nextBatch = 0;

  return {
    provider: {
      id: "fake",
      kind: "openai-compatible",
      client: { kind: "fake" },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (nextBatch >= eventBatches.length) {
          return Promise.reject(new Error("No fake LLM response configured"));
        }
        requests.push(request);
        const events = eventBatches[nextBatch];
        nextBatch += 1;
        return Promise.resolve(createProviderStream(events));
      },
      isAbortError(): boolean {
        return false;
      },
    },
    config: {
      provider: "fake",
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
      apiKeyEnv: "FAKE_API_KEY",
      baseUrl: "https://example.invalid/v1",
      interfaceProvider: "openai-compatible",
      temperature: 0,
      maxTokens: 128,
    },
  };
}

function createFailThenSucceedLLMClient(input: {
  readonly error: Error;
  readonly events: readonly InterfaceProviderStreamEvent[];
  readonly requests: InterfaceProviderRequest[];
}): LLMClientInstance<FakeSdkClient> {
  let callCount = 0;

  return {
    provider: {
      id: "fake",
      kind: "openai-compatible",
      client: { kind: "fake" },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        input.requests.push(request);
        callCount += 1;
        if (callCount === 1) {
          return Promise.reject(input.error);
        }
        return Promise.resolve(createProviderStream(input.events));
      },
      isAbortError(): boolean {
        return false;
      },
    },
    config: {
      provider: "fake",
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
      apiKeyEnv: "FAKE_API_KEY",
      baseUrl: "https://example.invalid/v1",
      interfaceProvider: "openai-compatible",
      temperature: 0,
      maxTokens: 128,
    },
  };
}

function createRejectingSequenceLLMClient(input: {
  readonly errors: readonly Error[];
  readonly requests: InterfaceProviderRequest[];
}): LLMClientInstance<FakeSdkClient> {
  let nextError = 0;

  return {
    provider: {
      id: "fake",
      kind: "openai-compatible",
      client: { kind: "fake" },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        input.requests.push(request);
        if (nextError >= input.errors.length) {
          return Promise.reject(new Error("No fake error configured"));
        }
        const error = input.errors[nextError];
        nextError += 1;
        return Promise.reject(error);
      },
      isAbortError(): boolean {
        return false;
      },
    },
    config: {
      provider: "fake",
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
      apiKeyEnv: "FAKE_API_KEY",
      baseUrl: "https://example.invalid/v1",
      interfaceProvider: "openai-compatible",
      temperature: 0,
      maxTokens: 128,
    },
  };
}

function createScriptedFakeLLMClient(
  steps: readonly (
    | { readonly error: Error }
    | { readonly events: readonly InterfaceProviderStreamEvent[] }
  )[],
  requests: InterfaceProviderRequest[],
): LLMClientInstance<FakeSdkClient> {
  let nextStep = 0;

  return {
    provider: {
      id: "fake",
      kind: "openai-compatible",
      client: { kind: "fake" },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (nextStep >= steps.length) {
          return Promise.reject(new Error("No fake LLM response configured"));
        }
        requests.push(request);
        const step = steps[nextStep];
        nextStep += 1;
        if ("error" in step) {
          return Promise.reject(step.error);
        }
        return Promise.resolve(createProviderStream(step.events));
      },
      isAbortError(): boolean {
        return false;
      },
    },
    config: {
      provider: "fake",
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
      apiKeyEnv: "FAKE_API_KEY",
      baseUrl: "https://example.invalid/v1",
      interfaceProvider: "openai-compatible",
      temperature: 0,
      maxTokens: 128,
    },
  };
}

const SESSION_USAGE: ContextUsage = {
  contextLimit: 100_000,
  currentTokens: 120,
  modelId: "fake-model",
  remainingTokens: 99_880,
  usageRatio: 0.0012,
};

function preparedStep(
  messages: PreparedModelRequest["messages"],
  usage: ContextUsage = SESSION_USAGE,
  sentHeuristic = messages.map((message) => JSON.stringify(message)).join("\n")
    .length,
  tools?: PreparedModelRequest["tools"],
): PreparedStep {
  return {
    assembledAt: 1_700_000_000_000,
    hasSummary: false,
    request: { messages, tools },
    sentHeuristic,
    usage,
  };
}

function createContextManagerMock(
  prepareStep: ContextManager["prepareStep"],
  options: {
    readonly assembleRequestFromInput?: boolean;
  } = {},
): ContextManager {
  return {
    recordMediaRejection: vi.fn(),
    effectiveMediaCapabilities: (_origin, capabilities) => capabilities,
    assemble: vi.fn(),
    compact: vi.fn(),
    createRunPromptSnapshot: vi.fn().mockResolvedValue({
      systemPrompt: "",
    }),
    disposeScope: vi.fn(),
    disposeSession: vi.fn(),
    getUsage: vi.fn(),
    async prepareStep(requestInput): Promise<PreparedStep> {
      const prepared = await prepareStep(requestInput);
      if (options.assembleRequestFromInput === false) {
        return prepared;
      }
      return {
        ...prepared,
        request: {
          messages:
            requestInput.tailDirectives === undefined
              ? prepared.request.messages
              : [...prepared.request.messages, ...requestInput.tailDirectives],
          tools: requestInput.tools,
        },
      };
    },
    updateCalibrationFactor: vi.fn(),
  };
}

function compactedStep(prepared: PreparedStep): PreparedStep {
  return {
    ...prepared,
    compaction: {
      status: "compacted",
      usageBefore: {
        ...prepared.usage,
        currentTokens: prepared.usage.currentTokens + 1_000,
      },
      usageAfter: prepared.usage,
    },
  };
}

describe("Lifecycle.run", () => {
  it("persists request transitions before publishing their true owner", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
    });
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(
        vi
          .fn()
          .mockResolvedValue(
            preparedStep([{ role: "user", content: "hello" }]),
          ),
      ),
      llmClient: createSequentialFakeLLMClient(
        [
          [
            { reasoningTextDelta: "think" },
            { textDelta: "" },
            { textDelta: "Done.", finishReason: "stop" },
          ],
        ],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn(),
      } as unknown as ToolSchedulerInstance,
    });
    const observations: LifecycleEvent[] = [];
    for await (const event of lifecycle.run({
      runId: "real-run",
      directory: "/repo",
      modelId: "fake-model",
      sessionId: "session_test",
    })) {
      if (
        event.type.startsWith("llm:request-") ||
        event.type === "llm:first-text"
      ) {
        const records = await messageManager.listBySession("session_test");
        const message = records.find(
          (record) => record.info.id === event.messageId,
        )?.info;
        expect(
          message?.role === "assistant" && message.modelRequests?.length,
        ).toBe(1);
        observations.push(event);
      }
    }
    expect(observations.map((event) => event.type)).toEqual([
      "llm:request-started",
      "llm:first-text",
      "llm:request-ended",
    ]);
    const records = await messageManager.listBySession("session_test");
    expect(records[0].info).toMatchObject({
      runId: "real-run",
      modelRequests: [
        { runId: "real-run", step: 1, attempt: 1, outcome: "success" },
      ],
    });
    expect(
      JSON.stringify(await messageManager.toModelMessages("session_test")),
    ).not.toContain("modelRequests");
  });

  it("uses a Kimi-style generous default maxSteps", () => {
    expect(DEFAULT_MAX_STEPS).toBe(1000);
  });

  it("emits compacting while the complete automatic compaction is still running", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    let resolvePrepared: ((value: PreparedStep) => void) | undefined;
    const prepareStep = vi.fn<ContextManager["prepareStep"]>((input) => {
      input.onCompactionStarted?.();
      return new Promise<PreparedStep>((resolve) => {
        resolvePrepared = resolve;
      });
    });
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createSequentialFakeLLMClient(
        [[{ textDelta: "Done.", finishReason: "stop" }]],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });
    const loop = lifecycle.run({
      directory: "D:/repo",
      modelId: "fake-model",
      sessionId: "session_test",
    });

    const first = await loop.next();

    expect(first).toMatchObject({
      done: false,
      value: {
        sessionId: "session_test",
        step: 1,
        type: "context:compacting",
      },
    });
    expect(resolvePrepared).toBeDefined();
    resolvePrepared?.(
      preparedStep([{ role: "user", content: "Compacted context" }]),
    );
    const { events, result } = await consumeLifecycleEvents(loop);

    expect(events).toEqual([
      "turn:start",
      "context:prepared",
      "llm:start",
      "llm:delta",
      "llm:complete",
      "turn:end",
    ]);
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ success: true });
  });

  it("prepares context before every model step and uses prepared messages as the step source", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const compressedUsage: ContextUsage = {
      ...SESSION_USAGE,
      remainingTokens: 8_000,
      usageRatio: 0.92,
    };
    const firstTurnMessages: PreparedModelRequest["messages"] = [
      { role: "user", content: "Read README" },
    ];
    const secondStepMessages: PreparedModelRequest["messages"] = [
      { role: "user", content: "Read README" },
      {
        content: null,
        role: "assistant",
        toolCalls: [
          {
            callId: "call_read",
            argumentsJson: '{"path":"README.md"}',
            name: "read_file",
          },
        ],
      },
      {
        content:
          'README contents\n\n<tool_metadata>\n{"mtimeMs":1700000000000}\n</tool_metadata>',
        role: "tool",
        callId: "call_read",
      },
    ];
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValueOnce(preparedStep(firstTurnMessages, compressedUsage))
      .mockResolvedValueOnce(preparedStep(secondStepMessages));
    const toolScheduler = {
      executeBatch: vi
        .fn<ToolSchedulerInstance["executeBatch"]>()
        .mockImplementation((batch) =>
          deliverFixtureResults(batch, [
            {
              callId: "call_read",
              metadata: { mtimeMs: 1_700_000_000_000 },
              output: "README contents",
              status: "success",
            },
          ]),
        ),
    } as unknown as ToolSchedulerInstance;
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const createRunPromptSnapshot = vi
      .fn<ContextManager["createRunPromptSnapshot"]>()
      .mockResolvedValue({
        systemPrompt: "stable snapshot",
      });
    const contextManager = {
      ...createContextManagerMock(prepareStep),
      createRunPromptSnapshot,
      updateCalibrationFactor,
    };
    const resolvedTools = [
      { name: "read_file", inputSchema: { type: "object" } },
    ];
    const resolvedToolDefinitions = [
      {
        category: "readonly" as const,
        description: "Read a file",
        name: "read_file",
        parameters: { type: "object" },
        source: "builtin" as const,
      },
    ];
    const resolveTools = vi.fn().mockResolvedValue({
      definitions: resolvedToolDefinitions,
      requestTools: resolvedTools,
    });
    const lifecycle = new Lifecycle({
      contextManager,
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              toolCallDeltas: [
                {
                  argumentsDelta: '{"path":"README.md"}',
                  id: "call_read",
                  index: 0,
                  name: "read_file",
                },
              ],
              finishReason: "tool_calls",
              tokenUsage: {
                inputBreakdown: {
                  cacheRead: 80,
                  cacheWrite: 0,
                  observed: { cacheRead: true, cacheWrite: false },
                  uncached: 20,
                },
                inputTokens: 100,
                outputTokens: 5,
                totalTokens: 105,
              },
            },
          ],
          [{ textDelta: "Done.", finishReason: "stop" }],
        ],
        requests,
      ),
      messageManager,
      resolveTools,
      toolScheduler,
    });

    const { events, result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        initiatingUserMessageId: "user_1",
        modelId: "fake-model",
        sessionId: "session_test",
        runId: "actual_run",
        configScope: "global",
      }),
    );
    expect(
      vi.mocked(toolScheduler).executeBatch.mock.calls[0]?.[0].calls[0]?.runId,
    ).toBe("actual_run");

    expect(prepareStep).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        directory: "D:/repo",
        isSubagent: undefined,
        modelId: "fake-model",
        sessionId: "session_test",
        toolDefinitions: resolvedToolDefinitions,
        toolNames: ["read_file"],
        tools: resolvedTools,
      }),
    );
    expect(prepareStep).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        directory: "D:/repo",
        isSubagent: undefined,
        modelId: "fake-model",
        sessionId: "session_test",
        toolDefinitions: resolvedToolDefinitions,
        toolNames: ["read_file"],
        tools: resolvedTools,
      }),
    );
    expect(prepareStep).toHaveBeenCalledTimes(2);
    expect(createRunPromptSnapshot).toHaveBeenCalledTimes(1);
    expect(createRunPromptSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        initiatingUserMessageId: "user_1",
        sessionId: "session_test",
        toolNames: ["read_file"],
      }),
    );
    expect(prepareStep.mock.calls[0]?.[0].promptSnapshot).toBe(
      prepareStep.mock.calls[1]?.[0].promptSnapshot,
    );
    expect(resolveTools).toHaveBeenNthCalledWith(1, {
      agentName: undefined,
      runId: "actual_run",
      configScope: "global",
      contextScopeId: undefined,
      isSubagent: undefined,
      sessionId: "session_test",
      step: 1,
    });
    expect(resolveTools).toHaveBeenNthCalledWith(2, {
      agentName: undefined,
      runId: "actual_run",
      configScope: "global",
      contextScopeId: undefined,
      isSubagent: undefined,
      sessionId: "session_test",
      step: 2,
    });
    expect(resolveTools.mock.invocationCallOrder[0]).toBeLessThan(
      prepareStep.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(prepareStep.mock.calls[0]?.[0].tools).toBe(resolvedTools);
    expect(requests[0]?.tools).toBe(resolvedTools);
    expect(requests[0]?.messages).toEqual(firstTurnMessages);
    expect(requests[1]?.messages).toEqual(secondStepMessages);
    expect(events).toEqual([
      "turn:start",
      "context:prepared",
      "llm:start",
      "llm:request-started",
      "llm:request-ended",
      "llm:complete", // Final parsed tool snapshot after normal stream exhaustion.
      "tool:start",
      "tool:result",
      "step:complete",
      "context:prepared",
      "llm:start",
      "llm:request-started",
      "llm:first-text",
      "llm:delta",
      "llm:request-ended",
      "llm:complete",
      "turn:end",
    ]);
    expect(result).toMatchObject({
      finalResponse: "Done.",
      finishReason: "stop",
      success: true,
      usage: {
        inputTokens: 100,
        outputTokens: 5,
        totalTokens: 105,
        usageComplete: false,
      },
    });
    expect(result.usage?.inputBreakdown).toBeUndefined();
    expect(updateCalibrationFactor).toHaveBeenCalledTimes(1);
    expect(updateCalibrationFactor).toHaveBeenCalledWith(
      "session_test",
      100,
      expect.any(Number),
    );
  });

  it("sends only the measured PreparedStep request snapshot", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const request = {
      messages: [{ role: "user" as const, content: "Measured request" }],
      tools: [],
    };
    const prepared = {
      ...preparedStep(request.messages),
      request,
    };
    const lifecycle = new Lifecycle({
      contextManager: {
        ...createContextManagerMock(() => Promise.resolve(prepared)),
        prepareStep: vi.fn().mockResolvedValue(prepared),
      },
      llmClient: createSequentialFakeLLMClient(
        [[{ textDelta: "Done.", finishReason: "stop" }]],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_test",
        tools: [{ name: "must_not_leak", inputSchema: { type: "object" } }],
      }),
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject(request);
  });

  it("updates context calibration from provider prompt usage and the prepared heuristic", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const updatePartSpy = vi.spyOn(messageManager, "updatePart");
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValue(
        preparedStep(
          [{ role: "user", content: "Calibrate" }],
          SESSION_USAGE,
          321,
        ),
      );
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const contextManager = {
      ...createContextManagerMock(prepareStep),
      updateCalibrationFactor,
    };
    const lifecycle = new Lifecycle({
      contextManager,
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              finishReason: "stop",
              textDelta: "Done.",
              tokenUsage: {
                inputBreakdown: {
                  cacheRead: 300,
                  cacheWrite: 0,
                  observed: { cacheRead: true, cacheWrite: false },
                  uncached: 156,
                },
                inputTokens: 456,
                outputTokens: 50,
                totalTokens: 506,
              },
            },
          ],
        ],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_test",
      }),
    );

    expect(updateCalibrationFactor).toHaveBeenCalledWith(
      "session_test",
      456,
      321,
    );
    expect(result.usage).toEqual({
      inputBreakdown: {
        cacheRead: 300,
        cacheWrite: 0,
        observed: { cacheRead: true, cacheWrite: false },
        uncached: 156,
      },
      inputTokens: 456,
      outputTokens: 50,
      totalTokens: 506,
      usageComplete: true,
    });
    expect(updatePartSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        metadata: {
          sourceOrder: expect.any(Number) as number,
          tokenUsage: {
            inputBreakdown: {
              cacheRead: 300,
              cacheWrite: 0,
              observed: { cacheRead: true, cacheWrite: false },
              uncached: 156,
            },
            inputTokens: 456,
            outputTokens: 50,
            totalTokens: 506,
          },
        },
      }),
    );
    const storedUsage = (await messageManager.listBySession("session_test"))
      .flatMap((message) => message.parts)
      .map((part) => readTokenUsageMetadata(part.metadata))
      .find((usage) => usage !== undefined);
    expect(storedUsage).toEqual({
      inputBreakdown: {
        cacheRead: 300,
        cacheWrite: 0,
        observed: { cacheRead: true, cacheWrite: false },
        uncached: 156,
      },
      inputTokens: 456,
      outputTokens: 50,
      totalTokens: 506,
    });
  });

  it("pairs each successful step usage with that step's raw prepared heuristic", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValueOnce(
        preparedStep(
          [{ role: "user", content: "First" }],
          {
            ...SESSION_USAGE,
            currentTokens: 9_999,
          },
          111,
        ),
      )
      .mockResolvedValueOnce(
        preparedStep(
          [{ role: "user", content: "Second" }],
          {
            ...SESSION_USAGE,
            currentTokens: 8_888,
          },
          222,
        ),
      );
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const lifecycle = new Lifecycle({
      contextManager: {
        ...createContextManagerMock(prepareStep),
        updateCalibrationFactor,
      },
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              finishReason: "tool_calls",
              tokenUsage: {
                inputTokens: 400,
                outputTokens: 10,
                totalTokens: 410,
              },
              toolCallDeltas: [
                {
                  argumentsDelta: "{}",
                  id: "call_1",
                  index: 0,
                  name: "continue",
                },
              ],
            },
          ],
          [
            {
              finishReason: "stop",
              textDelta: "Done.",
              tokenUsage: {
                inputTokens: 700,
                outputTokens: 20,
                totalTokens: 720,
              },
            },
          ],
        ],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi
          .fn()
          .mockResolvedValue([
            { callId: "call_1", output: "ok", status: "success" },
          ]),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_pairing",
      }),
    );

    expect(updateCalibrationFactor.mock.calls).toEqual([
      ["session_pairing", 400, 111],
      ["session_pairing", 700, 222],
    ]);
    expect(result.usage).toEqual({
      inputTokens: 1_100,
      outputTokens: 30,
      totalTokens: 1_130,
      usageComplete: true,
    });
  });

  it("keeps a missing-usage step incomplete when a later step reports usage", async () => {
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const lifecycle = new Lifecycle({
      contextManager: {
        ...createContextManagerMock(
          vi
            .fn()
            .mockResolvedValue(
              preparedStep(
                [{ role: "user", content: "Continue" }],
                SESSION_USAGE,
                55,
              ),
            ),
        ),
        updateCalibrationFactor,
      },
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              finishReason: "tool_calls",
              toolCallDeltas: [
                {
                  argumentsDelta: "{}",
                  id: "call_1",
                  index: 0,
                  name: "continue",
                },
              ],
            },
          ],
          [
            {
              finishReason: "stop",
              textDelta: "Done.",
              tokenUsage: { inputTokens: 90, outputTokens: 9, totalTokens: 99 },
            },
          ],
        ],
        [],
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi
          .fn()
          .mockResolvedValue([
            { callId: "call_1", output: "ok", status: "success" },
          ]),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_missing",
      }),
    );
    const usageParts = (await messageManager.listBySession("session_missing"))
      .flatMap((message) => message.parts)
      .filter((part) => readTokenUsageMetadata(part.metadata) !== undefined);

    expect(result.usage).toEqual({
      inputTokens: 90,
      outputTokens: 9,
      totalTokens: 99,
      usageComplete: false,
    });
    expect(updateCalibrationFactor.mock.calls).toEqual([
      ["session_missing", 90, 55],
    ]);
    expect(usageParts).toHaveLength(1);
  });

  it("marks an earlier known subtotal incomplete when the next completion omits usage", async () => {
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const lifecycle = new Lifecycle({
      contextManager: {
        ...createContextManagerMock(
          vi
            .fn<ContextManager["prepareStep"]>()
            .mockResolvedValueOnce(
              preparedStep(
                [{ role: "user", content: "First" }],
                SESSION_USAGE,
                30,
              ),
            )
            .mockResolvedValueOnce(
              preparedStep(
                [{ role: "user", content: "Second" }],
                SESSION_USAGE,
                60,
              ),
            ),
        ),
        updateCalibrationFactor,
      },
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              finishReason: "tool_calls",
              tokenUsage: { inputTokens: 40, outputTokens: 4, totalTokens: 44 },
              toolCallDeltas: [
                {
                  argumentsDelta: "{}",
                  id: "call_1",
                  index: 0,
                  name: "continue",
                },
              ],
            },
          ],
          [{ finishReason: "stop" }],
        ],
        [],
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi
          .fn()
          .mockResolvedValue([
            { callId: "call_1", output: "ok", status: "success" },
          ]),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_interrupted",
      }),
    );

    expect(result).toMatchObject({
      success: true,
      terminalReason: "completed",
      usage: {
        inputTokens: 40,
        outputTokens: 4,
        totalTokens: 44,
        usageComplete: false,
      },
    });
    expect(updateCalibrationFactor.mock.calls).toEqual([
      ["session_interrupted", 40, 30],
    ]);
  });

  it("retries a partial EOF without completing or calibrating the discarded attempt", async () => {
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const lifecycle = new Lifecycle({
      contextManager: {
        ...createContextManagerMock(
          vi
            .fn<ContextManager["prepareStep"]>()
            .mockResolvedValueOnce(
              preparedStep(
                [{ role: "user", content: "First" }],
                SESSION_USAGE,
                30,
              ),
            )
            .mockResolvedValue(
              preparedStep(
                [{ role: "user", content: "Second" }],
                SESSION_USAGE,
                60,
              ),
            ),
        ),
        updateCalibrationFactor,
      },
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              finishReason: "tool_calls",
              tokenUsage: { inputTokens: 40, outputTokens: 4, totalTokens: 44 },
              toolCallDeltas: [
                {
                  argumentsDelta: "{}",
                  id: "call_1",
                  index: 0,
                  name: "continue",
                },
              ],
            },
          ],
          [{ textDelta: "partial" }],
          [{ textDelta: "retried", finishReason: "stop" }],
        ],
        [],
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi
          .fn()
          .mockResolvedValue([
            { callId: "call_1", output: "ok", status: "success" },
          ]),
      } as unknown as ToolSchedulerInstance,
    });

    const emitted: LifecycleEvent[] = [];
    const loop = lifecycle.run({
      directory: "D:/repo",
      modelId: "fake-model",
      sessionId: "session_partial_eof",
    });
    let next = await loop.next();
    while (!next.done) {
      emitted.push(next.value);
      next = await loop.next();
    }
    const messages = await messageManager.listBySession("session_partial_eof");
    const assistantMessages = messages.filter(
      (message) => message.info.role === "assistant",
    );

    expect(
      emitted.some(
        (event) =>
          event.type === "llm:delta" &&
          event.step === 2 &&
          event.delta === "partial",
      ),
    ).toBe(true);
    expect(
      emitted.filter(
        (event) => event.type === "llm:complete" && event.step === 2,
      ),
    ).toEqual([
      expect.objectContaining({ messageSnapshot: { content: "retried" } }),
    ]);
    expect(next.value).toMatchObject({
      finishReason: "stop",
      success: true,
      terminalReason: "completed",
      usage: {
        inputTokens: 40,
        outputTokens: 4,
        totalTokens: 44,
        usageComplete: false,
      },
    });
    expect(updateCalibrationFactor.mock.calls).toEqual([
      ["session_partial_eof", 40, 30],
    ]);
    expect(assistantMessages).toHaveLength(3);
    expect(
      assistantMessages[1]?.parts.some(
        (part) => readTokenUsageMetadata(part.metadata) !== undefined,
      ),
    ).toBe(false);
  });

  it("retains an earlier known subtotal when the next step has a controlled provider failure", async () => {
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const lifecycle = new Lifecycle({
      contextManager: {
        ...createContextManagerMock(
          vi
            .fn()
            .mockResolvedValue(
              preparedStep(
                [{ role: "user", content: "Continue" }],
                SESSION_USAGE,
                30,
              ),
            ),
        ),
        updateCalibrationFactor,
      },
      llmClient: createScriptedFakeLLMClient(
        [
          {
            events: [
              {
                finishReason: "tool_calls",
                tokenUsage: {
                  inputTokens: 40,
                  outputTokens: 4,
                  totalTokens: 44,
                },
                toolCallDeltas: [
                  {
                    argumentsDelta: "{}",
                    id: "call_1",
                    index: 0,
                    name: "continue",
                  },
                ],
              },
            ],
          },
          {
            error: new ProviderStreamInterruptedError(
              new Error("socket closed"),
            ),
          },
        ],
        [],
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi
          .fn()
          .mockResolvedValue([
            { callId: "call_1", output: "ok", status: "success" },
          ]),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_failure",
      }),
    );

    expect(result).toMatchObject({
      success: false,
      terminalReason: "provider_stream_interrupted",
      usage: {
        inputTokens: 40,
        outputTokens: 4,
        totalTokens: 44,
        usageComplete: false,
      },
    });
    expect(updateCalibrationFactor).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "retains known usage on an unclassified failure (after overflow=%s)",
    async (afterOverflow) => {
      const messageManager = createMessageManager({
        bus: createBus(),
        store: createInMemoryMessageStore(),
        idGenerator: createDeterministicIds(),
        now: () => 1_700_000_000_000,
      });
      const lifecycle = new Lifecycle({
        contextManager: createContextManagerMock(
          vi.fn().mockImplementation((input: { force?: boolean }) => {
            const prepared = preparedStep(
              [{ role: "user", content: "Continue" }],
              SESSION_USAGE,
              30,
            );
            return Promise.resolve(
              input.force ? compactedStep(prepared) : prepared,
            );
          }),
        ),
        llmClient: createScriptedFakeLLMClient(
          [
            {
              events: [
                {
                  finishReason: "tool_calls",
                  tokenUsage: {
                    inputTokens: 40,
                    outputTokens: 4,
                    totalTokens: 44,
                  },
                  toolCallDeltas: [
                    {
                      argumentsDelta: "{}",
                      id: "call_1",
                      index: 0,
                      name: "continue",
                    },
                  ],
                },
              ],
            },
            ...(afterOverflow
              ? [
                  {
                    error: Object.assign(
                      new Error("maximum context length exceeded"),
                      { code: "context_length_exceeded" },
                    ),
                  },
                ]
              : []),
            { error: new Error("unclassified failure") },
          ],
          [],
        ),
        messageManager,
        toolScheduler: {
          executeBatch: vi
            .fn()
            .mockResolvedValue([
              { callId: "call_1", output: "ok", status: "success" },
            ]),
        } as unknown as ToolSchedulerInstance,
      });

      const { result } = await consumeLifecycleEvents(
        lifecycle.run({
          directory: "D:/repo",
          modelId: "fake-model",
          sessionId: "session_throw",
        }),
      );
      expect(result).toMatchObject({
        success: false,
        finalResponse: "The response could not be completed. Please try again.",
        failureCause: {
          name: "ProviderRequestError",
          cause: new Error("unclassified failure"),
        },
        usage: {
          inputTokens: 40,
          outputTokens: 4,
          totalTokens: 44,
          usageComplete: false,
        },
      });
    },
  );

  it.each([false, true])(
    "persists tool-only and hybrid usage once per step (child=%s)",
    async (isSubagent) => {
      const scope = isSubagent
        ? { contextScopeId: "child_scope", isSubagent: true }
        : {};
      const requests: InterfaceProviderRequest[] = [];
      const messageManager = createMessageManager({
        bus: createBus(),
        store: createInMemoryMessageStore(),
        idGenerator: createDeterministicIds(),
        now: () => 1_700_000_000_000,
      });
      const toolOnlyUsage = {
        inputBreakdown: {
          cacheRead: 20,
          cacheWrite: 10,
          observed: { cacheRead: true, cacheWrite: true },
          uncached: 20,
        },
        inputTokens: 50,
        outputTokens: 2,
        totalTokens: 52,
      } as const;
      const hybridUsage = {
        inputBreakdown: {
          cacheRead: 80,
          cacheWrite: 5,
          observed: { cacheRead: true, cacheWrite: true },
          uncached: 15,
        },
        inputTokens: 100,
        outputTokens: 5,
        totalTokens: 105,
      } as const;
      const prepareStep = vi
        .fn<ContextManager["prepareStep"]>()
        .mockResolvedValue(
          preparedStep([{ role: "user", content: "Run both tools" }]),
        );
      const lifecycle = new Lifecycle({
        contextManager: createContextManagerMock(prepareStep),
        llmClient: createSequentialFakeLLMClient(
          [
            [
              {
                finishReason: "tool_calls",
                tokenUsage: toolOnlyUsage,
                toolCallDeltas: [
                  {
                    argumentsDelta: '{"path":"README.md"}',
                    id: "call_read",
                    index: 0,
                    name: "read_file",
                  },
                  {
                    argumentsDelta: '{"path":"."}',
                    id: "call_list",
                    index: 1,
                    name: "list_files",
                  },
                ],
              },
            ],
            [
              {
                finishReason: "tool_calls",
                textDelta: "I will run both tools again.",
                tokenUsage: hybridUsage,
                toolCallDeltas: [
                  {
                    argumentsDelta: '{"path":"README.md"}',
                    id: "call_read_again",
                    index: 0,
                    name: "read_file",
                  },
                  {
                    argumentsDelta: '{"path":"."}',
                    id: "call_list_again",
                    index: 1,
                    name: "list_files",
                  },
                ],
              },
            ],
            [{ finishReason: "stop", textDelta: "Done." }],
          ],
          requests,
        ),
        messageManager,
        toolScheduler: {
          executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(
            ({ calls }) =>
              Promise.resolve(
                calls.map((call) => ({
                  callId: call.callId,
                  output: "ok",
                  status: "success" as const,
                })),
              ),
          ),
        } as unknown as ToolSchedulerInstance,
      });

      await consumeLifecycleEvents(
        lifecycle.run({
          directory: "D:/repo",
          modelId: "fake-model",
          sessionId: "session_hybrid",
          ...scope,
        }),
      );

      const parts = (
        await messageManager.listBySession("session_hybrid", {
          contextScopeId: scope.contextScopeId,
        })
      ).flatMap((message) => message.parts);
      const usageParts = parts
        .map((part) => ({
          part,
          usage: readTokenUsageMetadata(part.metadata),
        }))
        .filter((entry) => entry.usage !== undefined);

      expect(usageParts).toHaveLength(2);
      expect(
        parts.every((part) => part.contextScopeId === scope.contextScopeId),
      ).toBe(true);
      const missingUsagePart = parts.find(
        (part) => part.type === "text" && part.text === "Done.",
      );
      expect(missingUsagePart).toBeDefined();
      expect(missingUsagePart?.metadata?.tokenUsage).toBeUndefined();
      const toolOnlyUsagePart = usageParts.find(
        (entry) => entry.usage?.inputTokens === toolOnlyUsage.inputTokens,
      );
      expect(toolOnlyUsagePart?.part).toMatchObject({
        callId: "call_read",
        type: "tool",
      });
      expect(toolOnlyUsagePart?.usage).toEqual(toolOnlyUsage);
      const hybridUsagePart = usageParts.find(
        (entry) => entry.usage?.inputTokens === hybridUsage.inputTokens,
      );
      expect(hybridUsagePart?.part.type).toBe("text");
      expect(hybridUsagePart?.usage).toEqual(hybridUsage);
    },
  );

  it("reports truncation during the final response with the saved body", async () => {
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const lifecycle = new Lifecycle({
      contextManager: {
        ...createContextManagerMock(
          vi
            .fn<ContextManager["prepareStep"]>()
            .mockResolvedValue(
              preparedStep(
                [{ role: "user", content: "Answer fully" }],
                SESSION_USAGE,
                75,
              ),
            ),
        ),
        updateCalibrationFactor,
      },
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              textDelta: "partial answer",
              finishReason: "length",
              tokenUsage: {
                inputTokens: 150,
                outputTokens: 12,
                totalTokens: 162,
              },
            },
          ],
        ],
        [],
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_output_length",
        maxSteps: 1,
      }),
    );

    expect(result).toMatchObject({
      finalResponse:
        "Model output hit the token limit during the final response.",
      partialResponse: "partial answer",
      finishReason: "error",
      success: false,
      terminalReason: "output_length",
      usage: {
        inputTokens: 150,
        outputTokens: 12,
        totalTokens: 162,
        usageComplete: true,
      },
    });
    expect(updateCalibrationFactor.mock.calls).toEqual([
      ["session_output_length", 150, 75],
    ]);
  });

  it("retains only partial Run usage when cancellation precedes stream exhaustion", async () => {
    const abortController = new AbortController();
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const llmClient: LLMClientInstance<FakeSdkClient> = {
      provider: {
        id: "fake",
        kind: "openai-compatible",
        client: { kind: "fake" },
        streamResponse: () =>
          Promise.resolve(
            (async function* (): AsyncGenerator<
              InterfaceProviderStreamEvent,
              void,
              unknown
            > {
              yield await Promise.resolve({
                finishReason: "stop",
                textDelta: "partial",
                tokenUsage: {
                  inputTokens: 80,
                  outputTokens: 6,
                  totalTokens: 86,
                },
              });
              abortController.abort();
            })(),
          ),
        isAbortError: () => false,
      },
      config: {
        provider: "fake",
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
        apiKeyEnv: "FAKE_API_KEY",
        baseUrl: "https://example.invalid/v1",
        interfaceProvider: "openai-compatible",
        temperature: 0,
        maxTokens: 128,
      },
    };
    const lifecycle = new Lifecycle({
      contextManager: {
        ...createContextManagerMock(
          vi
            .fn()
            .mockResolvedValue(
              preparedStep(
                [{ role: "user", content: "Abort" }],
                SESSION_USAGE,
                50,
              ),
            ),
        ),
        updateCalibrationFactor,
      },
      llmClient,
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn(),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_abort_usage",
        signal: abortController.signal,
      }),
    );

    expect(result).toMatchObject({
      success: false,
      terminalReason: "cancelled",
      usage: {
        inputTokens: 80,
        outputTokens: 6,
        totalTokens: 86,
        usageComplete: false,
      },
    });
    expect(updateCalibrationFactor.mock.calls).toEqual([]);
  });

  it("passes context scope through prepare, calibration, and assistant messages", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const createMessageSpy = vi.spyOn(messageManager, "createMessage");
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValue(
        preparedStep(
          [{ role: "user", content: "Scoped turn" }],
          SESSION_USAGE,
          42,
        ),
      );
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const contextManager = {
      ...createContextManagerMock(prepareStep),
      updateCalibrationFactor,
    };
    const lifecycle = new Lifecycle({
      contextManager,
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              finishReason: "stop",
              textDelta: "Done.",
              tokenUsage: {
                inputTokens: 50,
                outputTokens: 5,
                totalTokens: 55,
              },
            },
          ],
        ],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    const events = await consumeLifecycleEventObjects(
      lifecycle.run({
        contextScopeId: "subagent_1",
        directory: "D:/repo",
        isSubagent: true,
        modelId: "fake-model",
        sessionId: "child_1",
      }),
    );

    expect(prepareStep).toHaveBeenCalledWith(
      expect.objectContaining({
        contextScopeId: "subagent_1",
        directory: "D:/repo",
        isSubagent: true,
        modelId: "fake-model",
        sessionId: "child_1",
      }),
    );
    expect(createMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        contextScopeId: "subagent_1",
        role: "assistant",
        sessionId: "child_1",
      }),
    );
    expect(updateCalibrationFactor).toHaveBeenCalledWith(
      "child_1",
      50,
      42,
      "subagent_1",
    );
    expect(events.every((event) => event.contextScopeId === "subagent_1")).toBe(
      true,
    );
    const scopedUsageParts = (await messageManager.listBySession("child_1"))
      .flatMap((message) => message.parts)
      .filter((part) => readTokenUsageMetadata(part.metadata) !== undefined);
    expect(scopedUsageParts).toHaveLength(1);
    expect(scopedUsageParts[0]).toMatchObject({
      contextScopeId: "subagent_1",
    });
    expect(readTokenUsageMetadata(scopedUsageParts[0]?.metadata)).toEqual({
      inputTokens: 50,
      outputTokens: 5,
      totalTokens: 55,
    });
  });

  it("emits reasoning events and passes active reasoning to the next tool-loop prepare", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValueOnce(
        preparedStep([{ role: "user", content: "Read README" }]),
      )
      .mockResolvedValueOnce(
        preparedStep([
          { role: "user", content: "Read README" },
          {
            content: null,
            role: "assistant",
            toolCalls: [
              {
                callId: "call_read",
                argumentsJson: '{"path":"README.md"}',
                name: "read_file",
              },
            ],
          },
          {
            content: "README contents",
            role: "tool",
            callId: "call_read",
          },
        ]),
      );
    const appendPartSpy = vi.spyOn(messageManager, "appendPart");
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createSequentialFakeLLMClient(
        [
          [
            { reasoningTextDelta: "think " },
            { reasoningTextDelta: "about README" },
            {
              toolCallDeltas: [
                {
                  argumentsDelta: '{"path":"README.md"}',
                  id: "call_read",
                  index: 0,
                  name: "read_file",
                },
              ],
              finishReason: "tool_calls",
            },
          ],
          [{ textDelta: "Done.", finishReason: "stop" }],
        ],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(
          ({ calls }) =>
            Promise.resolve(
              calls.map((call) => ({
                callId: call.callId,
                output: "README contents",
                status: "success" as const,
              })),
            ),
        ),
      } as unknown as ToolSchedulerInstance,
    });

    const emitted: LifecycleEvent[] = [];
    const loop = lifecycle.run({
      directory: "D:/repo",
      modelId: "fake-model",
      sessionId: "session_test",
      runId: "run-real",
    });
    let next = await loop.next();
    while (!next.done) {
      emitted.push(next.value);
      next = await loop.next();
    }

    const reasoningEvents = emitted.filter(
      (
        event,
      ): event is Extract<
        LifecycleEvent,
        { type: "llm:reasoning-delta" | "llm:reasoning-end" }
      > =>
        event.type === "llm:reasoning-delta" ||
        event.type === "llm:reasoning-end",
    );
    expect(reasoningEvents).toEqual([
      {
        content: "think ",
        delta: "think ",
        messageId: prepareStep.mock.calls[0][0].reminderAnchorId,
        runId: "run-real",
        partId: expect.any(String) as string,
        sessionId: "session_test",
        step: 1,
        timestamp: expect.any(Number) as number,
        type: "llm:reasoning-delta",
      },
      {
        content: "think about README",
        delta: "about README",
        messageId: prepareStep.mock.calls[0][0].reminderAnchorId,
        runId: "run-real",
        partId: expect.any(String) as string,
        sessionId: "session_test",
        step: 1,
        timestamp: expect.any(Number) as number,
        type: "llm:reasoning-delta",
      },
      {
        content: "think about README",
        messageId: prepareStep.mock.calls[0][0].reminderAnchorId,
        runId: "run-real",
        partId: expect.any(String) as string,
        sessionId: "session_test",
        step: 1,
        timestamp: expect.any(Number) as number,
        type: "llm:reasoning-end",
        endReason: "normal",
      },
    ]);
    const saved = (await messageManager.listBySession("session_test"))[0];
    expect(saved.parts).toContainEqual(
      expect.objectContaining({
        type: "reasoning",
        text: "think about README",
        endReason: "normal",
        id: reasoningEvents[0]?.partId,
      }),
    );
    for (const event of emitted.filter(
      (event) =>
        event.type === "llm:delta" ||
        event.type === "tool:start" ||
        event.type === "tool:result",
    )) {
      expect(event).toMatchObject({
        runId: "run-real",
        messageId: expect.any(String) as string,
        partId: expect.any(String) as string,
      });
    }
    expect(appendPartSpy).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ type: "reasoning" }),
    );
    expect(prepareStep).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        activeReasoningByMessageId: new Map([
          ["message_1", "think about README"],
        ]),
        directory: "D:/repo",
        isSubagent: undefined,
        modelId: "fake-model",
        sessionId: "session_test",
      }),
    );
    expect(next.value).toMatchObject({
      finalResponse: "Done.",
      finishReason: "stop",
      success: true,
    });
  });

  it("does not persist the empty-response placeholder after a reasoning-only stop frame", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValue(preparedStep([{ role: "user", content: "Think" }]));
    const appendPartSpy = vi.spyOn(messageManager, "appendPart");
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createSequentialFakeLLMClient(
        [
          [
            { reasoningTextDelta: "thinking" },
            {
              finishReason: "stop",
              tokenUsage: {
                inputTokens: 7,
                outputTokens: 1,
                totalTokens: 8,
              },
            },
          ],
        ],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    const emitted: LifecycleEvent[] = [];
    const loop = lifecycle.run({
      directory: "D:/repo",
      modelId: "fake-model",
      sessionId: "session_test",
    });
    let next = await loop.next();
    while (!next.done) {
      emitted.push(next.value);
      next = await loop.next();
    }

    expect(appendPartSpy).not.toHaveBeenCalled();
    const messages = await messageManager.listBySession("session_test");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.info.role).toBe("assistant");
    expect(messages[0]?.parts).toEqual([
      expect.objectContaining({
        type: "reasoning",
        text: "thinking",
        endReason: "normal",
      }),
    ]);
    expect(next.value).toMatchObject({
      finalResponse: "",
      finishReason: "stop",
      success: true,
      usage: {
        inputTokens: 7,
        outputTokens: 1,
        totalTokens: 8,
        usageComplete: true,
      },
    });
    expect(
      emitted.some(
        (event) =>
          event.type === "llm:delta" && event.content === "(Empty response)",
      ),
    ).toBe(false);
  });

  it("preserves the subagent scope across tool steps and the final reply", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValue(preparedStep([{ role: "user", content: "Continue" }]));
    const executeBatch = vi.fn<ToolSchedulerInstance["executeBatch"]>(
      ({ calls }) =>
        Promise.resolve(
          calls.map((call) => ({
            callId: call.callId,
            output: "ok",
            status: "success" as const,
          })),
        ),
    );
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              toolCallDeltas: [
                {
                  argumentsDelta: '{"value":1}',
                  id: "call_one",
                  index: 0,
                  name: "compute",
                },
              ],
              finishReason: "tool_calls",
            },
          ],
          [
            {
              toolCallDeltas: [
                {
                  argumentsDelta: '{"value":2}',
                  id: "call_two",
                  index: 0,
                  name: "compute",
                },
              ],
              finishReason: "tool_calls",
            },
          ],
          [{ textDelta: "done", finishReason: "stop" }],
        ],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch,
      } as unknown as ToolSchedulerInstance,
    });
    const params: LifecycleSessionParams = {
      contextScopeId: "subagent_1",
      directory: "D:/repo",
      isSubagent: true,
      modelId: "fake-model",
      sessionId: "session_test",
    };

    const { events, result } = await consumeLifecycleEvents(
      lifecycle.run(params),
    );

    expect(requests).toHaveLength(3);
    expect(events.filter((event) => event === "turn:start")).toHaveLength(1);
    expect(events.filter((event) => event === "turn:end")).toHaveLength(1);
    expect(executeBatch.mock.calls.flatMap(([batch]) => batch.calls)).toEqual([
      expect.objectContaining({ contextScopeId: "subagent_1" }),
      expect.objectContaining({ contextScopeId: "subagent_1" }),
    ]);
    expect(result).toMatchObject({
      finishReason: "stop",
      success: true,
    });
  });

  it("uses the final maxSteps model step for text-only finalization", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValueOnce(
        preparedStep([{ role: "user", content: "Do bounded work" }]),
      )
      .mockResolvedValueOnce(
        preparedStep([
          { role: "user", content: "Do bounded work" },
          {
            content: null,
            role: "assistant",
            toolCalls: [
              {
                callId: "call_read",
                argumentsJson: '{"path":"README.md"}',
                name: "read_file",
              },
            ],
          },
          {
            content: "README contents",
            role: "tool",
            callId: "call_read",
          },
        ]),
      );
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              toolCallDeltas: [
                {
                  argumentsDelta: '{"path":"README.md"}',
                  id: "call_read",
                  index: 0,
                  name: "read_file",
                },
              ],
              finishReason: "tool_calls",
            },
          ],
          [{ textDelta: "Summary after limit.", finishReason: "stop" }],
        ],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(
          ({ calls }) =>
            Promise.resolve(
              calls.map((call) => ({
                callId: call.callId,
                output: "README contents",
                status: "success" as const,
              })),
            ),
        ),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        maxSteps: 2,
        modelId: "fake-model",
        sessionId: "session_test",
        tools: [{ name: "read_file", inputSchema: { type: "object" } }],
      }),
    );

    expect(requests).toHaveLength(2);
    expect(requests[0]?.tools).toHaveLength(1);
    expect(requests[1]?.tools).toEqual([]);
    expect(requests[1]?.messages.at(-1)).toMatchObject({
      role: "user",
      content: expect.stringContaining(
        "Maximum lifecycle steps reached",
      ) as string,
    });
    expect(
      requests[1]?.messages.filter(
        (message) =>
          typeof message.content === "string" &&
          message.content.includes("Maximum lifecycle steps reached"),
      ),
    ).toHaveLength(1);
    expect(prepareStep).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        tailDirectives: [
          expect.objectContaining({
            role: "user",
            content: expect.stringContaining(
              "Maximum lifecycle steps reached",
            ) as string,
          }),
        ],
        toolNames: ["read_file"],
        tools: [],
      }),
    );
    expect(requests[1]?.messages.at(-1)?.content).toContain(
      "<system-reminder>",
    );
    expect(requests[1]?.messages.at(-1)?.content).toContain(
      "Tools are disabled",
    );
    const stored = await messageManager.listBySession("session_test");
    expect(
      stored
        .flatMap((message) => message.parts)
        .some(
          (part) =>
            part.type === "text" &&
            part.text.includes("Maximum lifecycle steps reached"),
        ),
    ).toBe(false);
    expect(result).toMatchObject({
      finalResponse: "Summary after limit.",
      finishReason: "stop",
      success: true,
      terminalReason: "max_steps_finalized",
    });
  });

  it("fails when the final maxSteps finalization step still requests a tool", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValue(
        preparedStep([{ role: "user", content: "Finish within one step" }]),
      );
    const resolveTools = vi.fn();
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              toolCallDeltas: [
                {
                  argumentsDelta: '{"path":"README.md"}',
                  id: "call_read",
                  index: 0,
                  name: "read_file",
                },
              ],
              finishReason: "tool_calls",
            },
          ],
        ],
        requests,
      ),
      messageManager,
      resolveTools,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        maxSteps: 1,
        modelId: "fake-model",
        sessionId: "session_test",
        tools: [{ name: "read_file", inputSchema: { type: "object" } }],
      }),
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools).toEqual([]);
    expect(resolveTools).toHaveBeenCalledOnce();
    expect(prepareStep).toHaveBeenCalledWith(
      expect.objectContaining({
        toolDefinitions: [],
        toolNames: ["read_file"],
        tools: [],
      }),
    );
    expect(result).toMatchObject({
      finishReason: "error",
      success: false,
      terminalReason: "max_steps_finalization_requested_tool",
    });
  });

  it("clamps non-positive maxSteps to a single finalization step", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValue(
        preparedStep([{ role: "user", content: "Quick question" }]),
      );
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createSequentialFakeLLMClient(
        [[{ textDelta: "Clamped summary.", finishReason: "stop" }]],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        maxSteps: 0,
        modelId: "fake-model",
        sessionId: "session_test",
        tools: [{ name: "read_file", inputSchema: { type: "object" } }],
      }),
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools).toEqual([]);
    expect(result).toMatchObject({
      finalResponse: "Clamped summary.",
      success: true,
      terminalReason: "max_steps_finalized",
    });
  });

  it("classifies tool-call finish events without parsed calls as tool parse failures", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValue(
        preparedStep([{ role: "user", content: "Use a tool" }]),
      );
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createSequentialFakeLLMClient(
        [[{ finishReason: "tool_calls" }]],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_test",
      }),
    );

    expect(result).toMatchObject({
      finishReason: "error",
      success: false,
      terminalReason: "tool_parse_failure",
    });
  });

  it("stops before the model step when the signal aborts during prepareStep", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const abortController = new AbortController();
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockImplementation(() => {
        abortController.abort();
        return Promise.resolve(
          preparedStep([{ role: "user", content: "Do not send this" }]),
        );
      });
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createSequentialFakeLLMClient(
        [[{ textDelta: "Should not run.", finishReason: "stop" }]],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    const { events, result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_test",
        signal: abortController.signal,
      }),
    );

    expect(prepareStep).toHaveBeenCalledTimes(1);
    expect(prepareStep.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    expect(prepareStep.mock.calls[0]?.[0].signal?.reason).toBe(
      abortController.signal.reason,
    );
    expect(requests).toHaveLength(0);
    expect(events).toEqual(["turn:start", "context:prepared", "turn:end"]);
    expect(result).toMatchObject({
      finishReason: "error",
      success: false,
      terminalReason: "cancelled",
    });
    expect(result.usage).toBeUndefined();
  });

  it("persists partial tool output when a running tool is cancelled", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValue(preparedStep([{ role: "user", content: "Run bash" }]));
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              toolCallDeltas: [
                {
                  argumentsDelta: '{"command":"long-running-command"}',
                  id: "call_bash",
                  index: 0,
                  name: "bash",
                },
              ],
              finishReason: "tool_calls",
            },
          ],
          [{ textDelta: "cancelled tool", finishReason: "stop" }],
        ],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi
          .fn<ToolSchedulerInstance["executeBatch"]>()
          .mockImplementation((batch) =>
            deliverFixtureResults(batch, [
              {
                callId: "call_bash",
                output: "partial stdout before abort",
                status: "cancelled",
              },
            ]),
          ),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_test",
      }),
    );
    const messages = await messageManager.listBySession("session_test");
    const toolPart = messages
      .flatMap((message) => message.parts)
      .find((part) => part.type === "tool" && part.callId === "call_bash");

    if (toolPart?.type !== "tool") {
      throw new Error("Expected persisted tool part");
    }
    expect(toolPart.state).toMatchObject({
      error: "Tool execution aborted by user",
      output: "partial stdout before abort",
      status: "aborted",
    });
    expect(result).toMatchObject({
      finishReason: "stop",
      success: true,
    });
  });

  it("force prepares and retries once when the provider reports context overflow", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const initialMessages: PreparedModelRequest["messages"] = [
      { role: "user", content: "Summarize a very large project" },
    ];
    const forcedMessages: PreparedModelRequest["messages"] = [
      { role: "user", content: "Summarize the compacted project state" },
    ];
    const initialSnapshotTools = [
      { name: "initial_snapshot_tool", inputSchema: { type: "object" } },
    ];
    const forcedSnapshotTools: PreparedModelRequest["tools"] = [];
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValueOnce(
        preparedStep(initialMessages, SESSION_USAGE, 111, initialSnapshotTools),
      )
      .mockImplementationOnce((input) => {
        input.onCompactionStarted?.();
        return Promise.resolve(
          compactedStep(
            preparedStep(
              forcedMessages,
              SESSION_USAGE,
              222,
              forcedSnapshotTools,
            ),
          ),
        );
      });
    const overflowError = Object.assign(
      new Error("maximum context length exceeded"),
      { code: "context_length_exceeded" },
    );
    const resolvedTools = [
      { name: "read_file", inputSchema: { type: "object" } },
    ];
    const resolvedToolDefinitions = [
      {
        category: "readonly" as const,
        description: "Read a file",
        name: "read_file",
        parameters: { type: "object" },
        source: "builtin" as const,
      },
    ];
    const resolveTools = vi.fn().mockResolvedValue({
      definitions: resolvedToolDefinitions,
      requestTools: resolvedTools,
    });
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const lifecycle = new Lifecycle({
      contextManager: {
        ...createContextManagerMock(prepareStep, {
          assembleRequestFromInput: false,
        }),
        updateCalibrationFactor,
      },
      llmClient: createFailThenSucceedLLMClient({
        error: overflowError,
        events: [
          {
            textDelta: "Recovered.",
            finishReason: "stop",
            tokenUsage: { inputTokens: 500, outputTokens: 8, totalTokens: 508 },
          },
        ],
        requests,
      }),
      messageManager,
      resolveTools,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    const { events, result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_test",
      }),
    );

    expect(prepareStep).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        directory: "D:/repo",
        isSubagent: undefined,
        modelId: "fake-model",
        sessionId: "session_test",
        toolDefinitions: resolvedToolDefinitions,
        tools: resolvedTools,
      }),
    );
    expect(prepareStep).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        directory: "D:/repo",
        force: true,
        isSubagent: undefined,
        modelId: "fake-model",
        sessionId: "session_test",
        toolDefinitions: resolvedToolDefinitions,
        tools: resolvedTools,
      }),
    );
    expect(resolveTools).toHaveBeenCalledTimes(1);
    expect(prepareStep.mock.calls[0]?.[0].tools).toBe(resolvedTools);
    expect(prepareStep.mock.calls[1]?.[0].tools).toBe(resolvedTools);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.tools).toBe(initialSnapshotTools);
    expect(requests[1]?.tools).toBe(forcedSnapshotTools);
    expect(requests[0]?.messages).toEqual(initialMessages);
    expect(requests[1]?.messages).toEqual(forcedMessages);
    const anchors = prepareStep.mock.calls.map(
      ([input]) => input.reminderAnchorId,
    );
    expect(anchors[0]).toEqual(expect.any(String));
    expect(anchors[1]).toEqual(expect.any(String));
    expect(anchors[0]).not.toBe(anchors[1]);
    expect(
      (await messageManager.listBySession("session_test"))
        .filter((message) => message.info.role === "assistant")
        .map((message) => message.info.id),
    ).toEqual(anchors);
    expect(updateCalibrationFactor.mock.calls).toEqual([
      ["session_test", 500, 222],
    ]);
    expect(events).toEqual([
      "turn:start",
      "context:prepared",
      "llm:start",
      "context:compacting",
      "context:prepared",
      "llm:start",
      "llm:delta",
      "llm:complete",
      "turn:end",
    ]);
    const persistedMessages =
      await messageManager.listBySession("session_test");
    expect(
      persistedMessages.some(
        (message) =>
          message.info.role === "assistant" && message.info.finish === "error",
      ),
    ).toBe(true);
    expect(result).toMatchObject({
      finalResponse: "Recovered.",
      finishReason: "stop",
      success: true,
      usage: {
        inputTokens: 500,
        outputTokens: 8,
        totalTokens: 508,
        usageComplete: false,
      },
    });
  });

  it("force prepares and retries when context overflow happens after multiple tool steps", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const overflowError = Object.assign(
      new Error("maximum context length exceeded"),
      { code: "context_length_exceeded" },
    );
    const stepOneMessages: PreparedModelRequest["messages"] = [
      { role: "user", content: "Start a long tool chain" },
    ];
    const stepTwoMessages: PreparedModelRequest["messages"] = [
      { role: "user", content: "Continue after first tool" },
    ];
    const stepThreeMessages: PreparedModelRequest["messages"] = [
      { role: "user", content: "Continue after second tool" },
    ];
    const forcedMessages: PreparedModelRequest["messages"] = [
      { role: "user", content: "Continue after forced compaction" },
    ];
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValueOnce(preparedStep(stepOneMessages))
      .mockResolvedValueOnce(preparedStep(stepTwoMessages))
      .mockResolvedValueOnce(preparedStep(stepThreeMessages))
      .mockResolvedValueOnce(compactedStep(preparedStep(forcedMessages)));
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createScriptedFakeLLMClient(
        [
          {
            events: [
              {
                toolCallDeltas: [
                  {
                    argumentsDelta: '{"value":1}',
                    id: "call_one",
                    index: 0,
                    name: "compute",
                  },
                ],
                finishReason: "tool_calls",
              },
            ],
          },
          {
            events: [
              {
                toolCallDeltas: [
                  {
                    argumentsDelta: '{"value":2}',
                    id: "call_two",
                    index: 0,
                    name: "compute",
                  },
                ],
                finishReason: "tool_calls",
              },
            ],
          },
          { error: overflowError },
          { events: [{ textDelta: "Recovered late.", finishReason: "stop" }] },
        ],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(
          ({ calls }) =>
            Promise.resolve(
              calls.map((call) => ({
                callId: call.callId,
                output: "ok",
                status: "success" as const,
              })),
            ),
        ),
      } as unknown as ToolSchedulerInstance,
    });

    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        modelId: "fake-model",
        sessionId: "session_test",
      }),
    );

    expect(prepareStep).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({ force: true }),
    );
    expect(requests).toHaveLength(4);
    expect(requests[0]?.messages).toEqual(stepOneMessages);
    expect(requests[1]?.messages).toEqual(stepTwoMessages);
    expect(requests[2]?.messages).toEqual(stepThreeMessages);
    expect(requests[3]?.messages).toEqual(forcedMessages);
    expect(result).toMatchObject({
      finalResponse: "Recovered late.",
      finishReason: "stop",
      success: true,
    });
  });

  it.each([undefined, 400])(
    "does not retry non-overflow provider errors (status %s)",
    async (status) => {
      const requests: InterfaceProviderRequest[] = [];
      const messageManager = createMessageManager({
        bus: createBus(),
        store: createInMemoryMessageStore(),
        idGenerator: createDeterministicIds(),
        now: () => 1_700_000_000_000,
      });
      const prepareStep = vi
        .fn<ContextManager["prepareStep"]>()
        .mockResolvedValue(
          preparedStep([{ role: "user", content: "Say hello" }]),
        );
      const providerError =
        status === undefined
          ? new Error("network down")
          : Object.assign(new Error("Concurrent requests exceeded the limit"), {
              status,
            });
      const lifecycle = new Lifecycle({
        contextManager: createContextManagerMock(prepareStep),
        llmClient: createRejectingSequenceLLMClient({
          errors: [providerError],
          requests,
        }),
        messageManager,
        toolScheduler: {
          executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
        } as unknown as ToolSchedulerInstance,
      });

      const { result } = await consumeLifecycleEvents(
        lifecycle.run({
          directory: "D:/repo",
          modelId: "fake-model",
          sessionId: "session_test",
        }),
      );
      expect(result).toMatchObject({
        success: false,
        finalResponse:
          status === undefined
            ? "The response could not be completed. Please try again."
            : "The model rejected the request. Check the model configuration.",
        failureCause:
          status === undefined
            ? { name: "ProviderRequestError", cause: providerError }
            : providerError,
        usage: { usageComplete: false },
      });

      expect(prepareStep).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(1);
    },
  );

  it("returns a structured result when retryable provider errors exhaust retries", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const diagnostics: Readonly<Record<string, unknown>>[] = [];
    const logger: Logger = {
      emit(definition, payload): void {
        diagnostics.push(
          encodeDiagnosticEvent(
            definition,
            payload,
            { roots: {} },
            "2026-11-11",
          ).record,
        );
        throw new Error("unavailable diagnostic sink");
      },
    };
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValue(
        preparedStep([{ role: "user", content: "Say hello" }]),
      );
    const retryableErrors = Array.from({ length: 6 }, () =>
      Object.assign(
        new Error(
          "Concurrent requests exceeded limit; Authorization: Bearer sk-test-secret",
        ),
        {
          headers: { "retry-after-ms": "0" },
          status: 429,
          code: "rate_limit_exceeded",
          request_id: "req_0123456789abcdef",
        },
      ),
    );
    const lifecycle = new Lifecycle({
      logger,
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createRejectingSequenceLLMClient({
        errors: retryableErrors,
        requests,
      }),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    const { events, result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        runId: "provider-test",
        modelId: "fake-model",
        sessionId: "session_test",
      }),
    );

    expect(events.filter((event) => event === "llm:retrying")).toHaveLength(5);
    expect(prepareStep).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(6);
    expect(
      requests.every(
        (request) =>
          JSON.stringify(request.messages) ===
          JSON.stringify([{ role: "user", content: "Say hello" }]),
      ),
    ).toBe(true);
    expect(result).toMatchObject({
      finalResponse:
        "Requests are temporarily limited. Please try again later.",
      finishReason: "error",
      success: false,
      terminalReason: "provider_retry_exhausted",
    });
    const records = await messageManager.listBySession("session_test");
    const saved = records.find((record) => record.info.role === "assistant");
    expect(saved?.info).toMatchObject({
      error: {
        name: "APIError",
        statusCode: 429,
        message: result.finalResponse,
      },
    });
    expect(normalizeRunError(result.failureCause).message).toBe(
      result.finalResponse,
    );
    expect(diagnostics).toHaveLength(6);
    expect(diagnostics.map((record) => record.retryScheduled)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
    expect(new Set(diagnostics.map((record) => record.operationId)).size).toBe(
      6,
    );
    expect(diagnostics[0]).toMatchObject({
      event: "llm.request.failed",
      kind: "rate_limit",
      statusCode: 429,
      upstreamCode: "rate_limit_exceeded",
      upstreamReason: "concurrency_limit",
      upstreamId: "req_0123456789abcdef",
      retryDelayMs: 0,
    });
    expect(JSON.stringify(diagnostics)).not.toMatch(
      /sk-test-secret|Bearer|Say hello/u,
    );
    expect(JSON.stringify(records)).not.toMatch(
      /upstreamCode|upstreamReason|upstreamId|retryDelayMs|sk-test-secret/u,
    );
  });

  it("fails clearly when a final-step overflow retry also overflows", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const overflowError = Object.assign(
      new Error("maximum context length exceeded"),
      { code: "context_length_exceeded" },
    );
    const prepareStep = vi
      .fn<ContextManager["prepareStep"]>()
      .mockResolvedValueOnce(
        preparedStep([{ role: "user", content: "Huge input" }]),
      )
      .mockResolvedValueOnce(
        compactedStep(
          preparedStep([{ role: "user", content: "Compacted huge input" }]),
        ),
      );
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createRejectingSequenceLLMClient({
        errors: [overflowError, overflowError],
        requests,
      }),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn<ToolSchedulerInstance["executeBatch"]>(),
      } as unknown as ToolSchedulerInstance,
    });

    const { events, result } = await consumeLifecycleEvents(
      lifecycle.run({
        directory: "D:/repo",
        maxSteps: 1,
        modelId: "fake-model",
        sessionId: "session_test",
      }),
    );

    expect(prepareStep).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ force: true }),
    );
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.tools?.length === 0)).toBe(true);
    for (const request of requests) {
      expect(
        request.messages.filter(
          (message) =>
            typeof message.content === "string" &&
            message.content.includes("Maximum lifecycle steps reached"),
        ),
      ).toHaveLength(1);
    }
    expect(events).toEqual([
      "turn:start",
      "context:prepared",
      "llm:start",
      "context:prepared",
      "llm:start",
      "turn:end",
    ]);
    expect(result).toMatchObject({
      finalResponse: "Context overflow after forced compaction retry",
      finishReason: "error",
      success: false,
    });
  });
});

async function consumeLifecycleEvents(
  loop: AsyncGenerator<LifecycleEvent, LifecycleResult, void>,
): Promise<{
  readonly events: string[];
  readonly result: LifecycleResult;
}> {
  const events: string[] = [];
  let next = await loop.next();
  while (!next.done) {
    events.push(next.value.type);
    next = await loop.next();
  }

  return { events, result: next.value };
}

async function consumeLifecycleEventObjects(
  loop: AsyncGenerator<LifecycleEvent, LifecycleResult, void>,
): Promise<readonly LifecycleEvent[]> {
  const events: LifecycleEvent[] = [];
  let next = await loop.next();
  while (!next.done) {
    events.push(next.value);
    next = await loop.next();
  }
  return events;
}

function createDeterministicIds(): MessageIdGenerator {
  let nextMessageId = 1;
  let nextPartId = 1;

  return {
    messageId(): string {
      const id = `message_${String(nextMessageId)}`;
      nextMessageId += 1;
      return id;
    },
    partId(): string {
      const id = `part_${String(nextPartId)}`;
      nextPartId += 1;
      return id;
    },
  };
}

describe("Lifecycle final step usage observer", () => {
  const firstUsage = {
    inputTokens: 100,
    outputTokens: 10,
    totalTokens: 110,
    inputBreakdown: {
      uncached: 20,
      cacheRead: 80,
      cacheWrite: 0,
      observed: { cacheRead: true, cacheWrite: false },
    },
  };
  const finalUsage = {
    inputTokens: 1_000,
    outputTokens: 20,
    totalTokens: 1_020,
    inputBreakdown: {
      uncached: 400,
      cacheRead: 600,
      cacheWrite: 0,
      observed: { cacheRead: true, cacheWrite: false },
    },
  };

  function fixture(llmClient: LLMClientInstance): {
    lifecycle: Lifecycle;
    updateCalibrationFactor: Mock<ContextManager["updateCalibrationFactor"]>;
  } {
    const contextManager = createContextManagerMock((input) => {
      const prepared = preparedStep(
        [{ role: "user", content: "Observe usage" }],
        SESSION_USAGE,
        50,
      );
      return Promise.resolve(input.force ? compactedStep(prepared) : prepared);
    });
    const updateCalibrationFactor =
      vi.fn<ContextManager["updateCalibrationFactor"]>();
    const lifecycle = new Lifecycle({
      contextManager: { ...contextManager, updateCalibrationFactor },
      llmClient,
      messageManager: createMessageManager({
        bus: createBus(),
        store: createInMemoryMessageStore(),
        idGenerator: createDeterministicIds(),
      }),
      toolScheduler: {
        executeBatch: vi.fn(),
      } as unknown as ToolSchedulerInstance,
    });
    return { lifecycle, updateCalibrationFactor };
  }

  const params = {
    directory: "D:/repo",
    modelId: "fake-model",
    sessionId: "session_observer",
  };

  it("observes only the last accepted result when raw complete events disagree", async () => {
    const { lifecycle, updateCalibrationFactor } = fixture(
      createSequentialFakeLLMClient(
        [
          [
            {
              finishReason: "stop",
              textDelta: "first",
              tokenUsage: firstUsage,
            },
            {
              finishReason: "stop",
              textDelta: " final",
              tokenUsage: finalUsage,
            },
          ],
        ],
        [],
      ),
    );
    const observations: unknown[] = [];
    const { result, events } = await consumeLifecycleEvents(
      lifecycle.run({
        ...params,
        onStepUsage: (observation) => {
          observations.push(observation);
        },
      }),
    );
    expect(events.filter((event) => event === "llm:complete")).toHaveLength(1);
    expect(observations).toEqual([{ step: 1, tokenUsage: finalUsage }]);
    expect(result.usage).toEqual({ ...finalUsage, usageComplete: true });
    expect(updateCalibrationFactor).toHaveBeenCalledWith(
      "session_observer",
      1_000,
      50,
    );
  });

  it("isolates mutation and exceptions before calibration and output-length handling", async () => {
    const { lifecycle, updateCalibrationFactor } = fixture(
      createSequentialFakeLLMClient(
        [
          [
            {
              finishReason: "length",
              textDelta: "partial",
              tokenUsage: finalUsage,
            },
          ],
        ],
        [],
      ),
    );
    const observations: unknown[] = [];
    const calibrationCallsAtObservation: number[] = [];
    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        ...params,
        maxSteps: 1,
        onStepUsage(observation) {
          observations.push(structuredClone(observation));
          calibrationCallsAtObservation.push(
            vi.mocked(updateCalibrationFactor).mock.calls.length,
          );
          if (observation.tokenUsage?.inputBreakdown === undefined)
            throw new Error("Missing usage snapshot");
          Object.assign(observation.tokenUsage, { inputTokens: 999_999 });
          Object.assign(observation.tokenUsage.inputBreakdown, {
            cacheRead: 999_999,
          });
          Object.assign(observation.tokenUsage.inputBreakdown.observed, {
            cacheRead: false,
          });
          throw new Error("observer failed");
        },
      }),
    );
    expect(observations).toEqual([{ step: 1, tokenUsage: finalUsage }]);
    expect(calibrationCallsAtObservation).toEqual([0]);
    expect(result).toMatchObject({
      terminalReason: "output_length",
      usage: { ...finalUsage, usageComplete: true },
    });
    expect(updateCalibrationFactor).toHaveBeenCalledWith(
      "session_observer",
      1_000,
      50,
    );
  });

  it("observes absent usage for successful responses and skips the interrupted attempt", async () => {
    const observations: unknown[] = [];
    const { lifecycle } = fixture(
      createSequentialFakeLLMClient(
        [
          [{ textDelta: "done", finishReason: "stop" }],
          [{ textDelta: "unfinished" }],
          [{ textDelta: "finished after EOF", finishReason: "stop" }],
        ],
        [],
      ),
    );
    const onStepUsage: NonNullable<LifecycleSessionParams["onStepUsage"]> = (
      observation,
    ) => {
      observations.push(observation);
    };
    const first = await consumeLifecycleEvents(
      lifecycle.run({ ...params, onStepUsage }),
    );
    const second = await consumeLifecycleEvents(
      lifecycle.run({ ...params, onStepUsage }),
    );
    expect(observations).toEqual([
      { step: 1, tokenUsage: undefined },
      { step: 1, tokenUsage: undefined },
    ]);
    expect(first.result.usage?.usageComplete).toBe(false);
    expect(second.result.terminalReason).toBe("completed");
  });

  it("counts each observed overflow receipt once without accepting its completion", async () => {
    let attempts = 0;
    const stream = vi
      .spyOn(llmStreaming, "streamResponse")
      .mockImplementation(async function* () {
        attempts += 1;
        yield await Promise.resolve({
          isComplete: true,
          finishReason: "stop",
          messageSnapshot: {
            content: attempts === 1 ? "discard" : "recovered",
          },
          tokenUsage: attempts === 1 ? firstUsage : finalUsage,
        });
        if (attempts === 1) {
          throw Object.assign(new Error("maximum context length exceeded"), {
            code: "context_length_exceeded",
          });
        }
      });
    const { lifecycle, updateCalibrationFactor } = fixture(
      createSequentialFakeLLMClient([], []),
    );
    const observations: unknown[] = [];
    const { result, events } = await consumeLifecycleEvents(
      lifecycle.run({
        ...params,
        onStepUsage: (observation) => {
          observations.push(observation);
        },
      }),
    );
    stream.mockRestore();
    expect(attempts).toBe(2);
    expect(events.filter((event) => event === "llm:complete")).toHaveLength(1);
    expect(observations).toEqual([
      { step: 1, tokenUsage: firstUsage },
      { step: 1, tokenUsage: finalUsage },
    ]);
    expect(result.usage).toMatchObject({
      inputTokens: 1100,
      outputTokens: 30,
      totalTokens: 1130,
      usageComplete: true,
    });
    expect(updateCalibrationFactor).toHaveBeenCalledTimes(1);
    expect(updateCalibrationFactor).toHaveBeenCalledWith(
      "session_observer",
      1_000,
      50,
    );
  });
});

describe("native model acceptance boundary", () => {
  it("persists and executes unique IDs for missing and duplicate Chat IDs across turns", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
    });
    const calls = [undefined, "call_0", "call_0", "call_0__2"];
    const toolStep: InterfaceProviderStreamEvent = {
      toolCallDeltas: calls.map((id, index) => ({
        index,
        id,
        name: "read",
        argumentsDelta: "{}",
      })),
      finishReason: "tool_calls",
      nativeOutput: {
        protocol: "openai-compatible",
        reasoningText: "plan",
        reasoningField: "reasoning",
      },
    };
    const executeBatch = vi.fn<ToolSchedulerInstance["executeBatch"]>((batch) =>
      deliverFixtureResults(
        batch,
        batch.calls.map(({ callId }) => ({
          callId,
          output: "ok",
          status: "success",
        })),
      ),
    );
    const lifecycle = new Lifecycle({
      llmClient: createSequentialFakeLLMClient(
        [
          [toolStep],
          [{ textDelta: "done", finishReason: "stop" }],
          [toolStep],
          [{ textDelta: "done", finishReason: "stop" }],
        ],
        [],
      ),
      messageManager: manager,
      contextManager: createContextManagerMock(
        vi
          .fn()
          .mockResolvedValue(preparedStep([{ role: "user", content: "read" }])),
      ),
      toolScheduler: { executeBatch } as unknown as ToolSchedulerInstance,
    });
    const generated = new Set<string>();
    for (let turn = 0; turn < 2; turn++) {
      const { result } = await consumeLifecycleEvents(
        lifecycle.run({
          sessionId: "same-session",
          modelId: "fake-model",
          directory: "/test",
        }),
      );
      expect(result.success).toBe(true);
      const ids = executeBatch.mock.calls[turn][0].calls.map(
        ({ callId }) => callId,
      );
      expect(ids.slice(1)).toEqual(["call_0", "call_0__3", "call_0__2"]);
      expect(ids[0]).toBeTruthy();
      generated.add(ids[0]);
      const messages = await manager.listBySession("same-session");
      const storedTools = messages
        .filter((message) => message.parts.some((part) => part.type === "tool"))
        [turn].parts.filter((p) => p.type === "tool");
      expect(storedTools.map((p) => p.callId)).toEqual(ids);
      expect(storedTools.every((p) => p.state.status === "completed")).toBe(
        true,
      );
    }
    expect(generated.size).toBe(2);
  });

  it.each([false, true])(
    "commits before tools and preserves accepted usage on store failure=%s",
    async (failStore) => {
      const requests: InterfaceProviderRequest[] = [];
      const manager = createMessageManager({
        bus: createBus(),
        store: createInMemoryMessageStore(),
        idGenerator: createDeterministicIds(),
      });
      const llm = createSequentialFakeLLMClient(
        [
          [
            {
              toolCallDeltas: [
                { index: 0, id: "c1", name: "read_file", argumentsDelta: "{}" },
              ],
              finishReason: "tool_calls",
              tokenUsage: {
                inputTokens: 1000,
                outputTokens: 20,
                totalTokens: 1020,
                inputBreakdown: {
                  uncached: 400,
                  cacheRead: 600,
                  cacheWrite: 0,
                  observed: { cacheRead: true, cacheWrite: false },
                },
              },
              nativeOutput: {
                protocol: "anthropic",
                items: [
                  { type: "thinking", thinking: "plan", signature: "sig" },
                  { type: "tool_use", id: "c1", name: "read_file", input: {} },
                ],
              },
            },
          ],
          [{ textDelta: "done", finishReason: "stop" }],
        ],
        requests,
      );
      llm.config.interfaceProvider = "anthropic";
      const tracker = createPromptCacheUsageTracker();
      const observed = vi.fn(
        (observation: { tokenUsage: TokenUsage | undefined }) => {
          tracker.record("session_test", observation.tokenUsage);
        },
      );
      let savedBeforeTools = false;
      const executeBatch = vi
        .fn<ToolSchedulerInstance["executeBatch"]>()
        .mockImplementation(async () => {
          const messages = await manager.listBySession("session_test");
          const assistant = messages.find((m) => m.info.role === "assistant");
          savedBeforeTools =
            assistant?.info.time.completed !== undefined &&
            assistant.parts.filter((p) => p.type === "model-state").length ===
              1 &&
            assistant.parts.filter((p) => p.type === "tool").length === 1 &&
            observed.mock.calls.length === 1;
          expect(assistant?.info.time.completed).toBeDefined();
          expect(
            assistant?.parts.filter((p) => p.type === "model-state"),
          ).toHaveLength(1);
          expect(
            assistant?.parts.filter((p) => p.type === "tool"),
          ).toHaveLength(1);
          expect(observed).toHaveBeenCalledTimes(1);
          return [{ callId: "c1", status: "success", output: "ok" }];
        });
      if (failStore)
        vi.spyOn(manager, "commitModelStep").mockRejectedValue(
          new Error("disk failure"),
        );
      const lifecycle = new Lifecycle({
        llmClient: llm,
        messageManager: manager,
        contextManager: createContextManagerMock(
          vi
            .fn()
            .mockResolvedValue(
              preparedStep([{ role: "user", content: "read" }]),
            ),
        ),
        toolScheduler: { executeBatch } as unknown as ToolSchedulerInstance,
      });
      const { result } = await consumeLifecycleEvents(
        lifecycle.run({
          sessionId: "session_test",
          directory: "/test",
          modelId: "fake-model",
          onStepUsage: observed,
        }),
      );
      expect(tracker.get("session_test")).toMatchObject({
        accountedInputTokens: 1000,
        cacheReadTokens: 600,
        cacheReadShare: 0.6,
      });
      expect(savedBeforeTools).toBe(!failStore);
      expect(result.success).toBe(!failStore);
      expect(result.usage).toMatchObject({
        inputTokens: 1000,
        outputTokens: 20,
        totalTokens: 1020,
      });
      expect(executeBatch).toHaveBeenCalledTimes(failStore ? 0 : 1);
      if (failStore)
        expect(
          (await manager.listBySession("session_test"))
            .flatMap((m) => m.parts)
            .some((p) => p.type === "model-state" || p.type === "tool"),
        ).toBe(false);
    },
  );
});

it.each(["(Empty response)", "ordinary answer"])(
  "preserves native literal text %s through atomic acceptance",
  async (text) => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
    });
    const llm = createSequentialFakeLLMClient(
      [
        [
          {
            textDelta: text,
            finishReason: "stop",
            nativeOutput: {
              protocol: "anthropic",
              items: [
                { type: "thinking", thinking: "plan", signature: "sig" },
                { type: "text", text },
              ],
            },
          },
        ],
      ],
      [],
    );
    llm.config.interfaceProvider = "anthropic";
    const lifecycle = new Lifecycle({
      llmClient: llm,
      messageManager: manager,
      contextManager: createContextManagerMock(
        vi.fn().mockResolvedValue(preparedStep([])),
      ),
      toolScheduler: {
        executeBatch: vi.fn(),
      } as unknown as ToolSchedulerInstance,
    });
    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        sessionId: "session_test",
        directory: "/test",
        modelId: "fake-model",
      }),
    );
    expect(result).toMatchObject({ success: true, finalResponse: text });
    expect(
      (await manager.listBySession("session_test"))
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "text")
        .map((p) => p.text),
    ).toEqual([text]);
  },
);

it("does not execute a complete tool call from filtered output, retaining usage", async () => {
  const requests: InterfaceProviderRequest[] = [];
  const llm = createSequentialFakeLLMClient(
    [
      [
        {
          toolCallDeltas: [
            {
              index: 0,
              id: "filter-call",
              name: "read_file",
              argumentsDelta: "{}",
            },
          ],
          finishReason: "content_filter",
          tokenUsage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        },
      ],
    ],
    requests,
  );
  const manager = createMessageManager({
    bus: createBus(),
    store: createInMemoryMessageStore(),
    idGenerator: createDeterministicIds(),
  });
  const executeBatch = vi.fn();
  const lifecycle = new Lifecycle({
    llmClient: llm,
    messageManager: manager,
    contextManager: createContextManagerMock(
      vi.fn().mockResolvedValue(preparedStep([])),
    ),
    toolScheduler: { executeBatch } as unknown as ToolSchedulerInstance,
  });
  const { result } = await consumeLifecycleEvents(
    lifecycle.run({
      sessionId: "session_test",
      directory: "/test",
      modelId: "fake-model",
    }),
  );
  expect(result).toMatchObject({
    success: false,
    terminalReason: "content_filter",
  });
  expect(executeBatch).not.toHaveBeenCalled();
  expect(result.usage).toMatchObject({
    inputTokens: 10,
    outputTokens: 20,
    totalTokens: 30,
  });
});

it("uses the selected child model for the request, native origin and context source", async () => {
  const requests: InterfaceProviderRequest[] = [];
  const llm = createSequentialFakeLLMClient(
    [
      [
        {
          textDelta: "child",
          finishReason: "stop",
          nativeOutput: {
            protocol: "anthropic",
            items: [{ type: "text", text: "child" }],
          },
        },
      ],
    ],
    requests,
  );
  llm.config.interfaceProvider = "anthropic";
  llm.config.modelProfiles = [
    {
      model: "child-model",
      contextWindowTokens: 128000,
      reasoningCapabilities: {
        mode: "none",
        wire: "none",
        supportsDisabled: true,
      },
    },
  ];
  const manager = createMessageManager({
    bus: createBus(),
    store: createInMemoryMessageStore(),
    idGenerator: createDeterministicIds(),
  });
  const prepare = vi.fn().mockResolvedValue(preparedStep([]));
  const lifecycle = new Lifecycle({
    llmClient: llm,
    messageManager: manager,
    contextManager: createContextManagerMock(prepare),
    toolScheduler: {
      executeBatch: vi.fn(),
    } as unknown as ToolSchedulerInstance,
  });
  const { result } = await consumeLifecycleEvents(
    lifecycle.run({
      sessionId: "session_test",
      directory: "/test",
      modelId: "child-model",
      isSubagent: true,
    }),
  );
  expect(result.success).toBe(true);
  expect(requests[0].model).toBe("child-model");
  expect(llm.config.model).toBe("fake-model");
  expect(prepare.mock.calls[0][0]).toMatchObject({
    modelOrigin: { model: "child-model" },
  });
  const state = (await manager.listBySession("session_test"))
    .flatMap((m) => m.parts)
    .find((p) => p.type === "model-state");
  expect(state).toMatchObject({
    modelState: { origin: { model: "child-model" } },
  });
});

it("discards the rejected native state and accounts for both billed attempts", async () => {
  const requests: InterfaceProviderRequest[] = [];
  const llm = createSequentialFakeLLMClient([], requests);
  llm.config.interfaceProvider = "anthropic";
  let attempt = 0;
  llm.provider.streamResponse = (
    request,
  ): Promise<AsyncGenerator<InterfaceProviderStreamEvent>> => {
    requests.push(request);
    const current = ++attempt;
    return Promise.resolve(
      (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
        const text = current === 1 ? "discard" : "accepted";
        yield await Promise.resolve({
          textDelta: text,
          finishReason: "stop" as const,
          tokenUsage: {
            inputTokens: current * 100,
            outputTokens: 20,
            totalTokens: current * 100 + 20,
          },
          nativeOutput: {
            protocol: "anthropic" as const,
            items: [
              {
                type: "thinking" as const,
                thinking: text,
                signature: `sig-${String(current)}`,
              },
              { type: "text" as const, text },
            ],
          },
        });
        if (current === 1)
          throw Object.assign(new Error("maximum context length exceeded"), {
            code: "context_length_exceeded",
          });
      })(),
    );
  };
  const manager = createMessageManager({
    bus: createBus(),
    store: createInMemoryMessageStore(),
    idGenerator: createDeterministicIds(),
  });
  const observed = vi.fn();
  const prepare = vi
    .fn<ContextManager["prepareStep"]>()
    .mockImplementation((input) =>
      Promise.resolve(
        input.force ? compactedStep(preparedStep([])) : preparedStep([]),
      ),
    );
  const lifecycle = new Lifecycle({
    llmClient: llm,
    messageManager: manager,
    contextManager: createContextManagerMock(prepare),
    toolScheduler: {
      executeBatch: vi.fn(),
    } as unknown as ToolSchedulerInstance,
  });
  const { result } = await consumeLifecycleEvents(
    lifecycle.run({
      runId: "compaction-run",
      sessionId: "session_test",
      directory: "/test",
      modelId: "fake-model",
      onStepUsage: observed,
    }),
  );
  expect(result).toMatchObject({
    success: true,
    finalResponse: "accepted",
    usage: { inputTokens: 300, outputTokens: 40, totalTokens: 340 },
  });
  expect(observed).toHaveBeenCalledTimes(2);
  const states = (await manager.listBySession("session_test"))
    .flatMap((m) => m.parts)
    .filter((p) => p.type === "model-state");
  expect(states).toHaveLength(1);
  expect(JSON.stringify(states)).toContain("sig-2");
  expect(JSON.stringify(states)).not.toContain("sig-1");
  const attempts = (await manager.listBySession("session_test")).flatMap(
    (message) =>
      message.info.role === "assistant"
        ? [...(message.info.modelRequests ?? [])]
        : [],
  );
  expect(
    attempts
      .filter((request) => request.purpose === "agent-step")
      .map((request) => request.step),
  ).toEqual([1, 1]);
  expect(new Set(attempts.map((request) => request.requestId)).size).toBe(2);
  expect(attempts.map((request) => request.outcome)).toEqual([
    "error",
    "success",
  ]);
});

it.each(["message", "usage", "tools", "permanent"] as const)(
  "keeps accepted completion and usage when ordinary %s persistence fails",
  async (failure) => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
    });
    const llm = createSequentialFakeLLMClient(
      [
        [
          {
            textDelta: "saved text",
            toolCallDeltas: [
              { index: 0, id: "c1", name: "read_file", argumentsDelta: "{}" },
            ],
            finishReason: "tool_calls",
            tokenUsage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
          },
        ],
      ],
      [],
    );
    const observed = vi.fn();
    const executeBatch = vi.fn();
    const originalUpdate = manager.updateMessage.bind(manager);
    vi.spyOn(manager, "updateMessage").mockImplementation(async (id, patch) => {
      if (
        failure === "permanent" ||
        (failure === "message" && patch.finish === "tool_calls")
      )
        throw new Error("disk failure");
      return originalUpdate(id, patch);
    });
    const originalPartUpdate = manager.updatePart.bind(manager);
    vi.spyOn(manager, "updatePart").mockImplementation(async (id, patch) => {
      if (failure === "usage" && patch.metadata !== undefined)
        throw new Error("disk failure");
      return originalPartUpdate(id, patch);
    });
    const originalAppend = manager.appendPart.bind(manager);
    vi.spyOn(manager, "appendPart").mockImplementation(async (id, part) => {
      if (failure === "tools" && part.type === "tool")
        throw new Error("disk failure");
      return originalAppend(id, part);
    });
    const lifecycle = new Lifecycle({
      llmClient: llm,
      messageManager: manager,
      contextManager: createContextManagerMock(
        vi.fn().mockResolvedValue(preparedStep([])),
      ),
      toolScheduler: { executeBatch } as unknown as ToolSchedulerInstance,
    });
    const { result, events } = await consumeLifecycleEvents(
      lifecycle.run({
        sessionId: "session_test",
        directory: "/test",
        modelId: "fake-model",
        onStepUsage: observed,
      }),
    );
    expect(events.filter((e) => e === "llm:complete")).toHaveLength(1);
    expect(observed).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      success: false,
      terminalReason: "model_state_persistence_failure",
      usage: {
        inputTokens: 10,
        outputTokens: 3,
        totalTokens: 13,
        usageComplete: true,
      },
    });
    expect(executeBatch).not.toHaveBeenCalled();
  },
);

it.each(["before", "after"] as const)(
  "accepts usage only when cancellation is %s completion publication",
  async (boundary) => {
    const controller = new AbortController();
    const finalUsage = {
      inputTokens: 10,
      outputTokens: 3,
      totalTokens: 13,
      inputBreakdown: {
        uncached: 2,
        cacheRead: 8,
        cacheWrite: 0,
        observed: { cacheRead: true, cacheWrite: false },
      },
    };
    const stream = vi
      .spyOn(llmStreaming, "streamResponse")
      .mockImplementation(async function* () {
        yield await Promise.resolve({
          isComplete: true,
          finishReason: "stop",
          messageSnapshot: { content: "done" },
          tokenUsage: finalUsage,
        });
        if (boundary === "before") controller.abort();
      });
    const observer = vi.fn();
    const calibration = vi.fn();
    const lifecycle = new Lifecycle({
      llmClient: createSequentialFakeLLMClient([], []),
      messageManager: createMessageManager({
        bus: createBus(),
        store: createInMemoryMessageStore(),
        idGenerator: createDeterministicIds(),
      }),
      contextManager: {
        ...createContextManagerMock(
          vi.fn().mockResolvedValue(preparedStep([])),
        ),
        updateCalibrationFactor: calibration,
      },
      toolScheduler: {
        executeBatch: vi.fn(),
      } as unknown as ToolSchedulerInstance,
    });
    const iterator = lifecycle.run({
      sessionId: "session_test",
      directory: "/test",
      modelId: "fake-model",
      onStepUsage: observer,
      signal: controller.signal,
    });
    let completeCount = 0;
    let next = await iterator.next();
    while (!next.done) {
      if (next.value.type === "llm:complete") {
        completeCount += 1;
        if (boundary === "after") controller.abort();
      }
      next = await iterator.next();
    }
    stream.mockRestore();
    expect(next.value.terminalReason).toBe("cancelled");
    expect(completeCount).toBe(boundary === "after" ? 1 : 0);
    expect(observer).toHaveBeenCalledTimes(boundary === "after" ? 1 : 0);
    expect(calibration).toHaveBeenCalledTimes(boundary === "after" ? 1 : 0);
    expect(next.value.usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 3,
      totalTokens: 13,
      usageComplete: boundary === "after",
    });
    expect(next.value.usage?.inputBreakdown).toEqual(
      boundary === "after" ? finalUsage.inputBreakdown : undefined,
    );
  },
);

it("retains earlier trusted step usage when cancellation interrupts a later candidate", async () => {
  const controller = new AbortController();
  const earlier = {
    inputTokens: 20,
    outputTokens: 2,
    totalTokens: 22,
    inputBreakdown: {
      uncached: 5,
      cacheRead: 15,
      cacheWrite: 0,
      observed: { cacheRead: true, cacheWrite: false },
    },
  };
  const later = {
    inputTokens: 30,
    outputTokens: 3,
    totalTokens: 33,
    inputBreakdown: {
      uncached: 10,
      cacheRead: 20,
      cacheWrite: 0,
      observed: { cacheRead: true, cacheWrite: false },
    },
  };
  const llm = createSequentialFakeLLMClient([], []);
  let attempt = 0;
  llm.provider.streamResponse = (): Promise<
    AsyncIterable<InterfaceProviderStreamEvent>
  > =>
    Promise.resolve(
      (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
        attempt += 1;
        if (attempt === 1) {
          yield await Promise.resolve({
            finishReason: "tool_calls",
            tokenUsage: earlier,
            toolCallDeltas: [
              { index: 0, id: "c1", name: "read_file", argumentsDelta: "{}" },
            ],
          });
        } else {
          yield await Promise.resolve({
            textDelta: "later partial",
            finishReason: "stop",
            tokenUsage: later,
          });
          controller.abort();
        }
      })(),
    );
  const observer = vi.fn();
  const calibration = vi.fn();
  const lifecycle = new Lifecycle({
    llmClient: llm,
    messageManager: createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
    }),
    contextManager: {
      ...createContextManagerMock(vi.fn().mockResolvedValue(preparedStep([]))),
      updateCalibrationFactor: calibration,
    },
    toolScheduler: {
      executeBatch: vi
        .fn()
        .mockResolvedValue([{ callId: "c1", status: "success", output: "ok" }]),
    } as unknown as ToolSchedulerInstance,
  });
  const { result, events } = await consumeLifecycleEvents(
    lifecycle.run({
      sessionId: "session_test",
      directory: "/test",
      modelId: "fake-model",
      onStepUsage: observer,
      signal: controller.signal,
    }),
  );
  expect(result).toMatchObject({
    terminalReason: "cancelled",
    usage: {
      inputTokens: 50,
      outputTokens: 5,
      totalTokens: 55,
      usageComplete: false,
    },
  });
  expect(result.usage?.inputBreakdown).toBeUndefined();
  expect(events.filter((e) => e === "llm:complete")).toHaveLength(1);
  expect(observer).toHaveBeenCalledTimes(1);
  expect(observer).toHaveBeenCalledWith({
    step: 1,
    tokenUsage: earlier,
  });
  expect(calibration).toHaveBeenCalledTimes(1);
});

it.each(["length", "content_filter", "accepted_cancel"] as const)(
  "retains trusted usage when the %s error marker cannot be saved",
  async (boundary) => {
    const controller = new AbortController();
    const tokenUsage = {
      inputTokens: 20,
      outputTokens: 4,
      totalTokens: 24,
      inputBreakdown: {
        uncached: 5,
        cacheRead: 15,
        cacheWrite: 0,
        observed: { cacheRead: true, cacheWrite: false },
      },
    };
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
    });
    const markerFailure = new Error("error marker storage unavailable");
    const update = manager.updateMessage.bind(manager);
    const updates = vi
      .spyOn(manager, "updateMessage")
      .mockImplementation(async (id, patch) => {
        if (patch.error !== undefined) throw markerFailure;
        return update(id, patch);
      });
    const observer = vi.fn();
    const calibration = vi.fn();
    const executeBatch = vi.fn();
    const lifecycle = new Lifecycle({
      llmClient: createSequentialFakeLLMClient(
        [
          [
            {
              textDelta: "saved provider text",
              finishReason:
                boundary === "accepted_cancel" ? "tool_calls" : boundary,
              toolCallDeltas: [
                { index: 0, id: "c1", name: "read_file", argumentsDelta: "{}" },
              ],
              tokenUsage,
            },
          ],
        ],
        [],
      ),
      messageManager: manager,
      contextManager: {
        ...createContextManagerMock(
          vi.fn().mockResolvedValue(preparedStep([])),
        ),
        updateCalibrationFactor: calibration,
      },
      toolScheduler: { executeBatch } as unknown as ToolSchedulerInstance,
    });
    const iterator = lifecycle.run({
      sessionId: "session_test",
      directory: "/test",
      modelId: "fake-model",
      signal: controller.signal,
      onStepUsage: observer,
    });
    const events: LifecycleEvent["type"][] = [];
    let next = await iterator.next();
    while (!next.done) {
      events.push(next.value.type);
      if (next.value.type === "llm:complete" && boundary === "accepted_cancel")
        controller.abort();
      next = await iterator.next();
    }
    expect(
      updates.mock.calls.some(([, patch]) => patch.error !== undefined),
    ).toBe(true);
    expect(events.filter((event) => event === "llm:complete")).toHaveLength(1);
    expect(events.filter((event) => event === "turn:end")).toHaveLength(1);
    expect(observer).toHaveBeenCalledTimes(1);
    expect(calibration).toHaveBeenCalledTimes(1);
    expect(executeBatch).not.toHaveBeenCalled();
    expect(next.value).toMatchObject({
      success: false,
      terminalReason: "model_state_persistence_failure",
      failureCause: markerFailure,
      usage: { ...tokenUsage, usageComplete: true },
    });
    expect(
      (await manager.listBySession("session_test"))
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "tool"),
    ).toHaveLength(0);
  },
);

describe("display reasoning finalization", () => {
  it.each([
    ["stop", "interrupted"],
    ["eof", "interrupted"],
    ["error", "failed"],
    ["protocol", "failed"],
    ["length", "interrupted"],
    ["content_filter", "failed"],
    ["normal-then-error", "normal"],
    ["tool-then-error", "normal"],
  ] as const)(
    "saves %s with its segment end reason",
    async (scenario, expected) => {
      const controller = new AbortController();
      const stream = vi
        .spyOn(llmStreaming, "streamResponse")
        .mockImplementation(async function* () {
          yield await Promise.resolve({
            isComplete: false,
            messageSnapshot: { content: "" },
            reasoningTextDelta: "thought",
            reasoningText: "thought",
          });
          if (scenario === "stop") controller.abort();
          if (scenario === "normal-then-error")
            yield { isComplete: false, messageSnapshot: { content: "body" } };
          if (scenario === "error" || scenario === "normal-then-error")
            throw new Error("model failure");
          if (scenario === "tool-then-error") {
            yield {
              isComplete: false,
              messageSnapshot: {
                content: "",
                toolCalls: [
                  {
                    callId: "tool",
                    index: 0,
                    name: "read",
                    argumentsJson: "{",
                  },
                ],
              },
            };
            throw new ProviderStreamInterruptedError(new Error("eof"), "eof");
          }
          if (scenario === "protocol")
            throw new ProviderStreamInterruptedError(
              new Error("protocol"),
              "protocol",
            );
          if (scenario === "length" || scenario === "content_filter")
            yield {
              isComplete: true,
              finishReason: scenario,
              messageSnapshot: { content: "" },
            };
        });
      const manager = createMessageManager({
        bus: createBus(),
        store: createInMemoryMessageStore(),
      });
      const lifecycle = new Lifecycle({
        llmClient: createSequentialFakeLLMClient([], []),
        messageManager: manager,
        contextManager: createContextManagerMock(
          vi.fn().mockResolvedValue(preparedStep([])),
        ),
        toolScheduler: {
          executeBatch: vi.fn(),
        } as unknown as ToolSchedulerInstance,
      });
      try {
        await consumeLifecycleEvents(
          lifecycle.run({
            sessionId: "session",
            runId: "run",
            maxSteps: 1,
            directory: "/test",
            modelId: "fake-model",
            signal: controller.signal,
          }),
        );
      } catch (error) {
        if (scenario !== "error" && scenario !== "normal-then-error")
          throw error;
      } finally {
        stream.mockRestore();
      }
      const messages = await manager.listBySession("session");
      expect(
        messages
          .flatMap((message) => message.parts)
          .filter((part) => part.type === "reasoning"),
      ).toEqual([
        expect.objectContaining({ text: "thought", endReason: expected }),
      ]);
    },
  );

  it("uses separate real parts for reasoning resumed after text", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
    });
    const lifecycle = new Lifecycle({
      llmClient: createSequentialFakeLLMClient(
        [
          [
            { reasoningTextDelta: "first" },
            { textDelta: "body" },
            { reasoningTextDelta: "second" },
            { finishReason: "stop" },
          ],
        ],
        requests,
      ),
      messageManager: manager,
      contextManager: createContextManagerMock(
        vi.fn().mockResolvedValue(preparedStep([])),
      ),
      toolScheduler: {
        executeBatch: vi.fn(),
      } as unknown as ToolSchedulerInstance,
    });
    await consumeLifecycleEvents(
      lifecycle.run({
        sessionId: "session",
        runId: "run",
        directory: "/test",
        modelId: "fake-model",
      }),
    );
    const messages = await manager.listBySession("session");
    expect(
      messages
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "reasoning")
        .map((part) => part.text),
    ).toEqual(["first", "second"]);
    const parts = messages.flatMap((message) => message.parts);
    expect(
      parts.every((part) => typeof part.metadata?.sourceOrder === "number"),
    ).toBe(true);
    expect(
      [...parts]
        .sort(
          (a, b) =>
            Number(a.metadata?.sourceOrder) - Number(b.metadata?.sourceOrder),
        )
        .map((part) =>
          part.type === "reasoning" || part.type === "text" ? part.text : "",
        ),
    ).toEqual(["first", "body", "second"]);
  });
});

describe("display save isolation during actual tool loops", () => {
  it.each(["hanging", "rejecting", "projection-failure"] as const)(
    "continues two model steps with a %s display writer",
    async (failure) => {
      const requests: InterfaceProviderRequest[] = [];
      let executions = 0;
      let writes = 0;
      const owner = new DisplayReasoningOwner({
        save: (): Promise<void> => {
          writes++;
          return failure === "hanging"
            ? new Promise(() => undefined)
            : Promise.reject(new Error("display storage"));
        },
        commit: (): void => {
          if (failure === "projection-failure")
            throw new Error("display projection");
        },
      });
      const manager = createMessageManager({
        bus: createBus(),
        store: createInMemoryMessageStore(),
      });
      const lifecycle = new Lifecycle({
        displayReasoning: owner,
        llmClient: createSequentialFakeLLMClient(
          [
            [
              { reasoningTextDelta: "step one" },
              {
                toolCallDeltas: [
                  {
                    index: 0,
                    id: "call-1",
                    name: "read",
                    argumentsDelta: "{}",
                  },
                ],
                finishReason: "tool_calls",
              },
            ],
            [
              { reasoningTextDelta: "step two" },
              { textDelta: "done", finishReason: "stop" },
            ],
          ],
          requests,
        ),
        messageManager: manager,
        contextManager: createContextManagerMock(
          vi.fn().mockResolvedValue(preparedStep([])),
        ),
        toolScheduler: {
          executeBatch: ({ calls }: { calls: { callId: string }[] }) => {
            executions++;
            return Promise.resolve(
              calls.map((call) => ({
                callId: call.callId,
                status: "success",
                output: "read",
              })),
            );
          },
        } as unknown as ToolSchedulerInstance,
      });
      const { result } = await consumeLifecycleEvents(
        lifecycle.run({
          sessionId: "session",
          runId: "run",
          directory: "/test",
          modelId: "fake-model",
        }),
      );
      expect(result).toMatchObject({ success: true, finalResponse: "done" });
      expect(requests).toHaveLength(2);
      expect(executions).toBe(1);
      expect(writes).toBe(failure === "hanging" ? 1 : 2);
      expect(owner.snapshot("session").parts.map((part) => part.text)).toEqual([
        "step one",
        "step two",
      ]);
      expect(
        (await manager.listBySession("session")).map(
          (message) => message.info.runId,
        ),
      ).toEqual(["run", "run"]);
    },
  );
});

it("keeps resumed reasoning open while an earlier tool snapshot remains unchanged", async () => {
  const manager = createMessageManager({
    bus: createBus(),
    store: createInMemoryMessageStore(),
  });
  const lifecycle = new Lifecycle({
    llmClient: createSequentialFakeLLMClient(
      [
        [
          { reasoningTextDelta: "A" },
          {
            toolCallDeltas: [
              { index: 0, id: "tool", name: "read", argumentsDelta: "{}" },
            ],
          },
          { reasoningTextDelta: "B1" },
          { reasoningTextDelta: "B2" },
          { finishReason: "length" },
        ],
      ],
      [],
    ),
    messageManager: manager,
    contextManager: createContextManagerMock(
      vi.fn().mockResolvedValue(preparedStep([])),
    ),
    toolScheduler: {
      executeBatch: vi.fn(),
    } as unknown as ToolSchedulerInstance,
  });
  await consumeLifecycleEvents(
    lifecycle.run({
      sessionId: "session",
      runId: "run",
      directory: "/test",
      modelId: "fake-model",
    }),
  );
  expect(
    (await manager.listBySession("session"))
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "reasoning")
      .map((part) => ({ text: part.text, endReason: part.endReason })),
  ).toEqual([
    { text: "A", endReason: "normal" },
    { text: "B1B2", endReason: "interrupted" },
  ]);
});

it("preserves the complete protocol reasoning after the real 256-segment display budget evicts its first segment", async () => {
  const requests: InterfaceProviderRequest[] = [];
  const thoughts = Array.from(
    { length: 257 },
    (_, index) => `thought-${String(index)};`,
  );
  const chunks: InterfaceProviderStreamEvent[] = thoughts.flatMap((text) => [
    { reasoningTextDelta: text },
    { textDelta: "." },
  ]);
  chunks.push({
    toolCallDeltas: [
      { index: 0, id: "budget-call", name: "read", argumentsDelta: "{}" },
    ],
    finishReason: "tool_calls",
  });
  const save = vi.fn(() => new Promise<void>(() => undefined));
  const owner = new DisplayReasoningOwner({ save });
  const manager = createMessageManager({
    bus: createBus(),
    store: createInMemoryMessageStore(),
  });
  const protocolSnapshots: Map<string, string>[] = [];
  const prepareStep = vi.fn<ContextManager["prepareStep"]>((input) => {
    protocolSnapshots.push(new Map(input.activeReasoningByMessageId));
    return Promise.resolve(preparedStep([]));
  });
  const executeBatch = vi.fn<ToolSchedulerInstance["executeBatch"]>((batch) =>
    deliverFixtureResults(
      batch,
      batch.calls.map((call) => ({
        callId: call.callId,
        output: "exact tool result",
        status: "success",
      })),
    ),
  );
  const lifecycle = new Lifecycle({
    displayReasoning: owner,
    llmClient: createSequentialFakeLLMClient(
      [chunks, [{ textDelta: "done", finishReason: "stop" }]],
      requests,
    ),
    messageManager: manager,
    contextManager: createContextManagerMock(prepareStep),
    toolScheduler: { executeBatch } as unknown as ToolSchedulerInstance,
  });
  try {
    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        sessionId: "budget-session",
        runId: "budget-run",
        directory: "/test",
        modelId: "fake-model",
      }),
    );
    expect(result).toMatchObject({ success: true, finalResponse: "done" });
    expect(owner.snapshot("budget-session").missingCount).toBe(1);
    expect(owner.snapshot("budget-session").parts).toHaveLength(256);
    expect(
      owner
        .snapshot("budget-session")
        .parts.some((part) => part.text === thoughts[0]),
    ).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(2);
    expect(executeBatch).toHaveBeenCalledTimes(1);
    const records = await manager.listBySession("budget-session");
    const first = records.at(0);
    if (!first) throw new Error("Missing first model step");
    expect(protocolSnapshots[1]?.get(first.info.id)).toBe(thoughts.join(""));
    expect(first.parts).toContainEqual(
      expect.objectContaining({ type: "text", text: ".".repeat(257) }),
    );
    expect(
      first.parts.find(
        (part) => part.type === "tool" && part.callId === "budget-call",
      ),
    ).toMatchObject({
      state: { status: "completed", output: "exact tool result" },
    });
  } finally {
    owner.dispose();
  }
});

describe("compaction failure boundaries", () => {
  it("keeps a twice-overflowing child isolated while its parent and sibling continue in the same runtime", async () => {
    const sessionId = "shared-session";
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
    });
    for (const [contextScopeId, text] of [
      [undefined, "Parent task"],
      ["failed-child", "Failing child task"],
      ["sibling", "Sibling task"],
    ] as const) {
      const message = await messageManager.createMessage({
        sessionId,
        contextScopeId,
        agent: "build",
        role: "user",
      });
      await messageManager.appendPart(message.id, { type: "text", text });
    }
    const primaryBefore = await messageManager.listBySession(sessionId, {
      contextScopeId: undefined,
    });
    const siblingBefore = await messageManager.listBySession(sessionId, {
      contextScopeId: "sibling",
    });
    const prepareStep = vi.fn<ContextManager["prepareStep"]>(async (input) => {
      const messages = await messageManager.toModelMessages(input.sessionId, {
        contextScopeId: input.contextScopeId,
      });
      const prepared = preparedStep(messages);
      return input.force
        ? compactedStep(
            preparedStep([
              { role: "user", content: "Recovered failing child task" },
            ]),
          )
        : prepared;
    });
    const overflow = Object.assign(new Error("context length exceeded"), {
      code: "context_length_exceeded",
    });
    let childResult: LifecycleResult | undefined;
    let siblingResult: LifecycleResult | undefined;
    const childEvents: LifecycleEvent[] = [];
    const executeBatch = vi.fn<ToolSchedulerInstance["executeBatch"]>(
      async (batch) => {
        const parentBeforeChild = await messageManager.listBySession(
          sessionId,
          { contextScopeId: undefined },
        );
        const childLoop = lifecycle.run({
          sessionId,
          runId: "child-run",
          contextScopeId: "failed-child",
          isSubagent: true,
          agent: "build",
          directory: "/repo",
          modelId: "fake-model",
        });
        let next = await childLoop.next();
        while (!next.done) {
          childEvents.push(next.value);
          next = await childLoop.next();
        }
        childResult = next.value;
        expect(
          await messageManager.listBySession(sessionId, {
            contextScopeId: undefined,
          }),
        ).toEqual(parentBeforeChild);
        expect(
          await messageManager.listBySession(sessionId, {
            contextScopeId: "sibling",
          }),
        ).toEqual(siblingBefore);
        siblingResult = (
          await consumeLifecycleEvents(
            lifecycle.run({
              sessionId,
              runId: "sibling-run",
              contextScopeId: "sibling",
              isSubagent: true,
              directory: "/repo",
              modelId: "fake-model",
            }),
          )
        ).result;
        return deliverFixtureResults(
          batch,
          batch.calls.map((call) => ({
            callId: call.callId,
            status: "success" as const,
            output: "Child failed; sibling completed",
          })),
        );
      },
    );
    const lifecycle = new Lifecycle({
      messageManager,
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createScriptedFakeLLMClient(
        [
          {
            events: [
              {
                toolCallDeltas: [
                  {
                    index: 0,
                    id: "launch-children",
                    name: "subagent_run",
                    argumentsDelta: "{}",
                  },
                ],
                finishReason: "tool_calls",
              },
            ],
          },
          { error: overflow },
          { error: overflow },
          {
            events: [{ textDelta: "Sibling completed", finishReason: "stop" }],
          },
          { events: [{ textDelta: "Parent continued", finishReason: "stop" }] },
        ],
        requests,
      ),
      toolScheduler: { executeBatch } as unknown as ToolSchedulerInstance,
    });
    const parentResult = (
      await consumeLifecycleEvents(
        lifecycle.run({
          sessionId,
          runId: "parent-run",
          directory: "/repo",
          modelId: "fake-model",
        }),
      )
    ).result;
    expect(childResult).toMatchObject({
      success: false,
      terminalReason: "context_overflow",
      finishReason: "error",
    });
    expect(childEvents.at(-1)).toMatchObject({
      type: "turn:end",
      contextScopeId: "failed-child",
      finishReason: "error",
    });
    expect(
      childEvents.every((event) => event.contextScopeId === "failed-child"),
    ).toBe(true);
    expect(prepareStep.mock.calls.filter(([input]) => input.force)).toEqual([
      [
        expect.objectContaining({
          sessionId,
          contextScopeId: "failed-child",
          isSubagent: true,
          agentName: "build",
          modelId: "fake-model",
        }),
      ],
    ]);
    expect(siblingResult).toMatchObject({
      success: true,
      finalResponse: "Sibling completed",
    });
    expect(parentResult).toMatchObject({
      success: true,
      finalResponse: "Parent continued",
    });
    expect(requests).toHaveLength(5);
    expect(requests[1].messages).toContainEqual({
      role: "user",
      content: "Failing child task",
    });
    expect(requests[2].messages).toContainEqual({
      role: "user",
      content: "Recovered failing child task",
    });
    expect(requests[3].messages).toContainEqual({
      role: "user",
      content: "Sibling task",
    });
    expect(JSON.stringify(requests[4].messages)).not.toContain(
      "Failing child task",
    );
    const parentHistory = await messageManager.listBySession(sessionId, {
      contextScopeId: undefined,
    });
    const siblingHistory = await messageManager.listBySession(sessionId, {
      contextScopeId: "sibling",
    });
    expect(parentHistory[0]).toEqual(primaryBefore[0]);
    expect(siblingHistory[0]).toEqual(siblingBefore[0]);
    expect(
      parentHistory
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text")
        .map((part) => part.text),
    ).toContain("Parent continued");
    expect(
      siblingHistory
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text")
        .map((part) => part.text),
    ).toContain("Sibling completed");
    const childHistory = await messageManager.listBySession(sessionId, {
      contextScopeId: "failed-child",
    });
    expect(
      childHistory.filter((message) => message.info.role === "assistant"),
    ).toHaveLength(2);
    expect(
      childHistory
        .filter((message) => message.info.role === "assistant")
        .every(
          (message) =>
            message.info.role === "assistant" &&
            message.info.finish === "error",
        ),
    ).toBe(true);
  });

  it.each([false, true])(
    "permits a fresh force recovery after a completed tool step (child=%s)",
    async (isSubagent) => {
      const requests: InterfaceProviderRequest[] = [];
      const overflow = Object.assign(new Error("context length exceeded"), {
        code: "context_length_exceeded",
      });
      const prepareStep = vi.fn<ContextManager["prepareStep"]>((input) =>
        Promise.resolve(
          input.force ? compactedStep(preparedStep([])) : preparedStep([]),
        ),
      );
      const executeBatch = vi.fn<ToolSchedulerInstance["executeBatch"]>(
        ({ calls }) =>
          Promise.resolve(
            calls.map((call) => ({
              callId: call.callId,
              output: "ok",
              status: "success" as const,
            })),
          ),
      );
      const lifecycle = new Lifecycle({
        contextManager: createContextManagerMock(prepareStep),
        llmClient: createScriptedFakeLLMClient(
          [
            { error: overflow },
            {
              events: [
                {
                  toolCallDeltas: [
                    {
                      index: 0,
                      id: "recovered-tool",
                      name: "read",
                      argumentsDelta: "{}",
                    },
                  ],
                  finishReason: "tool_calls",
                },
              ],
            },
            { error: overflow },
            {
              events: [
                { textDelta: "Both steps recovered", finishReason: "stop" },
              ],
            },
          ],
          requests,
        ),
        messageManager: createMessageManager({
          bus: createBus(),
          store: createInMemoryMessageStore(),
        }),
        toolScheduler: { executeBatch } as unknown as ToolSchedulerInstance,
      });
      const { result } = await consumeLifecycleEvents(
        lifecycle.run({
          runId: "run",
          sessionId: "session",
          directory: "/repo",
          modelId: "fake-model",
          ...(isSubagent ? { contextScopeId: "child-scope", isSubagent } : {}),
        }),
      );
      expect(result).toMatchObject({
        success: true,
        finalResponse: "Both steps recovered",
      });
      expect(
        prepareStep.mock.calls.filter(([input]) => input.force),
      ).toHaveLength(2);
      if (isSubagent) {
        expect(prepareStep.mock.calls.filter(([input]) => input.force)).toEqual(
          [
            [
              expect.objectContaining({
                contextScopeId: "child-scope",
                isSubagent: true,
                sessionId: "session",
                modelId: "fake-model",
              }),
            ],
            [
              expect.objectContaining({
                contextScopeId: "child-scope",
                isSubagent: true,
                sessionId: "session",
                modelId: "fake-model",
              }),
            ],
          ],
        );
      }
      expect(requests).toHaveLength(4);
      expect(executeBatch).toHaveBeenCalledOnce();
    },
  );

  it.each(["failed", "inflated"] as const)(
    "ends the run on %s automatic compaction before ordinary provider admission",
    async (status) => {
      const requests: InterfaceProviderRequest[] = [];
      const prepareStep = vi
        .fn<ContextManager["prepareStep"]>()
        .mockResolvedValue({
          ...preparedStep([{ role: "user", content: "Continue" }]),
          compaction: {
            status,
            usageBefore: SESSION_USAGE,
            usageAfter: SESSION_USAGE,
          },
        });
      const lifecycle = new Lifecycle({
        contextManager: createContextManagerMock(prepareStep),
        llmClient: createSequentialFakeLLMClient(
          [[{ textDelta: "Must not send", finishReason: "stop" }]],
          requests,
        ),
        messageManager: createMessageManager({
          bus: createBus(),
          store: createInMemoryMessageStore(),
        }),
        toolScheduler: {
          executeBatch: vi.fn(),
        } as unknown as ToolSchedulerInstance,
      });
      const { result, events } = await consumeLifecycleEvents(
        lifecycle.run({
          sessionId: "session",
          directory: "/repo",
          modelId: "fake-model",
        }),
      );
      expect(result).toMatchObject({
        success: false,
        terminalReason: "context_compaction_failed",
      });
      expect(requests).toHaveLength(0);
      expect(prepareStep).toHaveBeenCalledTimes(1);
      expect(events).toContain("context:prepared");
      expect(events.at(-1)).toBe("turn:end");
    },
  );

  it.each([
    ["failed", false],
    ["inflated", false],
    ["not-needed", false],
    ["failed", true],
    ["inflated", true],
    ["not-needed", true],
  ] as const)(
    "does not resend an overflowed request when force returns %s (child=%s)",
    async (status, isSubagent) => {
      const requests: InterfaceProviderRequest[] = [];
      const prepareStep = vi
        .fn<ContextManager["prepareStep"]>()
        .mockResolvedValueOnce(
          preparedStep([{ role: "user", content: "Continue" }]),
        )
        .mockResolvedValueOnce({
          ...preparedStep([{ role: "user", content: "Unchanged" }]),
          compaction: {
            status,
            usageBefore: SESSION_USAGE,
            usageAfter: SESSION_USAGE,
          },
        });
      const lifecycle = new Lifecycle({
        contextManager: createContextManagerMock(prepareStep),
        llmClient: createScriptedFakeLLMClient(
          [
            {
              error: Object.assign(new Error("context length exceeded"), {
                code: "context_length_exceeded",
              }),
            },
            {
              events: [{ textDelta: "Must not resend", finishReason: "stop" }],
            },
          ],
          requests,
        ),
        messageManager: createMessageManager({
          bus: createBus(),
          store: createInMemoryMessageStore(),
        }),
        toolScheduler: {
          executeBatch: vi.fn(),
        } as unknown as ToolSchedulerInstance,
      });
      const { result } = await consumeLifecycleEvents(
        lifecycle.run({
          sessionId: "session",
          directory: "/repo",
          modelId: "fake-model",
          ...(isSubagent ? { contextScopeId: "child-scope", isSubagent } : {}),
        }),
      );
      expect(result.success).toBe(false);
      expect(requests).toHaveLength(1);
      expect(prepareStep).toHaveBeenCalledTimes(2);
    },
  );

  it.each([false, true])(
    "rejects a locally oversized request without creating or sending an assistant (after compaction=%s)",
    async (afterCompaction) => {
      const requests: InterfaceProviderRequest[] = [];
      const messageManager = createMessageManager({
        bus: createBus(),
        store: createInMemoryMessageStore(),
      });
      const lifecycle = new Lifecycle({
        contextManager: createContextManagerMock(
          (input) => {
            const prepared = preparedStep(
              [
                { role: "user", content: "Oversized protected input" },
                ...(afterCompaction
                  ? [
                      {
                        role: "user" as const,
                        content: [
                          {
                            type: "text" as const,
                            source: "system-reminder" as const,
                            text: "<system-reminder>\nCurrent mode: plan.\n</system-reminder>",
                          },
                          {
                            type: "text" as const,
                            source: "system-reminder" as const,
                            text: "<system-reminder>\nCurrent working directory: /repo\n</system-reminder>",
                          },
                        ],
                      },
                    ]
                  : []),
                ...(input.tailDirectives ?? []),
              ],
              {
                ...SESSION_USAGE,
                currentTokens: 120,
                inputBudgetTokens: 119,
              },
            );
            expect(input.tailDirectives?.at(-1)).toMatchObject({
              role: "user",
              content: expect.stringContaining(
                "Maximum lifecycle steps reached",
              ) as string,
            });
            return Promise.resolve(
              afterCompaction
                ? compactedStep({ ...prepared, hasSummary: true })
                : prepared,
            );
          },
          { assembleRequestFromInput: false },
        ),
        llmClient: createSequentialFakeLLMClient(
          [[{ textDelta: "Must not send", finishReason: "stop" }]],
          requests,
        ),
        messageManager,
        toolScheduler: {
          executeBatch: vi.fn(),
        } as unknown as ToolSchedulerInstance,
      });
      const { result } = await consumeLifecycleEvents(
        lifecycle.run({
          sessionId: "session",
          directory: "/repo",
          modelId: "fake-model",
          maxSteps: 1,
        }),
      );
      expect(result).toMatchObject({
        success: false,
        terminalReason: "context_overflow",
        finalResponse: "The prepared request exceeds the model input budget",
      });
      expect(requests).toHaveLength(0);
      expect(await messageManager.listBySession("session")).toEqual([]);
    },
  );

  it.each([false, true])(
    "does not award another force recovery after the same step's input snapshot changes (child=%s)",
    async (isSubagent) => {
      const requests: InterfaceProviderRequest[] = [];
      const initial = preparedStep([{ role: "user", content: "Continue" }]);
      const recovered: PreparedStep = {
        ...initial,
        compaction: {
          status: "compacted",
          usageBefore: { ...SESSION_USAGE, currentTokens: 500 },
          usageAfter: SESSION_USAGE,
        },
      };
      const prepareStep = vi
        .fn<ContextManager["prepareStep"]>()
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(recovered)
        .mockResolvedValue(initial);
      const overflow = Object.assign(new Error("context length exceeded"), {
        code: "context_length_exceeded",
      });
      let admissions = 0;
      const lifecycle = new Lifecycle({
        contextManager: createContextManagerMock(prepareStep),
        llmClient: createScriptedFakeLLMClient(
          [
            { error: overflow },
            { error: overflow },
            {
              events: [
                { textDelta: "Must not recover twice", finishReason: "stop" },
              ],
            },
          ],
          requests,
        ),
        messageManager: createMessageManager({
          bus: createBus(),
          store: createInMemoryMessageStore(),
        }),
        toolScheduler: {
          executeBatch: vi.fn(),
        } as unknown as ToolSchedulerInstance,
      });
      const { result } = await consumeLifecycleEvents(
        lifecycle.run({
          runId: "run",
          sessionId: "session",
          directory: "/repo",
          modelId: "fake-model",
          ...(isSubagent ? { contextScopeId: "child-scope", isSubagent } : {}),
          currentRunInputs: {
            beforeStep: () => Promise.resolve([]),
            beforeFinish: () => Promise.resolve("finish"),
            admitRequestAttempt: () => {
              if (++admissions === 2)
                return Promise.reject(new RuntimeInputSnapshotChangedError());
              return Promise.resolve();
            },
            confirmRequestSuccess: () => Promise.resolve(),
          },
        }),
      );
      expect(result).toMatchObject({
        success: false,
        terminalReason: "context_overflow",
      });
      expect(
        prepareStep.mock.calls.filter(([input]) => input.force),
      ).toHaveLength(1);
      expect(requests).toHaveLength(2);
    },
  );
});

describe("same-run durable input continuation", () => {
  it("continues in one lifecycle and confirms only the frozen provider attempt membership", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
    });
    let finishes = 0;
    const admitted: AgentStepRequestRecord[] = [];
    const confirmed: string[] = [];
    const beforeStep = vi.fn().mockResolvedValue([]);
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(
        () =>
          Promise.resolve({
            ...preparedStep([{ role: "user", content: "protected" }]),
            request: {
              messages: [{ role: "user", content: "protected" }],
              tools: undefined,
              inputIds: ["frozen-a"],
            },
          }),
        { assembleRequestFromInput: false },
      ),
      llmClient: createSequentialFakeLLMClient(
        [
          [{ textDelta: "Waiting", finishReason: "stop" }],
          [{ textDelta: "Final", finishReason: "stop" }],
        ],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn(),
      } as unknown as ToolSchedulerInstance,
    });
    const events: LifecycleEvent[] = [];
    const loop = lifecycle.run({
      runId: "root",
      sessionId: "session",
      directory: "/repo",
      modelId: "fake-model",
      maxSteps: 3,
      currentRunInputs: {
        beforeStep,
        beforeFinish: () =>
          Promise.resolve(++finishes === 1 ? "continue" : "finish"),
        admitRequestAttempt: async (request) => {
          admitted.push(request);
          await messageManager.updateMessage(request.messageId, {
            modelRequests: [request],
          });
        },
        confirmRequestSuccess: (requestId) => {
          confirmed.push(requestId);
          return Promise.resolve();
        },
      },
    });
    for (;;) {
      const next = await loop.next();
      if (next.done) {
        expect(next.value).toMatchObject({
          success: true,
          finalResponse: "Final",
          terminalReason: "completed",
        });
        break;
      }
      events.push(next.value);
    }
    expect(requests).toHaveLength(2);
    expect(events.filter((event) => event.type === "turn:start")).toHaveLength(
      1,
    );
    expect(events.filter((event) => event.type === "turn:end")).toHaveLength(1);
    expect(
      admitted.map((record) => [record.runId, record.step, record.inputIds]),
    ).toEqual([
      ["root", 1, ["frozen-a"]],
      ["root", 2, ["frozen-a"]],
    ]);
    expect(confirmed).toEqual(admitted.map((record) => record.requestId));
    expect(beforeStep).toHaveBeenCalledTimes(2);
  });
  it("does not wait or award extra steps after the existing final step", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const beforeFinish = vi.fn().mockResolvedValue("continue");
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(() =>
        Promise.resolve(preparedStep([{ role: "user", content: "finalize" }])),
      ),
      llmClient: createSequentialFakeLLMClient(
        [[{ textDelta: "Budget end", finishReason: "stop" }]],
        requests,
      ),
      messageManager: createMessageManager({
        bus: createBus(),
        store: createInMemoryMessageStore(),
      }),
      toolScheduler: {
        executeBatch: vi.fn(),
      } as unknown as ToolSchedulerInstance,
    });
    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        runId: "root",
        sessionId: "session",
        directory: "/repo",
        modelId: "fake-model",
        maxSteps: 1,
        currentRunInputs: {
          beforeStep: () => Promise.resolve([]),
          beforeFinish,
          admitRequestAttempt: () => Promise.resolve(),
          confirmRequestSuccess: () => Promise.resolve(),
        },
      }),
    );
    expect(result.terminalReason).toBe("max_steps_finalized");
    expect(beforeFinish).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });
  it("reprepares a stale observation before provider launch without spending a model step", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const beforeStep = vi.fn().mockResolvedValue([]);
    let attempts = 0;
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
    });
    const prepareStep = vi.fn<ContextManager["prepareStep"]>(() =>
      Promise.resolve(preparedStep([{ role: "user", content: "fresh" }])),
    );
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepareStep),
      llmClient: createSequentialFakeLLMClient(
        [[{ textDelta: "Final", finishReason: "stop" }]],
        requests,
      ),
      messageManager,
      toolScheduler: {
        executeBatch: vi.fn(),
      } as unknown as ToolSchedulerInstance,
    });
    const { result } = await consumeLifecycleEvents(
      lifecycle.run({
        runId: "root",
        sessionId: "session",
        directory: "/repo",
        modelId: "fake-model",
        maxSteps: 1,
        currentRunInputs: {
          beforeStep,
          beforeFinish: () => Promise.resolve("finish"),
          admitRequestAttempt: () => {
            if (++attempts === 1)
              return Promise.reject(new RuntimeInputSnapshotChangedError());
            return Promise.resolve();
          },
          confirmRequestSuccess: () => Promise.resolve(),
        },
      }),
    );
    expect(result.terminalReason).toBe("max_steps_finalized");
    expect(beforeStep).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(1);
    const anchors = prepareStep.mock.calls.map(
      ([input]) => input.reminderAnchorId,
    );
    expect(anchors).toHaveLength(2);
    expect(anchors.every((anchor) => typeof anchor === "string")).toBe(true);
    expect(anchors[0]).not.toBe(anchors[1]);
    const finalOwner = (await messageManager.listBySession("session")).find(
      (message) =>
        message.info.role === "assistant" && message.info.finish === "stop",
    );
    expect(finalOwner?.info.id).toBe(anchors[1]);
  });
});

it.each([false, true])(
  "persists one anchored reminder for HTTP retries and sends nothing on save failure (saveFailure=%s)",
  async (saveFailure) => {
    const { createTestContextManager: createContextManager } =
      await import("../../../fixtures/model-fixtures.js");
    const { createReminderCollector } =
      await import("../../../../packages/ohbaby-agent/src/services/reminder/index.js");
    const messageManager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
    });
    const contextManager = createContextManager({
      bus: createBus(),
      messageManager,
      collectReminders: createReminderCollector([
        {
          type: "environment",
          kind: "snapshot",
          audience: "both",
          collect: (): { key: string; text: string } => ({
            key: "env",
            text: "ENV",
          }),
        },
      ]),
      systemPromptProvider: { build: () => Promise.resolve("HOST") },
      tokenCounter: {
        estimateTokens: (text) => text.length,
        getLimit: () => 128000,
      },
      llmClient: {
        generateSummary: () => {
          throw new Error("unexpected summary");
        },
      },
    });
    const prepare = vi.spyOn(contextManager, "prepareStep");
    if (saveFailure)
      vi.spyOn(messageManager, "appendPart").mockRejectedValueOnce(
        new Error("disk full"),
      );
    const requests: InterfaceProviderRequest[] = [];
    const lifecycle = new Lifecycle({
      contextManager,
      messageManager,
      llmClient: createFailThenSucceedLLMClient({
        requests,
        error: Object.assign(new Error("busy"), {
          status: 503,
          headers: { "retry-after-ms": "0" },
        }),
        events: [{ textDelta: "ANSWER", finishReason: "stop" }],
      }),
      toolScheduler: {
        executeBatch: vi.fn(),
      } as unknown as ToolSchedulerInstance,
    });
    const run = consumeLifecycleEvents(
      lifecycle.run({
        directory: "/repo",
        maxSteps: 1,
        modelId: "fake-model",
        sessionId: "s",
      }),
    );
    const result = saveFailure ? undefined : (await run).result;
    if (saveFailure) await expect(run).rejects.toThrow("disk full");
    const history = await messageManager.listBySession("s");
    expect(prepare).toHaveBeenCalledTimes(1);
    if (saveFailure) {
      expect(requests).toEqual([]);
      expect(history.some((message) => message.info.role === "assistant")).toBe(
        false,
      );
    } else {
      expect(result?.success).toBe(true);
      expect(requests).toHaveLength(2);
      expect(requests[0].messages).toBe(requests[1].messages);
      expect(requests[0].messages.at(-1)).toMatchObject({
        role: "user",
        content: expect.stringContaining(
          "Maximum lifecycle steps reached",
        ) as string,
      });
      expect(JSON.stringify(history)).not.toContain(
        "Maximum lifecycle steps reached",
      );
      const replay = await contextManager.assemble("s", "/repo", {
        isSubagent: false,
        toolNames: [],
      });
      expect(JSON.stringify(replay.history)).not.toContain(
        "Maximum lifecycle steps reached",
      );
      const reminder = history
        .flatMap((message) => message.parts)
        .filter((part) => part.metadata?.kind === "system-reminder:v1");
      expect(reminder).toHaveLength(1);
      const owner = history.find(
        (message) => message.info.role === "assistant",
      );
      expect(owner?.info.id).toBe(prepare.mock.calls[0][0].reminderAnchorId);
      expect(reminder[0].metadata?.anchorAssistantId).toBe(owner?.info.id);
    }
  },
);

describe("bounded output continuations", () => {
  const params = {
    directory: "/repo",
    modelId: "fake-model",
    sessionId: "session",
    runId: "run",
  };
  const receipt = { inputTokens: 10, outputTokens: 2, totalTokens: 12 };
  const cut = (textDelta: string): InterfaceProviderStreamEvent => ({
    textDelta,
    finishReason: "length",
    tokenUsage: receipt,
  });
  const halfTool: InterfaceProviderStreamEvent = {
    ...cut("tool preamble"),
    toolCallDeltas: [{ index: 0, name: "read", argumentsDelta: '{"path":' }],
  };
  const blank: InterfaceProviderStreamEvent = {
    ...cut("  "),
    reasoningTextDelta: "thinking",
  };
  const fullTool: InterfaceProviderStreamEvent = {
    finishReason: "tool_calls",
    toolCallDeltas: [
      { index: 0, id: "call_0", name: "read", argumentsDelta: "{}" },
    ],
  };
  const end: InterfaceProviderStreamEvent = {
    textDelta: "end",
    finishReason: "stop",
  };
  const windowStop = {
    ...cut("start"),
    rawFinishReason: "model_context_window_exceeded",
  };
  const overflow = Object.assign(new Error("maximum context length exceeded"), {
    code: "context_length_exceeded",
  });
  const base = preparedStep([{ role: "user", content: "Write it" }]);
  function fixture(
    steps: (
      | InterfaceProviderStreamEvent
      | Error
      | InterfaceProviderStreamEvent[]
    )[],
    forced = compactedStep(base),
  ): {
    lifecycle: Lifecycle;
    manager: ReturnType<typeof createMessageManager>;
    requests: InterfaceProviderRequest[];
    prepare: Mock<ContextManager["prepareStep"]>;
    executeBatch: Mock<ToolSchedulerInstance["executeBatch"]>;
  } {
    const requests: InterfaceProviderRequest[] = [];
    const prepare = vi.fn<ContextManager["prepareStep"]>((options) =>
      Promise.resolve(options.force ? forced : base),
    );
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
    });
    const executeBatch = vi.fn<ToolSchedulerInstance["executeBatch"]>((batch) =>
      deliverFixtureResults(
        batch,
        batch.calls.map(({ callId }) => ({
          callId,
          status: "success",
          output: "ok",
        })),
      ),
    );
    const lifecycle = new Lifecycle({
      contextManager: createContextManagerMock(prepare),
      messageManager: manager,
      llmClient: createScriptedFakeLLMClient(
        steps.map((s) =>
          s instanceof Error
            ? { error: s }
            : { events: Array.isArray(s) ? s : [s] },
        ),
        requests,
      ),
      toolScheduler: { executeBatch } as unknown as ToolSchedulerInstance,
    });
    return { lifecycle, prepare, manager, requests, executeBatch };
  }
  it.each([
    {
      name: "text + text",
      steps: [cut("a"), cut("b"), end],
      body: "abend",
      kinds: ["text", "text"],
    },
    {
      name: "text + blank reasoning",
      steps: [cut("a"), blank, end],
      body: "aend",
      kinds: ["text", "no_text"],
    },
    {
      name: "text + partial tool",
      steps: [cut("a"), halfTool, end],
      body: "end",
      kinds: ["text", "tool_calls"],
    },
    {
      name: "valid tool resets the streak",
      steps: [cut("a"), fullTool, cut("b"), cut("c"), end],
      body: "bcend",
      kinds: ["text", "text", "text"],
    },
  ])(
    "delivers the joined reply and preserves individual messages: $name",
    async ({ steps, body, kinds }) => {
      const f = fixture(steps);
      const { result, events } = await consumeLifecycleEvents(
        f.lifecycle.run(params),
      );
      expect(result).toMatchObject({ success: true, finalResponse: body });
      expect(events.filter((e) => e === "turn:end")).toHaveLength(1);
      const messages = await f.manager.listBySession(params.sessionId);
      const markers = messages.flatMap(({ info }) =>
        info.role === "assistant" &&
        info.error?.name === "MessageOutputLengthError"
          ? [info.error]
          : [],
      );
      expect(markers.map((m) => m.kind)).toEqual(kinds);
      if (kinds.includes("tool_calls"))
        expect(markers.find((m) => m.kind === "tool_calls")?.toolNames).toEqual(
          ["read"],
        );
      expect(f.executeBatch).toHaveBeenCalledTimes(
        steps.includes(fullTool) ? 1 : 0,
      );
      expect(
        messages.flatMap((m) => m.parts).filter((p) => p.type === "tool"),
      ).toHaveLength(steps.includes(fullTool) ? 1 : 0);
      expect(
        messages
          .at(-1)
          ?.parts.some((p) => p.type === "text" && p.text === "end"),
      ).toBe(true);
      expect(messages[1].info).toMatchObject({ parentId: messages[0].info.id });
      expect(
        f.prepare.mock.calls.filter(([input]) => input.force),
      ).toHaveLength(0);
    },
  );

  it.each([
    {
      steps: [cut("a"), cut("b"), cut("c")],
      partial: "abc",
      ending: "the response is still incomplete.",
    },
    {
      steps: [halfTool, halfTool, blank],
      partial: "tool preamble",
      ending: "the last step produced no visible text.",
    },
    {
      steps: [cut("a"), blank, halfTool],
      partial: "atool preamble",
      ending: "the tool calls could not be completed.",
    },
    {
      steps: [cut("a"), halfTool, cut("c")],
      partial: "c",
      ending: "the response is still incomplete.",
    },
  ])(
    "stops the third truncation and keeps its actual terminal reason: $ending",
    async ({ steps, partial, ending }) => {
      const f = fixture(steps);
      const { result } = await consumeLifecycleEvents(f.lifecycle.run(params));
      expect(result).toMatchObject({
        terminalReason: "output_length",
        partialResponse: partial,
        finalResponse:
          "Model output hit the token limit in 3 consecutive steps; " + ending,
        usage: { totalTokens: 36, usageComplete: true },
      });
      const last = (await f.manager.listBySession(params.sessionId)).at(
        -1,
      )?.info;
      expect(last?.role === "assistant" && last.error).toEqual({
        name: "MessageOutputLengthError",
      });
      expect(f.executeBatch).not.toHaveBeenCalled();
    },
  );

  it("discards a completed continuation when an input starts another answer before finish", async () => {
    const f = fixture([cut("a"), end, blank, blank, blank]);
    const { result } = await consumeLifecycleEvents(
      f.lifecycle.run({
        ...params,
        currentRunInputs: {
          beforeStep: () => Promise.resolve([]),
          beforeFinish: () => Promise.resolve("continue"),
          admitRequestAttempt: () => Promise.resolve(),
          confirmRequestSuccess: () => Promise.resolve(),
        },
      }),
    );
    expect(result.terminalReason).toBe("output_length");
    expect(result).not.toHaveProperty("partialResponse");
    const final = fixture([blank]);
    expect(
      (
        await consumeLifecycleEvents(
          final.lifecycle.run({ ...params, maxSteps: 1 }),
        )
      ).result,
    ).not.toHaveProperty("partialResponse");
  });

  it.each(["no-room", "failed-summary", "rejected"] as const)(
    "delivers the saved window fragment when recovery ends in %s",
    async (reason) => {
      const forced =
        reason === "no-room"
          ? base
          : reason === "failed-summary"
            ? {
                ...base,
                compaction: {
                  status: "failed" as const,
                  error: "summarization failed",
                  usageBefore: base.usage,
                  usageAfter: base.usage,
                },
              }
            : compactedStep(base);
      const f = fixture([windowStop, overflow], forced);
      const { result } = await consumeLifecycleEvents(f.lifecycle.run(params));
      expect(result).toMatchObject({
        success: false,
        partialResponse: "start",
        terminalReason:
          reason === "failed-summary"
            ? "context_compaction_failed"
            : "context_overflow",
      });
      expect(f.requests).toHaveLength(reason === "rejected" ? 2 : 1);
      expect(
        f.prepare.mock.calls.filter(([input]) => input.force),
      ).toHaveLength(1);
    },
  );

  it.each(["failed compression", "second rejection"] as const)(
    "keeps ordinary truncated text after a rejected continuation and %s",
    async (reason) => {
      const forced =
        reason === "second rejection"
          ? compactedStep(base)
          : {
              ...base,
              compaction: {
                status: "failed" as const,
                error: "summary failed",
                usageBefore: base.usage,
                usageAfter: base.usage,
              },
            };
      const f = fixture([cut("saved"), overflow, overflow], forced);
      const { result } = await consumeLifecycleEvents(f.lifecycle.run(params));
      expect(result).toMatchObject({
        success: false,
        partialResponse: "saved",
        terminalReason:
          reason === "second rejection"
            ? "context_overflow"
            : "context_compaction_failed",
      });
      expect(
        f.prepare.mock.calls.map(([input]) => Boolean(input.force)),
      ).toEqual([false, false, true]);
    },
  );

  it("only forces window continuations with room for another logical step", async () => {
    for (const last of [halfTool, blank]) {
      const f = fixture([
        { ...last, rawFinishReason: windowStop.rawFinishReason },
        end,
      ]);
      expect(
        (await consumeLifecycleEvents(f.lifecycle.run(params))).result
          .finalResponse,
      ).toBe("end");
      expect(f.prepare.mock.calls.map(([p]) => Boolean(p.force))).toEqual([
        false,
        true,
      ]);
      expect(f.executeBatch).not.toHaveBeenCalled();
    }
    const mixed = fixture([
      cut("one"),
      windowStop,
      { ...cut("three"), rawFinishReason: windowStop.rawFinishReason },
    ]);
    expect(
      (await consumeLifecycleEvents(mixed.lifecycle.run(params))).result,
    ).toMatchObject({
      terminalReason: "output_length",
      partialResponse: "onestartthree",
    });
    expect(mixed.prepare.mock.calls.map(([p]) => Boolean(p.force))).toEqual([
      false,
      false,
      true,
    ]);
    const final = fixture([windowStop]);
    expect(
      (
        await consumeLifecycleEvents(
          final.lifecycle.run({ ...params, maxSteps: 1 }),
        )
      ).result,
    ).toMatchObject({
      terminalReason: "output_length",
      partialResponse: "start",
    });
    expect(final.prepare).toHaveBeenCalledTimes(1);
  });

  it("preserves cancellation, filtering and tool failures while continuing", async () => {
    const cancelled = fixture([cut("a"), end]);
    const controller = new AbortController();
    let steps = 0;
    const { result } = await consumeLifecycleEvents(
      cancelled.lifecycle.run({
        ...params,
        signal: controller.signal,
        currentRunInputs: {
          beforeStep: () => {
            if (++steps === 2) controller.abort();
            return Promise.resolve([]);
          },
          beforeFinish: () => Promise.resolve("finish"),
          admitRequestAttempt: () => Promise.resolve(),
          confirmRequestSuccess: () => Promise.resolve(),
        },
      }),
    );
    expect(result.terminalReason).toBe("cancelled");
    expect(cancelled.requests).toHaveLength(1);
    for (const [finishReason, terminalReason] of [
      ["content_filter", "content_filter"],
      ["tool_calls", "tool_parse_failure"],
    ] as const) {
      const f = fixture([cut("a"), { finishReason }]);
      const { result: failed } = await consumeLifecycleEvents(
        f.lifecycle.run(params),
      );
      expect(failed.terminalReason).toBe(terminalReason);
      expect(failed).not.toHaveProperty("partialResponse");
    }
  });

  it("counts both rejected receipts exactly once within one logical step", async () => {
    const stream = vi
      .spyOn(llmStreaming, "streamResponse")
      .mockImplementation(async function* () {
        yield await Promise.resolve({
          isComplete: false,
          messageSnapshot: { content: null },
          tokenUsage: receipt,
        });
        throw overflow;
      });
    try {
      const f = fixture([]);
      const onStepUsage = vi.fn();
      const { result } = await consumeLifecycleEvents(
        f.lifecycle.run({ ...params, onStepUsage }),
      );
      expect(result).toMatchObject({
        terminalReason: "context_overflow",
        usage: { totalTokens: 24, usageComplete: true },
      });
      expect(onStepUsage.mock.calls).toEqual([
        [{ step: 1, tokenUsage: receipt }],
        [{ step: 1, tokenUsage: receipt }],
      ]);
      expect(f.prepare.mock.calls.map(([p]) => Boolean(p.force))).toEqual([
        false,
        true,
      ]);
    } finally {
      stream.mockRestore();
    }
  });

  it.each(["stale admission", "network retry"] as const)(
    "forces compaction only once across a %s of the continuation",
    async (reason) => {
      const f = fixture(
        reason === "network retry"
          ? [windowStop, [{ textDelta: "lost", tokenUsage: receipt }], end]
          : [windowStop, end],
      );
      let admissions = 0;
      const observed =
        vi.fn<NonNullable<LifecycleSessionParams["onStepUsage"]>>();
      const { result } = await consumeLifecycleEvents(
        f.lifecycle.run({
          ...params,
          onStepUsage: observed,
          currentRunInputs: {
            beforeStep: () => Promise.resolve([]),
            beforeFinish: () => Promise.resolve("finish"),
            admitRequestAttempt: () =>
              reason === "stale admission" && ++admissions === 2
                ? Promise.reject(new RuntimeInputSnapshotChangedError())
                : Promise.resolve(),
            confirmRequestSuccess: () => Promise.resolve(),
          },
        }),
      );
      expect(result).toMatchObject({
        success: true,
        finalResponse: "startend",
      });
      expect(
        f.prepare.mock.calls.map(([input]) => Boolean(input.force)),
      ).toEqual([false, true, false]);
      expect(
        observed.mock.calls.map(([observation]) => observation.step),
      ).toEqual(reason === "network retry" ? [1, 2, 2] : [1, 2]);
      expect(result.usage?.totalTokens).toBe(
        reason === "network retry" ? 24 : 12,
      );
      expect(
        observed.mock.calls.filter(([o]) => o.tokenUsage !== undefined),
      ).toHaveLength(reason === "network retry" ? 2 : 1);
      expect(
        (await f.manager.listBySession(params.sessionId)).filter(
          (m) =>
            m.info.role === "assistant" &&
            m.info.error?.name === "MessageOutputLengthError",
        ),
      ).toHaveLength(1);
    },
  );
});

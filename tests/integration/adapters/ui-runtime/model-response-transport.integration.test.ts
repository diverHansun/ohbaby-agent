import { localExecution } from "../../../../packages/ohbaby-agent/src/execution/index.js";
import { createTestLease } from "../../../../packages/ohbaby-agent/src/execution/testing.js";
import { createRunModel } from "../../../../packages/ohbaby-agent/src/adapters/ui-runtime/run-model.js";
import {
  createTestContextManager as createContextManager,
  TestLifecycle as Lifecycle,
} from "../../../fixtures/model-fixtures.js";
import { describe, expect, it } from "vitest";
import { createBus } from "../../../../packages/ohbaby-agent/src/bus/index.js";

import {
  type LifecycleEvent,
  type LifecycleResult,
} from "../../../../packages/ohbaby-agent/src/core/lifecycle/index.js";
import type { LLMClientInstance } from "ohbaby-llm";
import {
  createInMemoryMessageStore,
  createMessageManager,
} from "../../../../packages/ohbaby-agent/src/core/message/index.js";
import { createToolScheduler } from "../../../../packages/ohbaby-agent/src/core/tool-scheduler/index.js";
import { createPermissionState } from "../../../../packages/ohbaby-agent/src/permission/index.js";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import type {
  RunContext,
  RunRecord,
} from "../../../../packages/ohbaby-agent/src/runtime/run-manager/index.js";
import { RunWorker } from "../../../../packages/ohbaby-agent/src/runtime/run-manager/worker.js";
import {
  createInMemoryStreamBridge,
  END_SENTINEL,
  HEARTBEAT_SENTINEL,
  type StreamBridgeEvent,
} from "../../../../packages/ohbaby-agent/src/runtime/stream-bridge/index.js";
import { createStreamBridgeRunEventSource } from "../../../../packages/ohbaby-agent/src/adapters/ui-runtime/stream-bridge-run-event-source.js";

const tokenUsage = {
  inputBreakdown: {
    cacheRead: 70,
    cacheWrite: 10,
    observed: { cacheRead: true, cacheWrite: true },
    uncached: 20,
  },
  inputTokens: 100,
  outputTokens: 25,
  totalTokens: 125,
} as const;

interface TransportResult {
  readonly executions: number;
  readonly observations: LifecycleEvent[];
  readonly producerEvents: LifecycleEvent[];
  readonly requests: InterfaceProviderRequest[];
  readonly result: Awaited<ReturnType<RunWorker["start"]>>;
  readonly wireEvents: StreamBridgeEvent[];
}

async function runThroughTransport(
  events: readonly InterfaceProviderStreamEvent[],
  abortAfterEvents = false,
): Promise<TransportResult> {
  const bus = createBus();
  const messageManager = createMessageManager({
    bus,
    store: createInMemoryMessageStore(),
  });
  const user = await messageManager.createMessage({
    agent: "build",
    contextScopeId: "subagent_1",
    role: "user",
    sessionId: "child_session",
  });
  await messageManager.appendPart(user.id, { type: "text", text: "continue" });
  const contextManager = createContextManager({
    bus,
    messageManager,
    llmClient: {
      generateSummary: (input) =>
        Promise.resolve({
          text: "unused",
          summaryMessageId: input.summaryMessageId,
          requests: [],
        }),
    },
    systemPromptProvider: { build: () => Promise.resolve("system") },
    tokenCounter: {
      estimateTokens: (text) => Math.ceil(text.length / 4),
      getLimit: () => 100_000,
    },
  });
  let executions = 0;
  const toolScheduler = createToolScheduler({
    bus,
    permission: { ask: () => "once" },
    permissionState: createPermissionState({
      bus,
      initialLevel: "full-access",
    }),
  });
  toolScheduler.register({
    category: "readonly",
    description: "Count executions without external side effects",
    execute: () => {
      executions += 1;
      return { output: "done" };
    },
    name: "lookup",
    parametersJsonSchema: { type: "object", properties: {} },
    source: "builtin",
  });
  const abortController = new AbortController();
  const requests: InterfaceProviderRequest[] = [];
  const llmClient: LLMClientInstance = {
    config: {
      baseUrl: "https://example.invalid/v1",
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
      provider: "fake",
      temperature: 0,
    },
    provider: {
      client: {},
      id: "fake",
      kind: "openai-compatible",
      isAbortError: (error) =>
        error instanceof Error && error.name === "AbortError",
      streamResponse(
        request,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        requests.push(request);
        if (requests.length > 1)
          throw new Error("Unexpected retry or tool step");
        return Promise.resolve(
          (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
            for (const event of events) yield await Promise.resolve(event);
            if (abortAfterEvents) {
              abortController.abort();
              const error = new Error("cancelled");
              error.name = "AbortError";
              throw error;
            }
          })(),
        );
      },
    },
  };
  const lifecycle = new Lifecycle({
    contextManager,
    llmClient,
    messageManager,
    toolScheduler,
  });
  const producerEvents: LifecycleEvent[] = [];
  const streamBridge = createInMemoryStreamBridge({ heartbeatIntervalMs: 0 });
  const source = createStreamBridgeRunEventSource(streamBridge);
  const observations: LifecycleEvent[] = [];
  const wireEvents: StreamBridgeEvent[] = [];
  const collectObservations = (async (): Promise<void> => {
    for await (const event of source.subscribeRunEvents("run_1"))
      observations.push(event);
  })();
  const collectWire = (async (): Promise<void> => {
    for await (const event of streamBridge.subscribe("run/run_1", 0)) {
      if (event !== END_SENTINEL && event !== HEARTBEAT_SENTINEL)
        wireEvents.push(event);
    }
  })();
  const context: RunContext = {
    runModel: createRunModel("fixture", llmClient),
    abortSignal: abortController.signal,
    contextScopeId: "subagent_1",
    directory: "/workspace",
    initiatingUserMessageId: user.id,
    isSubagent: true,
    modelId: "fake-model",
    permissionProfileId: "interactive",
    runId: "run_1",
    execution: localExecution,
    sandboxLease: createTestLease("/workspace"),
    sessionId: "child_session",
    triggerSource: "user",
  };
  const run: RunRecord = {
    createdAt: 1,
    disconnectMode: "continue",
    multitaskStrategy: "reject",
    permissionProfileId: "interactive",
    runId: "run_1",
    sessionId: "child_session",
    status: "pending",
    triggerSource: "user",
  };
  const worker = new RunWorker(context, {
    lifecycle: {
      async *run(
        params,
      ): AsyncGenerator<LifecycleEvent, LifecycleResult, void> {
        const loop = lifecycle.run(params);
        let next = await loop.next();
        while (!next.done) {
          producerEvents.push(next.value);
          yield next.value;
          next = await loop.next();
        }
        return next.value;
      },
    },
    streamBridge,
  });
  try {
    const result = await worker.start({
      onRunning: () => Promise.resolve(),
      run,
    });
    return {
      executions,
      observations,
      producerEvents,
      requests,
      result,
      wireEvents,
    };
  } finally {
    streamBridge.end("run/run_1");
    await Promise.all([collectObservations, collectWire]);
  }
}

describe("model result transport", () => {
  it("keeps producer snapshots and reasoning separate while preserving exact worker wire and canonical usage", async () => {
    const result = await runThroughTransport([
      { reasoningTextDelta: "think" },
      { textDelta: "Hello" },
      { textDelta: " world", finishReason: "stop", tokenUsage },
    ]);
    expect(result.result).toMatchObject({
      status: "succeeded",
      result: {
        finalResponse: "Hello world",
        usage: { ...tokenUsage, usageComplete: true },
      },
    });
    const completion = result.producerEvents.find(
      (event) => event.type === "llm:complete",
    );
    expect(completion?.messageSnapshot).toEqual({ content: "Hello world" });
    expect(completion?.tokenUsage).toEqual(tokenUsage);
    expect(Reflect.ownKeys(completion?.tokenUsage ?? {}).sort()).toEqual([
      "inputBreakdown",
      "inputTokens",
      "outputTokens",
      "totalTokens",
    ]);
    expect(
      result.wireEvents
        .filter((event) => event.event === "message.part.delta")
        .map((event) => event.data),
    ).toEqual([
      {
        content: "Hello",
        delta: "Hello",
        contextScopeId: "subagent_1",
        messageId: completion?.messageId,
        partId: completion?.partId,
        runId: "run_1",
        sessionId: "child_session",
        timestamp: expect.any(Number) as number,
      },
      {
        content: "Hello world",
        delta: " world",
        contextScopeId: "subagent_1",
        messageId: completion?.messageId,
        partId: completion?.partId,
        runId: "run_1",
        sessionId: "child_session",
        timestamp: expect.any(Number) as number,
      },
    ]);
    expect(
      result.wireEvents.find((event) => event.event === "run.llm.complete")
        ?.data,
    ).toEqual({
      contextScopeId: "subagent_1",
      messageId: completion?.messageId,
      partId: completion?.partId,
      finishReason: "stop",
      runId: "run_1",
      sessionId: "child_session",
      step: 1,
      timestamp: expect.any(Number) as number,
      tokenUsage,
    });
    expect(
      result.observations
        .filter((event) => event.type === "llm:delta")
        .map((event) => event.messageSnapshot),
    ).toEqual([{ content: "Hello" }, { content: "Hello world" }]);
    const observedCompletion = result.observations.find(
      (event) => event.type === "llm:complete",
    );
    expect(observedCompletion).toEqual({
      contextScopeId: "subagent_1",
      messageId: completion?.messageId,
      partId: completion?.partId,
      finishReason: "stop",
      sessionId: "child_session",
      step: 1,
      timestamp: expect.any(Number) as number,
      tokenUsage,
      type: "llm:complete",
      runId: "run_1",
    });
    expect(
      result.observations.filter(
        (event) => event.type === "llm:reasoning-delta",
      ),
    ).toMatchObject([{ content: "think", delta: "think" }]);
    expect(result.requests).toHaveLength(1);
    expect(result.executions).toBe(0);
  });

  it.each([
    { argumentsDelta: '{"q":', finishReason: undefined },
    { argumentsDelta: "{}", finishReason: "tool_calls" as const },
  ])(
    "does not authorize tools when aborted with $argumentsDelta and finishReason=$finishReason",
    async ({ argumentsDelta, finishReason }) => {
      const result = await runThroughTransport(
        [
          {
            toolCallDeltas: [
              { index: 3, id: "call_1", name: "lookup", argumentsDelta },
            ],
            finishReason,
            tokenUsage,
          },
        ],
        true,
      );
      expect(result.result.status).toBe("cancelled");
      expect(result.requests).toHaveLength(1);
      expect(result.executions).toBe(0);
      expect(
        result.producerEvents.filter((event) => event.type === "llm:complete"),
      ).toEqual([]);
      expect(
        result.observations.filter((event) => event.type === "llm:complete"),
      ).toEqual([]);
      expect(result.result.result?.usage).toEqual({
        cachedInputTokens: 70,
        inputTokens: 100,
        outputTokens: 25,
        totalTokens: 125,
        usageComplete: false,
      });
      expect(result.result.result?.usage).not.toHaveProperty("inputBreakdown");
      expect(
        result.observations.some((event) => event.type === "tool:start"),
      ).toBe(false);
    },
  );
});

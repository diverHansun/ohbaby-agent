import {
  TestLifecycle as Lifecycle,
  type TestContextManager as ContextManager,
} from "../../../fixtures/model-fixtures.js";
import { messageToUiMessage } from "../../../../packages/ohbaby-agent/src/adapters/ui-state/persistent-store.js";
import { describe, expect, it, vi } from "vitest";
import { createBus } from "../../../../packages/ohbaby-agent/src/bus/index.js";

import type {
  LifecycleEvent,
  LifecycleResult,
} from "../../../../packages/ohbaby-agent/src/core/lifecycle/types.js";
import {
  createInMemoryMessageStore,
  createMessageManager,
  readTokenUsageMetadata,
} from "../../../../packages/ohbaby-agent/src/core/message/index.js";

import type { LLMClientInstance } from "ohbaby-llm";
import type { ToolSchedulerInstance } from "../../../../packages/ohbaby-agent/src/core/tool-scheduler/index.js";
import type { InterfaceProviderStreamEvent } from "ohbaby-llm";
import { serializeHistoryMessages } from "../../../../packages/ohbaby-agent/src/core/context/serializer.js";
import { serializeHistory } from "../../../../packages/ohbaby-agent/src/core/context/serialization.js";
import { ensureInterruptionFact } from "../../../../packages/ohbaby-agent/src/core/message/interruption.js";
import {
  ProviderStreamIdleTimeoutError,
  ProviderStreamInterruptedError,
} from "ohbaby-llm";

function fixture(
  events: InterfaceProviderStreamEvent[],
  after?: () => void,
  retryEvents?: InterfaceProviderStreamEvent[],
): {
  run: (
    signal?: AbortSignal,
  ) => Promise<{ result: LifecycleResult; events: LifecycleEvent[] }>;
  manager: ReturnType<typeof createMessageManager>;
  execute: ReturnType<typeof vi.fn<ToolSchedulerInstance["executeBatch"]>>;
} {
  const manager = createMessageManager({
    bus: createBus(),
    store: createInMemoryMessageStore(),
  });
  let attempt = 0;
  const client: LLMClientInstance = {
    config: {
      provider: "test",
      model: "test",
      interfaceProvider: "openai-compatible",
      baseUrl: "https://test.invalid",
      maxTokens: 100,
      modelProfiles: [
        {
          model: "test",
          contextWindowTokens: 10000,
          reasoningCapabilities: {
            mode: "none",
            wire: "none",
            supportsDisabled: true,
          },
        },
      ],
    },
    provider: {
      id: "test",
      kind: "openai-compatible",
      client: {},
      isAbortError: () => false,
      streamResponse: () =>
        Promise.resolve(
          (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
            const retry = attempt++ > 0 && retryEvents !== undefined;
            for (const event of retry ? retryEvents : events)
              yield await Promise.resolve(event);
            if (!retry) after?.();
          })(),
        ),
    },
  };
  const context: ContextManager = {
    recordMediaRejection: vi.fn(),
    effectiveMediaCapabilities: (_origin, capabilities) => capabilities,
    assemble: vi.fn(),
    compact: vi.fn(),
    disposeScope: vi.fn(),
    disposeSession: vi.fn(),
    getUsage: vi.fn(),
    updateCalibrationFactor: vi.fn(),
    createRunPromptSnapshot: vi.fn().mockResolvedValue({
      systemPrompt: "",
    }),
    prepareStep: vi.fn().mockResolvedValue({
      assembledAt: 1,
      hasSummary: false,
      request: {
        messages: [{ role: "user", content: "test" }],
        tools: undefined,
      },
      sentHeuristic: 10,
      usage: {
        currentTokens: 10,
        contextLimit: 10000,
        remainingTokens: 9990,
        usageRatio: 0.001,
        modelId: "test",
      },
    }),
  };
  const execute = vi
    .fn<ToolSchedulerInstance["executeBatch"]>()
    .mockResolvedValue([]);
  const loop = new Lifecycle({
    contextManager: context,
    llmClient: client,
    messageManager: manager,
    toolScheduler: {
      executeBatch: execute,
    } as unknown as ToolSchedulerInstance,
  });
  return {
    manager,
    execute,
    async run(
      signal,
    ): Promise<{ result: LifecycleResult; events: LifecycleEvent[] }> {
      const iterator = loop.run({
        sessionId: "session",
        contextScopeId: "child",
        modelId: "test",
        directory: "/tmp",
        signal,
      });
      const seen: LifecycleEvent[] = [];
      for (;;) {
        const item = await iterator.next();
        if (item.done) return { result: item.value, events: seen };
        seen.push(item.value);
      }
    },
  };
}
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

describe("failed model history persistence", () => {
  it.each([{ index: 0 }, {}])(
    "rejects an ambiguous tool fragment %j before executing any calls",
    async (fragment) => {
      const f = fixture([
        {
          toolCallDeltas: [
            { index: 0, id: "A", name: "read", argumentsDelta: "{}" },
            { index: 0, id: "B", name: "read", argumentsDelta: '{"path":' },
          ],
        },
        {
          toolCallDeltas: [{ ...fragment, argumentsDelta: '"file"}' }],
          finishReason: "tool_calls",
        },
      ]);
      const { result } = await f.run();
      expect(result.terminalReason).toBe("provider_stream_interrupted");
      expect(result.failureCause).toMatchObject({ source: "protocol" });
      expect(f.execute).not.toHaveBeenCalled();
      expect(
        (await f.manager.listBySession("session"))
          .flatMap((message) => message.parts)
          .some((part) => part.type === "tool"),
      ).toBe(false);
    },
  );

  it.each([
    {
      finishReason: "length" as const,
      error: "MessageOutputLengthError",
      notice: "[Response incomplete: output limit reached.]",
    },
    {
      finishReason: "content_filter" as const,
      error: "MessageContentFilterError",
      notice: "[Response incomplete: content was filtered.]",
    },
  ])(
    "saves $finishReason classification and replays saved text and any applicable continuation notices",
    async ({ finishReason, error, notice }) => {
      const f = fixture([
        { textDelta: "saved body", finishReason, tokenUsage: usage },
      ]);
      const { result } = await f.run();
      expect(result.success).toBe(false);
      const history = await f.manager.listBySession("session");
      expect(history[0].info).toMatchObject({
        role: "assistant",
        finish: "error",
        error: { name: error },
        contextScopeId: "child",
      });
      const body = { role: "assistant", content: `${notice}\nsaved body` };
      const continuation = {
        role: "user",
        content: [
          {
            type: "text",
            source: "system-reminder",
            text: expect.stringContaining(
              "Continue directly from where it stopped",
            ) as unknown,
          },
        ],
      };
      expect(serializeHistoryMessages(history)).toEqual(
        finishReason === "length"
          ? [body, continuation, body, continuation, body]
          : [body],
      );
      expect(serializeHistory(history, { includeToolContext: true })).toContain(
        `${notice}\nsaved body`,
      );
      expect(f.execute).not.toHaveBeenCalled();
    },
  );
  it.each(["length", "content_filter"] as const)(
    "saves accepted usage on a no-body %s fact",
    async (finishReason) => {
      const f = fixture([{ finishReason, tokenUsage: usage }]);
      await f.run();
      const history = await f.manager.listBySession("session");
      expect(history[0].parts).toHaveLength(1);
      expect(history[0].parts[0]).toMatchObject({
        type: "text",
        synthetic: true,
      });
      expect(readTokenUsageMetadata(history[0].parts[0].metadata)).toEqual(
        usage,
      );
    },
  );
  it.each([
    new ProviderStreamIdleTimeoutError(100, 100),
    Object.assign(new Error("wire closed"), { code: "ECONNRESET" }),
  ])(
    "stores partial output but hides a retried %s from model history",
    async (failure) => {
      const f = fixture(
        [{ textDelta: "saved fragment" }],
        () => {
          throw failure;
        },
        [{ textDelta: "finished", finishReason: "stop" }],
      );
      const { result } = await f.run();
      expect(result.success).toBe(true);
      const history = await f.manager.listBySession("session");
      expect(history[0].info).toMatchObject({
        finish: "error",
        error: { name: "MessageStreamInterruptedError", retried: true },
      });
      expect(history[0].parts).toEqual([
        expect.objectContaining({ type: "text", text: "saved fragment" }),
      ]);
      expect(serializeHistoryMessages(history)).toEqual([
        { role: "assistant", content: "finished" },
      ]);
      expect(
        serializeHistory(history, { includeToolContext: true }),
      ).not.toContain("saved fragment");
      expect(f.execute).not.toHaveBeenCalled();
    },
  );
  it("honors a retireable legacy interruption fact without visible text", async () => {
    const f = fixture([]);
    const interrupted = await f.manager.createMessage({
      sessionId: "session",
      contextScopeId: "child",
      role: "assistant",
      agent: "primary",
    });
    if (interrupted.role !== "assistant") throw new Error("Expected assistant");
    await f.manager.updateMessage(interrupted.id, {
      finish: "error",
      error: { name: "MessageStreamInterruptedError" },
    });
    await ensureInterruptionFact(
      f.manager,
      interrupted,
      "MessageStreamInterruptedError",
    );
    const history = await f.manager.listBySession("session");
    expect(history[0].info).toMatchObject({
      error: { name: "MessageStreamInterruptedError" },
    });
    expect(history[0].parts).toHaveLength(1);
    expect(history[0].parts[0]).toMatchObject({
      type: "text",
      synthetic: true,
      metadata: { kind: "lifecycle-interruption" },
      contextScopeId: "child",
    });
    expect(serializeHistoryMessages(history)).toEqual([
      {
        role: "assistant",
        content:
          "[Response interrupted: the saved text below may be incomplete.]",
      },
    ]);
    await f.manager.updatePart(history[0].parts[0].id, {
      time: { compacted: 2 },
    });
    const assistant = history[0].info;
    if (assistant.role !== "assistant") throw new Error("Expected assistant");
    await ensureInterruptionFact(
      f.manager,
      assistant,
      "MessageStreamInterruptedError",
    );
    const retired = await f.manager.listBySession("session");
    expect(retired[0].parts).toHaveLength(1);
    expect(serializeHistoryMessages(retired)).toEqual([]);
  });
  it.each(["private unfinished body", ""])(
    "keeps cancellation body only in storage: %j",
    async (body) => {
      const controller = new AbortController();
      const f = fixture(body ? [{ textDelta: body }] : [], () => {
        controller.abort();
      });
      const { result, events } = await f.run(controller.signal);
      expect(result.terminalReason).toBe("cancelled");
      expect(events.some((event) => event.type === "llm:retrying")).toBe(false);
      const history = await f.manager.listBySession("session");
      expect(history[0].info).toMatchObject({
        error: { name: "MessageAbortedError" },
      });
      const facts = history[0].parts.filter(
        (p) => p.type === "text" && p.synthetic,
      );
      expect(facts).toHaveLength(1);
      expect(
        history[0].parts.filter((p) => p.type === "text" && !p.synthetic),
      ).toHaveLength(body ? 1 : 0);
      expect(serializeHistoryMessages(history)).toEqual([
        { role: "assistant", content: "[Response cancelled by the user.]" },
      ]);
      expect(serializeHistory(history, { includeToolContext: true })).toBe(
        "assistant: [Response cancelled by the user.]",
      );
    },
  );
  it.each([
    new Error("unknown provider failure"),
    new ProviderStreamInterruptedError(
      new Error("native projection invalid"),
      "protocol",
    ),
  ])("does not schedule retries or replay text after %s", async (error) => {
    const f = fixture([{ textDelta: "unsafe partial" }], () => {
      throw error;
    });
    const { result, events } = await f.run();
    expect(result.terminalReason).toBe("provider_stream_interrupted");
    expect(events.some((event) => event.type === "llm:retrying")).toBe(false);
    const history = await f.manager.listBySession("session");
    expect(history[0].info).toMatchObject({ finish: "error" });
    expect(serializeHistoryMessages(history)).toEqual([]);
    expect(
      serializeHistory(history, { includeToolContext: true }),
    ).not.toContain("unsafe partial");
  });

  it("treats malformed arguments as a tool error without retrying the model step", async () => {
    const f = fixture(
      [
        { textDelta: "attempting tool call" },
        {
          toolCallDeltas: [
            { index: 0, id: "tool", name: "write", argumentsDelta: "{" },
          ],
          finishReason: "tool_calls",
        },
      ],
      undefined,
      [{ textDelta: "I can correct the arguments.", finishReason: "stop" }],
    );
    f.execute.mockImplementation(async (batch) => {
      const call = batch.calls[0];
      expect(call).toMatchObject({
        callId: "tool",
        params: {},
        rawArgumentsExcerpt: "{",
        parseError: "Invalid JSON in tool arguments.",
      });
      const failure = {
        callId: "tool",
        status: "error" as const,
        error: {
          type: "ValidationError" as const,
          message: "Invalid JSON in tool arguments.",
        },
        execution: {
          phase: "ended" as const,
          createdAt: 1,
          phaseStartedAt: 2,
          endedAt: 2,
          outcome: "error" as const,
        },
      };
      await batch.observer?.onCallSettled(call, 0, failure);
      return [failure];
    });
    const { result, events } = await f.run();
    expect(result.success).toBe(true);
    expect(events.some((event) => event.type === "llm:retrying")).toBe(false);
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it("persists an ordinary failed tool's partial output through the lifecycle state conversion", async () => {
    const controller = new AbortController();
    const f = fixture([
      {
        toolCallDeltas: [
          { index: 0, id: "bash-1", name: "bash", argumentsDelta: "{}" },
        ],
        finishReason: "tool_calls",
      },
    ]);
    f.execute.mockImplementation(async (batch) => {
      const result = {
        callId: "bash-1",
        status: "error" as const,
        output: "partial stdout",
        execution: {
          phase: "ended" as const,
          createdAt: 1,
          phaseStartedAt: 2,
          endedAt: 2,
          outcome: "error" as const,
        },
        error: { type: "ExecutionError" as const, message: "shell failed" },
        metadata: { uiToolSource: "builtin", status: "failed", exitCode: 9 },
      };
      await batch.observer?.onCallSettled(batch.calls[0], 0, result);
      controller.abort();
      return [result];
    });
    await f.run(controller.signal);
    const history = await f.manager.listBySession("session");
    const tool = history[0].parts.find((part) => part.type === "tool");
    expect(tool).toMatchObject({
      type: "tool",
      state: { status: "error", output: "partial stdout" },
    });
    const saved = messageToUiMessage(history[0])?.parts.find(
      (part) => part.type === "tool-result",
    );
    expect(saved).toMatchObject({
      result: {
        output: "partial stdout",
        outputAvailable: true,
        error: "shell failed",
        details: { kind: "bash", exitCode: 9 },
      },
    });
  });

  it("keeps accepted tool results when the user cancels during tool execution", async () => {
    const controller = new AbortController();
    const f = fixture([
      {
        toolCallDeltas: [
          { index: 0, id: "read-1", name: "read", argumentsDelta: "{}" },
        ],
        finishReason: "tool_calls",
      },
    ]);
    f.execute.mockImplementation(async (batch) => {
      const result = {
        callId: "read-1",
        status: "success" as const,
        output: "saved tool fact",
        execution: {
          phase: "ended" as const,
          createdAt: 1,
          phaseStartedAt: 2,
          endedAt: 2,
          outcome: "success" as const,
        },
      };
      await batch.observer?.onCallSettled(batch.calls[0], 0, result);
      controller.abort();
      return [result];
    });
    const { result } = await f.run(controller.signal);
    expect(result.terminalReason).toBe("cancelled");
    const history = await f.manager.listBySession("session");
    expect(history[0].info).toMatchObject({ finish: "tool_calls" });
    expect(history[0].info).not.toHaveProperty("error");
    expect(serializeHistoryMessages(history)).toEqual([
      {
        role: "assistant",
        content: null,
        toolCalls: [{ callId: "read-1", name: "read", argumentsJson: "{}" }],
      },
      { role: "tool", callId: "read-1", content: "saved tool fact" },
      { role: "assistant", content: "[Response cancelled by the user.]" },
    ]);
  });
});

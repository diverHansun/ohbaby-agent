import type { TestContextManagerOptions as ContextManagerOptions } from "../../../fixtures/model-fixtures.js";
import { createTestContextManager as createContextManager } from "../../../fixtures/model-fixtures.js";
import {
  encodeDiagnosticEvent,
  type Logger,
} from "../../../../packages/ohbaby-agent/src/observability/logger.js";
import { buildCompressionPrompt } from "../../../../packages/ohbaby-agent/src/core/context/compression-prompt.js";
import { estimatePreparedRequestHeuristic } from "../../../../packages/ohbaby-agent/src/core/context/token-estimation.js";
import { describe, expect, it, vi } from "vitest";
import { ProviderStreamInterruptedError } from "ohbaby-llm";
import type { SummaryRequestRecord } from "../../../../packages/ohbaby-agent/src/core/message/types.js";
import { createBus } from "../../../../packages/ohbaby-agent/src/bus/index.js";
import {
  createInMemoryMessageStore,
  createMessageManager,
} from "../../../../packages/ohbaby-agent/src/core/message/index.js";

import type { ContextLLMClient } from "../../../../packages/ohbaby-agent/src/core/context/types.js";
import { createHeuristicTokenCounter } from "../../../../packages/ohbaby-agent/src/services/llm-model/tokenCounting.js";

const fixtureInput = {
  sessionId: "s",
  directory: "/repo",
  modelId: "m",
  toolNames: [],
  tools: undefined,
  force: true,
  requestSettings: {
    model: "m",
    maxTokens: 4096,
    reasoning: {
      intent: {
        enabled: false,
        effort: "medium",
        explicit: { enabled: false, effort: false },
      },
      mode: "none",
      wire: "none",
      capabilitySource: "test",
    },
  },
} as const;

async function fixture(
  generateSummary: ContextLLMClient["generateSummary"],
  overrides: Partial<ContextManagerOptions> = {},
  historyRepeats = 2000,
): Promise<{
  manager: ReturnType<typeof createContextManager>;
  messages: ReturnType<typeof createMessageManager>;
  input: typeof fixtureInput;
}> {
  const messages = createMessageManager({
    bus: createBus(),
    store: createInMemoryMessageStore(),
  });
  for (let i = 0; i < 8; i++) {
    const message = await messages.createMessage({
      sessionId: "s",
      role: i % 2 ? "assistant" : "user",
      agent: "primary",
    });
    await messages.appendPart(message.id, {
      type: "text",
      text: `message-${String(i)} ` + "history ".repeat(historyRepeats),
    });
  }
  const manager = createContextManager({
    bus: createBus(),
    messageManager: messages,
    systemPromptProvider: { build: () => Promise.resolve("NORMAL SYSTEM") },
    tokenCounter: createHeuristicTokenCounter({ defaultLimit: 128000 }),
    llmClient: { generateSummary },
    ...overrides,
  });
  return { manager, messages, input: fixtureInput };
}
describe("summary prepared request", () => {
  it("forks the complete normal request and caps summary output at the configured ordinary limit", async () => {
    const generateSummary = vi.fn(
      (input: Parameters<ContextLLMClient["generateSummary"]>[0]) =>
        Promise.resolve({
          text: "checkpoint",
          summaryMessageId: input.summaryMessageId,
          requests: [],
        }),
    );
    const { manager, input } = await fixture(generateSummary);
    const normal = await manager.prepareStep({ ...input, force: false });
    const result = await manager.prepareStep(input);
    expect(generateSummary).toHaveBeenCalledTimes(1);
    const summary = generateSummary.mock.calls[0][0];
    expect(summary.request.messages.slice(0, -1)).toEqual(
      normal.request.messages,
    );
    expect(summary.request.settings?.maxTokens).toBe(4096);
    expect(summary.request.settings?.reasoning).toEqual(
      normal.request.settings?.reasoning,
    );
    expect(summary.summaryMessageId).toBeTruthy();
    expect(result.compaction?.compression).toMatchObject({
      summaryMessageId: summary.summaryMessageId,
    });
  });
  it("retries a transport failure only once and leaves history active on failure", async () => {
    const generateSummary = vi.fn(async () => {
      await Promise.resolve();
      throw Object.assign(new Error("disconnected"), { code: "ECONNRESET" });
    });
    const { manager, messages, input } = await fixture(generateSummary);
    const before = await messages.listBySession("s");
    const result = await manager.prepareStep(input);
    expect(generateSummary).toHaveBeenCalledTimes(2);
    expect(result.compaction?.status).toBe("failed");
    expect(await messages.listBySession("s")).toEqual(before);
  });
});

const successfulSummary: ContextLLMClient["generateSummary"] = (input) =>
  Promise.resolve({
    text: "checkpoint",
    summaryMessageId: input.summaryMessageId,
    requests: [],
  });

it.each([
  ["disabled", undefined, 16384],
  ["none", undefined, 16384],
  ["effort", 8192, 24576],
  ["effort", undefined, 32000],
  ["binary", undefined, 32000],
  ["service-default", undefined, 32000],
] as const)(
  "reserves %s thinking with fixed budget %s as %s",
  async (mode, budgetTokens, expected) => {
    const generateSummary = vi.fn(successfulSummary);
    const counter = createHeuristicTokenCounter({
      defaultLimit: 128000,
      defaultMaxOutputTokens: 4096,
    });
    const getBudget = vi.fn(
      (model: string, options?: Parameters<typeof counter.getBudget>[1]) =>
        counter.getBudget(model, options),
    );
    const { manager, input } = await fixture(generateSummary, {
      tokenCounter: { ...counter, getBudget },
    });
    const reasoning = {
      ...input.requestSettings.reasoning,
      mode,
      ...(budgetTokens === undefined ? {} : { budgetTokens }),
    };
    await manager.prepareStep({
      ...input,
      requestSettings: {
        ...input.requestSettings,
        maxTokens: 32000,
        reasoning,
      },
    });
    expect(generateSummary).toHaveBeenCalledOnce();
    expect(generateSummary.mock.calls[0][0].request.settings).toMatchObject({
      maxTokens: expected,
      reasoning,
    });
    expect(
      getBudget.mock.calls.some(
        ([, options]) => options?.requestedOutputTokens === expected,
      ),
    ).toBe(true);
  },
);

it("compacts before 90 percent when the full ordinary output no longer fits", async () => {
  const generateSummary = vi.fn(successfulSummary);
  const { manager, input } = await fixture(generateSummary);
  const result = await manager.prepareStep({
    ...input,
    force: false,
    requestSettings: { ...input.requestSettings, maxTokens: 110000 },
  });
  expect(result.compaction?.status).toBe("compacted");
  if (!result.compaction) throw new Error("Expected compaction");
  expect(
    result.compaction.usageBefore.currentTokens /
      result.compaction.usageBefore.contextLimit,
  ).toBeLessThan(0.9);
  expect(result.compaction.usageBefore.reservedOutputTokens).toBe(110000);
  expect(generateSummary.mock.calls[0][0].request.settings?.maxTokens).toBe(
    16384,
  );
});

it("fits a smaller summary when the system and tools fit a 16K window", async () => {
  const generateSummary = vi.fn(successfulSummary);
  const { manager, input } = await fixture(generateSummary, {
    tokenCounter: createHeuristicTokenCounter({ defaultLimit: 16000 }),
  });
  const result = await manager.prepareStep(input);
  expect(result.compaction?.status).toBe("compacted");
  expect(generateSummary).toHaveBeenCalledOnce();
  expect(generateSummary.mock.calls[0][0].request.settings?.maxTokens).toBe(
    4096,
  );
});

it("discards partial transport output and returns both attempts owned by the committed summary", async () => {
  const records: SummaryRequestRecord[] = [];
  const generateSummary = vi.fn(
    async (input: Parameters<ContextLLMClient["generateSummary"]>[0]) => {
      await Promise.resolve();
      const record: SummaryRequestRecord = {
        requestId: `request-${String(input.attempt)}`,
        messageId: input.summaryMessageId,
        compactionId: input.compactionId,
        purpose: "context-summary",
        attempt: input.attempt,
        startedAt: 1,
        endedAt: 2,
        outcome: input.attempt === 1 ? "error" : "success",
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
          reasoningTokens: 10,
        },
      };
      records.push(record);
      input.onRequestRecord?.(record);
      if (input.attempt === 1)
        throw new ProviderStreamInterruptedError(
          new Error("SDK connection failure after partial text and thinking"),
          "transport",
        );
      return {
        text: "clean replacement",
        summaryMessageId: input.summaryMessageId,
        requests: [record],
      };
    },
  );
  const { manager, messages, input } = await fixture(generateSummary);
  const result = await manager.prepareStep(input);
  expect(generateSummary).toHaveBeenCalledTimes(2);
  expect(generateSummary.mock.calls[0][0].request).toBe(
    generateSummary.mock.calls[1][0].request,
  );
  expect(result.compaction?.compression?.requests).toEqual(records);
  const summary = (await messages.listBySession("s")).find(
    (m) => m.info.id === records[0].messageId,
  );
  expect(summary?.parts).toContainEqual(
    expect.objectContaining({ type: "text", text: "clean replacement" }),
  );
  expect(summary?.info.role).toBe("assistant");
  if (summary?.info.role === "assistant")
    expect(summary.info.modelRequests).toEqual(
      records.filter((record) => record.outcome === "success"),
    );
});

it.each(["protocol", "eof", "provider_abort"] as const)(
  "does not retry a %s interruption",
  async (source) => {
    const generateSummary = vi.fn(async () => {
      await Promise.resolve();
      throw new ProviderStreamInterruptedError(
        Object.assign(new Error("failed"), { code: "ECONNRESET" }),
        source,
      );
    });
    const { manager, input } = await fixture(generateSummary);
    expect((await manager.prepareStep(input)).compaction?.status).toBe(
      "failed",
    );
    expect(generateSummary).toHaveBeenCalledOnce();
  },
);

it.each(["force", "manual"] as const)(
  "%s cancels during network retry delay and keeps completed tool output active",
  async (entry) => {
    const controller = new AbortController();
    const diagnosticRecords: Readonly<Record<string, unknown>>[] = [];
    const logger: Logger = {
      emit(definition, input) {
        diagnosticRecords.push(
          encodeDiagnosticEvent(
            definition,
            input,
            { roots: {} },
            "2026-10-13T00:00:00Z",
          ).record,
        );
      },
    };
    const generateSummary = vi.fn(
      async (input: Parameters<ContextLLMClient["generateSummary"]>[0]) => {
        await Promise.resolve();
        input.onRequestRecord?.({
          requestId: "failed",
          messageId: input.summaryMessageId,
          compactionId: input.compactionId,
          purpose: "context-summary",
          attempt: 1,
          startedAt: 1,
          endedAt: 2,
          outcome: "error",
        });
        setTimeout(() => {
          controller.abort();
        }, 5);
        throw Object.assign(new Error("disconnected"), { code: "ECONNRESET" });
      },
    );
    const { manager, messages, input } = await fixture(generateSummary, {
      logger,
    });
    for (let i = 0; i < 3; i++) {
      const old = await messages.createMessage({
        sessionId: "s",
        role: "assistant",
        agent: "primary",
      });
      await messages.appendPart(old.id, {
        type: "tool",
        tool: "read",
        callId: `old-${String(i)}`,
        state: {
          status: "completed",
          input: { path: "file" },
          output: "ORIGINAL".repeat(12500),
        },
      });
    }
    const before = await messages.listBySession("s");
    const options = { ...input, signal: controller.signal };
    await expect(
      entry === "manual"
        ? manager.compact(input.sessionId, options)
        : manager.prepareStep(options),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(generateSummary).toHaveBeenCalledOnce();
    expect(diagnosticRecords).toHaveLength(1);
    expect(diagnosticRecords[0]).toMatchObject({
      event: "llm.context_summary.unused",
      reason: "aborted",
      attempt: 1,
    });
    expect(diagnosticRecords[0]).not.toHaveProperty("inputTokens");
    expect(await messages.listBySession("s")).toEqual(before);
  },
);

it.each(["force", "manual"] as const)(
  "preserves full tool results and ordinary request prefix for %s summaries",
  async (entry) => {
    const generateSummary = vi.fn(successfulSummary);
    const { manager, messages, input } = await fixture(generateSummary);
    for (let i = 0; i < 3; i++) {
      const old = await messages.createMessage({
        sessionId: "s",
        role: "assistant",
        agent: "primary",
      });
      await messages.appendPart(old.id, {
        type: "tool",
        tool: "read",
        callId: `old-${String(i)}`,
        state: {
          status: "completed",
          input: { path: `file-${String(i)}` },
          output: `TOOL-${String(i)}:` + "ORIGINAL".repeat(3000),
        },
      });
    }
    const latest = await messages.createMessage({
      sessionId: "s",
      role: "user",
      agent: "primary",
    });
    await messages.appendPart(latest.id, { type: "text", text: "continue" });
    const normal = await manager.prepareStep({ ...input, force: false });
    expect(JSON.stringify(normal.request.messages)).toContain(
      "TOOL-0:" + "ORIGINAL".repeat(3000),
    );
    if (entry === "force") await manager.prepareStep(input);
    else await manager.compact(input.sessionId, input);
    expect(generateSummary).toHaveBeenCalledOnce();
    expect(
      generateSummary.mock.calls[0][0].request.messages.slice(0, -1),
    ).toEqual(normal.request.messages);
  },
);

it.each([-1, 0, 1])(
  "checks the actual summary send boundary with %i token headroom",
  async (headroom) => {
    let window = 128000;
    const counter = createHeuristicTokenCounter({ defaultLimit: window });
    const generateSummary = vi.fn(successfulSummary);
    const { manager, input } = await fixture(generateSummary, {
      tokenCounter: {
        ...counter,
        getBudget(model, options) {
          return createHeuristicTokenCounter({
            defaultLimit: window,
          }).getBudget(model, options);
        },
        getLimit: () => window,
      },
    });
    const normal = await manager.prepareStep({ ...input, force: false });
    const summaryTokens = estimatePreparedRequestHeuristic(
      {
        ...normal.request,
        messages: [
          ...normal.request.messages,
          { role: "user", content: buildCompressionPrompt(undefined, 4096) },
        ],
      },
      counter,
    );
    window = summaryTokens + 4096 + 1024 + headroom;
    const result = await manager.prepareStep(input);
    expect(result.compaction?.status).toBe("compacted");
    expect(generateSummary).toHaveBeenCalledOnce();
    const sent = generateSummary.mock.calls[0][0].request;
    expect(
      estimatePreparedRequestHeuristic(sent, counter) +
        (sent.settings?.maxTokens ?? 0) +
        1024,
    ).toBeLessThanOrEqual(window);
    if (headroom < 0)
      expect(sent.messages.length).toBeLessThan(
        normal.request.messages.length + 1,
      );
  },
);

it.each([
  [128000, "none", 16384],
  [200000, "effort", 32768],
] as const)(
  "actually summarizes growing history before capacity is exhausted (window=%i, reasoning=%s)",
  async (window, mode, summaryOutput) => {
    const generateSummary = vi.fn(successfulSummary);
    const counter = createHeuristicTokenCounter({ defaultLimit: window });
    const { manager, messages, input } = await fixture(
      generateSummary,
      {
        tokenCounter: {
          ...counter,
          estimateTokens: (content) => content.length,
        },
      },
      100,
    );
    const requestSettings = {
      ...input.requestSettings,
      maxTokens: 32768,
      reasoning: { ...input.requestSettings.reasoning, mode },
    };
    let triggered = false;
    for (let step = 0; step < 100; step++) {
      const result = await manager.prepareStep({
        ...input,
        force: false,
        requestSettings,
      });
      if (result.compaction) {
        expect(result.compaction.status).toBe("compacted");
        expect(
          result.compaction.usageBefore.currentTokens / window,
        ).toBeLessThan(0.9);
        expect(generateSummary).toHaveBeenCalledOnce();
        const request = generateSummary.mock.calls[0][0].request;
        expect(request.settings?.maxTokens).toBe(summaryOutput);
        const summaryInput = estimatePreparedRequestHeuristic(request, {
          estimateTokens: (content) => content.length,
        });
        expect(summaryInput).toBeLessThanOrEqual(window - summaryOutput - 1024);
        expect(summaryInput + 16384).toBeGreaterThanOrEqual(
          window - summaryOutput - 1024,
        );
        triggered = true;
        break;
      }
      const message = await messages.createMessage({
        sessionId: input.sessionId,
        role: step % 2 ? "assistant" : "user",
        agent: "primary",
      });
      await messages.appendPart(message.id, {
        type: "text",
        text: "x".repeat(2048),
      });
    }
    expect(triggered).toBe(true);
  },
);

it.each([-1, 0, 1])(
  "checks automatic early capacity at %i token headroom",
  async (headroom) => {
    let window = 128000;
    const counter = createHeuristicTokenCounter({ defaultLimit: window });
    const generateSummary = vi.fn(successfulSummary);
    const { manager, input } = await fixture(generateSummary, {
      tokenCounter: {
        ...counter,
        getBudget(model, options) {
          return createHeuristicTokenCounter({
            defaultLimit: window,
          }).getBudget(model, options);
        },
        getLimit: () => window,
      },
    });
    const normal = await manager.prepareStep({ ...input, force: false });
    const summaryInput = estimatePreparedRequestHeuristic(
      {
        ...normal.request,
        messages: [
          ...normal.request.messages,
          { role: "user", content: buildCompressionPrompt(undefined, 4096) },
        ],
      },
      counter,
    );
    window =
      summaryInput + input.requestSettings.maxTokens + 4096 + 1024 + headroom;
    const result = await manager.prepareStep({ ...input, force: false });
    expect(result.compaction?.status).toBe(
      headroom <= 0 ? "compacted" : undefined,
    );
    expect(generateSummary).toHaveBeenCalledTimes(headroom <= 0 ? 1 : 0);
  },
);

it("compacts retimed anchored history and persists only the final recollected reminder", async () => {
  const generateSummary = vi.fn(successfulSummary);
  let collection = 0;
  const { manager, messages, input } = await fixture(generateSummary, {
    collectReminders: () =>
      Promise.resolve([
        {
          type: "environment",
          key: `state-${String(++collection)}`,
          text: `STATE-${String(collection)}`,
        },
      ]),
  });
  const history = await messages.listBySession("s");
  const owner = history[1];
  const late = await messages.createMessage({
    sessionId: "s",
    role: "user",
    agent: "primary",
  });
  await messages.appendPart(late.id, {
    type: "text",
    synthetic: true,
    text: "<system-reminder>OLD</system-reminder>",
    metadata: {
      kind: "system-reminder:v1",
      reminderType: "environment",
      key: "old",
      anchorAssistantId: owner.info.id,
    },
  });
  const result = await manager.prepareStep({
    ...input,
    reminderAnchorId: "new-owner",
  });
  expect(result.compaction?.status).toBe("compacted");
  expect(generateSummary).toHaveBeenCalledTimes(1);
  expect(
    JSON.stringify(generateSummary.mock.calls[0][0].request.messages),
  ).toContain("STATE-1");
  expect(JSON.stringify(result.request.messages)).toContain("STATE-2");
  expect(JSON.stringify(result.request.messages)).not.toContain("STATE-1");
  const after = await messages.listBySession("s");
  const parts = after.flatMap((message) => message.parts);
  expect(
    parts.filter((part) => part.metadata?.anchorAssistantId === "new-owner"),
  ).toMatchObject([{ text: "<system-reminder>\nSTATE-2\n</system-reminder>" }]);
  const reminder = after.find((message) => message.info.id === late.id);
  const compactedOwner = after.find(
    (message) => message.info.id === owner.info.id,
  );
  if (!reminder || !compactedOwner)
    throw new Error("Missing compacted owner or reminder");
  expect(
    reminder.parts.every((part) => part.time?.compacted !== undefined),
  ).toBe(true);
  expect(
    compactedOwner.parts.every((part) => part.time?.compacted !== undefined),
  ).toBe(true);
});

it("keeps manual instructions on a rebuilt request, then uses the default prompt for automatic compression", async () => {
  const generateSummary = vi
    .fn(successfulSummary)
    .mockRejectedValueOnce(
      Object.assign(
        new Error(
          "maximum context length is 100000 tokens, but you requested 102000 tokens",
        ),
        { code: "context_length_exceeded" },
      ),
    );
  const { manager, input, messages } = await fixture(generateSummary, {
    compressionThreshold: 0.2,
  });
  const instructions = "Keep the compatibility rationale.";
  const manual = await manager.compact(input.sessionId, {
    ...input,
    instructions: " " + instructions + " ",
  });
  expect(manual.status).toBe("compacted");
  const requests = generateSummary.mock.calls.map(([call]) => call.request);
  expect(requests).toHaveLength(2);
  expect(requests[1].messages.length).toBeLessThan(requests[0].messages.length);
  for (const request of requests) {
    expect(request.messages.at(-1)?.content).toEqual(
      expect.stringContaining(instructions),
    );
  }
  for (let i = 0; i < 6; i++) {
    const message = await messages.createMessage({
      sessionId: input.sessionId,
      role: i % 2 === 0 ? "user" : "assistant",
      agent: "primary",
    });
    await messages.appendPart(message.id, {
      type: "text",
      text: "new history ".repeat(1800),
    });
  }
  const next = await manager.prepareStep({ ...input, force: false });
  expect(next.compaction?.status).toBe("compacted");
  expect(
    generateSummary.mock.lastCall?.[0].request.messages.at(-1)?.content,
  ).toBe(buildCompressionPrompt(undefined, 4096));
});

it("rejects a fixed thinking budget that leaves fewer than 1024 body tokens", async () => {
  const generateSummary = vi.fn(successfulSummary);
  const { manager, input, messages } = await fixture(generateSummary);
  const before = await messages.listBySession("s");
  const result = await manager.prepareStep({
    ...input,
    requestSettings: {
      ...input.requestSettings,
      maxTokens: 16384,
      reasoning: {
        ...input.requestSettings.reasoning,
        mode: "effort",
        budgetTokens: 16000,
      },
    },
  });
  expect(result.compaction).toMatchObject({
    status: "failed",
    error: expect.stringMatching(/16384.*16000.*1,024/) as unknown,
  });
  expect(generateSummary).not.toHaveBeenCalled();
  expect(await messages.listBySession("s")).toEqual(before);
});

it("reports the fixed overhead after switching a session with history to a smaller model", async () => {
  const generateSummary = vi.fn(successfulSummary);
  const { manager, input, messages } = await fixture(generateSummary, {
    tokenCounter: createHeuristicTokenCounter({ defaultLimit: 32768 }),
    systemPromptProvider: {
      build: () => Promise.resolve("tool ".repeat(19000)),
    },
  });
  const before = await messages.listBySession("s");
  const step = await manager.prepareStep({
    ...input,
    requestSettings: { ...input.requestSettings, maxTokens: 8192 },
  });
  expect(step.compaction).toMatchObject({
    status: "failed",
    compression: { status: "skipped", reason: "window-too-small" },
    error: expect.stringContaining(
      "context window (32,768 tokens) is too small",
    ) as unknown,
  });
  expect(generateSummary).not.toHaveBeenCalled();
  expect(await messages.listBySession("s")).toEqual(before);
});

it("keeps an oversized latest read intact at 32K when the fixed overhead fits", async () => {
  const generateSummary = vi.fn(successfulSummary);
  const { manager, input, messages } = await fixture(
    generateSummary,
    {
      systemPromptProvider: {
        build: () => Promise.resolve("base".repeat(12500)),
      },
      tokenCounter: createHeuristicTokenCounter({ defaultLimit: 32768 }),
    },
    10,
  );
  const latest = await messages.createMessage({
    sessionId: "s",
    role: "assistant",
    agent: "primary",
  });
  await messages.appendPart(latest.id, {
    type: "tool",
    tool: "read",
    callId: "read-large",
    state: {
      status: "completed",
      input: { file_path: "large.txt" },
      output: "file".repeat(11264),
    },
  });
  const before = await messages.listBySession("s");
  const step = await manager.prepareStep({
    ...input,
    requestSettings: { ...input.requestSettings, maxTokens: 8192 },
  });
  expect(step.compaction).toMatchObject({
    status: "failed",
    error: expect.stringMatching(
      /Summary request exceeds|Compacted request exceeds/,
    ) as unknown,
  });
  expect(await messages.listBySession("s")).toEqual(before);
});

it.each([true, false])(
  "classifies an oversized protected input batch using only fixed overhead (fixed overflow=%s)",
  async (fixedOverflow) => {
    const generateSummary = vi.fn(successfulSummary);
    const { manager, input, messages } = await fixture(
      generateSummary,
      {
        tokenCounter: createHeuristicTokenCounter({ defaultLimit: 32768 }),
        systemPromptProvider: {
          build: () =>
            Promise.resolve("base".repeat(fixedOverflow ? 24000 : 12000)),
        },
      },
      1,
    );
    const user = await messages.createMessage({
      sessionId: "s",
      agent: "primary",
      role: "user",
      runId: "run",
      runtimeInput: {
        inputId: "steer",
        kind: "user-steer",
        targetRunId: "run",
        sourceId: "prompt",
      },
    });
    await messages.appendPart(user.id, {
      type: "text",
      text: "word".repeat(15000),
    });
    const protectedInputs = (await messages.listBySession("s")).filter(
      (m) => m.info.id === user.id,
    );
    const preparing = manager.prepareStep({
      ...input,
      requestSettings: { ...input.requestSettings, maxTokens: 8192 },
      runId: "run",
      protectedInputs,
    });
    if (fixedOverflow) {
      const step = await preparing;
      expect(step.compaction?.compression).toMatchObject({
        status: "skipped",
        reason: "window-too-small",
      });
      expect(step.compaction?.error).toContain(
        "system prompt, tools and reminders need about 24,",
      );
    } else
      await expect(preparing).rejects.toThrow(
        "Current-run input batch exceeds",
      );
    expect(generateSummary).not.toHaveBeenCalled();
  },
);

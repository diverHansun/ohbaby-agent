import { createTestContextManager as createContextManager } from "../../../fixtures/model-fixtures.js";
import { describe, expect, it } from "vitest";
import type { ModelOrigin, PreparedRequestSettings } from "ohbaby-llm";
import { createInMemoryRunLedger } from "../../../../packages/ohbaby-agent/src/runtime/run-ledger/index.js";
import { InMemoryPromptSubmissionStore } from "../../../../packages/ohbaby-agent/src/runtime/prompt-scheduler/in-memory-store.js";
import { InMemoryCurrentRunInputStore } from "../../../../packages/ohbaby-agent/src/runtime/prompt-scheduler/current-run-inputs.js";
import { createBus } from "../../../../packages/ohbaby-agent/src/bus/index.js";
import {
  createInMemoryMessageStore,
  createMessageManager,
  type MessageWithParts,
} from "../../../../packages/ohbaby-agent/src/core/message/index.js";

import type { ConversationChange } from "../../../../packages/ohbaby-agent/src/core/message/types.js";
import { estimatePreparedRequestHeuristic } from "../../../../packages/ohbaby-agent/src/core/context/token-estimation.js";

async function setup(
  limit = 128000,
  kind: "user-steer" | "subagent-status" | "subagent-result" = "user-steer",
  processedInputIds?: ReadonlySet<string>,
): Promise<{
  context: ReturnType<typeof createContextManager>;
  messages: ReturnType<typeof createMessageManager>;
  protectedInput: MessageWithParts;
  collected: unknown[];
  counter: { estimateTokens: (text: string) => number; getLimit: () => number };
}> {
  const messages = createMessageManager({
    bus: createBus(),
    store: createInMemoryMessageStore(),
  });
  for (let index = 0; index < 8; index++) {
    const message = await messages.createMessage({
      id: `old-${String(index)}`,
      sessionId: "session",
      role: index % 2 ? "assistant" : "user",
      agent: "primary",
    });
    await messages.appendPart(message.id, {
      type: "text",
      text:
        `Old context ${String(index)} ` +
        "x".repeat(limit <= 10000 ? 300 : 6000),
    });
  }
  const input = await messages.createMessage({
    id: "input-message",
    runId: "run-a",
    sessionId: "session",
    role: "user",
    agent: "primary",
    runtimeInput: {
      kind,
      inputId: "input-a",
      targetRunId: "run-a",
      sourceId: "prompt",
    },
  });
  await messages.appendPart(input.id, {
    type: "text",
    text: "UNSENT-STEER-ORIGINAL",
  });
  const protectedInput = (await messages.listBySession("session")).find(
    (message) => message.info.id === input.id,
  );
  if (!protectedInput) throw new Error("Input missing");
  const collected: unknown[] = [];
  const counter = {
    estimateTokens: (text: string): number => text.length,
    getLimit: (): number => limit,
  };
  const context = createContextManager({
    ...(processedInputIds
      ? {
          filterModelHistory: (
            history: readonly MessageWithParts[],
          ): Promise<readonly MessageWithParts[]> =>
            Promise.resolve(
              history.filter(
                (m) =>
                  !m.info.runtimeInput ||
                  processedInputIds.has(m.info.runtimeInput.inputId),
              ),
            ),
        }
      : {}),
    bus: createBus(),
    messageManager: messages,
    systemPromptProvider: { build: () => Promise.resolve("system") },
    tokenCounter: counter,
    llmClient: {
      generateSummary: (input) => {
        collected.push(input.request);
        return Promise.resolve({
          text: "condensed history",
          summaryMessageId: input.summaryMessageId,
          requests: [],
        });
      },
    },
  });
  return { context, messages, protectedInput, collected, counter };
}
const prepare = {
  sessionId: "session",
  runId: "run-a",
  directory: "/repo",
  modelId: "model",
  toolNames: [],
  tools: undefined,
};
describe("durable inputs in prepared context", () => {
  it("binds a new wake-up run's effort only to a real steer in its first protected batch", async () => {
    const processedInputIds = new Set<string>();
    const { context, messages, protectedInput } = await setup(
      128000,
      "subagent-status",
      processedInputIds,
    );
    const modelOrigin: ModelOrigin = {
      provider: "test",
      model: "model",
      protocol: "anthropic",
      endpoint: "https://fixture.invalid",
    };
    const settings = (effort: "low" | "medium"): PreparedRequestSettings => ({
      maxTokens: 512,
      model: "model",
      conversationCapabilities: { effort: true, tools: false },
      reasoning: {
        mode: "effort",
        effort,
        wire: "anthropic-adaptive",
        capabilitySource: "test",
        intent: {
          enabled: true,
          effort,
          explicit: { enabled: true, effort: true },
        },
      },
    });
    const baseline = await context.prepareStep({
      ...prepare,
      modelOrigin,
      requestSettings: settings("low"),
    });
    async function commitStep(
      messageId: string,
      runId: string,
      change?: ConversationChange,
    ): Promise<void> {
      await messages.createMessage({
        id: messageId,
        role: "assistant",
        sessionId: "session",
        agent: "primary",
        runId,
      });
      await messages.appendPart(messageId, {
        type: "text",
        text: "Completed step",
      });
      await messages.updateMessage(messageId, {
        modelRequests: [
          {
            purpose: "agent-step",
            runId,
            messageId,
            requestId: messageId + "-request",
            attempt: 1,
            startedAt: 1,
            endedAt: 2,
            outcome: "success",
            step: 1,
            conversationChange: change,
          },
        ],
      });
    }
    await commitStep(
      "previous-assistant",
      "previous-run",
      baseline.request.conversationChange,
    );
    const wake = {
      ...prepare,
      modelOrigin,
      requestSettings: settings("medium"),
    };
    expect(
      (
        await context.prepareStep({
          ...wake,
          protectedInputs: [protectedInput],
        })
      ).request.conversationChange?.kind,
    ).toBe("baseline");
    const storedSteer = await messages.createMessage({
      id: "steer-id",
      sessionId: "session",
      agent: "primary",
      role: "user",
      runId: "run-a",
      runtimeInput: {
        kind: "user-steer",
        inputId: "steer-input",
        targetRunId: "run-a",
        sourceId: "steer-prompt",
      },
    });
    await messages.appendPart(storedSteer.id, {
      type: "text",
      text: "real user steer",
    });
    const realSteer = (await messages.listBySession("session")).find(
      (m) => m.info.id === storedSteer.id,
    );
    if (!realSteer) throw new Error("Expected durable steer");
    const changed = await context.prepareStep({
      ...wake,
      protectedInputs: [protectedInput, realSteer],
    });
    const position = changed.request.messages.findIndex(
      (m) => m.role === "user" && m.content === "real user steer",
    );
    expect(position).toBeGreaterThan(0);
    expect(changed.request.conversationChange).toEqual({
      kind: "update",
      messageId: "steer-id",
      position: "before",
      effort: "medium",
    });
    expect(changed.request.settings?.conversationProjection).toEqual({
      baseEffort: "low",
      updates: [{ beforeMessage: position, effort: "medium" }],
    });
    await commitStep(
      "wake-answer",
      "run-a",
      changed.request.conversationChange,
    );
    for (const id of changed.request.inputIds ?? []) processedInputIds.add(id);
    const replay = await context.prepareStep({ ...wake, runId: "run-b" });
    expect(replay.request.conversationChange?.kind).toBe("reuse");
    const boundary =
      replay.request.settings?.conversationProjection?.updates[0];
    if (!boundary) throw new Error("Missing replayed switch");
    expect(replay.request.messages[boundary.beforeMessage]).toEqual({
      role: "user",
      content: "real user steer",
    });
  });
  it.each(["user-steer", "subagent-status", "subagent-result"] as const)(
    "preserves %s input through compaction and measures exactly what it sends",
    async (kind) => {
      const { context, protectedInput, collected, counter } = await setup(
        128000,
        kind,
      );
      const prepared = await context.prepareStep({
        ...prepare,
        force: true,
        protectedInputs: [protectedInput],
      });
      expect(prepared.request.inputIds).toEqual(["input-a"]);
      expect(prepared.request.messages).toContainEqual({
        role: "user",
        content: "UNSENT-STEER-ORIGINAL",
      });
      expect(
        JSON.stringify(prepared.request.messages).match(
          /UNSENT-STEER-ORIGINAL/g,
        ),
      ).toHaveLength(1);
      expect(collected.length).toBeGreaterThan(0);
      expect(JSON.stringify(collected)).toContain("UNSENT-STEER-ORIGINAL");
      expect(prepared.sentHeuristic).toBe(
        estimatePreparedRequestHeuristic(prepared.request, counter),
      );
      expect(prepared.composition).toBeDefined();
    },
  );
  it("never replays an unsent old-run input into another run or its summary", async () => {
    const { context, collected } = await setup();
    const prepared = await context.prepareStep({
      ...prepare,
      runId: "run-b",
      force: true,
    });
    expect(JSON.stringify(prepared.request.messages)).not.toContain(
      "UNSENT-STEER-ORIGINAL",
    );
    expect(JSON.stringify(collected)).not.toContain("UNSENT-STEER-ORIGINAL");
  });
  it("rejects wrong ownership and finite budget overflow without summarizing protected input", async () => {
    const { context, protectedInput, collected } = await setup(100);
    await expect(
      context.prepareStep({
        ...prepare,
        runId: "run-b",
        protectedInputs: [protectedInput],
      }),
    ).rejects.toThrow("owner");
    const oversized = {
      ...protectedInput,
      parts: protectedInput.parts.map((part) =>
        part.type === "text"
          ? { ...part, text: "protected".repeat(1000) }
          : part,
      ),
    };
    await expect(
      context.prepareStep({ ...prepare, protectedInputs: [oversized] }),
    ).rejects.toThrow("budget");
    expect(JSON.stringify(collected)).not.toContain("protectedprotected");
  });
});

it("rejects an oversized batch of individually fitting durable results without losing their pending bodies", async () => {
  const { context, messages, protectedInput, collected } = await setup(10000);
  const ledger = createInMemoryRunLedger();
  await ledger.createPending({
    runId: "run-a",
    sessionId: "session",
    triggerSource: "user",
  });
  await ledger.markRunning("run-a");
  const inputs = new InMemoryCurrentRunInputStore({
    runLedger: ledger,
    promptStore: new InMemoryPromptSubmissionStore(),
    messageManager: messages,
  });
  const bodies = [
    "RESULT-A:" + "a".repeat(5500),
    "RESULT-B:" + "b".repeat(5500),
  ];
  for (const [index, body] of bodies.entries()) {
    const inputId = `result-${String(index)}`;
    const messageId = `result-message-${String(index)}`;
    await inputs.acceptRuntimeInput({
      inputId,
      runId: "run-a",
      sessionId: "session",
      source: "subagent-result",
      sourceId: `execution-${String(index)}`,
      message: {
        info: {
          ...protectedInput.info,
          id: messageId,
          runtimeInput: undefined,
        },
        parts: [
          {
            type: "text",
            id: `${messageId}:body`,
            messageId,
            sessionId: "session",
            orderIndex: 0,
            text: body,
          },
        ],
      },
    });
  }
  const pendingBefore = await inputs.listPending("run-a");
  const batch = await inputs.getMessages("run-a");
  for (const message of batch) {
    const single = await context.prepareStep({
      ...prepare,
      force: true,
      protectedInputs: [message],
    });
    expect(single.request.inputIds).toEqual([
      message.info.runtimeInput?.inputId,
    ]);
    expect(single.usage.currentTokens).toBeLessThanOrEqual(
      single.usage.inputBudgetTokens ?? single.usage.contextLimit,
    );
  }
  await expect(
    context.prepareStep({ ...prepare, force: true, protectedInputs: batch }),
  ).rejects.toThrow(/input.*budget/i);
  expect(await inputs.listPending("run-a")).toEqual(pendingBefore);
  expect(pendingBefore).toHaveLength(2);
  expect(
    pendingBefore.every(
      (input) =>
        input.firstAttemptRequestId === undefined &&
        input.processedRequestId === undefined,
    ),
  ).toBe(true);
  expect(
    (await inputs.getMessages("run-a")).map((message) =>
      message.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(""),
    ),
  ).toEqual(bodies);
  expect(
    collected.every(
      (request) => (request as { inputIds?: string[] }).inputIds?.length === 1,
    ),
  ).toBe(true);
});

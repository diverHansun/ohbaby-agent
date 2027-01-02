import { createContextManager as createUnboundManager } from "../../../../packages/ohbaby-agent/src/core/context/context-manager.js";
import { estimatePreparedRequestHeuristic } from "../../../../packages/ohbaby-agent/src/core/context/token-estimation.js";
import {
  createTestContextManager as createContextManager,
  TestLifecycle,
  testRunModel,
  type TestPrepareStepInput as PrepareStepInput,
} from "../../../fixtures/model-fixtures.js";
import { describe, expect, it, vi, type Mock } from "vitest";
import { createToolScheduler } from "../../../../packages/ohbaby-agent/src/core/tool-scheduler/index.js";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import { createBus } from "../../../../packages/ohbaby-agent/src/bus/index.js";
import { createHeuristicTokenCounter } from "../../../../packages/ohbaby-agent/src/services/llm-model/tokenCounting.js";
import {
  createInMemoryMessageStore,
  createMessageManager,
  isContextSummaryPart,
  type CoreMessage,
  type MessageManager,
  type MessageWithParts,
} from "../../../../packages/ohbaby-agent/src/core/message/index.js";

import { ContextEvent } from "../../../../packages/ohbaby-agent/src/core/context/events.js";
import type {
  CompactResult,
  ContextLLMClient,
  PreparedModelRequest,
  PreparedStep,
} from "../../../../packages/ohbaby-agent/src/core/context/types.js";

const input = {
  sessionId: "s",
  directory: "/repo",
  modelId: "m",
  toolNames: [],
  tools: undefined,
  force: true,
  requestSettings: { model: "m", maxTokens: 4096 },
} as const;

async function fixture(
  window = 128000,
  sizes = Array<number>(8).fill(6000),
  compressionThreshold?: number,
  contextScopeId?: string,
  onRequestMeasured?: (request: PreparedModelRequest) => void,
): Promise<{
  manager: ReturnType<typeof createContextManager>;
  messages: MessageManager;
  append: (text: string, summary?: boolean) => Promise<CoreMessage>;
  generate: Mock<ContextLLMClient["generateSummary"]>;
  requests: PreparedModelRequest[];
  bus: ReturnType<typeof createBus>;
  setWindow: (value: number) => void;
  input: PrepareStepInput;
  history: () => ReturnType<MessageManager["listBySession"]>;
}> {
  const bus = createBus();
  const messages = createMessageManager({
    bus,
    store: createInMemoryMessageStore(),
  });
  async function append(text: string, summary = false): Promise<CoreMessage> {
    const message = await messages.createMessage({
      sessionId: "s",
      agent: contextScopeId === undefined ? "primary" : "explore",
      contextScopeId,
      role: "assistant",
    });
    await messages.appendPart(message.id, {
      type: "text",
      text,
      ...(summary
        ? { metadata: { kind: "context-summary" }, synthetic: true }
        : {}),
    });
    return message;
  }
  for (const [i, size] of sizes.entries())
    await append(`${String(i)}:` + "x".repeat(size));
  const requests: PreparedModelRequest[] = [];
  const generate = vi.fn<ContextLLMClient["generateSummary"]>((request) => {
    requests.push(request.request);
    return Promise.resolve({
      text: "checkpoint",
      summaryMessageId: request.summaryMessageId,
      requests: [
        {
          requestId: `r${String(request.attempt)}`,
          messageId: request.summaryMessageId,
          compactionId: request.compactionId,
          purpose: "context-summary",
          attempt: request.attempt,
          startedAt: 1,
          endedAt: 2,
          outcome: "success",
        },
      ],
    });
  });
  let currentWindow = window;
  const counter = createHeuristicTokenCounter({ defaultLimit: window });
  const manager = createContextManager({
    bus,
    compressionThreshold,
    onRequestMeasured,
    messageManager: messages,
    llmClient: { generateSummary: generate },
    systemPromptProvider: { build: () => Promise.resolve("SYSTEM") },
    tokenCounter: {
      ...counter,
      estimateTokens: (text) => text.length,
      getLimit: () => currentWindow,
      getBudget: (model, options) =>
        createHeuristicTokenCounter({ defaultLimit: currentWindow }).getBudget(
          model,
          options,
        ),
    },
  });
  return {
    manager,
    messages,
    append,
    generate,
    requests,
    bus,
    input: {
      ...input,
      contextScopeId,
      isSubagent: contextScopeId !== undefined,
      agentName: contextScopeId === undefined ? "primary" : "explore",
    },
    history: () => messages.listBySession("s", { contextScopeId }),
    setWindow: (value: number): void => {
      currentWindow = value;
    },
  };
}

const entries = ["manual", "automatic", "force"] as const;
const scopes = [undefined, "child_scope"] as const;
const scopedEntries = entries.flatMap((entry) =>
  scopes.map((scope) => ({ entry, scope })),
);

function expectOriginalPartsPreserved(
  before: readonly MessageWithParts[],
  after: readonly MessageWithParts[],
): void {
  for (const original of before) {
    const stored = after.find(
      (message) => message.info.id === original.info.id,
    );
    // Compaction changes retirement metadata; IDs and complete original content
    // (including tool input/result state) must remain available in the store.
    const content = (message: MessageWithParts | undefined): unknown =>
      message?.parts.map(({ time: _time, ...part }) => part);
    expect(content(stored)).toEqual(content(original));
  }
}

async function invokeCompaction(
  f: Awaited<ReturnType<typeof fixture>>,
  entry: (typeof entries)[number],
  options: Partial<PrepareStepInput> = {},
): Promise<CompactResult> {
  if (entry === "manual")
    return f.manager.compact("s", { ...f.input, ...options });
  const result = await f.manager.prepareStep({
    ...f.input,
    ...options,
    force: entry === "force",
  });
  if (!result.compaction)
    throw new Error(`${entry} did not attempt compaction`);
  return result.compaction;
}

async function addUser(
  f: Awaited<ReturnType<typeof fixture>>,
  text: string,
): Promise<string> {
  const info = await f.messages.createMessage({
    sessionId: "s",
    agent: "primary",
    role: "user",
  });
  await f.messages.appendPart(info.id, { type: "text", text });
  return info.id;
}

describe("per-model auto compact window", () => {
  function prepareWithWindow(
    f: Awaited<ReturnType<typeof fixture>>,
    autoCompactWindowTokens?: number,
  ): () => Promise<PreparedStep> {
    const manager = createUnboundManager({
      bus: f.bus,
      messageManager: f.messages,
      systemPromptProvider: { build: () => Promise.resolve("SYSTEM") },
    });
    const runModel = {
      entryId: "test",
      autoCompactWindowTokens,
      summaryClient: { generateSummary: f.generate },
      tokenCounter: {
        ...createHeuristicTokenCounter({ defaultLimit: 1_000_000 }),
        estimateTokens: (text: string): number => text.length,
      },
    };
    return () => manager.prepareStep({ ...input, force: false, runModel });
  }

  it.each([
    [300_000, 270_000],
    [600_000, 540_000],
    [123_457, 111_112],
    [2_000_000, 900_000],
    [undefined, 900_000],
  ] as const)(
    "triggers at the first whole token for %s without shrinking the model budget",
    async (autoCompactWindowTokens, trigger) => {
      const f = await fixture(1_000_000, []);
      const step = prepareWithWindow(f, autoCompactWindowTokens);
      await f.append("x");
      await f.append("recent".repeat(4000));
      const part = (await f.history())[0].parts[0];
      const overhead = (await step()).usage.currentTokens - 1;
      await f.messages.updatePart(part.id, {
        text: "x".repeat(trigger - overhead - 1),
      });
      const below = await step();
      expect(below.usage).toMatchObject({
        currentTokens: trigger - 1,
        contextLimit: 1_000_000,
        inputBudgetTokens: 1_000_000 - 4096 - 1024,
      });
      expect(f.generate).not.toHaveBeenCalled();
      await f.messages.updatePart(part.id, {
        text: "x".repeat(trigger - overhead),
      });
      const crossed = await step();
      expect(crossed.compaction?.status).toBe("compacted");
      expect(f.generate).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the latest group but omits user quotes when the soft window is already full", async () => {
    const f = await fixture(1_000_000, []);
    await addUser(f, "old instructions");
    await f.append("discard".repeat(5000));
    await f.append("latest".repeat(5000));
    const step = prepareWithWindow(f, 32_000);
    const result = await step();
    expect(result.compaction?.status).toBe("compacted");
    expect(result.usage.currentTokens).toBeGreaterThan(28_800);
    expect(JSON.stringify(result.request.messages)).not.toContain(
      "old instructions",
    );
    await step();
    expect(f.generate).toHaveBeenCalledTimes(1);
  });
});

describe("compaction user quotes", () => {
  it.each(entries)(
    "keeps eligible quotes on the %s path and replays the same measured request",
    async (entry) => {
      const measures: PreparedModelRequest[] = [];
      const f = await fixture(128000, [], 0.5, undefined, (request) =>
        measures.push(request),
      );
      const id = await addUser(f, 'ORIGINAL_CALL: keep "A"\nand B');
      await f.append("older".repeat(5000));
      await addUser(f, "other requests ".repeat(1900));
      await f.append("latest".repeat(4000));
      const promptSnapshot = await f.manager.createRunPromptSnapshot({
        sessionId: "s",
        directory: "/repo",
        isSubagent: false,
        toolNames: [],
        initiatingUserMessageId: id,
      });
      const compacted = await invokeCompaction(
        f,
        entry,
        entry === "manual" ? {} : { promptSnapshot },
      );
      expect(compacted.status).toEqual("compacted");
      const prepared = await f.manager.prepareStep({
        ...f.input,
        force: false,
      });
      const checkpoint = prepared.request.messages.find(
        (m) =>
          typeof m.content === "string" &&
          m.content.includes("<context_summary>"),
      );
      if (!checkpoint || typeof checkpoint.content !== "string")
        throw new Error("missing rendered checkpoint");
      const firstProjection = measures
        .flatMap((r) => r.messages)
        .find(
          (m) =>
            typeof m.content === "string" &&
            m.content.includes("<earlier_user_messages>"),
        );
      expect(firstProjection).toEqual(checkpoint);
      const block =
        /<earlier_user_messages>[\s\S]*?<\/earlier_user_messages>/.exec(
          checkpoint.content,
        )?.[0];
      if (!block) throw new Error("missing user trail");
      if (entry !== "manual")
        expect(block.match(/ORIGINAL_CALL/g)).toHaveLength(1);
      const stored = (await f.history())
        .flatMap((m) => m.parts)
        .findLast(isContextSummaryPart);
      if (!stored) throw new Error("missing persisted checkpoint");
      expect(stored.metadata?.userTrail).toMatchObject({ text: block });
      expect(stored.metadata?.usageAfterTokens).toBe(
        compacted.usageAfter.currentTokens,
      );
      const again = await f.manager.prepareStep({ ...f.input, force: false });
      expect(again.request.messages).toEqual(prepared.request.messages);
      const plain = {
        ...checkpoint,
        content: checkpoint.content.replace(block + "\n\n", ""),
      };
      const delta =
        JSON.stringify(checkpoint).length - JSON.stringify(plain).length;
      expect(delta).toBeGreaterThan(0);
      await f.messages.updatePart(stored.id, {
        metadata: { ...stored.metadata, userTrail: undefined },
      });
      const plainStep = await f.manager.prepareStep({
        ...f.input,
        force: false,
      });
      expect(plainStep.request.messages).toContainEqual(plain);
      if (!prepared.composition || !plainStep.composition)
        throw new Error("missing occupancy composition");
      expect(prepared.sentHeuristic - plainStep.sentHeuristic).toBe(delta);
      // The independently rounded shares can differ by a token.
      const summaryDelta =
        prepared.composition["summarized-conversation"] -
        plainStep.composition["summarized-conversation"];
      expect(Math.abs(summaryDelta - delta)).toBeLessThanOrEqual(1);
      if (entry === "force") {
        await f.append("next tail".repeat(3100));
        const migrated = await f.manager.prepareStep({
          ...f.input,
          promptSnapshot,
        });
        expect(migrated.compaction?.status).toBe("compacted");
        const rebuilt = migrated.request.messages.find(
          (m) =>
            typeof m.content === "string" &&
            m.content.includes("<earlier_user_messages>"),
        );
        expect(JSON.stringify(rebuilt)).toContain("ORIGINAL_CALL");
      }
    },
  );

  it.each([1, 2])(
    "fits leftover space at calibration %i without shortening the ordinary tail",
    async (factor) => {
      const f = await fixture(64000, []);
      await addUser(f, "SOURCE " + "u".repeat(35000));
      await f.append("discardable".repeat(3000));
      const tail = "KEEP " + "v".repeat(9000);
      await f.append(tail);
      if (factor === 2) {
        f.setWindow(500000);
        const before = await f.manager.prepareStep(f.input);
        f.manager.updateCalibrationFactor(
          "s",
          before.sentHeuristic * 2,
          before.sentHeuristic,
        );
        f.setWindow(64000);
      }
      const step = await f.manager.prepareStep({
        ...f.input,
        requestSettings: { model: "m", maxTokens: 32000 },
      });
      expect(step.compaction?.status).toBe("compacted");
      expect(step.request.messages).toContainEqual({
        role: "assistant",
        content: tail,
      });
      const summary = (await f.history())
        .flatMap((m) => m.parts)
        .findLast(isContextSummaryPart);
      const trail = summary?.metadata?.userTrail as
        | { tokens: number }
        | undefined;
      expect(trail?.tokens ?? 0).toBeLessThanOrEqual(
        factor === 2 ? 8000 : 20000,
      );
      expect(
        step.usage.currentTokens + (step.usage.safetyMarginTokens ?? 0) + 32000,
      ).toBeLessThanOrEqual(64000);
    },
  );

  it("keeps the plain candidate when copying the quote would erase its savings", async () => {
    const f = await fixture(128000, []);
    await addUser(f, "x".repeat(12000));
    await f.append("tail".repeat(4800));
    const step = await f.manager.prepareStep(f.input);
    expect(step.compaction?.status).toBe("compacted");
    const summary = (await f.history())
      .flatMap((m) => m.parts)
      .findLast(isContextSummaryPart);
    expect(summary?.metadata?.userTrail).toBeUndefined();
    expect(summary?.metadata?.usageAfterTokens).toBe(step.usage.currentTokens);
  });

  it("allows a near-limit checkpoint body and stores its quotes separately", async () => {
    const f = await fixture(128000, []);
    await addUser(f, "user words ".repeat(300));
    await f.append("old noise".repeat(5500));
    await f.append("tail".repeat(5600));
    const original = f.generate.getMockImplementation();
    if (!original) throw new Error("missing summary fixture");
    f.generate.mockImplementation(async (request) => ({
      ...(await original(request)),
      text: "S".repeat(16200),
    }));
    const step = await f.manager.prepareStep(f.input);
    expect(step.compaction?.status).toBe("compacted");
    const summary = (await f.history())
      .flatMap((m) => m.parts)
      .findLast(isContextSummaryPart);
    expect(summary?.metadata?.userTrail).toMatchObject({ messageCount: 1 });
    expect(step.compaction?.compression?.newTokens).toBeLessThanOrEqual(16384);
  });

  it("preserves earlier user requirements when a background result wakes a run with no initiating user", async () => {
    const f = await fixture(128000, []);
    await addUser(f, "keep the original requirement");
    await f.append("older step ".repeat(2800));
    await f.append("latest step ".repeat(1800));
    const wake = await f.messages.createMessage({
      role: "user",
      agent: "primary",
      sessionId: "s",
      runId: "run-wake",
      runtimeInput: {
        kind: "background-task-result",
        inputId: "job-result",
        sourceId: "job",
        targetRunId: "run-wake",
      },
    });
    await f.messages.appendPart(wake.id, {
      type: "text",
      text: "job has completed",
    });
    const protectedInput = (await f.history()).find(
      (m) => m.info.id === wake.id,
    );
    if (!protectedInput) throw new Error("missing wake input");
    const prepared = await f.manager.prepareStep({
      ...f.input,
      runId: "run-wake",
      protectedInputs: [protectedInput],
    });
    expect(prepared.compaction?.status).toBe("compacted");
    const checkpoint = prepared.request.messages.find(
      (m) =>
        typeof m.content === "string" &&
        m.content.includes("<earlier_user_messages>"),
    );
    expect(JSON.stringify(checkpoint)).toContain(
      "keep the original requirement",
    );
    expect(JSON.stringify(checkpoint)).not.toContain("job has completed");
    expect(JSON.stringify(prepared.request.messages)).toContain(
      "job has completed",
    );
  });

  it("quotes only the parent instructions from this child scope", async () => {
    const f = await fixture(128000, [], undefined, "child");
    await addUser(f, "other scope chatter");
    const parent = await f.messages.createMessage({
      role: "user",
      agent: "explore",
      sessionId: "s",
      contextScopeId: "child",
    });
    await f.messages.appendPart(parent.id, {
      type: "text",
      text: "child specific assignment",
    });
    await f.append("older child work ".repeat(1800));
    await f.append("latest child work ".repeat(1400));
    const step = await f.manager.prepareStep(f.input);
    expect(step.compaction?.status).toBe("compacted");
    const checkpoint = step.request.messages.find(
      (m) =>
        typeof m.content === "string" &&
        m.content.includes("<earlier_user_messages>"),
    );
    expect(JSON.stringify(checkpoint)).toContain("parent agent:");
    expect(JSON.stringify(checkpoint)).toContain("child specific assignment");
    expect(JSON.stringify(step.request.messages)).not.toContain(
      "other scope chatter",
    );
  });

  it("sends the initiating user's exact words once after a real lifecycle input rejection", async () => {
    const f = await fixture(256000, []);
    const first = await addUser(f, "INITIAL_CONSTRAINT unchanged");
    await f.append("old material ".repeat(2500));
    await addUser(f, "newer words ".repeat(2400));
    await f.append("current result ".repeat(1500));
    const captured: InterfaceProviderRequest[] = [];
    const client = testRunModel("m").client;
    const lifecycle = new TestLifecycle({
      contextManager: f.manager,
      messageManager: f.messages,
      toolScheduler: createToolScheduler({ bus: f.bus }),
      llmClient: {
        ...client,
        provider: {
          ...client.provider,
          streamResponse(
            request: InterfaceProviderRequest,
          ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
            captured.push(request);
            if (captured.length === 1)
              return Promise.reject(new Error("prompt is too long"));
            return Promise.resolve(
              (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
                yield await Promise.resolve({
                  textDelta: "done",
                  finishReason: "stop",
                } as const);
              })(),
            );
          },
        },
      },
    });
    const loop = lifecycle.run({
      sessionId: "s",
      directory: "/repo",
      modelId: "m",
      initiatingUserMessageId: first,
    });
    let next = await loop.next();
    while (!next.done) next = await loop.next();
    expect(next.value.success).toBe(true);
    expect(captured).toHaveLength(2);
    const checkpoint = captured[1].messages.find(
      (m) =>
        typeof m.content === "string" &&
        m.content.includes("<earlier_user_messages>"),
    );
    expect(
      JSON.stringify(checkpoint).match(/INITIAL_CONSTRAINT unchanged/g),
    ).toHaveLength(1);
    expect(
      JSON.stringify(captured[1].messages).match(
        /INITIAL_CONSTRAINT unchanged/g,
      ),
    ).toHaveLength(1);
  });

  it("rebuilds a second trail from archived inputs while preserving its first checkpoint in the next summary request", async () => {
    const f = await fixture(128000, []);
    await addUser(f, "first user request");
    await f.append("old".repeat(10000));
    await f.append("tail".repeat(5000));
    const first = await f.manager.prepareStep(f.input);
    expect(first.compaction?.status).toBe("compacted");
    const oldCheckpoint = first.request.messages.find(
      (m) =>
        typeof m.content === "string" &&
        m.content.includes("<earlier_user_messages>"),
    );
    expect(oldCheckpoint).toBeDefined();
    await addUser(f, "newer changed requirement");
    await f.append("new tail".repeat(3000));
    const second = await f.manager.prepareStep(f.input);
    expect(second.compaction?.status).toBe("compacted");
    expect(f.requests.at(-1)?.messages).toContainEqual(oldCheckpoint);
    const wire = JSON.stringify(second.request.messages);
    expect(wire.match(/first user request/g)).toHaveLength(1);
    expect(wire.match(/newer changed requirement/g)).toHaveLength(1);
  });

  it("releases an old trail to fit the summary request without changing stored history before commit", async () => {
    const f = await fixture(32768, [4000, 4000, 4000]);
    const persisted = await f.messages.createMessage({
      sessionId: "s",
      role: "assistant",
      agent: "primary",
    });
    const oldTrail =
      "<earlier_user_messages>" +
      "old-quote".repeat(2222) +
      "</earlier_user_messages>";
    await f.messages.appendPart(persisted.id, {
      type: "text",
      synthetic: true,
      text: "previous checkpoint",
      metadata: { kind: "context-summary", userTrail: { text: oldTrail } },
    });
    await f.append("recent assistant");
    const original = f.generate.getMockImplementation();
    if (!original) throw new Error("missing summary implementation");
    f.generate.mockImplementation(async (req) => {
      expect(JSON.stringify(req.request.messages)).not.toContain("old-quote");
      expect(JSON.stringify(req.request.messages)).toContain(
        "0:" + "x".repeat(4000),
      );
      expect(JSON.stringify(await f.history())).toContain("old-quote");
      return original(req);
    });
    const step = await f.manager.prepareStep(f.input);
    expect(step.compaction?.status).toBe("compacted");
    expect(f.generate).toHaveBeenCalledOnce();
    expect(JSON.stringify(step.request.messages)).not.toContain("old-quote");
  });
});

describe("compaction candidate plan", () => {
  it("leaves low-pressure history unchanged when manual force is explicitly false", async () => {
    const f = await fixture();
    const before = await f.history();
    const result = await f.manager.compact("s", { ...f.input, force: false });

    expect(result.status).toBe("not-needed");
    expect(result.compression).toBeUndefined();
    expect(await f.history()).toEqual(before);
    expect(f.generate).not.toHaveBeenCalled();
  });

  it.each([undefined, true] as const)(
    "allows manual compaction below automatic pressure [force=%s]",
    async (force) => {
      const f = await fixture();
      const result = await f.manager.compact("s", { ...f.input, force });

      expect(result.status).toBe("compacted");
      expect(result.usageAfter.currentTokens).toBeLessThan(
        result.usageBefore.currentTokens,
      );
      expect(
        (await f.history())
          .flatMap((message) => message.parts)
          .filter(isContextSummaryPart),
      ).toHaveLength(1);
    },
  );

  it.each([100, 24000])(
    "keeps the latest %i-character partial and its notice together after compaction",
    async (size) => {
      const f = await fixture();
      const part = await f.append("saved-prefix" + "x".repeat(size));
      await f.messages.updateMessage(part.id, {
        finish: "error",
        error: { name: "MessageOutputLengthError", kind: "text" },
      });
      const prepared = await f.manager.prepareStep(f.input);
      expect(prepared.compaction?.status).toBe("compacted");
      const wire = JSON.stringify(prepared.request.messages);
      expect(wire.match(/Your previous response was cut off/g)).toHaveLength(1);
      expect(wire).toContain("saved-prefix");
    },
  );

  it("summarizes the marked partial as incomplete text and leaves its old instruction behind", async () => {
    const f = await fixture();
    const first = (await f.history())[0];
    await f.messages.updateMessage(first.info.id, {
      finish: "error",
      error: { name: "MessageOutputLengthError", kind: "text" },
    });
    const prepared = await f.manager.prepareStep(f.input);
    expect(prepared.compaction?.status).toBe("compacted");
    expect(JSON.stringify(f.requests)).toContain(
      "[Response incomplete: output limit reached.]",
    );
    expect(JSON.stringify(f.requests)).toContain("0:xxx");
    expect(JSON.stringify(prepared.request.messages)).not.toContain(
      "Your previous response was cut off",
    );
  });

  it("reports capacity failure if even the partial and next output reserve cannot fit", async () => {
    const f = await fixture(64000, [4000]);
    const last = (await f.history())[0];
    await f.messages.updateMessage(last.info.id, {
      finish: "error",
      error: { name: "MessageOutputLengthError", kind: "text" },
    });
    const prepared = await f.manager.prepareStep({
      ...f.input,
      requestSettings: { model: "m", maxTokens: 62000 },
    });
    expect(prepared.compaction?.status).toBe("failed");
  });

  it("still compacts under capacity pressure when manual force is false", async () => {
    const f = await fixture(64000, Array<number>(9).fill(6000));
    const result = await f.manager.compact("s", { ...f.input, force: false });

    expect(result.status).toBe("compacted");
    expect(result.usageAfter.currentTokens).toBeLessThan(
      result.usageBefore.currentTokens,
    );
    expect(
      (await f.history())
        .flatMap((message) => message.parts)
        .filter(isContextSummaryPart),
    ).toHaveLength(1);
  });

  it("keeps a sub-20K history unchanged without asking for a summary", async () => {
    const f = await fixture(64000, [1000, 1000, 1000, 1000]);
    const before = await f.messages.listBySession("s");
    expect((await f.manager.compact("s", input)).status).toBe("not-needed");
    expect(f.generate).not.toHaveBeenCalled();
    expect(await f.messages.listBySession("s")).toEqual(before);
  });

  it("reports ordinary capacity failure without asking for a summary when no older group exists", async () => {
    const f = await fixture(64000, [4000]);
    const before = await f.messages.listBySession("s");
    const result = await f.manager.compact("s", {
      ...input,
      requestSettings: { model: "m", maxTokens: 62000 },
    });
    expect(result).toMatchObject({
      status: "failed",
      compression: { status: "skipped", reason: "too-short" },
    });
    expect(result.error).toMatch(/ordinary request.*budget/iu);
    expect(f.generate).not.toHaveBeenCalled();
    expect(await f.messages.listBySession("s")).toEqual(before);
  });

  it.each(entries)(
    "does not commit when Stop arrives while the message mutation is queued [%s]",
    async (entry) => {
      const f = await fixture(128000, Array<number>(8).fill(6000), 0);
      const controller = new AbortController();
      const before = await f.messages.listBySession("s");
      const originalCommit = f.messages.commitCompaction.bind(f.messages);
      f.messages.commitCompaction = (
        value,
      ): ReturnType<MessageManager["commitCompaction"]> => {
        controller.abort();
        return originalCommit(value);
      };
      await expect(
        invokeCompaction(f, entry, { signal: controller.signal }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(await f.messages.listBySession("s")).toEqual(before);
    },
  );

  it("counts protected input once while shrinking a calibrated post-summary request", async () => {
    const f = await fixture();
    const message = await f.messages.createMessage({
      sessionId: "s",
      agent: "primary",
      role: "user",
      runId: "run",
      runtimeInput: {
        inputId: "new-input",
        kind: "user-steer",
        targetRunId: "run",
        sourceId: "prompt",
      },
    });
    await f.messages.appendPart(message.id, {
      type: "text",
      text: "protected".repeat(300),
    });
    const protectedInput = (await f.messages.listBySession("s")).find(
      (item) => item.info.id === message.id,
    );
    if (!protectedInput) throw new Error("Missing protected input fixture");
    f.manager.updateCalibrationFactor("s", 2, 1);
    const result = await f.manager.prepareStep({
      ...input,
      runId: "run",
      protectedInputs: [protectedInput],
      requestSettings: { model: "m", maxTokens: 110000 },
    });
    expect(result.compaction?.status).toBe("compacted");
    expect(result.usage.currentTokens + 110000 + 1024).toBeLessThanOrEqual(
      128000,
    );
    expect(f.generate).toHaveBeenCalledOnce();
    expect(f.generate.mock.calls[0][0].request.inputIds).toEqual(["new-input"]);
    const stored = await f.history();
    const lastOriginal = stored
      .filter(
        (m) =>
          m.info.role === "assistant" && !m.parts.some(isContextSummaryPart),
      )
      .at(-1);
    expect(
      stored.flatMap((m) => m.parts).find(isContextSummaryPart)?.metadata
        ?.keptIds,
    ).toEqual([lastOriginal?.info.id]);
    expect(result.request.inputIds).toEqual(["new-input"]);
    expect(
      result.request.messages.filter(
        (part) => part.content === "protected".repeat(300),
      ),
    ).toHaveLength(1);
    expect(
      (await f.messages.listBySession("s")).find(
        (item) => item.info.id === message.id,
      )?.parts,
    ).toEqual(protectedInput.parts);
  });

  it.each(scopedEntries)(
    "replaces every active old summary and stores the successful request on the new summary [$entry, scope=$scope]",
    async ({ entry, scope }) => {
      const f = await fixture(128000, Array<number>(8).fill(6000), 0, scope);
      await f.append("old constraint A", true);
      await f.append("old constraint B", true);
      const before = await f.history();
      const result = await invokeCompaction(f, entry);
      expect(result.status).toBe("compacted");
      expect(JSON.stringify(f.requests[0])).toContain("old constraint A");
      expect(JSON.stringify(f.requests[0])).toContain("old constraint B");
      const history = await f.history();
      const active = history
        .flatMap((message) => message.parts)
        .filter((part) => part.time?.compacted === undefined);
      expect(active.filter(isContextSummaryPart)).toHaveLength(1);
      const summaryId =
        result.compression?.status === "compressed"
          ? result.compression.summaryMessageId
          : undefined;
      const summary = history.find((message) => message.info.id === summaryId);
      expect(summary?.info).toMatchObject({
        modelRequests: [{ purpose: "context-summary", outcome: "success" }],
      });
      expect(
        active
          .filter((part) => !isContextSummaryPart(part))
          .map((part) => part.id),
      ).toEqual(
        before
          .slice(5, 8)
          .flatMap((message) => message.parts.map((part) => part.id)),
      );
      expect(summary?.parts[0]).toMatchObject({
        metadata: {
          keptIds: before.slice(5, 8).map((message) => message.info.id),
          readIds: expect.arrayContaining(
            before.map((message) => message.info.id),
          ) as unknown,
          omittedPartIds: [],
        },
      });
      expect(
        history
          .slice(8, 10)
          .flatMap((message) => message.parts)
          .every((part) => part.time?.compacted !== undefined),
      ).toBe(true);
      expect(summary?.parts[0].metadata?.readIds).toHaveLength(before.length);
      expectOriginalPartsPreserved(before, history);
    },
  );

  it.each(scopedEntries)(
    "detaches retained groups before trimming older groups for summary capacity and persists exact omitted part IDs [$entry, scope=$scope]",
    async ({ entry, scope }) => {
      const f = await fixture(43000, Array<number>(8).fill(6000), 0, scope);
      await f.append("inherited constraint", true);
      const before = await f.history();
      const result = await invokeCompaction(f, entry);
      expect(result.status).toBe("compacted");
      expect(f.requests).toHaveLength(1);
      const sent = JSON.stringify(f.requests[0]);
      expect(sent).toContain("inherited constraint");
      // The fixed prompt and reservation leave room for five complete 6K
      // groups. The last group is kept verbatim, so only two are omitted.
      const read = [...before.slice(2, 7), ...before.slice(8)];
      const omitted = before
        .slice(0, 2)
        .flatMap((message) => message.parts.map((part) => part.id));
      for (const message of [...before.slice(0, 2), before[7]])
        expect(sent).not.toContain((message.parts[0] as { text: string }).text);
      for (const message of read)
        expect(sent).toContain((message.parts[0] as { text: string }).text);
      const history = await f.history();
      const summary = history
        .flatMap((message) => message.parts)
        .find(
          (part) =>
            isContextSummaryPart(part) && part.time?.compacted === undefined,
        );
      expect(summary).toMatchObject({
        metadata: {
          omittedPartIds: omitted,
          omissionReason: "summary-capacity",
          keptIds: before.slice(7, 8).map((message) => message.info.id),
          readIds: expect.arrayContaining(
            read.map((message) => message.info.id),
          ) as unknown,
        },
      });
      expect(summary?.metadata?.readIds).toHaveLength(6);
      expect(result).toMatchObject({ omittedParts: omitted.length });
      expectOriginalPartsPreserved(before, history);
      expect(
        history.slice(0, before.length).map((message) => message.info.id),
      ).toEqual(before.map((message) => message.info.id));
      expect(
        history
          .flatMap((message) => message.parts)
          .filter(
            (part) =>
              !isContextSummaryPart(part) && part.time?.compacted === undefined,
          )
          .map((part) => part.id),
      ).toEqual(
        before
          .slice(7, 8)
          .flatMap((message) => message.parts.map((part) => part.id)),
      );
      expect(summary?.type === "text" ? summary.text : "").toContain("omitted");
      expect(
        history
          .flatMap((message) => message.parts)
          .filter((part) => omitted.includes(part.id))
          .every((part) => part.time?.compacted !== undefined),
      ).toBe(true);
    },
  );

  it.each(scopedEntries)(
    "uses the full ordinary output reservation to budget the retained tail without another summary request [$entry, scope=$scope]",
    async ({ entry, scope }) => {
      const f = await fixture(128000, Array<number>(8).fill(6000), 0, scope);
      const before = await f.history();
      const outputReservation = 113_500;
      const result = await invokeCompaction(f, entry, {
        ...f.input,
        requestSettings: { model: "m", maxTokens: outputReservation },
      });
      expect(result.status).toBe("compacted");
      expect(f.requests).toHaveLength(1);
      expect(
        result.usageAfter.currentTokens + outputReservation + 1024,
      ).toBeLessThanOrEqual(128000);
      const active = (await f.history())
        .flatMap((message) => message.parts)
        .filter(
          (part) =>
            part.time?.compacted === undefined && !isContextSummaryPart(part),
        );
      expect(active.map((part) => part.id)).toEqual(
        before
          .slice(7)
          .flatMap((message) => message.parts.map((part) => part.id)),
      );
      const history = await f.history();
      expect(
        history.slice(0, before.length).map((message) => message.info.id),
      ).toEqual(before.map((message) => message.info.id));
      expect(
        history
          .slice(0, 7)
          .flatMap((message) => message.parts)
          .every((part) => part.time?.compacted !== undefined),
      ).toBe(true);
      expect(result.omittedParts ?? 0).toBe(0);
      expect(
        history.flatMap((message) => message.parts).find(isContextSummaryPart),
      ).toMatchObject({
        metadata: {
          keptIds: before.slice(7).map((message) => message.info.id),
          readIds: expect.arrayContaining(
            before.map((message) => message.info.id),
          ) as unknown,
          omittedPartIds: [],
        },
      });
      expect(
        history.flatMap((message) => message.parts).find(isContextSummaryPart)
          ?.metadata?.readIds,
      ).toHaveLength(before.length);
      expectOriginalPartsPreserved(before, history);
    },
  );

  it.each(entries)(
    "fails locally with the original history intact when the most recent group cannot fit [%s]",
    async (entry) => {
      const f = await fixture(128000, [10000, 10000, 10000, 25000], 0);
      const before = await f.messages.listBySession("s");
      const result = await invokeCompaction(f, entry, {
        ...input,
        requestSettings: { model: "m", maxTokens: 110000 },
      });
      expect(result.status).toBe("failed");
      expect(f.generate).toHaveBeenCalledOnce();
      expect(await f.messages.listBySession("s")).toEqual(before);
    },
  );

  it("keeps a committed success with protected input when new input and Stop arrive after the transaction", async () => {
    const f = await fixture();
    const inputMessage = await f.messages.createMessage({
      sessionId: "s",
      agent: "primary",
      role: "user",
      runId: "run",
      runtimeInput: {
        inputId: "late-protected",
        kind: "user-steer",
        targetRunId: "run",
        sourceId: "prompt",
      },
    });
    await f.messages.appendPart(inputMessage.id, {
      type: "text",
      text: "pending instruction",
    });
    const protectedInput = (await f.messages.listBySession("s")).find(
      (message) => message.info.id === inputMessage.id,
    );
    if (!protectedInput) throw new Error("Missing protected input fixture");
    const controller = new AbortController();
    const originalCommit = f.messages.commitCompaction.bind(f.messages);
    f.messages.commitCompaction = async (
      value,
    ): ReturnType<MessageManager["commitCompaction"]> => {
      const committed = await originalCommit(value);
      await f.append("late input".repeat(15000));
      controller.abort();
      return committed;
    };
    const finished: unknown[] = [];
    f.bus.subscribe(ContextEvent.CompactionFinished, (event) => {
      finished.push(event);
    });
    const result = await f.manager.prepareStep({
      ...input,
      runId: "run",
      protectedInputs: [protectedInput],
      signal: controller.signal,
    });
    expect(result.compaction?.status).toBe("compacted");
    expect(finished).toContainEqual(
      expect.objectContaining({ outcome: "success", status: "compacted" }),
    );
    expect(JSON.stringify(result.request.messages)).toContain("late input");
    const summary = (await f.messages.listBySession("s"))
      .flatMap((message) => message.parts)
      .find(isContextSummaryPart);
    expect(summary?.metadata?.usageBeforeTokens).toBe(
      result.compaction?.usageBefore.currentTokens,
    );
    expect(summary?.metadata?.usageAfterTokens).toBeLessThan(
      result.compaction?.usageBefore.currentTokens ?? 0,
    );
  });

  it.each([13000, 25000])(
    "uses the provider deficit of %i to detach retained groups before omitting any history",
    async (gap) => {
      const f = await fixture();
      f.generate.mockRejectedValueOnce(
        new Error(
          `This model's maximum context length is ${String(57000 - gap)} tokens. However, you requested 57000 tokens.`,
        ),
      );
      const result = await f.manager.compact("s", input);
      expect(result.status).toBe("compacted");
      expect(f.generate).toHaveBeenCalledTimes(2);
      const sent = JSON.stringify(f.generate.mock.calls[1][0].request.messages);
      expect(sent).toContain("Recent messages will follow");
      expect(sent).not.toContain("5:" + "x".repeat(6000));
      expect(sent).toContain("2:" + "x".repeat(6000));
      expect(sent.includes("0:" + "x".repeat(6000))).toBe(gap === 13000);
      expect(result.omittedParts ?? 0).toBe(gap === 13000 ? 0 : 2);
    },
  );

  it.each([
    "your messages resulted in 52500 tokens",
    "you requested 52500 tokens in the messages",
  ])("does not subtract output twice when %s", async (detail) => {
    const f = await fixture();
    f.generate.mockRejectedValueOnce(
      new Error(
        `This model's maximum context length is 35500 tokens. However, ${detail}.`,
      ),
    );
    const result = await f.manager.compact("s", input);
    expect(result.status).toBe("compacted");
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(result.omittedParts).toBe(0);
  });

  it("releases a raw compaction floor when history grows under a lower calibration", async () => {
    const f = await fixture(128000, [6000, 23000]);
    const ordinary = { ...input, force: false };
    const initial = await f.manager.prepareStep(ordinary);
    f.manager.updateCalibrationFactor("s", 20, initial.sentHeuristic);
    f.setWindow(32000);
    const first = await f.manager.compact("s", input);
    expect(first.status).toBe("compacted");
    const after = await f.manager.prepareStep(ordinary);
    expect(after.compaction).toBeUndefined();
    f.manager.updateCalibrationFactor("s", 11000, after.sentHeuristic);
    for (let i = 0; i < 2; i++) await f.append("y".repeat(5500));
    const next = await f.manager.prepareStep(ordinary);
    expect(next.compaction?.status).toBe("compacted");
    expect(next.compaction?.usageBefore.currentTokens).toBeLessThan(
      first.usageAfter.currentTokens,
    );
  });

  it("shrinks in a batch when the provider gives no deficit and the retained group is tiny", async () => {
    const f = await fixture(128000, [6000, 6000, 6000, 6000, 21000, 20]);
    f.generate.mockRejectedValueOnce(new Error("context length exceeded"));
    const result = await f.manager.compact("s", input);
    expect(result.status).toBe("compacted");
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(result.omittedParts).toBe(2);
    expect(JSON.stringify(f.requests[0])).toContain("4:" + "x".repeat(21000));
  });

  it("retries a smaller request even when the last source group prevents a full batch reduction", async () => {
    const f = await fixture(128000, [100, 45000, 1000]);
    f.generate.mockRejectedValueOnce(new Error("context length exceeded"));
    const result = await f.manager.compact("s", input);
    expect(result.status).toBe("compacted");
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.requests[0])).toContain("1:" + "x".repeat(45000));
  });

  it("converts a provider token deficit into local units before omitting history", async () => {
    const f = await fixture();
    f.generate.mockRejectedValueOnce(
      new Error("prompt is too long: 124000 tokens > 100000"),
    );
    const result = await f.manager.compact("s", input);
    expect(result.status).toBe("compacted");
    expect(result.omittedParts ?? 0).toBe(0);
    expect(JSON.stringify(f.requests[0])).toContain("0:" + "x".repeat(6000));
  });

  it("rechecks a manual cut before rewriting a checkpoint with older user quotes", async () => {
    const f = await fixture(128000, []);
    await addUser(f, "Keep this requirement");
    for (let i = 0; i < 8; i++) await f.append("a".repeat(6000));
    expect((await f.manager.compact("s", input)).status).toBe("compacted");
    const first = (await f.history())
      .flatMap((m) => m.parts)
      .find(isContextSummaryPart);
    expect(first?.metadata?.userTrail).toBeDefined();
    for (let i = 0; i < 4; i++) await f.append("b".repeat(6000));
    const step = await f.manager.prepareStep({ ...input, force: false });
    f.manager.updateCalibrationFactor("s", 20, step.sentHeuristic);
    const result = await f.manager.compact("s", {
      ...input,
      instructions: "Keep the requirement",
    });
    expect(result.status).toBe("compacted");
    expect(result.usageBefore.currentTokens).toBe(step.sentHeuristic);
    expect(f.generate).toHaveBeenCalledTimes(2);
  });

  it("leaves history intact when the only source group cannot fit", async () => {
    const f = await fixture(43000, [49000, 2000]);
    const before = await f.history();
    expect((await f.manager.compact("s", input)).status).toBe("failed");
    expect(f.generate).not.toHaveBeenCalled();
    expect(await f.history()).toEqual(before);
  });

  it.each([true, false])(
    "rechecks a manual too-short decision with raw usage (long=$0)",
    async (long) => {
      const f = await fixture(
        128000,
        long ? Array<number>(8).fill(6000) : [100, 100],
      );
      const step = await f.manager.prepareStep({ ...input, force: false });
      f.manager.updateCalibrationFactor("s", 20, step.sentHeuristic);
      const result = await f.manager.compact("s", input);
      expect(result.status).toBe(long ? "compacted" : "not-needed");
      if (long) {
        expect(result.usageBefore.currentTokens).toBe(step.sentHeuristic);
        expect(result.usageAfter.currentTokens).toBeLessThan(
          step.sentHeuristic,
        );
        expect((await f.manager.compact("s", input)).status).toBe("not-needed");
      }
      expect(f.generate).toHaveBeenCalledTimes(long ? 1 : 0);
    },
  );

  it.each([
    { window: 56000, autoSkipped: true, guard: true, runId: "r" },
    { window: 128000, autoSkipped: true, guard: false, runId: "r" },
    { window: 56000, autoSkipped: false, guard: false, runId: "r" },
    { window: 56000, autoSkipped: true, guard: false, runId: undefined },
    { window: 56000, autoSkipped: undefined, guard: false, runId: "r" },
  ])(
    "guards only a confirmed missed trigger within the same run ($window, $autoSkipped, $runId)",
    async ({ window, autoSkipped, guard, runId }) => {
      const f = await fixture();
      const ordinary = { ...input, runId, force: false };
      const original = await f.manager.prepareStep(ordinary);
      f.manager.updateCalibrationFactor("s", 20, original.sentHeuristic);
      f.setWindow(window);
      const missed = await f.manager.prepareStep(ordinary);
      expect(missed.compaction).toBeUndefined();
      const recovered = await f.manager.prepareStep({
        ...input,
        runId,
        overflowRecovery:
          autoSkipped === undefined ? undefined : { autoSkipped },
      });
      expect(recovered.compaction?.status).toBe("compacted");
      expect(recovered.compaction?.usageBefore.currentTokens).toBe(
        original.sentHeuristic,
      );
      f.manager.updateCalibrationFactor("s", 20, recovered.sentHeuristic);
      const next = await f.manager.prepareStep(ordinary);
      expect(next.usage.currentTokens).toBe(guard ? next.sentHeuristic : 20);
      expect(
        (await f.manager.prepareStep({ ...ordinary, runId: "next" })).usage
          .currentTokens,
      ).toBe(20);
    },
  );

  it("keeps the corrected failure usage but rolls back the rejected summary and run guard", async () => {
    const f = await fixture();
    const ordinary = { ...input, force: false, runId: "r" };
    const original = await f.manager.prepareStep(ordinary);
    f.manager.updateCalibrationFactor("s", 20, original.sentHeuristic);
    f.setWindow(43000);
    const before = await f.history();
    f.generate.mockRejectedValue(new Error("context length exceeded"));
    const failed = await f.manager.prepareStep({
      ...input,
      runId: "r",
      overflowRecovery: { autoSkipped: true },
    });
    expect(failed.compaction?.status).toBe("failed");
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(failed.usage.currentTokens).toBe(original.sentHeuristic);
    expect(await f.history()).toEqual(before);
    expect((await f.manager.prepareStep(ordinary)).usage.currentTokens).toBe(
      20,
    );
  });

  it("isolates a missed trigger by scope and drops the guard on model switch", async () => {
    const f = await fixture(128000, []);
    const manager = createUnboundManager({
      bus: f.bus,
      messageManager: f.messages,
      systemPromptProvider: { build: () => Promise.resolve("SYSTEM") },
    });
    const model = {
      entryId: "a",
      tokenCounter: {
        ...createHeuristicTokenCounter({ defaultLimit: 56000 }),
        estimateTokens: (text: string): number => text.length,
      },
      summaryClient: { generateSummary: f.generate },
    };
    const main = { ...input, runId: "r", force: false, runModel: model };
    await manager.prepareStep(main);
    for (let i = 0; i < 8; i++) await f.append("x".repeat(6000));
    manager.updateCalibrationFactor("s", 20, 50000, undefined, model);
    const recovered = await manager.prepareStep({
      ...main,
      force: true,
      overflowRecovery: { autoSkipped: true },
    });
    expect(recovered.compaction?.status).toBe("compacted");
    manager.updateCalibrationFactor(
      "s",
      20,
      recovered.sentHeuristic,
      undefined,
      model,
    );
    const child = { ...main, contextScopeId: "child", isSubagent: true };
    const first = await manager.prepareStep(child);
    manager.updateCalibrationFactor(
      "s",
      1,
      first.sentHeuristic,
      "child",
      model,
    );
    expect((await manager.prepareStep(child)).usage.currentTokens).toBe(1);
    expect((await manager.prepareStep(main)).usage.currentTokens).toBe(
      recovered.sentHeuristic,
    );
    await manager.prepareStep({
      ...main,
      runModel: { ...model, entryId: "b" },
    });
    const back = await manager.prepareStep(main);
    manager.updateCalibrationFactor(
      "s",
      20,
      back.sentHeuristic,
      undefined,
      model,
    );
    expect((await manager.prepareStep(main)).usage.currentTokens).toBe(20);
  });

  it.each(
    entries.flatMap((entry) =>
      ["network-first", "overflow-first"].map((order) => ({ entry, order })),
    ),
  )(
    "shares two actual attempts for $order mixed failures [$entry]",
    async ({ entry, order }) => {
      const f = await fixture(128000, Array<number>(8).fill(6000), 0);
      const before = await f.messages.listBySession("s");
      const network = Object.assign(new Error("disconnected"), {
        code: "ECONNRESET",
      });
      const overflow = Object.assign(new Error("context length exceeded"), {
        code: "context_length_exceeded",
      });
      f.generate
        .mockRejectedValueOnce(order === "network-first" ? network : overflow)
        .mockRejectedValueOnce(order === "network-first" ? overflow : network);
      expect((await invokeCompaction(f, entry)).status).toBe("failed");
      expect(f.generate).toHaveBeenCalledTimes(2);
      expect(await f.messages.listBySession("s")).toEqual(before);
    },
  );

  it("keeps file operations in metadata when the body fills its output budget", async () => {
    const f = await fixture();
    const old = (await f.messages.listBySession("s"))[0];
    await f.messages.appendPart(old.info.id, {
      type: "tool",
      tool: "read",
      callId: "read-file",
      state: {
        status: "completed",
        input: { file_path: "source.ts" },
        output: "done",
      },
    });
    f.generate.mockImplementationOnce((request) =>
      Promise.resolve({
        text: "s".repeat(request.request.settings?.maxTokens ?? 0),
        summaryMessageId: request.summaryMessageId,
        requests: [],
      }),
    );
    const result = await f.manager.compact("s", {
      ...input,
      requestSettings: { model: "m", maxTokens: 16384 },
    });
    expect(result.status).toBe("compacted");
    expect(f.generate.mock.calls[0][0].request.settings?.maxTokens).toBe(16384);
    const part = (await f.messages.listBySession("s"))
      .flatMap((message) => message.parts)
      .find(isContextSummaryPart);
    expect(part).toMatchObject({
      type: "text",
      text: "s".repeat(16384),
      metadata: {
        fileOps: {
          version: 1,
          read: ["source.ts"],
          modified: [],
          renderedOmitted: true,
        },
      },
    });
  });

  it("retains file operations from groups outside the scaled tail when the body fills its budget", async () => {
    const f = await fixture();
    const tail = (await f.messages.listBySession("s"))[6];
    await f.messages.appendPart(tail.info.id, {
      type: "tool",
      tool: "read",
      callId: "read-tail-file",
      state: {
        status: "completed",
        input: { file_path: "tail-source.ts" },
        output: "done",
      },
    });
    f.generate.mockImplementationOnce((request) =>
      Promise.resolve({
        text: "s".repeat(request.request.settings?.maxTokens ?? 0),
        summaryMessageId: request.summaryMessageId,
        requests: [],
      }),
    );
    const result = await f.manager.compact("s", {
      ...input,
      requestSettings: { model: "m", maxTokens: 100000 },
    });
    expect(result.status).toBe("compacted");
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.generate.mock.calls[0][0].request.settings?.maxTokens).toBe(16384);
    const part = (await f.messages.listBySession("s"))
      .flatMap((message) => message.parts)
      .find(isContextSummaryPart);
    expect(part).toMatchObject({
      type: "text",
      text: "s".repeat(16384),
      metadata: {
        fileOps: {
          version: 1,
          read: ["tail-source.ts"],
          modified: [],
          renderedOmitted: true,
        },
      },
    });
  });

  it.each(entries)(
    "rejects additions to an existing related group while allowing independent new messages [%s]",
    async (entry) => {
      const f = await fixture(128000, Array<number>(8).fill(6000), 0);
      const old = (await f.messages.listBySession("s"))[0];
      f.generate.mockImplementationOnce(async (request) => {
        await f.messages.appendPart(old.info.id, {
          type: "text",
          text: "new member of existing group",
        });
        return {
          text: "checkpoint",
          summaryMessageId: request.summaryMessageId,
          requests: [],
        };
      });
      expect((await invokeCompaction(f, entry)).status).toBe("failed");
      const parts = (await f.messages.listBySession("s")).flatMap(
        (message) => message.parts,
      );
      expect(parts.some(isContextSummaryPart)).toBe(false);
      expect(parts.every((part) => part.time?.compacted === undefined)).toBe(
        true,
      );
    },
  );

  it("protects unfinished non-native tools before newer messages", async () => {
    const f = await fixture(56000, [30000, 500, 30000]);
    const pending = (await f.messages.listBySession("s"))[1];
    await f.messages.appendPart(pending.info.id, {
      type: "tool",
      tool: "read",
      callId: "pending",
      state: { status: "pending", input: {}, raw: "{}" },
    });
    expect((await f.manager.compact("s", input)).status).toBe("compacted");
    expect(
      (await f.messages.listBySession("s"))
        .find((message) => message.info.id === pending.info.id)
        ?.parts.every((part) => part.time?.compacted === undefined),
    ).toBe(true);
  });

  it.each(scopes)(
    "allows three automatic successes with growth and suppresses pressure at the successful occupancy floor [scope=%s]",
    async (scope) => {
      const f = await fixture(64000, Array<number>(8).fill(6000), 0, scope);
      const started = vi.fn();
      for (let round = 0; round < 4; round++) {
        expect(
          (
            await f.manager.prepareStep({
              ...f.input,
              force: false,
              onCompactionStarted: started,
            })
          ).compaction?.status,
        ).toBe("compacted");
        const count = started.mock.calls.length;
        expect(
          (
            await f.manager.prepareStep({
              ...f.input,
              force: false,
              onCompactionStarted: started,
            })
          ).compaction,
        ).toBeUndefined();
        expect(started).toHaveBeenCalledTimes(count);
        if (round < 3)
          for (let i = 0; i < 5; i++) await f.append("growth".repeat(1000));
      }
      expect(f.generate).toHaveBeenCalledTimes(4);
      expect(
        (await f.history())
          .flatMap((message) => message.parts)
          .filter(
            (part) =>
              isContextSummaryPart(part) && part.time?.compacted === undefined,
          ),
      ).toHaveLength(1);
    },
  );

  it("keeps the automatic occupancy floor separate for sibling scopes in one child session", async () => {
    const f = await fixture(64000, [30000, 30000, 30000], 0.3, "scope_a");
    for (let index = 0; index < 4; index++) {
      const message = await f.messages.createMessage({
        sessionId: "s",
        contextScopeId: "scope_b",
        agent: "explore",
        role: "assistant",
      });
      await f.messages.appendPart(message.id, {
        type: "text",
        text: `b${String(index)}:` + "b".repeat(6000),
      });
    }
    const scopeBBefore = await f.messages.listBySession("s", {
      contextScopeId: "scope_b",
    });
    const a = await f.manager.prepareStep({ ...f.input, force: false });
    expect(a.compaction?.status).toBe("compacted");
    expect(a.usage.currentTokens).toBeGreaterThan(30000);
    const scopeAAfter = await f.history();
    const b = await f.manager.prepareStep({
      ...f.input,
      contextScopeId: "scope_b",
      force: false,
    });
    expect(b.compaction?.status).toBe("compacted");
    // B's 24K history is above the 19.2K auto threshold, below A's 30K floor.
    expect(b.compaction?.usageBefore.currentTokens).toBeGreaterThan(19200);
    expect(b.compaction?.usageBefore.currentTokens).toBeLessThan(
      a.usage.currentTokens,
    );
    const scopeBAfter = await f.messages.listBySession("s", {
      contextScopeId: "scope_b",
    });
    expect(
      scopeBAfter
        .filter((message) =>
          message.parts.some(
            (part) =>
              part.time?.compacted === undefined && !isContextSummaryPart(part),
          ),
        )
        .map((message) => message.info.id),
    ).toEqual(scopeBBefore.slice(2).map((message) => message.info.id));
    expect(await f.history()).toEqual(scopeAAfter);
    const repeated = await f.manager.prepareStep({
      ...f.input,
      contextScopeId: "scope_b",
      force: false,
    });
    expect(repeated.compaction).toBeUndefined();
    expect(f.generate).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, true] as const)(
    "bypasses the same child scope floor only for forced manual compaction [force=%s]",
    async (force) => {
      const f = await fixture(
        64000,
        Array<number>(8).fill(6000),
        0,
        "child_scope",
      );
      expect(
        (await f.manager.prepareStep({ ...f.input, force: false })).compaction
          ?.status,
      ).toBe("compacted");
      const before = await f.history();
      const skipped: string[] = [];
      f.bus.subscribe(ContextEvent.CompactSkipped, (event) => {
        skipped.push(event.reason);
      });
      expect(
        (await f.manager.prepareStep({ ...f.input, force: false })).compaction,
      ).toBeUndefined();
      expect(skipped).toEqual(["not-needed"]);
      const unforced = await f.manager.compact("s", {
        ...f.input,
        force: false,
      });
      expect(unforced.status).toBe("not-needed");
      expect(unforced.compression).toBeUndefined();
      expect(skipped).toEqual(["not-needed", "not-needed"]);
      const manual = await f.manager.compact("s", { ...f.input, force });
      // The unchanged successful tail has no older group to summarize. The manual
      // entry still evaluates it instead of returning at the automatic floor.
      expect(manual).toMatchObject({
        status: "not-needed",
        compression: { status: "skipped", reason: "too-short" },
      });
      expect(skipped).toEqual(["not-needed", "not-needed", "too-short"]);
      expect(await f.history()).toEqual(before);
    },
  );

  it.each([
    {
      name: "latest oversized complete group",
      sizes: [10000, 10000, 30000],
      toolIndex: 2,
      status: "completed",
      keptIndices: [2],
    },
    {
      name: "unfinished dependency and newer whole groups",
      sizes: [30000, 500, 30000],
      toolIndex: 1,
      status: "pending",
      keptIndices: [1, 2],
    },
  ] as const)(
    "allows the 20K tail budget to expand for $name in a child scope",
    async ({ sizes, toolIndex, status, keptIndices }) => {
      const f = await fixture(128000, [...sizes], 0, "child_scope");
      const initial = await f.history();
      const toolOwner = initial[toolIndex];
      await f.messages.appendPart(toolOwner.info.id, {
        type: "tool",
        tool: "read",
        callId: "paired-read",
        state:
          status === "completed"
            ? {
                status: "completed",
                input: { path: "tail.ts" },
                output: "paired result",
              }
            : { status: "pending", input: { path: "tail.ts" }, raw: "{}" },
      });
      const before = await f.history();
      const result = await f.manager.compact("s", f.input);
      expect(result.status).toBe("compacted");
      const expectedKept = keptIndices.map((index) => before[index]);
      const after = await f.history();
      const active = after.filter((message) =>
        message.parts.some(
          (part) =>
            !isContextSummaryPart(part) && part.time?.compacted === undefined,
        ),
      );
      expect(active.map((message) => message.info.id)).toEqual(
        expectedKept.map((message) => message.info.id),
      );
      expect(
        active.flatMap((message) => message.parts.map((part) => part.id)),
      ).toEqual(
        expectedKept.flatMap((message) => message.parts.map((part) => part.id)),
      );
      expect(
        after.slice(0, before.length).map((message) => message.info.id),
      ).toEqual(before.map((message) => message.info.id));
      expect(
        active.find((message) => message.info.id === toolOwner.info.id)?.parts,
      ).toEqual(before[toolIndex].parts);
      expectOriginalPartsPreserved(before, after);
      expect(
        after.flatMap((message) => message.parts).find(isContextSummaryPart),
      ).toMatchObject({
        metadata: {
          keptIds: expectedKept.map((message) => message.info.id),
          omittedPartIds: [],
        },
      });
      expect(result.usageAfter.currentTokens).toBeGreaterThan(20000);
      const request = await f.manager.prepareStep({ ...f.input, force: false });
      const wire = JSON.stringify(request.request.messages);
      if (status === "completed") {
        expect(wire).toContain("paired-read");
        expect(wire).toContain("paired result");
      }
    },
  );

  it.each(["window", "output", "force"] as const)(
    "does not let the occupancy floor suppress a changed %s condition",
    async (change) => {
      const f = await fixture(128000, Array<number>(8).fill(6000), 0);
      const started = vi.fn();
      const normal = { ...input, force: false, onCompactionStarted: started };
      expect((await f.manager.prepareStep(normal)).compaction?.status).toBe(
        "compacted",
      );
      await f.manager.prepareStep(normal);
      expect(started).toHaveBeenCalledOnce();
      if (change === "window") f.setWindow(20000);
      const result = await f.manager.prepareStep({
        ...normal,
        force: change === "force",
        requestSettings: {
          model: "m",
          maxTokens: change === "output" ? 125000 : 4096,
        },
      });
      expect(started).toHaveBeenCalledTimes(2);
      if (change !== "force")
        expect(result.compaction?.status).toBe(
          change === "window" ? "compacted" : "failed",
        );
    },
  );

  it.each([64000, 200000, 1000000])(
    "keeps the newest complete 12K group at a %i window",
    async (window) => {
      const f = await fixture(window, Array<number>(6).fill(12000));
      expect((await f.manager.compact("s", input)).status).toBe("compacted");
      const active = (await f.messages.listBySession("s"))
        .flatMap((message) => message.parts)
        .filter(
          (part) =>
            part.time?.compacted === undefined && !isContextSummaryPart(part),
        );
      expect(active).toHaveLength(1);
      expect(active[0]).toMatchObject({ text: "5:" + "x".repeat(12000) });
    },
  );
});

it("counts 3K manual instructions in the 32K summary request before omitting whole groups", async () => {
  const f = await fixture(32768, Array<number>(6).fill(3500));
  const instructions = "i".repeat(3000);
  const result = await f.manager.compact("s", {
    ...f.input,
    instructions,
    requestSettings: { model: "m", maxTokens: 8192 },
  });
  expect(result.status).toBe("compacted");
  expect(result.omittedParts).toBeGreaterThan(0);
  const sent = f.requests[0];
  expect(sent.messages.at(-1)?.content).toContain(instructions);
  expect(
    estimatePreparedRequestHeuristic(sent, {
      estimateTokens: (text) => text.length,
    }) +
      8192 +
      1024,
  ).toBeLessThanOrEqual(32768);
});

it("fills the scaled quote allowance twice and leaves room for the following step", async () => {
  const f = await fixture(32768, []);
  const input = {
    ...f.input,
    requestSettings: { model: "m", maxTokens: 8192 },
  };
  const empty = await f.manager.prepareStep({ ...input, force: false });
  const cap = Math.floor((32768 - 1024 - 8192 - empty.usage.currentTokens) / 8);
  const first = await addUser(f, "ORIGINAL " + "u".repeat(8000));
  const promptSnapshot = await f.manager.createRunPromptSnapshot({
    sessionId: "s",
    directory: "/repo",
    isSubagent: false,
    toolNames: [],
    initiatingUserMessageId: first,
  });
  for (let i = 0; i < 2; i++) {
    await f.append("a".repeat(7000));
    await f.append("tail".repeat(600));
    const step = await f.manager.prepareStep({ ...input, promptSnapshot });
    expect(step.compaction?.status).toBe("compacted");
    const part = (await f.history())
      .flatMap((m) => m.parts)
      .findLast(isContextSummaryPart);
    expect(part?.metadata?.userTrail).toMatchObject({
      tokens: cap,
      text: expect.stringContaining("ORIGINAL") as unknown,
    });
    await f.append("small update");
    expect(
      (await f.manager.prepareStep({ ...input, promptSnapshot, force: false }))
        .compaction,
    ).toBeUndefined();
    expect(f.generate).toHaveBeenCalledTimes(i + 1);
  }
});

it("compacts multiple turns with the 32K child scope budget", async () => {
  const f = await fixture(32768, [], undefined, "child");
  let compacted = 0;
  for (let turn = 0; turn < 25; turn++) {
    await f.append("a".repeat(2500));
    const step = await f.manager.prepareStep({
      ...f.input,
      force: false,
      requestSettings: { model: "m", maxTokens: 8192 },
    });
    if (step.compaction) {
      expect(step.compaction.status).toBe("compacted");
      expect(step.compaction.omittedParts ?? 0).toBe(0);
      compacted++;
    }
  }
  expect(compacted).toBeGreaterThan(1);
  for (const request of f.requests)
    expect(request.settings?.maxTokens).toBe(8192);
});

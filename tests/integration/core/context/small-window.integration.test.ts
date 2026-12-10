import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
  LLMClientInstance,
} from "ohbaby-llm";
import type { UiPromptCompletion } from "ohbaby-sdk";
import { createInProcessUiBackendClient } from "../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.js";
import { createBus } from "../../../../packages/ohbaby-agent/src/bus/index.js";
import { ContextEvent } from "../../../../packages/ohbaby-agent/src/core/context/events.js";
import { estimatePreparedRequestHeuristic } from "../../../../packages/ohbaby-agent/src/core/context/token-estimation.js";
import {
  createInMemoryMessageStore,
  createMessageManager,
  isContextSummaryPart,
} from "../../../../packages/ohbaby-agent/src/core/message/index.js";
import { createInMemoryRunLedger } from "../../../../packages/ohbaby-agent/src/runtime/run-ledger/index.js";
import { estimateTokensForText } from "../../../../packages/ohbaby-agent/src/services/llm-model/tokenCounting.js";

interface Checkpoint {
  turn: number;
  before: number;
  after: number;
  omitted: number;
}

interface Conversation {
  readonly checkpoints: Checkpoint[];
  readonly summaries: { target: number; maxTokens: number }[];
  readonly ordinaryInputs: number[];
  readonly messages: ReturnType<typeof createMessageManager>;
  readonly sessionId: string;
  send(prompt?: string): Promise<UiPromptCompletion["prompt"]>;
}

async function conversation(
  window: number,
  thinking = false,
  options: {
    fill?: number;
    output?: number;
    officialResponses?: boolean;
    respond?: (
      request: InterfaceProviderRequest,
      turn: number,
      estimated: number,
    ) => InterfaceProviderStreamEvent | undefined;
  } = {},
): Promise<Conversation> {
  const directory = await mkdtemp(join(tmpdir(), "ohbaby-window-"));
  const bus = createBus();
  const messages = createMessageManager({
    bus,
    store: createInMemoryMessageStore(),
  });
  const output = options.output ?? Math.min(32768, window / 4);
  const checkpoints: Checkpoint[] = [];
  const summaries: { target: number; maxTokens: number }[] = [];
  const ordinaryInputs: number[] = [];
  let turn = 0;
  bus.subscribe(ContextEvent.CompactionFinished, (event) => {
    if (event.status === "compacted" && event.usageBefore && event.usageAfter)
      checkpoints.push({
        turn,
        before: event.usageBefore.currentTokens,
        after: event.usageAfter.currentTokens,
        omitted: event.omittedParts ?? 0,
      });
  });
  const model = options.officialResponses ? "gpt-6.1-sol" : "fake-model";
  const protocol = options.officialResponses
    ? "openai-responses"
    : "openai-compatible";
  const llmClient: LLMClientInstance = {
    config: {
      provider: options.officialResponses ? "openai" : "fake",
      model,
      interfaceProvider: protocol,
      baseUrl: options.officialResponses
        ? "https://api.openai.com/v1"
        : "https://fixture.invalid/v1",
      contextWindowTokens: window,
      maxTokens: output,
      modelProfiles: [
        {
          model,
          contextWindowTokens: window,
          reasoningCapabilities: thinking
            ? {
                mode: "effort",
                wire: "openai",
                supportsDisabled: true,
                efforts: ["medium", "high"],
                defaultEffort: "medium",
              }
            : { mode: "none", wire: "none", supportsDisabled: true },
        },
      ],
      ...(thinking ? { reasoning: { enabled: true, effort: "high" } } : {}),
    },
    provider: {
      id: "fake",
      kind: protocol,
      client: {},
      isAbortError: () => false,
      streamResponse(request) {
        const estimated = estimatePreparedRequestHeuristic(
          { messages: request.messages, tools: request.tools },
          {
            estimateTokens: estimateTokensForText,
          },
        );
        expect(estimated + request.maxTokens).toBeLessThanOrEqual(window);
        let text = "word".repeat(2500);
        if (request.purpose === "context-summary") {
          const prompt = request.messages.at(-1)?.content;
          const target = Number(
            typeof prompt === "string" &&
              /(\d+) tokens is a ceiling/.exec(prompt)?.[1],
          );
          expect(target).toBeGreaterThan(0);
          summaries.push({ target, maxTokens: request.maxTokens });
          text = "body".repeat(Math.floor(target * (options.fill ?? 0.7)));
        } else ordinaryInputs.push(estimated);
        const custom = options.respond?.(request, turn, estimated);
        const outputTokens =
          estimateTokensForText(text) +
          (thinking && request.purpose === "context-summary" ? 3000 : 0);
        return Promise.resolve(
          (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
            yield Promise.resolve(
              custom ??
                ({
                  textDelta: text,
                  finishReason:
                    outputTokens > request.maxTokens ? "length" : "stop",
                  tokenUsage: {
                    inputTokens: estimated,
                    outputTokens,
                    totalTokens: estimated + outputTokens,
                  },
                } as const),
            );
          })(),
        );
      },
    },
  };
  const sessionId = "small-window";
  let run = 0;
  const client = createInProcessUiBackendClient({
    bus,
    messageManager: messages,
    runLedger: createInMemoryRunLedger(),
    llmClient,
    workdir: directory,
    projectDirectory: directory,
    createRunId: () => `run_${String(++run)}`,
    initialSnapshot: {
      activeSessionId: sessionId,
      permissions: [],
      runs: [],
      status: { kind: "idle" },
      sessions: [
        {
          id: sessionId,
          title: "Window",
          messages: [],
          workingDirectory: directory,
          createdAt: "2026-09-15T00:00:00Z",
          updatedAt: "2026-09-15T00:00:00Z",
        },
      ],
    },
  });
  onTestFinished(async () => {
    await client.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    checkpoints,
    summaries,
    ordinaryInputs,
    messages,
    sessionId,
    async send(prompt?: string): Promise<UiPromptCompletion["prompt"]> {
      turn++;
      return (
        await client.submitPromptAndWait(
          prompt ?? `turn ${String(turn)}: please continue`,
          { sessionId },
        )
      ).prompt;
    },
  };
}

for (const window of [32768, 49152, 65536, 128000]) {
  it.each([false, true])(
    `completes 40 turns in a ${String(window)}-token window (thinking=%s)`,
    async (thinking) => {
      const f = await conversation(window, thinking);
      for (let turn = 1; turn <= 40; turn++)
        expect(await f.send()).toMatchObject({ status: "succeeded" });
      expect(f.checkpoints.length).toBeGreaterThan(0);
      expect(f.summaries).toHaveLength(f.checkpoints.length);
      for (const step of f.checkpoints) {
        expect(step.omitted).toBe(0);
        expect(step.after).toBeLessThan(step.before);
        expect(step.after + window / 4 + 1024).toBeLessThanOrEqual(window);
      }
      const stored = (await f.messages.listBySession(f.sessionId))
        .flatMap((m) => m.parts)
        .filter(isContextSummaryPart);
      expect(stored).toHaveLength(f.checkpoints.length);
      for (const summary of stored)
        expect(summary.metadata?.omittedPartIds).toEqual([]);
      if (window === 49152 || window === 65536) {
        const first = f.checkpoints[0];
        const last = f.checkpoints[f.checkpoints.length - 1];
        expect(
          (last.turn - first.turn) / (f.checkpoints.length - 1),
        ).toBeGreaterThanOrEqual(3);
      }
      if (window === 128000) {
        const expectedTrigger =
          window - 1024 - (thinking ? 32000 : 16384) - 16384;
        expect(f.checkpoints[0].before).toBeGreaterThan(expectedTrigger - 2000);
        expect(f.checkpoints[0].before).toBeLessThan(expectedTrigger + 2600);
        expect(f.summaries.every((s) => s.target === 16384)).toBe(true);
      }
    },
    30000,
  );
}

it("reports the actual 16K window failure through submitPromptAndWait", async () => {
  const f = await conversation(16384);
  const result = await f.send("hi");
  expect(result).toMatchObject({
    status: "failed",
    error: {
      terminalReason: "context_overflow",
      retryable: false,
      message: expect.stringMatching(
        /^The model's context window \(16,384 tokens\) is too small for this agent: the system prompt, tools and reminders need about [\d,]+ tokens, plus 4,096 tokens reserved for output and a 1,024-token safety margin/,
      ) as unknown,
    },
  });
  expect(f.ordinaryInputs).toEqual([]);
  expect(f.summaries).toEqual([]);
});

it.each([false, true])(
  "uses a 4096-token cap at 131K and preserves history on truncation (thinking=%s)",
  async (thinking) => {
    const f = await conversation(131072, thinking, {
      output: 4096,
      officialResponses: true,
      respond(request) {
        if (request.purpose === "context-summary")
          return { textDelta: "body".repeat(4096), finishReason: "length" };
        return undefined;
      },
    });
    // Seed enough history to cross the automatic threshold on send.
    const first = await f.messages.createMessage({
      sessionId: f.sessionId,
      agent: "primary",
      role: "assistant",
    });
    await f.messages.appendPart(first.id, {
      type: "text",
      text: "past".repeat(100000),
    });
    const latest = await f.messages.createMessage({
      sessionId: f.sessionId,
      agent: "primary",
      role: "assistant",
    });
    await f.messages.appendPart(latest.id, {
      type: "text",
      text: "tail".repeat(6000),
    });
    const before = await f.messages.listBySession(f.sessionId);
    expect(await f.send()).toMatchObject({
      status: "failed",
      error: { terminalReason: "context_compaction_failed" },
    });
    expect(f.summaries).toEqual([{ target: 4096, maxTokens: 4096 }]);
    const after = await f.messages.listBySession(f.sessionId);
    for (const m of before)
      expect(after.find((n) => m.info.id === n.info.id)).toEqual(m);
    expect(after.flatMap((m) => m.parts).filter(isContextSummaryPart)).toEqual(
      [],
    );
  },
);

it("keeps a 15K paste distinct from an undersized agent window", async () => {
  const f = await conversation(32768);
  const result = await f.send("paste ".repeat(10000));
  expect(result).toMatchObject({
    status: "failed",
    error: {
      message: expect.stringContaining(
        "Ordinary request exceeds the model input budget",
      ) as unknown,
    },
  });
  expect(f.ordinaryInputs).toEqual([]);
  expect(f.summaries).toEqual([]);
});

it("terminates overflow recovery when the provider counts 10% more and there is no older group", async () => {
  const rejections: number[] = [];
  const f = await conversation(32768, false, {
    respond(request, _turn, estimated) {
      const actual = Math.ceil(1.1 * estimated);
      if (actual + request.maxTokens > 32768) {
        rejections.push(actual);
        throw Object.assign(
          new Error(
            `maximum context length is 32768 tokens, but you requested ${String(actual + request.maxTokens)} tokens`,
          ),
          { code: "context_length_exceeded" },
        );
      }
      return undefined;
    },
  });
  const result = await f.send("word".repeat(10800));
  expect(result).toMatchObject({
    status: "failed",
    error: { terminalReason: "context_overflow" },
  });
  expect(rejections).toHaveLength(1);
  expect(f.ordinaryInputs).toHaveLength(1);
});

it("compacts before continuing a window-truncated reply", async () => {
  let truncated = false;
  const f = await conversation(32768, false, {
    respond(request, turn) {
      if (turn === 3 && request.purpose !== "context-summary" && !truncated) {
        truncated = true;
        return {
          textDelta: "partial",
          finishReason: "length",
          rawFinishReason: "model_context_window_exceeded",
        };
      }
      return undefined;
    },
  });
  for (let i = 0; i < 3; i++)
    expect(await f.send()).toMatchObject({ status: "succeeded" });
  expect(f.checkpoints).toMatchObject([{ turn: 3, omitted: 0 }]);
  expect(f.ordinaryInputs).toHaveLength(4);
});

it("fits a full-target summary across repeated 32K compactions", async () => {
  const f = await conversation(32768, false, { fill: 1 });
  for (let i = 0; i < 10; i++)
    expect(await f.send()).toMatchObject({ status: "succeeded" });
  expect(f.checkpoints.length).toBeGreaterThan(1);
  for (const checkpoint of f.checkpoints) {
    expect(checkpoint.after + 8192 + 1024).toBeLessThanOrEqual(32768);
    expect(checkpoint.omitted).toBe(0);
  }
});

it("records exact omissions after a 20K tool result crosses the 128K trigger", async () => {
  const f = await conversation(128000);
  for (let turn = 1; turn <= 33; turn++)
    expect(await f.send()).toMatchObject({ status: "succeeded" });
  expect(f.checkpoints).toEqual([]);
  const owner = await f.messages.createMessage({
    sessionId: f.sessionId,
    role: "assistant",
    agent: "primary",
  });
  await f.messages.appendPart(owner.id, {
    type: "tool",
    tool: "read",
    callId: "large-read",
    state: {
      status: "completed",
      input: { file_path: "large.txt" },
      output: "file".repeat(20000),
    },
  });
  const original = await f.messages.listBySession(f.sessionId);
  expect(await f.send()).toMatchObject({ status: "succeeded" });
  const history = await f.messages.listBySession(f.sessionId);
  const summary = history.flatMap((m) => m.parts).find(isContextSummaryPart);
  const omitted = summary?.metadata?.omittedPartIds;
  expect(Array.isArray(omitted)).toBe(true);
  if (!Array.isArray(omitted)) throw new Error("Missing omission metadata");
  expect(omitted.length).toBeGreaterThan(0);
  expect(f.checkpoints).toMatchObject([{ turn: 34, omitted: omitted.length }]);
  for (const id of omitted) {
    const source = original.flatMap((m) => m.parts).find((p) => p.id === id);
    if (!source) throw new Error("Omitted part is missing from source history");
    const stored = history.flatMap((m) => m.parts).find((p) => p.id === id);
    expect(stored?.time?.compacted).toEqual(expect.any(Number));
    expect({ ...stored, time: source.time }).toEqual({
      ...source,
      time: source.time,
    });
  }
});

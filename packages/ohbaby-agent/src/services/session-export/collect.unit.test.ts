import { describe, expect, it } from "vitest";
import type {
  MessageWithParts,
  Part,
  CreatePartInput,
  ModelRequestRecord,
} from "../../core/message/types.js";
import type { TokenUsage } from "ohbaby-llm";
import type { Session } from "../session/types.js";
import { collectExport } from "./collect.js";
import type { ExportDependencies, ExportDocument } from "./types.js";

const session: Session = {
  id: "session_1_abc",
  projectId: "project",
  workingDirectory: "/repo",
  title: "中文讨论",
  agentName: "build",
  status: "archived",
  createdAt: 1000,
  updatedAt: 2000,
  stats: { messageCount: 99 },
  childrenIds: [],
  isSubagent: false,
};
const now = new Date("2026-10-17T07:30:12Z");
function part(data: CreatePartInput, orderIndex = 0): Part {
  return {
    id: `part_${String(orderIndex)}`,
    sessionId: session.id,
    messageId: "assistant",
    orderIndex,
    ...data,
  };
}
function message(
  parts: Part[],
  overrides: Partial<MessageWithParts["info"]> = {},
): MessageWithParts {
  return {
    info: {
      id: "assistant",
      sessionId: session.id,
      role: "assistant",
      agent: "build",
      time: { created: 2000, completed: 3000 },
      providerId: "provider",
      modelId: "model",
      ...overrides,
    } as MessageWithParts["info"],
    parts,
  };
}
function deps(
  messages: MessageWithParts[],
  value: Session | null = session,
): ExportDependencies {
  return {
    sessionManager: { get: () => Promise.resolve(value) },
    messageManager: {
      listBySession: (id, scope): Promise<MessageWithParts[]> => {
        expect(id).toBe(session.id);
        expect(scope).toEqual({ contextScopeId: undefined });
        return Promise.resolve(messages);
      },
    },
    appVersion: "1.2.3",
  };
}
function request(
  outcome: ModelRequestRecord["outcome"],
  usage?: TokenUsage,
): ModelRequestRecord {
  return {
    requestId: "request",
    runId: "run",
    messageId: "assistant",
    step: 1,
    attempt: 1,
    purpose: "agent-step",
    startedAt: 1,
    outcome,
    ...(usage ? { usage } : {}),
  };
}
const nativePart = part({
  type: "model-state",
  modelState: {
    version: 1,
    origin: {
      provider: "p",
      model: "m",
      protocol: "anthropic",
      endpoint: "__STATE_SECRET__",
    },
    output: {
      protocol: "anthropic",
      items: [
        {
          type: "thinking",
          thinking: "hidden",
          signature: "__SIGNATURE_SECRET__",
        },
      ],
    },
    estimate: { tokens: 10, source: "reasoning" },
  },
  metadata: {
    tokenUsage: {
      inputTokens: 10,
      outputTokens: 8,
      reasoningTokens: 3,
      totalTokens: 18,
    },
  },
});

async function collectExportDocument(
  ...input: Parameters<typeof collectExport>
): Promise<ExportDocument> {
  return (await collectExport(...input)).document;
}

describe("collectExport", () => {
  it("keeps visible history and compacted parts while excluding hidden fields", async () => {
    const input = [
      message([
        part(
          {
            type: "text",
            text: "__EXPANDED_SECRET__",
            metadata: { displayText: "你好 👋", sourceOrder: 1 },
          },
          0,
        ),
        part(
          {
            type: "reasoning",
            text: "思考",
            endReason: "interrupted",
            metadata: { sourceOrder: 0 },
          },
          1,
        ),
        part(
          {
            type: "text",
            text: "__CONTEXT_SECRET__",
            synthetic: true,
            metadata: { kind: "model-context:runtime:v1" },
          },
          2,
        ),
        nativePart,
        ...["select_tools", "todo_read"].map((tool, i) =>
          part(
            {
              type: "tool",
              tool,
              callId: tool,
              state: {
                status: "completed",
                input: {},
                output: "__INTERNAL_SECRET__",
              },
            },
            i + 3,
          ),
        ),
        part(
          {
            type: "tool",
            tool: "todo_write",
            callId: "plan",
            state: {
              status: "pending",
              input: { tasks: ["保留"] },
              raw: "__RAW_SECRET__",
            },
          },
          5,
        ),
        {
          ...part({ type: "text", text: "压缩前原文" }, 6),
          time: { compacted: 3000 },
        },
      ]),
    ];
    const before = structuredClone(input);
    const result = await collectExportDocument(deps(input), session.id, now);
    expect(result.header.version).toBe(1);
    expect(result.header.session.projectRoot).toBe(session.workingDirectory);
    expect(result.header.session).not.toHaveProperty("workingDirectory");
    expect(result.messages[0].parts).toEqual([
      { type: "reasoning", text: "思考", endReason: "interrupted" },
      { type: "text", text: "你好 👋" },
      {
        type: "tool",
        tool: "todo_write",
        callId: "plan",
        status: "pending",
        input: { tasks: ["保留"] },
      },
      { type: "text", text: "压缩前原文", compacted: true },
    ]);
    expect(result.header.stats).toEqual({
      messageCount: 1,
      models: ["provider/model"],
      tokens: { input: 10, output: 8, reasoning: 3, total: 18 },
      usageCoverage: { known: 1, unknown: 0 },
    });
    expect(JSON.stringify(result)).not.toMatch(/__[A-Z_]+SECRET__/);
    expect(input).toEqual(before);
  });

  it("preserves summaries, runtime results and interruption messages with their source roles", async () => {
    const input = [
      message(
        [
          part({
            type: "text",
            text: "摘要全文",
            synthetic: true,
            metadata: { kind: "context-summary" },
          }),
        ],
        {
          agent: "context",
          id: "summary",
          time: { created: 3000, completed: 4000 },
        },
      ),
      message([part({ type: "text", text: "子代理结果" })], {
        id: "result",
        role: "user",
        time: { created: 1000 },
        runtimeInput: {
          kind: "subagent-result",
          inputId: "i",
          targetRunId: "r",
          sourceId: "s",
        },
        system: "__SYSTEM_SECRET__",
        tools: { secret: true },
      }),
      message([part({ type: "text", text: "Stopped" })], {
        id: "abort",
        role: "system",
        kind: "abort",
        time: { created: 3000 },
      }),
    ];
    const result = await collectExportDocument(deps(input), session.id, now);
    expect(
      result.messages.map((m) => [m.id, m.role, m.kind, m.runtimeInput]),
    ).toEqual([
      ["result", "system", undefined, "subagent-result"],
      ["summary", "assistant", "compaction-summary", undefined],
      ["abort", "system", "abort", undefined],
    ]);
    expect(result.messages[1].parts).toEqual([
      { type: "text", text: "摘要全文" },
    ]);
    expect(JSON.stringify(result)).not.toContain("__SYSTEM_SECRET__");
    expect(result.header.session.status).toBe("archived");
  });

  it("sums request usage once, ignores the legacy carrier when requests exist and does not judge a running reply", async () => {
    const requests = [
      {
        requestId: "r1",
        runId: "r",
        messageId: "a",
        step: 1,
        attempt: 1,
        purpose: "agent-step" as const,
        startedAt: 1,
        outcome: "success" as const,
        usage: {
          inputTokens: 100,
          outputTokens: 30,
          reasoningTokens: 10,
          totalTokens: 130,
        },
      },
      {
        requestId: "r2",
        runId: "r",
        messageId: "a",
        step: 2,
        attempt: 1,
        purpose: "agent-step" as const,
        startedAt: 2,
        outcome: "success" as const,
        usage: {
          inputTokens: 200,
          outputTokens: 40,
          reasoningTokens: 20,
          totalTokens: 240,
        },
      },
    ];
    const result = await collectExportDocument(
      deps([
        message([part({ type: "text", text: "known" }), nativePart], {
          modelRequests: requests,
        }),
        message(
          [
            part({
              type: "tool",
              tool: "subagent_run",
              callId: "c",
              state: { status: "running", input: {} },
            }),
          ],
          {
            id: "unknown",
            time: { created: 2000 },
            modelRequests: [
              { ...requests[0], usage: undefined, outcome: "running" },
            ],
          },
        ),
      ]),
      session.id,
      now,
    );
    expect(result.messages[0].usage).toEqual({
      input: 300,
      output: 70,
      reasoning: 30,
      total: 370,
    });
    expect(result.messages[1].usage).toBeUndefined();
    expect(result.messages[1].status).toBe("running");
    expect(result.messages[1]).not.toHaveProperty("usageComplete");
    expect(result.header.stats.usageCoverage).toEqual({ known: 1, unknown: 0 });
  });

  it("marks a partially metered message incomplete while retaining its known usage", async () => {
    const common = {
      requestId: "r",
      runId: "run",
      messageId: "m",
      step: 1,
      attempt: 1,
      purpose: "agent-step" as const,
      startedAt: 1,
      outcome: "success" as const,
    };
    const result = await collectExportDocument(
      deps([
        message([part({ type: "text", text: "partial" })], {
          modelRequests: [
            {
              ...common,
              usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
            },
            { ...common, requestId: "unknown", usage: undefined },
          ],
        }),
      ]),
      session.id,
      now,
    );
    expect(result.messages[0]).toMatchObject({
      usage: { input: 7, output: 3, total: 10 },
      usageComplete: false,
    });
    expect(result.header.stats).toMatchObject({
      tokens: { input: 7, output: 3, total: 10 },
      usageCoverage: { known: 0, unknown: 1 },
    });
    expect(result.header.stats.tokens).not.toHaveProperty("reasoning");
  });

  it("counts the usage of messages with only hidden parts without exporting them", async () => {
    const result = await collectExportDocument(
      deps([
        message([nativePart]),
        message([part({ type: "text", text: "visible" })], { id: "visible" }),
      ]),
      session.id,
      now,
    );
    expect(result.header.stats.messageCount).toBe(1);
    expect(result.header.stats.tokens).toEqual({
      input: 10,
      output: 8,
      reasoning: 3,
      total: 18,
    });
    expect(result.header.stats.usageCoverage).toEqual({ known: 1, unknown: 1 });
  });

  it("does not present missing usage as zero", async () => {
    const result = await collectExportDocument(
      deps([message([part({ type: "text", text: "visible" })])]),
      session.id,
      now,
    );
    expect(result.header.stats.tokens).toBeUndefined();
    expect(result.header.stats.usageCoverage).toEqual({ known: 0, unknown: 1 });
  });

  it("leaves out queued input that the transcript has not placed", async () => {
    const positioned: string[] = [];
    const result = await collectExportDocument(
      {
        ...deps([
          message([part({ type: "text", text: "sent" })], {
            id: "sent",
            role: "user",
          }),
          message([nativePart, part({ type: "text", text: "queued" })], {
            id: "queued",
          }),
        ]),
        isPositioned: (info) => {
          positioned.push(info.id);
          return info.id !== "queued";
        },
      },
      session.id,
      now,
    );
    expect(positioned).toEqual(["sent", "queued"]);
    expect(result.messages.map(({ id }) => id)).toEqual(["sent"]);
    expect(result.header.stats).toEqual({
      messageCount: 1,
      models: [],
      usageCoverage: { known: 0, unknown: 0 },
    });
  });

  it.each([
    [{ name: "APIError", message: "Bad gateway", isRetryable: true }],
    [{ name: "MessageStreamInterruptedError", retried: true }],
    [{ name: "MessageOutputLengthError", kind: "no_text" }],
  ] as const)(
    "keeps a failed reply without parts and does not call its usage missing (%s)",
    async (error) => {
      const result = await collectExportDocument(
        deps([
          message([], { error, modelRequests: [request("error")] }),
          message([], { id: "legacy", error }),
        ]),
        session.id,
        now,
      );
      expect(result.messages).toHaveLength(2);
      expect(result.messages[0]).toMatchObject({
        status: "error",
        parts: [],
        error: {
          name: error.name,
          ...("message" in error ? { message: error.message } : {}),
          ...("retried" in error ? { retried: true } : {}),
        },
      });
      expect(result.messages[0]).not.toHaveProperty("usageComplete");
      expect(result.header.stats.usageCoverage).toEqual({
        known: 0,
        unknown: 0,
      });
    },
  );

  it("judges usage by the successful requests and still adds what failed ones reported", async () => {
    const usage = { inputTokens: 5, outputTokens: 1, totalTokens: 6 };
    const text = [part({ type: "text", text: "answer" })];
    const result = await collectExportDocument(
      deps([
        message(text, {
          id: "recovered",
          modelRequests: [request("error"), request("success", usage)],
        }),
        message(text, {
          id: "metered-failure",
          modelRequests: [request("error", usage), request("success", usage)],
        }),
        message(text, { id: "gap", modelRequests: [request("success")] }),
      ]),
      session.id,
      now,
    );
    expect(result.messages.map((item) => item.usageComplete)).toEqual([
      true,
      true,
      false,
    ]);
    expect(result.header.stats).toMatchObject({
      tokens: { input: 15, output: 3, total: 18 },
      usageCoverage: { known: 2, unknown: 1 },
    });
  });

  it("reads usage from a part when the request records have none", async () => {
    const result = await collectExportDocument(
      deps([
        message([nativePart], { modelRequests: [request("success")] }),
        message([nativePart, part({ type: "text", text: "two" })], {
          id: "two",
          modelRequests: [request("success"), request("success")],
        }),
      ]),
      session.id,
      now,
    );
    // One part describes one request, so the second message stays incomplete.
    expect(result.header.stats).toMatchObject({
      tokens: { input: 20, output: 16, total: 36 },
      usageCoverage: { known: 1, unknown: 1 },
    });
  });

  it("adds cache tokens only from requests that reported them", async () => {
    const usage = (
      inputTokens: number,
      cacheRead: number,
      observed: boolean,
    ): TokenUsage => ({
      inputTokens,
      outputTokens: 1,
      totalTokens: inputTokens + 1,
      inputBreakdown: {
        uncached: inputTokens - cacheRead,
        cacheRead,
        cacheWrite: 0,
        observed: { cacheRead: observed, cacheWrite: false },
      },
    });
    const text = [part({ type: "text", text: "answer" })];
    const result = await collectExportDocument(
      deps([
        message(text, {
          modelRequests: [
            request("success", usage(100, 90, true)),
            request("success", usage(50, 0, false)),
          ],
        }),
        message(text, {
          id: "none",
          modelRequests: [request("success", usage(10, 0, false))],
        }),
      ]),
      session.id,
      now,
    );
    expect(result.messages.map((item) => item.usage)).toEqual([
      { input: 150, output: 2, total: 152, cacheRead: 90 },
      { input: 10, output: 1, total: 11 },
    ]);
    expect(result.header.stats.tokens).toEqual({
      input: 160,
      output: 3,
      total: 163,
      cacheRead: 90,
      cacheReportedInput: 100,
    });
  });

  it("describes stored media without its path or bytes", async () => {
    const ref = {
      name: "shot.png",
      path: "/home/__PATH_SECRET__/a.png",
      mimeType: "image/png",
      byteLength: 12,
    };
    const { name: _, ...unnamed } = ref;
    const result = await collectExportDocument(
      deps([
        message([
          part({ type: "text", text: "look", media: [ref] }, 0),
          part(
            {
              type: "tool",
              tool: "view_image",
              callId: "ok",
              state: {
                status: "completed",
                input: {},
                output: "done",
                media: [unnamed],
              },
            },
            1,
          ),
          part(
            {
              type: "tool",
              tool: "view_image",
              callId: "failed",
              state: {
                status: "error",
                input: {},
                error: "failed",
                media: [unnamed],
              },
            },
            2,
          ),
          part({ type: "text", text: "plain" }, 3),
        ]),
      ]),
      session.id,
      now,
    );
    const media = { mimeType: "image/png", byteLength: 12 };
    expect(
      result.messages[0].parts.map((item) =>
        "media" in item ? item.media : undefined,
      ),
    ).toEqual([[{ name: "shot.png", ...media }], [media], [media], undefined]);
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("exports a diff only when write changed an existing file", async () => {
    const diff = "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new";
    const write = (
      metadata: Record<string, unknown>,
      index: number,
      tool = "write",
    ): Part =>
      part(
        {
          type: "tool",
          tool,
          callId: `call_${String(index)}`,
          state: { status: "completed", input: {}, output: "ok", metadata },
        },
        index,
      );
    const result = await collectExportDocument(
      deps([
        message([
          write({ created: false, diff }, 0),
          write({ created: true, diff }, 1),
          write({ created: false, dryRun: true, diff }, 2),
          write({ created: false, diff: "--- a\n+++ b\n" }, 3),
          write({ created: false, diff: "", diffOmitted: true }, 4),
          write({ created: false, diff }, 5, "edit"),
        ]),
      ]),
      session.id,
      now,
    );
    expect(
      result.messages[0].parts.map((item) =>
        "diff" in item ? item.diff : undefined,
      ),
    ).toEqual([diff, ...Array<undefined>(5).fill(undefined)]);
  });

  it("marks the interruption notice and keeps it after the reply it describes", async () => {
    const result = await collectExportDocument(
      deps([
        message([
          part(
            {
              type: "text",
              text: "[Response cancelled by the user.]",
              synthetic: true,
              metadata: { kind: "lifecycle-interruption" },
            },
            1,
          ),
          part(
            { type: "text", text: "partial", metadata: { sourceOrder: 40 } },
            0,
          ),
        ]),
      ]),
      session.id,
      now,
    );
    expect(result.messages[0].parts).toEqual([
      { type: "text", text: "partial" },
      {
        type: "text",
        text: "[Response cancelled by the user.]",
        notice: "interruption",
      },
    ]);
  });

  it.each([
    [null, [], "SESSION_NOT_FOUND"],
    [{ ...session, isSubagent: true }, [], "SUBAGENT_SESSION"],
    [session, [], "EMPTY_SESSION"],
  ] as const)(
    "rejects unavailable or empty sessions (%s)",
    async (value, messages, code) => {
      await expect(
        collectExportDocument(deps([...messages], value), session.id, now),
      ).rejects.toMatchObject({ code });
    },
  );
});

import { describe, expect, it } from "vitest";
import { buildRuntimeInputMessage } from "../../core/message/runtime-input.js";
import type {
  AssistantMessage,
  MessageWithParts,
  Part,
  RuntimeInputOrigin,
  ToolPart,
  ToolState,
} from "../../core/message/types.js";
import { createReminderCollector, type ReminderContext } from "./index.js";
import { createRepeatToolReminderProvider } from "./repeat-tool.js";

const collect = createReminderCollector([createRepeatToolReminderProvider()]);
const sessionId = "session";
const runId = "run";
const valid = { status: "completed", input: {}, output: "ok" } as const;
function call(id: string, tool = "read", state: ToolState = valid): ToolPart {
  return {
    type: "tool",
    id,
    sessionId,
    messageId: "step",
    orderIndex: 0,
    tool,
    callId: "call_0",
    state,
  };
}
function step(
  id: string,
  parts: Part[],
  patch: Partial<AssistantMessage> = {},
): MessageWithParts {
  return {
    info: {
      id,
      role: "assistant",
      sessionId,
      runId,
      agent: "build",
      time: { created: 1 },
      ...patch,
    },
    parts: parts.map((p, orderIndex) => ({ ...p, messageId: id, orderIndex })),
  };
}
const text: Part = {
  type: "text",
  text: "visible",
  id: "txt",
  sessionId,
  messageId: "owner",
  orderIndex: 0,
};
function batch(id: string, tools: string): MessageWithParts {
  return step(
    id,
    Array.from(tools, (tool, i) => call(`${id}-${String(i)}`, tool)),
  );
}
function input(
  kind: RuntimeInputOrigin["kind"] = "user-steer",
): MessageWithParts {
  return buildRuntimeInputMessage({
    sessionId,
    messageId: "input",
    agent: "build",
    createdAt: 1,
    text: "update",
    origin: { kind, inputId: "input", sourceId: "source", targetRunId: runId },
  });
}
const delivered: AssistantMessage["modelRequests"] = [
  {
    messageId: "owner",
    runId,
    step: 3,
    purpose: "agent-step",
    requestId: "request",
    attempt: 1,
    startedAt: 1,
    outcome: "success",
    inputIds: ["input"],
  },
];
function reminder(
  key: string,
  anchor: string,
  type = "repeat-tool",
): MessageWithParts {
  return {
    info: {
      id: "notice",
      role: "user",
      sessionId,
      runId,
      agent: "build",
      time: { created: 1 },
    },
    parts: [
      {
        id: "notice-text",
        messageId: "notice",
        sessionId,
        type: "text",
        text: "notice",
        orderIndex: 0,
        synthetic: true,
        metadata: {
          kind: "system-reminder:v1",
          reminderType: type,
          key,
          anchorAssistantId: anchor,
        },
      },
    ],
  };
}
function drafts(
  history: MessageWithParts[],
  patch: Partial<ReminderContext> = {},
): ReturnType<typeof collect> {
  return collect({
    sessionId,
    runId,
    history,
    fullHistory: history,
    isSubagent: false,
    protectedInputs: [],
    ...patch,
  });
}

describe("repeated tool calls", () => {
  it.each([
    [["A", "A", "A"], 3, 3],
    [["AA", "B", "A"], 0, 0],
    [["AAA"], 3, 3],
    [["AAAB"], 0, 0],
    [["AA", "AAAA"], 5, 6],
    [["AAAAAAAA"], 8, 8],
  ] as const)(
    "selects the highest tier of the final streak in %j",
    async (steps, tier, count) => {
      const actual = await drafts(
        steps.map((tools, i) => batch(String(i), tools)),
      );
      if (!tier) expect(actual).toEqual([]);
      else {
        expect(actual).toHaveLength(1);
        expect(actual[0].key).toBe(`run:0-0:${String(tier)}`);
        expect(actual[0].text).toContain(
          `\`A\` with the same arguments ${String(count)} times in a row`,
        );
        expect(actual[0].text).toContain(
          {
            3: "Check the last result",
            5: "answer as requested",
            8: "Stop calling tools",
          }[tier],
        );
      }
    },
  );

  it("compares JSON object keys recursively and preserves array order", async () => {
    const a = { path: "secret-path", options: { a: true, b: [1, 2] } };
    const b = { options: { b: [1, 2], a: true }, path: "secret-path" };
    const c = { path: "secret-path", options: { b: [2, 1], a: true } };
    const history = (inputs: Record<string, unknown>[]): MessageWithParts[] =>
      inputs.map((input, i) =>
        step(String(i), [call(String(i), "<read&>", { ...valid, input })]),
      );
    const [notice] = await drafts(history([a, b, a]));
    expect(notice.text).toContain("&lt;read&amp;&gt;");
    expect(notice.text).not.toContain("secret-path");
    expect(await drafts(history([a, b, c]))).toEqual([]);
  });

  it.each([
    [5, 7],
    [8, 9],
    [8, 10],
  ])("does not resend seen tier %i at count %i", async (tier, count) => {
    expect(
      await drafts([
        batch("start", "A".repeat(tier)),
        reminder(`run:start-0:${String(tier)}`, "next"),
        batch("next", "A".repeat(count - tier)),
      ]),
    ).toEqual([]);
  });

  it("starts a fresh streak after a different call even when call IDs repeat", async () => {
    const actual = await drafts([
      batch("first", "AAA"),
      reminder("run:first-0:3", "middle"),
      batch("middle", "B"),
      batch("last", "AAA"),
    ]);
    expect(actual.map((r) => r.key)).toEqual(["run:last-0:3"]);
  });

  it("scopes counts to the current run and includes compacted history", async () => {
    const history = [
      step("old", [call("1"), call("2"), call("3")], { runId: "previous" }),
    ];
    expect(await drafts(history)).toEqual([]);
    history.push(batch("new", "AAA"));
    expect(await drafts(history, { runId: undefined })).toEqual([]);
    const compacted = step(
      "new",
      history[1].parts.map((p, i) =>
        i < 2 ? { ...p, time: { compacted: 5 } } : p,
      ),
    );
    expect(
      (
        await drafts([compacted], {
          history: [step("new", [compacted.parts[2]])],
        })
      )[0].key,
    ).toBe("run:new-0:3");
    expect((await drafts(history))[0].key).toBe("run:new-0:3");
  });

  it.each([
    "user-steer",
    "subagent-message",
    "background-task-result",
  ] as const)("counts from the first step that received %s", async (kind) => {
    const msg = input(kind);
    const scope = kind === "subagent-message" ? "child" : undefined;
    const scoped = (message: MessageWithParts): MessageWithParts => ({
      ...message,
      info: { ...message.info, contextScopeId: scope },
      parts: message.parts.map((p) => ({ ...p, contextScopeId: scope })),
    });
    const records = [
      batch("first", "AA"),
      msg,
      step("last", [call("last", "A")], { modelRequests: delivered }),
    ].map(scoped);
    const context = { contextScopeId: scope, isSubagent: Boolean(scope) };
    expect(await drafts(records, context)).toHaveLength(
      kind === "background-task-result" ? 1 : 0,
    );
    expect(
      await drafts([scoped(batch("first", "AAA"))], {
        ...context,
        protectedInputs: [scoped(msg)],
      }),
    ).toHaveLength(kind === "background-task-result" ? 1 : 0);
  });

  it("resets on delivery, including a failed or bodyless step, independently of storage order", async () => {
    const before = [
      batch("first", "AA"),
      input(),
      batch("logged-before-delivery", "AA"),
    ];
    const seen = step("seen", [call("one", "A")], { modelRequests: delivered });
    expect(await drafts([...before, seen])).toEqual([]);
    const failed = step("failed", [], {
      modelRequests: delivered,
      finish: "error",
    });
    expect(await drafts([...before, failed, batch("next", "A")])).toEqual([]);
  });

  it("skips failed assistants, text-only steps and other reminders", async () => {
    const failed = step("failed", [call("bad", "B")], { finish: "error" });
    expect(
      (
        await drafts([
          batch("first", "A"),
          failed,
          step("text", [text]),
          reminder("other", "tail", "skill-usage"),
          batch("tail", "AA"),
        ])
      ).map((r) => r.key),
    ).toEqual(["run:first-0:3"]);
  });

  it("counts denied, aborted, execution and ordinary validation failures", async () => {
    const failure = (error: string): ToolState => ({
      status: "error",
      input: {},
      error,
    });
    const faults: ToolState[] = [
      failure('{"status":"denied","error":{"type":"PermissionDenied"}}'),
      failure("execution error"),
      failure('{"error":{"type":"ValidationError","details":{}}}'),
      { status: "aborted", input: {}, error: "Tool execution aborted by user" },
    ];
    const result = await drafts([
      step(
        "all",
        faults.map((state, i) => call(String(i), "read", state)),
      ),
    ]);
    expect(result[0].text).toContain("4 times");
  });

  it("breaks the streak at malformed JSON even when the normalized input is {}", async () => {
    const bad = (raw: string): ToolPart =>
      call("bad", "A", {
        status: "error",
        input: {},
        error: JSON.stringify({
          status: "error",
          error: {
            type: "ValidationError",
            details: { rawArgumentsExcerpt: raw },
          },
        }),
      });
    expect(await drafts([step("all", ["{", "no", "!"].map(bad))])).toEqual([]);
    expect(
      await drafts([
        batch("first", "AA"),
        step("bad", [bad("{")]),
        batch("last", "A"),
      ]),
    ).toEqual([]);
  });

  it("only suppresses an event with a replayable owner", async () => {
    const history = [batch("first", "AAA"), reminder("run:first-0:3", "owner")];
    expect(await drafts(history)).toHaveLength(1);
    expect(await drafts([...history, step("owner", [text])])).toEqual([]);
    expect(
      await drafts([
        ...history,
        step("owner", [], {
          finish: "error",
          error: { name: "MessageOutputLengthError" },
        }),
      ]),
    ).toHaveLength(1);
    expect(
      await drafts([
        ...history,
        step("owner", [text], {
          finish: "error",
          error: { name: "MessageOutputLengthError" },
        }),
      ]),
    ).toEqual([]);
  });
});

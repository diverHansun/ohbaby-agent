import type {
  UiMessage,
  UiMessagePart,
  UiToolCall,
  UiToolExecution,
  UiToolResult,
} from "ohbaby-sdk";
import { describe, expect, it } from "vitest";
import {
  activityFailures,
  activityStops,
  activityHidden,
  activityKinds,
  activityRow,
  projectActivityGroups,
  type ActivityGroup,
} from "./activity-groups.js";
import { visibleConversationMessages } from "./ConversationStream.js";

const text = (value: string): UiMessagePart => ({ type: "text", text: value });
const thinking = (
  value: string,
  endReason?: UiMessagePart["endReason"],
): UiMessagePart => ({
  type: "reasoning",
  text: value,
  ...(endReason ? { endReason } : {}),
});
function tool(
  id: string,
  name = "read",
  input: Record<string, unknown> = {},
  result: Partial<UiToolResult> | null = {},
  call: Partial<UiToolCall> = {},
): UiMessagePart[] {
  return [
    {
      type: "tool-call",
      call: {
        id,
        input,
        name,
        status: result === null ? "running" : "completed",
        ...call,
      },
    },
    ...(result === null
      ? []
      : [
          {
            type: "tool-result" as const,
            result: { callId: id, output: "", ...result },
          },
        ]),
  ];
}
const execution = (input: Partial<UiToolExecution>): UiToolExecution => ({
  createdAt: 0,
  phase: "executing",
  phaseStartedAt: 0,
  ...input,
});
function step(
  id: string,
  parts: readonly UiMessagePart[],
  extra: Partial<UiMessage> = {},
): UiMessage {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    id,
    parts,
    role: "assistant",
    runId: "run",
    ...extra,
  };
}
function project(
  messages: readonly UiMessage[],
  options: Partial<Parameters<typeof projectActivityGroups>[0]> = {},
): {
  readonly groups: readonly ActivityGroup[];
  /** Each group as its tools' call ids. */
  readonly calls: readonly (readonly string[])[];
  readonly projection: ReturnType<typeof projectActivityGroups>;
} {
  const projection = projectActivityGroups({
    messages: visibleConversationMessages(messages),
    reasoning: {},
    ...options,
  });
  const groups = [...new Set(projection.groupOf.values())];
  return {
    calls: groups.map((group) =>
      group.tools.map(({ call, result }) => call?.id ?? result?.callId ?? ""),
    ),
    groups,
    projection,
  };
}

describe("projectActivityGroups", () => {
  it("groups calls across steps with no text between them (T1)", () => {
    const { calls } = project([
      step("1", tool("a")),
      step("2", tool("b")),
      step("3", [...tool("c"), ...tool("d")]),
    ]);
    expect(calls).toEqual([["a", "b", "c", "d"]]);
  });

  it("ends a group at text, before or after the calls (T2, T3)", () => {
    const { calls } = project([
      step("1", [...tool("a"), ...tool("b")]),
      step("2", [text("Now the fix."), ...tool("c")]),
      step("3", [...tool("d"), text("And the tests."), ...tool("e")]),
      step("4", tool("f")),
    ]);
    expect(calls).toEqual([
      ["a", "b"],
      ["c", "d"],
      ["e", "f"],
    ]);
  });

  it.each([
    "subagent-status",
    "subagent-result",
    "background-task-result",
  ] as const)("stays whole around a hidden %s (T4)", (runtimeInputKind) => {
    const { calls } = project([
      step("1", tool("a")),
      step("2", [text("hidden")], { role: "user", runtimeInputKind }),
      step("3", tool("b")),
    ]);
    expect(calls).toEqual([["a", "b"]]);
  });

  it.each([
    [
      "a steer",
      step("x", [text("wait")], {
        role: "user",
        runtimeInputKind: "user-steer",
      }),
    ],
    [
      "the parent's words",
      step("x", [text("go")], {
        role: "user",
        runtimeInputKind: "subagent-message",
      }),
    ],
    [
      "a compaction",
      step("x", [
        {
          metadata: { kind: "context-compaction" },
          text: "Summary",
          type: "text",
        },
      ]),
    ],
    ["an output limit", step("x", [], { outputLimit: "tool_calls" })],
    ["an unknown role", step("x", [text("notice")], { role: "system" })],
    [
      "an unknown part",
      step("x", [{ type: "video" } as unknown as UiMessagePart]),
    ],
    [
      "an image",
      step("x", [
        { imageId: "i", mimeType: "image/png", name: "shot", type: "image" },
      ]),
    ],
  ])("ends at %s, which keeps showing (T5, T10)", (_name, message) => {
    const { calls, projection } = project([
      step("1", [...tool("a"), ...tool("b")]),
      message,
      step("2", [...tool("c"), ...tool("d")]),
    ]);
    expect(calls).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(activityRow(projection, () => false, "x").empty).toBe(false);
  });

  it("ends when the run changes (T5)", () => {
    const { calls } = project([
      step("1", [...tool("a"), ...tool("b")]),
      step("2", [...tool("c"), ...tool("d")], { runId: "next" }),
    ]);
    expect(calls).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("ignores hidden tools and blank content, and leaves no empty row (T6)", () => {
    const { calls, projection } = project([
      step("1", tool("a")),
      step("2", [
        thinking(" ", "normal"),
        text("\n"),
        ...tool("t", "todo_write"),
      ]),
      step("3", tool("h", "history")),
      step("4", tool("b")),
    ]);
    expect(calls).toEqual([["a", "b"]]);
    expect(activityRow(projection, () => true, "2").empty).toBe(true);
  });

  it("counts failures and stops as the cards do (T7)", () => {
    const outcome = (value: UiToolExecution["outcome"]): UiToolExecution =>
      execution({ endedAt: 1, outcome: value, phase: "ended" });
    const { groups } = project([
      step("1", [
        ...tool("ok"),
        ...tool("error", "read", {}, { error: "ENOENT" }),
        ...tool("timeout", "bash", {}, { execution: outcome("timed-out") }),
        ...tool("cancel", "bash", {}, { execution: outcome("cancelled") }),
        ...tool("denied", "bash", {}, { execution: outcome("rejected") }),
        ...tool(
          "declined",
          "bash",
          {},
          {
            error: "Tool rejected by user: bash",
            execution: outcome("rejected"),
          },
        ),
        ...tool("legacy", "bash", {}, null, { status: "failed" }),
      ]),
    ]);
    expect(groups[0].finished).toHaveLength(7);
    expect(activityFailures(groups[0])).toBe(4);
    expect(activityStops(groups[0])).toBe(2);
  });

  it.each([
    ["subagent_run", tool("x", "subagent_run")],
    ["agent spawn", tool("x", "agent", { action: "spawn" })],
    ["agent send", tool("x", "agent", { action: "send" })],
    [
      "a background command",
      tool("x", "bash", { run_in_background: true }, null),
    ],
    [
      "a command moved to the background",
      tool("x", "bash", {}, { details: { kind: "bash", mode: "background" } }),
    ],
  ])("keeps %s on its own and ends the group (T8)", (_name, parts) => {
    const { calls } = project([
      step("1", [...tool("a"), ...tool("b")]),
      step("2", parts),
      step("3", [...tool("c"), ...tool("d")]),
    ]);
    expect(calls).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("groups other agent actions like any tool", () => {
    expect(
      project([
        step("1", [...tool("a", "agent", { action: "list" }), ...tool("b")]),
      ]).calls,
    ).toEqual([["a", "b"]]);
  });

  it("leaves one call alone, thinking or not (T9)", () => {
    expect(
      project([
        step("1", [thinking("Look first", "normal"), ...tool("a")]),
        step("2", [thinking("Done", "normal"), text("Answer")]),
      ]).calls,
    ).toEqual([]);
  });

  it("folds finished thinking and keeps the rest in view (T22)", () => {
    const messages = [
      step("1", [thinking("First"), ...tool("a")]),
      step("2", tool("b")),
    ];
    const running = project(messages, { activeRunId: "run" }).groups[0];
    expect(running.exposed.size).toBe(1);
    expect(running.members).toHaveLength(3);
    const settled = project(messages).groups[0];
    expect(settled.exposed.size).toBe(0);
    expect(settled.lead).toBe(settled.members[0]);
  });

  it("keeps a call awaiting approval in view without splitting (T12)", () => {
    const { calls, groups } = project(
      [
        step("1", [...tool("z"), ...tool("a")]),
        step("2", [
          ...tool("b", "bash", {}, null, {
            execution: execution({ phase: "awaiting-approval" }),
          }),
          ...tool("c", "read", {}, null),
        ]),
      ],
      { activeRunId: "run" },
    );
    expect(calls).toEqual([["z", "a", "b", "c"]]);
    expect(groups[0].finished).toHaveLength(2);
    expect([...groups[0].exposed]).toEqual([groups[0].tools[2].key]);
  });

  it("never shows the interruption note kept for the model", () => {
    const messages = [
      step("1", [
        ...tool("a"),
        {
          metadata: { kind: "lifecycle-interruption" },
          text: "Stopped",
          type: "text",
        },
      ]),
      step("2", tool("b")),
    ];
    expect(project(messages).calls).toEqual([["a", "b"]]);
  });

  it("leaves a call at work to the status row until it ends (T23)", () => {
    const at = (
      running: boolean,
      activeRunId?: string,
    ): ReturnType<typeof project> =>
      project(
        [
          step("1", tool("a")),
          step("2", tool("b", "bash", {}, running ? null : {})),
        ],
        { activeRunId },
      );
    const working = at(true, "run");
    // One finished call is no group yet, and the other is not in view.
    expect(working.calls).toEqual([]);
    const [key] = working.projection.working;
    expect(activityHidden(working.projection, () => false, key)).toBe(true);
    expect(activityRow(working.projection, () => false, "2").empty).toBe(true);
    expect(at(false, "run").calls).toEqual([["a", "b"]]);
    // A run that stopped has nothing at work, whatever its calls still say.
    expect(at(true).projection.working.size).toBe(0);
    expect(at(true).calls).toEqual([["a", "b"]]);
  });

  it("shows a call at work inside an opened group (T23)", () => {
    const { groups, projection } = project(
      [step("1", [...tool("a"), ...tool("b"), ...tool("c", "bash", {}, null)])],
      { activeRunId: "run" },
    );
    expect(groups[0].finished).toHaveLength(2);
    const [key] = projection.working;
    expect(activityHidden(projection, () => false, key)).toBe(true);
    expect(activityHidden(projection, () => true, key)).toBe(false);
  });
});

describe("group titles", () => {
  it("lists kinds by first appearance and folds the fourth on into other", () => {
    const names = ["read", "grep", "list", "bash", "write", "mcp__x", "glob"];
    const { groups } = project([
      step(
        "1",
        names.flatMap((name) => tool(name, name)),
      ),
    ]);
    expect(activityKinds(groups[0])).toEqual([
      ["read", 2],
      ["search", 2],
      ["command", 1],
      ["other", 2],
    ]);
  });
});

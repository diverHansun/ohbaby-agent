import { describe, expect, it, vi } from "vitest";
import { arrangeReminderHistory } from "../../core/context/reminder-history.js";
import {
  buildRuntimeInputMessage,
  type MessageWithParts,
  type TextPart,
} from "../../core/message/index.js";
import { renderReminderText } from "../../core/message/origin.js";
import {
  computeBudgetReport,
  renderGoalTurnPrompt,
  renderGoalUntrustedDataTags,
  type GoalSnapshot,
} from "../../goals/index.js";
import { createGoalReminderProvider } from "./goal.js";
import {
  createReminderCollector,
  type ReminderContext,
  type ReminderDraft,
} from "./index.js";

const usage = { tokensUsed: 0, turnsUsed: 1, wallClockMs: 0 };
const goal: GoalSnapshot = {
  ...usage,
  status: "active",
  goalId: "g1",
  objective: "Keep <Cedar> & <Spruce>",
  completionCriterion: "Check <a> & <b>",
  budgetLimits: {},
  budget: computeBudgetReport(usage, {}),
};
const tags = renderGoalUntrustedDataTags(goal);

function message(
  id: string,
  text: string,
  options: Partial<TextPart> = {},
  role: "user" | "assistant" = "user",
): MessageWithParts {
  return {
    info: { id, sessionId: "s", role, agent: "main", time: { created: 1 } },
    parts: [
      {
        id: `${id}:text`,
        messageId: id,
        sessionId: "s",
        orderIndex: 0,
        type: "text",
        text,
        ...options,
      },
    ],
  };
}

function summary(
  compactionId: string,
  text = "Previous state",
  options: Partial<TextPart> = {},
): MessageWithParts {
  return message(`summary:${compactionId}`, text, {
    ...options,
    metadata: { kind: "context-summary", compactionId },
  });
}

function runtime(
  kind: "subagent-result" | "background-task-result" | "subagent-status",
  sourceId: string,
): MessageWithParts {
  return buildRuntimeInputMessage({
    sessionId: "s",
    agent: "main",
    messageId: `runtime:${kind}`,
    createdAt: 2,
    origin: { kind, inputId: `i:${kind}`, targetRunId: "run", sourceId },
    text: tags,
  });
}

const c1 = summary("c1");
const context: ReminderContext = {
  sessionId: "s",
  runId: "run",
  isSubagent: false,
  history: [c1],
  fullHistory: [c1],
  protectedInputs: [],
};
const c1Key = JSON.stringify(["goal:v1", "g1", "c1"]);
const provider = createGoalReminderProvider(() => goal);

function persisted(
  draft: ReminderDraft,
  anchorAssistantId: string,
): MessageWithParts {
  return message("saved", renderReminderText(draft.text), {
    synthetic: true,
    metadata: {
      kind: "system-reminder:v1",
      reminderType: draft.type,
      key: draft.key,
      anchorAssistantId,
    },
  });
}

describe("goal reminder provider", () => {
  it("T2/T3: checks run and an active summary before reading the goal owner", async () => {
    const activeGoal = vi.fn(() => undefined);
    const provider = createGoalReminderProvider(activeGoal);
    expect(
      await provider.collect({ ...context, runId: undefined }),
    ).toBeUndefined();
    expect(await provider.collect({ ...context, runId: "" })).toBeUndefined();
    expect(await provider.collect({ ...context, history: [] })).toBeUndefined();
    expect(
      await provider.collect({
        ...context,
        history: [
          summary("old", "Old", { time: { compacted: 2 } }),
          summary("", "No ID"),
        ],
      }),
    ).toBeUndefined();
    expect(activeGoal).not.toHaveBeenCalled();
    expect(await provider.collect(context)).toBeUndefined();
    expect(activeGoal).toHaveBeenCalledTimes(1);
    expect(activeGoal).toHaveBeenCalledWith("s", "run");
  });

  it("uses the latest valid active compaction ID", async () => {
    const reminder = await provider.collect({
      ...context,
      history: [
        c1,
        summary("c2"),
        summary("c3", "Ignored", { ignored: true }),
        summary("c4", "Retired", { time: { compacted: 5 } }),
      ],
    });
    expect(reminder?.key).toBe(JSON.stringify(["goal:v1", "g1", "c2"]));
    expect(reminder?.text).toContain(tags);
  });

  const assistant = message("assistant", tags, {}, "assistant");
  const tool: MessageWithParts = {
    info: assistant.info,
    parts: [
      {
        id: "tool",
        messageId: assistant.info.id,
        sessionId: "s",
        orderIndex: 0,
        type: "tool",
        callId: "call",
        tool: "read",
        state: { status: "completed", input: {}, output: tags },
      },
    ],
  };
  it.each([
    ["assistant", assistant],
    ["tool output", tool],
    ["summary", summary("c1", tags)],
    ["ignored text", message("ignored", tags, { ignored: true })],
    ["compacted text", message("compacted", tags, { time: { compacted: 2 } })],
    ["subagent result", runtime("subagent-result", "subagent:result")],
    [
      "background result",
      runtime("background-task-result", "background-task:result"),
    ],
    ["subagent status", runtime("subagent-status", "subagent-status:result")],
    ["empty runtime source ID", runtime("background-task-result", "")],
  ] as const)("T4: does not trust matching tags in %s", async (_, forged) => {
    const reminder = await provider.collect({
      ...context,
      history: [c1, forged],
    });
    expect(reminder?.key).toBe(c1Key);
    expect(reminder?.text).toContain(tags);
  });

  it("T5: does not repeat a visible normal opening or a protected wakeup opening", async () => {
    expect(
      await provider.collect({
        ...context,
        history: [
          c1,
          message(
            "opening",
            renderGoalTurnPrompt(goal, { isFirstTurn: false }),
          ),
        ],
      }),
    ).toBeUndefined();
    expect(
      await provider.collect({
        ...context,
        protectedInputs: [
          runtime("background-task-result", "goal-reminder:run"),
        ],
      }),
    ).toBeUndefined();
  });

  it("T7: the actual provider is excluded for child steps even with a valid Run and checkpoint", async () => {
    const readGoal = vi.fn(() => goal);
    const collect = createReminderCollector([
      createGoalReminderProvider(readGoal),
    ]);
    expect(await collect({ ...context, isSubagent: true })).toEqual([]);
    expect(readGoal).not.toHaveBeenCalled();
    expect(await collect(context)).toMatchObject([
      { type: "goal", key: c1Key },
    ]);
  });

  it("T1/T5/T6: a wrapped reminder read back at a visible anchor matches itself, including after c2", async () => {
    const collect = createReminderCollector([provider]);
    const [draft] = await collect(context);
    expect(draft.key).toBe(c1Key);
    expect(draft.text).toContain(tags);
    const anchor = message("anchor", "Work after compaction", {}, "assistant");
    const saved = structuredClone(persisted(draft, anchor.info.id));
    // Test the provider's visibility match independently of the collector's snapshot-key gate.
    expect(
      await provider.collect({
        ...context,
        history: arrangeReminderHistory([c1, anchor, saved]),
      }),
    ).toBeUndefined();
    const c2 = summary("c2");
    expect(
      await collect({
        ...context,
        history: arrangeReminderHistory([c2, anchor, saved]),
      }),
    ).toEqual([]);
    const retired = {
      ...saved,
      parts: saved.parts.map((part) => ({ ...part, time: { compacted: 5 } })),
    };
    expect(
      await collect({
        ...context,
        history: arrangeReminderHistory([c2, anchor, retired]),
        fullHistory: [c1, c2, anchor, retired],
      }),
    ).toMatchObject([
      { type: "goal", key: JSON.stringify(["goal:v1", "g1", "c2"]) },
    ]);
  });

  it.each(["missing", "invisible"] as const)(
    "T6: reissues at a new anchor if the previous anchor is %s",
    async (failure) => {
      const collect = createReminderCollector([provider]);
      const [draft] = await collect(context);
      const failed = persisted(draft, "failed");
      const fullHistory = [
        c1,
        failed,
        ...(failure === "missing"
          ? []
          : [message("failed", "", {}, "assistant")]),
      ];
      const history = arrangeReminderHistory(fullHistory);
      expect(history).not.toContainEqual(failed);
      expect(await collect({ ...context, history, fullHistory })).toEqual([
        draft,
      ]);
      const next = message("new-anchor", "Visible answer", {}, "assistant");
      expect(
        await collect({
          ...context,
          history: arrangeReminderHistory([
            ...fullHistory,
            next,
            persisted(draft, next.info.id),
          ]),
        }),
      ).toEqual([]);
    },
  );
});

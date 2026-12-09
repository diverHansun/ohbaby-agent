import { render } from "ink-testing-library";
import type {
  UiMessage,
  UiMessagePart,
  UiRun,
  UiSnapshot,
  UiToolCall,
} from "ohbaby-sdk";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TranscriptViewport } from "../components/transcript/transcript-viewport.js";
import { recallLabel, WorkingSpinner } from "../components/working-spinner.js";
import { PULSE_FRAMES } from "../components/shimmer-text.js";
import { applyTuiEvent, createStateFromSnapshot } from "./events.js";
import { activeRecallCount, selectActiveRecallCount } from "./selectors.js";
import type { TuiStoreState } from "./snapshot.js";

const SECRET_QUERY = "sidebar row tokens from the first compaction";

const previousNoAnimation = process.env.OHBABY_TUI_NO_ANIM;
const previousActEnvironment = (
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  process.env.OHBABY_TUI_NO_ANIM = "1";
});

afterEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  if (previousNoAnimation === undefined) delete process.env.OHBABY_TUI_NO_ANIM;
  else process.env.OHBABY_TUI_NO_ANIM = previousNoAnimation;
});

const running: UiRun = {
  id: "run_1",
  sessionId: "session_1",
  startedAt: new Date(1000).toISOString(),
  updatedAt: new Date(1000).toISOString(),
  status: { kind: "running", runId: "run_1" },
};

function recall(
  id: string,
  status: UiToolCall["status"] = "running",
  extra: Partial<UiMessagePart> = {},
): UiMessagePart {
  return {
    type: "tool-call",
    call: { id, name: "history", input: { query: SECRET_QUERY }, status },
    ...extra,
  } as UiMessagePart;
}

function recalled(id: string): UiMessagePart {
  return {
    type: "tool-result",
    result: { callId: id, output: "earlier page of history" },
  };
}

function step(
  id: string,
  parts: readonly UiMessagePart[],
  patch: Partial<UiMessage> = {},
): UiMessage {
  return {
    id,
    role: "assistant",
    runId: "run_1",
    createdAt: "2026-12-09T00:00:01.000Z",
    status: "completed",
    parts,
    ...patch,
  };
}

const user: UiMessage = {
  id: "user_1",
  role: "user",
  runId: "run_1",
  createdAt: "2026-12-09T00:00:00.000Z",
  parts: [{ type: "text", text: "Pick up where we left off." }],
};

function stateOf(
  messages: readonly UiMessage[],
  live = true,
  run: UiRun = running,
): TuiStoreState {
  const snapshot: UiSnapshot = {
    activeSessionId: "session_1",
    permissions: [],
    runs: [run],
    sessions: [
      {
        id: "session_1",
        title: "Main",
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:02.000Z",
        messages,
      },
    ],
    status: live ? { kind: "running", runId: "run_1" } : { kind: "idle" },
  };
  return createStateFromSnapshot(snapshot);
}

/** Every message the transcript can show: scrollback, live tail and state. */
function shown(state: TuiStoreState): UiMessagePart[] {
  return [
    ...state.messages.flatMap((message) => message.parts),
    ...state.committedItems.flatMap((item) => item.message.parts),
    ...(state.liveMessage?.parts ?? []),
  ];
}

function viewportFrame(state: TuiStoreState): string {
  let app!: ReturnType<typeof render>;
  act(() => {
    app = render(
      <TranscriptViewport
        commandNotices={[]}
        committedItems={state.committedItems}
        liveMessage={state.liveMessage}
        notices={[]}
        runtime={state.runtime}
        run={state.runs[0]}
        recalling={selectActiveRecallCount(state)}
      />,
    );
  });
  const frame = app.lastFrame() ?? "";
  act(() => {
    app.unmount();
  });
  return frame;
}

const PULSE = new RegExp(`[${[...new Set(PULSE_FRAMES)].join("")}]`, "gu");

/** How many pulse glyphs (✻ and its frames) the frame shows. */
function pulses(frame: string): number {
  return frame.match(PULSE)?.length ?? 0;
}

describe("U1 recall in the working spinner", () => {
  it.each([
    [1, "Recalling 1 session memory"],
    [3, "Recalling 3 session memories"],
  ])("swaps the label for %i recall(s) on one ✻", (count, label) => {
    expect(recallLabel(count)).toBe(label);
    let app!: ReturnType<typeof render>;
    act(() => {
      app = render(
        <WorkingSpinner
          runtime={{ kind: "running", runId: "run_1" }}
          run={running}
          recalling={count}
        />,
      );
    });
    const frame = app.lastFrame() ?? "";
    expect(frame).toContain(label);
    expect(frame.split("\n")).toHaveLength(1);
    expect(pulses(frame)).toBe(1);
    act(() => {
      app.rerender(
        <WorkingSpinner
          runtime={{ kind: "running", runId: "run_1" }}
          run={running}
          recalling={0}
        />,
      );
    });
    expect(app.lastFrame()).not.toContain("Recalling");
    expect(pulses(app.lastFrame() ?? "")).toBe(1);
    act(() => {
      app.unmount();
    });
  });

  it.each(["pending", "running"] as const)(
    "counts %s calls in the active run's latest step",
    (status) => {
      const state = stateOf([
        user,
        step("step", [recall("h1", status), recall("h2"), recall("h3")]),
      ]);
      expect(selectActiveRecallCount(state)).toBe(3);
      const frame = viewportFrame(state);
      expect(frame).toContain("Recalling 3 session memories");
      expect(pulses(frame)).toBe(1);
      const next = applyTuiEvent(state, {
        type: "message.updated",
        sessionId: "session_1",
        message: step("step", [
          recall("h1", "completed"),
          recalled("h1"),
          recall("h2"),
          recall("h3"),
        ]),
      });
      expect(selectActiveRecallCount(next)).toBe(2);
      expect(viewportFrame(next)).toContain("Recalling 2 session memories");
    },
  );
});

describe("U2 history never reaches the transcript", () => {
  it.each([
    ["pending", [recall("h1", "pending")]],
    ["running", [recall("h1")]],
    ["completed", [recall("h1", "completed"), recalled("h1")]],
  ] as const)("hides a %s call and its arguments", (_, parts) => {
    const state = stateOf([
      user,
      step("step", [
        { type: "text", text: "Checking earlier work." },
        ...parts,
      ]),
      step("after", [
        {
          type: "tool-call",
          call: {
            id: "read_1",
            name: "read",
            input: { path: "src/sidebar.css" },
            status: "completed",
          },
        },
        {
          type: "tool-result",
          result: { callId: "read_1", output: "rows" },
        },
        { type: "text", text: "Rows are 30px." },
      ]),
    ]);
    const visible = shown(state);
    expect(
      visible.some(
        (part) =>
          (part.type === "tool-call" && part.call.name === "history") ||
          (part.type === "tool-result" && part.result.callId === "h1"),
      ),
    ).toBe(false);
    const frame = viewportFrame(state);
    expect(frame).not.toContain(SECRET_QUERY);
    expect(frame).not.toMatch(/history\(/u);
    expect(frame).toContain("Checking earlier work.");
    expect(frame).toContain("Rows are 30px.");
  });

  it("keeps a recall-only step out of scrollback once the run ends", () => {
    const state = applyTuiEvent(stateOf([user, step("only", [recall("h1")])]), {
      type: "message.updated",
      sessionId: "session_1",
      message: step("only", [recall("h1", "completed"), recalled("h1")]),
    });
    const ended = applyTuiEvent(state, {
      type: "runtime.updated",
      status: { kind: "idle" },
      timestamp: 2,
    });
    expect(ended.committedItems.map((item) => item.messageId)).not.toContain(
      "only",
    );
    // Only the user's prompt is left, in state and in scrollback.
    expect(shown(ended).every((part) => part.type === "text")).toBe(true);
  });
});

describe("U3 orphaned and inactive recalls", () => {
  it("leaves a past session's unfinished call hidden and the spinner idle", () => {
    const state = stateOf([user, step("orphan", [recall("h1")])], false);
    expect(selectActiveRecallCount(state)).toBe(0);
    const frame = viewportFrame(state);
    expect(frame).not.toContain("Recalling");
    expect(frame).not.toContain(SECRET_QUERY);
    expect(pulses(frame)).toBe(0);
  });

  it("ignores an interrupted call and calls from an older run", () => {
    expect(
      activeRecallCount(running, [
        user,
        step("cut", [recall("h1", "running", { endReason: "interrupted" })]),
      ]),
    ).toBe(0);
    expect(
      activeRecallCount(running, [
        step("old", [recall("h1")], { runId: "run_0" }),
        step("live", [{ type: "text", text: "Working." }]),
      ]),
    ).toBe(0);
    expect(
      activeRecallCount({ ...running, outcome: "interrupted" }, [
        step("step", [recall("h1")]),
      ]),
    ).toBe(0);
  });

  it("drops back to the turn phrase in the next step", () => {
    const state = stateOf([
      user,
      step("step", [recall("h1")]),
      step("next", [], { status: "streaming" }),
    ]);
    expect(selectActiveRecallCount(state)).toBe(0);
    const frame = viewportFrame(state);
    expect(frame).not.toContain("Recalling");
    expect(pulses(frame)).toBe(1);
  });
});

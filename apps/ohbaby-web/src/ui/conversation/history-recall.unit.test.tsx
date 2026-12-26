// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  UiMessage,
  UiMessagePart,
  UiModelActivity,
  UiRun,
  UiToolCall,
} from "ohbaby-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationStream } from "./ConversationStream.js";
import { STATUS_HOLD_MS, recallLabel } from "./ExecutionProgress.js";
import { filterTodoToolMessages } from "./message-parts.js";
import { projectRunStatus } from "./run-status.js";
import { projectRunProcesses } from "./run-process.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SECRET_QUERY = "sidebar row tokens from the first compaction";

const running: UiRun = {
  id: "run",
  sessionId: "session",
  startedAt: "2026-12-09T00:00:00Z",
  updatedAt: "2026-12-09T00:00:01Z",
  status: { kind: "running", runId: "run" },
};

function recall(
  id: string,
  status: UiToolCall["status"] = "running",
  extra: Partial<UiMessagePart> = {},
): UiMessagePart {
  return {
    type: "tool-call",
    call: {
      id,
      name: "history",
      input: { query: SECRET_QUERY },
      status,
    },
    ...extra,
  } as UiMessagePart;
}

function recalled(
  id: string,
  output = "earlier page of history",
): UiMessagePart {
  return { type: "tool-result", result: { callId: id, output } };
}

function text(value: string): UiMessagePart {
  return { type: "text", text: value };
}

function step(
  id: string,
  parts: readonly UiMessagePart[],
  patch: Partial<UiMessage> = {},
): UiMessage {
  return {
    id,
    role: "assistant",
    runId: "run",
    createdAt: "2026-12-09T00:00:01Z",
    status: "completed",
    parts,
    ...patch,
  };
}

const user: UiMessage = {
  id: "user",
  role: "user",
  runId: "run",
  createdAt: "2026-12-09T00:00:00Z",
  parts: [text("Pick up where we left off.")],
};

function requesting(messageId: string): UiModelActivity {
  return {
    requestId: `req-${messageId}`,
    runId: "run",
    messageId,
    step: 2,
    attempt: 1,
    purpose: "agent-step",
    startedAt: Date.now(),
    outcome: "running",
    phase: "requesting",
  };
}

type StreamProps = React.ComponentProps<typeof ConversationStream>;

function harness(): {
  container: HTMLDivElement;
  render: (patch: Partial<StreamProps>) => void;
  slots: () => HTMLElement[];
  label: () => string | null | undefined;
  close: () => void;
} {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const defaults: StreamProps = {
    historyState: "ready",
    historyHasMore: false,
    historyStale: false,
    onLoadHistory: () => Promise.resolve(false),
    promptRows: [],
    messages: [user],
    sessionId: "session",
    prompts: [],
    runs: [running],
    activeRun: running,
    isRunning: true,
    reasoningByMessageId: {},
    commandNotices: null,
  };
  return {
    container,
    render: (patch): void => {
      act(() => {
        root.render(<ConversationStream {...defaults} {...patch} />);
      });
    },
    slots: (): HTMLElement[] => [
      ...container.querySelectorAll<HTMLElement>(".ohb-thinking"),
    ],
    label: (): string | null | undefined =>
      container.querySelector(".ohb-thinking")?.getAttribute("aria-label"),
    close: (): void => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

let h: ReturnType<typeof harness>;
beforeEach(() => {
  vi.useFakeTimers();
  h = harness();
});
afterEach(() => {
  h.close();
  vi.useRealTimers();
});

describe("recall label", () => {
  it("uses the singular for one memory", () => {
    expect(recallLabel(1)).toBe("Recalling 1 session memory");
    expect(recallLabel(3)).toBe("Recalling 3 session memories");
  });
});

describe("W1 history recall in the activity slot", () => {
  it.each(["pending", "running"] as const)(
    "replaces Thinking with Recalling for a %s call and shows no card",
    (status) => {
      h.render({
        activeRun: { ...running, modelActivity: requesting("step") },
        messages: [user, step("step", [recall("h1", status)])],
      });
      const [slot] = h.slots();
      expect(h.slots()).toHaveLength(1);
      expect(slot.getAttribute("aria-label")).toBe(
        "Recalling 1 session memory",
      );
      expect(slot.querySelector(".ohb-activity-label")?.textContent).toBe(
        "Recalling 1 session memory",
      );
      // The recalling mark: a core and two rings of six.
      expect(slot.querySelectorAll(".ohb-activity-mark i")).toHaveLength(13);
      expect(h.container.textContent).not.toContain("Thinking");
      expect(h.container.textContent).not.toContain(SECRET_QUERY);
      expect(h.container.textContent).not.toContain("history");
      expect(h.container.querySelector(".ohb-tool-panel")).toBeNull();
      expect(h.container.querySelector('[data-message-id="step"]')).toBeNull();
    },
  );
});

describe("W2 parallel recalls", () => {
  it("counts every call still out and drops one as its result lands", () => {
    const calls = [recall("h1"), recall("h2"), recall("h3", "pending")];
    h.render({ messages: [user, step("step", calls)] });
    expect(h.label()).toBe("Recalling 3 session memories");
    h.render({
      messages: [user, step("step", [...calls, recalled("h2")])],
    });
    expect(h.slots()).toHaveLength(1);
    expect(h.label()).toBe("Recalling 2 session memories");
  });

  it("only counts the active run's latest step", () => {
    expect(
      projectRunStatus({
        run: running,
        messages: [
          user,
          step("earlier", [recall("old")]),
          step("latest", [recall("h1"), text("done")]),
        ],
      }),
    ).toEqual({ count: 1, kind: "recalling" });
  });
});

describe("W3 ended and orphaned recalls", () => {
  it.each([
    ["succeeded", [recall("h1", "completed"), recalled("h1")]],
    ["failed", [recall("h1", "failed"), recalled("h1")]],
    ["failed without a result", [recall("h1", "failed")]],
    ["interrupted", [recall("h1", "running", { endReason: "interrupted" })]],
  ] as const)("goes back to Thinking once the call %s", (_, parts) => {
    h.render({ messages: [user, step("step", parts)] });
    act(() => {
      vi.advanceTimersByTime(STATUS_HOLD_MS);
    });
    expect(h.label()).toBe("Thinking");
    expect(h.container.querySelector('[data-message-id="step"]')).toBeNull();
    expect(h.container.querySelector(".ohb-tool-panel")).toBeNull();
    expect(h.container.textContent).not.toContain(SECRET_QUERY);
  });

  it("keeps a step's text, marks its hidden recall, and never takes it as the answer", () => {
    const mixed = step("mixed", [
      { type: "reasoning", text: "Check what was compacted." },
      text("Looking back at the earlier work."),
      recall("h1", "completed"),
      recalled("h1"),
    ]);
    const visible = filterTodoToolMessages([user, mixed]);
    expect(visible[0]).toBe(user);
    expect(visible[1]?.hiddenToolCalls).toBe(true);
    expect(visible[1]?.parts.map((part) => part.type)).toEqual([
      "reasoning",
      "text",
    ]);
    const ended = {
      ...running,
      status: { kind: "idle" },
      outcome: "succeeded",
      endedAt: "2026-12-09T00:00:09Z",
    } as const satisfies UiRun;
    const processes = projectRunProcesses(
      visible,
      [],
      "session",
      {},
      [ended],
      [user, mixed],
    );
    expect(processes).toHaveLength(1);
    expect(processes[0].answerId).toBeUndefined();

    h.render({ messages: [user, mixed] });
    expect(h.container.textContent).toContain(
      "Looking back at the earlier work.",
    );
    expect(h.container.textContent).not.toContain(SECRET_QUERY);
  });

  it("drops a step that only recalled", () => {
    const only = step("only", [recall("h1", "completed"), recalled("h1")]);
    expect(filterTodoToolMessages([user, only])).toEqual([user]);
  });

  it("never shows an orphaned call from a past session or another run", () => {
    const orphan = step("orphan", [recall("h1")], { runId: "old-run" });
    // A past session: nothing is running.
    h.render({
      messages: [user, orphan],
      activeRun: undefined,
      isRunning: false,
    });
    expect(h.slots()).toHaveLength(0);
    // A live run whose own latest step has no recall.
    h.render({ messages: [user, orphan, step("live", [text("Working.")])] });
    expect(h.label()).toBe("Replying");
    expect(h.container.textContent).not.toContain("Recalling");
    // A run that has an outcome is over, whatever its status says.
    expect(
      projectRunStatus({
        run: { ...running, outcome: "interrupted" },
        messages: [user, step("step", [recall("h1")])],
      }),
    ).toBeUndefined();
    expect(
      projectRunStatus({
        run: undefined,
        messages: [user, step("step", [recall("h1")])],
      }),
    ).toBeUndefined();
  });
});

describe("W4 no blink between recall and the next request", () => {
  it("holds the finished recall briefly, then thinks on", () => {
    h.render({ messages: [user, step("step", [recall("h1"), recall("h2")])] });
    h.render({
      messages: [
        user,
        step("step", [
          recall("h1", "completed"),
          recall("h2", "completed"),
          recalled("h1"),
          recalled("h2"),
        ]),
      ],
    });
    expect(h.slots()).toHaveLength(1);
    expect(h.label()).toBe("Recalling 2 session memories");
    act(() => {
      vi.advanceTimersByTime(STATUS_HOLD_MS - 1);
    });
    expect(h.label()).toBe("Recalling 2 session memories");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(h.slots()).toHaveLength(1);
    expect(h.label()).toBe("Thinking");
  });

  it("hands over to the next request in the same single row", () => {
    const done = step("step", [recall("h1", "completed"), recalled("h1")]);
    h.render({ messages: [user, step("step", [recall("h1")])] });
    h.render({
      messages: [user, done, step("next", [], { status: "streaming" })],
      activeRun: { ...running, modelActivity: requesting("next") },
    });
    const [slot] = h.slots();
    expect(h.label()).toBe("Recalling 1 session memory");
    act(() => {
      vi.advanceTimersByTime(STATUS_HOLD_MS);
    });
    expect(h.slots()).toEqual([slot]);
    expect(h.label()).toBe("Thinking");
    expect(h.container.textContent).not.toContain("Recalling");
  });

  it("keeps the unfiltered array when nothing is hidden", () => {
    const messages = [user, step("step", [text("Plain answer.")])];
    expect(filterTodoToolMessages(messages)).toBe(messages);
  });

  it("still hides todo calls and keeps untouched messages as they were", () => {
    const plain = step("plain", [text("Plain.")]);
    const todo = step("todo", [
      text("Updating the list."),
      {
        type: "tool-call",
        call: { id: "t1", name: "todo_write", input: {}, status: "completed" },
      },
      { type: "tool-result", result: { callId: "t1", output: "ok" } },
    ]);
    const visible = filterTodoToolMessages([user, plain, todo]);
    expect(visible[1]).toBe(plain);
    expect(visible[2]?.parts.map((part) => part.type)).toEqual(["text"]);
  });
});

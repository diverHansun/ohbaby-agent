// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { UiMessage } from "ohbaby-sdk";
import { ConversationStream } from "./ConversationStream.js";
import { ConversationPresentation } from "./ConversationPresentation.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function message(
  id: string,
  role: UiMessage["role"],
  runtimeInputKind?: "subagent-status" | "subagent-result" | "user-steer",
): UiMessage {
  return {
    id,
    role,
    runtimeInputKind,
    createdAt: "2026-09-28T00:00:00Z",
    parts: [{ type: "text", text: id }],
  };
}

describe("shared conversation visibility", () => {
  it("keeps a pending steer at the live edge and dates the same bubble on admission", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const steer = message("change direction", "user", "user-steer");
    const last = {
      ...message("prior reply", "assistant"),
      createdAt: "2026-09-28T00:01:00Z",
    };
    const rows = (): Element[] => [
      ...container.querySelectorAll("[data-message-id]"),
    ];
    const render = (messages: UiMessage[]): void => {
      act(() => {
        root.render(
          <ConversationStream
            historyState="ready"
            historyHasMore={false}
            historyStale={false}
            onLoadHistory={() => Promise.resolve(false)}
            promptRows={[]}
            messages={messages}
            sessionId="session"
            prompts={[]}
            activeRun={undefined}
            isRunning={false}
            reasoningByMessageId={{}}
            commandNotices={null}
          />,
        );
      });
    };
    try {
      render([{ ...steer, deliveryPending: true }, last]);
      const bubble = rows()[1];
      expect(bubble.getAttribute("data-message-id")).toBe(steer.id);
      expect(bubble.querySelector("time")).toBeNull();
      expect(bubble.querySelector('[role="status"]')).toBeNull();
      const deliveredAt = "2026-09-28T00:02:00Z";
      render([
        last,
        { ...steer, createdAt: deliveredAt },
        { ...last, id: "next reply", createdAt: "2026-09-28T00:02:01Z" },
      ]);
      expect(rows()[1]).toBe(bubble);
      expect(bubble.querySelector("time")?.getAttribute("datetime")).toBe(
        deliveredAt,
      );
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it.each([false, true])(
    "hides internal inputs on history and live updates (child=%s)",
    (child) => {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const ordinary = [
        message("parent prompt", "user"),
        message("normal notice", "system"),
        message("Runtime subagent result quoted by assistant", "assistant"),
        message("user steer", "user", "user-steer"),
      ];
      const render = (messages: readonly UiMessage[]): void => {
        act(() => {
          root.render(
            <ConversationPresentation.Provider value={{ fromParent: child }}>
              <ConversationStream
                historyState="ready"
                historyHasMore={false}
                historyStale={false}
                onLoadHistory={() => Promise.resolve(false)}
                promptRows={[]}
                messages={messages}
                sessionId="session"
                prompts={[]}
                activeRun={undefined}
                isRunning={false}
                reasoningByMessageId={{}}
                commandNotices={null}
                preserveMessageOrder={child}
              />
            </ConversationPresentation.Provider>,
          );
        });
      };
      try {
        render([
          ...ordinary,
          message("internal result", "system", "subagent-result"),
        ]);
        expect(
          container.querySelector<HTMLElement>(
            '[data-message-id="internal result"]',
          ),
        ).toBeNull();
        render([
          ...ordinary,
          message("internal result", "system", "subagent-result"),
          message("internal observation", "system", "subagent-status"),
          message("normal progress", "assistant"),
        ]);
        expect(container.textContent).not.toContain("internal result");
        expect(container.textContent).not.toContain("internal observation");
        for (const item of ordinary)
          expect(container.textContent).toContain(item.id);
        expect(container.textContent).toContain("normal progress");
        expect(container.querySelectorAll("[data-message-id]")).toHaveLength(5);
        if (child) expect(container.textContent).toContain("From parent");
      } finally {
        act(() => {
          root.unmount();
        });
        container.remove();
      }
    },
  );
});

const completedPrompt = {
  promptId: "p",
  clientRequestId: "c",
  scopeKey: "scope",
  sessionId: "session",
  userMessageId: "user",
  text: "question",
  status: "succeeded" as const,
  runId: "run",
  createdAt: "2026-09-29T00:00:00Z",
  updatedAt: "2026-09-29T00:00:10Z",
  endedAt: "2026-09-29T00:00:10Z",
};
function runMessage(id: string, patch: Partial<UiMessage> = {}): UiMessage {
  return {
    ...message(id, "assistant"),
    runId: "run",
    status: "completed",
    ...patch,
  };
}
type StreamProps = React.ComponentProps<typeof ConversationStream>;
function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error("Expected test element");
  return value;
}
function conversationHarness(): {
  container: HTMLDivElement;
  render: (patch?: Partial<StreamProps>) => void;
  close: () => void;
} {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const defaults: React.ComponentProps<typeof ConversationStream> = {
    historyState: "ready",
    historyHasMore: false,
    historyStale: false,
    onLoadHistory: () => Promise.resolve(false),
    promptRows: [],
    messages: [
      runMessage("user", { role: "user" }),
      runMessage("progress"),
      runMessage("answer"),
    ],
    sessionId: "session",
    prompts: [completedPrompt],
    activeRun: undefined,
    isRunning: false,
    reasoningByMessageId: {},
    commandNotices: null,
  };
  return {
    container,
    render: (patch: Partial<typeof defaults> = {}): void => {
      act(() => {
        root.render(<ConversationStream {...defaults} {...patch} />);
      });
    },
    close: (): void => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}
function processButton(container: HTMLElement): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(
    "button.ohb-prompt-duration",
  );
}

describe("following the newest output", () => {
  it("scrolls while updates keep coming, also after a StrictMode remount", () => {
    vi.useFakeTimers();
    const height = vi
      .spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockReturnValue(1000);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = (text: string): void => {
      act(() => {
        root.render(
          <StrictMode>
            <ConversationStream
              historyState="ready"
              historyHasMore={false}
              historyStale={false}
              onLoadHistory={() => Promise.resolve(false)}
              promptRows={[]}
              messages={[
                runMessage("answer", { parts: [{ type: "text", text }] }),
              ]}
              sessionId="session"
              prompts={[]}
              activeRun={undefined}
              isRunning
              reasoningByMessageId={{}}
              commandNotices={null}
            />
          </StrictMode>,
        );
      });
    };
    const clear = vi.spyOn(globalThis, "clearTimeout");
    try {
      render("a");
      const stream = required(
        container.querySelector<HTMLElement>(".ohb-stream"),
      );
      vi.advanceTimersByTime(0);
      expect(stream.scrollTop).toBe(1000);
      stream.scrollTop = 0;
      clear.mockClear();
      // Each update used to cancel the scroll the one before had asked for.
      for (const text of ["ab", "abc", "abcd"]) render(text);
      expect(clear).not.toHaveBeenCalled();
      vi.advanceTimersByTime(0);
      expect(stream.scrollTop).toBe(1000);
    } finally {
      clear.mockRestore();
      act(() => {
        root.unmount();
      });
      container.remove();
      height.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("completed run disclosure", () => {
  it.each(["separate-process", "answer-reasoning"])(
    "keeps one control above the process through repeated toggles: %s",
    (kind) => {
      const h = conversationHarness();
      const readingPosition = { top: 0, sticky: true };
      const messages =
        kind === "separate-process"
          ? [runMessage("progress"), runMessage("answer")]
          : [
              runMessage("answer", {
                parts: [
                  { type: "reasoning", text: "work", endReason: "normal" },
                  { type: "text", text: "answer" },
                ],
              }),
            ];
      try {
        h.render({ messages, readingPosition });
        const control = required(processButton(h.container));
        const process = required(
          h.container.querySelector<HTMLElement>(
            kind === "separate-process"
              ? '[data-message-id="progress"]'
              : "details",
          ),
        );
        for (let cycle = 0; cycle < 3; cycle += 1) {
          act(() => {
            control.click();
          });
          expect(control.getAttribute("aria-expanded")).toBe("true");
          expect(
            control.compareDocumentPosition(process) &
              Node.DOCUMENT_POSITION_FOLLOWING,
          ).toBeTruthy();
          expect(process.closest("[hidden]")).toBeNull();
          expect(readingPosition.sticky).toBe(false);
          act(() => {
            control.click();
          });
          expect(control.getAttribute("aria-expanded")).toBe("false");
          expect(process.closest("[hidden]")).not.toBeNull();
          expect(processButton(h.container)).toBe(control);
          expect(
            h.container
              .querySelector('[data-message-id="answer"] .ohb-markdown')
              ?.closest("[hidden]"),
          ).toBeNull();
        }
      } finally {
        h.close();
      }
    },
  );
  it("keeps streaming visible, then folds work with duration before the answer and preserves manual expansion", () => {
    const h = conversationHarness();
    try {
      const messages = [
        runMessage("user", { role: "user" }),
        runMessage("progress"),
        runMessage("unknown", { runId: undefined }),
        runMessage("answer", { status: "streaming" }),
      ];
      h.render({ messages });
      expect(processButton(h.container)).toBeNull();
      expect(
        h.container
          .querySelector<HTMLElement>('[data-message-id="progress"]')
          ?.hasAttribute("hidden"),
      ).toBe(false);
      h.render({
        messages: messages.map((m) => ({ ...m, status: "completed" })),
      });
      const button = processButton(h.container);
      expect(button?.getAttribute("aria-expanded")).toBe("false");
      expect(
        h.container.querySelector<HTMLElement>('[data-message-id="progress"]')
          ?.hidden,
      ).toBe(true);
      expect(
        h.container
          .querySelector<HTMLElement>('[data-message-id="unknown"]')
          ?.closest("[hidden]"),
      ).toBeNull();
      expect(
        h.container
          .querySelector<HTMLElement>('[data-message-id="user"]')
          ?.closest("[hidden]"),
      ).toBeNull();
      const answer = h.container.querySelector(
        '[data-message-id="answer"] .ohb-markdown',
      );
      expect(answer).not.toBeNull();
      expect(
        required(button).compareDocumentPosition(required(answer)) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      act(() => {
        required(button).click();
      });
      h.render();
      expect(
        required(processButton(h.container)).getAttribute("aria-expanded"),
      ).toBe("true");
      expect(
        h.container.querySelector<HTMLElement>('[data-message-id="progress"]')
          ?.hidden,
      ).toBe(false);
      for (const id of required(
        required(button).getAttribute("aria-controls"),
      ).split(" "))
        expect(document.getElementById(id)).not.toBeNull();
    } finally {
      h.close();
    }
  });
  it("hides final-step reasoning without hiding either final text part", () => {
    const h = conversationHarness();
    try {
      h.render({
        messages: [
          runMessage("answer", {
            parts: [
              { type: "reasoning", text: "private work", endReason: "normal" },
              { type: "text", text: "First answer." },
              { type: "text", text: "Second answer." },
            ],
          }),
        ],
      });
      expect(processButton(h.container)?.getAttribute("aria-expanded")).toBe(
        "false",
      );
      const thought = required(h.container.querySelector("details"));
      expect(thought.closest("[hidden]")).not.toBeNull();
      const texts = h.container.querySelectorAll(".ohb-markdown");
      expect(texts).toHaveLength(2);
      for (const text of texts) expect(text.closest("[hidden]")).toBeNull();
      act(() => {
        required(processButton(h.container)).click();
      });
      expect(h.container.querySelector("details")).toBe(thought);
      expect(thought.closest("[hidden]")).toBeNull();
    } finally {
      h.close();
    }
  });
  it("does not give stopped, steered, or direct-answer runs a process button", () => {
    const h = conversationHarness();
    try {
      h.render({ prompts: [{ ...completedPrompt, status: "cancelled" }] });
      expect(processButton(h.container)).toBeNull();
      h.render({
        messages: [
          runMessage("progress"),
          runMessage("steer", { role: "user", runtimeInputKind: "user-steer" }),
          runMessage("answer"),
        ],
      });
      expect(processButton(h.container)).toBeNull();
      h.render({ messages: [runMessage("answer")] });
      expect(processButton(h.container)).toBeNull();
      expect(
        h.container.querySelector(".ohb-prompt-duration")?.textContent,
      ).toContain("Total");
    } finally {
      h.close();
    }
  });
  it("reveals a collapsed process before explicit message anchoring", () => {
    const h = conversationHarness();
    try {
      h.render();
      h.render({ anchorMessageId: "progress", anchorToken: "jump" });
      expect(
        h.container.querySelector<HTMLElement>('[data-message-id="progress"]')
          ?.hidden,
      ).toBe(false);
      expect(
        required(processButton(h.container)).getAttribute("aria-expanded"),
      ).toBe("true");
    } finally {
      h.close();
    }
  });
  it("does not steal focus from the composer when previously focused work collapses", () => {
    const h = conversationHarness();
    const composer = document.createElement("textarea");
    document.body.append(composer);
    const messages = [
      runMessage("progress", {
        parts: [{ type: "reasoning", text: "work", endReason: "normal" }],
      }),
      runMessage("answer"),
    ];
    try {
      h.render({
        messages,
        prompts: [
          { ...completedPrompt, status: "running", endedAt: undefined },
        ],
      });
      act(() => {
        required(h.container.querySelector<HTMLElement>("summary")).focus();
      });
      act(() => {
        composer.focus();
      });
      h.render({ messages });
      expect(document.activeElement).toBe(composer);
    } finally {
      h.close();
      composer.remove();
    }
  });
  it("keeps the replacement control visible when reading inside a long process", () => {
    const h = conversationHarness();
    const readingPosition = {
      top: 500,
      sticky: false,
      messageId: "progress",
      offset: -500,
    };
    try {
      h.render({
        readingPosition,
        prompts: [
          { ...completedPrompt, status: "running", endedAt: undefined },
        ],
      });
      const stream = required(
        h.container.querySelector<HTMLElement>(".ohb-stream"),
      );
      h.render({ readingPosition });
      // jsdom rectangles are zero: the replacement must stay at the viewport top,
      // not inherit a negative offset from the middle of the removed long row.
      expect(stream.scrollTop).toBe(500);
      expect(readingPosition.messageId).toBe("answer");
    } finally {
      h.close();
    }
  });
  it("keeps manually reopened reasoning open across unrelated rerenders", () => {
    const h = conversationHarness();
    try {
      const messages = [
        runMessage("answer", {
          parts: [{ type: "reasoning", text: "thinking", endReason: "normal" }],
        }),
      ];
      h.render({ messages });
      const details = required(h.container.querySelector("details"));
      act(() => {
        details.open = true;
        details.dispatchEvent(new Event("toggle"));
      });
      h.render({ messages: [...messages] });
      expect(details.open).toBe(true);
      expect(details.querySelector("summary svg")).not.toBeNull();
    } finally {
      h.close();
    }
  });
});

it("derives recovery markers from matching message IDs and clears them with the session projection", () => {
  const h = conversationHarness();
  try {
    h.render({
      unconsumedSteers: [
        {
          inputId: "input",
          promptId: "prompt",
          messageId: "user",
          text: "user",
          state: "unconfirmed",
        },
      ],
    });
    expect(
      h.container.querySelector('[data-message-id="user"]')?.textContent,
    ).toContain("Processing unconfirmed");
    expect(
      h.container.querySelector('[data-message-id="answer"]')?.textContent,
    ).not.toContain("Processing unconfirmed");
    h.render({ unconsumedSteers: [] });
    expect(h.container.textContent).not.toContain("Processing unconfirmed");
  } finally {
    h.close();
  }
});

describe("failed turn reason", () => {
  const user: UiMessage = {
    id: "u1",
    role: "user",
    runId: "run_1",
    createdAt: "2026-09-28T00:00:00Z",
    parts: [{ type: "text", text: "Summarize the repo" }],
  };
  const assistant: UiMessage = {
    id: "a1",
    role: "assistant",
    runId: "run_1",
    status: "error",
    createdAt: "2026-09-28T00:00:01Z",
    parts: [
      {
        type: "text",
        text: "[Response interrupted: the saved text below may be incomplete.]",
        metadata: { kind: "lifecycle-interruption" },
      },
    ],
  };
  const run = {
    id: "run_1",
    sessionId: "session",
    startedAt: "2026-09-28T00:00:00Z",
    updatedAt: "2026-09-28T00:00:09Z",
    endedAt: "2026-09-28T00:00:09Z",
    outcome: "failed" as const,
    status: { kind: "idle" as const },
    error: {
      code: "PROVIDER_RETRY_EXHAUSTED",
      message: "Requests are temporarily limited. Please try again later.",
      retryable: true,
      source: "provider" as const,
      providerId: "zenmux",
      statusCode: 429,
      attempts: 5,
    },
  };

  function renderStream(runs: readonly (typeof run)[]): HTMLElement {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <ConversationStream
          historyState="ready"
          historyHasMore={false}
          historyStale={false}
          onLoadHistory={() => Promise.resolve(false)}
          promptRows={[]}
          messages={[user, assistant]}
          sessionId="session"
          prompts={[]}
          runs={runs}
          activeRun={undefined}
          isRunning={false}
          reasoningByMessageId={{}}
          commandNotices={null}
        />,
      );
    });
    return container;
  }

  it("says why once at the turn's end, with only the HTTP status as detail", () => {
    const container = renderStream([run]);
    const errors = container.querySelectorAll(".ohb-turn-error");
    expect(errors).toHaveLength(1);
    expect(errors[0].textContent).toBe(
      "Requests are temporarily limited. Please try again later.HTTP 429",
    );
    expect(errors[0].querySelector("button")).toBeNull();
    // The app's own interruption note would repeat the same reason.
    expect(container.textContent).not.toContain("[Response interrupted");
    expect(container.textContent).not.toContain("zenmux");
    expect(container.textContent).not.toContain("PROVIDER_RETRY_EXHAUSTED");
  });

  it("announces a failure once, only for a turn seen running", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = (
      runs: readonly (typeof run)[],
      running: boolean,
      messages: readonly UiMessage[],
    ): void => {
      act(() => {
        root.render(
          <ConversationStream
            historyState="ready"
            historyHasMore={false}
            historyStale={false}
            onLoadHistory={() => Promise.resolve(false)}
            promptRows={[]}
            messages={messages}
            sessionId="session"
            prompts={[]}
            runs={runs}
            activeRun={running ? runs[0] : undefined}
            isRunning={running}
            reasoningByMessageId={{}}
            commandNotices={null}
          />,
        );
      });
    };
    const live = (): string | null | undefined =>
      container.querySelector('.ohb-visually-hidden[role="status"]')
        ?.textContent;
    // Already in the history: quiet.
    render([run], false, [user, assistant]);
    expect(live()).toBe("");
    // Seen running, then failing: said once.
    const running = {
      ...run,
      id: "run_2",
      outcome: undefined,
      endedAt: undefined,
      error: undefined,
      status: { kind: "running" },
    } as never;
    render([running], true, [{ ...user, id: "u2", runId: "run_2" }]);
    render([{ ...run, id: "run_2" }], false, [
      { ...user, id: "u2", runId: "run_2" },
    ]);
    expect(live()).toBe(run.error.message);
    act(() => {
      root.unmount();
    });
  });

  it("leaves a stop the user asked for without a failure line", () => {
    const container = renderStream([
      {
        ...run,
        outcome: "interrupted" as never,
        error: {
          code: "RUN_INTERRUPTED",
          message: "user-stop",
          retryable: true,
          source: "runtime",
          terminalReason: "user-stop",
        } as never,
      },
    ]);
    expect(container.querySelector(".ohb-turn-error")).toBeNull();
  });
});

it("links an automatic failure only to its backend-associated result sources", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const open = vi.fn();
  try {
    act(() => {
      root.render(
        <ConversationStream
          historyState="ready"
          historyHasMore={false}
          historyStale={false}
          onLoadHistory={() => Promise.resolve(false)}
          promptRows={[]}
          messages={[]}
          sessionId="session"
          prompts={[]}
          activeRun={undefined}
          isRunning={false}
          reasoningByMessageId={{}}
          commandNotices={null}
          runs={[
            {
              id: "wake",
              sessionId: "session",
              trigger: "subagent",
              status: { kind: "idle" },
              outcome: "failed",
              startedAt: "2026-11-12T00:00:00Z",
              updatedAt: "2026-11-12T00:00:01Z",
              endedAt: "2026-11-12T00:00:01Z",
              error: {
                code: "FAILED",
                source: "runtime",
                retryable: false,
                message: "Could not process results",
              },
            },
          ]}
          resultSources={[
            {
              runId: "wake",
              executionId: "exec-a",
              label: "xyl-a",
              onOpen: open,
            },
            { runId: "other", executionId: "exec-b", label: "xyl-b" },
          ]}
        />,
      );
    });
    const error = container.querySelector(".ohb-turn-error");
    expect(error?.textContent).toContain(
      "Results that triggered this run: xyl-a",
    );
    expect(error?.textContent).not.toContain("xyl-b");
    act(() => error?.querySelector<HTMLButtonElement>("button")?.click());
    expect(open).toHaveBeenCalledOnce();
  } finally {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
});

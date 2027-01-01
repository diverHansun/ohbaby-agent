// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { UiMessage, UiPromptError, UiPromptSubmission } from "ohbaby-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationStream } from "./ConversationStream.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
});

const at = (seconds: number): string =>
  new Date(Date.UTC(2027, 0, 1, 0, 0, seconds)).toISOString();

function prompt(
  index: number,
  patch: Partial<UiPromptSubmission>,
): UiPromptSubmission {
  const start = index * 60;
  return {
    promptId: `p${String(index)}`,
    clientRequestId: `c${String(index)}`,
    scopeKey: "scope",
    sessionId: "session",
    userMessageId: `u${String(index)}`,
    runId: `r${String(index)}`,
    text: "question",
    status: "succeeded",
    createdAt: at(start),
    updatedAt: at(start + 9),
    endedAt: at(start + 9),
    ...patch,
  };
}

const turn = (index: number, note: boolean): UiMessage[] => [
  {
    id: `u${String(index)}`,
    role: "user",
    createdAt: at(index * 60),
    parts: [{ type: "text", text: "question" }],
  },
  {
    id: `a${String(index)}`,
    role: "assistant",
    runId: `r${String(index)}`,
    createdAt: at(index * 60 + 1),
    status: note ? "error" : "completed",
    parts: [
      { type: "text", text: `answer ${String(index)}` },
      ...(note
        ? [
            {
              type: "text" as const,
              text: "[Response cancelled by the user.]",
              metadata: { kind: "lifecycle-interruption" },
            },
          ]
        : []),
    ],
  },
];

function show(first: Partial<UiPromptSubmission>, next = false): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  act(() => {
    createRoot(container).render(
      <ConversationStream
        historyState="ready"
        historyHasMore={false}
        historyStale={false}
        onLoadHistory={() => Promise.resolve(false)}
        promptRows={[]}
        messages={[...turn(0, true), ...(next ? turn(1, false) : [])]}
        sessionId="session"
        prompts={[prompt(0, first), ...(next ? [prompt(1, {})] : [])]}
        runs={[]}
        activeRun={undefined}
        isRunning={false}
        reasoningByMessageId={{}}
        commandNotices={null}
      />,
    );
  });
  return container;
}

const lines = (container: HTMLElement): (string | null)[] =>
  [...container.querySelectorAll(".ohb-prompt-duration")].map(
    (node) => node.textContent,
  );

const provider = (code: string, message: string): UiPromptError => ({
  code,
  message,
  retryable: true,
  source: "provider",
});
const limited = {
  status: "failed",
  error: {
    ...provider("PROVIDER_API", "Rate limit reached for requests"),
    statusCode: 429,
  },
} as const;
const cutOff = {
  status: "failed",
  error: provider("PROVIDER_STREAM_INTERRUPTED", "The response was cut off."),
} as const;

describe("how a turn that stopped short ends", () => {
  it("says a stop once, under the text and above its actions", () => {
    const container = show({ status: "cancelled" });
    expect(lines(container)).toEqual(["Stopped · Total 9s"]);
    expect(container.textContent).not.toContain("[Response");
    expect(container.querySelector(".ohb-turn-error")).toBeNull();
    const order = [
      ...container.querySelectorAll(
        ".ohb-message-assistant .ohb-markdown, .ohb-prompt-duration, .ohb-message-assistant .ohb-message-actions",
      ),
    ].map((node) => node.classList[0]);
    expect(order).toEqual([
      "ohb-markdown",
      "ohb-prompt-duration",
      "ohb-message-actions",
    ]);
  });

  it("words a cut-off quietly in its end line, without an error", () => {
    const container = show(cutOff);
    expect(lines(container)).toEqual([
      "Interrupted, you can try again · Total 9s",
    ]);
    expect(container.querySelector(".ohb-turn-error")).toBeNull();
  });

  it("marks a provider failure as an error", () => {
    const container = show(limited);
    expect(lines(container)).toEqual(["Failed · Total 9s"]);
    const error = container.querySelector(".ohb-turn-error");
    expect(error?.textContent).toBe("Rate limit reached for requestsHTTP 429");
    expect(error?.querySelector("svg")).not.toBeNull();
  });

  it("drops a failure or cut-off once the next prompt is sent, not a stop", () => {
    for (const first of [limited, cutOff]) {
      const container = show(first, true);
      expect(lines(container)).toEqual(["Total 9s", "Total 9s"]);
      expect(container.querySelector(".ohb-turn-error")).toBeNull();
    }
    expect(lines(show({ status: "cancelled" }, true))[0]).toBe(
      "Stopped · Total 9s",
    );
  });
});

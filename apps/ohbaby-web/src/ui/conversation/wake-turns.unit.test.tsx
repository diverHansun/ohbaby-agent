// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { wakeTurnChat, type WakeTurnStage } from "../../dev/mock-wake-turns.js";
import { ConversationStream } from "./ConversationStream.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function show(stage: WakeTurnStage): void {
  const chat = wakeTurnChat(stage);
  act(() => {
    root.render(
      <ConversationStream
        historyState="ready"
        historyHasMore={false}
        historyStale={false}
        onLoadHistory={() => Promise.resolve(false)}
        promptRows={[]}
        messages={chat.messages}
        sessionId="wake_session"
        prompts={chat.prompts}
        runs={chat.runs}
        activeRun={undefined}
        isRunning={false}
        reasoningByMessageId={{}}
        commandNotices={null}
      />,
    );
  });
}

const times = (): readonly (string | null)[] =>
  [...container.querySelectorAll(".ohb-prompt-duration")].map(
    (node) => node.textContent,
  );

it("gives a wake-up turn the same line as any other turn", () => {
  show("done");
  expect(times()).toEqual(["Total 8s", "Total 6s", "Total 5s", "Total 12s"]);
});

it("keeps a wake-up that failed before writing where it happened", () => {
  show("failed");
  expect(times()).toEqual([
    "Total 8s",
    "Total 6s",
    "failed · Total 5s",
    "Total 12s",
  ]);
  const errors = container.querySelectorAll(".ohb-turn-error");
  expect(errors).toHaveLength(1);
  expect(
    errors[0].closest<HTMLElement>("[data-message-id]")?.dataset.messageId,
  ).toBe("wake-2-answer");
});

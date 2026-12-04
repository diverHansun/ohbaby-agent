// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type {
  UiBackendClient,
  UiMessage,
  UiPromptSubmission,
  UiRun,
  UiSessionView,
  UiSteerQueuedPromptResult,
  UiUnconsumedSteer,
} from "ohbaby-sdk";
import {
  createSideChatDraft,
  type SideChatConnection,
} from "../../runtime/side-chat.js";
import { createOhbabyWebStore } from "../../store/store.js";
import { SideChatPage } from "./SideChatPage.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
});

const message = (id: string): UiMessage => ({
  id,
  role: "assistant",
  createdAt: "2026-11-20T00:00:00Z",
  parts: [{ type: "text", text: id }],
});
function view(messages: readonly UiMessage[]): UiSessionView {
  return {
    version: {
      runtimeEpoch: "e",
      sessionId: "side",
      viewGeneration: "g",
      sessionRevision: 1,
    },
    session: {
      id: "side",
      title: "side",
      createdAt: "0",
      updatedAt: "0",
      messages,
    },
    runs: [],
    prompts: [],
    history: { before: "cursor", hasMore: true },
    reasoningMissing: false,
    todo: { status: "ready", value: null },
    goal: { status: "ready", value: null },
    context: { status: "ready", value: null },
  };
}

it.each([
  ["before the boundary", [message("own")], 1],
  ["at the boundary", [message("boundary"), message("own")], 0],
] as const)(
  "stops side chat paging at its boundary, stale pages included: %s (T15)",
  async (_, messages, expectedLoads) => {
    const store = createOhbabyWebStore();
    store.setSessionSync({
      status: "ready",
      scope: { sessionId: "side", runtimeEpoch: "e" },
      view: view(messages),
      attempts: 1,
    });
    // A loaded page went stale: the stale flag alone must not cross the boundary.
    store.installSessionHistory({
      version: view(messages).version,
      messages: [],
      runs: [],
      prompts: [],
      before: "cursor",
      hasMore: true,
      reasoningMissing: false,
    });
    store.invalidateSessionHistory({
      type: "session.changed",
      version: { ...view(messages).version, sessionRevision: 2 },
      historyInvalidated: true,
    });
    expect(store.getSnapshot().historyStale).toBe(true);
    const loadEarlierHistory = vi.fn(() => Promise.resolve(false));
    const connection: SideChatConnection = {
      sideChatId: "side",
      store,
      client: {} as UiBackendClient,
      draft: createSideChatDraft(),
      abortSession: () => Promise.resolve(),
      retryPermissions: () => undefined,
      retrySession: () => undefined,
      loadEarlierHistory,
      close: () => Promise.resolve(),
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <SideChatPage
          connection={connection}
          entry={{
            sideChatId: "side",
            title: "Side",
            boundaryMessageId: "boundary",
            workingDirectory: "/repo",
          }}
        />,
      );
      await Promise.resolve();
    });
    // jsdom has no layout, so a sticky stream is "shorter than a screen".
    expect(loadEarlierHistory).toHaveBeenCalledTimes(expectedLoads);
    expect(container.querySelector(".ohb-history-slot") !== null).toBe(
      expectedLoads > 0,
    );
    act(() => {
      root.unmount();
    });
  },
);

// Steer delivery improve-2: the side chat gets the main chat's queue, Steer,
// immediate bubble and Resend, on its own session and run only.
const promptAt = "2026-11-20T00:00:01Z";
function queued(
  promptId: string,
  sessionId = "side",
  status: UiPromptSubmission["status"] = "queued",
): UiPromptSubmission {
  return {
    promptId,
    clientRequestId: `request_${promptId}`,
    scopeKey: "/repo",
    sessionId,
    userMessageId: `message_${promptId}`,
    text: `text ${promptId}`,
    status,
    createdAt: promptAt,
    updatedAt: promptAt,
  };
}
const userMessage = (
  id: string,
  extra: Partial<UiMessage> = {},
): UiMessage => ({
  id,
  role: "user",
  createdAt: "2026-11-20T00:00:00Z",
  parts: [{ type: "text", text: `said ${id}` }],
  ...extra,
});

function renderRunning(input: {
  readonly messages?: readonly UiMessage[];
  readonly prompts?: readonly UiPromptSubmission[];
  readonly unconsumedSteers?: readonly UiUnconsumedSteer[];
  readonly running?: boolean;
  readonly client: Partial<UiBackendClient>;
}): {
  container: HTMLDivElement;
  root: ReturnType<typeof createRoot>;
  store: ReturnType<typeof createOhbabyWebStore>;
  sessionView: UiSessionView;
} {
  const store = createOhbabyWebStore();
  const base = view([message("boundary"), ...(input.messages ?? [])]);
  const running = input.running !== false;
  const run: UiRun = {
    id: "run_side",
    sessionId: "side",
    status: running ? { kind: "running", runId: "run_side" } : { kind: "idle" },
    startedAt: "2026-11-20T00:00:00Z",
    updatedAt: "2026-11-20T00:00:00Z",
  };
  const sessionView: UiSessionView = {
    ...base,
    session: {
      ...base.session,
      ...(input.unconsumedSteers === undefined
        ? {}
        : { unconsumedSteers: input.unconsumedSteers }),
    },
    runs: [run],
    prompts: input.prompts ?? [],
    history: { hasMore: false },
  };
  store.setConnectionState("live");
  store.setSessionSync({
    status: "ready",
    scope: { sessionId: "side", runtimeEpoch: "e" },
    view: sessionView,
    attempts: 1,
  });
  store.setSessionControl({
    sessionId: "side",
    rootSessionId: "side",
    runtimeEpoch: "e",
    runId: running ? "run_side" : null,
    driver: "user",
  });
  const connection: SideChatConnection = {
    sideChatId: "side",
    store,
    client: input.client as UiBackendClient,
    draft: createSideChatDraft(),
    abortSession: () => Promise.resolve(),
    retryPermissions: () => undefined,
    retrySession: () => undefined,
    loadEarlierHistory: () => Promise.resolve(true),
    close: () => Promise.resolve(),
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <SideChatPage
        connection={connection}
        entry={{
          sideChatId: "side",
          title: "Side",
          boundaryMessageId: "boundary",
          workingDirectory: "/repo",
        }}
      />,
    );
  });
  return { container, root, store, sessionView };
}

const button = (
  container: HTMLElement,
  label: string,
): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`);

it("steers into this side chat's run and shows the server's deliveryPending message once, event before receipt", async () => {
  let settle!: (result: UiSteerQueuedPromptResult) => void;
  const steerQueuedPrompt = vi.fn(
    () =>
      new Promise<UiSteerQueuedPromptResult>((resolve) => {
        settle = resolve;
      }),
  );
  const answer: UiMessage = {
    id: "answer",
    role: "assistant",
    createdAt: "2026-11-20T00:00:02Z",
    runId: "run_side",
    parts: [{ type: "text", text: "working" }],
  };
  const { container, root, store, sessionView } = renderRunning({
    // Another session's queued prompt never shows here.
    prompts: [queued("q1"), queued("other", "main")],
    messages: [answer],
    client: { steerQueuedPrompt },
  });
  const queue = container.querySelector(".ohb-prompt-queue");
  expect(queue?.textContent).toContain("text q1");
  expect(queue?.textContent).not.toContain("text other");
  // The side chat has no queued edit; Steer and Delete stay.
  expect(button(container, "Edit prompt")).toBeNull();
  expect(button(container, "Delete prompt")).not.toBeNull();
  await act(async () => {
    button(container, "Steer queued prompt")?.click();
    await Promise.resolve();
  });
  expect(steerQueuedPrompt).toHaveBeenCalledWith(
    expect.objectContaining({ promptId: "q1", expectedRunId: "run_side" }),
  );
  const push = (revision: number, steer: UiMessage): void => {
    act(() => {
      store.setSessionSync({
        status: "ready",
        scope: { sessionId: "side", runtimeEpoch: "e" },
        view: {
          ...sessionView,
          version: { ...sessionView.version, sessionRevision: revision },
          session: {
            ...sessionView.session,
            messages: [...sessionView.session.messages, steer],
          },
          prompts: [{ ...queued("q1"), status: "steered" }],
        },
        attempts: 1,
      });
    });
  };
  const bubbles = (): NodeListOf<HTMLElement> =>
    container.querySelectorAll<HTMLElement>(
      '[data-message-id="message_q1"], [data-user-message-id="message_q1"]',
    );
  const pending = userMessage("message_q1", {
    // Accepted before the answer's time, yet kept at the live edge.
    createdAt: "2026-11-20T00:00:01Z",
    runId: "run_side",
    runtimeInputKind: "user-steer",
    deliveryPending: true,
    parts: [{ type: "text", text: "text q1" }],
  });
  const expectOnePendingBubble = (): void => {
    expect(bubbles()).toHaveLength(1);
    const bubble = bubbles()[0];
    expect(bubble.dataset.messageId).toBe("message_q1");
    expect(bubble.textContent).toContain("text q1");
    expect(bubble.querySelector("time")).toBeNull();
    expect(bubble.querySelector(".ohb-message-pending-label")).toBeNull();
    const order = [
      ...container.querySelectorAll<HTMLElement>("[data-message-id]"),
    ].map((node) => node.dataset.messageId);
    expect(order.indexOf("message_q1")).toBeGreaterThan(
      order.indexOf("answer"),
    );
  };

  // The server's session.changed lands first.
  push(2, pending);
  expectOnePendingBubble();
  expect(container.querySelector(".ohb-prompt-queue")).toBeNull();
  // Then the receipt: nothing is added.
  await act(async () => {
    settle({
      status: "steered",
      receipt: {
        promptId: "q1",
        userMessageId: "message_q1",
        inputId: "input_q1",
        acceptedTargetRunId: "run_side",
        acceptedAt: Date.parse("2026-11-20T00:00:01Z"),
        clientRequestId: "steer_1",
      },
    });
    await Promise.resolve();
  });
  expectOnePendingBubble();
  // The same snapshot again (reconnect or a second baseline): still one.
  push(3, pending);
  expectOnePendingBubble();
  // Delivered: the same row, now with its delivery time.
  push(4, {
    ...pending,
    createdAt: "2026-11-20T00:00:03Z",
    deliveryPending: false,
  });
  expect(bubbles()).toHaveLength(1);
  expect(bubbles()[0].querySelector("time")).not.toBeNull();
  act(() => {
    root.unmount();
  });
});

it("keeps a rejected Steer in the queue and shows no bubble", async () => {
  const steerQueuedPrompt = vi.fn(() =>
    Promise.resolve({
      status: "not-steered" as const,
      reason: "target-sealed" as const,
    }),
  );
  const { container, root } = renderRunning({
    prompts: [queued("q1")],
    client: { steerQueuedPrompt },
  });
  await act(async () => {
    button(container, "Steer queued prompt")?.click();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("Kept in queue · target-sealed");
  expect(
    container.querySelector('[data-user-message-id="message_q1"]'),
  ).toBeNull();
  act(() => {
    root.unmount();
  });
});

it("offers Resend for this side chat's unprocessed Steers only, never the copied ones", async () => {
  const resendSteerInput = vi.fn(() =>
    Promise.resolve({
      clientRequestId: "resend",
      promptId: "p2",
      sessionId: "side",
      userMessageId: "message_p2",
      status: "queued" as const,
      createdAt: promptAt,
    }),
  );
  const { container, root } = renderRunning({
    running: false,
    messages: [userMessage("own_steer", { runtimeInputKind: "user-steer" })],
    unconsumedSteers: [
      {
        inputId: "input_own",
        promptId: "p_own",
        messageId: "own_steer",
        text: "said own_steer",
        state: "unconsumed",
      },
      {
        inputId: "input_copied",
        promptId: "p_copied",
        messageId: "message_-copy_1_x",
        text: "main chat steer",
        state: "unconsumed",
      },
    ],
    client: { resendSteerInput },
  });
  const recovery = container.querySelector(".ohb-unsent-steer");
  expect(recovery?.textContent).toContain("1 input to review");
  expect(recovery?.textContent).toContain("Not processed");
  expect(recovery?.textContent).not.toContain("main chat steer");
  await act(async () => {
    button(container, "Resend steer 1")?.click();
    await Promise.resolve();
  });
  expect(resendSteerInput).toHaveBeenCalledWith(
    expect.objectContaining({ inputId: "input_own" }),
  );
  act(() => {
    root.unmount();
  });
});

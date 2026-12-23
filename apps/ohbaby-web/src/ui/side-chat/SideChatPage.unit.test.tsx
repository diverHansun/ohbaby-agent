// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  SESSION_OCCUPIED_MESSAGE,
  type UiBackendClient,
  type UiMessage,
  type UiPromptReceipt,
  type UiPromptSubmission,
  type UiRun,
  type UiSessionView,
  type UiSteerQueuedPromptResult,
  type UiUnconsumedSteer,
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
  sessionStorage.clear();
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
  connection: SideChatConnection;
  renderPage: (currentConnection?: SideChatConnection) => void;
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
  const renderPage = (currentConnection = connection): void => {
    act(() => {
      root.render(
        <SideChatPage
          connection={currentConnection}
          entry={{
            sideChatId: "side",
            title: "Side",
            boundaryMessageId: "boundary",
            workingDirectory: "/repo",
          }}
        />,
      );
    });
  };
  renderPage();
  return { container, root, store, sessionView, connection, renderPage };
}

const button = (
  container: HTMLElement,
  label: string,
): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`);

function composerInput(container: HTMLElement): HTMLTextAreaElement {
  const field = container.querySelector("textarea");
  if (!field) throw new Error("Missing side chat input");
  return field;
}

function typeDraft(container: HTMLElement, text: string): void {
  const field = composerInput(container);
  act(() => {
    Reflect.set(HTMLTextAreaElement.prototype, "value", text, field);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function clickButton(
  container: HTMLElement,
  label: string,
): Promise<void> {
  const target = button(container, label);
  if (!target) throw new Error(`Missing button ${label}`);
  await act(async () => {
    target.click();
    await Promise.resolve();
  });
}

async function pressKey(container: HTMLElement, key: string): Promise<void> {
  await act(async () => {
    composerInput(container).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
    await Promise.resolve();
  });
}

it("opens an image-only steer through the side chat binding and skips inherited messages", async () => {
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = (): string => "blob:side-image";
      static override revokeObjectURL = vi.fn();
    },
  );
  const photo = (id: string, createdAt: string): UiMessage =>
    userMessage(id, {
      createdAt,
      parts: [
        {
          type: "image",
          imageId: id + "-img",
          name: id + ".png",
          mimeType: "image/png",
        },
      ],
    });
  const readPromptImage = vi
    .fn<NonNullable<UiBackendClient["readPromptImage"]>>()
    .mockResolvedValue({ bytes: new Uint8Array([1]), mimeType: "image/png" });
  const { store, sessionView, container, root } = renderRunning({
    client: { readPromptImage },
  });
  try {
    await act(async () => {
      store.setSessionSync({
        status: "ready",
        attempts: 1,
        scope: { sessionId: "side", runtimeEpoch: "e" },
        view: {
          ...sessionView,
          session: {
            ...sessionView.session,
            messages: [
              photo("inherited", "2026-11-19T23:59:59Z"),
              message("boundary"),
              photo("sample", "2026-11-20T00:00:01Z"),
            ],
          },
        },
      });
      await Promise.resolve();
    });
    expect(readPromptImage.mock.calls.map((args) => args.slice(0, 3))).toEqual([
      ["side", "sample", "sample-img"],
    ]);
    await clickButton(container, "Open sample.png");
    expect(
      document.querySelector('[role="dialog"] img')?.getAttribute("src"),
    ).toBe("blob:side-image");
  } finally {
    act(() => {
      root.unmount();
    });
    vi.unstubAllGlobals();
  }
});

it.each(["save", "escape"] as const)(
  "edits a side chat queue item under its own lease and restores the previous draft on %s",
  async (action) => {
    const prompt = queued("edit_me");
    const lease = {
      prompt,
      editLeaseId: "side_lease",
      ownerClientId: "side_web",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const acquirePromptEditLease = vi
      .fn<UiBackendClient["acquirePromptEditLease"]>()
      .mockResolvedValue(lease);
    const renewPromptEditLease = vi
      .fn<UiBackendClient["renewPromptEditLease"]>()
      .mockResolvedValue(lease);
    const editQueuedPrompt = vi
      .fn<UiBackendClient["editQueuedPrompt"]>()
      .mockResolvedValue({ ...prompt, text: "edited queue item" });
    const releasePromptEditLease = vi
      .fn<UiBackendClient["releasePromptEditLease"]>()
      .mockResolvedValue(prompt);
    const submitPromptAccepted =
      vi.fn<UiBackendClient["submitPromptAccepted"]>();
    const { container, root, renderPage } = renderRunning({
      prompts: [prompt, queued("other")],
      client: {
        acquirePromptEditLease,
        renewPromptEditLease,
        editQueuedPrompt,
        releasePromptEditLease,
        submitPromptAccepted,
      },
    });
    try {
      typeDraft(container, "unsent side draft");
      await clickButton(container, `Edit prompt: ${prompt.text}`);
      expect(acquirePromptEditLease).toHaveBeenCalledTimes(1);
      expect(acquirePromptEditLease).toHaveBeenCalledWith({
        promptId: prompt.promptId,
      });
      expect(composerInput(container).value).toBe(prompt.text);
      typeDraft(container, "edited queue item");
      if (action === "save") {
        act(() => {
          root.render(null);
        });
        await act(async () => {
          renderPage();
          await Promise.resolve();
        });
        expect(renewPromptEditLease).toHaveBeenCalledWith({
          promptId: prompt.promptId,
          editLeaseId: "side_lease",
        });
        expect(composerInput(container).value).toBe("edited queue item");
        await clickButton(container, "Save queued prompt");
        expect(editQueuedPrompt).toHaveBeenCalledTimes(1);
        expect(editQueuedPrompt).toHaveBeenCalledWith({
          promptId: prompt.promptId,
          editLeaseId: "side_lease",
          text: "edited queue item",
        });
      } else {
        await pressKey(container, "Escape");
        expect(releasePromptEditLease).toHaveBeenCalledTimes(1);
        expect(releasePromptEditLease).toHaveBeenCalledWith({
          promptId: prompt.promptId,
          editLeaseId: "side_lease",
        });
        expect(editQueuedPrompt).not.toHaveBeenCalled();
      }
      expect(composerInput(container).value).toBe("unsent side draft");
      expect(button(container, "Save queued prompt")).toBeNull();
      expect(submitPromptAccepted).not.toHaveBeenCalled();
    } finally {
      act(() => {
        root.unmount();
      });
    }
  },
);

it.each(["queued", "retained"] as const)(
  "accepts a %s side chat image without a caption",
  async (status) => {
    const prompt = {
      ...queued("image", "side", status),
      imageNames: ["capture.png"],
      text: status === "queued" ? "caption" : "",
    };
    const lease = {
      prompt,
      editLeaseId: "lease",
      ownerClientId: "side",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const save = vi
      .fn<UiBackendClient["editQueuedPrompt"]>()
      .mockResolvedValue({ ...prompt, text: "" });
    const resubmit = vi
      .fn<UiBackendClient["resubmitRetainedPrompt"]>()
      .mockRejectedValueOnce(new Error("receipt lost"))
      .mockImplementation(({ operationId }) =>
        Promise.resolve({
          promptId: prompt.promptId,
          userMessageId: prompt.userMessageId,
          sessionId: "side",
          operationId,
          acceptedAt: Date.now(),
        }),
      );
    const { container, root, connection, renderPage } = renderRunning({
      prompts: [prompt],
      client: {
        acquirePromptEditLease: () => Promise.resolve(lease),
        editQueuedPrompt: save,
        resubmitRetainedPrompt: resubmit,
      },
    });
    try {
      typeDraft(container, "unfinished draft");
      await clickButton(container, "Edit prompt");
      if (status === "queued") {
        typeDraft(container, "");
        expect(button(container, "Save queued prompt")?.disabled).toBe(false);
        await clickButton(container, "Save queued prompt");
        expect(save).toHaveBeenCalledWith({
          promptId: prompt.promptId,
          editLeaseId: lease.editLeaseId,
          text: "",
        });
      } else {
        expect(button(container, "Send retained prompt")?.disabled).toBe(false);
        await clickButton(container, "Send retained prompt");
        act(() => {
          root.render(null);
        });
        renderPage({ ...connection, draft: createSideChatDraft() });
        expect(composerInput(container).readOnly).toBe(true);
        expect(button(container, "Retry retained send")?.disabled).toBe(false);
        await clickButton(container, "Retry retained send");
        expect(resubmit).toHaveBeenCalledTimes(2);
        expect(resubmit.mock.calls[0]?.[0]).toMatchObject({
          promptId: prompt.promptId,
          text: "",
        });
        expect(resubmit.mock.calls[1]).toEqual(resubmit.mock.calls[0]);
      }
      expect(composerInput(container).value).toBe("unfinished draft");
    } finally {
      act(() => {
        root.unmount();
      });
    }
  },
);

it.each(["editable", "saving", "retry"] as const)(
  "keeps an incoming quote in the correct draft while the edit is %s",
  async (phase) => {
    const prompt = queued(
      "quote",
      "side",
      phase === "retry" ? "retained" : "queued",
    );
    const lease = {
      prompt,
      editLeaseId: "lease",
      ownerClientId: "side",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    let finishSave!: (value: UiPromptSubmission) => void;
    const save = vi.fn<UiBackendClient["editQueuedPrompt"]>(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );
    const retry = vi
      .fn<UiBackendClient["resubmitRetainedPrompt"]>()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValue({
        promptId: prompt.promptId,
        userMessageId: prompt.userMessageId,
        sessionId: "side",
        operationId: "operation",
        acceptedAt: Date.now(),
      });
    const { container, root, connection, renderPage } = renderRunning({
      prompts: [prompt],
      client: {
        acquirePromptEditLease: () => Promise.resolve(lease),
        renewPromptEditLease: () => Promise.resolve(lease),
        editQueuedPrompt: save,
        resubmitRetainedPrompt: retry,
      },
    });
    try {
      typeDraft(container, "original draft");
      await clickButton(container, "Edit prompt");
      typeDraft(container, "edited item");
      if (phase === "saving")
        await clickButton(container, "Save queued prompt");
      if (phase === "retry")
        await clickButton(container, "Send retained prompt");
      act(() => {
        connection.draft.quote("from main chat");
      });
      if (phase === "editable") {
        expect(composerInput(container).value).toBe(
          "edited item\n\n> from main chat\n\n",
        );
        expect(sessionStorage.getItem("ohbaby:composer-lease:side")).toContain(
          "from main chat",
        );
        await clickButton(container, "Save queued prompt");
      } else {
        expect(composerInput(container).value).toBe("edited item");
      }
      if (phase === "retry") {
        act(() => {
          root.render(null);
        });
        renderPage({ ...connection, draft: createSideChatDraft() });
        await clickButton(container, "Retry retained send");
        expect(retry).toHaveBeenCalledTimes(2);
        expect(retry.mock.calls[1]).toEqual(retry.mock.calls[0]);
      } else {
        expect(save.mock.calls[0]?.[0].text).toBe(
          phase === "editable"
            ? "edited item\n\n> from main chat"
            : "edited item",
        );
        await act(async () => {
          finishSave(prompt);
          await Promise.resolve();
        });
      }
      expect(composerInput(container).value).toBe(
        phase === "editable"
          ? "original draft"
          : "original draft\n\n> from main chat\n\n",
      );
    } finally {
      act(() => {
        root.unmount();
      });
    }
  },
);

it("disables all side chat queue actions while disconnected and re-enables them with the draft intact", () => {
  const acquirePromptEditLease =
    vi.fn<UiBackendClient["acquirePromptEditLease"]>();
  const cancelQueuedPrompt = vi.fn<UiBackendClient["cancelQueuedPrompt"]>();
  const steerQueuedPrompt = vi.fn<UiBackendClient["steerQueuedPrompt"]>();
  const { store, container, root } = renderRunning({
    prompts: [queued("q")],
    client: { acquirePromptEditLease, cancelQueuedPrompt, steerQueuedPrompt },
  });
  const actions = ["Edit prompt", "Delete prompt", "Steer queued prompt"];
  try {
    typeDraft(container, "keep through reconnect");
    for (const label of actions)
      expect(button(container, label)?.disabled).toBe(false);
    act(() => {
      store.setConnectionState("disconnected");
    });
    for (const label of actions) {
      const target = button(container, label);
      expect(target === null || target.disabled).toBe(true);
      target?.click();
    }
    expect(acquirePromptEditLease).not.toHaveBeenCalled();
    expect(cancelQueuedPrompt).not.toHaveBeenCalled();
    expect(steerQueuedPrompt).not.toHaveBeenCalled();
    act(() => {
      store.setConnectionState("live");
    });
    for (const label of actions)
      expect(button(container, label)?.disabled).toBe(false);
    expect(composerInput(container).value).toBe("keep through reconnect");
  } finally {
    act(() => {
      root.unmount();
    });
  }
});

it("keeps a new side chat draft and suppresses duplicate sends and queue actions until admission completes", async () => {
  let accept!: (receipt: UiPromptReceipt) => void;
  const submitPromptAccepted = vi
    .fn<UiBackendClient["submitPromptAccepted"]>()
    .mockReturnValue(
      new Promise((resolve) => {
        accept = resolve;
      }),
    );
  const { container, root } = renderRunning({
    prompts: [queued("existing")],
    client: { submitPromptAccepted },
  });
  try {
    typeDraft(container, "queued while running");
    await clickButton(container, "Send message");
    expect(submitPromptAccepted).toHaveBeenCalledWith(
      "queued while running",
      expect.objectContaining({ sessionId: "side" }),
    );
    typeDraft(container, "next draft");
    const send = button(container, "Send message");
    expect(send?.getAttribute("aria-busy")).toBe("true");
    expect(send?.disabled).toBe(true);
    for (const label of [
      "Edit prompt",
      "Delete prompt",
      "Steer queued prompt",
    ]) {
      expect(button(container, label)?.disabled).toBe(true);
    }
    await pressKey(container, "Enter");
    expect(submitPromptAccepted).toHaveBeenCalledTimes(1);
    const requestId = submitPromptAccepted.mock.calls[0]?.[1]?.clientRequestId;
    if (!requestId)
      throw new Error("Side chat submission is missing a request ID");
    await act(async () => {
      accept({ ...queued("accepted"), clientRequestId: requestId });
      await Promise.resolve();
    });
    expect(button(container, "Send message")?.disabled).toBe(false);
    expect(button(container, "Edit prompt")?.disabled).toBe(false);
    expect(composerInput(container).value).toBe("next draft");
  } finally {
    act(() => {
      root.unmount();
    });
  }
});

it("preserves the side chat draft and appends a quote that arrived while its tab was hidden", () => {
  const submitPromptAccepted = vi.fn<UiBackendClient["submitPromptAccepted"]>();
  const { container, root, connection, renderPage } = renderRunning({
    client: { submitPromptAccepted },
  });
  try {
    typeDraft(container, "my question");
    act(() => {
      root.render(null);
    });
    connection.draft.quote("first line\nsecond line");
    renderPage();
    expect(composerInput(container).value).toBe(
      "my question\n\n> first line\n> second line\n\n",
    );
    expect(document.activeElement).toBe(composerInput(container));
    expect(submitPromptAccepted).not.toHaveBeenCalled();
  } finally {
    act(() => {
      root.unmount();
    });
  }
});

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

it("keeps the side chat's draft while another window runs it", async () => {
  const submitPromptAccepted = vi.fn<UiBackendClient["submitPromptAccepted"]>();
  const { container, root, store } = renderRunning({
    client: { submitPromptAccepted },
    prompts: [queued("q1")],
  });
  act(() => {
    store.setSessionOccupied("side", true);
  });
  expect(container.querySelector(".ohb-occupied-strip")?.textContent).toBe(
    SESSION_OCCUPIED_MESSAGE,
  );
  // Nothing typed in a running chat would offer Stop; it is not ours to stop.
  expect(button(container, "Stop")).toBeNull();
  expect(button(container, "Steer queued prompt")?.disabled).toBe(true);
  typeDraft(container, "later");
  await pressKey(container, "Enter");
  expect(composerInput(container).value).toBe("later");
  expect(submitPromptAccepted).not.toHaveBeenCalled();
  act(() => {
    store.setSessionOccupied("side", false);
  });
  expect(container.querySelector(".ohb-occupied-strip")).toBeNull();
  expect(composerInput(container).value).toBe("later");
  expect(button(container, "Send message")?.disabled).toBe(false);
  act(() => {
    root.unmount();
  });
});

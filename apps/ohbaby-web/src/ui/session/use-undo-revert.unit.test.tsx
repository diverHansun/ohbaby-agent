// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  UiBackendClient,
  UiMessage,
  UiPromptSubmission,
  UiRun,
} from "ohbaby-sdk";
import { ConversationStream } from "../conversation/ConversationStream.js";
import { useUndoRevert } from "./use-undo-revert.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const at = "2026-12-14T00:00:01Z";
let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
});

function prompt(id: string): UiPromptSubmission {
  return {
    promptId: `prompt-${id}`,
    clientRequestId: `client-${id}`,
    scopeKey: "scope",
    sessionId: "session",
    userMessageId: `user-${id}`,
    text: `question ${id}`,
    status: "succeeded",
    runId: id,
    createdAt: at,
    updatedAt: at,
    endedAt: at,
  };
}

function user(id: string): UiMessage {
  return {
    id: `user-${id}`,
    role: "user",
    createdAt: at,
    parts: [{ type: "text", text: `question ${id}` }],
  };
}

function answer(id: string, text = `answer ${id}`): UiMessage {
  return {
    id: `answer-${id}`,
    role: "assistant",
    runId: id,
    createdAt: at,
    status: "completed",
    parts: text === "" ? [] : [{ type: "text", text }],
  };
}

const conversation = [user("a"), answer("a"), user("b"), answer("b")];

interface State {
  readonly revision?: number;
  readonly runId?: string;
  readonly running?: boolean;
  readonly live?: boolean;
  readonly latestPromptId?: string;
  readonly sessionId?: string;
  readonly messages?: readonly UiMessage[];
  readonly runs?: readonly UiRun[];
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

interface Fixture {
  readonly checkUndoRewind: ReturnType<typeof vi.fn>;
  readonly undoRewind: ReturnType<typeof vi.fn>;
  readonly onNotice: ReturnType<typeof vi.fn>;
  readonly render: (state: State) => void;
}

function fixture(checks: readonly boolean[] = [true]): Fixture {
  const answers = [...checks];
  const checkUndoRewind = vi.fn(() =>
    Promise.resolve({ available: answers.shift() ?? checks.at(-1) ?? true }),
  );
  const undoRewind = vi.fn(() =>
    Promise.resolve({ sessionId: "session", revision: 9 }),
  );
  const onNotice = vi.fn();
  const client = { checkUndoRewind, undoRewind } as unknown as UiBackendClient;
  function Harness({ state }: { readonly state: State }): ReactElement {
    const undoRevert = useUndoRevert({
      client,
      sessionId: state.sessionId ?? "session",
      revision: state.revision,
      runId: state.runId,
      running: state.running ?? false,
      live: state.live ?? true,
      latestPromptId: state.latestPromptId ?? "prompt-b",
      onNotice,
    });
    return (
      <ConversationStream
        historyState="ready"
        historyHasMore={false}
        historyStale={false}
        onLoadHistory={() => Promise.resolve(false)}
        promptRows={[]}
        messages={state.messages ?? conversation}
        sessionId={state.sessionId ?? "session"}
        prompts={[prompt("a"), prompt("b")]}
        runs={state.runs}
        activeRun={undefined}
        isRunning={state.running ?? false}
        reasoningByMessageId={{}}
        commandNotices={null}
        onFork={() => Promise.resolve()}
        undoRevert={undoRevert}
      />
    );
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (state: State): void => {
    act(() => {
      root?.render(<Harness state={state} />);
    });
  };
  return { checkUndoRewind, undoRewind, onNotice, render };
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
}

function undoButtons(): HTMLButtonElement[] {
  return [
    ...document.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Undo revert"]',
    ),
  ];
}

function rowOf(button: HTMLElement): string | undefined {
  return button.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
}

const candidate = { revision: 4, runId: "b" } as const;

describe("Undo revert (rewind files W3, W6, W8)", () => {
  it("sits after Copy and Fork on the replacement answer, icon only", async () => {
    const f = fixture();
    f.render(candidate);
    await flush();
    const [button] = undoButtons();
    expect(undoButtons()).toHaveLength(1);
    expect(button.title).toBe("Undo revert");
    expect(button.textContent).toBe("");
    expect(rowOf(button)).toBe("answer-b");
    const order = [
      ...document.querySelectorAll<HTMLElement>(
        '[data-message-id="answer-b"] .ohb-message-action > *',
      ),
    ].map((node) =>
      node.tagName === "TIME" ? "time" : node.getAttribute("aria-label"),
    );
    expect(order).toEqual([
      "Copy answer",
      "Fork from here",
      "Undo revert",
      "time",
    ]);
  });

  it("checks only once idle and live, then keeps its place while a later run is disabled", async () => {
    const f = fixture();
    f.render({ ...candidate, running: true });
    await flush();
    expect(f.checkUndoRewind).not.toHaveBeenCalled();
    f.render({ ...candidate, live: false });
    await flush();
    expect(f.checkUndoRewind).not.toHaveBeenCalled();
    f.render(candidate);
    await flush();
    expect(f.checkUndoRewind).toHaveBeenCalledWith({
      sessionId: "session",
      revision: 4,
    });
    f.render({ ...candidate, running: true });
    await flush();
    const [button] = undoButtons();
    expect(button.disabled).toBe(true);
    expect(rowOf(button)).toBe("answer-b");
    expect(f.checkUndoRewind).toHaveBeenCalledTimes(1);
    // The run ends: the files are checked again.
    f.render(candidate);
    await flush();
    expect(f.checkUndoRewind).toHaveBeenCalledTimes(2);
    expect(undoButtons()[0].disabled).toBe(false);
  });

  it("hides on a failed check and shows again when focus finds the files back (W8)", async () => {
    const f = fixture([false, true]);
    f.render(candidate);
    await flush();
    expect(undoButtons()).toHaveLength(0);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await flush();
    expect(undoButtons()).toHaveLength(1);
  });

  it("asks once for focus and visibility together, and never on its own", async () => {
    const f = fixture();
    f.render(candidate);
    await flush();
    const pending = deferred<{ available: boolean }>();
    f.checkUndoRewind.mockImplementationOnce(() => pending.promise);
    act(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(f.checkUndoRewind).toHaveBeenCalledTimes(2);
    pending.resolve({ available: true });
    await flush();
    // Re-rendering for streaming or list refresh does not check.
    f.render({ ...candidate, messages: [...conversation] });
    await flush();
    expect(f.checkUndoRewind).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["the candidate changed", { revision: 5 }],
    ["a new message was accepted", { latestPromptId: "prompt-c" }],
    ["the chat changed", { sessionId: "other" }],
  ])("drops a late check when %s (W8)", async (_name, patch) => {
    const f = fixture();
    const pending = deferred<{ available: boolean }>();
    f.checkUndoRewind.mockImplementationOnce(() => pending.promise);
    f.render(candidate);
    f.checkUndoRewind.mockImplementation(() =>
      Promise.resolve({ available: false }),
    );
    f.render({ ...candidate, ...patch });
    pending.resolve({ available: true });
    await flush();
    expect(undoButtons()).toHaveLength(0);
  });

  it("goes once the backend clears the candidate", async () => {
    const f = fixture();
    f.render(candidate);
    await flush();
    expect(undoButtons()).toHaveLength(1);
    f.render({ runId: "b" });
    expect(undoButtons()).toHaveLength(0);
  });

  it("undoes in one click, disabled while it runs", async () => {
    const f = fixture();
    f.render(candidate);
    await flush();
    const pending = deferred<{ sessionId: string; revision: number }>();
    f.undoRewind.mockImplementationOnce(() => pending.promise);
    act(() => {
      undoButtons()[0].click();
    });
    expect(f.undoRewind).toHaveBeenCalledWith({
      sessionId: "session",
      revision: 4,
    });
    expect(undoButtons()[0].disabled).toBe(true);
    expect(undoButtons()[0].getAttribute("aria-busy")).toBe("true");
    act(() => {
      undoButtons()[0].click();
    });
    expect(f.undoRewind).toHaveBeenCalledTimes(1);
    pending.resolve({ sessionId: "session", revision: 5 });
    await flush();
    expect(f.onNotice).not.toHaveBeenCalled();
  });

  it.each([
    [
      "REWIND_FILES_CONFLICT",
      "Could not write a.ts",
      "Files changed after the rewind, so it can't be undone right now.",
    ],
    // A hand edit: putting the file back brings Undo back (W8).
    [
      "REWIND_UNDO_EXPIRED",
      "Files changed or a backup is unavailable.",
      "Files changed after the rewind, so it can't be undone right now.",
    ],
    [
      "REWIND_UNDO_EXPIRED",
      "Rewind changed.",
      "This rewind can no longer be undone.",
    ],
    ["REWIND_FILES_FAILED", "Could not write a.ts", "Could not write a.ts"],
  ])(
    "hides on %s (%s) and says why, without overwriting",
    async (code, message, notice) => {
      const f = fixture();
      f.render(candidate);
      await flush();
      f.undoRewind.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error(message), { code })),
      );
      act(() => {
        undoButtons()[0].click();
      });
      await flush();
      expect(undoButtons()).toHaveLength(0);
      expect(f.onNotice).toHaveBeenCalledWith(notice);
      expect(f.undoRewind).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the icon when the chat is only busy", async () => {
    const f = fixture();
    f.render(candidate);
    await flush();
    f.undoRewind.mockImplementationOnce(() =>
      Promise.reject(
        Object.assign(new Error("busy"), { code: "SESSION_RUNNING" }),
      ),
    );
    act(() => {
      undoButtons()[0].click();
    });
    await flush();
    expect(undoButtons()).toHaveLength(1);
    expect(f.onNotice).toHaveBeenCalledTimes(1);
  });

  it("keeps an icon hidden by a failed Undo when an older check says yes late", async () => {
    const f = fixture();
    f.render(candidate);
    await flush();
    const pending = deferred<{ available: boolean }>();
    f.checkUndoRewind.mockImplementationOnce(() => pending.promise);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    f.undoRewind.mockImplementationOnce(() =>
      Promise.reject(
        Object.assign(new Error("changed"), { code: "REWIND_FILES_CONFLICT" }),
      ),
    );
    act(() => {
      undoButtons()[0].click();
    });
    await flush();
    expect(undoButtons()).toHaveLength(0);
    pending.resolve({ available: true });
    await flush();
    expect(undoButtons()).toHaveLength(0);
  });

  it("ignores a check from before a run and checks again when it ends (W3)", async () => {
    const f = fixture();
    const pending = deferred<{ available: boolean }>();
    f.checkUndoRewind.mockImplementationOnce(() => pending.promise);
    f.render(candidate);
    f.render({ ...candidate, running: true });
    f.checkUndoRewind.mockImplementation(() =>
      Promise.resolve({ available: false }),
    );
    f.render(candidate);
    // The first check is still out; it must not hold back this one.
    expect(f.checkUndoRewind).toHaveBeenCalledTimes(2);
    await flush();
    pending.resolve({ available: true });
    await flush();
    expect(undoButtons()).toHaveLength(0);
  });

  it("keeps another chat's icon when a late Undo fails (W8)", async () => {
    const f = fixture();
    f.render(candidate);
    await flush();
    const pending = deferred<{ sessionId: string; revision: number }>();
    f.undoRewind.mockImplementationOnce(() => pending.promise);
    act(() => {
      undoButtons()[0].click();
    });
    f.render({ ...candidate, sessionId: "other" });
    await flush();
    expect(undoButtons()).toHaveLength(1);
    pending.reject(
      Object.assign(new Error("changed"), { code: "REWIND_FILES_CONFLICT" }),
    );
    await flush();
    expect(undoButtons()).toHaveLength(1);
    expect(undoButtons()[0].disabled).toBe(false);
    expect(f.onNotice).not.toHaveBeenCalled();
  });

  it("sits on the end row of a stopped turn without an answer (W6)", async () => {
    const f = fixture();
    f.render({
      ...candidate,
      messages: [user("a"), answer("a"), user("b"), answer("b", "")],
    });
    await flush();
    expect(undoButtons()).toHaveLength(1);
    expect(rowOf(undoButtons()[0])).toBe("answer-b");
    expect(
      undoButtons()[0].closest(".ohb-message-actions")?.className,
    ).toContain("is-persistent");
  });

  it("sits at the bottom when no turn holds it", async () => {
    const f = fixture();
    f.render({ revision: 4, messages: [] });
    await flush();
    expect(undoButtons()).toHaveLength(1);
    expect(rowOf(undoButtons()[0])).toBeUndefined();
  });
});

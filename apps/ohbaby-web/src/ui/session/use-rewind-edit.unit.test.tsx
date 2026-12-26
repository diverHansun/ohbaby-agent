// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  UiBackendClient,
  UiMessage,
  UiPreviewRewindResult,
  UiPromptSubmission,
  UiRewindSessionResult,
} from "ohbaby-sdk";
import { ConversationStream } from "../conversation/ConversationStream.js";
import { useRewindEdit } from "./use-rewind-edit.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const at = "2026-12-14T00:00:01Z";
const planHash = "b".repeat(64);
let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
});

function prompt(id: string, text = `question ${id}`): UiPromptSubmission {
  return {
    promptId: `prompt-${id}`,
    clientRequestId: `client-${id}`,
    scopeKey: "scope",
    sessionId: "session",
    userMessageId: `user-${id}`,
    text,
    status: "succeeded",
    runId: id,
    createdAt: at,
    updatedAt: at,
    endedAt: at,
  };
}

const messages: readonly UiMessage[] = [
  {
    id: "user-a",
    role: "user",
    createdAt: at,
    parts: [{ type: "text", text: "question a" }],
  },
  {
    id: "answer-a",
    role: "assistant",
    runId: "a",
    createdAt: at,
    status: "completed",
    parts: [{ type: "text", text: "answer a" }],
  },
];

function preview(
  patch: Partial<UiPreviewRewindResult> = {},
): UiPreviewRewindResult {
  return {
    changedFileCount: 0,
    planHash,
    conflicts: [],
    unavailable: [],
    ...patch,
  };
}

function conflictError(code: string): Error {
  return Object.assign(new Error(code), { code, status: 409 });
}

interface Fixture {
  readonly prepareSend: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  readonly previewRewind: ReturnType<typeof vi.fn>;
  readonly rewindSession: ReturnType<typeof vi.fn>;
  readonly onRewound: ReturnType<typeof vi.fn>;
  readonly render: (patch?: {
    readonly sessionId?: string;
    readonly running?: boolean;
    readonly messages?: readonly UiMessage[];
  }) => void;
}

function fixture(
  previews: readonly (UiPreviewRewindResult | Error)[],
  rewinds: readonly (UiRewindSessionResult | Error)[] = [
    { sessionId: "session", restoredText: "question a" },
  ],
): Fixture {
  const prepareSend = vi.fn(() => Promise.resolve(true));
  const previewQueue = [...previews];
  const rewindQueue = [...rewinds];
  // The last answer repeats once the queue runs out.
  const previewRewind = vi.fn(() => {
    const next = previewQueue.shift() ?? previews[previews.length - 1];
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  const rewindSession = vi.fn(() => {
    const next = rewindQueue.shift() ?? rewinds[rewinds.length - 1];
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  const onRewound = vi.fn();
  const client = { previewRewind, rewindSession } as unknown as UiBackendClient;
  function Harness(props: {
    readonly sessionId: string;
    readonly running: boolean;
    readonly messages: readonly UiMessage[];
  }): ReactElement {
    const edit = useRewindEdit({
      client,
      prepareSend,
      sessionId: props.sessionId,
      workingDirectory: "/work",
      running: props.running,
      onRewound,
    });
    return (
      <>
        <ConversationStream
          historyState="ready"
          historyHasMore={false}
          historyStale={false}
          onLoadHistory={() => Promise.resolve(false)}
          promptRows={[]}
          messages={props.messages}
          sessionId={props.sessionId}
          prompts={[prompt("a")]}
          activeRun={undefined}
          isRunning={props.running}
          reasoningByMessageId={{}}
          commandNotices={null}
          edit={{ stateHints: [], send: edit.send }}
        />
        {edit.dialog}
      </>
    );
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render: Fixture["render"] = (patch = {}) => {
    act(() => {
      root?.render(
        <Harness
          sessionId={patch.sessionId ?? "session"}
          running={patch.running ?? false}
          messages={patch.messages ?? messages}
        />,
      );
    });
  };
  render();
  return { prepareSend, previewRewind, rewindSession, onRewound, render };
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
}

function textarea(): HTMLTextAreaElement {
  const element = document.querySelector<HTMLTextAreaElement>(
    "form[aria-label='Edit message'] textarea",
  );
  if (!element) throw new Error("editor missing");
  return element;
}

function openEditor(text = "question blue"): void {
  act(() => {
    document.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click();
  });
  act(() => {
    const element = textarea();
    Reflect.set(
      Object.getPrototypeOf(element) as object,
      "value",
      text,
      element,
    );
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressEnter(): Promise<void> {
  act(() => {
    textarea().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  });
  await flush();
}

async function clickSend(): Promise<void> {
  act(() => {
    [
      ...document.querySelectorAll<HTMLButtonElement>(
        "form[aria-label='Edit message'] button",
      ),
    ]
      .find((button) => button.textContent === "Send")
      ?.click();
  });
  await flush();
}

function dialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="alertdialog"]');
}

function checkbox(): HTMLInputElement {
  const element = dialog()?.querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  );
  if (!element) throw new Error("checkbox missing");
  return element;
}

async function clickDialog(label: string): Promise<void> {
  act(() => {
    [...(dialog()?.querySelectorAll("button") ?? [])]
      .find((button) => button.textContent === label)
      ?.click();
  });
  await flush();
}

describe("Edit Send with a file preview (rewind files W1–W6)", () => {
  it.each([
    ["Enter", pressEnter],
    ["Send", clickSend],
  ])(
    "%s previews once and resends at once when no file changed (W1)",
    async (_name, submit) => {
      const f = fixture([preview()]);
      openEditor();
      await submit();
      expect(f.previewRewind).toHaveBeenCalledWith({
        sessionId: "session",
        promptId: "prompt-a",
      });
      expect(dialog()).toBeNull();
      expect(f.rewindSession).toHaveBeenCalledWith({
        sessionId: "session",
        promptId: "prompt-a",
        text: "question blue",
      });
      expect(f.onRewound).toHaveBeenCalledWith(
        expect.anything(),
        { skill: null, text: "question blue" },
        false,
      );
      expect(document.querySelector("form[aria-label='Edit message']")).toBe(
        null,
      );
    },
  );

  it("keeps the draft and files if a choice fails while confirming a rewind", async () => {
    const f = fixture([preview({ changedFileCount: 1 })]);
    openEditor();
    await pressEnter();
    act(() => {
      checkbox().click();
    });
    f.prepareSend.mockRejectedValueOnce(new Error("selection failed"));
    await clickDialog("Confirm");
    expect(f.rewindSession).not.toHaveBeenCalled();
    expect(textarea().value).toBe("question blue");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "selection failed",
    );
  });

  it("resends a remote-only edit without offering file restoration and reports the final write status", async () => {
    const f = fixture(
      [preview({ remoteWrites: { retained: 1, pending: 0 } })],
      [
        {
          sessionId: "session",
          restoredText: "question a",
          remoteWrites: { retained: 1, pending: 1 },
        },
      ],
    );
    openEditor();
    await pressEnter();
    expect(dialog()).toBeNull();
    expect(f.rewindSession).toHaveBeenCalledWith({
      sessionId: "session",
      promptId: "prompt-a",
      text: "question blue",
    });
    expect(
      document.querySelector(".ohb-notice-stack [role=status]")?.textContent,
    ).toContain("Remote changes are kept. One remote write is unconfirmed.");
    f.render({ sessionId: "another" });
    expect(document.querySelector(".ohb-notice-stack")).toBeNull();
  });

  it("labels mixed changes as local in the optional restore choice", async () => {
    fixture([
      preview({
        changedFileCount: 1,
        remoteWrites: { retained: 1, pending: 2 },
      }),
    ]);
    openEditor();
    await pressEnter();
    expect(dialog()?.textContent).toContain("1 local file changed");
    expect(dialog()?.textContent).toContain("Rewind local files");
    expect(dialog()?.textContent).toContain("2 remote writes are unconfirmed.");
    expect(checkbox().checked).toBe(false);
    await clickDialog("Confirm");
  });

  it("stays in the editor with the draft when the preview fails (W1)", async () => {
    const f = fixture([new Error("offline")]);
    openEditor();
    await pressEnter();
    expect(f.rewindSession).not.toHaveBeenCalled();
    expect(textarea().value).toBe("question blue");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "offline",
    );
    expect(document.activeElement).toBe(textarea());
  });

  it.each([
    [1, "1 file changed"],
    [2, "2 files changed"],
  ])(
    "shows only the count, unchecked, and rewinds the conversation only (W2, %i)",
    async (count, label) => {
      const f = fixture([
        preview({
          changedFileCount: count,
          // Counted already; never added on top of the total.
          conflicts: [{ path: "/work/a.ts", reason: "modified" }],
        }),
      ]);
      openEditor();
      await pressEnter();
      expect(dialog()?.querySelector("h2")?.textContent).toBe(
        "Rewind conversation",
      );
      expect(dialog()?.textContent).toContain(label);
      expect(dialog()?.textContent).not.toContain("a.ts");
      expect(checkbox().checked).toBe(false);
      await clickDialog("Confirm");
      expect(f.rewindSession).toHaveBeenCalledTimes(1);
      expect(f.rewindSession).toHaveBeenCalledWith({
        sessionId: "session",
        promptId: "prompt-a",
        text: "question blue",
      });
      expect(f.onRewound.mock.calls[0]?.[2]).toBe(false);
      expect(dialog()).toBeNull();
    },
  );

  it("sends restore with the plan hash once Rewind files is checked (W3)", async () => {
    const f = fixture([preview({ changedFileCount: 1 })]);
    openEditor();
    await clickSend();
    act(() => {
      checkbox().click();
    });
    await clickDialog("Confirm");
    expect(f.rewindSession).toHaveBeenCalledWith({
      sessionId: "session",
      promptId: "prompt-a",
      text: "question blue",
      files: "restore",
      planHash,
    });
    expect(f.onRewound.mock.calls[0]?.[2]).toBe(true);
  });

  it("keeps the draft and focus on Cancel or Esc, and reopens unchecked (W5)", async () => {
    const f = fixture([preview({ changedFileCount: 2 })]);
    openEditor();
    await pressEnter();
    act(() => {
      checkbox().click();
    });
    await clickDialog("Cancel");
    expect(dialog()).toBeNull();
    expect(textarea().value).toBe("question blue");
    expect(document.activeElement).toBe(textarea());
    await pressEnter();
    expect(checkbox().checked).toBe(false);
    act(() => {
      dialog()?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await flush();
    expect(dialog()).toBeNull();
    expect(textarea().value).toBe("question blue");
    expect(f.rewindSession).not.toHaveBeenCalled();
  });

  it("lists affected files once checked and overwrites on request", async () => {
    const f = fixture([
      preview({
        changedFileCount: 3,
        conflicts: [{ path: "/work/src/button.css", reason: "modified" }],
        unavailable: [{ path: "/elsewhere/logo.png", reason: "backup-lost" }],
      }),
    ]);
    openEditor();
    await pressEnter();
    expect(dialog()?.querySelector("ul")).toBeNull();
    act(() => {
      checkbox().click();
    });
    const rows = [...(dialog()?.querySelectorAll("li") ?? [])].map(
      (row) => row.textContent,
    );
    expect(rows).toEqual([
      "src/button.cssmodified",
      "/elsewhere/logo.pngbackup lost",
    ]);
    await clickDialog("Overwrite anyway");
    expect(f.rewindSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ files: "force", planHash }),
    );
  });

  it("keeps the files when the user picks the conversation only", async () => {
    const g = fixture([
      preview({
        changedFileCount: 1,
        conflicts: [{ path: "/work/a.ts", reason: "outside-workspace" }],
      }),
    ]);
    openEditor();
    await pressEnter();
    act(() => {
      checkbox().click();
    });
    await clickDialog("Rewind conversation only");
    expect(g.rewindSession).toHaveBeenCalledWith({
      sessionId: "session",
      promptId: "prompt-a",
      text: "question blue",
    });
  });

  it("previews again on a file conflict and asks anew, unchecked (W6)", async () => {
    const f = fixture(
      [preview({ changedFileCount: 1 }), preview({ changedFileCount: 2 })],
      [
        conflictError("REWIND_FILES_CONFLICT"),
        { sessionId: "session", restoredText: "question a" },
      ],
    );
    f.render({ running: true });
    openEditor();
    await pressEnter();
    act(() => {
      checkbox().click();
    });
    await clickDialog("Confirm");
    expect(f.previewRewind).toHaveBeenCalledTimes(2);
    expect(dialog()?.textContent).toContain("2 files changed");
    expect(dialog()?.textContent).toContain("The running task was stopped.");
    expect(checkbox().checked).toBe(false);
    expect(textarea().value).toBe("question blue");
    await clickDialog("Confirm");
    expect(f.rewindSession).toHaveBeenCalledTimes(2);
    expect(f.rewindSession).toHaveBeenLastCalledWith({
      sessionId: "session",
      promptId: "prompt-a",
      text: "question blue",
    });
  });

  it.each(["SESSION_RUNNING", "REWIND_BEFORE_COMPACTION"])(
    "shows %s as is without the overwrite flow (W6)",
    async (code) => {
      const f = fixture(
        [preview({ changedFileCount: 1 })],
        [conflictError(code)],
      );
      openEditor();
      await pressEnter();
      act(() => {
        checkbox().click();
      });
      await clickDialog("Confirm");
      expect(f.previewRewind).toHaveBeenCalledTimes(1);
      expect(dialog()).toBeNull();
      expect(textarea().value).toBe("question blue");
      expect(document.querySelector('[role="alert"]')).not.toBeNull();
    },
  );

  it("keeps the editor open when files fail to restore (W6)", async () => {
    fixture(
      [preview({ changedFileCount: 1 })],
      [
        Object.assign(new Error("Could not restore a.ts"), {
          code: "REWIND_FILES_FAILED",
          status: 500,
        }),
      ],
    );
    openEditor();
    await pressEnter();
    act(() => {
      checkbox().click();
    });
    await clickDialog("Confirm");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not restore a.ts",
    );
    expect(textarea().value).toBe("question blue");
  });

  it("sends an empty caption for an image-only message (W4)", async () => {
    const f = fixture([preview({ changedFileCount: 1 })]);
    f.render({
      messages: [
        {
          ...messages[0],
          parts: [
            {
              type: "image",
              name: "shot.png",
              mimeType: "image/png",
              imageId: "image-a",
            },
          ],
        },
        messages[1],
      ],
    });
    openEditor("");
    await pressEnter();
    act(() => {
      checkbox().click();
    });
    await clickDialog("Confirm");
    expect(f.rewindSession).toHaveBeenCalledWith({
      sessionId: "session",
      promptId: "prompt-a",
      text: "",
      files: "restore",
      planHash,
    });
  });

  it("reports a resend error even when the rewound chat closed the editor first (W6)", async () => {
    let resolve: (value: UiRewindSessionResult) => void = () => undefined;
    const f = fixture([preview()]);
    f.rewindSession.mockImplementationOnce(
      () =>
        new Promise<UiRewindSessionResult>((done) => {
          resolve = done;
        }),
    );
    openEditor();
    await pressEnter();
    // `session.updated` lands before the rewind answers: the message is gone.
    f.render({ messages: [] });
    expect(document.querySelector("form[aria-label='Edit message']")).toBe(
      null,
    );
    const result = {
      sessionId: "session",
      restoredText: "question a",
      sendError: { code: "PROMPT_REJECTED", message: "rejected" },
    };
    resolve(result);
    await flush();
    expect(f.onRewound).toHaveBeenCalledWith(
      result,
      { skill: null, text: "question blue" },
      false,
    );
  });

  it("drops a committed rewind once another chat is open", async () => {
    let resolve: (value: UiRewindSessionResult) => void = () => undefined;
    const f = fixture([preview()]);
    f.rewindSession.mockImplementationOnce(
      () =>
        new Promise<UiRewindSessionResult>((done) => {
          resolve = done;
        }),
    );
    openEditor();
    await pressEnter();
    f.render({ sessionId: "other" });
    resolve({ sessionId: "session", restoredText: "question a" });
    await flush();
    expect(f.onRewound).not.toHaveBeenCalled();
  });

  it("drops a preview that lands after the chat changed", async () => {
    let resolve: (value: UiPreviewRewindResult) => void = () => undefined;
    const f = fixture([preview()]);
    f.previewRewind.mockImplementationOnce(
      () =>
        new Promise<UiPreviewRewindResult>((done) => {
          resolve = done;
        }),
    );
    openEditor();
    await pressEnter();
    f.render({ sessionId: "other" });
    resolve(preview({ changedFileCount: 1 }));
    await flush();
    expect(dialog()).toBeNull();
    expect(f.rewindSession).not.toHaveBeenCalled();
  });
});

// @vitest-environment jsdom
import type { UiSnapshot } from "ohbaby-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { createMockRewind } from "./mock-rewind.js";
import { skillMessages, skillPrompts } from "./mock-skill-messages.js";

const planHash = "0".repeat(64);

afterEach(() => {
  history.replaceState(null, "", "/");
});

function mock(search: string): {
  readonly rewind: ReturnType<typeof createMockRewind>;
  readonly read: () => UiSnapshot;
} {
  history.replaceState(null, "", `/?mock=skill-messages${search}`);
  let snapshot: UiSnapshot = {
    activeSessionId: "s",
    sessions: [
      {
        id: "s",
        title: "Skill",
        createdAt: "0",
        updatedAt: "0",
        messages: skillMessages(),
      },
    ],
    prompts: skillPrompts("s"),
    runs: [],
    permissions: [],
    status: { kind: "idle" },
  } as unknown as UiSnapshot;
  const rewind = createMockRewind({
    read: () => snapshot,
    install: (next) => {
      snapshot = next;
    },
    wait: () => Promise.resolve(),
  });
  return { rewind, read: () => snapshot };
}

describe("mock rewind (rewind files 02 Stage 3 step 6)", () => {
  it("previews, rewinds with files and undoes back to the original turns", async () => {
    const { rewind, read } = mock("&rewindFiles=2");
    const original = read().sessions[0]?.messages.map((m) => m.id);
    expect(
      await rewind.previewRewind({ sessionId: "s", promptId: "prompt_sk_u2" }),
    ).toMatchObject({ changedFileCount: 2, conflicts: [], unavailable: [] });
    const result = await rewind.rewindSession({
      sessionId: "s",
      promptId: "prompt_sk_u2",
      text: "blue",
      files: "restore",
      planHash,
    });
    const session = read().sessions[0];
    expect(result.undoRewindRevision).toBe(1);
    expect(session.undoRewindRevision).toBe(1);
    expect(session.undoRewindRunId).toBe("mock_rewind_run_1");
    expect(session.messages.map((m) => m.id)).toEqual([
      "sk_u1",
      "sk_a1",
      "mock_rewind_run_1_user",
      "mock_rewind_run_1_answer",
    ]);
    expect(
      await rewind.checkUndoRewind({ sessionId: "s", revision: 1 }),
    ).toEqual({ available: true });
    await rewind.undoRewind({ sessionId: "s", revision: 1 });
    expect(read().sessions[0]?.messages.map((m) => m.id)).toEqual(original);
    expect(read().sessions[0]?.undoRewindRevision).toBeUndefined();
    expect(read().sessions[0]?.rewindRevision).toBe(2);
  });

  it("offers no Undo after a conversation-only rewind", async () => {
    const { rewind, read } = mock("&rewindFiles=1");
    await rewind.rewindSession({
      sessionId: "s",
      promptId: "prompt_sk_u2",
      text: "blue",
    });
    expect(read().sessions[0]?.undoRewindRevision).toBeUndefined();
  });

  it("refuses a plain restore over conflicts and a stale Undo", async () => {
    const { rewind } = mock("&rewindFiles=2&rewindConflict=1&undoStale=1");
    await expect(
      rewind.rewindSession({
        sessionId: "s",
        promptId: "prompt_sk_u2",
        text: "blue",
        files: "restore",
        planHash,
      }),
    ).rejects.toMatchObject({ code: "REWIND_FILES_CONFLICT" });
    const forced = await rewind.rewindSession({
      sessionId: "s",
      promptId: "prompt_sk_u2",
      text: "blue",
      files: "force",
      planHash,
    });
    expect(forced.files?.skipped).toHaveLength(1);
    expect(
      await rewind.checkUndoRewind({ sessionId: "s", revision: 1 }),
    ).toEqual({ available: false });
    await expect(
      rewind.undoRewind({ sessionId: "s", revision: 1 }),
    ).rejects.toMatchObject({ code: "REWIND_UNDO_EXPIRED" });
  });
});

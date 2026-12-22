import { render as renderInk } from "ink-testing-library";
import type { UiPromptSubmission, UiPreviewRewindResult } from "ohbaby-sdk";
import { act, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RewindPanel } from "./RewindPanel.js";

const flag = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const previous = flag.IS_REACT_ACT_ENVIRONMENT;
beforeEach(() => {
  flag.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  flag.IS_REACT_ACT_ENVIRONMENT = previous;
});

function render(tree: ReactElement): ReturnType<typeof renderInk> {
  let app!: ReturnType<typeof renderInk>;
  act(() => {
    app = renderInk(tree);
  });
  return {
    ...app,
    unmount: (): void => {
      act(() => {
        app.unmount();
      });
    },
  };
}

function prompt(promptId: string): UiPromptSubmission {
  return {
    promptId,
    clientRequestId: `client-${promptId}`,
    scopeKey: "scope",
    sessionId: "session",
    userMessageId: `user-${promptId}`,
    text: promptId,
    status: "succeeded",
    createdAt: "2026-11-11T00:00:00.000Z",
    updatedAt: "2026-11-11T00:00:00.000Z",
  };
}

async function press(
  app: ReturnType<typeof render>,
  input: string,
): Promise<void> {
  await act(async () => {
    app.stdin.write(input);
    await new Promise((resolve) =>
      setTimeout(resolve, input === "\u001B" ? 35 : 20),
    );
  });
}

describe("RewindPanel", () => {
  const changed: UiPreviewRewindResult = {
    changedFileCount: 2,
    planHash: "initial",
    conflicts: [{ path: "outside.txt", reason: "outside-workspace" }],
    unavailable: [{ path: "missing.txt", reason: "backup-lost" }],
  };
  const onConfirm = vi.fn<() => Promise<void>>();
  const onPreview = vi.fn<() => Promise<UiPreviewRewindResult | undefined>>();
  const onClose = vi.fn();
  const panel = (
    prompts: readonly UiPromptSubmission[],
    active = true,
    running = false,
  ): ReactElement => (
    <RewindPanel
      prompts={prompts}
      active={active}
      running={running}
      confirmation={(turns) => `Rewind ${String(turns)}`}
      onConfirm={onConfirm}
      onPreview={onPreview}
      onClose={onClose}
    />
  );
  beforeEach(() => {
    onConfirm.mockReset().mockResolvedValue(undefined);
    onPreview.mockReset().mockResolvedValue(undefined);
    onClose.mockClear();
  });

  it("keeps the chosen prompt when a newer row appears before confirming", async () => {
    const app = render(panel([prompt("second"), prompt("first")]));
    await press(app, "\r");
    expect(app.lastFrame()).toContain("Rewind 1");
    // A queued prompt starts running: it lands on top of the list.
    await act(async () => {
      app.rerender(panel([prompt("third"), prompt("second"), prompt("first")]));
      await Promise.resolve();
    });
    expect(app.lastFrame()).toContain("Rewind 2");
    await press(app, "\r");
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onPreview).toHaveBeenCalledWith("second");
    expect(onConfirm).toHaveBeenCalledWith("second", undefined);
    app.unmount();
  });

  it("keeps remote changes without a file prompt and distinguishes pending writes", async () => {
    onPreview.mockResolvedValueOnce({
      changedFileCount: 0,
      conflicts: [],
      unavailable: [],
      planHash: "none",
      remoteWrites: { retained: 1, pending: 1 },
    });
    const app = render(panel([prompt("only")]));
    await press(app, "\r");
    expect(app.lastFrame()).toContain("Remote changes are kept.");
    expect(app.lastFrame()).toContain("One remote write is unconfirmed.");
    await press(app, "\r");
    expect(onConfirm).toHaveBeenCalledWith("only", undefined);
    app.unmount();
  });

  it("offers local-only restore and overwrite for mixed turns", async () => {
    onPreview.mockResolvedValueOnce({
      ...changed,
      remoteWrites: { retained: 2, pending: 0 },
    });
    const app = render(panel([prompt("only")]));
    await press(app, "\r");
    await press(app, "\r");
    expect(app.lastFrame()).toContain("Also rewind 2 local files? (y/N)");
    await press(app, "y");
    expect(app.lastFrame()).toContain("Overwrite local files anyway? (y/N)");
    expect(app.lastFrame()).toContain("Remote changes are kept.");
    app.unmount();
  });

  async function openFiles(): Promise<ReturnType<typeof render>> {
    onPreview.mockResolvedValue(changed);
    const app = render(panel([prompt("only")]));
    await press(app, "\r");
    expect(app.lastFrame()).not.toContain("outside.txt");
    await press(app, "\r");
    expect(app.lastFrame()).toContain("Also rewind file changes? (y/N)");
    expect(app.lastFrame()).not.toContain("missing.txt");
    return app;
  }

  it.each(["\r", "n"])("defaults to conversation only on %j", async (key) => {
    const app = await openFiles();
    await press(app, key);
    expect(onConfirm).toHaveBeenCalledWith("only", undefined);
    app.unmount();
  });

  it.each(["\r", "n", "Y"])(
    "shows affected paths and reasons before accepting %j",
    async (key) => {
      const app = await openFiles();
      await press(app, "y");
      expect(app.lastFrame()).toContain("outside.txt (outside-workspace)");
      expect(app.lastFrame()).toContain(
        "missing.txt (backup-lost, will be skipped)",
      );
      expect(app.lastFrame()).toContain("Overwrite anyway? (y/N)");
      expect(onConfirm).not.toHaveBeenCalled();
      await press(app, key);
      expect(onConfirm).toHaveBeenCalledWith(
        "only",
        key === "Y" ? { files: "force", planHash: "initial" } : undefined,
      );
      app.unmount();
    },
  );

  it("keeps overwrite confirmation visible while paging through conflicts", async () => {
    onPreview.mockResolvedValueOnce({
      ...changed,
      changedFileCount: 26,
      conflicts: Array.from({ length: 25 }, (_, index) => ({
        path: `file-${String(index)}.txt`,
        reason: "modified" as const,
      })),
    });
    const app = await openFiles();
    await press(app, "y");
    expect(app.lastFrame()).toContain("file-0.txt");
    expect(app.lastFrame()).not.toContain("missing.txt");
    await press(app, "\u001B[6~");
    expect(app.lastFrame()).toContain("missing.txt");
    expect(app.lastFrame()).toContain("Overwrite anyway?");
    expect(onConfirm).not.toHaveBeenCalled();
    app.unmount();
  });

  it.each([0, 1, 2, 3])(
    "cancels the whole rewind with Esc at step %i",
    async (step) => {
      onPreview.mockResolvedValue(changed);
      const app = render(panel([prompt("only")]));
      for (const key of ["\r", "\r", "y"].slice(0, step)) await press(app, key);
      await press(app, "\u001B");
      expect(onClose).toHaveBeenCalledOnce();
      expect(onConfirm).not.toHaveBeenCalled();
      app.unmount();
    },
  );

  it("can cancel while the read-only preview is pending", async () => {
    let finish!: (preview: UiPreviewRewindResult) => void;
    onPreview.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const app = render(panel([prompt("only")]));
    await press(app, "\r");
    expect(app.lastFrame()).toContain("Checking files");
    await press(app, "\u001B");
    expect(onClose).toHaveBeenCalledOnce();
    app.unmount();
    finish(changed);
    await Promise.resolve();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "requires fresh approval and reports stops only when running at confirmation (%s)",
    async (running) => {
      const app = await openFiles();
      let reject!: (reason: Error) => void;
      onConfirm.mockReturnValueOnce(
        new Promise((_, fail) => {
          reject = fail;
        }),
      );
      onPreview.mockResolvedValueOnce({
        ...changed,
        planHash: "updated",
        conflicts: [{ path: "new.txt", reason: "modified" }],
      });
      await press(app, "y");
      act(() => {
        app.rerender(panel([prompt("only")], true, running));
      });
      await press(app, "y");
      act(() => {
        app.rerender(panel([prompt("only")], true, !running));
      });
      await act(async () => {
        reject(
          Object.assign(new Error("changed"), {
            code: "REWIND_FILES_CONFLICT",
          }),
        );
        await Promise.resolve();
      });
      expect(onPreview).toHaveBeenCalledTimes(2);
      expect(app.lastFrame()).toContain("Files or turns changed.");
      expect(app.lastFrame()?.includes("were stopped")).toBe(running);
      expect(app.lastFrame()).toContain("Also rewind file changes?");
      await press(app, "y");
      expect(onConfirm).toHaveBeenCalledOnce();
      expect(app.lastFrame()).toContain("new.txt (modified)");
      expect(app.lastFrame()).toContain("Files or turns changed.");
      expect(app.lastFrame()?.includes("were stopped")).toBe(running);
      await press(app, "y");
      expect(onConfirm).toHaveBeenLastCalledWith("only", {
        files: "force",
        planHash: "updated",
      });
      app.unmount();
    },
  );

  it.each([
    ["SESSION_RUNNING", "session is busy"],
    ["REWIND_FILES_FAILED", "disk error"],
  ])("does not retry %s", async (code, message) => {
    onPreview.mockResolvedValue({ ...changed, conflicts: [], unavailable: [] });
    onConfirm.mockRejectedValueOnce(
      Object.assign(new Error("disk error"), { code }),
    );
    const app = render(panel([prompt("only")]));
    for (const key of ["\r", "\r", "y"]) await press(app, key);
    expect(onPreview).toHaveBeenCalledOnce();
    expect(app.lastFrame()).toContain(message);
    expect(app.lastFrame()).not.toContain("Overwrite anyway?");
    app.unmount();
  });

  it("ignores keys while another dialog owns the keyboard", async () => {
    const app = render(panel([prompt("only")], false));
    await press(app, "\r");
    await press(app, "\r");
    expect(app.lastFrame()).not.toContain("Rewind 1");
    expect(onConfirm).not.toHaveBeenCalled();
    app.unmount();
  });
});

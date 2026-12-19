// @vitest-environment jsdom
import type { UiGlobalSession, UiGlobalSessionPage } from "ohbaby-sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  ArchivedSection,
  type ArchivedSessionsApi,
} from "./ArchivedSection.js";
import { deleteDescription } from "../shared/DeleteSessionDialog.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  vi.useRealTimers();
});

function archived(
  id: string,
  title: string,
  hoursAgo: number,
  workspaceDirectory: string | null,
): UiGlobalSession {
  const updatedAt = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  return {
    id,
    title,
    status: "archived",
    createdAt: updatedAt,
    updatedAt,
    messageCount: 2,
    workspaceDirectory,
    workingDirectory: workspaceDirectory ?? "/home/u/.ohbaby/workspace",
  };
}

function rejectWith(code: string, status: number): Error {
  return Object.assign(new Error(code), { code, status });
}

function pager(
  pages: readonly UiGlobalSessionPage[],
): Mock<(cursor?: string) => Promise<UiGlobalSessionPage>> {
  return vi.fn((cursor?: string) =>
    Promise.resolve(pages[Number(cursor ?? 0)] ?? { sessions: [] }),
  );
}

function api(
  pages: readonly UiGlobalSessionPage[],
  overrides: Partial<ArchivedSessionsApi> = {},
): ArchivedSessionsApi {
  return {
    listArchivedSessions: pager(pages),
    unarchiveSession: vi.fn(() => Promise.resolve()),
    deleteSession: vi.fn(() => Promise.resolve()),
    archiveImpact: vi.fn(() => Promise.resolve(0)),
    ...overrides,
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 5; index++) await Promise.resolve();
  });
}

async function mount(archive: ArchivedSessionsApi): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<ArchivedSection archive={archive} visible />);
  });
  await settle();
  return container;
}

function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === name ||
      candidate.textContent.trim() === name,
  );
  if (!found) throw new Error(`button not found: ${name}`);
  return found;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
  await settle();
}

function rowTitles(container: HTMLElement): string[] {
  return [...container.querySelectorAll(".ohb-settings-row-title")].map(
    (title) => title.textContent,
  );
}

const first = archived("a", "Refactor the sidebar", 3, "/work/ohbaby-agent");
const second = archived("b", "Weekend plan", 72, null);
const third = archived("c", "Port the session tree", 200, "/work/pi-web");

describe("ArchivedSection", () => {
  it("lists rows with their workspace, or No workspace, and the archive age", async () => {
    const container = await mount(api([{ sessions: [first, second] }]));
    expect(rowTitles(container)).toEqual([
      "Refactor the sidebar",
      "Weekend plan",
    ]);
    const descriptions = [
      ...container.querySelectorAll(".ohb-settings-row-description"),
    ].map((description) => description.textContent);
    expect(descriptions).toEqual([
      "ohbaby-agent · Archived 3h ago",
      "No workspace · Archived 3d ago",
    ]);
    expect(container.querySelector("time")?.getAttribute("datetime")).toBe(
      first.updatedAt,
    );
  });

  it("shows the empty state", async () => {
    const container = await mount(api([{ sessions: [] }]));
    expect(container.textContent).toContain("No archived chats");
  });

  it("shows Loading… only after 300ms", async () => {
    vi.useFakeTimers();
    const container = await mount(
      api([], {
        listArchivedSessions: () => new Promise<never>(() => undefined),
      }),
    );
    expect(container.textContent).not.toContain("Loading…");
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Loading…");
  });

  it("retries a failed read", async () => {
    const list = pager([{ sessions: [first] }]);
    list.mockRejectedValueOnce(new Error("offline"));
    const container = await mount(api([], { listArchivedSessions: list }));
    expect(container.querySelector("[role='alert']")?.textContent).toContain(
      "Couldn't load archived chats.",
    );
    await click(button("Retry"));
    expect(rowTitles(container)).toEqual(["Refactor the sidebar"]);
  });

  it("loads the next page with Show more", async () => {
    const list = pager([
      { sessions: [first], nextCursor: "1" },
      { sessions: [second] },
    ]);
    const container = await mount(api([], { listArchivedSessions: list }));
    await click(button("Show more"));
    expect(list).toHaveBeenLastCalledWith("1");
    expect(rowTitles(container)).toEqual([
      "Refactor the sidebar",
      "Weekend plan",
    ]);
    expect(container.textContent).not.toContain("Show more");
  });

  it("restores a row and moves focus to the next one", async () => {
    const archive = api([{ sessions: [first, second] }]);
    const container = await mount(archive);
    await click(button("Restore “Refactor the sidebar”"));
    expect(archive.unarchiveSession).toHaveBeenCalledWith("a");
    expect(rowTitles(container)).toEqual(["Weekend plan"]);
    expect(document.activeElement).toBe(button("Restore “Weekend plan”"));
    expect(container.querySelector("[role='status']")?.textContent).toBe(
      "Restored “Refactor the sidebar”.",
    );
  });

  it("lets a restored row fade away before it leaves the list", async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const animate = vi.fn(() => ({ finished }));
    Object.assign(HTMLElement.prototype, { animate });
    Object.assign(window, {
      matchMedia: () => ({ matches: false }),
    });
    try {
      const container = await mount(api([{ sessions: [first, second] }]));
      await click(button("Restore “Refactor the sidebar”"));
      expect(animate).toHaveBeenCalledOnce();
      const leaving = container.querySelector<HTMLElement>(
        "[data-session-id='a']",
      );
      expect(leaving?.inert).toBe(true);
      expect(rowTitles(container)).toEqual([
        "Refactor the sidebar",
        "Weekend plan",
      ]);
      await act(async () => {
        finish();
        await finished;
      });
      await settle();
      expect(rowTitles(container)).toEqual(["Weekend plan"]);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "animate");
      Reflect.deleteProperty(window, "matchMedia");
    }
  });

  it("keeps the row and shows why when Restore fails", async () => {
    const container = await mount(
      api([{ sessions: [first] }], {
        unarchiveSession: () => Promise.reject(new Error("disk full")),
      }),
    );
    await click(button("Restore “Refactor the sidebar”"));
    expect(rowTitles(container)).toEqual(["Refactor the sidebar"]);
    expect(container.querySelector("[role='alert']")?.textContent).toBe(
      "Couldn't restore. disk full",
    );
  });

  it.each(["refresh", "next page"])(
    "discards a stale %s response after restoring a row",
    async (kind) => {
      let finishRead!: (page: UiGlobalSessionPage) => void;
      const list = pager([{ sessions: [first, second], nextCursor: "1" }]);
      const archive = api([], { listArchivedSessions: list });
      const container = await mount(archive);
      list.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = resolve;
          }),
      );
      if (kind === "refresh") {
        const root = roots.at(-1);
        if (!root) throw new Error("missing mounted root");
        act(() => {
          root.render(<ArchivedSection archive={archive} visible={false} />);
        });
        act(() => {
          root.render(<ArchivedSection archive={archive} visible />);
        });
      } else {
        await click(button("Show more"));
      }
      await click(button("Restore “Refactor the sidebar”"));
      list.mockResolvedValue({ sessions: [second] });
      act(() => {
        finishRead({ sessions: [first, second] });
      });
      await settle();
      expect(rowTitles(container)).toEqual(["Weekend plan"]);
      expect(container.textContent).not.toContain("Loading…");
    },
  );

  it("keeps focus in a newer delete dialog when a restore finishes", async () => {
    let finishRestore!: () => void;
    await mount(
      api([{ sessions: [first, second] }], {
        unarchiveSession: () =>
          new Promise((resolve) => {
            finishRestore = resolve;
          }),
      }),
    );
    await click(button("Restore “Refactor the sidebar”"));
    await click(button("Delete “Weekend plan”"));
    expect(document.activeElement).toBe(button("Cancel"));
    act(() => {
      finishRestore();
    });
    await settle();
    expect(document.activeElement).toBe(button("Cancel"));
  });

  it("drops a row restored elsewhere instead of showing an error", async () => {
    const container = await mount(
      api([{ sessions: [first, second] }], {
        unarchiveSession: () =>
          Promise.reject(rejectWith("SESSION_NOT_ARCHIVED", 409)),
      }),
    );
    await click(button("Restore “Refactor the sidebar”"));
    expect(rowTitles(container)).toEqual(["Weekend plan"]);
    expect(container.querySelector("[role='alert']")).toBeNull();
  });

  it("asks before deleting, with focus on Cancel, then removes the row", async () => {
    const archive = api([{ sessions: [first, second, third] }]);
    const container = await mount(archive);
    await click(button("Delete “Weekend plan”"));
    const dialog = document.querySelector("[role='alertdialog']");
    expect(dialog?.textContent).toContain("Delete this chat permanently?");
    // The title stands apart from the warning; both describe the dialog.
    const described = dialog
      ?.getAttribute("aria-describedby")
      ?.split(" ")
      .map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual([
      "Weekend plan",
      "This will delete the chat and its history. This can’t be undone.",
    ]);
    expect(document.activeElement).toBe(button("Cancel"));
    expect(archive.deleteSession).not.toHaveBeenCalled();
    await click(button("Delete"));
    expect(archive.deleteSession).toHaveBeenCalledWith("b");
    expect(document.querySelector("[role='alertdialog']")).toBeNull();
    expect(rowTitles(container)).toEqual([
      "Refactor the sidebar",
      "Port the session tree",
    ]);
    expect(document.activeElement).toBe(
      button("Restore “Port the session tree”"),
    );
  });

  it("names the session files a delete removes once they are counted", async () => {
    const archiveImpact = vi.fn(() => Promise.resolve(3));
    await mount(api([{ sessions: [first] }], { archiveImpact }));
    await click(button("Delete “Refactor the sidebar”"));
    expect(archiveImpact).toHaveBeenCalledWith("a", expect.any(AbortSignal));
    expect(
      document.querySelector("[role='alertdialog']")?.textContent,
    ).toContain(
      "This will delete the chat and its history, including 3 session files. This can’t be undone.",
    );
  });

  it("keeps the plain warning when the count fails", async () => {
    await mount(
      api([{ sessions: [first] }], {
        archiveImpact: () => Promise.reject(new Error("offline")),
      }),
    );
    await click(button("Delete “Refactor the sidebar”"));
    const dialog = document.querySelector("[role='alertdialog']");
    expect(dialog?.textContent).toContain(
      "This will delete the chat and its history. This can’t be undone.",
    );
    expect(dialog?.querySelector("[role='alert']")).toBeNull();
    expect(deleteDescription(1)).toBe(
      "This will delete the chat and its history, including 1 session file. This can’t be undone.",
    );
  });

  it("keeps the dialog and the row when Delete fails", async () => {
    const container = await mount(
      api([{ sessions: [first] }], {
        deleteSession: () => Promise.reject(new Error("locked")),
      }),
    );
    await click(button("Delete “Refactor the sidebar”"));
    await click(button("Delete"));
    expect(
      document.querySelector(".ohb-confirm-dialog [role='alert']")?.textContent,
    ).toBe("locked");
    expect(rowTitles(container)).toEqual(["Refactor the sidebar"]);
    await click(button("Cancel"));
    expect(document.querySelector("[role='alertdialog']")).toBeNull();
  });

  it("focuses the section when the last row leaves", async () => {
    const container = await mount(api([{ sessions: [first] }]));
    await click(button("Restore “Refactor the sidebar”"));
    expect(document.activeElement).toBe(
      container.querySelector("section.ohb-archived"),
    );
    expect(container.textContent).toContain("No archived chats");
  });
});

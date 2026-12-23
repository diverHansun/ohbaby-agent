// @vitest-environment jsdom
import type { UiWorkspaceSelection } from "ohbaby-sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSaveResult } from "../../runtime/session-workspaces.js";
import type { DirectoryPickerApi } from "./directory-picker/DirectoryPickerDialog.js";
import { WorkspacesDialog } from "./WorkspacesDialog.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
});

function pick(
  primary: string | null,
  ...additional: string[]
): UiWorkspaceSelection {
  return {
    workspaceDirectory: primary,
    additionalWorkspaceDirectories: additional,
  };
}

const listDirectoryPicker = vi.fn<DirectoryPickerApi["listDirectoryPicker"]>(
  (directory) =>
    Promise.resolve({
      ok: true,
      directory,
      parent: directory === "/" ? null : "/",
      children: [
        { directory: "/w/pi", name: "pi" },
        { directory: "/w/kimi", name: "kimi" },
      ],
    }),
);
const picker: DirectoryPickerApi = {
  getDirectoryPickerRoots: () =>
    Promise.resolve({ ok: true, roots: [{ directory: "/", name: "/" }] }),
  listDirectoryPicker,
};

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  });
}

function mount(
  selection: UiWorkspaceSelection,
  options: {
    readonly unavailable?: readonly string[];
    readonly save?: () => Promise<WorkspaceSaveResult>;
  } = {},
): {
  readonly draw: (next: UiWorkspaceSelection) => void;
  readonly onClose: ReturnType<typeof vi.fn>;
  readonly onSave: ReturnType<typeof vi.fn>;
} {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  const onClose = vi.fn<() => void>();
  const onSave = vi.fn<
    (selection: UiWorkspaceSelection) => Promise<WorkspaceSaveResult>
  >(() => options.save?.() ?? Promise.resolve({ status: "saved" }));
  const draw = (next: UiWorkspaceSelection): void => {
    act(() => {
      root.render(
        <WorkspacesDialog
          selection={next}
          recentFolders={["/w/a", "/w/pi", "/other/pi", "/w/kimi"]}
          unavailable={options.unavailable ?? []}
          directoryPicker={picker}
          onSave={onSave}
          onClose={onClose}
        />,
      );
    });
  };
  draw(selection);
  return { draw, onClose, onSave };
}

function rows(): string[] {
  return [...document.querySelectorAll(".ohb-workspaces-row")].map(
    (row) => row.textContent,
  );
}

function find(name: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find(
    (button) =>
      button.getAttribute("aria-label") === name || button.textContent === name,
  );
}

async function press(name: string): Promise<void> {
  const button = find(name);
  if (!button) throw new Error(`No button ${name}`);
  act(() => {
    button.click();
  });
  await settle();
}

function alertText(): string | undefined {
  return document.querySelector("[role='alert']")?.textContent;
}

async function escape(): Promise<void> {
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  await settle();
}

function search(query: string): void {
  const field = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  );
  if (!field) throw new Error("workspace search missing");
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(field, query);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("WorkspacesDialog", () => {
  it("searches recent folders in place and adds without replacing the primary", async () => {
    const { onSave } = mount(pick("/w/a"));
    expect(rows()).toEqual(["aPrimary"]);
    search(" PI ");
    expect(rows()).toEqual(["w/pi", "other/pi"]);
    expect(find("Add other/pi")?.title).toBe("/other/pi");
    await press("Add other/pi");
    expect(rows()).toEqual(["aPrimary", "piMake primary"]);
    search("pi");
    expect(find("Add other/pi")).toBeUndefined();
    expect(find("Add w/pi")).toBeDefined();
    await press("Save");
    expect(onSave).toHaveBeenCalledWith(pick("/w/a", "/other/pi"));
  });

  it("keeps Open folder available with no matches and clears search before closing", async () => {
    const { onClose, onSave } = mount(pick(null));
    search("missing");
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "No matching workspaces",
    );
    expect(find("Open folder…")?.disabled).toBe(false);
    await escape();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('[role="status"]')).toBeNull();
    search("kimi");
    await press("Add kimi");
    expect(rows()).toEqual(["kimiPrimary"]);
    await press("Save");
    expect(onSave).toHaveBeenCalledWith(pick("/w/kimi"));
  });

  it("names same-named folders apart and shows the full path on hover", () => {
    mount(pick("/w/frontend/src", "/w/backend/src", "/w/pi"));
    expect(rows()).toEqual([
      "frontend/srcPrimary",
      "backend/srcMake primary",
      "piMake primary",
    ]);
    expect(
      document.querySelector(".ohb-workspaces-row")?.getAttribute("title"),
    ).toBe("/w/frontend/src");
  });

  it("moves the primary before it can be removed, then saves both together", async () => {
    const { onSave, onClose } = mount(pick("/w/a", "/w/b"));
    expect(find("Save")?.disabled).toBe(true);
    expect(find("Remove a")).toBeUndefined();
    await press("Make primary: b");
    expect(rows()).toEqual(["aMake primary", "bPrimary"]);
    await press("Remove a");
    await press("Save");
    expect(onSave).toHaveBeenCalledWith(pick("/w/b"));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("removes the last folder down to No workspace, and Save follows the changes", async () => {
    const { onSave } = mount(pick("/w/a", "/w/b"));
    await press("Make primary: b");
    await press("Make primary: a");
    expect(find("Save")?.disabled).toBe(true);
    await press("Remove b");
    await press("Remove a");
    expect(rows()).toEqual([]);
    await press("Save");
    expect(onSave).toHaveBeenCalledWith(pick(null));
  });

  it("adds folders from the picker, the first one as primary, never twice", async () => {
    const { onSave } = mount(pick(null));
    for (const name of ["pi", "kimi", "pi"]) {
      await press("Open folder…");
      // Without a primary it starts at Locations.
      if (find("/")) await press("/");
      const entry = [
        ...document.querySelectorAll<HTMLElement>(
          ".ohb-directory-picker-list button",
        ),
      ].find((button) => button.textContent === name);
      act(() => {
        entry?.click();
      });
      await settle();
      await press("Choose this folder");
      expect(document.activeElement).toBe(find("Open folder…"));
    }
    expect(rows()).toEqual(["piPrimary", "kimiMake primary"]);
    await press("Save");
    expect(onSave).toHaveBeenCalledWith(pick("/w/pi", "/w/kimi"));
  });

  it("opens the picker beside the primary; Escape there closes only the picker", async () => {
    listDirectoryPicker.mockClear();
    const { onClose } = mount(pick("/w/a"));
    await press("Open folder…");
    expect(listDirectoryPicker).toHaveBeenCalledWith("/w");
    await escape();
    expect(document.querySelector(".ohb-directory-picker-dialog")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(find("Open folder…"));
    await escape();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("marks an unavailable folder, which can go but not become primary", () => {
    mount(pick("/w/a", "/w/b"), { unavailable: ["/w/b"] });
    expect(rows()).toEqual(["aPrimary", "bUnavailable"]);
    expect(find("Remove b")).toBeDefined();
  });

  it("stays open while saving and keeps the edits when the save fails", async () => {
    let finish!: (result: WorkspaceSaveResult) => void;
    const { onClose } = mount(pick("/w/a", "/w/b"), {
      save: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    await press("Remove b");
    await press("Save");
    expect(find("Save")?.disabled).toBe(true);
    expect(find("Close")?.disabled).toBe(true);
    await escape();
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      finish({ status: "failed", error: new Error("Unavailable: /w/a") });
    });
    await settle();
    expect(alertText()).toBe("Unavailable: /w/a");
    expect(rows()).toEqual(["aPrimary"]);
    expect(find("Save")?.disabled).toBe(false);
  });

  it("drops the edits for another page's change and waits for a new edit", async () => {
    const { draw, onSave } = mount(pick("/w/a", "/w/b"));
    await press("Make primary: b");
    // The same folders again keep the edits.
    draw(pick("/w/a", "/w/b"));
    expect(rows()).toEqual(["aMake primary", "bPrimary"]);
    draw(pick("/w/a"));
    expect(rows()).toEqual(["aPrimary"]);
    expect(alertText()).toBe(
      "Workspaces changed elsewhere. Review and save again.",
    );
    await press("Save");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("judges a change that arrives while saving by the save's result", async () => {
    let finish!: (result: WorkspaceSaveResult) => void;
    const { draw } = mount(pick("/w/a", "/w/b"), {
      save: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    await press("Make primary: b");
    await press("Save");
    draw(pick("/w/a"));
    expect(alertText()).toBeUndefined();
    act(() => {
      finish({ status: "changed", selection: pick("/w/a") });
    });
    await settle();
    expect(rows()).toEqual(["aPrimary"]);
    expect(alertText()).toBe(
      "Workspaces changed elsewhere. Review and save again.",
    );
    expect(find("Save")?.disabled).toBe(true);
  });
});

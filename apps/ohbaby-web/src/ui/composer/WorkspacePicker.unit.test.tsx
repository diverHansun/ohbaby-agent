// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { SidebarWorkspace } from "../../store/sidebar-groups.js";
import { WorkspacePicker } from "./WorkspacePicker.js";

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

function workspaces(...names: string[]): SidebarWorkspace[] {
  return names.map((name) => ({ directory: `/w/${name}`, available: true }));
}

function render(
  list: readonly SidebarWorkspace[],
): (next: readonly SidebarWorkspace[]) => void {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  const draw = (next: readonly SidebarWorkspace[]): void => {
    act(() => {
      root.render(
        <WorkspacePicker
          value={null}
          workspaces={next}
          onChange={() => undefined}
          onOpenFolder={() => undefined}
        />,
      );
    });
  };
  draw(list);
  return draw;
}

function open(): void {
  act(() => {
    document.querySelector<HTMLButtonElement>(".ohb-workspace-picker")?.click();
  });
}

function listed(): string[] {
  return [
    ...document.querySelectorAll(
      ".ohb-workspace-picker-list [role='menuitem']",
    ),
  ].map((row) => row.textContent);
}

describe("WorkspacePicker", () => {
  it("keeps No workspace and Open folder… outside the scrolling list", () => {
    render(workspaces("a", "b"));
    open();
    expect(listed()).toEqual(["a", "b"]);
    const menu = document.querySelector(".ohb-workspace-picker-menu");
    const items = [...(menu?.querySelectorAll("[role='menuitem']") ?? [])];
    expect(items.at(0)?.textContent).toBe("No workspace");
    expect(items.at(-1)?.textContent).toBe("Open folder…");
    expect(document.querySelector(".ohb-menu-filter")).toBeNull();
  });

  it("offers a filter once the list scrolls, and the filter never hides Open folder…", () => {
    render(workspaces("a", "b", "c", "d", "e", "f", "g", "h"));
    open();
    const filter = document.querySelector<HTMLInputElement>(".ohb-menu-filter");
    expect(filter).not.toBeNull();
    act(() => {
      if (!filter) return;
      const descriptor = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      );
      if (descriptor?.set) {
        // eslint-disable-next-line @typescript-eslint/unbound-method -- React controlled inputs need the native setter in jsdom tests.
        const setValue = descriptor.set;
        Reflect.apply(setValue, filter, ["zzz"]);
      }
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const openFolder = [
      ...document.querySelectorAll<HTMLElement>("[role='menuitem']"),
    ].find((row) => row.textContent === "Open folder…");
    expect(openFolder?.hidden).toBe(false);
    const rows = document.querySelectorAll<HTMLElement>(
      ".ohb-workspace-picker-list [role='menuitem']",
    );
    expect([...rows].every((row) => row.hidden)).toBe(true);
  });

  it("keeps the order it opened with while chats reorder the list", () => {
    const draw = render(workspaces("a", "b", "c"));
    open();
    draw(workspaces("c", "new", "a", "b"));
    expect(listed()).toEqual(["a", "b", "c", "new"]);
  });
});

// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UiWorkspaceSelection } from "ohbaby-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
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

function render(
  selection: UiWorkspaceSelection | undefined,
  onEdit: () => void,
): HTMLButtonElement {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => {
    root.render(<WorkspacePicker selection={selection} onEdit={onEdit} />);
  });
  const button = host.querySelector("button");
  if (!button) throw new Error("workspace button missing");
  return button;
}

describe("WorkspacePicker", () => {
  it.each([
    { primary: null, additional: [], label: "Choose workspaces" },
    { primary: "/w/a", additional: [], label: "a" },
    { primary: "/w/a", additional: ["/w/b"], label: "a" },
  ])(
    "shows only $label and opens the dialog for $primary with $additional",
    ({ primary, additional, label }) => {
      const onEdit = vi.fn();
      const button = render(
        {
          workspaceDirectory: primary,
          additionalWorkspaceDirectories: additional,
        },
        onEdit,
      );
      expect(button.textContent).toBe(label);
      expect(button.getAttribute("aria-haspopup")).toBe("dialog");
      expect(button.title).toBe(
        primary === null
          ? "Choose workspaces"
          : [primary, ...additional].join("\n"),
      );
      button.click();
      expect(onEdit).toHaveBeenCalledOnce();
    },
  );

  it("names the primary and counts the other folders for screen readers", () => {
    const button = render(
      {
        workspaceDirectory: "/w/a",
        additionalWorkspaceDirectories: ["/w/b"],
      },
      vi.fn(),
    );
    expect(button.getAttribute("aria-label")).toBe(
      "Workspace: a, 1 more folder",
    );
  });

  it("waits for the selection before allowing edits", () => {
    const onEdit = vi.fn();
    const button = render(undefined, onEdit);
    expect(button.disabled).toBe(true);
    button.click();
    expect(onEdit).not.toHaveBeenCalled();
  });
});

// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { UiPermissionLevel } from "ohbaby-sdk";
import { PermissionPolicyControl } from "./PermissionPolicyControl.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

it("closes on a second pointer click on the permission trigger", () => {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const onSelectLevel = vi.fn();
  act(() => {
    root?.render(
      <PermissionPolicyControl
        level="default"
        disabled={false}
        onSelectLevel={onSelectLevel}
      />,
    );
  });
  const trigger = container.querySelector("button");
  if (!trigger) throw new Error("Permission trigger did not render");
  const clickTrigger = (): void => {
    // Separate browser events flush updates before the following click.
    act(() => {
      trigger.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    act(() => {
      trigger.click();
    });
  };

  clickTrigger();
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");

  clickTrigger();
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(onSelectLevel).not.toHaveBeenCalled();

  clickTrigger();
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  act(() => {
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

function mountLevel(level: string): {
  readonly container: HTMLElement;
  readonly onSelectLevel: ReturnType<typeof vi.fn>;
} {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const onSelectLevel = vi.fn();
  act(() => {
    root?.render(
      <PermissionPolicyControl
        level={level as UiPermissionLevel}
        disabled={false}
        onSelectLevel={onSelectLevel}
      />,
    );
  });
  return { container, onSelectLevel };
}

it.each([
  ["default", "Ask for approval"],
  ["full-access", "Full access"],
])("names %s by its full label", (level, label) => {
  const { container } = mountLevel(level);
  expect(container.querySelector(".ohb-permission-button")?.textContent).toBe(
    label,
  );
});

it("shows an unknown level as itself and does not overwrite it (T13)", () => {
  const { container, onSelectLevel } = mountLevel("auto-review");
  const button = container.querySelector<HTMLButtonElement>(
    ".ohb-permission-button",
  );
  expect(button?.textContent).toBe("Unknown level (auto-review)");
  expect(button?.getAttribute("aria-label")).toBe(
    "Permissions: Unknown level (auto-review)",
  );
  expect(button?.className).toContain("ohb-permission-unknown");
  act(() => {
    button?.click();
  });
  // Only the two known levels are offered; none is marked current.
  expect(
    [...document.querySelectorAll(".ohb-permission-menu-label")].map(
      (label) => label.textContent,
    ),
  ).toEqual(["Ask for approval", "Full access"]);
  expect(document.querySelector('[aria-current="true"]')).toBeNull();
  expect(onSelectLevel).not.toHaveBeenCalled();
});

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

function mountLevel(
  level: string,
  autoReviewSupported = true,
): {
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
        autoReviewSupported={autoReviewSupported}
        disabled={false}
        onSelectLevel={onSelectLevel}
      />,
    );
  });
  return { container, onSelectLevel };
}

it.each([
  ["default", "Ask for approval"],
  ["auto-review", "Auto-review"],
  ["full-access", "Full access"],
])("names %s by its full label", (level, label) => {
  const { container } = mountLevel(level);
  const button = container.querySelector(".ohb-permission-button");
  expect(button?.textContent).toBe(label);
  expect(button?.className).toContain(`ohb-permission-${level}`);
});

it("offers the three levels in order and applies Auto-review without a confirm", () => {
  const { container, onSelectLevel } = mountLevel("default");
  act(() => {
    container
      .querySelector<HTMLButtonElement>(".ohb-permission-button")
      ?.click();
  });
  const items = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ];
  expect(
    items.map(
      (item) => item.querySelector(".ohb-permission-menu-label")?.textContent,
    ),
  ).toEqual(["Ask for approval", "Auto-review", "Full access"]);
  expect(document.body.textContent).not.toContain(
    "ordinary files across the device",
  );
  expect(items[0]?.textContent).toContain("You approve project scripts");
  expect(items[1]?.textContent).toContain("AI reviews project scripts");
  expect(items[2]?.textContent).toContain(
    "outside workspaces without approval",
  );
  expect(items.map((item) => item.className)).toEqual([
    "",
    "is-jasmine",
    "is-danger",
  ]);
  act(() => {
    items[1]?.click();
  });
  expect(onSelectLevel.mock.calls).toEqual([["auto-review"]]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("shows an unknown level as itself and does not overwrite it (T13)", () => {
  const { container, onSelectLevel } = mountLevel("future-level");
  const button = container.querySelector<HTMLButtonElement>(
    ".ohb-permission-button",
  );
  expect(button?.textContent).toBe("Unknown level (future-level)");
  expect(button?.getAttribute("aria-label")).toBe(
    "Permissions: Unknown level (future-level)",
  );
  expect(button?.className).toContain("ohb-permission-unknown");
  act(() => {
    button?.click();
  });
  // Only the known levels are offered; none is marked current.
  expect(
    [...document.querySelectorAll(".ohb-permission-menu-label")].map(
      (label) => label.textContent,
    ),
  ).toEqual(["Ask for approval", "Auto-review", "Full access"]);
  expect(document.querySelector('[aria-current="true"]')).toBeNull();
  expect(onSelectLevel).not.toHaveBeenCalled();
});

it("disables only Auto-review with an upgrade hint on an older daemon", () => {
  const { container, onSelectLevel } = mountLevel("default", false);
  act(() => container.querySelector("button")?.click());
  const items = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ];
  expect(items.map((item) => item.disabled)).toEqual([false, true, false]);
  expect(items[1].textContent).toContain("Update the daemon");
  act(() => {
    items[1].click();
  });
  expect(onSelectLevel).not.toHaveBeenCalled();
});

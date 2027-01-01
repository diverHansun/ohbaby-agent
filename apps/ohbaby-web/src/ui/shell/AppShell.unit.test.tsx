// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AppShell } from "./AppShell.js";

it.each([
  ["no panel", 1_400, {}, false],
  ["a panel beside the chat", 1_400, { aside: "files" }, false],
  ["a maximized panel", 1_400, { aside: "files", asideExpanded: true }, true],
  ["a panel in a narrow window", 800, { aside: "files" }, true],
  ["an unseen preview", 800, { aside: "files", asidePreparing: true }, false],
  [
    "a pending expanded preview",
    1400,
    { aside: "files", asidePreparing: true, asideExpanded: true },
    false,
  ],
  ["a blocking layer", 1_400, { blocking: "offline" }, true],
])(
  "tells the sidebar whether %s covers the chat",
  (_name, width, props, covered) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("innerWidth", width);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: width <= Number(/max-width:\s*([\d.]+)px/u.exec(query)?.[1]),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const container = document.createElement("div");
    const root = createRoot(container);
    const renderSidebar = vi.fn(() => null);
    act(() => {
      root.render(
        <AppShell
          renderSidebar={renderSidebar}
          renderHeader={() => null}
          main="chat"
          {...props}
        />,
      );
    });
    expect(renderSidebar).toHaveBeenLastCalledWith(
      expect.any(Function),
      expect.any(Function),
      covered,
    );
    expect(
      container.querySelector(".ohb-shell-main")?.hasAttribute("inert"),
    ).toBe(covered);
    act(() => {
      root.unmount();
    });
    vi.unstubAllGlobals();
  },
);

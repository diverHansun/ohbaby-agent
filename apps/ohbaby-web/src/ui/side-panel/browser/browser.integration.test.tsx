// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { BrowserState, DesktopBrowser } from "../../../ohbaby-desktop.js";
import { SidePanel } from "../SidePanel.js";
import { useSidePanel } from "../use-side-panel.js";
import { BrowserPage } from "./BrowserPage.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Panel(): ReactElement {
  const panel = useSidePanel("chat");
  const browser = window.ohbabyDesktop?.browser;
  return panel.state.open ? (
    <SidePanel
      controls={panel}
      renderPage={(tab) =>
        browser && tab.kind === "browser" ? (
          <BrowserPage
            key={tab.id}
            browser={browser}
            id={tab.id}
            page={tab.state.page}
          />
        ) : null
      }
    />
  ) : (
    <button
      type="button"
      onClick={() => {
        panel.setOpen(true);
      }}
    >
      Open panel
    </button>
  );
}

function click(name: string): void {
  const scope =
    name === "Browser"
      ? (document.querySelector(".ohb-side-panel-launcher") ?? document)
      : document;
  const button = [...scope.querySelectorAll("button")].find(
    (item) =>
      item.title === name ||
      (item.getAttribute("aria-label") ?? item.textContent).startsWith(name),
  );
  if (!button) throw new Error(`Missing button: ${name}`);
  act(() => {
    button.click();
  });
}

function address(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>(
    'input[aria-label="Address"]',
  );
  if (!input) throw new Error("Missing address field");
  return input;
}

function edit(text: string): void {
  const input = address();
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

let unmount: () => void;
afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function mount(): {
  readonly host: DesktopBrowser;
  readonly notify: (patch?: Partial<BrowserState>) => void;
  readonly resize: (rect: DOMRect) => void;
  readonly id: string;
} {
  let measure: () => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        measure = callback;
      }
      observe(): void {
        // jsdom has no layout; resize() delivers the measurements.
      }
      disconnect(): void {
        // No live observer.
      }
    },
  );
  let listener: ((state: BrowserState) => void) | undefined;
  const host: DesktopBrowser = {
    show: vi.fn(),
    hide: vi.fn(),
    capture: vi.fn(() => Promise.resolve("data:image/jpeg;base64,AA==")),
    action: vi.fn(),
    syncTabs: vi.fn(),
    navigate: vi.fn(),
    onState: (receive) => {
      listener = receive;
      return () => {
        listener = undefined;
      };
    },
  };
  vi.stubGlobal("ohbabyDesktop", { browser: host });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  unmount = (): void => {
    act(() => {
      root.unmount();
    });
    container.remove();
  };
  act(() => {
    root.render(<Panel />);
  });
  click("Open panel");
  click("Browser");
  const id =
    container.querySelector<HTMLElement>("[data-side-tab]")?.dataset.sideTab;
  if (!id) throw new Error("Missing browser tab");
  return {
    host,
    id,
    notify: (patch): void => {
      act(() => {
        listener?.({
          id,
          title: "Preview",
          url: "http://localhost:3000/",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          ...patch,
        });
      });
    },
    resize: (rect): void => {
      const viewport = container.querySelector(".ohb-browser-viewport");
      if (!viewport) throw new Error("Missing browser viewport");
      viewport.getBoundingClientRect = (): DOMRect => rect;
      measure();
    },
  };
}

it("仅在提交地址后导航，支持停止、前进、后退、刷新和在系统浏览器打开", () => {
  const { host, id, notify } = mount();
  expect(document.activeElement).toBe(address());
  edit(" localhost:3000 ");
  expect(host.navigate).not.toHaveBeenCalled();
  click("Go");
  expect(host.navigate).toHaveBeenCalledWith(id, "localhost:3000");
  notify({ loading: true });
  expect(address().value).toBe("http://localhost:3000/");
  click("Stop loading");
  edit("example.com");
  notify({ canGoBack: true, canGoForward: true });
  expect(address().value).toBe("example.com");
  act(() => {
    address().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(address().value).toBe("http://localhost:3000/");
  click("Back");
  click("Forward");
  click("Reload");
  click("Open in system browser");
  expect(vi.mocked(host.action).mock.calls).toEqual(
    ["stop", "back", "forward", "reload", "external"].map((action) => [
      id,
      action,
    ]),
  );
  notify({ error: "Could not load this page" });
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not load this page",
  );
});

it("多标签和折叠时保留后台网页，后台标题继续更新，显式关闭才移除", () => {
  const { host, id, notify } = mount();
  expect(host.syncTabs).toHaveBeenLastCalledWith([id]);
  click("New tab");
  click("Browser");
  expect(host.hide).toHaveBeenCalledWith(id);
  expect(document.querySelectorAll('[role="tab"]')).toHaveLength(2);
  click("Close side panel");
  const ids = vi.mocked(host.syncTabs).mock.lastCall?.[0];
  expect(ids).toHaveLength(2);
  expect(ids).toContain(id);
  notify();
  click("Open panel");
  expect(address().value).toBe("");
  click("Preview");
  expect(address().value).toBe("http://localhost:3000/");
  click("Close Preview");
  expect(host.syncTabs).toHaveBeenLastCalledWith(
    ids?.filter((tab) => tab !== id),
  );
  notify({ title: "Late notification" });
  expect(document.body.textContent).not.toContain("Late notification");
});

function snapshot(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".ohb-browser-snapshot");
}

/** Stand in for image decoding and frames, which jsdom does not provide. */
function stubPainting(): { readonly frame: () => void } {
  let frames: FrameRequestCallback[] = [];
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode(): Promise<void> {
        return Promise.resolve();
      }
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    frames.push(callback),
  );
  return {
    frame: (): void => {
      const due = frames;
      frames = [];
      for (const callback of due) callback(0);
    },
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

it("菜单或弹窗打开时，先画好网页截图再隐藏原生视图", async () => {
  vi.useFakeTimers();
  const { host, id, notify, resize } = mount();
  const { frame } = stubPainting();
  notify();
  resize(new DOMRect(480, 85, 600, 720));
  resize(new DOMRect());
  expect(host.capture).toHaveBeenCalledWith(id);
  expect(host.hide).not.toHaveBeenCalled();
  await settle();
  expect(snapshot()?.style.backgroundImage).toContain("data:image/jpeg");
  expect(snapshot()?.style.backgroundSize).toBe("600px 720px");
  frame();
  expect(host.hide).not.toHaveBeenCalled();
  frame();
  expect(host.hide).toHaveBeenCalledWith(id);
  await vi.advanceTimersByTimeAsync(1000);
  expect(host.hide).toHaveBeenCalledTimes(1);
  // An error message is never drawn over an old picture of the page.
  notify({ error: "Could not load this page" });
  expect(snapshot()).toBeNull();
});

it("截图完成前弹窗已关闭时，不再隐藏网页", async () => {
  vi.useFakeTimers();
  const { host, resize } = mount();
  const { frame } = stubPainting();
  const rect = new DOMRect(480, 85, 600, 720);
  resize(rect);
  resize(new DOMRect());
  resize(rect);
  await settle();
  frame();
  frame();
  await vi.advanceTimersByTimeAsync(1000);
  expect(snapshot()).toBeNull();
  expect(host.hide).not.toHaveBeenCalled();
  expect(host.show).toHaveBeenCalledTimes(2);
});

it("截图失败或迟迟不返回时，仍会隐藏网页，不挡住弹窗", async () => {
  vi.useFakeTimers();
  const { host, resize } = mount();
  const { frame } = stubPainting();
  const rect = new DOMRect(480, 85, 600, 720);
  vi.mocked(host.capture).mockRejectedValueOnce(new Error("capture failed"));
  resize(rect);
  resize(new DOMRect());
  await settle();
  frame();
  frame();
  expect(host.hide).toHaveBeenCalledTimes(1);
  expect(snapshot()).toBeNull();

  let finish: (url: string) => void = () => undefined;
  vi.mocked(host.capture).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  resize(rect);
  resize(new DOMRect());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(host.hide).toHaveBeenCalledTimes(2);
  finish("data:image/jpeg;base64,AA==");
  await settle();
  expect(snapshot()).toBeNull();
});

it("按视口变化同步原生视图，菜单或弹窗令视口消失时隐藏，恢复时重新显示", async () => {
  vi.useFakeTimers();
  const { host, id, resize } = mount();
  const rect = new DOMRect(480, 85, 600, 720);
  resize(rect);
  resize(rect);
  expect(host.show).toHaveBeenCalledTimes(1);
  expect(host.show).toHaveBeenCalledWith(id, {
    x: 480,
    y: 85,
    width: 600,
    height: 720,
  });
  resize(new DOMRect());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(host.hide).toHaveBeenCalledWith(id);
  resize(rect);
  expect(host.show).toHaveBeenCalledTimes(2);
  resize(new DOMRect(0, 85, 1080, 720));
  expect(host.show).toHaveBeenLastCalledWith(id, {
    x: 0,
    y: 85,
    width: 1080,
    height: 720,
  });
});

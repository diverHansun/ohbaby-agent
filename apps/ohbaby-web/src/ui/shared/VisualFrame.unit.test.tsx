// @vitest-environment jsdom
import { act, StrictMode, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VisualSource } from "./visual-file-runtime.js";
import { startVisual } from "./visual-file-runtime.js";
import { useRef, useLayoutEffect } from "react";
function Frame({ visual }: { visual: VisualSource }): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    return startVisual(ref.current, visual, handlers);
  }, [visual]);
  return <div ref={ref} />;
}

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const handlers = { onReady: vi.fn(), onFail: vi.fn(), onError: vi.fn() };
const source = (id: string, body = id): VisualSource => ({
  id,
  text: `<!doctype html><html><head></head><body>${body}</body></html>`,
});

let root: Root;
let container: HTMLDivElement;
let hidden = false;
Object.defineProperty(document, "hidden", {
  configurable: true,
  get: () => hidden,
});

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "performance"],
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  hidden = false;
  vi.clearAllMocks();
  vi.useRealTimers();
});

function render(node: ReactElement): void {
  act(() => {
    root.render(node);
  });
}
/** Renders and waits for the page to be prepared. */
async function show(visual: VisualSource): Promise<void> {
  render(<Frame visual={visual} />);
  await vi.dynamicImportSettled();
}
const iframes = (): HTMLIFrameElement[] => [
  ...container.querySelectorAll("iframe"),
];
/** jsdom runs no scripts in an iframe, so its messages are made here. */
function post(from: Window | null, data: unknown): void {
  const event = new Event("message");
  Object.defineProperties(event, {
    data: { value: data },
    source: { value: from },
  });
  window.dispatchEvent(event);
}
function setHidden(next: boolean): void {
  hidden = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("starting a visual", () => {
  it("prepares out of reach, then reveals the same iframe", async () => {
    await show(source("a"));
    const [iframe] = iframes();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.style.opacity).toBe("0");
    expect([iframe.inert, iframe.tabIndex]).toEqual([true, -1]);
    const { srcdoc } = iframe;
    post(iframe.contentWindow, { type: "ready" });
    expect(iframes()).toEqual([iframe]);
    expect(iframe.srcdoc).toBe(srcdoc);
    expect(iframe.style.opacity).toBe("");
    expect(iframe.inert).toBe(false);
    expect(iframe.hasAttribute("tabindex")).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(handlers.onReady.mock.calls).toEqual([["a"]]);
    expect(handlers.onFail).not.toHaveBeenCalled();
  });

  it("only listens to its own page", async () => {
    await show(source("a"));
    const page = iframes()[0].contentWindow;
    post(window, { type: "ready" });
    post(null, { type: "loop" });
    for (const data of [null, undefined, "ready", 1, { type: "error" }])
      post(page, data);
    expect(handlers.onReady).not.toHaveBeenCalled();
    expect(handlers.onFail).not.toHaveBeenCalled();
  });

  it("fails on an error before ready, and ignores what comes later", async () => {
    await show(source("a"));
    const page = iframes()[0].contentWindow;
    post(page, { type: "error", message: "e".repeat(500) });
    post(page, { type: "ready" });
    vi.advanceTimersByTime(10_000);
    expect(iframes()).toHaveLength(0);
    expect(handlers.onReady).not.toHaveBeenCalled();
    expect(handlers.onFail.mock.calls).toEqual([
      ["a", { kind: "error", detail: "e".repeat(300) }],
    ]);
  });

  it("reports a file that cannot run without an iframe", async () => {
    await show({ id: "a", text: "<p>" });
    expect(iframes()).toHaveLength(0);
    expect(handlers.onFail).toHaveBeenCalledWith("a", { kind: "invalid" });
  });

  it("keeps the page after a later error, but not after a loop", async () => {
    await show(source("a"));
    const page = iframes()[0].contentWindow;
    post(page, { type: "ready" });
    post(page, { type: "error", message: "click failed" });
    expect(handlers.onError).toHaveBeenCalledWith("a", "click failed");
    expect(iframes()).toHaveLength(1);
    post(page, { type: "loop" });
    expect(iframes()).toHaveLength(0);
    expect(handlers.onFail).toHaveBeenCalledWith("a", { kind: "loop" });
  });
});

describe("a page in the background", () => {
  it("does not start until it is visible", async () => {
    hidden = true;
    await show(source("a"));
    vi.advanceTimersByTime(10_000);
    expect(iframes()).toHaveLength(0);
    setHidden(false);
    expect(iframes()).toHaveLength(1);
    expect(handlers.onFail).not.toHaveBeenCalled();
  });

  it("pauses the five seconds and carries on", async () => {
    await show(source("a"));
    vi.advanceTimersByTime(3_000);
    setHidden(true);
    vi.advanceTimersByTime(10_000);
    setHidden(false);
    vi.advanceTimersByTime(1_999);
    expect(handlers.onFail).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(handlers.onFail).toHaveBeenCalledWith("a", { kind: "timeout" });
  });

  it("holds back ready until it is visible", async () => {
    await show(source("a"));
    const page = iframes()[0].contentWindow;
    setHidden(true);
    post(page, { type: "ready" });
    expect(handlers.onReady).not.toHaveBeenCalled();
    setHidden(false);
    expect(handlers.onReady.mock.calls).toEqual([["a"]]);
    setHidden(true);
    setHidden(false);
    expect(handlers.onReady).toHaveBeenCalledTimes(1);
  });
});

describe("changing the visual", () => {
  it("runs once in strict mode", async () => {
    render(
      <StrictMode>
        <Frame visual={source("a")} />
      </StrictMode>,
    );
    await vi.dynamicImportSettled();
    expect(iframes()).toHaveLength(1);
  });
});

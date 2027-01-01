// @vitest-environment jsdom
import { act, StrictMode, useLayoutEffect, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageRow } from "../conversation/MessageRow.js";
import { MarkdownBlock, StreamingMarkdown } from "./MarkdownBlock.js";
import {
  VISUAL_LIMIT,
  isVisualLang,
  needsThree,
} from "./interactive-visual.js";
import { COPY_TOKEN, renderMarkdown } from "./markdown-renderer.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** Vite builds the real text with a plugin that unit tests do not load. */
const loadThree = vi.hoisted(() => vi.fn(() => "/* THREE */"));
vi.mock("./visual-three.js", () => ({ loadThreeSource: loadThree }));

const writeText = vi.fn((_text: string) => Promise.resolve());
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: { writeText },
});

/** The observers still watching, which the test fires by hand. */
const watching = new Set<FakeObserver>();
class FakeObserver {
  target: Element | undefined;
  constructor(
    readonly callback: (entries: { isIntersecting: boolean }[]) => void,
    readonly options?: IntersectionObserverInit,
  ) {}
  observe(target: Element): void {
    this.target = target;
    watching.add(this);
  }
  disconnect(): void {
    watching.delete(this);
  }
}
function intersect(isIntersecting = true): void {
  for (const observer of [...watching]) observer.callback([{ isIntersecting }]);
}

let root: Root | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("IntersectionObserver", FakeObserver);
});
afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  watching.clear();
  writeText.mockClear();
  loadThree.mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const SOURCE = "<p>hi</p>\n<script>draw()</script>";
const fence = (source = SOURCE, lang = "visual"): string =>
  `\`\`\`${lang}\n${source}\n\`\`\``;

function mount(node: ReactElement): {
  container: HTMLDivElement;
  update: (next: ReactElement) => void;
} {
  const container = document.createElement("div");
  document.body.append(container);
  const created = createRoot(container);
  root = created;
  const update = (next: ReactElement): void => {
    act(() => {
      created.render(next);
    });
  };
  update(node);
  return { container, update };
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("missing value");
  return value;
}
const blockOf = (container: ParentNode): HTMLElement =>
  required(container.querySelector<HTMLElement>(".ohb-code-block"));
const preOf = (container: ParentNode): HTMLElement =>
  required(container.querySelector<HTMLElement>(".ohb-code-block > pre"));
const iframes = (container: ParentNode): HTMLIFrameElement[] => [
  ...container.querySelectorAll("iframe"),
];
const noteOf = (container: ParentNode): string | undefined =>
  container.querySelector(".ohb-visual-note:not([hidden])")?.textContent;
const heightOf = (container: ParentNode): string | undefined =>
  container.querySelector<HTMLElement>(".ohb-visual-frame")?.style.height;

/** jsdom runs no scripts in an iframe, so the page's messages are made here. */
function post(source: unknown, data: unknown): void {
  const event = new Event("message");
  Object.defineProperties(event, {
    data: { value: data },
    source: { value: source },
  });
  window.dispatchEvent(event);
}

/** Mounts one block and brings it near the screen. */
function started(text = fence()): {
  container: HTMLDivElement;
  page: Window;
  update: (next: ReactElement) => void;
} {
  const view = mount(<MarkdownBlock text={text} visuals />);
  intersect();
  const page = required(iframes(view.container)[0].contentWindow);
  return { ...view, page };
}

describe("recognising visual blocks", () => {
  it("U-1: reads the first word, and the second for Three.js", () => {
    expect(["visual", "VISUAL", "visual three"].map(isVisualLang)).toEqual([
      true,
      true,
      true,
    ]);
    expect(
      ["visually", "html", "", undefined].map((lang) => isVisualLang(lang)),
    ).toEqual([false, false, false, false]);
    expect(
      ["visual", "visual three", "html three"].map((lang) => needsThree(lang)),
    ).toEqual([false, true, false]);
  });

  it("U-1: marks genuine blocks with the page token", () => {
    const block = (text: string): HTMLElement => {
      const holder = document.createElement("div");
      holder.innerHTML = renderMarkdown(text);
      return blockOf(holder);
    };
    expect(block(fence()).dataset.visual).toBe(COPY_TOKEN);
    expect(block(fence()).dataset.visualOpen).toBeUndefined();
    expect(block("```visual\n<p>").dataset.visualOpen).toBe("true");
    expect(block(fence(SOURCE, "html")).dataset.visual).toBeUndefined();
    expect(block(fence()).dataset.visualKind).toBeUndefined();
    const three = block(fence(SOURCE, "visual three"));
    expect(three.dataset.visual).toBe(COPY_TOKEN);
    expect(three.dataset.visualKind).toBe("three");
  });

  it("U-2: ignores HTML a message wrote with a look-alike marker", () => {
    const { container } = mount(
      <MarkdownBlock
        text={
          '<div class="ohb-code-block" data-visual="guess"><pre><code>x</code></pre></div>'
        }
        visuals
      />,
    );
    expect(container.querySelector("[data-visual]")).not.toBeNull();
    expect(watching.size).toBe(0);
    expect(preOf(container).hidden).toBe(false);
  });
});

describe("while the answer is being written", () => {
  it("U-3: shows one line and never the source", () => {
    const text = `画一张图：\n\n${fence()}\n\n说明一\n\n说明二\n\n说明三`;
    const from = text.indexOf("```visual") + "```visual".length;
    const { container, update } = mount(
      <StreamingMarkdown text={text.slice(0, from)} visuals />,
    );
    for (let end = from; end <= text.length; end++) {
      update(<StreamingMarkdown text={text.slice(0, end)} visuals />);
      expect(preOf(container).hidden).toBe(true);
      expect(container.querySelectorAll(".ohb-visual-note")).toHaveLength(1);
      expect(noteOf(container)).toBe(
        "Drawing. It shows when the answer is done.",
      );
    }
    expect(blockOf(container).dataset.visualState).toBe("pending");
    expect(iframes(container)).toHaveLength(0);
    expect(watching.size).toBe(0);
  });
});

describe("running a finished visual", () => {
  it.each([
    "```visual\n<p>hi</p>",
    "~~~~visual\n<p>hi</p>\n~~~",
    "```visual\n<p>hi</p>\n~~~",
  ])("U-4: %j shows the source and why there is no drawing", (text) => {
    const { container } = mount(<MarkdownBlock text={text} visuals />);
    expect(preOf(container).hidden).toBe(false);
    expect(noteOf(container)).toBe(
      "The answer didn't finish, so there is no drawing.",
    );
    expect(watching.size).toBe(0);
    expect(iframes(container)).toHaveLength(0);
  });

  it("U-5: runs at the length limit and not above it", () => {
    const at = started(fence("x".repeat(VISUAL_LIMIT)));
    expect(blockOf(at.container).dataset.visualState).toBe("starting");
    at.update(
      <MarkdownBlock text={fence("x".repeat(VISUAL_LIMIT + 1))} visuals />,
    );
    intersect();
    expect(iframes(at.container)).toHaveLength(0);
    expect(preOf(at.container).hidden).toBe(false);
    expect(noteOf(at.container)).toBe(
      "Couldn't show this drawing: the code is over 50,000 characters",
    );
  });

  it("waits for the block to come near the stream's view", () => {
    const { container } = mount(
      <div className="ohb-stream">
        <MarkdownBlock text={fence()} visuals />
      </div>,
    );
    expect(blockOf(container).dataset.visualState).toBe("waiting");
    expect(heightOf(container)).toBe("240px");
    expect([...watching][0].options).toEqual({
      root: container.querySelector(".ohb-stream"),
      rootMargin: "100% 0px",
    });
    intersect(false);
    expect(iframes(container)).toHaveLength(0);
    intersect();
    expect(iframes(container)).toHaveLength(1);
    expect(watching.size).toBe(0);
  });

  it("U-6: an error before the start gives the source and the reason", () => {
    const { container, page } = started();
    post(page, { type: "error", message: "draw is not defined" });
    const failed = (): void => {
      expect(blockOf(container).dataset.visualState).toBe("failed");
      expect(iframes(container)).toHaveLength(0);
      expect(container.querySelector(".ohb-visual-toggle")).toBeNull();
      expect(preOf(container).hidden).toBe(false);
      expect(noteOf(container)).toBe(
        "Couldn't show this drawing: draw is not defined",
      );
    };
    failed();
    // A late start changes nothing, and neither does the old timer.
    post(page, { type: "ready", height: 300 });
    vi.advanceTimersByTime(10_000);
    failed();
  });

  it.each([false, true])(
    "stops a looping visual and restores its original source (ready: %s)",
    async (ready) => {
      const code = "<script>while (true) {}</script>";
      const { container } = mount(<MarkdownBlock text={fence(code)} visuals />);
      intersect();
      await vi.dynamicImportSettled();
      const [iframe] = iframes(container);
      expect(iframe.srcdoc).toContain("while (true) {__ohbabyCheckLoop();}");
      const page = iframe.contentWindow;
      if (ready) post(page, { type: "ready", height: 100 });
      post(page, { type: "loop" });
      expect(iframes(container)).toHaveLength(0);
      expect(blockOf(container).dataset.visualState).toBe("failed");
      expect(preOf(container).hidden).toBe(false);
      expect(preOf(container).textContent.trim()).toBe(code);
      expect(noteOf(container)).toBe(
        "Drawing stopped because a loop ran too long.",
      );
      expect(container.querySelector(".ohb-visual-toggle")).toBeNull();
    },
  );

  it("does not run unguarded code if parsing fails", async () => {
    const { container } = mount(
      <MarkdownBlock text={fence("<script>while (</script>")} visuals />,
    );
    intersect();
    await vi.dynamicImportSettled();
    expect(iframes(container)).toHaveLength(0);
    expect(preOf(container).hidden).toBe(false);
    expect(blockOf(container).dataset.visualState).toBe("failed");
  });

  it("does not start a removed block after loading the loop parser", async () => {
    const { container, update } = mount(
      <MarkdownBlock text={fence("<script>for (;;) {}</script>")} visuals />,
    );
    intersect();
    const block = blockOf(container);
    update(<p>gone</p>);
    await vi.dynamicImportSettled();
    expect(iframes(block)).toHaveLength(0);
    expect(block.dataset.visualState).toBeUndefined();
  });

  it("U-6: gives up after five seconds of silence", () => {
    const { container } = started();
    vi.advanceTimersByTime(4_999);
    expect(iframes(container)).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(iframes(container)).toHaveLength(0);
    expect(preOf(container).hidden).toBe(false);
    expect(noteOf(container)).toBe(
      "Couldn't show this drawing: it didn't start within 5 seconds",
    );
  });

  it("U-7: an error after the start keeps the drawing", () => {
    const { container, page } = started();
    post(page, { type: "ready", height: 300 });
    vi.advanceTimersByTime(10_000);
    expect(noteOf(container)).toBeUndefined();
    post(page, { type: "error", message: "click failed" });
    expect(iframes(container)).toHaveLength(1);
    expect(preOf(container).hidden).toBe(true);
    expect(blockOf(container).dataset.visualState).toBe("ready");
    expect(noteOf(container)).toBe(
      "Something in this drawing failed: click failed",
    );
  });

  it.each([
    [300, "300px"],
    [5000, "720px"],
    [0, "100px"],
    [Number.NaN, "100px"],
    ["300", "100px"],
  ])("U-8: a reported height of %j gives %s", (height, expected) => {
    const { container, page } = started();
    post(page, { type: "ready", height: 100 });
    post(page, { type: "height", height });
    expect(heightOf(container)).toBe(expected);
  });

  it("U-8: starts at the waiting height when the first height is no use", () => {
    const { container, page } = started();
    post(page, { type: "ready", height: 0 });
    expect(blockOf(container).dataset.visualState).toBe("ready");
    expect(heightOf(container)).toBe("240px");
  });

  it("U-9: ignores other windows and unknown messages", () => {
    const { container, page } = started();
    post(window, { type: "ready", height: 300 });
    post(null, { type: "error", message: "forged" });
    for (const data of [null, undefined, "ready", { type: "other" }, 1])
      post(page, data);
    post(page, { type: "error", message: { toString: "x" } });
    expect(blockOf(container).dataset.visualState).toBe("starting");
    expect(noteOf(container)).toBeUndefined();
  });

  it("U-10: shows the reason as text, at most 300 characters of it", () => {
    const { container, page } = started();
    post(page, { type: "ready", height: 300 });
    post(page, { type: "error", message: "<img src=x onerror=alert(1)>" });
    expect(container.querySelector("img")).toBeNull();
    expect(noteOf(container)).toContain("<img src=x onerror=alert(1)>");
    post(page, { type: "error", message: "e".repeat(1_000) });
    expect(/e+$/u.exec(noteOf(container) ?? "")?.[0]).toHaveLength(300);
  });

  it("U-11: the toggle keeps the iframe, and Copy gives the source", async () => {
    const { container, page } = started();
    expect(container.querySelector(".ohb-visual-toggle")).toBeNull();
    post(page, { type: "ready", height: 300 });
    const [iframe] = iframes(container);
    const toggle = required(
      container.querySelector<HTMLButtonElement>(".ohb-visual-toggle"),
    );
    const frame = required(
      container.querySelector<HTMLElement>(".ohb-visual-frame"),
    );
    expect(toggle.getAttribute("aria-label")).toBe("Show code");
    toggle.click();
    expect([frame.hidden, preOf(container).hidden]).toEqual([true, false]);
    expect(toggle.getAttribute("aria-label")).toBe("Show diagram");
    toggle.click();
    expect([frame.hidden, preOf(container).hidden]).toEqual([false, true]);
    expect(iframes(container)).toEqual([iframe]);
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".ohb-code-copy")?.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(SOURCE);
  });

  it("U-16: the sandbox allows scripts and nothing else", () => {
    const { container } = started();
    const [iframe] = iframes(container);
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.title).toBe("Interactive visual");
    expect(iframe.srcdoc.endsWith(SOURCE)).toBe(true);
  });
});

describe("3D visuals", () => {
  const text = fence(SOURCE, "visual three");

  /** Mounts `count` answers with one 3D visual each. */
  function mountThree(count: number): HTMLElement[] {
    const { container } = mount(
      <div className="ohb-stream">
        {Array.from({ length: count }, (_, index) => (
          <MarkdownBlock key={index} text={text} visuals />
        ))}
      </div>,
    );
    return [...container.querySelectorAll<HTMLElement>(".ohb-code-block")];
  }
  /** Scrolls one visual onto or off the screen. */
  function look(block: HTMLElement, isIntersecting = true): void {
    for (const observer of [...watching]) {
      if (observer.target && block.contains(observer.target))
        observer.callback([{ isIntersecting }]);
    }
  }
  /** Waits until Three.js was asked for `times` times, then for the start. */
  async function loaded(times: number): Promise<void> {
    // waitFor advances fake timers, including the pending eviction and
    // the startup timeout. Only resolve the outstanding imports here.
    await vi.dynamicImportSettled();
    expect(loadThree).toHaveBeenCalledTimes(times);
  }
  /** Lets the queued count run. */
  const recount = (): void => {
    vi.advanceTimersByTime(1);
  };
  const ready = (block: HTMLElement, height: number): void => {
    post(iframes(block)[0].contentWindow, { type: "ready", height });
  };
  const runs = (blocks: readonly HTMLElement[]): boolean[] =>
    blocks.map((block) => iframes(block).length === 1);
  /** Starts each visual in turn and scrolls past it. */
  async function visit(blocks: readonly HTMLElement[]): Promise<void> {
    for (const [index, block] of blocks.entries()) {
      look(block);
      await loaded(index + 1);
      ready(block, 300 + index);
      look(block, false);
    }
    recount();
  }

  it("starts on screen only, with Three.js in its page", async () => {
    const [block] = mountThree(1);
    expect([...watching][0].options).toEqual({
      root: document.querySelector(".ohb-stream"),
      rootMargin: "0px",
    });
    look(block, false);
    expect(loadThree).not.toHaveBeenCalled();
    look(block);
    await loaded(1);
    expect(block.dataset.visualState).toBe("starting");
    expect(iframes(block)[0].srcdoc).toContain("<script>/* THREE */</script>");
    expect(iframes(block)[0].getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("U-6: the five seconds leave out loading Three.js", async () => {
    const [block] = mountThree(1);
    look(block);
    vi.advanceTimersByTime(10_000);
    expect(block.dataset.visualState).toBe("waiting");
    await loaded(1);
    vi.advanceTimersByTime(4_999);
    expect(block.dataset.visualState).toBe("starting");
    vi.advanceTimersByTime(1);
    expect(block.dataset.visualState).toBe("failed");
    expect(watching.size).toBe(0);
  });

  it("shows the source when Three.js does not load", async () => {
    loadThree.mockImplementationOnce(() => {
      throw new Error("offline");
    });
    const [block] = mountThree(1);
    look(block);
    await loaded(1);
    expect(block.dataset.visualState).toBe("failed");
    expect(preOf(document).hidden).toBe(false);
    expect(noteOf(block)).toBe(
      "Couldn't show this drawing: Three.js failed to load",
    );
    expect(iframes(block)).toHaveLength(0);
    expect(watching.size).toBe(0);
  });

  it("U-12: unmounting while Three.js loads creates no iframe", async () => {
    const { container, update } = mount(<MarkdownBlock text={text} visuals />);
    const block = blockOf(container);
    look(block);
    update(<p>gone</p>);
    await loaded(1);
    vi.advanceTimersByTime(10_000);
    expect(iframes(block)).toHaveLength(0);
    expect(block.dataset.visualState).toBeUndefined();
    expect(watching.size).toBe(0);
  });

  it("leaving the screen while Three.js loads puts the start off", async () => {
    const [block] = mountThree(1);
    look(block);
    look(block, false);
    await loaded(1);
    expect(iframes(block)).toHaveLength(0);
    expect(block.dataset.visualState).toBe("waiting");
    look(block);
    await loaded(2);
    expect(iframes(block)).toHaveLength(1);
  });

  it("coming back while Three.js loads starts it once", async () => {
    const [block] = mountThree(1);
    look(block);
    look(block, false);
    look(block);
    await loaded(1);
    expect(iframes(block)).toHaveLength(1);
    expect(loadThree).toHaveBeenCalledTimes(1);
  });

  it("U-13: a fifth one releases the longest unseen, which can return", async () => {
    const blocks = mountThree(5);
    await visit(blocks.slice(0, 4));
    expect(runs(blocks)).toEqual([true, true, true, true, false]);
    // Seen again, so the second is now the longest unseen.
    look(blocks[0]);
    look(blocks[0], false);
    look(blocks[4]);
    await loaded(5);
    recount();
    expect(runs(blocks)).toEqual([true, false, true, true, true]);
    expect(blocks[1].dataset.visualState).toBe("waiting");
    expect(heightOf(blocks[1])).toBe("301px");
    expect(preOf(blocks[1].parentElement ?? document).hidden).toBe(true);

    look(blocks[1]);
    await loaded(6);
    recount();
    expect(heightOf(blocks[1])).toBe("301px");
    expect(runs(blocks)).toEqual([true, true, false, true, true]);
    ready(blocks[1], 301);
    expect(blocks[1].dataset.visualState).toBe("ready");
    expect(blocks[1].querySelectorAll(".ohb-visual-toggle")).toHaveLength(1);
  });

  it("U-13: keeps one that comes into view in the same scroll", async () => {
    const blocks = mountThree(5);
    await visit(blocks.slice(0, 4));
    const [iframe] = iframes(blocks[0]);
    look(blocks[4]);
    await loaded(5);
    look(blocks[0]);
    recount();
    expect(runs(blocks)).toEqual([true, false, true, true, true]);
    expect(iframes(blocks[0])).toEqual([iframe]);
  });

  it("U-14: keeps all that are visible, and counts again when one leaves", async () => {
    const blocks = mountThree(5);
    for (const [index, block] of blocks.entries()) {
      look(block);
      await loaded(index + 1);
    }
    recount();
    expect(runs(blocks)).toEqual([true, true, true, true, true]);
    look(blocks[2], false);
    recount();
    expect(runs(blocks)).toEqual([true, true, false, true, true]);
  });

  it("a visual removed from the page gives its place back", async () => {
    const { container, update } = mount(<MarkdownBlock text={text} visuals />);
    look(blockOf(container));
    await loaded(1);
    update(
      <>
        {[1, 2, 3, 4].map((key) => (
          <MarkdownBlock key={key} text={text} visuals />
        ))}
      </>,
    );
    const blocks = [
      ...container.querySelectorAll<HTMLElement>(".ohb-code-block"),
    ];
    for (const [index, block] of blocks.entries()) {
      look(block);
      await loaded(index + 2);
      look(block, false);
    }
    recount();
    expect(runs(blocks)).toEqual([true, true, true, true]);
  });

  it("released behind its code, it keeps the toggle and runs again", async () => {
    const blocks = mountThree(5);
    look(blocks[0]);
    await loaded(1);
    ready(blocks[0], 300);
    const toggle = required(
      blocks[0].querySelector<HTMLButtonElement>(".ohb-visual-toggle"),
    );
    toggle.click();
    // The hidden frame has no box, so the browser reports it off screen.
    look(blocks[0], false);
    for (const [index, block] of blocks.slice(1).entries()) {
      look(block);
      await loaded(index + 2);
    }
    recount();
    expect(runs(blocks)).toEqual([false, true, true, true, true]);
    const pre = required(blocks[0].querySelector("pre"));
    expect(pre.hidden).toBe(false);
    expect(toggle.isConnected).toBe(true);

    toggle.click();
    look(blocks[0]);
    await loaded(6);
    // A page that now fails leaves the source and nothing to switch to.
    post(iframes(blocks[0])[0].contentWindow, {
      type: "error",
      message: "no WebGL",
    });
    expect(blocks[0].dataset.visualState).toBe("failed");
    expect(pre.hidden).toBe(false);
    expect(toggle.isConnected).toBe(false);
  });

  it("the limit leaves ordinary visuals alone", () => {
    const { container } = mount(
      <MarkdownBlock
        text={Array.from({ length: 6 }, () => fence()).join("\n\n")}
        visuals
      />,
    );
    intersect();
    recount();
    expect(iframes(container)).toHaveLength(6);
    expect(watching.size).toBe(0);
    expect(loadThree).not.toHaveBeenCalled();
  });
});

describe("React updates", () => {
  it("U-12: StrictMode leaves one iframe and one note", () => {
    const { container } = mount(
      <StrictMode>
        <MarkdownBlock text={fence()} visuals />
      </StrictMode>,
    );
    expect(watching.size).toBe(1);
    intersect();
    expect(iframes(container)).toHaveLength(1);
    expect(container.querySelectorAll(".ohb-visual-note")).toHaveLength(1);
  });

  it("U-12: the same text keeps the iframe; new text replaces it", () => {
    const { container, page, update } = started();
    post(page, { type: "ready", height: 300 });
    const [iframe] = iframes(container);
    update(<MarkdownBlock text={fence()} visuals />);
    expect(iframes(container)).toEqual([iframe]);

    update(<MarkdownBlock text={fence("<p>new</p>")} visuals />);
    expect(iframes(container)).toHaveLength(0);
    expect(watching.size).toBe(1);
    intersect();
    expect(iframes(container)).toHaveLength(1);
    expect(iframes(container)[0]).not.toBe(iframe);
  });

  it.each(["waiting", "starting"])(
    "U-12: unmounting while %s leaves nothing behind",
    (state) => {
      const { container, update } = mount(
        <MarkdownBlock text={fence()} visuals />,
      );
      if (state === "starting") intersect();
      const block = blockOf(container);
      expect(block.dataset.visualState).toBe(state);
      const page = iframes(container)[0]?.contentWindow;
      update(<p>gone</p>);
      expect(watching.size).toBe(0);
      vi.advanceTimersByTime(10_000);
      if (page) post(page, { type: "ready", height: 300 });
      // A timer or listener still alive would have set a state again.
      expect(block.dataset.visualState).toBeUndefined();
      expect(block.querySelector("iframe, .ohb-visual-note")).toBeNull();
    },
  );

  it("U-17: hides the source in the layout phase of the first render", () => {
    const seen: boolean[] = [];
    function Probe(): ReactElement {
      // Runs after the child's layout effects and before the paint.
      useLayoutEffect(() => {
        seen.push(preOf(document).hidden);
      }, []);
      return <MarkdownBlock text={fence()} visuals />;
    }
    mount(<Probe />);
    expect(seen).toEqual([true]);
  });

  it("U-19: does nothing unless asked", () => {
    const { container, update } = mount(<MarkdownBlock text={fence()} />);
    const plain = (): void => {
      expect(preOf(container).hidden).toBe(false);
      expect(blockOf(container).dataset.visualState).toBeUndefined();
      expect(container.querySelector(".ohb-visual-note")).toBeNull();
      expect(watching.size).toBe(0);
    };
    plain();
    update(<StreamingMarkdown text={fence()} />);
    plain();
  });

  it("runs in assistant answers, not in compaction summaries", () => {
    const row = (role: "assistant" | "system"): ReactElement => (
      <MessageRow
        key={role}
        message={{
          id: role,
          role,
          createdAt: "2027-01-01T00:00:00Z",
          status: "completed",
          parts: [
            {
              type: "text",
              text: fence(),
              ...(role === "system"
                ? { metadata: { kind: "context-compaction" } }
                : {}),
            },
          ],
        }}
      />
    );
    const { container, update } = mount(row("assistant"));
    expect(blockOf(container).dataset.visualState).toBe("waiting");
    update(row("system"));
    expect(blockOf(container).dataset.visualState).toBeUndefined();
    expect(preOf(container).hidden).toBe(false);
  });
});

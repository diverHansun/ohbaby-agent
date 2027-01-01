import { t } from "../../i18n/index.js";
import { addViewToggle } from "./markdown-mermaid.js";
import { buildVisualDocument } from "./visual-document.js";

/**
 * `visual` code blocks in finished answers run as small interactive pages, by
 * progressive enhancement like Mermaid: the source `<pre>` stays in the DOM,
 * hidden, so Copy and the code view keep working, and it comes back with a
 * reason when the page does not start.
 *
 * The model's script is untrusted. It runs in an iframe without
 * `allow-same-origin`, which would let it read this page's access token.
 *
 * This file must not import the Markdown renderer, which imports it.
 */

/** Longer sources stay as code. */
export const VISUAL_LIMIT = 50_000;
const START_TIMEOUT_MS = 5_000;
const WAITING_HEIGHT = 240;
const MAX_HEIGHT = 720;
const MAX_REASON = 300;
/** Browsers drop the oldest WebGL context when a page holds too many. */
const MAX_THREE = 4;

const words = (lang: string | undefined): readonly string[] =>
  lang?.trim().toLowerCase().split(/\s+/u) ?? [];

/** The first word of a code fence's info string is `visual`. */
export function isVisualLang(lang: string | undefined): boolean {
  return words(lang)[0] === "visual";
}

/** `visual three` asks for Three.js. */
export function needsThree(lang: string | undefined): boolean {
  return isVisualLang(lang) && words(lang)[1] === "three";
}

interface ThreeVisual {
  readonly isVisible: () => boolean;
  /** Removes the iframe and keeps its place. */
  readonly release: () => void;
}

/** The 3D visuals running anywhere on the page, the longest unseen first. */
const running: ThreeVisual[] = [];
let recount: number | undefined;

function forget(visual: ThreeVisual): boolean {
  const index = running.indexOf(visual);
  if (index < 0) return false;
  running.splice(index, 1);
  return true;
}

/**
 * Releases what is over the limit and off screen. One scroll reports to each
 * visual in turn, so this waits for all of them: otherwise it could release
 * one that has just come into view.
 */
function queueRecount(): void {
  window.clearTimeout(recount);
  recount = window.setTimeout(() => {
    while (running.length > MAX_THREE) {
      const unseen = running.find((visual) => !visual.isVisible());
      if (!unseen) return;
      forget(unseen);
      unseen.release();
    }
  });
}

/** The Three.js script, or undefined when it cannot be loaded. */
async function fetchThree(): Promise<string | undefined> {
  try {
    return (await import("./visual-three.js")).loadThreeSource();
  } catch {
    return undefined;
  }
}

/** The untouched blocks under `root` that carry this page's `token`. */
function genuineBlocks(
  root: HTMLElement,
  token: string,
): { block: HTMLElement; pre: HTMLElement }[] {
  return [
    ...root.querySelectorAll<HTMLElement>(".ohb-code-block[data-visual]"),
  ].flatMap((block) => {
    const pre = block.querySelector<HTMLElement>(":scope > pre");
    return pre && block.dataset.visual === token && !block.dataset.visualState
      ? [{ block, pre }]
      : [];
  });
}

function addNote(pre: HTMLElement): HTMLParagraphElement {
  const note = document.createElement("p");
  note.className = "ohb-visual-note";
  note.hidden = true;
  pre.before(note);
  return note;
}

/** While the answer is being written: one line instead of the source. */
export function showPendingVisuals(root: HTMLElement, token: string): void {
  for (const { block, pre } of genuineBlocks(root, token)) {
    const note = addNote(pre);
    note.textContent = t("shared.visualDrawing");
    note.hidden = false;
    pre.hidden = true;
    block.dataset.visualState = "pending";
  }
}

/** Runs one finished block; the returned function puts the code back. */
function enhanceBlock(block: HTMLElement, pre: HTMLElement): () => void {
  const code = pre.textContent.replace(/\n$/u, "");
  const note = addNote(pre);
  const frame = document.createElement("div");
  frame.className = "ohb-visual-frame";
  frame.style.height = `${String(WAITING_HEIGHT)}px`;
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.title = t("shared.visual");
  let observer: IntersectionObserver | undefined;
  let timer: number | undefined;
  let toggle: HTMLButtonElement | undefined;
  const isThree = block.dataset.visualKind === "three";
  let guarded: string | undefined;
  let visible = false;
  let loading = false;

  const showNote = (text: string): void => {
    note.textContent = text;
    note.hidden = false;
  };
  const halt = (): void => {
    window.clearTimeout(timer);
    window.removeEventListener("message", onMessage);
    iframe.remove();
  };
  const self: ThreeVisual = {
    isVisible: () => visible,
    // The toggle stays: the reader may be looking at the code.
    release: () => {
      halt();
      iframe.removeAttribute("srcdoc");
      note.hidden = true;
      block.dataset.visualState = "waiting";
    },
  };
  const stop = (): void => {
    observer?.disconnect();
    visible = false;
    halt();
    forget(self);
    frame.remove();
    toggle?.remove();
  };
  const fail = (text: string): void => {
    stop();
    pre.hidden = false;
    showNote(text);
    block.dataset.visualState = "failed";
  };
  const setHeight = (height: unknown): void => {
    // A hidden page reports 0: keep the height it had.
    if (typeof height !== "number" || !Number.isFinite(height) || height <= 0)
      return;
    frame.style.height = `${String(Math.min(height, MAX_HEIGHT))}px`;
  };
  function onMessage(event: MessageEvent): void {
    if (event.source !== iframe.contentWindow) return;
    const { type, height, message } = (event.data ?? {}) as Record<
      string,
      unknown
    >;
    const starting = block.dataset.visualState === "starting";
    if (type === "loop") {
      fail(t("shared.visualLoop"));
    } else if (type === "ready" && starting) {
      window.clearTimeout(timer);
      setHeight(height);
      toggle ??= addViewToggle(block, frame, pre, "ohb-visual-toggle");
      block.dataset.visualState = "ready";
    } else if (type === "height") {
      setHeight(height);
    } else if (type === "error" && typeof message === "string") {
      const reason = message.slice(0, MAX_REASON);
      if (starting) fail(t("shared.visualFailed", { reason }));
      else showNote(t("shared.visualError", { reason }));
    }
  }
  const start = (three?: string): void => {
    const style = getComputedStyle(document.documentElement);
    const html = buildVisualDocument({
      code: guarded ?? code,
      theme: {
        fontUi: style.getPropertyValue("--font-ui").trim(),
        text: style.getPropertyValue("--text").trim(),
      },
      three,
    });
    block.dataset.visualState = "starting";
    window.addEventListener("message", onMessage);
    frame.append(iframe);
    // Give the sandbox its viewport before its first script measures a canvas.
    // In Chrome an iframe started before layout can report a width of zero.
    void iframe.clientWidth;
    iframe.srcdoc = html;
    timer = window.setTimeout(() => {
      fail(t("shared.visualFailed", { reason: t("shared.visualTimeout") }));
    }, START_TIMEOUT_MS);
  };
  // Cleanup can remove the frame during either dynamic import.
  const mounted = (): boolean => frame.isConnected;
  const prepare = async (): Promise<void> => {
    if (loading || running.includes(self)) return;
    loading = true;
    try {
      // Keep both parsers off the initial path. A do loop also contains
      // "while". Character references can encode a keyword in an attribute.
      if (guarded === undefined && /\b(for|while)\b|&#/u.test(code)) {
        const { guardVisualLoops } = await import("./visual-loops.js");
        if (!mounted()) return;
        guarded = guardVisualLoops(code);
      }
    } catch (error) {
      if (mounted())
        fail(
          t("shared.visualFailed", {
            reason: String(error).slice(0, MAX_REASON),
          }),
        );
      return;
    }
    const three = isThree ? await fetchThree() : undefined;
    loading = false;
    if (!mounted() || (isThree && !visible)) return;
    if (isThree && three === undefined) {
      fail(t("shared.visualFailed", { reason: t("shared.visualThree") }));
      return;
    }
    start(three);
    if (isThree) {
      running.push(self);
      queueRecount();
    }
  };
  const onSight = (isVisible: boolean): void => {
    visible = isVisible;
    if (visible) {
      void prepare();
      return;
    }
    // Seen until now, so it is the last in line to be released.
    if (forget(self)) running.push(self);
    queueRecount();
  };

  if (block.dataset.visualOpen !== undefined) {
    fail(t("shared.visualUnfinished"));
  } else if (code.length > VISUAL_LIMIT) {
    fail(t("shared.visualFailed", { reason: t("shared.visualTooLong") }));
  } else {
    pre.hidden = true;
    note.before(frame);
    block.dataset.visualState = "waiting";
    // One screen above and below, or only what is on screen for 3D, which is
    // watched for as long as it exists. The margin only works against the
    // element that scrolls, so the root has to be the stream itself.
    observer = new IntersectionObserver(
      (entries) => {
        if (isThree) {
          onSight(entries.at(-1)?.isIntersecting === true);
        } else if (entries.some((entry) => entry.isIntersecting)) {
          observer?.disconnect();
          void prepare();
        }
      },
      {
        root: block.closest(".ohb-stream"),
        rootMargin: isThree ? "0px" : "100% 0px",
      },
    );
    observer.observe(frame);
  }

  return () => {
    stop();
    note.remove();
    pre.hidden = false;
    delete block.dataset.visualState;
  };
}

/**
 * Runs the genuine `visual` blocks under `root` as each comes near the
 * screen, or onto it for 3D. Call it in a layout effect, so the source is
 * hidden before the first paint. Only blocks carrying this page's `token`
 * count, so HTML a model wrote with a look-alike marker is ignored.
 */
export function enhanceVisuals(
  root: HTMLElement,
  token: string,
): { cancel: () => void } {
  const disposers = genuineBlocks(root, token).map(({ block, pre }) =>
    enhanceBlock(block, pre),
  );
  return {
    cancel: (): void => {
      for (const dispose of disposers) dispose();
    },
  };
}

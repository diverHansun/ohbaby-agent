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

  const showNote = (text: string): void => {
    note.textContent = text;
    note.hidden = false;
  };
  const stop = (): void => {
    observer?.disconnect();
    window.clearTimeout(timer);
    window.removeEventListener("message", onMessage);
    frame.remove();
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
    if (type === "ready" && starting) {
      window.clearTimeout(timer);
      setHeight(height);
      toggle = addViewToggle(block, frame, pre, "ohb-visual-toggle");
      block.dataset.visualState = "ready";
    } else if (type === "height") {
      setHeight(height);
    } else if (type === "error" && typeof message === "string") {
      const reason = message.slice(0, MAX_REASON);
      if (starting) fail(t("shared.visualFailed", { reason }));
      else showNote(t("shared.visualError", { reason }));
    }
  }
  const start = (): void => {
    observer?.disconnect();
    const style = getComputedStyle(document.documentElement);
    iframe.srcdoc = buildVisualDocument({
      code,
      theme: {
        fontUi: style.getPropertyValue("--font-ui").trim(),
        text: style.getPropertyValue("--text").trim(),
      },
    });
    block.dataset.visualState = "starting";
    window.addEventListener("message", onMessage);
    frame.append(iframe);
    timer = window.setTimeout(() => {
      fail(t("shared.visualFailed", { reason: t("shared.visualTimeout") }));
    }, START_TIMEOUT_MS);
  };

  if (block.dataset.visualOpen !== undefined) {
    fail(t("shared.visualUnfinished"));
  } else if (code.length > VISUAL_LIMIT) {
    fail(t("shared.visualFailed", { reason: t("shared.visualTooLong") }));
  } else {
    pre.hidden = true;
    note.before(frame);
    block.dataset.visualState = "waiting";
    // One screen above and below. The margin only works against the element
    // that scrolls, so the root has to be the stream itself.
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) start();
      },
      { root: block.closest(".ohb-stream"), rootMargin: "100% 0px" },
    );
    observer.observe(frame);
  }

  return () => {
    stop();
    toggle?.remove();
    note.remove();
    pre.hidden = false;
    delete block.dataset.visualState;
  };
}

/**
 * Runs the genuine `visual` blocks under `root` as each comes near the
 * screen. Call it in a layout effect, so the source is hidden before the
 * first paint. Only blocks carrying this page's `token` count, so HTML a
 * model wrote with a look-alike marker is ignored.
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

import { t } from "../../i18n/index.js";
import {
  prepareVisualFile,
  VisualFileError,
  type PreparedVisual,
  type VisualFailure,
} from "./visual-file.js";

const START_TIMEOUT_MS = 5_000;
const MAX_REASON = 300;

export interface VisualSource {
  /** Names one run. A new id restarts even when the text is the same. */
  readonly id: string;
  /** The file as it is on disk. */
  readonly text: string;
  /** Used when the page has no title of its own. */
  readonly title?: string;
}

export interface VisualHandlers {
  /** The page has started and had a chance to paint. */
  readonly onReady?: (id: string) => void;
  /** The page is gone. Also after `onReady`, when a loop runs too long. */
  readonly onFail?: (id: string, failure: VisualFailure) => void;
  /** A script failed after `onReady`. The page stays. */
  readonly onError?: (id: string, message: string) => void;
}

/**
 * Runs one page in `container` until the returned function is called. It is
 * laid out at full size but transparent and inert until it is ready; from then
 * on the same iframe is simply visible. Never moves it: that would reload it.
 */
export function startVisual(
  container: HTMLElement,
  { id, text, title }: VisualSource,
  { onReady, onFail, onError }: VisualHandlers,
): () => void {
  const iframe = document.createElement("iframe");
  // Without `allow-same-origin`, which would expose this page's access token.
  iframe.setAttribute("sandbox", "allow-scripts");
  // A page brings its own colours. Without them it gets what a browser gives
  // a page, not the app's dark background behind black text.
  iframe.style.cssText =
    "position:absolute;inset:0;width:100%;height:100%;border:0;background:Canvas;color-scheme:light;opacity:0;pointer-events:none";
  iframe.inert = true;
  iframe.tabIndex = -1;

  let prepared: PreparedVisual | undefined;
  let state: "waiting" | "starting" | "ready" | "stopped" = "waiting";
  let painted = false;
  let remaining = START_TIMEOUT_MS;
  let since = 0;
  let timer: number | undefined;

  const stop = (): void => {
    state = "stopped";
    window.clearTimeout(timer);
    window.removeEventListener("message", onMessage);
    document.removeEventListener("visibilitychange", onVisibility);
    iframe.remove();
  };
  const fail = (failure: VisualFailure): void => {
    stop();
    onFail?.(id, failure);
  };
  const reveal = (): void => {
    state = "ready";
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisibility);
    iframe.style.opacity = "";
    iframe.style.pointerEvents = "";
    iframe.inert = false;
    iframe.removeAttribute("tabindex");
    onReady?.(id);
  };
  const mount = ({ html, title: own }: PreparedVisual): void => {
    state = "starting";
    iframe.title = own ?? title ?? t("shared.visual");
    window.addEventListener("message", onMessage);
    container.append(iframe);
    // Give the page its viewport before its first script measures a canvas.
    // In Chrome an iframe started before layout can report a width of zero.
    void iframe.clientWidth;
    iframe.srcdoc = html;
  };
  /** Starts or carries on, unless the browser has stopped painting. */
  const resume = (): void => {
    if (document.hidden) return;
    if (state === "waiting" && prepared) mount(prepared);
    if (painted) {
      reveal();
      return;
    }
    if (timer !== undefined) return;
    since = performance.now();
    timer = window.setTimeout(() => {
      fail({ kind: "timeout" });
    }, remaining);
  };
  function onVisibility(): void {
    if (!document.hidden) {
      resume();
    } else if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
      remaining -= performance.now() - since;
    }
  }
  function onMessage(event: MessageEvent): void {
    if (event.source !== iframe.contentWindow) return;
    const { type, message } = (event.data ?? {}) as Record<string, unknown>;
    if (type === "loop") {
      fail({ kind: "loop" });
    } else if (type === "ready" && state === "starting") {
      painted = true;
      if (!document.hidden) reveal();
    } else if (type === "error" && typeof message === "string") {
      const detail = message.slice(0, MAX_REASON);
      if (state === "starting") fail({ kind: "error", detail });
      else onError?.(id, detail);
    }
  }

  document.addEventListener("visibilitychange", onVisibility);
  resume();
  prepareVisualFile(text).then(
    (result) => {
      if (state === "stopped") return;
      prepared = result;
      resume();
    },
    (error: unknown) => {
      if (state === "stopped") return;
      fail(
        error instanceof VisualFileError
          ? error.failure
          : { kind: "error", detail: String(error).slice(0, MAX_REASON) },
      );
    },
  );
  return stop;
}

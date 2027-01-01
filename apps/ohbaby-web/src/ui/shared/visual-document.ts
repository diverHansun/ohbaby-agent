/**
 * Builds the page a `visual` block runs in. The page is a sandboxed iframe's
 * `srcdoc`: the policy keeps it offline, the runtime reports to the chat, and
 * the model's HTML comes last, so an unclosed tag cannot swallow the rest.
 */

export const VISUAL_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/**
 * Defines the check that `guardVisualLoops` puts in every loop. `onLoop` is
 * the script to run once, when a loop has used up its time.
 */
export function loopCheckScript(onLoop: string): string {
  return `
  // The parent timer cannot interrupt a loop on a shared UI thread. Give
  // each synchronous turn its own budget, including clicks and animation frames.
  let deadline, checks = 0, stopped = false;
  globalThis.__ohbabyCheckLoop = () => {
    // Reading the clock on every pixel is expensive. Sample every 16 steps.
    if (!stopped) {
      if (checks++ % 16 !== 0) return;
      const now = performance.now();
      if (deadline === undefined) {
        deadline = now + 250;
        queueMicrotask(() => { deadline = undefined; checks = 0; });
      }
      if (now < deadline) return;
      stopped = true;
      ${onLoop}
    }
    throw new Error("Visual loop timed out");
  };`;
}

/**
 * Reports to the host page through `send`. Failed images and fonts do not
 * bubble to `window`, so they are not errors here.
 */
export const VISUAL_REPORTS = `
  const send = (message) => parent.postMessage(message, "*");${loopCheckScript(
    'send({ type: "loop" });',
  )}
  addEventListener("error", (event) => {
    if (/^ResizeObserver loop/.test(event.message)) return;
    send({ type: "error", message: String(event.message) });
  });
  addEventListener("unhandledrejection", (event) => {
    send({ type: "error", message: String(event.reason?.message ?? event.reason) });
  });`;

/**
 * Adds `ready` and `height` for the chat. The height is the content's own, not
 * the viewport's, so the iframe can shrink again. `ready` measures directly:
 * a ResizeObserver does not fire in an iframe that is off screen.
 */
const RUNTIME = `(() => {${VISUAL_REPORTS}
  const height = () => Math.ceil(Math.max(
    document.documentElement.getBoundingClientRect().height,
    document.body.scrollHeight,
  ));
  addEventListener("load", () => {
    send({ type: "ready", height: height() });
    const observer = new ResizeObserver(() => send({ type: "height", height: height() }));
    observer.observe(document.documentElement);
    observer.observe(document.body);
  });
})();`;

export interface VisualTheme {
  readonly fontUi: string;
  readonly text: string;
}

/**
 * Only text defaults come from ohbaby, and the model's CSS can override them.
 * Controls keep the browser's look unless the model styles them. `three` is
 * the Three.js script, for the visuals that ask for it.
 */
export function buildVisualDocument({
  code,
  theme,
  three,
}: {
  readonly code: string;
  readonly theme: VisualTheme;
  readonly three?: string;
}): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${VISUAL_POLICY}">
<style>
:root { --font-ui: ${theme.fontUi}; --text: ${theme.text}; }
body { margin: 0; padding: 0; background: transparent; color: var(--text); font: 14px/1.5 var(--font-ui); }
</style>
<script>${RUNTIME}</script>${three ? `\n<script>${three}</script>` : ""}
</head>
<body>
${code}`;
}

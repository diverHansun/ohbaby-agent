/** Shared offline policy and runtime for session Visual pages. */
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

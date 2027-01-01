import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { buildVisualPreview } from "./visual-file-page.js";

const page = buildVisualPreview(
  "<!doctype html><html><head></head><body></body></html>",
  15,
);

describe("buildVisualPreview", () => {
  it("U-15: blocks outside resources", () => {
    const policy =
      /http-equiv="Content-Security-Policy" content="([^"]*)"/u.exec(page)?.[1];
    expect(policy?.split("; ")).toEqual([
      "default-src 'none'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      "img-src data: blob:",
      "font-src data:",
      "form-action 'none'",
      "base-uri 'none'",
    ]);
  });

  it("the chat page blocks iframe navigation", () => {
    const index = readFileSync(
      new URL("../../../index.html", import.meta.url),
      "utf8",
    );
    expect(index).toContain(
      `<meta http-equiv="Content-Security-Policy" content="frame-src 'none'" />`,
    );
  });
});

/** Runs the page's own script with stand-ins for the browser. */
function runtime(): {
  fire: (type: string, event?: object) => void;
  sent: unknown[];
} {
  const listeners = new Map<string, ((event: object) => void)[]>();
  const sent: unknown[] = [];
  const script = /<script>([\s\S]*?)<\/script>/u.exec(page)?.[1] ?? "";
  runInNewContext(script, {
    addEventListener: (
      type: string,
      listener: (event: object) => void,
    ): void => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    requestAnimationFrame: (callback: () => void): void => {
      callback();
    },
    parent: {
      postMessage: (message: object): void => {
        sent.push({ ...message });
      },
    },
  });
  return {
    sent,
    fire: (type, event = {}) =>
      listeners.get(type)?.forEach((fn) => {
        fn(event);
      }),
  };
}
describe("preview runtime", () => {
  it("reports readiness without resizing the host", () => {
    const view = runtime();
    view.fire("load");
    expect(view.sent).toEqual([{ type: "ready" }]);
  });

  it("reports script errors and unhandled rejections", () => {
    const view = runtime();
    view.fire("error", { message: "Uncaught ReferenceError: x" });
    view.fire("unhandledrejection", { reason: new Error("late") });
    view.fire("unhandledrejection", { reason: "plain" });
    expect(view.sent).toEqual([
      { type: "error", message: "Uncaught ReferenceError: x" },
      { type: "error", message: "late" },
      { type: "error", message: "plain" },
    ]);
  });

  it("U-18: a ResizeObserver loop notice is not an error", () => {
    const view = runtime();
    view.fire("error", {
      message: "ResizeObserver loop completed with undelivered notifications.",
    });
    view.fire("error", { message: "ResizeObserver loop limit exceeded" });
    expect(view.sent).toEqual([]);
  });
});

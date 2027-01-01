import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { buildVisualDocument } from "./visual-document.js";

const CODE = "<p>切线</p><script>draw()</script><!-- unclosed";
const page = buildVisualDocument({
  code: CODE,
  theme: { fontUi: '"Test Sans", sans-serif', text: "black" },
});

describe("buildVisualDocument", () => {
  it("U-15: orders the policy, styles, runtime and source", () => {
    const order = [
      "default-src 'none'",
      "<style>",
      "parent.postMessage",
      CODE,
    ].map((part) => page.indexOf(part));
    expect(order).not.toContain(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(page.endsWith(CODE)).toBe(true);
  });

  it("U-15: puts Three.js between the runtime and the source", () => {
    const three = "var THREE = (() => ({ REVISION: '$&' }))();";
    const withThree = buildVisualDocument({
      code: CODE,
      theme: { fontUi: "sans-serif", text: "black" },
      three,
    });
    const order = [
      "default-src 'none'",
      "<style>",
      "parent.postMessage",
      `<script>${three}</script>`,
      CODE,
    ].map((part) => withThree.indexOf(part));
    expect(order).not.toContain(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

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

  it("U-15: passes two variables and styles no controls", () => {
    const style = /<style>([\s\S]*?)<\/style>/u.exec(page)?.[1] ?? "";
    expect(style).toContain('--font-ui: "Test Sans", sans-serif;');
    expect(style).toContain("--text: black;");
    expect(style.match(/--[\w-]+:/gu)).toEqual(["--font-ui:", "--text:"]);
    expect(style).not.toMatch(/button|input|select|textarea/u);
    expect(page).not.toContain("THREE");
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
  size: { html: number; body: number };
  resize: () => void;
} {
  const listeners = new Map<string, (event: object) => void>();
  const sent: unknown[] = [];
  const size = { html: 120.4, body: 100 };
  let resize = (): void => undefined;
  const script = /<script>([\s\S]*?)<\/script>/u.exec(page)?.[1] ?? "";
  runInNewContext(script, {
    addEventListener: (type: string, listener: (event: object) => void) => {
      listeners.set(type, listener);
    },
    parent: {
      postMessage: (message: object) => {
        sent.push({ ...message });
      },
    },
    document: {
      documentElement: {
        getBoundingClientRect: () => ({ height: size.html }),
      },
      body: {
        get scrollHeight(): number {
          return size.body;
        },
      },
    },
    ResizeObserver: class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe(): void {
        // The test calls `resize` itself.
      }
    },
  });
  return {
    fire: (type, event = {}) => {
      listeners.get(type)?.(event);
    },
    sent,
    size,
    resize: () => {
      resize();
    },
  };
}

describe("the page's runtime", () => {
  it("reports ready with a height, then later heights", () => {
    const view = runtime();
    expect(view.sent).toEqual([]);
    view.fire("load");
    expect(view.sent).toEqual([{ type: "ready", height: 121 }]);
    view.size.body = 400;
    view.resize();
    expect(view.sent.at(-1)).toEqual({ type: "height", height: 400 });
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

import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { buildVisualDocument } from "./visual-document.js";
import { guardVisualLoops } from "./visual-loops.js";

function scripts(html: string): string[] {
  return Array.from(
    html.matchAll(/<script>([\s\S]*?)<\/script>/gu),
    (m) => m[1],
  );
}

describe("visual loop checks", () => {
  it("preserves labels, nested statements, continue, and the dangling else", () => {
    const source = `let n = 0;
      outer: for (const row of [[1, 0], [2, 3]])
        for (const x of row)
          if (x === 0) continue outer; else n += x;
      for (const key in {a:1}) n++;
      do n++; while(n<9);
      while (n<10) n++;
      n`;
    let checks = 0;
    const [guarded] = scripts(guardVisualLoops(`<script>${source}</script>`));
    expect(
      runInNewContext(guarded, { __ohbabyCheckLoop: () => checks++ }),
    ).toBe(10);
    expect(checks).toBe(10);
  });

  it("leaves HTML, data scripts and JavaScript strings and comments unchanged", () => {
    const source = `<style>/* while (true) {} */</style>
      <div title="for (;;)">while</div><!-- <script>for (;;);</script> -->
      <script type="application/json">{"key": "while (true)"}</script>
      <script>const s = "while(true) {}"; // for (;;) {}
      </script>`;
    expect(guardVisualLoops(source)).toBe(source);
  });

  it("guards modules, multiple scripts and inline handlers with encoded quotes", () => {
    const source = `<button onclick='while (i &lt; 2) log(&quot;a&amp;b&quot;); return false'>x</button>
      <script type=module>for (;;) ;</script><script>do {} while (true)</script>`;
    const guarded = guardVisualLoops(source);
    expect(guarded.match(/__ohbabyCheckLoop\(\)/gu)).toHaveLength(3);
    expect(guarded).toContain("log(&quot;a&amp;b&quot;);");
    expect(guarded).toContain("return false");
  });

  it("guards body events and parses decoded SVG script text", () => {
    const source = `<body onload="while(true);">
      <svg><script><![CDATA[for(let i=0;i<4;i++) draw(i);]]></script>
      <script>while(x&lt;10 &amp;&amp; y) x++;</script></svg></body>`;
    const guarded = guardVisualLoops(source);
    expect(guarded.match(/__ohbabyCheckLoop\(\)/gu)).toHaveLength(3);
    expect(guarded).toContain("i&lt;4");
    expect(guarded).toContain("x&lt;10 &amp;&amp; y");
  });

  it("resets the time budget between frames and interrupts a busy turn", () => {
    const html = buildVisualDocument({
      code: guardVisualLoops(
        "<script>function frame() { for (let i=0;i<48;i++) step(); }</script>",
      ),
      theme: { fontUi: "sans-serif", text: "black" },
    });
    let now = 0;
    let cost = 1;
    let flush = (): void => undefined;
    const sent: unknown[] = [];
    const context = {
      performance: { now: (): number => now },
      queueMicrotask: (callback: () => void): void => {
        flush = callback;
      },
      addEventListener: (): void => undefined,
      parent: { postMessage: (m: unknown): number => sent.push(m) },
      step: (): void => {
        now += cost;
      },
    };
    const frame = runInNewContext(
      scripts(html).join("\n") + "\nframe",
      context,
    ) as () => void;
    frame();
    flush();
    now += 5000;
    frame();
    expect(sent).toEqual([]);
    cost = 20;
    expect(frame).toThrow("Visual loop timed out");
    expect(sent).toEqual([{ type: "loop" }]);
  });
});

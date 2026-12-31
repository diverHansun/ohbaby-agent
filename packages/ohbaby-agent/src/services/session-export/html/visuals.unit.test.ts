import { Buffer } from "node:buffer";
import { TextDecoder } from "node:util";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import type { CollectedExport } from "../types.js";
import { prepareReaderPage } from "./reader.js";
import { renderHtml } from "./render.js";

/** The finished page for one answer, after its own script has run. */
async function show(
  text: string,
): Promise<{ readonly html: string; readonly answer: Element }> {
  const collected: CollectedExport = {
    document: {
      header: {
        type: "session",
        format: "ohbaby.session-export",
        version: 1,
        exportedAt: "2026-12-31T12:00:00.000Z",
        app: { name: "ohbaby-agent", version: "0" },
        session: {
          id: "session_1_demo",
          title: "demo",
          projectRoot: "/p",
          agent: "build",
          status: "active",
          createdAt: "2026-12-31T12:00:00.000Z",
          updatedAt: "2026-12-31T12:00:00.000Z",
        },
        stats: {
          messageCount: 1,
          models: [],
          usageCoverage: { known: 0, unknown: 0 },
        },
      },
      messages: [
        {
          type: "message",
          id: "m",
          role: "assistant",
          time: { created: "2026-12-31T12:00:00.000Z" },
          parts: [{ type: "text", text }],
        },
      ],
    },
    mediaRefs: new Map(),
    runIds: new Map(),
  };
  const html = renderHtml(
    await prepareReaderPage(collected, {
      readLinkedImage: (href) =>
        href === "/s/a.png"
          ? Promise.resolve({ mimeType: "image/png", bytes: Buffer.from("p") })
          : Promise.reject(new Error("missing")),
    }),
  );
  const { window } = new JSDOM(html, {
    runScripts: "dangerously",
    beforeParse(target): void {
      Object.defineProperty(target, "TextDecoder", { value: TextDecoder });
    },
  });
  const answer = window.document.querySelector(".markdown");
  if (!answer) throw new Error("No answer rendered");
  return { html, answer };
}

function svgOf(image: Element | null): string {
  const [head, data] = (image?.getAttribute("src") ?? "").split(",");
  expect(head).toBe("data:image/svg+xml;base64");
  return Buffer.from(data, "base64").toString("utf8");
}

const fence = (lang: string, body: string): string =>
  `\`\`\`${lang}\n${body}\n\`\`\``;

describe("visuals on the exported page", () => {
  it.each([
    ["flowchart TD\n  A[求解] --> B{乘积 < 0 & 负?}", "求解"],
    ["sequenceDiagram\n  U->>A: 你好 <b>x</b>", "你好"],
    ['pie title 份额\n  "甲" : 3\n  "乙" : 7', "甲"],
  ])("draws %j as an image that is well-formed XML", async (source, label) => {
    const { answer } = await show(`前\n\n${fence("mermaid", source)}\n\n后`);
    const svg = svgOf(answer.querySelector(".diagram > img"));
    const { window } = new JSDOM(svg, { contentType: "image/svg+xml" });
    expect(window.document.documentElement.localName).toBe("svg");
    expect(window.document.documentElement.textContent).toContain(label);
    expect(svg).toContain("prefers-color-scheme:dark");
    expect(answer.querySelector("pre")).toBeNull();
    expect(answer.textContent).toMatch(/前[\s\S]*后/u);
  });

  it.each([
    ["broken syntax", fence("mermaid", "flowchart TD\n  A[[[ --> ")],
    ["an unknown diagram", fence("mermaid", "nonsense\n  a b")],
    ["an overlong source", fence("mermaid", `pie\n%%${"x".repeat(20_000)}`)],
    ["another language", fence("text", "flowchart TD\n  A --> B")],
  ])("keeps the code of %s", async (_, text) => {
    const { answer } = await show(text);
    expect(answer.querySelector("img")).toBeNull();
    expect(answer.querySelector("pre")).not.toBeNull();
  });

  it("shows formulas wherever Markdown puts them, with their fonts inside", async () => {
    const { answer, html } = await show(
      [
        "行内 $x_1^2 * y_2 * z$ 与 \\(a<b\\)。",
        "",
        "$$",
        "\\begin{aligned}",
        "x &= 1\\\\",
        "- y &< 2",
        "\\end{aligned}",
        "$$",
        "",
        "| 列 |",
        "|---|",
        "| $x<1$ |",
        "",
        "- 项",
        "",
        "  $$",
        "  c=d",
        "  $$",
        "",
        fence("math", "e^{i\\pi}"),
      ].join("\n"),
    );
    expect(answer.querySelectorAll(".katex")).toHaveLength(6);
    expect(answer.querySelectorAll(".formula > .katex-display")).toHaveLength(
      3,
    );
    expect(answer.querySelector("td .katex")).not.toBeNull();
    expect(answer.querySelector("li .formula")).not.toBeNull();
    expect(answer.querySelector("em, pre")).toBeNull();
    expect(html).toContain("font/woff2;base64,");
    expect(html).not.toContain("url(fonts/");
  });

  it.each([
    "花了 $5 和 $10",
    "`$x$` 与 $HOME/bin:$PATH",
    "坏公式 $\\frac{1$",
    "$\\href{javascript:alert(1)}{x}$",
  ])("leaves %j without active content or fonts", async (text) => {
    const { answer, html } = await show(text);
    expect(answer.querySelector("a")).toBeNull();
    expect(answer.querySelector("[href], script")).toBeNull();
    if (!text.includes("href")) {
      expect(answer.querySelector(".katex")).toBeNull();
      expect(answer.textContent.trim()).toBe(text.replaceAll("`", ""));
      expect(html).not.toContain("font/woff2;base64,");
    }
  });

  it("embeds a linked image and names one it cannot read", async () => {
    const { answer } = await show(
      '![图 <b>"a"</b>](/s/a.png) ![缺图](/s/gone.png)',
    );
    const images = answer.querySelectorAll("img");
    expect(images).toHaveLength(1);
    expect(images[0].getAttribute("src")).toBe("data:image/png;base64,cA==");
    expect(images[0].getAttribute("alt")).toContain('"a"');
    expect(answer.textContent).toContain("缺图");
  });
});

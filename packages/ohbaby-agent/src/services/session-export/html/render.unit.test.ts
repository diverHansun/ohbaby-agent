import { TextDecoder } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import type { ReaderDocument, ReaderMessage, ReaderPart } from "./reader.js";
import { renderHtml as renderPage } from "./render.js";
import { localToolName } from "../../../mcp/tool-name.js";
import { transformMcpResult } from "../../../mcp/integration/tool-adapter.js";

const doms: JSDOM[] = [];
afterEach(() => {
  for (const dom of doms.splice(0)) dom.window.close();
});

function renderHtml(
  document: ReaderDocument,
  images: readonly string[] = [],
): string {
  return renderPage({ document, images });
}

function fixture(
  parts: readonly ReaderPart[] = [],
  messages?: readonly ReaderMessage[],
): ReaderDocument {
  return {
    header: {
      type: "session",
      format: "ohbaby.session-export",
      version: 1,
      exportedAt: "2026-10-17T12:00:00.000Z",
      app: { name: "ohbaby-agent", version: "0.1.14" },
      session: {
        id: "session_1_demo",
        title: "中文 🐳 $& $$ $`",
        projectRoot: "/tmp/project",
        agent: "build",
        status: "archived",
        createdAt: "2026-10-16T12:00:00Z",
        updatedAt: "2026-10-17T12:00:00Z",
      },
      stats: {
        messageCount: 1,
        models: ["provider/model"],
        tokens: { input: 100, output: 25, reasoning: 8, total: 125 },
        usageCoverage: { known: 1, unknown: 2 },
      },
    },
    messages: messages ?? [
      {
        type: "message",
        id: "m1",
        role: "assistant",
        time: { created: "2026-10-17T12:00:00Z" },
        parts,
      },
    ],
  };
}
function viewer(
  document: ReaderDocument,
  images: readonly string[] = [],
): Document {
  const errors: Error[] = [];
  const console = new VirtualConsole();
  console.on("jsdomError", (error: Error) => errors.push(error));
  const dom = new JSDOM(renderHtml(document, images), {
    runScripts: "dangerously",
    virtualConsole: console,
    beforeParse(window): void {
      Object.defineProperty(window, "TextDecoder", { value: TextDecoder });
    },
  });
  doms.push(dom);
  expect(errors).toEqual([]);
  return dom.window.document;
}
function element(page: Document, selector: string): Element {
  const selected = page.querySelector(selector);
  if (!selected) throw new Error(`Missing viewer element: ${selector}`);
  return selected;
}
function reply(
  id: string,
  parts: readonly ReaderPart[],
  overrides: Partial<ReaderMessage> = {},
): ReaderMessage {
  return {
    type: "message",
    id,
    role: "assistant",
    segment: 1,
    status: "completed",
    time: { created: "2026-12-30T12:00:00.000Z" },
    parts,
    ...overrides,
  };
}
function tool(output: string): Extract<ReaderPart, { type: "tool" }> {
  return {
    type: "tool",
    tool: "mcp_image",
    callId: "call1",
    status: "completed",
    input: { query: "literal <tag>" },
    output,
  };
}

describe("standalone session export HTML", () => {
  it("keeps Markdown soft breaks and code indentation without preserving layout whitespace", () => {
    const page = viewer(
      fixture([
        {
          type: "text",
          text: "第一行\n第二行\n\n`two  spaces`\n\n- first\n- second\n\n```ts\n  indented();\n```",
        },
      ]),
    );
    const markdown = element(page, ".markdown");
    expect(page.defaultView?.getComputedStyle(markdown).whiteSpace).toBe(
      "normal",
    );
    expect(markdown.querySelector("p br")).not.toBeNull();
    expect(markdown.querySelectorAll("li")).toHaveLength(2);
    const inlineCode = element(page, "p code");
    expect(inlineCode.textContent).toBe("two  spaces");
    expect(page.defaultView?.getComputedStyle(inlineCode).whiteSpace).toBe(
      "pre-wrap",
    );
    expect(markdown.querySelector("pre code")?.textContent).toBe(
      "  indented();\n",
    );
  });

  it("places a sharing reminder in a semantic footer after the conversation", () => {
    const page = viewer(
      fixture([{ type: "text", text: "Conversation content" }]),
    );
    const footer = element(page, "body > footer");
    expect(footer.textContent.replace(/\s+/g, " ").trim()).toBe(
      "This export may include command output and file contents. Review it before sharing.",
    );
    expect(element(page, "main").nextElementSibling).toBe(footer);
  });

  it("round-trips UTF-8, closing script tags and dollar replacement sequences in its inert payload", () => {
    const document = fixture([
      { type: "text", text: "中文 🚀 $& $$ $` <!-- </script>" },
      {
        type: "reasoning",
        text: "</script><script>window.injected=1</script>",
      },
      tool("</script> $&"),
    ]);
    const page = viewer(document);
    const payload = element(page, "#session-data");
    expect(payload.getAttribute("type")).toBe("application/json");
    expect(
      JSON.parse(Buffer.from(payload.textContent, "base64").toString("utf8")),
    ).toEqual(document);
    expect(page.querySelector("h1")?.textContent).toBe("中文 🐳 $& $$ $`");
    expect(page.querySelector(".markdown")?.textContent).toContain(
      "中文 🚀 $& $$ $` <!-- </script>",
    );
    expect(page.defaultView).not.toHaveProperty("injected");
  });

  it("renders Markdown while treating raw HTML and all other fields as literal text", () => {
    const raw =
      '<script>window.injected=1</script>\n<img src=x onerror="window.injected=2">\n<details>raw</details>\n\n**bold**\n\n  next';
    const document = fixture([
      { type: "text", text: raw },
      { type: "reasoning", text: "<img src=x>\n  preserved" },
      {
        ...tool("<svg onload=alert(1)>"),
        tool: '<img src=x onerror="alert(1)">',
        error: '<iframe src="https://tracker/">',
      },
    ]);
    const page = viewer(document);
    const content = element(page, "main");
    expect(content.querySelector("script,img,iframe,svg")).toBeNull();
    expect(content.querySelector("strong")?.textContent).toBe("bold");
    expect(content.textContent).toContain("<script>window.injected=1</script>");
    expect(content.textContent).toContain(
      '<img src=x onerror="window.injected=2">',
    );
    expect(content.textContent).toContain("<details>raw</details>");
    expect(content.textContent).toContain("<img src=x>\n  preserved");
    expect(page.defaultView).not.toHaveProperty("injected");
  });

  it.each([
    "javascript:alert%281%29",
    "JaVaScRiPt:alert%281%29",
    "jav&#x61;script:alert%281%29",
    "javascript&colon;alert%281%29",
    "java&#9;script:alert%281%29",
    "java&#10;script:alert%281%29",
    "&#32;&#9;JaVaScRiPt:alert%281%29&#32;",
    "data:text/html,alert%281%29",
    "vbscript:msgbox%281%29",
    "file:///etc/passwd",
  ])("rejects dangerous or entity-obfuscated Markdown URL %s", (url) => {
    const page = viewer(fixture([{ type: "text", text: `[unsafe](${url})` }]));
    expect(page.querySelector("main a")).toBeNull();
    expect(page.querySelector("main")?.textContent).toContain("unsafe");
  });

  it("keeps allowed links and escapes attribute tricks without activating HTML entities", () => {
    const page = viewer(
      fixture([
        {
          type: "text",
          text: "[secure](https://example.com/?a=1&b=2) [mail](mailto:a@example.com) [relative](../notes.md) [root](/notes) [fragment](#note) [encoded](https://example.com/?q=&quot;onmouseover=&quot;alert%281%29)",
        },
      ]),
    );
    const links = [...page.querySelectorAll("main a")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "https://example.com/?a=1&b=2",
      "mailto:a@example.com",
      "../notes.md",
      "/notes",
      "#note",
      'https://example.com/?q="onmouseover="alert%281%29',
    ]);
    expect(
      links.every((link) => link.getAttribute("rel") === "noopener noreferrer"),
    ).toBe(true);
    expect(page.querySelector("[onmouseover]")).toBeNull();
  });

  it.each([
    ["../my notes.md", "../my%20notes.md"],
    ["../my&#32;notes.md", "../my%20notes.md"],
    [
      "mailto:a@example.com?subject=Hello world",
      "mailto:a@example.com?subject=Hello%20world",
    ],
    [
      "https://example.com/my notes?q=Hello world",
      "https://example.com/my%20notes?q=Hello%20world",
    ],
  ])("preserves interior URL spaces in %s", (url, expected) => {
    const page = viewer(
      fixture([{ type: "text", text: `[allowed](<${url}>)` }]),
    );
    expect(element(page, "main a").getAttribute("href")).toBe(expected);
  });

  it("never turns Markdown body images into automatically loaded resources", () => {
    const page = viewer(
      fixture([
        {
          type: "text",
          text: "![remote](https://tracker/x.png) ![inline](data:image/png;base64,aGVsbG8=) ![html](<data:text/html;base64,aGVsbG8=>)",
        },
      ]),
    );
    expect(page.querySelectorAll("main img")).toHaveLength(0);
    expect(page.querySelector("main")?.textContent).toContain(
      "remote inline html",
    );
  });

  it("shows MCP image and audio omission notices in the original order without media", () => {
    const encoded = Buffer.from("mcp-media-probe").toString("base64");
    const { output } = transformMcpResult(
      {
        content: [
          { type: "text", text: "before" },
          { type: "image", mimeType: "image/png", data: encoded },
          { type: "audio", mimeType: "audio/wav", data: encoded },
          { type: "text", text: "after" },
        ],
      },
      { serverName: "fixture", toolName: "preview" },
    );
    expect(output).toBeDefined();
    const page = viewer(fixture([tool(output ?? "")]));
    const body = page.querySelector(".tool-output")?.textContent;
    expect(body).toMatch(
      /before\n\[Image omitted:[^\n]+\n\[Audio omitted:[^\n]+\nafter/u,
    );
    expect(body).not.toContain(encoded);
    expect(page.querySelectorAll("main img, main audio")).toHaveLength(0);
  });

  it.each(["png", "jpeg", "gif", "webp"])(
    "displays strict %s data images only in tool output and preserves surrounding whitespace",
    (mime) => {
      const uri = `data:image/${mime};base64,aGVsbG8=`;
      const page = viewer(
        fixture([tool(`before <tag>\n  ![image](${uri})\n  after & more`)]),
      );
      expect(page.querySelector("main img")?.getAttribute("src")).toBe(uri);
      expect(page.querySelector(".tool-output")?.textContent).toBe(
        "before <tag>\n  \n  after & more",
      );
    },
  );

  it.each([
    "data:image/svg+xml;base64,aGVsbG8=",
    "data:text/html;base64,aGVsbG8=",
    "data:image/png;base64,aGVs!G8=",
    "data:image/png;base64,a",
    "data:image/png;base64,aGVsbG8===",
    "data:image/png;base64,aGVsbG8=extra",
    "https://tracker/x.png",
  ])("leaves invalid tool image %s literal", (uri) => {
    const output = `![image](${uri})`;
    const page = viewer(fixture([tool(output)]));
    expect(page.querySelectorAll("main img")).toHaveLength(0);
    expect(page.querySelector(".tool-output")?.textContent).toBe(output);
  });

  it("embeds a real PNG and escapes its alt attribute", () => {
    const uri =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZPZsAAAAASUVORK5CYII=";
    const page = viewer(fixture([tool(`![" onload="alert(1)](${uri})`)]));
    const image = element(page, "main img");
    expect(image.getAttribute("src")).toBe(uri);
    expect(image.getAttribute("alt")).toBe('" onload="alert(1)');
    expect(image.hasAttribute("onload")).toBe(false);
  });

  it("preserves initial blank lines in reasoning and tool output", () => {
    const page = viewer(
      fixture([
        { type: "reasoning", text: "\n\n  reasoning\n" },
        tool("\n  output\n"),
      ]),
    );
    expect(element(page, ".reasoning pre").textContent).toBe(
      "\n\n  reasoning\n",
    );
    expect(element(page, ".tool-output").textContent).toBe("\n  output\n");
  });

  it("removes development source-map references from the offline artifact", () => {
    expect(renderHtml(fixture()).includes("sourceMappingURL=")).toBe(false);
  });

  it("restores disclosure state after printing all hidden content", () => {
    const page = viewer(
      fixture([{ type: "reasoning", text: "thinking" }, tool("output")]),
    );
    const reasoning = element(page, ".reasoning") as HTMLDetailsElement;
    const toolDetails = element(page, ".tool") as HTMLDetailsElement;
    const sessionDetails = element(
      page,
      ".session-details",
    ) as HTMLDetailsElement;
    expect(sessionDetails.open).toBe(false);
    expect(sessionDetails.textContent).toContain("/tmp/project");
    reasoning.open = true;
    const window = page.defaultView;
    if (!window) throw new Error("Viewer has no window");
    window.dispatchEvent(new window.Event("beforeprint"));
    expect(toolDetails.open).toBe(true);
    expect(sessionDetails.open).toBe(true);
    window.dispatchEvent(new window.Event("afterprint"));
    expect(reasoning.open).toBe(true);
    expect(toolDetails.open).toBe(false);
    expect(sessionDetails.open).toBe(false);
  });

  it("includes offline CSP and has no inline events or remote resource attributes", () => {
    const page = viewer(
      fixture([
        { type: "text", text: '<img src="https://tracker" onerror=alert(1)>' },
      ]),
    );
    const policy = page
      .querySelector('meta[http-equiv="Content-Security-Policy"]')
      ?.getAttribute("content");
    for (const directive of [
      "default-src 'none'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      "img-src data:",
      "base-uri 'none'",
      "form-action 'none'",
    ])
      expect(policy).toContain(directive);
    for (const element of page.querySelectorAll("*"))
      for (const attribute of element.attributes)
        expect(attribute.name).not.toMatch(/^on/i);
    expect(
      page.querySelector("script[src],link[href],iframe,object,embed"),
    ).toBeNull();
  });

  it("keeps the header to prompts and tokens and mentions usage only when some is missing", () => {
    const base = fixture([]);
    const withStats = (
      stats: Partial<ReaderDocument["header"]["stats"]>,
    ): Document =>
      viewer({
        ...base,
        header: { ...base.header, stats: { ...base.header.stats, ...stats } },
        messages: [
          reply("prompt", [{ type: "text", text: "hi" }], { role: "user" }),
          ...base.messages,
        ],
      });
    const stats = (page: Document): string[] =>
      [...page.querySelectorAll(".stat")].map((item) => item.textContent);

    const complete = withStats({
      tokens: {
        input: 1200,
        output: 25,
        reasoning: 8,
        total: 1225,
        cacheRead: 940,
        cacheReportedInput: 1000,
      },
      usageCoverage: { known: 66, unknown: 0 },
    });
    expect(stats(complete)).toEqual([
      "Prompts1",
      "Input tokens1,20094% cached",
      "Output tokens25",
    ]);
    expect(complete.querySelector(".usage-note")).toBeNull();
    expect(element(complete, "header").textContent).not.toMatch(/coverage/i);
    const details = element(complete, ".session-details").textContent;
    for (const value of ["archived", "provider/model", "940", "1,225", "8"])
      expect(details).toContain(value);

    const partial = withStats({
      tokens: { input: 100, output: 25, total: 125 },
      usageCoverage: { known: 1, unknown: 2 },
    });
    expect(element(partial, ".usage-note").textContent).toBe(
      "2 replies reported no usage",
    );
    expect(element(partial, "header").textContent).not.toContain("cached");

    const unknown = withStats({
      tokens: undefined,
      usageCoverage: { known: 0, unknown: 1 },
    });
    expect(stats(unknown)).toEqual(["Prompts1", "TokensUnknown"]);
    expect(element(unknown, ".usage-note").textContent).toBe(
      "1 reply reported no usage",
    );
  });

  it("names the assistant once per run and again when the model or the run changes", () => {
    const at = (minute: number, seconds = 0): string =>
      new Date(Date.UTC(2026, 11, 30, 12, minute, seconds)).toISOString();
    const text = (value: string): ReaderPart[] => [
      { type: "text", text: value },
    ];
    const model = (modelId: string): Partial<ReaderMessage> => ({
      model: { providerId: "p", modelId },
    });
    const page = viewer(
      fixture(
        [],
        [
          reply("prompt", text("go"), {
            role: "user",
            time: { created: at(0) },
          }),
          reply("one", text("one"), {
            ...model("a"),
            segment: 1,
            time: { created: at(1), completed: at(1, 10) },
          }),
          reply("two", text("two"), {
            ...model("a"),
            segment: 1,
            time: { created: at(1, 10), completed: at(1, 30) },
          }),
          reply("three", text("three"), {
            ...model("b"),
            segment: 1,
            time: { created: at(1, 30), completed: at(2) },
          }),
          reply("woken", text("woken"), {
            ...model("b"),
            segment: 2,
            time: { created: at(59), completed: at(59, 5) },
          }),
        ],
      ),
    );
    const articles = [...page.querySelectorAll("article")];
    expect(articles).toHaveLength(3);
    expect(articles[0].classList.contains("role-user")).toBe(true);
    const seen = (selector: string): string[][] =>
      articles
        .slice(1)
        .map((article) =>
          [...article.querySelectorAll(selector)].map(
            (item) => item.textContent,
          ),
        );
    expect(seen(".meta-model")).toEqual([["p/a", "p/b"], ["p/b"]]);
    expect(seen(".role")).toEqual([["assistant", "assistant"], ["assistant"]]);
    expect(seen(".meta-duration")).toEqual([["1 m 00 s"], ["5.0 s"]]);
  });

  it("folds two or more consecutive calls with their reasoning and counts failures", () => {
    const step = (
      name: string,
      extra: Partial<Extract<ReaderPart, { type: "tool" }>> = {},
    ): ReaderPart => ({ ...tool("ok"), tool: name, ...extra });
    const page = viewer(
      fixture(
        [],
        [
          reply("a", [
            { type: "text", text: "start" },
            step("read"),
            { type: "reasoning", text: "why" },
          ]),
          reply("b", [
            step("read"),
            step("bash", { status: "error", error: "boom" }),
            step("grep"),
            step("edit", { status: "aborted" }),
            step("web_fetch"),
            step("todo_write"),
          ]),
          reply("c", [{ type: "text", text: "middle" }, step("read")]),
          reply("d", [
            { type: "text", text: "end" },
            step("read"),
            step("agent", {
              input: { action: "spawn", name: "reviewer", prompt: "Check it" },
            }),
            step("read"),
            step("bash", {
              input: { command: "serve", run_in_background: true },
            }),
            step("read"),
          ]),
        ],
      ),
    );
    const groups = [...page.querySelectorAll(".steps")];
    expect(groups).toHaveLength(1);
    expect(groups[0].querySelector("summary")?.textContent).toBe(
      "2 reads · 1 command · 1 code search · 3 other · 2 failed",
    );
    expect(groups[0].querySelectorAll(".tool")).toHaveLength(7);
    expect(groups[0].querySelector(".reasoning")).not.toBeNull();
    const single = [...page.querySelectorAll(".message-body > .tool")];
    expect(
      single.map((item) => item.querySelector(".tool-name")?.textContent),
    ).toEqual(["read", "read", "subagent", "read", "bash", "read"]);
    expect(single[2].querySelector(".tool-hint")?.textContent).toBe(
      "reviewer · Check it",
    );
  });

  it("shows commands as typed and keeps their other options", () => {
    const command = 'cat <<"EOF"\nline <b>\nEOF';
    const page = viewer(
      fixture([
        { ...tool("done"), tool: "bash", input: { command, timeout: 5 } },
      ]),
    );
    const body = element(page, ".tool-body");
    expect(body.querySelector(".command")?.textContent).toBe(command);
    expect(body.textContent).toContain('"timeout": 5');
    expect(body.textContent).not.toContain("\\n");
    expect(body.querySelector("b")).toBeNull();
    const bare = viewer(
      fixture([{ ...tool("done"), tool: "bash", input: { command: "ls" } }]),
    );
    expect(element(bare, ".tool-body").textContent).not.toContain("Input");
  });

  it("colours changes in edit output and write diffs but not the file header", () => {
    const diff =
      "--- before\n+++ after\n@@ -1,3 +1,3 @@\n same\n\n--- <old>\n+new";
    const kinds = (page: Document): string[] =>
      [...page.querySelectorAll(".diff span")].map((line) => line.className);
    const edit = viewer(
      fixture([{ ...tool(`Replacements: 1\n${diff}`), tool: "edit" }]),
    );
    expect(kinds(edit)).toEqual(["", "", "", "hunk", "", "", "del", "add"]);
    expect(element(edit, ".diff").textContent).toBe(
      `Replacements: 1\n${diff}\n`,
    );
    expect(element(edit, ".tool-input").textContent).toContain("{");
    const write = viewer(
      fixture([{ ...tool("Wrote 3 bytes"), tool: "write", diff }]),
    );
    expect(kinds(write)).toEqual(["", "", "hunk", "", "", "del", "add"]);
    expect(element(write, ".tool-body").textContent).toContain("Wrote 3 bytes");
    const plain = viewer(fixture([{ ...tool("+ not a diff"), tool: "edit" }]));
    expect(plain.querySelector(".diff")).toBeNull();
  });

  it("splits long diffs without losing their colours", () => {
    const diff = `@@ -0,0 +1,25 @@\n${Array.from({ length: 25 }, (_, i) => `+${String(i)}`).join("\n")}`;
    const page = viewer(fixture([{ ...tool("ok"), tool: "write", diff }]));
    expect(page.querySelectorAll(".tool-output-preview .add")).toHaveLength(19);
    expect(page.querySelectorAll(".tool-output-more .add")).toHaveLength(6);
  });

  it("shows readable MCP names and leaves unreadable ones alone", () => {
    const long = localToolName("server", "very_long_".repeat(8));
    const names = [
      localToolName("chrome", "take_screenshot"),
      localToolName("飞书", "发送-消息 now"),
      long,
      "mcp_s4_oops",
      "mcp_s1_a_t10__xffffffff_",
      "<img src=x>",
    ];
    const page = viewer(
      fixture(names.map((name) => ({ ...tool("ok"), tool: name }))),
    );
    expect(
      [...page.querySelectorAll(".tool-name")].map((item) => item.textContent),
    ).toEqual([
      "chrome · take_screenshot",
      "飞书 · 发送-消息 now",
      long,
      "mcp_s4_oops",
      "mcp_s1_a_t10__xffffffff_",
      "<img src=x>",
    ]);
  });

  it("marks condensed context once, with the summary when there is one", () => {
    const old = (id: string): ReaderMessage =>
      reply(id, [
        { type: "text", text: id, compacted: true },
        { ...tool("x"), compacted: true },
      ]);
    const text = (id: string): ReaderMessage =>
      reply(id, [{ type: "text", text: id }]);
    const summary = reply(
      "summary",
      [{ type: "text", text: "complete **summary**" }],
      { kind: "compaction-summary", segment: undefined },
    );
    const withSummary = viewer(
      fixture([], [old("one"), old("two"), summary, text("three")]),
    );
    const breaks = withSummary.querySelectorAll(".context-break");
    expect(breaks).toHaveLength(1);
    expect(breaks[0].tagName).toBe("DETAILS");
    expect(breaks[0].querySelector("strong")?.textContent).toBe("summary");
    expect(breaks[0].previousElementSibling?.textContent).toContain("two");
    expect(breaks[0].nextElementSibling?.textContent).toContain("three");

    const without = viewer(
      fixture([], [old("one"), old("two"), text("three")]),
    );
    const plain = without.querySelectorAll(".context-break");
    expect(plain).toHaveLength(1);
    expect(plain[0].tagName).toBe("DIV");
    expect(plain[0].previousElementSibling?.textContent).toContain("two");
  });

  it("shows failures, notes and running replies distinctly and routine ones quietly", () => {
    const hint = "ls -la " + "x".repeat(232);
    const page = viewer(
      fixture(
        [],
        [
          reply(
            "done",
            [
              {
                ...tool("ok"),
                input: { command: hint.replace("ls ", "ls  ") + "🚀" },
              },
            ],
            { finish: "stop", segment: 1 },
          ),
          reply("broken", [{ ...tool(""), status: "error", error: "boom" }], {
            failure: "rate <limited>",
            segment: 2,
            status: "error",
          }),
          reply("stopped", [], {
            note: "Stopped by you",
            segment: 3,
            status: "aborted",
          }),
          reply("live", [{ ...tool("partial"), status: "running" }], {
            segment: 4,
            status: "running",
          }),
          reply("blank", [{ type: "reasoning", text: " \n" }], { segment: 5 }),
        ],
      ),
    );
    const [done, broken, stopped, live, ...rest] = [
      ...page.querySelectorAll("article"),
    ];
    expect(rest).toEqual([]);
    expect(done.querySelector(".state")).toBeNull();
    expect(done.querySelector(".tool-hint")?.textContent).toBe(hint);
    expect(done.querySelector("pre code")?.textContent).toContain("ls  -la");
    expect(broken.querySelector(".message-error")?.textContent).toBe(
      "rate <limited>",
    );
    expect(broken.querySelectorAll(".state-alert")).toHaveLength(1);
    expect(broken.querySelector("pre.error")?.textContent).toBe("boom");
    expect(stopped.querySelector(".message-note")?.textContent).toBe(
      "Stopped by you",
    );
    expect(live.classList.contains("is-running")).toBe(true);
    expect(
      [...live.querySelectorAll(".state-active")].map((s) => s.textContent),
    ).toEqual(["running", "running"]);
  });

  it("shows embedded images and names the files it cannot show", () => {
    const image = {
      name: '"><script>x</script>.png',
      mimeType: "image/png",
      byteLength: 3,
    };
    const page = viewer(
      fixture(
        [],
        [
          reply(
            "prompt",
            [
              {
                type: "text",
                text: "look",
                media: [
                  { ...image, image: 0 },
                  image,
                  { mimeType: "audio/mpeg", byteLength: 3 },
                ],
              },
            ],
            { role: "user" },
          ),
          reply("reply", [
            { ...tool("ok"), media: [{ ...image, image: 1 }] },
            tool("ok"),
          ]),
        ],
      ),
      ["QUFB", "QkJC"],
    );
    const images = [...page.querySelectorAll("img")];
    expect(images.map((item) => item.getAttribute("src"))).toEqual([
      "data:image/png;base64,QUFB",
      "data:image/png;base64,QkJC",
    ]);
    expect(images[0].alt).toBe(image.name);
    expect(
      [...page.querySelectorAll(".message-note")].map(
        (item) => item.textContent,
      ),
    ).toEqual([`${image.name} · image unavailable`, "audio/mpeg"]);
    expect(element(page, ".steps summary").textContent).toBe(
      "2 other · 1 image",
    );
    expect(page.querySelectorAll("main script")).toHaveLength(0);
  });

  it.each([
    [4000, "4.0 s"],
    [9960, "10 s"],
    [59600, "1 m 00 s"],
    [119600, "2 m 00 s"],
    [125000, "2 m 05 s"],
    [3599600, "1 h 00 m"],
    [3629000, "1 h 00 m"],
    [5430000, "1 h 31 m"],
  ])("formats a %i ms duration canonically as %s", (ms, expected) => {
    const created = "2026-10-17T12:00:00.000Z";
    const page = viewer(
      fixture(
        [],
        [
          {
            type: "message",
            id: "timed",
            role: "assistant",
            time: {
              created,
              completed: new Date(Date.parse(created) + ms).toISOString(),
            },
            parts: [{ type: "text", text: "done" }],
          },
        ],
      ),
    );
    expect(element(page, ".meta-duration").textContent).toBe(expected);
  });

  it("reports an unreadable payload instead of failing silently", () => {
    const html = renderHtml(fixture()).replace(
      /(<script id="session-data" type="application\/json">)[\s\S]*?(<\/script>)/,
      "$1 not-base64!! $2",
    );
    const dom = new JSDOM(html, {
      runScripts: "dangerously",
      beforeParse(window): void {
        Object.defineProperty(window, "TextDecoder", { value: TextDecoder });
      },
    });
    doms.push(dom);
    expect(dom.window.document.querySelector("main")?.textContent).toContain(
      "could not be read",
    );
  });

  it("defaults reasoning, tools and compaction summaries to closed and reveals long output after 20 lines", () => {
    const output = Array.from(
      { length: 23 },
      (_, i) => `line ${String(i + 1)}`,
    ).join("\n");
    const message: ReaderMessage = {
      type: "message",
      id: "summary",
      role: "assistant",
      kind: "compaction-summary",
      time: { created: "2026-10-17T12:00:00Z" },
      parts: [{ type: "text", text: "complete summary" }],
    };
    const document = fixture([
      { type: "reasoning", text: "private reasoning" },
      tool(output),
    ]);
    const page = viewer({
      ...document,
      messages: [...document.messages, message],
    });
    const disclosures =
      page.querySelectorAll<HTMLDetailsElement>("main details");
    expect(disclosures).toHaveLength(4);
    expect([...disclosures].every((detail) => !detail.open)).toBe(true);
    const longOutput = element(page, ".tool-output-more") as HTMLDetailsElement;
    expect(longOutput.querySelector("summary")?.textContent).toContain(
      "3 more lines",
    );
    expect(page.querySelector(".tool-output-preview")?.textContent).toBe(
      Array.from({ length: 20 }, (_, i) => `line ${String(i + 1)}`).join("\n"),
    );
    expect(longOutput.querySelector("pre")?.textContent).toBe(
      "line 21\nline 22\nline 23",
    );
    longOutput.open = true;
    expect(longOutput.open).toBe(true);
    expect(page.querySelector(".context-break")?.textContent).toContain(
      "complete summary",
    );
  });
});

it("folds escaped visual source without running it and expands it for printing", () => {
  const source =
    "<script>document.body.remove()</script>\n<canvas>&lt;</canvas>";
  const page = viewer(
    fixture([
      {
        type: "text",
        text:
          "```VISUAL three\n" + source + "\n```\n\n```visually\nordinary\n```",
      },
    ]),
  );
  const details = element(page, ".markdown details");
  expect(details.hasAttribute("open")).toBe(false);
  expect(element(page, ".markdown summary").textContent).toBe(
    "Interactive visual (source)",
  );
  expect(details.querySelector("code")?.textContent).toBe(source);
  expect(details.querySelector("script, canvas")).toBeNull();
  expect(element(page, ".markdown > pre code").textContent).toContain(
    "ordinary",
  );
  const win = page.defaultView;
  if (!win) throw new Error("Missing export window");
  win.dispatchEvent(new win.Event("beforeprint"));
  expect(details.hasAttribute("open")).toBe(true);
  win.dispatchEvent(new win.Event("afterprint"));
  expect(details.hasAttribute("open")).toBe(false);
});

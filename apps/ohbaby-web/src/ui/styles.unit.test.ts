import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const entry = new URL("./styles.css", import.meta.url);
const files = importedFiles(entry);
const css = files.map((file) => readFileSync(file, "utf8")).join("\n");

// Follow the bootstrap entry's imports in order so assertions inspect the same
// rule sequence as the bundled stylesheet.
function importedFiles(url: URL): URL[] {
  const text = readFileSync(url, "utf8");
  const imports = [...text.matchAll(/^@import "([^"]+)";$/gmu)].map(
    (match) => new URL(match[1], url),
  );
  return imports.length === 0 ? [url] : imports.flatMap(importedFiles);
}

function fileName(url: URL): string {
  return url.pathname.split("/ui/")[1] ?? url.pathname;
}

describe("web stylesheet structure", () => {
  it("loads tokens first, then the reset, then shared blocks and features", () => {
    const order = files.map(fileName);
    expect(order.slice(0, 3)).toEqual([
      "styles/tokens.css",
      "styles/base.css",
      "shared/shared.css",
    ]);
    expect(order).not.toContain("styles/overrides.css");
    expect(
      order.every(
        (name) => !name.startsWith("styles/") || order.indexOf(name) < 2,
      ),
    ).toBe(true);
  });

  it("keeps literal colors in tokens.css only", () => {
    const literal = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(/iu;
    for (const file of files) {
      if (fileName(file) === "styles/tokens.css") continue;
      const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
      expect(literal.exec(text)?.[0], fileName(file)).toBeUndefined();
    }
  });

  it("keeps literal colors out of components and scripts", () => {
    const literal = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(/iu;
    const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
    const sources = readdirSync(sourceRoot, { recursive: true })
      .map(String)
      .filter((path) => /\.tsx?$/u.test(path) && !/\.test\.tsx?$/u.test(path));
    expect(sources.length).toBeGreaterThan(0);
    for (const path of sources) {
      const text = readFileSync(join(sourceRoot, path), "utf8");
      expect(literal.exec(text)?.[0], path).toBeUndefined();
    }
  });

  it("uses the brand colors only for the wordmark, Lychee and waiting marks", () => {
    const users = files
      .filter((file) => fileName(file) !== "styles/tokens.css")
      .filter((file) => readFileSync(file, "utf8").includes("--brand-"))
      .map(fileName);
    expect(users).toEqual(["shared/shared.css", "session/session.css"]);
    const session = readFileSync(
      new URL("./session/session.css", import.meta.url),
      "utf8",
    );
    const brandRules = [
      ...session.matchAll(/([^{}]+)\{[^}]*--brand-[^}]*\}/gu),
    ].map((match) => match[1].replace(/\/\*[\s\S]*?\*\//gu, "").trim());
    expect(
      brandRules.every((rule) => rule.startsWith(".ohb-activity-mark")),
    ).toBe(true);
  });

  it("falls back to solid surfaces without backdrop-filter", () => {
    expect(css).toMatch(
      /@supports not \(\s*\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\s*\)\s*\{\s*:root\s*\{[^}]*--bg-glass: var\(--bg-glass-solid\)/u,
    );
  });

  it("stops motion under reduced motion except for spinners", () => {
    expect(css).toContain(
      "*:not(.ohb-spinner):not(.ohb-send-spinner):not(.ohb-stop-pending)",
    );
  });
});

describe("web layout styles", () => {
  it("keeps the shell to the viewport while only the transcript scrolls", () => {
    expectCssRule(".ohb-shell", ["height: 100dvh", "overflow: hidden"]);
    expectCssRule(".ohb-main-body", ["min-height: 0", "position: relative"]);
    expectCssRule(".ohb-stream", ["min-height: 0", "overflow-y: auto"]);
    expectCssRule(".ohb-composer", ["bottom: 0", "position: absolute"]);
    expectCssRule(".ohb-composer-hero", ["position: relative"]);
  });

  it("turns the sidebar into a drawer with a scrim on narrow windows", () => {
    const narrow =
      /@media \(max-width: 1023px\)\s*\{(?<body>[\s\S]*?)\n\}/u.exec(css)
        ?.groups?.body ?? "";
    expect(narrow).toMatch(/\.ohb-shell-sidebar\s*\{[^}]*position: absolute/u);
    expect(narrow).toMatch(
      /\.ohb-shell\.is-sidebar-open \.ohb-shell-scrim\s*\{[^}]*display: block/u,
    );
  });

  it("keeps sidebar rows single-line and reveals row actions on hover", () => {
    expectCssRule(".ohb-session-title", [
      "overflow: hidden",
      "white-space: nowrap",
    ]);
    expectCssRule(".ohb-session-hover-actions", [
      "opacity: 0",
      "position: absolute",
    ]);
  });

  it("gives phones bottom-sheet menus and 44px touch targets", () => {
    const phone = [
      ...css.matchAll(/@media \(max-width: 639px\)\s*\{([\s\S]*?)\n\}/gu),
    ]
      .map((match) => match[1])
      .join("\n");
    expect(phone).toMatch(
      /\.ohb-icon-button,\s*\.ohb-banner-close\s*\{[^}]*height: 44px;[^}]*width: 44px/u,
    );
    expect(phone).toMatch(/\.ohb-sidebar\s*\{[^}]*--row-height: 44px/u);
    expect(phone).toMatch(/\.ohb-perm-btn\s*\{[^}]*min-height: 44px/u);
    expectCssRule('.ohb-menu.is-sheet [role="menuitem"]', [
      "font-size: 15px",
      "min-height: 48px",
    ]);
    expectCssRule(".ohb-menu [hidden]", ["display: none"]);
  });

  it("keeps composer send and stop circular inside the card", () => {
    expectCssRule(".ohb-send-button,\n.ohb-stop-button", [
      "border-radius: 50%",
      "height: 30px",
      "padding: 0",
      "width: 30px",
    ]);
    expectCssRule(".ohb-composer-input", [
      "flex-direction: column",
      "max-width: var(--content-width)",
    ]);
    expectCssRule(".ohb-composer-bar", ["display: flex"]);
  });

  it("supports a bounded, contained composer textarea scroll", () => {
    expectCssRule(".ohb-composer textarea", [
      "line-height: 24px",
      "max-height: 168px",
      "overflow-y: auto",
      "overscroll-behavior: contain",
    ]);
  });

  it("keeps slash command rows aligned without category dots", () => {
    expectCssRule(".ohb-slash-row", [
      "grid-template-columns: 112px minmax(0, 1fr) auto",
      "text-align: left",
    ]);
    expectCssRule(".ohb-slash-args", ["display: none"]);
    expectCssRule(".ohb-slash-selected .ohb-slash-args", ["display: block"]);
    expect(css).not.toContain(".ohb-slash-dot");
    expect(css).not.toContain(".ohb-slash-completion");
    expectCssRule(".ohb-slash-hint", ["font-size: 11px"]);
  });

  it("keeps every skill card track bounded and truncatable", () => {
    expectCssRule(".ohb-list-skill", [
      "display: grid",
      "grid-template-columns: minmax(0, 1fr) minmax(0, 2fr) minmax(0, 1fr)",
    ]);
  });

  it("shows a drawing's buttons from their own area, not the whole block", () => {
    expect(css).not.toMatch(/\.ohb-code-block:hover/u);
    expect(css).toMatch(
      /\.ohb-code-block:not\(\[data-mermaid-state\], \[data-visual-state\]\):hover\s*> \.ohb-code-copy,/u,
    );
    expect(css).toContain(
      ".ohb-code-block:has(> button:is(:hover, :focus-visible)) > button",
    );
  });

  it("keeps a visual's buttons and their touch targets above its iframe", () => {
    // The buttons end at 6 + 22 = 28px, their touch targets 11px lower.
    expectCssRule(".ohb-code-copy,\n.ohb-mermaid-toggle,\n.ohb-visual-toggle", [
      "height: 22px",
      "top: 6px",
    ]);
    // The script sets the height inline, so the strip must add to it.
    expectCssRule(".ohb-visual-frame", [
      "box-sizing: content-box",
      "padding-top: 32px",
    ]);
    const touch = [
      ...css.matchAll(
        /@media \(hover: none\), \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/gu,
      ),
    ]
      .map((match) => match[1])
      .join("\n");
    expect(touch).toMatch(
      /\.ohb-visual-toggle::after\s*\{[^}]*inset: -11px -10px/u,
    );
    expect(touch).toMatch(/\.ohb-visual-frame\s*\{[^}]*padding-top: 40px/u);
  });

  it("reveals the tool disclosure arrow only on interaction or while open", () => {
    expectCssRule(".ohb-tool-chevron", ["opacity: 0"]);
    expectCssRule(
      '.ohb-tool-panel button:hover .ohb-tool-chevron,\n.ohb-tool-panel button:focus-visible .ohb-tool-chevron,\n.ohb-tool-panel button[aria-expanded="true"] .ohb-tool-chevron',
      ["opacity: 1"],
    );
  });

  it("draws the approval as one card in the composer's place", () => {
    expectCssRule(".ohb-approval-layer", [
      "pointer-events: none",
      "position: absolute",
    ]);
    expectCssRule(".ohb-approval-panel", [
      "border: 1px solid var(--border)",
      "border-radius: var(--radius-xl)",
      "pointer-events: auto",
      "width: min(var(--content-width), 100%)",
    ]);
    expectCssRule(
      ".ohb-main-body.has-approval .ohb-root-conversation > .ohb-stream",
      ["padding-bottom: var(--approval-space, 176px)"],
    );
    expectCssRule(".ohb-perm-allow", ["background: var(--accent)"]);
    expectCssRule(".ohb-perm-secondary", ["background: var(--bg-hover)"]);
  });

  it("keeps modal layers fixed above the page", () => {
    expectCssRule(".ohb-full-access-layer", ["inset: 0", "position: fixed"]);
    expectCssRule(".ohb-directory-picker-layer", [
      "inset: 0",
      "position: fixed",
    ]);
    expectCssRule(".ohb-directory-picker-body", ["overflow-y: auto"]);
  });

  it("folds sidebar sections and workspace groups with distinct pacing and settled overflow", () => {
    expectCssRule(".ohb-collapse", [
      "--collapse-open-ms: 200ms",
      "--collapse-close-ms: 150ms",
      "--collapse-shift: 0px",
      "display: grid",
      "grid-template-rows: 0fr",
      "opacity: 0",
    ]);
    expectCssRule(".ohb-collapse-group", [
      "--collapse-open-ms: 160ms",
      "--collapse-close-ms: 120ms",
      "--collapse-shift: -4px",
    ]);
    expectCssRule(".ohb-collapse.is-open", [
      "grid-template-rows: 1fr",
      "opacity: 1",
    ]);
    expectCssRule(
      ".ohb-collapse.is-open:not(.is-animating) > .ohb-collapse-inner",
      ["overflow: visible", "transform: none"],
    );
  });
});

it.each([
  ["LF", "\n"],
  ["CRLF", "\r\n"],
])(
  "matches multiline CSS selectors with %s checkout line endings",
  (_name, newline) => {
    const source = css.replace(/\r?\n/g, newline);
    expectCssRule(
      ".ohb-send-button,\n.ohb-stop-button",
      ["border-radius: 50%"],
      source,
    );
    expectCssRule(
      '.ohb-tool-panel button:hover .ohb-tool-chevron,\n.ohb-tool-panel button:focus-visible .ohb-tool-chevron,\n.ohb-tool-panel button[aria-expanded="true"] .ohb-tool-chevron',
      ["opacity: 1"],
      source,
    );
  },
);

function expectCssRule(
  selector: string,
  declarations: readonly string[],
  source = css,
): void {
  const rulePattern = new RegExp(
    `(?:^|\\}|\\*/)\\s*${escapeRegExp(selector)}\\s*\\{(?<body>[^}]*)\\}`,
  );
  // Git may check CSS out with CRLF on Windows; selectors use JS LF strings.
  const ruleBody = rulePattern.exec(source.replace(/\r\n?/g, "\n"))?.groups
    ?.body;

  expect(ruleBody, `missing CSS rule for ${selector}`).toBeDefined();
  const normalizedRuleBody = normalizeCss(ruleBody ?? "");
  for (const declaration of declarations) {
    expect(normalizedRuleBody).toContain(normalizeCss(declaration));
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeCss(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .trim();
}

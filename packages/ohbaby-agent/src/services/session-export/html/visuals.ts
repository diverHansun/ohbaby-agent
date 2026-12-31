import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Marked } from "marked";
import type { TokenizerAndRendererExtension, Tokens } from "marked";

/**
 * Draws what an answer shows as a picture while the export is written, so the
 * page needs neither a diagram library nor KaTeX. The page parses the same
 * Markdown with the same `marked` and puts each result where `raw` stands;
 * anything that cannot be drawn is left out here and stays source text there.
 */
export type Visual =
  | { readonly raw: string; readonly html: string; readonly display: boolean }
  | {
      readonly raw: string;
      /** Position in the page's image list. */
      readonly image: number;
      readonly mimeType: string;
    };

/** Same limits as the Web app. */
const DIAGRAM_LIMIT = 20_000;
const FORMULA_LIMIT = 5_000;

const DIAGRAM_FONT =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';

/** The page's own colours (template.css): an image cannot read its variables. */
const DIAGRAM_THEME = `<style>
:root{--pele-bg:#f8f8f7;--pele-fg:#1b1b1c;--pele-muted:#646466;--pele-line:#646466;--pele-surface:#eeeeed;--pele-surface-alt:#e3e3e2;--pele-border:#cdcdcc;--pele-accent:#646466}
@media(prefers-color-scheme:dark){:root{--pele-bg:#151516;--pele-fg:#e8e8e9;--pele-muted:#8f8f92;--pele-line:#8f8f92;--pele-surface:#1e1e20;--pele-surface-alt:#29292b;--pele-border:#39393b;--pele-accent:#8f8f92}}
</style>`;

/**
 * The Web app's formula rules (`markdown-math-syntax.ts`), after Pandoc: no
 * space just inside a single `$`, and a closing `$` must not touch a letter,
 * digit, `(` or `{`, so prices and shell variables stay text.
 */
const INLINE_FORMULAS = [
  /^\$\$(?=\S)((?:\\.|[^\\\n$])*?(?:\\\S|[^\s\\$]))\$\$/u,
  /^\$(?=[^\s$])((?:\\.|[^\\\n$])*?(?:\\\S|[^\s\\$]))\$(?![\w({])/u,
  /^\\\(((?:\\.|[^\\\n])+?)\\\)/u,
];
const BLOCK_FORMULA =
  /^ {0,3}(?:\$\$((?:(?!\$\$)[\s\S])+?)\$\$|\\\[((?:(?!\\\])[\s\S])+?)\\\])[ \t]*(?:\n+|$)/u;
const BLOCK_FORMULA_START = /(?:^|\n) {0,3}(?:\$\$|\\\[)/u;

const formulaTokens: TokenizerAndRendererExtension[] = [
  {
    name: "formulaBlock",
    level: "block",
    start(src): number | undefined {
      const match = BLOCK_FORMULA_START.exec(src);
      return match
        ? match.index + (match[0].startsWith("\n") ? 1 : 0)
        : undefined;
    },
    tokenizer(src): Tokens.Generic | undefined {
      const match = BLOCK_FORMULA.exec(src);
      if (!match) return undefined;
      const text = ((match[1] as string | undefined) ?? match[2]).trim();
      return { type: "formulaBlock", raw: match[0], text };
    },
  },
  {
    name: "formulaInline",
    level: "inline",
    start(src): number | undefined {
      const index = src.search(/\$|\\\(/u);
      return index < 0 ? undefined : index;
    },
    tokenizer(src): Tokens.Generic | undefined {
      for (const rule of INLINE_FORMULAS) {
        const match = rule.exec(src);
        if (match)
          return { type: "formulaInline", raw: match[0], text: match[1] };
      }
      return undefined;
    },
  },
];

const markdown = new Marked({
  // As in template.js: raw HTML is text, so nothing inside it is a token.
  tokenizer: {
    html: (): undefined => undefined,
    tag: (): undefined => undefined,
  },
  extensions: formulaTokens,
});

function language({ lang }: Tokens.Code): string | undefined {
  return lang?.trim().split(/\s/u, 1)[0].toLowerCase();
}

/** The diagram as a standalone SVG file, or undefined when it has none. */
async function drawDiagram(source: string): Promise<string | undefined> {
  if (source.length > DIAGRAM_LIMIT) return undefined;
  const { detectType, render } = await import("pele");
  try {
    if (!detectType(source)) return undefined;
    const { svg } = render(source, {
      fontFamily: DIAGRAM_FONT,
      fontSize: 14,
      responsive: false,
      links: false,
      images: false,
    });
    // As an image the SVG must be well-formed XML, which has no control
    // characters.
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(svg))
      return undefined;
    return svg.replace(/>/u, () => `>${DIAGRAM_THEME}`);
  } catch {
    return undefined;
  }
}

async function drawFormula(
  tex: string,
  display: boolean,
): Promise<string | undefined> {
  if (tex.trim() === "" || tex.length > FORMULA_LIMIT) return undefined;
  const { default: katex } = await import("katex");
  try {
    return katex.renderToString(tex, {
      displayMode: display,
      throwOnError: true,
      strict: "ignore",
      // No links, images or HTML from model text.
      trust: false,
      maxSize: 10,
      maxExpand: 1000,
    });
  } catch {
    return undefined;
  }
}

/** KaTeX's stylesheet with its fonts inside, about 400 KB. */
export async function formulaStyles(): Promise<string> {
  const path = createRequire(import.meta.url).resolve(
    "katex/dist/katex.min.css",
  );
  const css = await readFile(path, "utf8");
  const fonts = new Map<string, string>();
  for (const [, file] of css.matchAll(/url\((fonts\/[\w-]+\.woff2)\)/gu))
    fonts.set(file, await readFile(join(dirname(path), file), "base64"));
  return css.replace(
    /src:url\((fonts\/[\w-]+\.woff2)\)[^;}]*/gu,
    (_, file: string) =>
      `src:url(data:font/woff2;base64,${fonts.get(file) ?? ""}) format("woff2")`,
  );
}

/** Finds and draws the diagrams, formulas and linked local images of `text`. */
export async function drawVisuals(
  text: string,
  {
    addImage,
    linkImage,
  }: {
    readonly addImage: (bytes: Uint8Array) => number;
    readonly linkImage: (
      href: string,
    ) => Promise<{ image: number; mimeType: string } | undefined>;
  },
): Promise<Visual[]> {
  const found = new Map<string, () => Promise<Visual | undefined>>();
  const formula = (raw: string, tex: string, display: boolean): void => {
    found.set(raw, async () => {
      const html = await drawFormula(tex, display);
      return html === undefined ? undefined : { raw, html, display };
    });
  };

  // `walkTokens` visits every nested token, table cells included.
  // eslint-disable-next-line @typescript-eslint/no-floating-promises
  markdown.walkTokens(markdown.lexer(text), (token) => {
    const { raw } = token;
    if (token.type === "formulaBlock" || token.type === "formulaInline") {
      const { text: tex } = token as Tokens.Generic & { text: string };
      formula(raw, tex, token.type === "formulaBlock");
    } else if (token.type === "code") {
      const code = token as Tokens.Code;
      const name = language(code);
      if (name === "math" || name === "latex") formula(raw, code.text, true);
      if (name === "mermaid" || name === "mmd")
        found.set(raw, async () => {
          const svg = await drawDiagram(code.text);
          if (svg === undefined) return undefined;
          const image = addImage(Buffer.from(svg, "utf8"));
          return { raw, image, mimeType: "image/svg+xml" };
        });
    } else if (token.type === "image") {
      const { href } = token as Tokens.Image;
      found.set(raw, async () => {
        const linked = await linkImage(href);
        return linked && { raw, ...linked };
      });
    }
  });

  const visuals: Visual[] = [];
  for (const draw of found.values()) {
    const visual = await draw();
    if (visual) visuals.push(visual);
  }
  return visuals;
}

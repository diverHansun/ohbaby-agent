import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import chalk, { type ForegroundColorName } from "chalk";
import type { Theme } from "../theme/tokens.js";
import { sanitizeTerminalText, wrapAnsi } from "./wrap.js";

export interface MarkdownRenderOptions {
  readonly width: number;
  readonly theme?: Theme;
}

function markdownTheme(theme?: Theme): MarkdownTheme {
  const color =
    (value: string | undefined) =>
    (text: string): string => {
      if (!value) return text;
      return value.startsWith("#")
        ? chalk.hex(value)(text)
        : chalk[value as ForegroundColorName](text);
    };
  return {
    heading: (text) => chalk.bold(color(theme?.text.heading)(text)),
    link: color(theme?.text.link),
    linkUrl: color(theme?.text.dim),
    code: (text) => color(theme?.text.strong)(`\`${text}\``),
    codeBlock: (text) => text,
    codeBlockBorder: color(theme?.text.muted),
    quote: color(theme?.text.normal),
    quoteBorder: color(theme?.text.muted),
    hr: color(theme?.text.muted),
    listBullet: color(theme?.text.muted),
    bold: chalk.bold,
    italic: chalk.italic,
    strikethrough: chalk.strikethrough,
    underline: chalk.underline,
    codeBlockIndent: "  ",
  };
}

// A fenced block, also inside a list or quote, possibly still unclosed. As in
// CommonMark, a ``` line with more backticks after it is not a fence.
const FENCED_BLOCK =
  /^(?<prefix>[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)*)(?<fence>`{3,}(?![^\n]*`)|~{3,})(?<info>[^\n]*)(?:\n[\s\S]*?(?:^[ \t>]*\k<fence>(?:(?<=`)`*|(?<=~)~*)[ \t]*$|(?![\s\S]))|(?![\s\S]))/u;
const CODE_SPAN =
  /(?<!`)(?<ticks>`+)(?!`)(?:(?!\n\n)[\s\S])+?(?<!`)\k<ticks>(?!`)/u;
// `![alt](target "title")`; the target may be in <> or hold one pair of ().
const INLINE_IMAGE =
  /(?<!\\)!\[(?<alt>[^[\]\n]*)\]\([ \t]*(?<target><[^<>\n]*>|(?:[^\s()`]|\([^\s()`]*\))+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/u;
// Code comes first, so the image syntax it quotes stays as written.
const CODE_OR_IMAGE = new RegExp(
  `${FENCED_BLOCK.source}|${CODE_SPAN.source}|${INLINE_IMAGE.source}`,
  "gmu",
);

function staysInContainer(block: string, prefix: string): boolean {
  const depth = prefix.split(">").length - 1;
  const content = prefix.slice(prefix.lastIndexOf(">") + 1);
  const indent = depth ? content.replace(/^[ \t]/u, "").length : content.length;
  return block
    .trimEnd()
    .split("\n")
    .slice(1)
    .every((line) => {
      // A blank line outside the quote ends it. Inside code, extra '>'
      // characters (e.g. closing an HTML tag) belong to the drawing.
      let rest = line;
      for (let i = 0; i < depth; i++) {
        const marker = /^[ \t]*>[ \t]?/u.exec(rest);
        if (!marker) return false;
        rest = rest.slice(marker[0].length);
      }
      return !rest.trim() || rest.length - rest.trimStart().length >= indent;
    });
}

/**
 * Replace interactive drawings with a pointer to the web or desktop client.
 * pi-tui has no image branch, so `![alt](address)` would show only the alt
 * text. Rewrite it to the alt and the address; the address goes in inline
 * code, which needs no escaping and keeps spaces together. `data:` images and
 * anything not recognized stay as they are.
 */
function adaptMarkdown(markdown: string): string {
  return markdown.replace(CODE_OR_IMAGE, (whole: string, ...rest) => {
    const groups = rest.at(-1) as Partial<
      Record<"alt" | "target" | "prefix" | "info", string>
    >;
    if (
      groups.prefix !== undefined &&
      /^visual(?:\s|$)/iu.test(groups.info?.trim() ?? "")
    ) {
      const prefix = groups.prefix;
      // An unterminated nested fence can match another block's closing
      // fence. Leave it alone if it crossed the list or quote boundary.
      if (prefix && !staysInContainer(whole, prefix)) return whole;
      const hint =
        "Interactive visual · open this session in the desktop app or run `ohbaby serve`";
      // A top-level fence interrupts lists and tables. Keep that boundary
      // and do not let a following horizontal rule underline the hint.
      return prefix.trim() ? prefix + hint : `\n${prefix}${hint}\n`;
    }
    const target = groups.target?.replace(/^<|>$/gu, "");
    if (
      !target ||
      /^data:/iu.test(target) ||
      target.includes("`") ||
      groups.alt?.includes("`")
    ) {
      return whole;
    }
    return groups.alt ? `${groups.alt} (\`${target}\`)` : `\`${target}\``;
  });
}

export function mdToAnsi(
  markdown: string,
  options: MarkdownRenderOptions,
): string[] {
  const width = Math.max(1, Math.floor(options.width));
  const source = sanitizeTerminalText(markdown);
  try {
    // Only invoke the public text component. Ink owns terminal IO and input.
    const rendered = new Markdown(
      source,
      0,
      0,
      markdownTheme(options.theme),
      undefined,
      {
        preserveOrderedListMarkers: true,
        renderLatex: false,
        transform: adaptMarkdown,
      },
    ).render(width);
    // Pi detects terminal hyperlink support and retains visible URLs otherwise.
    // Only generated web links survive the display boundary; raw input above
    // cannot inject OSC controls. Wrapping closes links on each physical row.
    return rendered.flatMap((line) =>
      wrapAnsi(line.trimEnd(), width, { hyperlinks: true }),
    );
  } catch {
    return wrapAnsi(source, width);
  }
}

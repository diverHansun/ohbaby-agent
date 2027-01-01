import { t } from "../../i18n/index.js";
import DOMPurify from "dompurify";
import { Marked, Renderer, Tokenizer } from "marked";
import type { MarkedExtension, Tokens } from "marked";
import {
  isFileLinkTarget,
  isInlineCodeFilePath,
} from "../side-panel/files/file-ref-target.js";
import { isVisualLang, needsThree } from "./interactive-visual.js";
import { COPY_ICON } from "./markdown-icons.js";
import { isMermaidLang } from "./markdown-mermaid.js";
import {
  createMathExtension,
  isClosedFence,
  isMathLang,
  mathAttrs,
} from "./markdown-math-syntax.js";

function randomToken(): string {
  return Array.from(
    globalThis.crypto.getRandomValues(new Uint8Array(12)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Markdown renders to one sanitized HTML string, so a code block's copy
 * button is part of that string and the container handles its clicks.
 *
 * The token marks the buttons this renderer wrote. Model output may carry raw
 * HTML that survives sanitizing (class, data-*, style), so a forged block could
 * show one command and copy a hidden one; a value it cannot know rules that
 * out. `getRandomValues` works without a secure context, unlike `randomUUID`.
 */
export const COPY_TOKEN = randomToken();
/**
 * Prefix of every `data-file-*` value this renderer writes; sanitizing strips
 * it and drops values without it. It sits inside the value, and the attribute
 * comes first in its tag, because raw HTML can swallow the start of the next
 * element and take over the attributes after it.
 */
const REF_PREFIX = `${randomToken()}:`;
const copyButton = (): string =>
  `<button type="button" class="ohb-code-copy" data-code-copy="${COPY_TOKEN}" aria-label="${escapeHtml(t("shared.copyCode"))}"></button>`;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fallbackImageLabel(rawHref: string): string {
  const trimmed = rawHref.trim();
  if (trimmed === "" || /^data:/iu.test(trimmed)) return t("shared.image");
  const withoutQuery = trimmed.split(/[?#]/u, 1)[0] ?? "";
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    // Keep the raw target if percent-encoding is malformed.
  }
  const unified = decoded.replaceAll("\\", "/").replace(/\/+$/u, "");
  const name = unified.slice(unified.lastIndexOf("/") + 1);
  return name || t("shared.image");
}

/**
 * CommonMark only lets `**` open or close beside punctuation when a space or
 * more punctuation sits on the other side, which Chinese text never has:
 * `**注意：**内容` keeps its stars. When the standard rule finds nothing, this
 * retries one narrow case: a `**...**` pair without stars or line breaks
 * inside, with CJK text inside or right beside it. The open and close checks
 * follow deepseek-harness, so `2 ** 3` and glob paths stay as they are.
 */
const CJK =
  /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{scx=Bopomofo}]/u;
const PUNCT = /[\p{P}\p{S}]/u;
const SPACE = /^\s?$/u;
const CANDIDATE = /^\*\*(?!\*)((?:[^*\n`]|`[^`\n]*`)+?)\*\*(?!\*)/u;

/** The last character of `text`; it reads only the end, so long lines stay cheap. */
export const lastChar = (text: string): string =>
  Array.from(text.slice(-2)).at(-1) ?? "";
/** The first character of `text`, reading only the start. */
export const firstChar = (text: string): string =>
  Array.from(text.slice(0, 2))[0] ?? "";

const canOpen = (prev: string, next: string): boolean =>
  !SPACE.test(next) &&
  (!PUNCT.test(next) || SPACE.test(prev) || PUNCT.test(prev) || CJK.test(prev));
const canClose = (prev: string, next: string, inner: string): boolean =>
  !SPACE.test(prev) &&
  (!PUNCT.test(prev) ||
    SPACE.test(next) ||
    PUNCT.test(next) ||
    CJK.test(next) ||
    CJK.test(inner));

function cjkStrong(
  this: Tokenizer,
  src: string,
  masked: string,
  prevChar = "",
): Tokens.Em | Tokens.Strong | undefined {
  const standard = Tokenizer.prototype.emStrong.call(
    this,
    src,
    masked,
    prevChar,
  );
  if (standard) return standard;
  const match = CANDIDATE.exec(src);
  if (!match) return undefined;
  const inner = match[1];
  const before = lastChar(prevChar);
  const next = firstChar(src.slice(match[0].length));
  if (!canOpen(before, firstChar(inner))) return undefined;
  if (!canClose(lastChar(inner), next, inner)) return undefined;
  if (!(CJK.test(before) || CJK.test(next) || CJK.test(inner)))
    return undefined;
  return {
    type: "strong",
    raw: match[0],
    text: inner,
    tokens: this.lexer.inlineTokens(inner),
  };
}

const defaults = new Renderer();
/**
 * The wrapper holds the button still while the code scrolls sideways. The
 * default output keeps escaping and the language class as they were.
 */
const codeBlock = (token: Tokens.Code, attrs = ""): string =>
  `<div class="ohb-code-block"${attrs}>${copyButton()}${defaults.code(token)}</div>`;

/** Mermaid and visual blocks carry the page token, which forged HTML cannot. */
function drawingAttrs(token: Tokens.Code): string {
  if (isMermaidLang(token.lang)) return ` data-mermaid="${COPY_TOKEN}"`;
  // Three.js is not available yet, so `visual three` stays plain code.
  if (!isVisualLang(token.lang) || needsThree(token.lang)) return "";
  const open = isClosedFence(token.raw) ? "" : ' data-visual-open="true"';
  return ` data-visual="${COPY_TOKEN}"${open}`;
}

const options: MarkedExtension = {
  tokenizer: { emStrong: cjkStrong },
  renderer: {
    code(token): string {
      return codeBlock(token, drawingAttrs(token));
    },
    /**
     * The wrapper scrolls so the table keeps table layout: three columns or
     * fewer fill the text width, four or more take their natural width and
     * scroll inside the wrapper, which keyboards can then focus.
     */
    table(token): string {
      const wide = token.header.length >= 4;
      const attrs = wide
        ? ' class="ohb-table-scroll is-wide" tabindex="0" role="region" aria-label="Scrollable table"'
        : ' class="ohb-table-scroll"';
      // The cells need this render's parser, which `defaults` does not have.
      return `<div${attrs}>${Renderer.prototype.table.call(this, token)}</div>`;
    },
    /**
     * Images render as plain placeholders (A6/A7), never live `<img>`: the
     * caller decides after sanitizing what may load, and streaming replies stay
     * placeholders.
     */
    image(token): string {
      const rawHref = token.href;
      const alt = token.text.trim() || fallbackImageLabel(rawHref);
      return `<span data-file-src="${REF_PREFIX}${escapeHtml(rawHref)}" class="ohb-md-image">${escapeHtml(alt)}</span>`;
    },
  },
};

const mathExtension: MarkedExtension = {
  extensions: createMathExtension(COPY_TOKEN),
  renderer: {
    code(token): string | false {
      // An unclosed or empty block is still being written: plain code.
      if (!isMathLang(token.lang) || !isClosedFence(token.raw)) return false;
      if (!token.text.trim()) return false;
      return codeBlock(token, mathAttrs(COPY_TOKEN, token.text, true));
    },
  },
};

const fileLinksExtension: MarkedExtension = {
  renderer: {
    link(token): string | false {
      const href = token.href;
      if (
        /^(?:https?|mailto|tel|sms|ftp):/iu.test(href) ||
        href.startsWith("#")
      )
        return false;
      const label = this.parser.parseInline(token.tokens);
      if (!isFileLinkTarget(href)) return label;
      const escaped = escapeHtml(href);
      return `<a data-file-ref="${REF_PREFIX}${escaped}" title="${escaped}" role="link" tabindex="0">${label}</a>`;
    },
    codespan(token): string | false {
      if (!isInlineCodeFilePath(token.text)) return false;
      const escaped = escapeHtml(token.text);
      return `<code data-file-ref="${REF_PREFIX}${escaped}" title="${escaped}" role="link" tabindex="0">${escaped}</code>`;
    },
  },
};

// Four module instances (math × fileLinks), so each render picks one cleanly.
export const markdown = new Marked(options);
const mathMarkdown = new Marked(options, mathExtension);
const fileLinksMarkdown = new Marked(options, fileLinksExtension);
const mathFileLinksMarkdown = new Marked(
  options,
  mathExtension,
  fileLinksExtension,
);

export function getMarkdownParser({
  math = false,
  fileLinks = false,
}: { readonly math?: boolean; readonly fileLinks?: boolean } = {}): Marked {
  if (math && fileLinks) return mathFileLinksMarkdown;
  if (math) return mathMarkdown;
  if (fileLinks) return fileLinksMarkdown;
  return markdown;
}

/** Everything that would fetch remote/local media, CSS, or submit forms. */
const FORBIDDEN_TAGS = [
  "img",
  "style",
  "picture",
  "source",
  "video",
  "audio",
  "track",
  "form",
];
const MEDIA_ATTRS = ["src", "srcset", "style", "poster", "background"];

/** The target behind a value this renderer wrote; null for anything else. */
const genuineTarget = (value: string | null): string | null =>
  value?.startsWith(REF_PREFIX) ? value.slice(REF_PREFIX.length) : null;

/**
 * Unified HTML sanitizer shared by `renderMarkdown` and `createMarkdownStream`
 * (A6/A7): HTML profile only (no SVG/MathML), media/form tags and fetching attrs
 * forbidden, forged `data-file-*` attributes stripped, and copy icons restored
 * only inside genuine renderer-emitted copy buttons.
 */
export function sanitizeMarkdownHtml(html: string): string {
  const fragment = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: FORBIDDEN_TAGS,
    FORBID_ATTR: MEDIA_ATTRS,
    RETURN_DOM_FRAGMENT: true,
  });
  for (const element of fragment.querySelectorAll("[data-file-ref]")) {
    const target = genuineTarget(element.getAttribute("data-file-ref"));
    if (target === null) {
      element.removeAttribute("data-file-ref");
      continue;
    }
    element.setAttribute("data-file-ref", target);
    // Hovering shows what a click opens, even on an element raw HTML started.
    element.setAttribute("title", target);
  }
  for (const element of fragment.querySelectorAll("[data-file-src]")) {
    const target = genuineTarget(element.getAttribute("data-file-src"));
    if (target === null) {
      element.removeAttribute("data-file-src");
      element.classList.remove("ohb-md-image");
      if (element.getAttribute("class") === "")
        element.removeAttribute("class");
      continue;
    }
    element.setAttribute("data-file-src", target);
  }
  // An image button without its `src` only draws a broken icon. Other inputs
  // stay: task lists are checkboxes.
  for (const input of fragment.querySelectorAll("input")) {
    if (input.type === "image") input.remove();
  }
  // Inline code inside a link yields to its enclosing `<a>`.
  for (const code of fragment.querySelectorAll("a code[data-file-ref]")) {
    code.removeAttribute("data-file-ref");
    code.removeAttribute("title");
    code.removeAttribute("role");
    code.removeAttribute("tabindex");
  }
  for (const button of fragment.querySelectorAll("button[data-code-copy]")) {
    if (button.getAttribute("data-code-copy") === COPY_TOKEN) {
      button.innerHTML = COPY_ICON;
    }
  }
  const holder = document.createElement("div");
  holder.append(fragment);
  return holder.innerHTML;
}

export function renderMarkdown(
  text: string,
  {
    math = false,
    fileLinks = false,
  }: { readonly math?: boolean; readonly fileLinks?: boolean } = {},
): string {
  const parser = getMarkdownParser({ math, fileLinks });
  const html = parser.parse(text, { async: false });
  return sanitizeMarkdownHtml(html);
}

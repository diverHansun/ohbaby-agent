import type { BundledLanguage, Highlighter, ThemedToken } from "shiki";
import { baseName } from "./file-paths.js";

/** Bigger files still show, just without colour (03 §3.1). */
export const HIGHLIGHT_MAX_BYTES = 256 * 1024;
export const HIGHLIGHT_MAX_LINES = 5000;

/** The app has one light theme; a dark one joins here when the app gets it. */
const THEME = "github-light" as const;

const EXTENSIONS: Readonly<Partial<Record<string, BundledLanguage>>> = {
  ts: "ts",
  tsx: "tsx",
  mts: "ts",
  cts: "ts",
  js: "js",
  jsx: "jsx",
  mjs: "js",
  cjs: "js",
  vue: "vue",
  svelte: "svelte",
  py: "py",
  rb: "rb",
  go: "go",
  rs: "rs",
  java: "java",
  kt: "kt",
  kts: "kts",
  scala: "scala",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  hpp: "cpp",
  cs: "cs",
  php: "php",
  sh: "sh",
  bash: "bash",
  zsh: "zsh",
  fish: "fish",
  ps1: "powershell",
  sql: "sql",
  graphql: "graphql",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  css: "css",
  scss: "scss",
  less: "less",
  json: "json",
  jsonc: "jsonc",
  json5: "json5",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  ini: "ini",
  md: "markdown",
  markdown: "markdown",
  mdx: "mdx",
  lua: "lua",
  r: "r",
  dart: "dart",
  zig: "zig",
  diff: "diff",
  patch: "diff",
  proto: "proto",
};

const FILENAMES: Readonly<Partial<Record<string, BundledLanguage>>> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  "cmakelists.txt": "cmake",
};

/** The shiki language for a file name; unknown names stay plain text. */
export function codeLanguage(path: string): BundledLanguage | undefined {
  const name = baseName(path).toLowerCase();
  const special = FILENAMES[name];
  if (special) return special;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? EXTENSIONS[name.slice(dot + 1)] : undefined;
}

export function canHighlight(text: string, size: number): boolean {
  if (size > HIGHLIGHT_MAX_BYTES) return false;
  let lines = 1;
  for (
    let index = text.indexOf("\n");
    index >= 0;
    index = text.indexOf("\n", index + 1)
  )
    if (++lines > HIGHLIGHT_MAX_LINES) return false;
  return true;
}

let highlighter: Promise<Highlighter> | undefined;

/**
 * One shared highlighter, loaded on the first code preview. It uses shiki's
 * JavaScript regex engine, so no WebAssembly ships; grammars load per use.
 */
function loadHighlighter(): Promise<Highlighter> {
  highlighter ??= (async () => {
    const [{ createHighlighter }, { createJavaScriptRegexEngine }] =
      await Promise.all([import("shiki"), import("shiki/engine/javascript")]);
    return createHighlighter({
      themes: [THEME],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    });
  })();
  // A failed load (offline chunk) may succeed on the next preview.
  highlighter.catch(() => {
    highlighter = undefined;
  });
  return highlighter;
}

/** Coloured tokens per line of `text`, one array per `\n`-separated line. */
export async function highlightLines(
  text: string,
  lang: BundledLanguage,
): Promise<ThemedToken[][]> {
  const shiki = await loadHighlighter();
  await shiki.loadLanguage(lang);
  return shiki.codeToTokensBase(text, { lang, theme: THEME });
}

import { parse, type DefaultTreeAdapterTypes } from "parse5";
import {
  loopCheckScript,
  VISUAL_POLICY,
  VISUAL_REPORTS,
} from "./visual-document.js";
import { guardVisualLoops } from "./visual-loops.js";

/**
 * Turns a complete HTML file into the page a preview runs, or into one file
 * that runs on its own. This pulls in both parsers, so it is loaded on demand
 * through `visual-file.ts`.
 */

/** Zero specificity, so any rule in the file wins. */
const DEFAULTS =
  ":where(html) { font-family: system-ui, sans-serif; line-height: 1.5; }";

/**
 * Reports `ready` after the page has had a chance to paint. A script that does
 * not load only fires an event at its own element, hence the capture; a page
 * without its library is broken, while a missing image or font is not.
 */
const PREVIEW = `(() => {${VISUAL_REPORTS}
  addEventListener("error", ({ target }) => {
    if (target?.localName !== "script") return;
    send({ type: "error", message: "Couldn't load script " + (target.getAttribute("src") ?? "import") });
  }, true);
  addEventListener("load", () => {
    requestAnimationFrame(() => requestAnimationFrame(() => send({ type: "ready" })));
  });
})();`;

/** A downloaded page has nobody to report to, so it says so itself. */
function standalone(loopMessage: string): string {
  const text = JSON.stringify(loopMessage).replaceAll("<", "\\u003c");
  return `(() => {${loopCheckScript(`
      const note = document.createElement("div");
      note.setAttribute("role", "alert");
      note.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:24px;background:Canvas;color:CanvasText;font:16px/1.5 system-ui,sans-serif";
      note.textContent = ${text};
      document.documentElement.append(note);`)}
})();`;
}

type Element = DefaultTreeAdapterTypes.Element;

function childTag(
  parent: DefaultTreeAdapterTypes.ParentNode,
  name: string,
): Element | undefined {
  return parent.childNodes.find(
    (node): node is Element => "tagName" in node && node.tagName === name,
  );
}

const attribute = (element: Element, name: string): string | undefined =>
  element.attrs
    .find((attr) => attr.name === name)
    ?.value.trim()
    .toLowerCase();

export interface VisualOutline {
  readonly title?: string;
  readonly three: boolean;
  /** Just after the doctype, before anything that could load or run. */
  readonly start: number;
}

/** Undefined unless the file itself has a doctype, html, head and body. */
export function outlineVisual(text: string): VisualOutline | undefined {
  const root = parse(text, { sourceCodeLocationInfo: true });
  const doctype = root.childNodes.find(
    (node) => node.nodeName === "#documentType",
  );
  const html = childTag(root, "html");
  const head = html && childTag(html, "head");
  const body = html && childTag(html, "body");
  const start = doctype?.sourceCodeLocation?.endOffset;
  // The parser fills in missing elements, but gives those no start tag.
  if (
    start === undefined ||
    !head ||
    ![html, head, body].every((node) => node?.sourceCodeLocation?.startTag)
  )
    return undefined;
  const title = childTag(head, "title")
    ?.childNodes.map((node) => ("value" in node ? node.value : ""))
    .join("")
    .trim();
  return {
    ...(title ? { title } : {}),
    three: head.childNodes.some(
      (node) =>
        "tagName" in node &&
        node.tagName === "meta" &&
        attribute(node, "name") === "ohbaby-visual" &&
        attribute(node, "content") === "three",
    ),
    start,
  };
}

/**
 * The additions go right after the doctype. The parser opens html and head for
 * them, then merges the file's own html attributes and ignores its head tag,
 * so the policy is in force before any of the file is read.
 */
function buildPage(
  text: string,
  start: number,
  runtime: string,
  three?: string,
): string {
  // Edits all come after the doctype, so `start` still holds.
  const guarded = guardVisualLoops(text);
  return `${guarded.slice(0, start)}<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${VISUAL_POLICY}"><style>${DEFAULTS}</style><script>${runtime}</script>${three ? `<script>${three}</script>` : ""}${guarded.slice(start)}`;
}

/** The `srcdoc` of a preview. */
export function buildVisualPreview(
  text: string,
  start: number,
  three?: string,
): string {
  return buildPage(text, start, PREVIEW, three);
}

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;");

/**
 * One file that works offline. The page inside inherits the outer policy,
 * which also keeps the iframe from navigating away.
 */
export function buildVisualFile(
  text: string,
  {
    start,
    three,
    title,
    loopMessage,
  }: {
    readonly start: number;
    readonly three?: string;
    readonly title: string;
    readonly loopMessage: string;
  },
): string {
  const page = buildPage(text, start, standalone(loopMessage), three);
  const name = escapeHtml(title);
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${VISUAL_POLICY}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name}</title>
<style>
html, body { height: 100%; margin: 0; overflow: hidden; }
iframe { display: block; width: 100%; height: 100%; border: 0; background: Canvas; color-scheme: light; }
</style>
</head>
<body>
<iframe sandbox="allow-scripts" title="${name}" srcdoc="${escapeHtml(page)}"></iframe>
</body>
</html>
`;
}

import { parse, type Statement } from "acorn";
import { simple } from "acorn-walk";
import {
  html as markup,
  parse as parseHtml,
  type DefaultTreeAdapterTypes,
} from "parse5";

interface Edit {
  start: number;
  end: number;
  text: string;
}

function applyEdits(source: string, edits: Edit[]): string {
  let result = "";
  let cursor = 0;
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
    result += source.slice(cursor, start) + text;
    cursor = end;
  }
  return result + source.slice(cursor);
}

/** Insert checks at statement boundaries, preserving labels and single-line loops. */
function guardScript(
  source: string,
  kind: "script" | "module" | "handler",
): string {
  const program = parse(source, {
    ecmaVersion: "latest",
    sourceType: kind === "module" ? "module" : "script",
    allowReturnOutsideFunction: kind === "handler",
  });
  const edits: Edit[] = [];
  const guard = ({ body }: { body: Statement }): void => {
    const check = "__ohbabyCheckLoop();";
    if (body.type === "BlockStatement") {
      const start = body.start + 1;
      edits.push({ start, end: start, text: check });
    } else {
      edits.push({ start: body.start, end: body.start, text: "{" + check });
      edits.push({ start: body.end, end: body.end, text: "}" });
    }
  };
  simple(program, {
    DoWhileStatement: guard,
    WhileStatement: guard,
    ForStatement: guard,
    ForOfStatement: guard,
    ForInStatement: guard,
  });
  return applyEdits(source, edits);
}

/**
 * Parse without mounting model HTML in the host page. Only edit executable
 * ranges in the sandbox copy. The original text stays intact for Copy.
 */
export function guardVisualLoops(html: string): string {
  const edits: Edit[] = [];
  const root = parseHtml(html, { sourceCodeLocationInfo: true });
  const nodes: DefaultTreeAdapterTypes.ChildNode[] = [...root.childNodes];
  for (const node of nodes) {
    if (!("tagName" in node)) continue;
    nodes.push(...node.childNodes);
    // A page can clone a template's scripts into the document.
    if ("content" in node) nodes.push(...node.content.childNodes);
    const loc = node.sourceCodeLocation;

    for (const { name, value } of node.attrs) {
      if (!name.startsWith("on") || !/\b(for|while)\b/u.test(value)) continue;
      const text = guardScript(value, "handler");
      if (text === value) continue;
      const attr = loc?.attrs?.[name];
      if (!attr) throw new Error("Cannot locate event handler");
      const escaped = text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
      edits.push({
        start: attr.startOffset,
        end: attr.endOffset,
        text: `${name}="${escaped}"`,
      });
    }
    if (node.tagName !== "script" || !loc?.startTag) continue;
    const type = node.attrs
      .find((a) => a.name === "type")
      ?.value.trim()
      .toLowerCase();
    if (
      type &&
      type !== "module" &&
      !type.includes("javascript") &&
      !type.includes("ecmascript")
    )
      continue;
    const start = loc.startTag.endOffset;
    const end = loc.endTag?.startOffset ?? html.length;
    // The SVG parser decodes entities and strips CDATA delimiters. HTML
    // script text, on the other hand, is raw and must stay that way.
    const svg = node.namespaceURI === markup.NS.SVG;
    const source = svg
      ? node.childNodes
          .map((child) => ("value" in child ? child.value : ""))
          .join("")
      : html.slice(start, end);
    if (!/\b(for|while)\b/u.test(source)) continue;
    const text = guardScript(source, type === "module" ? "module" : "script");
    if (text === source) continue;
    edits.push({
      start,
      end,
      text: svg ? text.replaceAll("&", "&amp;").replaceAll("<", "&lt;") : text,
    });
  }
  return applyEdits(html, edits);
}

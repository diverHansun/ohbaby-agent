import { Buffer } from "node:buffer";
import {
  CSS_TEMPLATE,
  HTML_TEMPLATE,
  MARKED_SCRIPT,
  VIEWER_SCRIPT,
} from "./assets.generated.js";
import type { ReaderPage } from "./reader.js";

/** Render an offline artifact without reading assets at runtime. */
export function renderHtml({
  document,
  formulaStyles = "",
  images,
}: ReaderPage): string {
  const assets: Record<string, string> = {
    STYLE: formulaStyles + CSS_TEMPLATE,
    DATA: Buffer.from(JSON.stringify(document), "utf8").toString("base64"),
    // Base64 has no character that could close the script element.
    IMAGES: JSON.stringify(images),
    MARKED: MARKED_SCRIPT,
    VIEWER: VIEWER_SCRIPT,
  };
  // Replace in a single pass: embedded text must never become another placeholder
  // or receive the special $&, $$, $` semantics of string replacements.
  return HTML_TEMPLATE.replace(
    /(?:\/\* )?\{\{(STYLE|DATA|IMAGES|MARKED|VIEWER)\}\}(?: \*\/)?/g,
    (_match, key: string) => assets[key],
  );
}

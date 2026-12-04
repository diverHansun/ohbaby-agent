import type { McpContentBlock } from "../types.js";
import type { RenderedMcpBlock } from "./content-renderer.js";

/** Include rejected media so a structured mirror cannot bypass its byte budget. */
export function mediaMirrors(
  blocks: readonly McpContentBlock[],
  rendered: readonly RenderedMcpBlock[],
): Map<string, string> {
  const mirrors = new Map<string, string>();
  for (const [index, block] of blocks.entries()) {
    let data: string | undefined;
    if (block.type === "image" || block.type === "audio") data = block.data;
    else if (
      block.type === "resource" &&
      block.resource.text === undefined &&
      /^(image|audio|video)\//iu.test(block.resource.mimeType?.trim() ?? "")
    )
      data = block.resource.blob;
    if (data)
      mirrors.set(
        data,
        rendered[index].media?.path ?? "[Embedded media omitted]",
      );
  }
  return mirrors;
}

export function replaceMediaValue(
  value: string,
  mirrors: ReadonlyMap<string, string>,
): string {
  const header = /^data:(?:image|audio|video)\/[^,]+;base64,/iu.exec(value);
  return mirrors.get(header ? value.slice(header[0].length) : value) ?? value;
}

/** Keep the original JSON spelling (including large numbers and duplicate keys). */
export function replaceMediaInText(
  text: string,
  mirrors: ReadonlyMap<string, string>,
): string {
  if (!mirrors.size || !/^\s*[[{"]/u.test(text)) return text;
  try {
    const projected = text.replace(
      /"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/gsu,
      (token: string, key: string | undefined): string => {
        if (key) return token;
        const value = token.includes("\\")
          ? (JSON.parse(token) as string)
          : token.slice(1, -1);
        const replacement = replaceMediaValue(value, mirrors);
        return value === replacement ? token : JSON.stringify(replacement);
      },
    );
    // A prose or truncated example that resembles JSON still belongs to the user.
    if (projected !== text) JSON.parse(projected);
    return projected;
  } catch {
    return text;
  }
}

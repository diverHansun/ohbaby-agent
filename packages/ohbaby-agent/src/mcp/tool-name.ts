import { createHash } from "node:crypto";

export const MAX_MCP_TOOL_NAME_CHARS = 64;
const encodedPart = /^(?:[A-Za-z0-9-]|__|_x[0-9a-f]+_)*$/u;

/** Legacy names carry encoded segment lengths, so restoring them needs no live server. */
export function shortenMcpToolName(name: string): string {
  if (name.length <= MAX_MCP_TOOL_NAME_CHARS) return name;
  const prefix = /^mcp_s(0|[1-9][0-9]*)_/u.exec(name);
  if (!prefix) return name;
  const serverEnd = prefix[0].length + Number(prefix[1]);
  const tool = /^_t(0|[1-9][0-9]*)_(.*)$/u.exec(name.slice(serverEnd));
  if (!tool) return name;
  if (
    Number(tool[1]) !== tool[2].length ||
    !encodedPart.test(name.slice(prefix[0].length, serverEnd)) ||
    !encodedPart.test(tool[2])
  )
    return name;
  const suffix = createHash("sha256").update(name).digest("hex").slice(0, 12);
  return (
    name.slice(0, MAX_MCP_TOOL_NAME_CHARS - suffix.length - 1) + "_" + suffix
  );
}

function sanitizeToolNamePart(value: string): string {
  let encoded = "";
  for (const character of value) {
    if (/^[a-zA-Z0-9-]$/u.test(character)) {
      encoded += character;
    } else if (character === "_") {
      encoded += "__";
    } else {
      encoded += `_x${character.codePointAt(0)?.toString(16) ?? "0"}_`;
    }
  }
  return encoded;
}

export function localToolName(serverName: string, toolName: string): string {
  const serverPart = sanitizeToolNamePart(serverName);
  const toolPart = sanitizeToolNamePart(toolName);
  const serverLength = String(serverPart.length);
  const toolLength = String(toolPart.length);
  return shortenMcpToolName(
    `mcp_s${serverLength}_${serverPart}_t${toolLength}_${toolPart}`,
  );
}

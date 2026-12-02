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
  if (
    !tool ||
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

/** Preserve registered names and project unknown historical names onto the wire alphabet. */
export function sanitizeReplayToolName(
  name: string,
  declaredToolNames: ReadonlySet<string>,
): string {
  if (typeof name !== "string")
    throw new Error("Tool call name must be a string.");
  if (declaredToolNames.has(name)) return name;
  name = shortenMcpToolName(name);
  return name.trim()
    ? name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, MAX_MCP_TOOL_NAME_CHARS)
    : "_invalid_tool_name";
}

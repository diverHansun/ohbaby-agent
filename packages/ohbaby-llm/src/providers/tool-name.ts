/** Preserve registered names and project unknown historical names onto the wire alphabet. */
export function sanitizeReplayToolName(
  name: string,
  declaredToolNames: ReadonlySet<string>,
): string {
  if (typeof name !== "string")
    throw new Error("Tool call name must be a string.");
  if (declaredToolNames.has(name)) return name;
  return name.trim()
    ? name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)
    : "_invalid_tool_name";
}

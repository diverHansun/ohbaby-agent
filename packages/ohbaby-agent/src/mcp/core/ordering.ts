export const MAX_MCP_TOOL_SCHEMA_DEPTH = 64;
export const MAX_MCP_TOOL_SCHEMA_CHARS = 32_768;
export class McpSchemaTooLargeError extends Error {}

export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Sort only object keys. Array order carries schema semantics. */
export function canonicalizeJsonSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const ancestors = new Set<object>();
  // A shared subtree can expand exponentially. Count a lower bound before copying;
  // the caller checks the exact serialized length including punctuation and escaping.
  let remaining = MAX_MCP_TOOL_SCHEMA_CHARS;
  function charge(length: number): void {
    remaining -= length;
    if (remaining < 0) throw new McpSchemaTooLargeError();
  }
  function visit(value: unknown, depth: number): unknown {
    charge(typeof value === "string" ? value.length + 2 : 1);
    if (depth > MAX_MCP_TOOL_SCHEMA_DEPTH)
      throw new Error("MCP schema is too deep.");
    if (
      value === null ||
      typeof value === "boolean" ||
      typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value))
    )
      return value;
    if (typeof value !== "object" || ancestors.has(value))
      throw new Error("MCP schema must be JSON.");
    ancestors.add(value);
    let result: unknown;
    if (Array.isArray(value)) {
      result = value.map((item) => visit(item, depth + 1));
    } else {
      const prototype = Reflect.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null)
        throw new Error("MCP schema must be JSON.");
      const record = value as Record<string, unknown>;
      result = Object.fromEntries(
        Object.keys(record)
          .sort(compareCodeUnits)
          .filter((key) => record[key] !== undefined)
          .map((key) => {
            charge(key.length + 2);
            return [key, visit(record[key], depth + 1)];
          }),
      );
    }
    ancestors.delete(value);
    return result;
  }
  return visit(schema, 0) as Record<string, unknown>;
}

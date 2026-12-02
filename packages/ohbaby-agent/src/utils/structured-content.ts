import { isDeepStrictEqual } from "node:util";

const MAX_COMPARISON_BYTES = 512 * 1024;

function parseComparableJson(text: string): unknown {
  let keys = 0;
  const parsed: unknown = JSON.parse(
    text,
    (_key: string, value: unknown, context?: { source?: string }): unknown => {
      if (
        typeof value === "number" &&
        (context?.source !== JSON.stringify(value) ||
          (Number.isInteger(value) && !Number.isSafeInteger(value)))
      ) {
        throw new Error("Ambiguous numeric representation");
      }
      if (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value)
      ) {
        keys += Object.keys(value).length;
      }
      return value;
    },
  );
  // JSON.parse silently drops repeated object keys. Count separators outside strings.
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|:/gu)) {
    if (token[0] === ":") keys--;
  }
  if (keys !== 0) throw new Error("Duplicate JSON keys");
  return parsed;
}

/** serialized is the JSON.stringify result; compare independent blocks without joining them. */
export function isStructuredContentText(
  text: string | readonly string[],
  serialized: string,
): boolean {
  const target = serialized.trim();
  const withinBudget = Buffer.byteLength(serialized) <= MAX_COMPARISON_BYTES;
  let expected: unknown;
  for (const block of typeof text === "string" ? [text] : text) {
    const candidate = block.trim();
    if (candidate === target) return true;
    if (
      !withinBudget ||
      !candidate.startsWith(target.charAt(0)) ||
      Buffer.byteLength(block) > MAX_COMPARISON_BYTES
    )
      continue;
    try {
      // Parse the canonical representation at most once for this entire response.
      if (expected === undefined) expected = JSON.parse(serialized) as unknown;
      if (isDeepStrictEqual(parseComparableJson(candidate), expected))
        return true;
    } catch {
      // Preserve ambiguous or non-JSON blocks and continue looking for an exact copy.
    }
  }
  return false;
}

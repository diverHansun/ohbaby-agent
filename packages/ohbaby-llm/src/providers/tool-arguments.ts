/** Keep valid wire JSON verbatim for replay, including its original whitespace. */
export function parseToolArguments(raw: string): {
  input: Record<string, unknown>;
  replayJson: string;
  parseError?: string;
} {
  const json = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  if (!json.trim()) return { input: {}, replayJson: "{}" };
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return {
      input: {},
      replayJson: "{}",
      parseError: "Invalid JSON in tool arguments.",
    };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return {
      input: {},
      replayJson: "{}",
      parseError: "Tool arguments must be a JSON object.",
    };
  return { input: value as Record<string, unknown>, replayJson: json };
}

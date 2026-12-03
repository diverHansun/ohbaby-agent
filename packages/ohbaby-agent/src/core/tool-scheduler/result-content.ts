import type { ToolCallResult } from "./types.js";

/** The exact body stored in a terminal tool part, before model-only metadata. */
export function toolResultBaseContent(
  result: Pick<ToolCallResult, "status" | "output" | "error">,
): string {
  if (result.status === "success" && result.output !== undefined)
    return result.output;
  const { error } = result;
  return JSON.stringify({
    status: result.status,
    output: result.output,
    error: error && {
      type: error.type,
      message: error.message,
      details: error.details,
    },
  });
}

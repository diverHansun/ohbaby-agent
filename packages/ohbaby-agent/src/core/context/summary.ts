import type { MessageWithParts } from "../message/index.js";
import { getMessageOrigin, isContextSummaryPart } from "../message/index.js";

export function isSummaryMessage(message: MessageWithParts): boolean {
  return getMessageOrigin(message) === "summary";
}

export function getSummaryMessages(
  history: readonly MessageWithParts[],
): readonly MessageWithParts[] {
  return history.filter(isSummaryMessage);
}

export function partitionSummary(history: readonly MessageWithParts[]): {
  readonly summaries: readonly MessageWithParts[];
  readonly nonSummary: readonly MessageWithParts[];
} {
  return {
    summaries: getSummaryMessages(history),
    nonSummary: history.filter((message) => !isSummaryMessage(message)),
  };
}

// Legacy summaries do not carry a user trail.
export function summaryUserTrailText(
  message: MessageWithParts,
): string | undefined {
  const value = message.parts.find(isContextSummaryPart)?.metadata?.userTrail;
  if (
    value &&
    typeof value === "object" &&
    "text" in value &&
    typeof value.text === "string" &&
    value.text.trim()
  )
    return value.text;
  return undefined;
}

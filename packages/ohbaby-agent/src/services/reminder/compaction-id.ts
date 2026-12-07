import { isActivePart } from "../../core/context/filters.js";
import type { MessageWithParts } from "../../core/message/index.js";

export function latestActiveCompactionId(
  history: readonly MessageWithParts[],
): string | undefined {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    for (const part of history[index].parts) {
      if (
        isActivePart(part) &&
        part.type === "text" &&
        !part.ignored &&
        part.text.trim() !== "" &&
        part.metadata?.kind === "context-summary" &&
        typeof part.metadata.compactionId === "string" &&
        part.metadata.compactionId.trim() !== ""
      )
        return part.metadata.compactionId;
    }
  }
  return undefined;
}

import type { ResolvedReasoning } from "./reasoning.js";
import type {
  ConversationProjection,
  ConversationUpdate,
  ConversationUpdateCapabilities,
  InterfaceProviderKind,
} from "./types.js";

export function conversationUpdateCapabilitiesFor(
  protocol: InterfaceProviderKind,
  configuredModel: string | undefined,
): (
  model: string,
  reasoning?: ResolvedReasoning,
) => ConversationUpdateCapabilities {
  return (model, reasoning) => {
    const enabled = configuredModel === model;
    const responses = enabled && protocol === "openai-responses";
    const adaptive =
      enabled &&
      protocol === "anthropic" &&
      reasoning?.wire === "anthropic-adaptive" &&
      reasoning.mode === "effort";
    return { effort: responses || adaptive, tools: responses };
  };
}

/** Keep control positions in model-message space; one assistant message may emit several wire items. */
export function indexConversationUpdates(
  projection: ConversationProjection | undefined,
  messageCount: number,
): ReadonlyMap<number, ConversationUpdate> {
  const updates = new Map<number, ConversationUpdate>();
  for (const update of projection?.updates ?? []) {
    if (
      !Number.isInteger(update.beforeMessage) ||
      update.beforeMessage < 0 ||
      update.beforeMessage > messageCount ||
      updates.has(update.beforeMessage)
    )
      throw new Error("Invalid or repeated conversation update position.");
    updates.set(update.beforeMessage, update);
  }
  return updates;
}

import type { UiMessage, UiMessagePart } from "ohbaby-sdk";
import { pairToolParts, type PairedToolPart } from "./tool-card.js";

/**
 * Tools the transcript never shows: todo calls live in the dock, and history
 * recalls show only in the activity slot while they run (history recall
 * display 02 §2.1).
 */
const HIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "todo_read",
  "todo_write",
  "history",
]);

export function isHiddenTool(name: string): boolean {
  return HIDDEN_TOOL_NAMES.has(name);
}

function hiddenToolCallIds(
  parts: readonly UiMessagePart[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const part of parts)
    if (part.type === "tool-call" && isHiddenTool(part.call.name))
      ids.add(part.call.id);
  return ids;
}

function isHiddenToolPart(
  part: UiMessagePart,
  hiddenCallIds: ReadonlySet<string>,
): boolean {
  return (
    (part.type === "tool-call" && hiddenCallIds.has(part.call.id)) ||
    (part.type === "tool-result" && hiddenCallIds.has(part.result.callId))
  );
}

function filterTodoToolParts(
  parts: readonly UiMessagePart[],
): readonly UiMessagePart[] {
  const hiddenCallIds = hiddenToolCallIds(parts);
  if (hiddenCallIds.size === 0) {
    return parts;
  }
  return parts.filter((part) => !isHiddenToolPart(part, hiddenCallIds));
}

/**
 * Drops hidden tool calls and their results from the transcript. A step that
 * lost a call is marked `hiddenToolCalls`, so its text never reads as the
 * turn's final answer; a step left with nothing to show is dropped.
 */
export function filterTodoToolMessages(
  messages: readonly UiMessage[],
): readonly UiMessage[] {
  const hiddenCallIds = hiddenToolCallIds(
    messages.flatMap((message) => message.parts),
  );
  if (hiddenCallIds.size === 0) {
    return messages;
  }

  return messages.flatMap((message) => {
    const parts = message.parts.filter(
      (part) => !isHiddenToolPart(part, hiddenCallIds),
    );
    if (parts.length === message.parts.length) return [message];
    if (parts.length === 0 && !message.outputLimit) return [];
    const hidCall = message.parts.some(
      (part) => part.type === "tool-call" && hiddenCallIds.has(part.call.id),
    );
    return [
      hidCall
        ? { ...message, parts, hiddenToolCalls: true as const }
        : { ...message, parts },
    ];
  });
}

/**
 * The parts a row draws in order, each call paired with its result. The note
 * the service saves on a cut-off reply is for the model; people read the
 * turn's end line.
 */
export function rowEntries(message: UiMessage): {
  readonly parts: readonly UiMessagePart[];
  readonly entries: readonly PairedToolPart[];
} {
  const parts = filterTodoToolParts(message.parts).filter(
    (part) => part.metadata?.kind !== "lifecycle-interruption",
  );
  return {
    entries: pairToolParts(parts.filter((part) => part.type !== "image")),
    parts,
  };
}

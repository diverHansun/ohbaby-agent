import {
  compareUiMessages,
  getScheduledStepRetry,
  listEndedTurns,
  listRetriedAttemptIds,
  type UiMessage,
  type UiMessagePart,
  type UiPromptSubmission,
  type UiRun,
  type UiTurn,
} from "ohbaby-sdk";
import type { TuiRuntimeStatus } from "./snapshot.js";

export interface TranscriptSplit {
  readonly committedMessages: readonly UiMessage[];
  readonly liveMessage: UiMessage | null;
}

/**
 * One append-only entry of the committed transcript. Whole messages map to a
 * single item; a streaming message is committed progressively as fragment
 * items so finished parts reach the terminal scrollback (via <Static>) while
 * the rest of the message is still being generated.
 */
export interface TranscriptItem {
  /** A turn's end line; its `message` is an empty placeholder. */
  readonly turnCompletion?: UiTurn;
  readonly id: string;
  readonly messageId: string;
  readonly message: UiMessage;
  /** Render a bottom margin: true for whole messages and final fragments. */
  readonly spacing: boolean;
  /** Set by the display layout: `message` holds one group's lookups. */
  readonly toolGroup?: "open" | "closed";
  /** Set by the display layout: where `message` starts in its source. */
  readonly partStart?: number;
}

export interface TranscriptCommitState {
  readonly committedItems: readonly TranscriptItem[];
  /** Parts already committed per fragmented message id. */
  readonly committedPartCounts: Readonly<Partial<Record<string, number>>>;
  readonly liveMessage: UiMessage | null;
}

/**
 * Advances the committed transcript: emits new items for messages that have
 * committed wholesale and fragment items for the sealed prefix of the live
 * message. Items are append-only (committed output is frozen in scrollback),
 * so previously committed parts are never re-emitted, and the returned arrays
 * keep their previous references when nothing changed.
 */
export function advanceTranscriptCommit(
  previous: TranscriptCommitState | undefined,
  messages: readonly UiMessage[],
  runtime: TuiRuntimeStatus,
  previousMessages: readonly UiMessage[] = [],
): TranscriptCommitState {
  const previousItems = previous?.committedItems ?? [];
  const previousCounts = previous?.committedPartCounts ?? {};
  const split = splitTranscript(
    withoutRetriedAttempts(messages, previousCounts),
    runtime,
  );
  const items = [...previousItems];
  const counts: Partial<Record<string, number>> = { ...previousCounts };
  const itemIndexById = new Map(
    previousItems.map((item, index) => [item.id, index] as const),
  );
  const committedMessageIds = new Set(
    previousItems.map((item) => item.messageId),
  );
  let changed = false;

  const insertItem = (item: TranscriptItem, before = -1): void => {
    if (before < 0) {
      itemIndexById.set(item.id, items.length);
      items.push(item);
    } else {
      items.splice(before, 0, item);
      for (let i = before; i < items.length; i++)
        itemIndexById.set(items[i].id, i);
    }
    committedMessageIds.add(item.messageId);
    changed = true;
  };

  for (const message of split.committedMessages) {
    const committedParts = counts[message.id];
    if (committedParts !== undefined) {
      if (committedParts < message.parts.length) {
        insertItem(
          fragmentItem(message, committedParts, message.parts.length, true),
        );
        counts[message.id] = message.parts.length;
      } else if (needsFinalItem(items, message)) {
        insertItem(finalItem(message));
      }
      continue;
    }

    if (committedMessageIds.has(message.id)) {
      // A whole-committed message changed after the fact (e.g. a late delta
      // or canonical update). Refresh the item in place so the dynamic
      // (non-Static) transcript re-renders it; the Static path keeps showing
      // the frozen output, exactly as before.
      const index = itemIndexById.get(message.id);
      if (
        index !== undefined &&
        items[index].message !== message &&
        needsFinalItem(items, message)
      ) {
        // The original item is frozen. Keep later updates on the fragment path
        // so they cannot add the same cut-off note to the original row as well.
        const from = items[index].message.parts.length;
        insertItem(
          from < message.parts.length
            ? fragmentItem(message, from, message.parts.length, true)
            : finalItem(message),
        );
        counts[message.id] = message.parts.length;
        continue;
      }
      if (index !== undefined && items[index].message !== message) {
        items[index] = { ...items[index], message };
        changed = true;
      }
      continue;
    }
    // Stop leaves a never-delivered steer at its acceptance time, which can
    // be before a newer step's already printed tool or text fragments.
    const restored =
      message.runtimeInputKind === "user-steer" &&
      previousMessages.at(-1)?.deliveryPending &&
      previousMessages.some(
        (old) =>
          old.id === message.id &&
          old.deliveryPending &&
          old.createdAt === message.createdAt,
      );
    const before = restored
      ? items.findIndex((item) => compareUiMessages(message, item.message) < 0)
      : -1;
    insertItem(
      { id: message.id, message, messageId: message.id, spacing: true },
      before,
    );
  }

  let liveMessage: UiMessage | null = null;
  if (split.liveMessage !== null) {
    const live = split.liveMessage;
    if (itemIndexById.has(live.id)) {
      return unchangedOrNext(previous, changed, items, counts, null);
    }

    const alreadyCommitted = counts[live.id] ?? 0;
    const start = Math.min(
      live.parts.length,
      getScheduledStepRetry(live)
        ? alreadyCommitted
        : Math.max(alreadyCommitted, computeLiveStartIndex(live)),
    );

    if (start > alreadyCommitted) {
      insertItem(fragmentItem(live, alreadyCommitted, start, false));
      counts[live.id] = start;
    }

    if (start === 0) {
      liveMessage = live;
    } else if (start < live.parts.length) {
      liveMessage = reuseLiveMessage(previous?.liveMessage ?? null, {
        ...live,
        parts: live.parts.slice(start),
      });
    }
  }

  return unchangedOrNext(previous, changed, items, counts, liveMessage);
}

/**
 * Drops the attempts a step retry replaced. Parts already frozen in the
 * scrollback stay; the rest goes, and an attempt with nothing frozen goes
 * entirely.
 */
export function withoutRetriedAttempts(
  messages: readonly UiMessage[],
  committedPartCounts: Readonly<Partial<Record<string, number>>> = {},
): readonly UiMessage[] {
  const retried = listRetriedAttemptIds(messages);
  if (retried.size === 0) return messages;
  return messages.flatMap((message) => {
    if (!retried.has(message.id)) return [message];
    const frozen = committedPartCounts[message.id] ?? 0;
    return frozen === 0 ? [] : [frozenPrefix(message, frozen)];
  });
}

// Same input, same object: commits compare messages by reference.
const frozenPrefixes = new WeakMap<
  UiMessage,
  { readonly frozen: number; readonly prefix: UiMessage }
>();

function frozenPrefix(message: UiMessage, frozen: number): UiMessage {
  const cached = frozenPrefixes.get(message);
  if (cached?.frozen === frozen) return cached.prefix;
  const prefix: UiMessage = {
    ...message,
    status: "completed",
    parts: message.parts.slice(0, frozen),
  };
  frozenPrefixes.set(message, { frozen, prefix });
  return prefix;
}

/**
 * Index of the first part of a streaming message that may still change.
 * Everything before it is "sealed" and safe to freeze into the scrollback:
 * text and reasoning parts once a later part exists, tool calls once they
 * reached a terminal status and their result is present. A tool call is never
 * separated from its result across the committed/live boundary.
 */
export function computeLiveStartIndex(message: UiMessage): number {
  const parts = message.parts;
  const lastIndex = parts.length - 1;
  const resultIndexByCallId = new Map<string, number>();
  parts.forEach((part, index) => {
    if (
      part.type === "tool-result" &&
      !resultIndexByCallId.has(part.result.callId)
    ) {
      resultIndexByCallId.set(part.result.callId, index);
    }
  });

  const sealed = (index: number): boolean => {
    const part = parts[index];
    switch (part.type) {
      case "text":
      case "reasoning":
        return index < lastIndex;
      case "tool-call":
        return (
          (part.call.status === "completed" || part.call.status === "failed") &&
          resultIndexByCallId.has(part.call.id)
        );
      case "tool-result":
      case "image":
        return true;
    }
  };

  let start = 0;
  while (start < parts.length && sealed(start)) {
    start += 1;
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (let index = 0; index < start; index += 1) {
      const part = parts[index];
      if (part.type !== "tool-call") {
        continue;
      }
      const resultIndex = resultIndexByCallId.get(part.call.id);
      if (resultIndex !== undefined && resultIndex >= start) {
        start = index;
        changed = true;
        break;
      }
    }
  }

  return start;
}

function fragmentItem(
  message: UiMessage,
  from: number,
  to: number,
  spacing: boolean,
): TranscriptItem {
  return {
    id: `${message.id}#${String(from)}-${String(to)}`,
    // Fragments are frozen; "completed" also collapses sealed reasoning parts
    // to their summary form instead of freezing the full reasoning text.
    message: {
      ...message,
      parts: message.parts.slice(from, to),
      status: "completed",
    },
    messageId: message.id,
    spacing,
  };
}

function finalItem(message: UiMessage): TranscriptItem {
  return {
    id: finalItemId(message.id),
    message: {
      ...message,
      parts: [],
      status: "completed",
    },
    messageId: message.id,
    spacing: true,
  };
}

function finalItemId(messageId: string): string {
  return `${messageId}#final`;
}

function needsFinalItem(
  items: readonly TranscriptItem[],
  message: UiMessage,
): boolean {
  const hasFinalSpacing = items.some(
    (item) => item.messageId === message.id && item.spacing,
  );
  if (!hasFinalSpacing) {
    return true;
  }

  return (
    outputLimitLabel(message) !== undefined &&
    !hasTruncationMarker(items, message.id)
  );
}

function hasTruncationMarker(
  items: readonly TranscriptItem[],
  messageId: string,
): boolean {
  return items.some(
    (item) =>
      item.messageId === messageId &&
      outputLimitLabel(item.message) !== undefined,
  );
}

export function outputLimitLabel(message: UiMessage): string | undefined {
  if (message.role !== "assistant") return undefined;
  switch (message.outputLimit) {
    case "text":
      return "response cut off";
    case "tool_calls":
      return "response cut off; tool calls not executed";
    case "no_text":
      return "response cut off; no visible text";
    default:
      // Preserve the marker on previously completed length-limited messages.
      return message.status === "completed" && message.finishReason === "length"
        ? "output truncated"
        : undefined;
  }
}

function unchangedOrNext(
  previous: TranscriptCommitState | undefined,
  changed: boolean,
  committedItems: readonly TranscriptItem[],
  committedPartCounts: Readonly<Partial<Record<string, number>>>,
  liveMessage: UiMessage | null,
): TranscriptCommitState {
  if (!changed && previous !== undefined) {
    return {
      committedItems: previous.committedItems,
      committedPartCounts: previous.committedPartCounts,
      liveMessage,
    };
  }

  return {
    committedItems,
    committedPartCounts,
    liveMessage,
  };
}

function reuseLiveMessage(
  previous: UiMessage | null,
  next: UiMessage,
): UiMessage {
  if (previous?.id !== next.id) {
    return next;
  }

  if (
    previous.status !== next.status ||
    previous.parts.length !== next.parts.length ||
    !previous.parts.every((part, index) => part === next.parts[index])
  ) {
    return next;
  }
  return previous;
}

/** The note saved on a cut-off reply is for the model, not for people. */
export function isInterruptionNote(part: UiMessagePart): boolean {
  return part.metadata?.kind === "lifecycle-interruption";
}

export function isVisibleTranscriptMessage(message: UiMessage): boolean {
  return (
    message.runtimeInputKind !== "subagent-status" &&
    message.runtimeInputKind !== "subagent-result" &&
    // Task results are for the agent only (Web background tasks D6).
    message.runtimeInputKind !== "background-task-result"
  );
}

/** Pending inputs are mutable and must stay out of frozen terminal scrollback. */
export function pendingSteerMessages(
  messages: readonly UiMessage[],
): readonly UiMessage[] {
  return messages.filter((message) => message.deliveryPending);
}

export function splitTranscript(
  messages: readonly UiMessage[],
  runtime: TuiRuntimeStatus,
): TranscriptSplit {
  // Apply the same structured-source display contract to live and recovered history.
  messages = messages.filter(
    (message) =>
      !message.deliveryPending && isVisibleTranscriptMessage(message),
  );
  const last = messages.at(-1);
  if (!last || runtime.kind === "idle" || runtime.kind === "error") {
    return { committedMessages: messages, liveMessage: null };
  }

  if (runtime.kind === "running") {
    const activeAttempt = messages.findLastIndex(
      (message) => message.runId === runtime.runId && keepsAttemptLive(message),
    );
    // A Steer or an assistant placeholder can follow a model attempt.
    // Keep them in the live tail while the attempt can still be retried.
    if (activeAttempt >= 0) {
      return {
        committedMessages: messages.slice(0, activeAttempt),
        liveMessage: messages[activeAttempt],
      };
    }
  }

  if (
    runtime.kind === "waiting-for-permission" &&
    hasPendingOrRunningTool(last)
  ) {
    return liveTail(messages, last);
  }

  if (last.role === "user" || last.outputLimit) {
    return { committedMessages: messages, liveMessage: null };
  }

  const isAssistant = last.role === "assistant";
  if (!isAssistant) {
    return { committedMessages: messages, liveMessage: null };
  }

  if (last.status === "streaming" || hasPendingOrRunningTool(last)) {
    return liveTail(messages, last);
  }

  if (runtime.kind === "running") {
    return liveTail(messages, last);
  }

  return { committedMessages: messages, liveMessage: null };
}

function liveTail(
  messages: readonly UiMessage[],
  liveMessage: UiMessage,
): TranscriptSplit {
  return {
    committedMessages: messages.slice(0, -1),
    liveMessage,
  };
}

function keepsAttemptLive(message: UiMessage): boolean {
  return (
    getScheduledStepRetry(message) !== undefined ||
    (message.role === "assistant" &&
      (message.status === undefined || message.status === "streaming") &&
      message.modelRequests?.some(
        (request) =>
          request.purpose === "agent-step" &&
          request.messageId === message.id &&
          request.runId === message.runId &&
          request.outcome === "running" &&
          request.startedAt > 0,
      ) === true)
  );
}

function hasPendingOrRunningTool(message: UiMessage): boolean {
  return message.parts.some(
    (part) =>
      part.type === "tool-call" &&
      (part.call.status === "pending" || part.call.status === "running"),
  );
}

/**
 * Adds an end line for each newly ended turn (`listEndedTurns`), once per run.
 * Lines are append-only during live use, like message fragments, except that a
 * failed turn's line is replaced once it no longer says so. When the
 * transcript is being restored, each line goes after the last item of its run
 * (or its prompt's user message) instead of at the end. A line whose turn has
 * no message left on screen (a rewound turn) is dropped with it.
 */
export function appendTurnCompletions(
  items: readonly TranscriptItem[],
  session: {
    readonly sessionId: string | null;
    readonly runs: readonly UiRun[];
    readonly prompts: readonly UiPromptSubmission[];
    /** The session's messages, hidden runtime inputs included. */
    readonly messages: readonly UiMessage[];
  },
  restoring = false,
): readonly TranscriptItem[] {
  items = dropOrphanTurnCompletions(items);
  const ended = new Map(
    listEndedTurns(session).map((turn) => [turn.runId, turn] as const),
  );
  const seen = new Set<string>();
  const current = items.map((item) => {
    if (!item.turnCompletion) return item;
    const { ending, runId } = item.turnCompletion;
    seen.add(runId);
    const turn = ended.get(runId);
    return turn && turn.ending !== ending
      ? { ...item, turnCompletion: turn }
      : item;
  });
  if (current.some((item, index) => item !== items[index])) items = current;
  const pending = [...ended.values()].filter((turn) => !seen.has(turn.runId));
  if (pending.length === 0) return items;
  const next = [...items];
  for (const turn of pending) {
    const id = `turn-completion:${turn.runId}`;
    const item: TranscriptItem = {
      id,
      messageId: id,
      spacing: true,
      turnCompletion: turn,
      message: {
        id,
        role: "system",
        createdAt: turn.timing.endedAt,
        parts: [],
      },
    };
    const index = restoring
      ? next.findLastIndex(
          (entry) =>
            entry.message.runId === turn.runId ||
            (turn.prompt !== undefined &&
              entry.messageId === turn.prompt.userMessageId),
        )
      : -1;
    if (index >= 0) next.splice(index + 1, 0, item);
    else next.push(item);
  }
  return next;
}

function dropOrphanTurnCompletions(
  items: readonly TranscriptItem[],
): readonly TranscriptItem[] {
  const lines = items.filter((item) => item.turnCompletion);
  if (lines.length === 0) return items;
  const runs = new Set(
    items.flatMap((item) =>
      !item.turnCompletion && item.message.runId ? [item.message.runId] : [],
    ),
  );
  const messages = new Set(
    items.flatMap((item) => (item.turnCompletion ? [] : [item.messageId])),
  );
  const orphan = (item: TranscriptItem): boolean => {
    const turn = item.turnCompletion;
    if (!turn) return false;
    const userMessageId = turn.prompt?.userMessageId;
    return (
      !runs.has(turn.runId) &&
      (userMessageId === undefined || !messages.has(userMessageId))
    );
  };
  return lines.some(orphan) ? items.filter((item) => !orphan(item)) : items;
}

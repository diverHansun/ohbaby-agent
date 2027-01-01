import type { UiMessage, UiMessagePart } from "ohbaby-sdk";
import type { TuiRuntimeStatus } from "./snapshot.js";
import {
  isInterruptionNote,
  outputLimitLabel,
  type TranscriptItem,
} from "./transcript.js";

/** What a lookup tool looks at; a group's title counts by kind. */
export type LookupKind = "read" | "list" | "search" | "webSearch" | "webFetch";

/** Tools that only look something up; runs of them fold into one group. */
const LOOKUP_TOOLS: Readonly<Partial<Record<string, LookupKind>>> = {
  read: "read",
  list: "list",
  grep: "search",
  glob: "search",
  web_search: "webSearch",
  web_fetch: "webFetch",
};

export function lookupKind(toolName: string): LookupKind | undefined {
  return LOOKUP_TOOLS[toolName];
}

/** A slice of one message: tools or other content, never both. */
interface Slice {
  readonly message: UiMessage;
  /** Index of its first part in the message it was cut from. */
  readonly from: number;
  readonly tool: boolean;
  /** Set for a slice that is a single lookup. */
  readonly lookup?: LookupKind;
}

/** A slice in its place in the transcript. */
interface Piece {
  readonly id: string;
  readonly messageId: string;
  readonly partStart: number;
  readonly slice: Slice;
}

/** One run of lookups, any other single piece, or a turn's end line. */
interface Entry {
  readonly pieces: Piece[];
  /** The transcript asked for a blank row after this entry. */
  spacing: boolean;
  readonly turnCompletion?: TranscriptItem;
}

export interface CommittedLayout {
  /** Everything but the last entry. */
  readonly head: readonly TranscriptItem[];
  /** All entries, without a blank row after the last. */
  readonly open: readonly TranscriptItem[];
  /** All entries, with a blank row after the last. */
  readonly closed: readonly TranscriptItem[];
  readonly last?: Entry;
  /** Parts committed so far per message, where its live rest starts. */
  readonly partCounts: ReadonlyMap<string, number>;
  readonly toolsExpanded: boolean;
}

export interface TranscriptLayout {
  /** Final rows; appending to the transcript only ever appends here. */
  readonly committed: readonly TranscriptItem[];
  /** Rows that may still change: a growing group and the live message. */
  readonly live: readonly TranscriptItem[];
  /** The blank row under the last committed row, until what follows is known. */
  readonly trailingGap: boolean;
}

/**
 * Lays out the committed transcript for display: consecutive lookups become
 * one group, whatever messages they came from, and a blank row separates tools
 * from other content but not from each other. Ctrl+O (`toolsExpanded`) shows
 * every call instead.
 */
export function layoutCommittedItems(
  items: readonly TranscriptItem[],
  toolsExpanded: boolean,
): CommittedLayout {
  const entries: Entry[] = [];
  const partCounts = new Map<string, number>();
  for (const item of items) {
    if (item.turnCompletion) {
      entries.push({
        pieces: [],
        spacing: item.spacing,
        turnCompletion: item,
      });
      continue;
    }
    const start = partCounts.get(item.messageId) ?? 0;
    partCounts.set(item.messageId, start + item.message.parts.length);
    addPieces(entries, item, start, toolsExpanded);
    const last = entries.at(-1);
    if (last && item.spacing) last.spacing = true;
  }
  const last = entries.at(-1);
  const head = entries
    .slice(0, -1)
    .flatMap((entry, index) =>
      toItems(entry, blankBetween(entry, entries[index + 1])),
    );
  return {
    head,
    open: last ? [...head, ...toItems(last, false)] : head,
    closed: last ? [...head, ...toItems(last, true)] : head,
    last,
    partCounts,
    toolsExpanded,
  };
}

/**
 * Joins the live message to the committed layout. Terminal scrollback is
 * append-only, so a group at the end stays live while its run can add to it.
 */
export function layoutTranscript(
  layout: CommittedLayout,
  liveMessage: UiMessage | null,
  runtime: TuiRuntimeStatus,
): TranscriptLayout {
  const { last, toolsExpanded } = layout;
  const joinable = last !== undefined && !toolsExpanded && isLookup(last);
  const live: Entry[] = joinable ? [{ ...last, pieces: [...last.pieces] }] : [];
  if (liveMessage)
    addPieces(
      live,
      { id: liveMessage.id, message: liveMessage, messageId: liveMessage.id },
      layout.partCounts.get(liveMessage.id) ?? 0,
      toolsExpanded,
    );
  const held =
    joinable &&
    (live[0].pieces.length > last.pieces.length ||
      (live.length === 1 &&
        mayStillGrow(runtime, last.pieces[0].slice.message.runId)));
  if (joinable && !held) live.shift();
  const next = live.at(0);
  const above = held ? undefined : last;
  // Below a tool the blank row depends on what follows; the end line draws its
  // own, and other content that ended has its blank row for good.
  const settled = above?.spacing === true && !isTool(above);
  const blank = above && next ? blankBetween(above, next) : settled;
  return {
    committed: held ? layout.head : blank ? layout.closed : layout.open,
    live: live.flatMap((entry, index) =>
      toItems(
        entry,
        index < live.length - 1 && blankBetween(entry, live[index + 1]),
        "open",
      ),
    ),
    trailingGap:
      above !== undefined && !next && !blank && !above.turnCompletion,
  };
}

/** Tools stay together; other content keeps the transcript's own spacing. */
function blankBetween(entry: Entry, next: Entry): boolean {
  return isTool(entry) === isTool(next)
    ? entry.spacing && !isTool(entry)
    : !entry.turnCompletion;
}

/** Stable across live → committed transitions. */
export function transcriptAnchorId(
  messageId: string,
  partStart: number,
): string {
  return JSON.stringify([messageId, partStart]);
}

function mayStillGrow(
  runtime: TuiRuntimeStatus,
  runId: string | undefined,
): boolean {
  return (
    runtime.kind === "waiting-for-permission" ||
    (runtime.kind === "running" && runtime.runId === runId)
  );
}

function addPieces(
  entries: Entry[],
  item: Pick<TranscriptItem, "id" | "message" | "messageId">,
  start: number,
  toolsExpanded: boolean,
): void {
  for (const slice of slicesOf(item.message, toolsExpanded)) {
    const piece: Piece = {
      id:
        slice.message === item.message
          ? item.id
          : `${item.id}@${String(slice.from)}`,
      messageId: item.messageId,
      partStart: start + slice.from,
      slice,
    };
    const last = entries.at(-1);
    if (
      slice.lookup &&
      last &&
      isLookup(last) &&
      last.pieces[0].slice.message.runId === slice.message.runId
    ) {
      last.pieces.push(piece);
      last.spacing = false;
    } else entries.push({ pieces: [piece], spacing: false });
  }
}

function isLookup(entry: Entry): boolean {
  return entry.pieces.at(0)?.slice.lookup !== undefined;
}

function isTool(entry: Entry): boolean {
  return entry.pieces.at(0)?.slice.tool === true;
}

/** One title for lookups that repeat a kind; otherwise one item per piece. */
function toItems(
  { pieces, turnCompletion }: Entry,
  spacing: boolean,
  toolGroup: "open" | "closed" = "closed",
): readonly TranscriptItem[] {
  if (turnCompletion) return [turnCompletion];
  const kinds = new Set(pieces.map(({ slice }) => slice.lookup));
  if (kinds.size < pieces.length) {
    const { id, messageId, partStart } = pieces[0];
    const message = groupMessage(pieces.map(({ slice }) => slice));
    return [{ id, messageId, partStart, message, spacing, toolGroup }];
  }
  return pieces.map(({ slice, ...place }, index) => ({
    ...place,
    message: slice.message,
    spacing: spacing && index === pieces.length - 1,
  }));
}

// Rendering caches rows by message object, so the same input must keep
// yielding the same objects.
const foldedSlices = new WeakMap<UiMessage, readonly Slice[]>();
const expandedSlices = new WeakMap<UiMessage, readonly Slice[]>();
const groupMessages = new WeakMap<
  Slice,
  { readonly message: UiMessage; readonly slices: readonly Slice[] }
>();

function slicesOf(
  message: UiMessage,
  toolsExpanded: boolean,
): readonly Slice[] {
  const cache = toolsExpanded ? expandedSlices : foldedSlices;
  const cached = cache.get(message);
  if (cached) return cached;
  const slices =
    message.role === "assistant"
      ? sliceMessage(message, toolsExpanded)
      : [{ message, from: 0, tool: false }];
  cache.set(message, slices);
  return slices;
}

function groupMessage(slices: readonly Slice[]): UiMessage {
  const cached = groupMessages.get(slices[0]);
  if (
    cached?.slices.length === slices.length &&
    cached.slices.every((slice, index) => slice === slices[index])
  )
    return cached.message;
  const message: UiMessage = {
    ...slices[0].message,
    status: slices[slices.length - 1].message.status,
    parts: slices.flatMap((slice) => slice.message.parts),
  };
  groupMessages.set(slices[0], { message, slices });
  return message;
}

/**
 * Cuts a message where tools and other content meet, and around each lookup
 * unless every call is shown. Parts that draw nothing are left out; a message
 * that draws nothing at all has no slices.
 */
function sliceMessage(
  message: UiMessage,
  toolsExpanded: boolean,
): readonly Slice[] {
  const results = new Map<string, UiMessagePart>();
  const calls = new Set<string>();
  for (const part of message.parts) {
    if (part.type === "tool-call") calls.add(part.call.id);
    else if (part.type === "tool-result" && !results.has(part.result.callId))
      results.set(part.result.callId, part);
  }
  const chunks: {
    readonly from: number;
    readonly tool: boolean;
    readonly lookup?: LookupKind;
    readonly parts: UiMessagePart[];
  }[] = [];
  message.parts.forEach((part, from) => {
    // A result goes with its call, wherever it stands.
    if (part.type === "tool-result" && calls.has(part.result.callId)) return;
    if (!isVisiblePart(part)) return;
    const call = part.type === "tool-call" ? part.call : undefined;
    const result = call && results.get(call.id);
    const parts = result ? [part, result] : [part];
    const tool = call !== undefined || part.type === "tool-result";
    const lookup = call && !toolsExpanded ? lookupKind(call.name) : undefined;
    const last = chunks.at(-1);
    if (last?.tool === tool && !lookup && !last.lookup)
      last.parts.push(...parts);
    else chunks.push({ from, tool, lookup, parts });
  });
  const cutOff = outputLimitLabel(message) !== undefined;
  if (cutOff && chunks.at(-1)?.tool !== false)
    chunks.push({ from: message.parts.length, tool: false, parts: [] });
  if (chunks.length === 1) {
    const [{ tool, lookup }] = chunks;
    return [{ message, from: 0, tool, lookup }];
  }
  // Only the last slice may carry the message's cut-off note.
  const { finishReason: _finish, outputLimit: _limit, ...plain } = message;
  return chunks.map(({ from, tool, lookup, parts }, index) => ({
    message: { ...(index === chunks.length - 1 ? message : plain), parts },
    from,
    tool,
    lookup,
  }));
}

/** Whether `renderMessageParts` draws anything for an assistant's part. */
function isVisiblePart(part: UiMessagePart): boolean {
  switch (part.type) {
    case "text":
      return part.text.trim() !== "" && !isInterruptionNote(part);
    case "reasoning":
      return part.saveState === "failed";
    case "image":
    case "tool-call":
    case "tool-result":
      return true;
  }
}

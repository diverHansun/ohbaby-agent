import type { UiMessage, UiToolCall, UiToolResult } from "ohbaby-sdk";
import type { ReasoningViewState } from "../../api/daemon/wire.js";
import { rowEntries } from "./message-parts.js";
import { isCompactionMessage } from "./message-text.js";
import { toolFailed, type PairedToolPart } from "./tool-card.js";
import {
  isDelegation,
  toolEnded,
  toolKind,
  type ToolKind,
} from "./tool-kinds.js";

export interface ActivityTool {
  readonly key: string;
  /** Absent for a result whose call was never recorded. */
  readonly call?: UiToolCall;
  readonly result?: UiToolResult;
}

/** Consecutive tool calls and finished thinking, drawn under one title. */
export interface ActivityGroup {
  /** The first tool's key; it changes when an earlier page extends the group. */
  readonly id: string;
  /** The entry the title is drawn before. */
  readonly lead: string;
  readonly members: readonly string[];
  /** Members that stay on screen while the group is folded. */
  readonly exposed: ReadonlySet<string>;
  readonly tools: readonly ActivityTool[];
  /** The tools the title counts; a call at work belongs to the status row. */
  readonly finished: readonly ActivityTool[];
}

export interface ActivityProjection {
  readonly groupOf: ReadonlyMap<string, ActivityGroup>;
  /** Finished thinking without text; it never shows. */
  readonly blank: ReadonlySet<string>;
  /** Calls the running turn is still at work on: the status row names them. */
  readonly working: ReadonlySet<string>;
  /** Each message's content in order: an entry's key, or null for the rest. */
  readonly rows: ReadonlyMap<string, readonly (string | null)[]>;
}

/** One finished call alone saves no space under a title. */
const MINIMUM_TOOLS = 2;
/** A title names this many kinds; the rest count as other. */
const MAXIMUM_KINDS = 3;

export const LIVE_REASONING = "live";

export function activityKey(
  messageId: string,
  entry: PairedToolPart | typeof LIVE_REASONING,
): string {
  const part =
    entry === LIVE_REASONING
      ? ["reasoning", LIVE_REASONING]
      : entry.kind === "tool"
        ? ["tool", entry.call.id]
        : entry.kind === "orphan-result"
          ? ["result", entry.result.callId]
          : ["part", entry.sourceIndex];
  return JSON.stringify([messageId, ...part]);
}

/**
 * A call with a row of its own: sending work to a subagent, or a command left
 * in the background. Read from the call itself, so a late execution record
 * never regroups the transcript.
 */
function standsAlone(
  call: UiToolCall,
  result: UiToolResult | undefined,
): boolean {
  return (
    isDelegation(call) ||
    (call.name === "bash" &&
      (call.input.run_in_background === true ||
        (result?.details?.kind === "bash" &&
          result.details.mode === "background")))
  );
}

/**
 * Groups the visible messages' tool calls in reading order. Only listed
 * content joins a group; anything else shows as usual and ends it, so a new
 * kind of message can never disappear into one.
 */
export function projectActivityGroups(input: {
  readonly messages: readonly UiMessage[];
  readonly reasoning: Readonly<Partial<Record<string, ReasoningViewState>>>;
  /** The run at work now; every other run has ended. */
  readonly activeRunId?: string;
  /** Turns whose error line replaces their interruption note. */
  readonly failedRunIds?: ReadonlySet<string>;
}): ActivityProjection {
  const groupOf = new Map<string, ActivityGroup>();
  const blank = new Set<string>();
  const working = new Set<string>();
  const rows = new Map<string, readonly (string | null)[]>();
  let runId: string | undefined;
  let members: string[] = [];
  let exposed = new Set<string>();
  let tools: ActivityTool[] = [];
  let unfinished = new Set<string>();

  const flush = (): void => {
    const finished = tools.filter((tool) => !unfinished.has(tool.key));
    if (finished.length >= MINIMUM_TOOLS) {
      const group: ActivityGroup = {
        exposed,
        finished,
        id: tools[0].key,
        lead: members[0],
        members,
        tools,
      };
      for (const key of members) groupOf.set(key, group);
    }
    members = [];
    exposed = new Set();
    tools = [];
    unfinished = new Set();
  };

  for (const message of input.messages) {
    const row: (string | null)[] = [];
    rows.set(message.id, row);
    const breakGroup = (): void => {
      row.push(null);
      flush();
    };
    const addReasoning = (
      key: string,
      text: string,
      finished: boolean,
    ): void => {
      if (finished && text.trim() === "") {
        blank.add(key);
        return;
      }
      row.push(key);
      members.push(key);
      if (!finished) exposed.add(key);
    };

    // Waiting input always sits last; it neither ends nor follows a group.
    if (message.deliveryPending) {
      row.push(null);
      continue;
    }
    if (message.runId !== runId) flush();
    runId = message.runId;
    if (
      (message.role !== "assistant" && message.role !== "tool") ||
      message.runtimeInputKind !== undefined ||
      isCompactionMessage(message)
    ) {
      breakGroup();
      continue;
    }
    if (message.parts.some((part) => part.type === "image")) breakGroup();

    const runEnded =
      message.runId === undefined || message.runId !== input.activeRunId;
    const live = input.reasoning[message.id];
    if (live)
      addReasoning(
        activityKey(message.id, LIVE_REASONING),
        live.content,
        runEnded || live.folded,
      );
    const hideNote =
      message.runId !== undefined &&
      input.failedRunIds?.has(message.runId) === true;
    for (const entry of rowEntries(message, hideNote).entries) {
      const key = activityKey(message.id, entry);
      if (entry.kind === "part") {
        if (entry.part.type === "reasoning")
          addReasoning(
            key,
            entry.part.text,
            runEnded || entry.part.endReason !== undefined,
          );
        else if (entry.part.type !== "text" || entry.part.text.trim() !== "")
          breakGroup();
        continue;
      }
      if (entry.kind === "tool" && standsAlone(entry.call, entry.result)) {
        breakGroup();
        continue;
      }
      row.push(key);
      members.push(key);
      if (entry.kind === "tool") {
        tools.push({ call: entry.call, key, result: entry.result });
        if (!runEnded && !toolEnded(entry.call, entry.result)) {
          unfinished.add(key);
          // The reader needs to see what they are asked to approve.
          if (entry.call.execution?.phase === "awaiting-approval")
            exposed.add(key);
          else working.add(key);
        }
      } else {
        tools.push({ key, result: entry.result });
      }
    }
    if (message.outputLimit) breakGroup();
  }
  flush();
  return { blank, groupOf, rows, working };
}

/** Whether an entry is folded away, still at work, or has nothing to show. */
export function activityHidden(
  projection: ActivityProjection,
  isOpen: (group: ActivityGroup) => boolean,
  key: string,
): boolean {
  if (projection.blank.has(key)) return true;
  const group = projection.groupOf.get(key);
  if (group && isOpen(group)) return false;
  return (
    projection.working.has(key) ||
    (group !== undefined && !group.exposed.has(key))
  );
}

/**
 * How a message's row sits in the stream. `empty`: all its content is folded
 * away. `continued`: it opens with more of the group above, so it closes up.
 */
export function activityRow(
  projection: ActivityProjection,
  isOpen: (group: ActivityGroup) => boolean,
  messageId: string,
): { readonly empty: boolean; readonly continued: boolean } {
  for (const key of projection.rows.get(messageId) ?? []) {
    if (key === null) return { continued: false, empty: false };
    const group = projection.groupOf.get(key);
    if (group?.lead === key) return { continued: false, empty: false };
    if (!activityHidden(projection, isOpen, key))
      return { continued: group !== undefined, empty: false };
  }
  return { continued: false, empty: true };
}

export function activityFailures(group: ActivityGroup): number {
  return group.finished.filter((tool) => toolFailed(tool.call, tool.result))
    .length;
}

/** The group's finished calls by kind, in the order each kind first appears. */
export function activityKinds(
  group: ActivityGroup,
): readonly (readonly [ToolKind, number])[] {
  const counts = new Map<ToolKind, number>();
  for (const { call } of group.finished) {
    const kind = toolKind(call?.name ?? "");
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const kinds = [...counts];
  const shown = new Map(kinds.slice(0, MAXIMUM_KINDS));
  for (const [, count] of kinds.slice(MAXIMUM_KINDS))
    shown.set("other", (shown.get("other") ?? 0) + count);
  return [...shown];
}

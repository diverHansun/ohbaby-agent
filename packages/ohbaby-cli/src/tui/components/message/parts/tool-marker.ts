import {
  createDurationAnchor,
  elapsedDurationMs,
  formatDurationSeconds,
  isToolStoppedByUser,
  type UiToolCall,
  type UiToolExecution,
  type UiToolResult,
} from "ohbaby-sdk";
import { visibleWidth } from "../../../render/wrap.js";
import type { Theme } from "../../../theme/index.js";

export interface ToolMarker {
  readonly color: string;
  readonly symbol: "○" | "●" | "✓" | "✗";
}

/** Columns the marker takes, including the space before the title. */
export const TOOL_MARKER_WIDTH = 2;
/** Shorter calls show no duration, so quick reads do not flash numbers. */
export const TOOL_DURATION_MINIMUM_MS = 2000;
/** Holds ` · 59m 59s`: neither its arrival nor its growth rewraps the title. */
const RUNNING_SUFFIX_WIDTH = 10;
/** A title keeps at least this much; below it the suffix is dropped. */
const MINIMUM_TITLE_WIDTH = 16;

/** The still status glyph of a tool row; it matches the todo panel's marks. */
export function toolMarker(
  call: UiToolCall,
  result: UiToolResult | undefined,
  theme: Theme,
): ToolMarker {
  if (isToolStoppedByUser(call, result))
    return { color: theme.text.dim, symbol: "✗" };
  const execution = result?.execution ?? call.execution;
  const done: ToolMarker = { color: theme.tool.success, symbol: "✓" };
  const running: ToolMarker = { color: theme.status.accent, symbol: "●" };
  switch (execution?.outcome) {
    case "success":
      return done;
    case "cancelled":
    case "error":
    case "rejected":
    case "timed-out":
      return { color: theme.tool.failed, symbol: "✗" };
    case undefined:
      break;
  }
  // Crash recovery ends a call with an error but no outcome.
  if (result?.error !== undefined || call.status === "failed")
    return { color: theme.tool.failed, symbol: "✗" };
  if (
    result ||
    call.status === "completed" ||
    execution?.endedAt !== undefined ||
    execution?.phase === "ended"
  )
    return done;
  if (execution ? execution.phase === "executing" : call.status === "running")
    return running;
  return {
    color:
      execution?.phase === "awaiting-approval"
        ? theme.status.waiting
        : theme.text.dim,
    symbol: "○",
  };
}

/** Why a call did not succeed, in the words the title carries. */
export function toolOutcomeText(execution: UiToolExecution): string {
  if (execution.outcome === "cancelled") return " · stopped";
  if (execution.outcome === "rejected") return " · rejected";
  return execution.outcome && execution.outcome !== "success"
    ? ` ⚠ ${execution.outcome}`
    : "";
}

export function toolDurationText(duration: string | undefined): string {
  return duration === undefined ? "" : ` · ${duration}`;
}

/**
 * Columns to keep free after a title of `width` for its outcome and duration;
 * 0 shows neither.
 */
export function toolSuffixWidth(
  execution: UiToolExecution | undefined,
  width: number,
): number {
  if (execution?.executionStartedAt === undefined && !execution?.outcome)
    return 0;
  let needed = RUNNING_SUFFIX_WIDTH;
  if (execution.endedAt !== undefined || execution.outcome) {
    const { endedAt, executionStartedAt: startedAt } = execution;
    const elapsed =
      startedAt === undefined || endedAt === undefined
        ? undefined
        : elapsedDurationMs(
            createDurationAnchor({ endedAt, monotonicNow: 0, startedAt }),
            0,
          );
    const duration =
      elapsed === undefined || elapsed < TOOL_DURATION_MINIMUM_MS
        ? undefined
        : formatDurationSeconds(elapsed / 1000);
    needed = visibleWidth(
      `${toolDurationText(duration)}${toolOutcomeText(execution)}`,
    );
  }
  return width - needed < MINIMUM_TITLE_WIDTH ? 0 : needed;
}

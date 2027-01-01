import type { UiPromptError, UiPromptSubmission } from "../contract/prompt.js";
import type {
  UiMessage,
  UiRun,
  UiToolCall,
  UiToolResult,
} from "../contract/snapshot.js";

/**
 * Turns as clients show them: one per ended main run, whether a user prompt,
 * a goal turn or a subagent result started it. Web and TUI share these rules
 * so a turn's time, result and label read the same in both.
 */

/** What started a turn; mirrors `UiRun.trigger`. */
export type UiTurnTrigger = "user" | "goal" | "subagent" | "background-task";

/** The facts a turn's end line needs, from its prompt or else its run. */
export interface UiTurnTiming {
  /** Stable per turn: keys a live clock. */
  readonly id: string;
  /** Absent when recovery lost the real start. */
  readonly startedAt?: string;
  readonly endedAt: string;
  /** Terminal result; absent when an older server sent none. */
  readonly status?: string;
  readonly recovered: boolean;
}

/**
 * How a turn that did not finish reads. `stopped` (by the user) and `shutdown`
 * are normal ends; `interrupted` was cut off, which is not an error either;
 * only `failed` is one.
 */
export type UiTurnEnding = "stopped" | "shutdown" | "interrupted" | "failed";

export interface UiTurn {
  /**
   * Absent for a turn that succeeded, and for one that failed or was cut off
   * once the user has sent another prompt: the session keeps the record, but
   * the conversation has moved on.
   */
  readonly ending?: UiTurnEnding;
  /** Why it failed or was cut off; goes with `ending`. Prompt takes precedence. */
  readonly error?: UiPromptError;
  readonly runId: string;
  /** The user prompt that started the run, when there was one. */
  readonly prompt?: UiPromptSubmission;
  readonly trigger: UiTurnTrigger;
  readonly timing: UiTurnTiming;
}

const ENDED = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
const PENDING = new Set(["queued", "retained", "starting", "running"]);

/**
 * Epoch ms of the session's latest turn end among `turns`, or undefined. Only
 * a turn that succeeded or failed counts: a stop leaves nothing new to read.
 * Takes runs and prompts alike, since a turn that failed before it wrote a
 * message may be missing from a view's runs.
 */
export function latestTurnEnd(
  turns: readonly (
    | Pick<UiRun, "sessionId" | "outcome" | "endedAt">
    | Pick<UiPromptSubmission, "promptId" | "sessionId" | "status" | "endedAt">
  )[],
  sessionId: string | null | undefined,
): number | undefined {
  let latest: number | undefined;
  for (const turn of turns) {
    if (turn.sessionId !== sessionId || turn.endedAt === undefined) continue;
    const ending = "promptId" in turn ? turn.status : turn.outcome;
    if (ending !== "succeeded" && ending !== "failed") continue;
    const ended = Date.parse(turn.endedAt);
    if (Number.isFinite(ended) && (latest === undefined || ended > latest))
      latest = ended;
  }
  return latest;
}

/** Whether a prompt can still change: queued, held back or running. */
export function isPromptPending(prompt: UiPromptSubmission): boolean {
  return PENDING.has(prompt.status);
}

/** How an ended run or prompt reads, however long ago it was. */
function turnEnding(
  status: string | undefined,
  error: UiPromptError | undefined,
  runTerminalReason?: string,
): UiTurnEnding | undefined {
  if (status === "cancelled") return "stopped";
  if (status === "failed")
    // With a status the service itself refused partway, such as a rate limit.
    return error?.code === "PROVIDER_STREAM_INTERRUPTED" &&
      error.statusCode === undefined
      ? "interrupted"
      : "failed";
  if (status !== "interrupted") return undefined;
  if (error?.source === "runtime") {
    const terminalReason = error.terminalReason ?? runTerminalReason;
    // Successful aborts retain a generic marker alongside the concrete stop reason.
    const reason =
      (terminalReason === undefined || terminalReason === "cancelled") &&
      error.code === "RUN_INTERRUPTED"
        ? error.message
        : terminalReason;
    if (reason === "user-stop") return "stopped";
    if (reason === "service-shutdown") return "shutdown";
  }
  return "interrupted";
}

/** Whether the user sent a prompt that ran after `endedAt`. */
function hasLaterPrompt(
  prompts: readonly UiPromptSubmission[],
  sessionId: string | null,
  endedAt: string,
  ownPromptId?: string,
): boolean {
  const end = Date.parse(endedAt);
  return prompts.some(
    (prompt) =>
      prompt.sessionId === sessionId &&
      prompt.promptId !== ownPromptId &&
      prompt.rewoundAt === undefined &&
      // One queued during the turn counts from when it starts.
      Date.parse(prompt.startedAt ?? prompt.createdAt) >= end,
  );
}

/**
 * How a prompt that did not finish reads now, by the rule of `UiTurn.ending`;
 * for prompts that ended before their run could form a turn.
 */
export function promptEnding(
  prompt: UiPromptSubmission,
  prompts: readonly UiPromptSubmission[],
  runTerminalReason?: string,
): UiTurnEnding | undefined {
  return currentEnding(
    turnEnding(prompt.status, prompt.error, runTerminalReason),
    () =>
      hasLaterPrompt(
        prompts,
        prompt.sessionId,
        prompt.endedAt ?? prompt.updatedAt,
        prompt.promptId,
      ),
  );
}

/** A failure or cut-off stops showing once the user has moved on. */
function currentEnding(
  ending: UiTurnEnding | undefined,
  movedOn: () => boolean,
): UiTurnEnding | undefined {
  return (ending === "failed" || ending === "interrupted") && movedOn()
    ? undefined
    : ending;
}

/**
 * Whether the user ended this tool call, by stopping the turn or declining the
 * call. That is not a failure. A denial by policy or auto-review is one: it
 * also ends as `rejected`, so only the error text tells them apart.
 */
export function isToolStoppedByUser(
  call: UiToolCall | undefined,
  result: UiToolResult | undefined,
): boolean {
  const outcome = (result?.execution ?? call?.execution)?.outcome;
  return (
    outcome === "cancelled" ||
    (outcome === "rejected" &&
      result?.error?.startsWith("Tool rejected by user") === true)
  );
}

/**
 * The session's ended turns in the order their runs started. A run whose
 * prompt is still pending has not ended as a turn yet: the run reports its end
 * before the prompt does, and the turn's timing comes from the prompt. A run
 * without a prompt counts only once it wrote a message of its own (hidden
 * runtime inputs do not count), or ended with an automatic-run error. A user
 * turn keeps its prompt, which anchors it even when the run
 * wrote nothing else. `messages` must include hidden runtime inputs, which
 * identify subagent wake-ups recorded before runs carried a trigger.
 */
export function listEndedTurns(input: {
  readonly sessionId: string | null;
  readonly runs: readonly UiRun[];
  readonly prompts: readonly UiPromptSubmission[];
  readonly messages: readonly UiMessage[];
}): UiTurn[] {
  const promptByRun = new Map<string, UiPromptSubmission>();
  const pendingRuns = new Set<string>();
  for (const prompt of input.prompts) {
    if (prompt.sessionId !== input.sessionId || prompt.runId === undefined)
      continue;
    if (isPromptPending(prompt)) pendingRuns.add(prompt.runId);
    else if (
      ENDED.has(prompt.status) &&
      Number.isFinite(Date.parse(prompt.createdAt))
    )
      promptByRun.set(prompt.runId, prompt);
  }
  const runById = new Map(
    input.runs
      .filter((run) => run.sessionId === input.sessionId)
      .map((run) => [run.id, run] as const),
  );
  const withMessages = new Set(
    input.messages.flatMap((message) =>
      message.runId === undefined || message.runtimeInputKind !== undefined
        ? []
        : [message.runId],
    ),
  );
  return [...new Set([...runById.keys(), ...promptByRun.keys()])]
    .flatMap((runId) => {
      if (pendingRuns.has(runId)) return [];
      const run = runById.get(runId);
      const prompt = promptByRun.get(runId);
      const automaticFailure =
        (run?.trigger === "subagent" ||
          run?.trigger === "goal" ||
          run?.trigger === "background-task") &&
        (run.outcome === "failed" || run.outcome === "interrupted") &&
        run.error !== undefined;
      if (!prompt && !withMessages.has(runId) && !automaticFailure) return [];
      const timing = turnTiming(run, prompt);
      if (!timing) return [];
      const opening = input.messages.find((message) => message.runId === runId);
      const error = prompt?.error ?? run?.error;
      const ending = currentEnding(
        turnEnding(timing.status, error, run?.terminalReason),
        () =>
          hasLaterPrompt(
            input.prompts,
            input.sessionId,
            timing.endedAt,
            prompt?.promptId,
          ),
      );
      const turn: UiTurn = {
        runId,
        ...(prompt ? { prompt } : {}),
        ...(ending ? { ending } : {}),
        ...((ending === "failed" || ending === "interrupted") && error
          ? { error }
          : {}),
        trigger: turnTrigger(run, prompt, opening),
        timing,
      };
      // A queued prompt is accepted long before its run starts.
      return [
        { turn, order: run?.startedAt ?? timing.startedAt ?? timing.endedAt },
      ];
    })
    .sort(
      (left, right) =>
        left.order.localeCompare(right.order) ||
        (left.turn.runId < right.turn.runId
          ? -1
          : left.turn.runId > right.turn.runId
            ? 1
            : 0),
    )
    .map(({ turn }) => turn);
}

/**
 * A user turn keeps its prompt's timing, as before runs carried one; any other
 * turn uses its run. The run's outcome wins, with the prompt's status as the
 * fallback for older servers.
 */
function turnTiming(
  run: UiRun | undefined,
  prompt: UiPromptSubmission | undefined,
): UiTurnTiming | undefined {
  const endedAt = prompt?.endedAt ?? run?.endedAt;
  if (endedAt === undefined || !Number.isFinite(Date.parse(endedAt)))
    return undefined;
  const status = run?.outcome ?? prompt?.status;
  const recovered =
    (prompt?.endTimeSource ?? run?.endTimeSource) === "recovery";
  const startedAt = prompt
    ? (prompt.acceptedAt ?? prompt.createdAt)
    : run?.startedAt;
  return {
    id: prompt?.promptId ?? run?.id ?? endedAt,
    ...(recovered || startedAt === undefined ? {} : { startedAt }),
    endedAt,
    ...(status === undefined ? {} : { status }),
    recovered,
  };
}

/**
 * The run's own trigger, or for runs recorded before triggers existed: a run
 * with no prompt that opened on a subagent status input was a wake-up. A run
 * that only received a result midway keeps no label.
 */
function turnTrigger(
  run: UiRun | undefined,
  prompt: UiPromptSubmission | undefined,
  opening: UiMessage | undefined,
): UiTurnTrigger {
  if (run?.trigger && run.trigger !== "user") return run.trigger;
  if (prompt) return "user";
  return opening?.runtimeInputKind === "subagent-status" ? "subagent" : "user";
}

/** The label a turn's end line carries for what started it, if any. */
export function turnTriggerLabel(trigger: UiTurnTrigger): string | undefined {
  if (trigger === "subagent") return "Subagent update";
  if (trigger === "background-task") return "Background task update";
  return undefined;
}

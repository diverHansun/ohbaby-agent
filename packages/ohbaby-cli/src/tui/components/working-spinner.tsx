import type { UiModelActivity, UiPromptSubmission, UiRun } from "ohbaby-sdk";
import { useExecutionDuration } from "./execution-duration.js";
import { Box, Text } from "ink";
import { useRef } from "react";
import type { ReactElement } from "react";
import type { TuiRuntimeStatus } from "../store/snapshot.js";
import { useTheme } from "../theme/index.js";
import { ShimmerText } from "./shimmer-text.js";
import { pickWorkingPhrase } from "./working-phrases.js";

export interface WorkingSpinnerProps {
  readonly runtime: TuiRuntimeStatus;
  /** The active session's run behind `runtime`; command runs have none. */
  readonly run?: UiRun;
  /** When the turn began (`turnStartedAt`); the run's own start by default. */
  readonly startedAt?: string;
  /** History recalls still out in the run's latest step. */
  readonly recalling?: number;
}

/**
 * When the running turn began, by the rule its end line uses (`listEndedTurns`
 * in the SDK), so the clock runs into the turn's total.
 */
export function turnStartedAt(
  run: UiRun | undefined,
  prompts: readonly UiPromptSubmission[],
): string | undefined {
  const prompt = run && prompts.find((item) => item.runId === run.id);
  return prompt ? (prompt.acceptedAt ?? prompt.createdAt) : run?.startedAt;
}

export function recallLabel(count: number): string {
  return `Recalling ${String(count)} ${count === 1 ? "session memory" : "session memories"}`;
}

/**
 * One status slot with a phrase and a clock fixed for the whole turn. A retry
 * before any output uses the same slot for `Retrying #n`, and history recalls
 * use it for `Recalling n session memories` while they run.
 */
export function WorkingSpinner({
  runtime,
  run,
  startedAt,
  recalling = 0,
}: WorkingSpinnerProps): ReactElement | null {
  // Call the hook unconditionally; an empty runId while idle keeps order stable.
  const runId = runtime.kind === "running" ? runtime.runId : "";
  const phrase = useTurnPhrase(runId);

  if (
    runtime.kind !== "running" ||
    run?.id !== runtime.runId ||
    run.status.kind !== "running" ||
    // A summary request belongs to compaction, which has its own status.
    run.modelActivity?.purpose === "context-summary"
  ) {
    return null;
  }
  const retry = retryNumber(run.modelActivity);
  // Real state titles take precedence temporarily; they do not replace the run phrase.
  const text =
    recalling > 0
      ? recallLabel(recalling)
      : runtime.title?.trim()
        ? runtime.title
        : phrase;
  return retry === undefined ? (
    <VisibleWorkingPhrase
      text={text}
      runId={run.id}
      startedAt={Date.parse(startedAt ?? run.startedAt)}
    />
  ) : (
    <RetryStatus retry={retry} />
  );
}

/**
 * Which retry this is: a failed attempt with a retry scheduled points at the
 * next one; a request running inside a retried chain is that retry.
 */
function retryNumber(
  activity: UiModelActivity | undefined,
): number | undefined {
  if (activity?.phase !== "retrying") return undefined;
  const retry =
    activity.outcome === "running" ? activity.attempt - 1 : activity.attempt;
  return retry >= 1 ? retry : undefined;
}

/** pi's retry indicator: the same slot in the warning colour, no timer. */
function RetryStatus({ retry }: { readonly retry: number }): ReactElement {
  const theme = useTheme();
  return <Text color={theme.status.warning}>Retrying #{retry}</Text>;
}

// Mount time-dependent hooks only while the indicator is visible.
function VisibleWorkingPhrase({
  text,
  runId,
  startedAt,
}: {
  readonly text: string;
  readonly runId: string;
  readonly startedAt: number;
}): ReactElement {
  const duration = useExecutionDuration(runId, startedAt);
  return (
    <Box>
      <Box flexShrink={1}>
        <ShimmerText text={text} />
      </Box>
      {duration === undefined ? null : (
        <Box flexShrink={0}>
          <Text dimColor> {duration}</Text>
        </Box>
      )}
    </Box>
  );
}

/**
 * Returns one phrase fixed per turn. Re-picks only when runId changes, so the
 * phrase is stable across re-renders within a turn and rotates between turns.
 */
function useTurnPhrase(runId: string): string {
  const cache = useRef<{ runId: string; phrase: string } | null>(null);
  if (runId !== "" && cache.current?.runId !== runId) {
    cache.current = { runId, phrase: pickWorkingPhrase(runId) };
  }
  return cache.current?.phrase ?? "";
}

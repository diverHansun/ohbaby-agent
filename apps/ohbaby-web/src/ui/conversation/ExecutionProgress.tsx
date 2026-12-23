import { plural, t, useI18n } from "../../i18n/index.js";
import { ChevronRight, CircleAlert } from "lucide-react";
import type {
  UiMessage,
  UiModelActivity,
  UiPromptError,
  UiRun,
} from "ohbaby-sdk";
import { type ReactElement, useEffect, useState } from "react";
import type { ReasoningViewState } from "../../api/daemon/wire.js";
import { ActivityMark } from "./ActivityMark.js";
import type { TurnTiming } from "./run-process.js";
import { useExecutionDuration } from "./use-execution-duration.js";

/** How long a finished recall stays up while the next request starts. */
export const RECALL_HOLD_MS = 300;

export function recallLabel(count: number): string {
  return t(`conversation.recall.${plural(count)}`, { count });
}

/**
 * History recalls still out in the running run's latest step: calls whose
 * result has not arrived. Ended runs and orphaned calls never count, so a
 * recall cut off by a crash cannot shimmer forever (history recall display
 * 00 F6-F7).
 */
export function activeRecallCount(
  run: UiRun | undefined,
  messages: readonly UiMessage[],
): number {
  if (run?.status.kind !== "running" || run.outcome !== undefined) return 0;
  const owned = messages.filter((message) => message.runId === run.id);
  const step = owned.filter((message) => message.role === "assistant").at(-1);
  if (!step) return 0;
  const answered = new Set(
    owned.flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "tool-result" ? [part.result.callId] : [],
      ),
    ),
  );
  return step.parts.filter(
    (part) =>
      part.type === "tool-call" &&
      part.call.name === "history" &&
      (part.call.status === "pending" || part.call.status === "running") &&
      part.endReason === undefined &&
      !answered.has(part.call.id),
  ).length;
}

/**
 * The recall count to show: the live count, or for a moment after the last
 * recall ends, the count that just ended, so the row does not blink out
 * before the next request's Thinking arrives.
 */
function useHeldRecallCount(runId: string | undefined, count: number): number {
  const [seen, setSeen] = useState({ runId, count, held: 0 });
  if (seen.runId !== runId || seen.count !== count) {
    setSeen({
      runId,
      count,
      held:
        seen.runId === runId && count === 0 && seen.count > 0 ? seen.count : 0,
    });
  }
  const held = seen.held;
  useEffect(() => {
    if (held === 0) return;
    const timer = setTimeout(() => {
      setSeen((current) =>
        current.held === held ? { ...current, held: 0 } : current,
      );
    }, RECALL_HOLD_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [held]);
  return count > 0 ? count : held;
}

/**
 * The model step's wait, one row for its whole request chain: Thinking while
 * a request is out, `Retrying #n` while the service retries a request that
 * failed before any output. It steps aside when the current step shows
 * something the reader can see. History recalls take the same row while they
 * run, ahead of Thinking, since their calls never show in the transcript.
 */
export function ModelWaiting({
  run,
  messages,
  reasoningByMessageId,
  recalling = 0,
}: {
  readonly run: UiRun | undefined;
  readonly messages: readonly UiMessage[];
  readonly reasoningByMessageId: Readonly<
    Partial<Record<string, ReasoningViewState>>
  >;
  /** History calls still out in the active run's latest step. */
  readonly recalling?: number;
}): ReactElement | null {
  const { t } = useI18n();
  const recallCount = useHeldRecallCount(run?.id, recalling);
  const activity = run?.modelActivity;
  const waiting =
    run !== undefined &&
    activity !== undefined &&
    isWaiting(run, activity) &&
    // A failed attempt's partial text is not progress: its retry is pending.
    (activity.outcome !== "running" ||
      !hasVisibleProgress(
        messages.find((message) => message.id === activity.messageId),
        reasoningByMessageId[activity.messageId],
      ));
  const retry = waiting ? retryNumber(activity) : undefined;
  // One clock per request chain; a retry does not start it over. Only
  // Thinking shows it, so retries do not tick every second.
  const startedAt = activity?.waitingStartedAt ?? activity?.startedAt;
  const duration = useExecutionDuration(
    `${activity?.messageId ?? "model"}:${String(startedAt)}`,
    waiting && retry === undefined ? startedAt : undefined,
  );
  if (recalling > 0 || (recallCount > 0 && !waiting)) {
    const recall = recallLabel(recallCount);
    return (
      <div className="ohb-thinking" role="status" aria-label={recall}>
        <ActivityMark motion="recalling" />
        <span className="ohb-activity-label">{recall}</span>
      </div>
    );
  }
  if (!waiting) return null;
  const label =
    retry === undefined
      ? t("conversation.thinking")
      : t("conversation.retry") + String(retry);
  // Screen readers hear the label when it changes, never the ticking timer.
  return (
    <div className="ohb-thinking" role="status" aria-label={label}>
      <ActivityMark motion="thinking" />
      {retry === undefined ? (
        <>
          <span aria-hidden="true" className="ohb-activity-label">
            {t("conversation.thinking")}
          </span>
          {duration === undefined ? null : (
            <span aria-hidden="true">{duration}</span>
          )}
        </>
      ) : (
        <span aria-hidden="true">
          {t("conversation.retry")}
          <FlipNumber value={retry} />
        </span>
      )}
      <span className="ohb-visually-hidden">{label}</span>
    </div>
  );
}

function isWaiting(run: UiRun, activity: UiModelActivity): boolean {
  if (
    run.status.kind !== "running" ||
    activity.purpose !== "agent-step" ||
    activity.runId !== run.id
  )
    return false;
  // Servers without `phase` only know the open request.
  if (activity.phase === undefined)
    return activity.outcome === "running" && activity.endedAt === undefined;
  return true;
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

/**
 * Whether the step's message already shows the reader something: text,
 * thinking or a tool card. Notes the app adds and hidden tool calls do not
 * count, so the wait never vanishes into a blank page.
 */
function hasVisibleProgress(
  message: UiMessage | undefined,
  reasoning: ReasoningViewState | undefined,
): boolean {
  if (reasoning?.content.trim()) return true;
  return (
    message?.parts.some((part) => {
      if (
        part.metadata?.kind === "lifecycle-interruption" ||
        part.metadata?.kind === "context-compaction"
      )
        return false;
      if (part.type === "text" || part.type === "reasoning")
        return part.text.trim().length > 0;
      return part.type === "tool-call" && part.call.name !== "history";
    }) === true
  );
}

/** A number that rolls up to its new value, like a page turning. */
function FlipNumber({ value }: { readonly value: number }): ReactElement {
  const [shown, setShown] = useState({ value, previous: value });
  if (shown.value !== value) setShown({ value, previous: shown.value });
  const rolling = shown.previous !== shown.value;
  return (
    <span className="ohb-flip">
      <span key={shown.value} className={rolling ? "ohb-flip-roll" : undefined}>
        {rolling ? <span>{shown.previous}</span> : null}
        <span>{shown.value}</span>
      </span>
    </span>
  );
}

/** Dots spiral into a core while history compacts. */
export function Compacting(): ReactElement {
  const { t } = useI18n();
  return (
    <div
      className="ohb-thinking"
      role="status"
      aria-label={t("conversation.compacting")}
    >
      <ActivityMark motion="compacting" />
      <span className="ohb-activity-label">{t("conversation.compacting")}</span>
    </div>
  );
}

/**
 * A turn's end line: total time and, unless it succeeded, how it ended. The
 * name predates turns by run; it now serves any turn, with or without a prompt
 * (turn-projection 00 P12). `label` names what started a non-user turn.
 */
export function PromptDuration({
  timing,
  label: origin,
  disclosure,
}: {
  readonly timing: TurnTiming;
  readonly label?: string;
  readonly disclosure?: {
    readonly open: boolean;
    readonly controls: string;
    readonly id: string;
    readonly onToggle: () => void;
  };
}): ReactElement {
  const { t } = useI18n();
  const duration = useExecutionDuration(
    timing.id,
    timing.startedAt === undefined ? undefined : Date.parse(timing.startedAt),
    Date.parse(timing.endedAt),
  );
  const status =
    timing.status === undefined || timing.status === "succeeded"
      ? ""
      : `${terminalStatus(timing.status)} · `;
  const result = timing.recovered
    ? `${terminalStatus(timing.status ?? "ended")} · ${t("conversation.recovered")}`
    : status + t("conversation.total", { duration: duration ?? "—" });
  const label = origin ? `${origin} · ${result}` : result;
  return disclosure ? (
    <div className="ohb-run-header">
      <button
        type="button"
        className="ohb-prompt-duration ohb-run-disclosure"
        id={disclosure.id}
        aria-expanded={disclosure.open}
        aria-controls={disclosure.controls}
        onClick={disclosure.onToggle}
      >
        <span>{label}</span>
        <ChevronRight
          size={16}
          className="ohb-run-chevron"
          aria-hidden="true"
        />
      </button>
    </div>
  ) : (
    <div className="ohb-prompt-duration">{label}</div>
  );
}

/**
 * Why a turn failed, said once at its end and kept with the history: the
 * service's safe reason, plus the HTTP status when there was one, for anyone
 * reporting the problem. Quiet text rather than a card, and nothing to close.
 */
export function TurnError({
  error,
  relatedSubagents,
}: {
  readonly error: UiPromptError;
  readonly relatedSubagents?: readonly {
    readonly executionId: string;
    readonly label: string;
    readonly onOpen?: () => void;
  }[];
}): ReactElement {
  const { t } = useI18n();
  return (
    <div className="ohb-turn-error">
      <CircleAlert size={14} aria-hidden="true" />
      <p>
        {error.message}
        {relatedSubagents?.length ? (
          <small>
            {t("conversation.trigger")}{" "}
            {relatedSubagents.map((source, index) => (
              <span key={source.executionId}>
                {index > 0 ? ", " : ""}
                {source.onOpen ? (
                  <button
                    type="button"
                    className="ohb-banner-action"
                    aria-label={t("conversation.openSubagent", {
                      name: source.label,
                    })}
                    onClick={source.onOpen}
                  >
                    {source.label}
                  </button>
                ) : (
                  source.label
                )}
              </span>
            ))}
          </small>
        ) : null}
        {error.statusCode === undefined ? null : (
          <small>HTTP {error.statusCode}</small>
        )}
      </p>
    </div>
  );
}

function terminalStatus(status: string): string {
  switch (status) {
    case "succeeded":
    case "failed":
    case "cancelled":
    case "interrupted":
    case "ended":
      return t(`conversation.${status}`);
    default:
      return status;
  }
}

import { plural, t, useI18n } from "../../i18n/index.js";
import { ChevronRight, CircleAlert } from "lucide-react";
import type { UiPromptError, UiRun, UiTurnEnding } from "ohbaby-sdk";
import { type ReactElement, useEffect, useState } from "react";
import type { ActivityMotion } from "./activity-mark.js";
import { ActivityMark } from "./ActivityMark.js";
import type { RunStatus } from "./run-status.js";
import type { TurnTiming } from "./run-process.js";
import { toolLabel } from "./tool-kinds.js";
import { useExecutionDuration } from "./use-execution-duration.js";

/** The shortest time a passing status stays up, so quick calls do not blink. */
export const STATUS_HOLD_MS = 300;

export function recallLabel(count: number): string {
  return t(`conversation.recall.${plural(count)}`, { count });
}

/** Which status this is; the same one can still change its count. */
function statusKey(status: RunStatus | undefined): string {
  if (status?.kind === "tool" || status?.kind === "subagent") return status.id;
  return status?.kind ?? "";
}

/** Tool calls and recalls can be over in milliseconds; the rest last. */
function isBrief(status: RunStatus | undefined): boolean {
  return (
    status?.kind === "tool" ||
    status?.kind === "tools" ||
    status?.kind === "recalling"
  );
}

/** The status to show: a brief one holds its place before the next takes over. */
function useHeldStatus(
  runId: string | undefined,
  status: RunStatus | undefined,
): RunStatus | undefined {
  const signature = JSON.stringify([runId, status]);
  const [shown, setShown] = useState({
    held: isBrief(status),
    runId,
    signature,
    status,
  });
  const key = statusKey(shown.status);
  const same = shown.runId === runId && key === statusKey(status);
  // Waiting for the user cannot wait.
  const waits =
    shown.held &&
    shown.runId === runId &&
    status !== undefined &&
    status.kind !== "approval";
  if (shown.signature !== signature && (same || !waits))
    setShown({
      held: same ? shown.held : isBrief(status),
      runId,
      signature,
      status,
    });
  useEffect(() => {
    if (!shown.held) return;
    const timer = setTimeout(() => {
      setShown((current) => ({ ...current, held: false }));
    }, STATUS_HOLD_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [shown.held, key]);
  return shown.status;
}

/**
 * The one moving row of a running turn, always last. It stays from the first
 * request to the end and only its words change; the tool rows above it record
 * what is done and hold still. Its clock runs for the whole turn.
 */
export function RunStatusRow(props: {
  readonly run: UiRun | undefined;
  readonly status: RunStatus | undefined;
  readonly startedAt: number | undefined;
}): ReactElement | null {
  const { t } = useI18n();
  const status = useHeldStatus(props.run?.id, props.status);
  const duration = useExecutionDuration(
    `run:${props.run?.id ?? ""}`,
    props.startedAt,
  );
  if (!status) return null;
  const { detail, label } = statusText(status);
  const spoken =
    status.kind === "retrying" ? label + String(status.retry) : label;
  return (
    <div
      className={`ohb-thinking${status.kind === "approval" ? " ohb-status-still" : ""}`}
      role="group"
      aria-label={detail ? `${spoken} ${detail}` : spoken}
    >
      <ActivityMark motion={STATUS_MOTIONS[status.kind] ?? "thinking"} />
      <span aria-hidden="true" className="ohb-activity-label">
        {label}
        {status.kind === "retrying" ? (
          <FlipNumber value={status.retry} />
        ) : null}
      </span>
      {detail ? (
        <span aria-hidden="true" className="ohb-status-detail" title={detail}>
          {detail}
        </span>
      ) : null}
      {status.kind === "retrying" ||
      status.kind === "compacting" ||
      duration === undefined ||
      duration === "0s" ? null : (
        <span aria-hidden="true" className="ohb-status-time">
          {duration}
        </span>
      )}
      {/* Naming every call aloud would talk over everything else. */}
      <span className="ohb-visually-hidden" role="status">
        {isBrief(status) && status.kind !== "recalling"
          ? t("conversation.thinking")
          : spoken}
      </span>
    </div>
  );
}

const STATUS_MOTIONS: Readonly<
  Partial<Record<RunStatus["kind"], ActivityMotion>>
> = {
  compacting: "compacting",
  recalling: "recalling",
};

function statusText(status: RunStatus): {
  readonly label: string;
  readonly detail?: string;
} {
  switch (status.kind) {
    case "compacting":
      return { label: t("conversation.compacting") };
    case "recalling":
      return { label: recallLabel(status.count) };
    case "approval":
      return { label: t("conversation.status.approval") };
    case "subagent":
      return { label: t("conversation.status.subagent") };
    case "tool":
      return { detail: status.detail, label: toolLabel(status.name, true) };
    case "tools":
      return { label: t("conversation.status.tools", { count: status.count }) };
    case "retrying":
      return { label: t("conversation.retry") };
    case "replying":
      return { label: t("conversation.status.replying") };
    case "thinking":
      return { label: t("conversation.thinking") };
  }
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

/**
 * A turn's end line: total time and, when it stopped short, how. The
 * name predates turns by run; it now serves any turn, with or without a prompt
 * (turn-projection 00 P12).
 */
export function PromptDuration({
  timing,
  ending,
  disclosure,
}: {
  readonly timing: TurnTiming;
  readonly ending?: UiTurnEnding;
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
  const time = timing.recovered
    ? t("conversation.recovered")
    : t("conversation.total", { duration: duration ?? "—" });
  const label = ending ? `${t(`conversation.${ending}`)} · ${time}` : time;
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
 * Why a turn failed or was cut off, said at its end until the user sends the
 * next prompt: the service's safe reason, plus the HTTP status when there was
 * one, for anyone reporting the problem. Quiet text rather than a card, and
 * nothing to close. Only a failure carries the error icon.
 */
export function TurnError({
  ending,
  error,
  relatedSubagents,
}: {
  readonly ending: UiTurnEnding | undefined;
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
      {ending === "failed" ? (
        <CircleAlert size={14} aria-hidden="true" />
      ) : null}
      <p>
        {interruptionText(error) ?? error.message}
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

/** The app's own words for a cut-off turn; other reasons show as received. */
export function interruptionText(error: UiPromptError): string | undefined {
  // A status means the service gave its own reason.
  if (error.statusCode !== undefined) return undefined;
  switch (error.code) {
    case "PROVIDER_STREAM_INTERRUPTED":
    case "PROCESS_INTERRUPTED":
      return t("conversation.interrupted");
    default:
      return undefined;
  }
}

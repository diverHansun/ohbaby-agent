import { taskStatusLine, taskNotes } from "./task-text.js";
import { useI18n } from "../../../i18n/index.js";
import type { UiBackendClient, UiShellJobRow } from "ohbaby-sdk";
import { ArrowDown, ChevronLeft } from "lucide-react";
import {
  type ReactElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { CopyButton } from "../../shared/CopyButton.js";
import { readableError } from "../../shared/error-text.js";
import { IconButton } from "../../shared/IconButton.js";
import { ShellTokens } from "../../shared/ShellTokens.js";
import { useDelayed } from "../../shared/use-delayed.js";
import { TaskAbandonButton } from "./TaskAbandonButton.js";
import { TaskCancelButton } from "./TaskCancelButton.js";
import { canAbandon, canCancel, taskOutputView, taskTitle } from "ohbaby-sdk";
import { useTaskOutput } from "./use-task-output.js";

/** Leaving the bottom by less than this keeps following (04 §1.4). */
const FOLLOW_SLACK_PX = 24;

/**
 * One task (03 §4.2, improve-2 B4): a fixed header with its status and notes,
 * then an inset block with the coloured command over the output tail, which
 * follows new output until scrolled up.
 */
export function BackgroundTaskDetail(props: {
  readonly client: UiBackendClient;
  readonly rootSessionId: string;
  readonly jobId: string;
  /** The row from the list, when it is loaded; the output read carries it too. */
  readonly row?: UiShellJobRow;
  readonly now: number;
  readonly cancelling: boolean;
  readonly cancelError?: string;
  readonly stopRefusal?: "not-found" | "other-backend";
  readonly abandoning?: boolean;
  readonly onAbandon?: (row: UiShellJobRow) => void;
  readonly onCancel: (row: UiShellJobRow) => void;
  readonly onBack: () => void;
  readonly onNotFound: (jobId: string) => void;
  /** Opened from the list (not from the chat), so focus moves in here. */
  readonly takeFocus: boolean;
  /** Reports the freshest row, so the page can settle `Cancelling…`. */
  readonly onRow?: (row: UiShellJobRow) => void;
}): ReactElement {
  const { t } = useI18n();
  const { jobId, onNotFound, stopRefusal } = props;
  const unavailable = stopRefusal === "not-found";
  const output = useTaskOutput(
    props.client,
    props.rootSessionId,
    props.jobId,
    !unavailable,
  );
  const { retry } = output;
  useEffect(() => {
    if (output.notFound && !unavailable) onNotFound(jobId);
  }, [jobId, onNotFound, output.notFound, unavailable]);
  const previousRefusal = useRef(stopRefusal);
  useEffect(() => {
    if (
      stopRefusal === "other-backend" &&
      previousRefusal.current !== stopRefusal
    )
      retry();
    previousRefusal.current = stopRefusal;
  }, [retry, stopRefusal]);
  // The list can observe a stop before the next output read.
  const observedJob =
    props.row && props.row.status !== "running"
      ? props.row
      : (output.output?.job ?? props.row);
  const canStillStop =
    stopRefusal !== "other-backend" && props.row?.canStop !== false;
  const job =
    observedJob && stopRefusal === "other-backend"
      ? { ...observedJob, canStop: false, managedByCurrentBackend: false }
      : observedJob;
  const { onRow } = props;
  useLayoutEffect(() => {
    if (observedJob) onRow?.(observedJob);
  }, [observedJob, onRow]);
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (props.takeFocus) back.current?.focus({ preventScroll: true });
  }, [props.takeFocus, props.jobId]);

  const scroller = useRef<HTMLPreElement>(null);
  const [following, setFollowing] = useState(true);
  // The top fades only once earlier lines sit above it (improve-2 B7).
  const [scrolled, setScrolled] = useState(false);
  const text = output.output?.output;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (following) element.scrollTop = element.scrollHeight;
    // Set before paint so a long log opens already faded at the top.
    setScrolled(element.scrollTop > 0);
  }, [text, following]);
  const notFound = unavailable || output.notFound;
  const showLoading = useDelayed(!job && !notFound, 300);

  if (notFound)
    return (
      <section className="ohb-bgtask-detail">
        <header className="ohb-bgtask-detail-header">
          <IconButton
            ref={back}
            label={t("panel.tasks.back")}
            onClick={props.onBack}
          >
            <ChevronLeft aria-hidden="true" size={16} />
          </IconButton>
        </header>
        <p className="ohb-side-notice">{t("panel.tasks.missing")}</p>
      </section>
    );
  if (!job)
    return (
      <section className="ohb-bgtask-detail">
        <header className="ohb-bgtask-detail-header">
          <IconButton
            ref={back}
            label={t("panel.tasks.back")}
            onClick={props.onBack}
          >
            <ChevronLeft aria-hidden="true" size={16} />
          </IconButton>
        </header>
        {output.error ? (
          <p className="ohb-side-notice" role="alert">
            {readableError(output.error)}{" "}
            <button type="button" onClick={output.retry}>
              {t("common.retry")}
            </button>
          </p>
        ) : showLoading ? (
          <p className="ohb-side-notice" role="status">
            {t("common.loading")}
          </p>
        ) : null}
      </section>
    );

  const title = taskTitle(job);
  const notes = taskNotes(job);
  const view = output.output ? taskOutputView(output.output) : undefined;
  const ended = job.status !== "running";
  return (
    <section className="ohb-bgtask-detail" aria-label={title}>
      <header className="ohb-bgtask-detail-header">
        <IconButton
          ref={back}
          label={t("panel.tasks.back")}
          onClick={props.onBack}
        >
          <ChevronLeft aria-hidden="true" size={16} />
        </IconButton>
        <h2 title={title}>{title}</h2>
        {canStillStop && canCancel(job) ? (
          <TaskCancelButton
            title={title}
            cancelling={props.cancelling}
            onCancel={() => {
              props.onCancel(job);
            }}
          />
        ) : props.onAbandon && canAbandon(job) ? (
          <TaskAbandonButton
            title={title}
            busy={props.abandoning === true}
            onAbandon={() => {
              props.onAbandon?.(job);
            }}
          />
        ) : null}
      </header>
      <div className="ohb-bgtask-detail-meta">
        <p
          className={`ohb-bgtask-detail-status${
            job.status === "failed" || job.status === "timed_out"
              ? " is-failed"
              : ""
          }`}
        >
          {taskStatusLine(job, props.now)}
        </p>
        {job.ownerKind === "subagent" ? (
          <p className="ohb-bgtask-detail-note">
            {t("panel.tasks.owner", { name: job.ownerName })}
          </p>
        ) : null}
        {notes.map((note) => (
          <p key={note} className="ohb-bgtask-detail-note">
            {note}
          </p>
        ))}
      </div>
      {props.cancelError ? (
        <p className="ohb-side-notice" role="alert">
          {readableError(props.cancelError)}
        </p>
      ) : null}
      {output.error ? (
        <p className="ohb-side-notice" role="alert">
          {readableError(output.error)}{" "}
          <button type="button" onClick={output.retry}>
            {t("common.retry")}
          </button>
        </p>
      ) : null}
      <div className="ohb-bgtask-output">
        <div className="ohb-bgtask-command">
          <pre className="ohb-bgtask-command-text">
            <code>
              <span className="ohb-bgtask-command-prompt" aria-hidden="true">
                ${" "}
              </span>
              <ShellTokens command={job.command} />
            </code>
          </pre>
          <CopyButton
            text={job.command}
            label={t("panel.tasks.copyCommand")}
            copiedLabel={t("panel.tasks.copied")}
            className="ohb-bgtask-quiet-copy"
          />
        </div>
        {view ? (
          <div className="ohb-bgtask-output-body">
            {view.tailOnly || view.logIncomplete ? (
              <div className="ohb-bgtask-output-notes">
                <div>
                  {view.tailOnly ? <p>{t("panel.tasks.tail")}</p> : null}
                  {view.logIncomplete ? (
                    <p>{t("panel.tasks.truncated")}</p>
                  ) : null}
                </div>
                {view.logPath ? (
                  <CopyButton
                    text={view.logPath}
                    label={t("panel.tasks.log")}
                    copiedLabel={t("panel.tasks.logCopied")}
                    className="ohb-bgtask-quiet-copy"
                  />
                ) : null}
              </div>
            ) : null}
            {view.noSavedOutput && ended ? (
              <p className="ohb-bgtask-output-empty">
                {t("panel.tasks.noneSaved")}
              </p>
            ) : view.text === "" ? (
              <p className="ohb-bgtask-output-empty">
                {ended ? t("panel.tasks.empty") : t("panel.tasks.wait")}
              </p>
            ) : (
              <pre
                ref={scroller}
                className={`ohb-bgtask-output-text${scrolled ? " is-scrolled" : ""}`}
                tabIndex={0}
                aria-label={t("panel.tasks.output")}
                onScroll={(event) => {
                  const element = event.currentTarget;
                  const atBottom =
                    element.scrollHeight -
                      element.scrollTop -
                      element.clientHeight <
                    FOLLOW_SLACK_PX;
                  if (atBottom !== following) setFollowing(atBottom);
                  const away = element.scrollTop > 0;
                  if (away !== scrolled) setScrolled(away);
                }}
              >
                {text}
              </pre>
            )}
          </div>
        ) : null}
        {!following ? (
          <IconButton
            label={t("panel.tasks.scroll")}
            className="ohb-bgtask-output-latest"
            onClick={() => {
              setFollowing(true);
            }}
          >
            <ArrowDown aria-hidden="true" size={14} />
          </IconButton>
        ) : null}
      </div>
    </section>
  );
}

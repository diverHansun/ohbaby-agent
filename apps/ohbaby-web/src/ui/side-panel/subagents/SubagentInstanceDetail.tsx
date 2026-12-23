import { useI18n } from "../../../i18n/index.js";
import { ChevronLeft, Square } from "lucide-react";
import type {
  createSubagentConversationReader,
  UiBackendClient,
  UiSubagentInstance,
} from "ohbaby-sdk";
import {
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  readingMemory,
  SubagentConversationBody,
  type SubagentReadingCache,
} from "../../session/SubagentConversationBody.js";
import { readableError } from "../../shared/error-text.js";
import { IconButton } from "../../shared/IconButton.js";
import {
  isTimeout,
  STOP_REQUEST_TIMEOUT_MS,
} from "../../shared/stop-request.js";
import { useDelayed } from "../../shared/use-delayed.js";
import type { SubagentAnchor } from "../side-pages.js";
import { stoppableExecutionId } from "./instance-status.js";
import { InstanceStatus } from "./InstanceStatus.js";

type ConversationReader = ReturnType<typeof createSubagentConversationReader>;

function errorText(error: unknown): string {
  return readableError(error instanceof Error ? error.message : String(error));
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined;
}

/**
 * One instance's read-only conversation with its current status and Stop
 * (03 §4.9). The header always shows the instance snapshot's status, never a
 * historical execution's (improve-2/05 item 3). The conversation reader
 * belongs to the page, so leaving for the list and coming back keeps the
 * loaded pages and the reading position.
 */
export function SubagentInstanceDetail(props: {
  readonly client: UiBackendClient;
  readonly rootSessionId: string;
  readonly instance: UiSubagentInstance;
  readonly reader: ConversationReader;
  /** An explicit request to show one delegation; jumps there even mid-read. */
  readonly anchor?: SubagentAnchor;
  readonly readingCache: SubagentReadingCache;
  readonly onBack: () => void;
  /** Called after a Stop answer, so the list snapshot is reloaded. */
  readonly onRefresh: () => void;
}): ReactElement {
  const { t } = useI18n();
  const { client, rootSessionId, instance, reader, anchor } = props;
  const state = useSyncExternalStore(
    useCallback((listener: () => void) => reader.subscribe(listener), [reader]),
    () => reader.getSnapshot(),
  );
  // A fresh open or an explicit delegation link jumps to the execution anchor;
  // returning from the list to an instance the page's reader still holds
  // restores where the user was (I3-06).
  const [freshOpen] = useState(
    () => reader.getSnapshot().selected?.subagentId !== instance.subagentId,
  );
  const followAnchor = freshOpen || anchor !== undefined;

  // Until the SDK reader can open an instance by subagentId (improve-2 B4),
  // read one execution's record and open the conversation from it: the linked
  // delegation's, or else the latest one.
  const latestExecutionId = instance.latestExecutionId;
  const targetExecutionId = anchor?.executionId ?? latestExecutionId;
  const opened = state.selected?.subagentId === instance.subagentId;
  // The last explicit request already handed to the reader; state, so a
  // handled request re-renders even when the reader publishes nothing new.
  const [appliedAnchor, setAppliedAnchor] = useState<number>();
  const anchorPending = anchor !== undefined && appliedAnchor !== anchor.token;
  const [openError, setOpenError] = useState<string>();
  const [openAttempt, setOpenAttempt] = useState(0);
  const showOpening = useDelayed(
    targetExecutionId !== undefined &&
      (!opened || anchorPending) &&
      openError === undefined,
    300,
  );
  useEffect(() => {
    if ((opened && !anchorPending) || !targetExecutionId) return;
    const token = anchor?.token;
    const controller = new AbortController();
    setOpenError(undefined);
    void (async (): Promise<void> => {
      try {
        if (!client.getSubagentExecutionView)
          throw new Error(t("panel.sub.unavailable"));
        const view = await client.getSubagentExecutionView({
          rootSessionId,
          executionId: targetExecutionId,
          limit: 1,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setAppliedAnchor(token);
        await reader.select(view.execution);
      } catch (error) {
        if (!controller.signal.aborted) setOpenError(errorText(error));
      }
    })();
    return (): void => {
      controller.abort();
    };
  }, [
    client,
    reader,
    rootSessionId,
    targetExecutionId,
    opened,
    anchorPending,
    anchor?.token,
    openAttempt,
  ]);

  // Stopping lasts until this execution has ended and cleaned up.
  const [stoppingExecutionId, setStoppingExecutionId] = useState<string>();
  const [stopError, setStopError] = useState<string>();
  // A late answer reads this to see whether the list already shows the stop.
  const latestInstance = useRef(instance);
  latestInstance.current = instance;
  const executionId = stoppableExecutionId(instance);
  const stopping =
    instance.settling ||
    (stoppingExecutionId !== undefined &&
      stoppingExecutionId === instance.currentExecutionId);
  const stop = async (target: string): Promise<void> => {
    setStoppingExecutionId(target);
    setStopError(undefined);
    try {
      if (!client.stopSubagent) throw new Error(t("panel.sub.unsupported"));
      const result = await client.stopSubagent({
        rootSessionId,
        subagentId: instance.subagentId,
        expectedExecutionId: target,
        signal: AbortSignal.timeout(STOP_REQUEST_TIMEOUT_MS),
      });
      if (
        result.outcome === "not_running" ||
        result.outcome === "execution_changed"
      )
        setStoppingExecutionId(undefined);
    } catch (error) {
      // The stop already went through when only the receipt's snapshot moved
      // on (improve-2 B4); the refreshed list says what really happened.
      if (errorCode(error) !== "SUBAGENT_SNAPSHOT_CHANGED") {
        setStoppingExecutionId(undefined);
        // An unanswered stop is worth retrying only while the list still
        // shows this execution running with no stop under way.
        const latest = latestInstance.current;
        if (!isTimeout(error)) setStopError(errorText(error));
        else if (!latest.settling && stoppableExecutionId(latest) === target)
          setStopError(t("panel.sub.stopError"));
      }
    } finally {
      props.onRefresh();
    }
  };

  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [instance.subagentId]);
  const identity = `${rootSessionId}:${instance.subagentId}`;
  const memory = readingMemory(props.readingCache, identity);

  return (
    <section className="ohb-subagent-detail" aria-label={instance.displayName}>
      <header className="ohb-subagent-detail-header">
        <IconButton label={t("panel.sub.back")} onClick={props.onBack}>
          <ChevronLeft aria-hidden="true" size={16} />
        </IconButton>
        <div className="ohb-subagent-detail-title">
          <h2 ref={heading} tabIndex={-1}>
            {instance.displayName}
          </h2>
          <p title={instance.description}>{instance.description}</p>
        </div>
        <InstanceStatus instance={instance} role="status" />
        {stopping ? (
          <button type="button" className="ohb-subagent-stop" disabled>
            <Square aria-hidden="true" size={9} fill="currentColor" />
            {t("panel.sub.stopping")}
          </button>
        ) : executionId ? (
          <button
            type="button"
            className="ohb-subagent-stop"
            onClick={() => {
              void stop(executionId);
            }}
          >
            <Square aria-hidden="true" size={9} fill="currentColor" />
            {t("panel.sub.stop")}
          </button>
        ) : null}
      </header>
      {stopError ? (
        <p className="ohb-side-notice" role="alert">
          {stopError}
        </p>
      ) : null}
      {openError ? (
        <p className="ohb-side-notice" role="alert">
          {openError}{" "}
          <button
            type="button"
            onClick={() => {
              setOpenAttempt((value) => value + 1);
            }}
          >
            {t("common.retry")}
          </button>
        </p>
      ) : null}
      {targetExecutionId ? null : (
        <p className="ohb-side-notice">{t("panel.sub.notStarted")}</p>
      )}
      {showOpening ? (
        <p className="ohb-side-notice" role="status">
          {t("common.loading")}
        </p>
      ) : null}
      {opened ? (
        <div className="ohb-subagent-detail-body">
          <SubagentConversationBody
            reader={reader}
            state={state}
            memory={memory}
            identity={identity}
            followAnchor={followAnchor}
            anchorToken={
              anchor
                ? `${anchor.executionId}:${String(anchor.token)}`
                : undefined
            }
            approvalRequired={instance.approvalBlocked}
          />
        </div>
      ) : null}
    </section>
  );
}

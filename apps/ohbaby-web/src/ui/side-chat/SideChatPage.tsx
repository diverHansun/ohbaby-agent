import { useI18n } from "../../i18n/index.js";
import { ArrowUp, LoaderCircle, Square } from "lucide-react";
import {
  compareUiPromptQueueOrder,
  SESSION_OCCUPIED_MESSAGE,
  type UiPromptSubmission,
  type UiUnconsumedSteer,
} from "ohbaby-sdk";
import {
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  appendSideChatQuote,
  type SideChatConnection,
  type SideChatEntry,
} from "../../runtime/side-chat.js";
import { ComposerInput } from "../composer/ComposerInput.js";
import { fitComposerTextarea } from "../composer/composerTextarea.js";
import { isImeComposing } from "../composer/ime.js";
import { ComposerQueue } from "../composer/ComposerQueue.js";
import { OccupiedStrip } from "../composer/OccupiedStrip.js";
import { useComposerDraft } from "../composer/useComposerDraft.js";
import { useSteerQueue } from "../composer/useSteerQueue.js";
import { queuedSendLabel } from "../composer/draft-storage.js";
import {
  ConversationPresentation,
  usePromptImageLoader,
} from "../conversation/ConversationPresentation.js";
import { ConversationStream } from "../conversation/ConversationStream.js";
import { DurationSampleContext } from "../conversation/use-execution-duration.js";
import { ApprovalPanel } from "../permissions/ApprovalPanel.js";
import {
  hasActiveTurnForSession,
  type LocalPromptAttempt,
  selectPromptProjection,
  shouldKeepPromptAttempt,
} from "../session/prompt-projection.js";
import {
  isConnectionAbnormal,
  isRunCompacting,
  selectViewModel,
} from "../session/selectors.js";
import { useStopRequest } from "../session/use-stop-request.js";
import { Banner } from "../shared/Banner.js";
import { readableError } from "../shared/error-text.js";
import { selectSideChatView } from "./side-chat-view.js";

const TEXTAREA_FIT = { lineHeight: 22, maxLines: 6 } as const;
const NO_SLASH = {
  open: false,
  items: [],
  selectedIndex: 0,
  error: null,
  onHover: (): void => undefined,
  onRun: (): void => undefined,
} as const;

/**
 * One side chat in the right panel (frontend design §3.1): its own messages
 * after the boundary, approvals, and an input with Send and Stop only. It
 * looks like the main chat; the tab title and the empty state tell them apart.
 */
export function SideChatPage(props: {
  readonly connection: SideChatConnection;
  readonly entry: SideChatEntry;
}): ReactElement {
  const { t } = useI18n();
  const { connection, entry } = props;
  const sideChatId = entry.sideChatId;
  const snapshot = useSyncExternalStore(
    (listener) => connection.store.subscribe(listener),
    () => connection.store.getSnapshot(),
  );
  const { view, boundaryLoaded } = useMemo(
    () =>
      selectSideChatView(selectViewModel(snapshot), entry.boundaryMessageId),
    [snapshot, entry.boundaryMessageId],
  );
  const [error, setError] = useState<string | null>(null);
  const [followToken, setFollowToken] = useState(0);
  const [attempts, setAttempts] = useState<readonly LocalPromptAttempt[]>([]);
  useEffect(() => {
    setAttempts((current) => {
      const kept = current.filter((attempt) =>
        shouldKeepPromptAttempt(attempt, view.snapshot),
      );
      return kept.length === current.length ? current : kept;
    });
  }, [view.snapshot]);
  const projection = useMemo(
    () => selectPromptProjection({ attempts, view }),
    [attempts, view],
  );
  // Everything below acts on this side chat's own session and run only.
  const ownSession = view.activeSession?.id === sideChatId;
  const loadPromptImage = usePromptImageLoader(
    connection.client,
    ownSession ? sideChatId : null,
    snapshot.sessionSync.scope,
  );
  const activeRunId = view.snapshot?.runs.some(
    (run) =>
      run.id === view.composer.activeRunId && run.sessionId === sideChatId,
  )
    ? view.composer.activeRunId
    : undefined;
  // A message sent during a turn waits in the queue above the input, as in
  // the main chat (steer delivery improve-2).
  const queuedPrompts = useMemo(
    () =>
      ownSession
        ? view.queuedPrompts
            .filter((prompt) => prompt.sessionId === sideChatId)
            .sort(compareUiPromptQueueOrder)
        : [],
    [ownSession, view.queuedPrompts, sideChatId],
  );
  const unconsumedSteers = ownSession
    ? (view.activeSession.unconsumedSteers ?? [])
    : [];
  // An accepted Steer is the server's own message, marked deliveryPending in
  // the session view; the stream orders and renders it as in the main chat.
  const rows = projection.rows;

  const submit = useCallback(
    async (text: string): Promise<boolean> => {
      const clientRequestId = globalThis.crypto.randomUUID();
      setError(null);
      setFollowToken((token) => token + 1);
      setAttempts((current) => [
        ...current,
        {
          clientRequestId,
          createdAt: new Date().toISOString(),
          originSessionId: sideChatId,
          placement:
            hasActiveTurnForSession(view.snapshot, sideChatId) ||
            current.some((attempt) => attempt.placement === "conversation")
              ? "queue"
              : "conversation",
          submittedSessionId: sideChatId,
          text,
        },
      ]);
      try {
        const receipt = await connection.client.submitPromptAccepted(text, {
          clientRequestId,
          sessionId: sideChatId,
        });
        setAttempts((current) =>
          current.map((attempt) =>
            attempt.clientRequestId === clientRequestId
              ? { ...attempt, userMessageId: receipt.userMessageId }
              : attempt,
          ),
        );
        return true;
      } catch (caught) {
        setAttempts((current) =>
          current.filter(
            (attempt) => attempt.clientRequestId !== clientRequestId,
          ),
        );
        setError(caught instanceof Error ? caught.message : String(caught));
        return false;
      }
    },
    [connection, sideChatId, view.snapshot],
  );
  const stopRequest = useStopRequest(
    connection,
    view.composer.activeSessionId,
    view.composer.activeRunId,
    setError,
  );

  const approving = view.pendingPermissions.length > 0;
  const empty =
    view.isEmpty && rows.length === 0 && !view.composer.isRunning && !approving;
  const offline = isConnectionAbnormal(view.header.connectionKind);
  const occupied = view.composer.occupied === true;
  useLayoutEffect(() => {
    // The strip by the input already says it.
    if (occupied && error === SESSION_OCCUPIED_MESSAGE) setError(null);
  }, [occupied, error]);
  const queueDisabled = offline || !view.composer.canSend;
  const shownError = error ?? (offline ? null : view.error);
  return (
    <div className="ohb-side-chat">
      {offline ? (
        <p className="ohb-side-notice" role="status">
          {t("sideChat.reconnect")}
        </p>
      ) : null}
      {empty ? (
        <div className="ohb-side-chat-empty">
          <p>{t("sideChat.noMessages")}</p>
          <small>{t("sideChat.context")}</small>
        </div>
      ) : (
        <DurationSampleContext.Provider value={snapshot.durationSample}>
          <ConversationPresentation.Provider value={{ loadPromptImage }}>
            <ConversationStream
              variant="side-chat"
              historyState={snapshot.historyState}
              // Nothing before the boundary belongs to the side chat, so a
              // loaded boundary stops paging, even when pages went stale.
              historyHasMore={!boundaryLoaded && snapshot.historyHasMore}
              historyStale={!boundaryLoaded && snapshot.historyStale}
              onLoadHistory={() => connection.loadEarlierHistory()}
              promptRows={rows}
              startupThinkingAt={projection.startupThinkingAt}
              messages={view.activeSession?.messages ?? []}
              unconsumedSteers={unconsumedSteers}
              sessionId={sideChatId}
              prompts={(view.snapshot?.prompts ?? []).filter(
                (prompt) => prompt.sessionId === sideChatId,
              )}
              runs={(view.snapshot?.runs ?? []).filter(
                (run) => run.sessionId === sideChatId,
              )}
              activeRun={
                offline
                  ? undefined
                  : view.snapshot?.runs.find(
                      (run) => run.id === view.composer.activeRunId,
                    )
              }
              isRunning={view.composer.isRunning}
              compacting={!offline && isRunCompacting(view.snapshot?.status)}
              reasoningByMessageId={view.reasoningByMessageId}
              commandNotices={null}
              followToken={followToken}
            />
          </ConversationPresentation.Provider>
        </DurationSampleContext.Provider>
      )}
      <ApprovalPanel
        disabled={snapshot.permissionSync.status !== "ready"}
        error={snapshot.permissionSync.error}
        syncing={snapshot.permissionSync.status === "syncing"}
        onRetry={() => {
          connection.retryPermissions();
        }}
        onRespond={async (request, choice) => {
          try {
            setError(null);
            await connection.client.respondPermission(request.id, {
              choiceId: choice.id,
            });
            return true;
          } catch (caught) {
            setError(caught instanceof Error ? caught.message : String(caught));
            return false;
          }
        }}
        permissions={view.pendingPermissions}
        stop={{
          canStop: view.composer.canStop,
          label: stopRequest.label,
          onStop: stopRequest.stop,
        }}
      />
      <div
        className="ohb-composer ohb-side-chat-composer"
        inert={approving}
        hidden={approving}
      >
        <SideChatComposer
          connection={connection}
          canSend={view.composer.canSend}
          isRunning={view.composer.isRunning}
          canStop={view.composer.canStop}
          occupied={occupied}
          stopLabel={stopRequest.label}
          onStop={stopRequest.stop}
          onSubmit={submit}
          disabled={queueDisabled}
          activeRunId={offline ? undefined : activeRunId}
          queuedPrompts={queuedPrompts}
          unconsumedSteers={unconsumedSteers}
          onResendAccepted={() => {
            setFollowToken((token) => token + 1);
          }}
        >
          <Banner
            tone="error"
            message={shownError ? readableError(shownError) : null}
            onDismiss={
              error === null
                ? undefined
                : (): void => {
                    setError(null);
                  }
            }
          />
        </SideChatComposer>
      </div>
    </div>
  );
}

/** The input card: text, then Send, or Stop while a turn runs and nothing is typed. */
function SideChatComposer(props: {
  readonly children: ReactElement;
  readonly activeRunId?: string;
  readonly disabled: boolean;
  readonly queuedPrompts: readonly UiPromptSubmission[];
  readonly unconsumedSteers: readonly UiUnconsumedSteer[];
  readonly onResendAccepted: () => void;
  readonly connection: SideChatConnection;
  readonly canSend: boolean;
  readonly isRunning: boolean;
  readonly canStop: boolean;
  /** Another window runs this side chat; only the draft is ours to edit. */
  readonly occupied: boolean;
  readonly stopLabel?: string;
  readonly onStop: () => void;
  readonly onSubmit: (text: string) => Promise<boolean>;
}): ReactElement {
  const { t } = useI18n();
  const { draft } = props.connection;
  const { occupied } = props;
  const [nudge, setNudge] = useState(0);
  useEffect(() => {
    setNudge(0);
  }, [occupied]);
  const focusToken = useSyncExternalStore(
    draft.subscribe,
    () => draft.getSnapshot().focusToken,
  );
  const inputRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scope = props.connection.sideChatId;
  const state = useComposerDraft({
    client: props.connection.client,
    textStore: draft,
    draftScopeKey: scope,
  });
  const queue = useSteerQueue({
    client: props.connection.client,
    draftScopeKey: scope,
    queuedPrompts: props.queuedPrompts,
    state,
    textareaRef,
  });
  const {
    draft: text,
    draftRef,
    queuedEdit,
    isSubmitting: sending,
    updateDraft,
  } = state;
  useLayoutEffect(() => {
    if (
      !queuedEdit ||
      sending ||
      queuedEdit.leaseLost ||
      queuedEdit.retainedSendText !== undefined
    )
      return;
    return draft.onEditorQuote((selection) => {
      updateDraft(appendSideChatQuote(draftRef.current, selection));
    });
  }, [draft, draftRef, queuedEdit, sending, updateDraft]);
  useLayoutEffect(() => {
    if (textareaRef.current)
      fitComposerTextarea(textareaRef.current, TEXTAREA_FIT);
  }, [text]);
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea || !draft.consumeFocus()) return;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }, [draft, focusToken]);
  const canSend =
    props.canSend &&
    !props.disabled &&
    !sending &&
    (text.trim() !== "" || queuedEdit?.hasImages === true) &&
    (!queuedEdit?.leaseLost || queuedEdit.retainedSendText !== undefined);
  const showStop =
    props.stopLabel !== undefined ||
    (!queuedEdit && !occupied && props.isRunning && text.trim() === "");
  const send = (): void => {
    const sent = text.trim();
    if (!canSend) return;
    if (queuedEdit) {
      queue.finishQueuedEdit();
      return;
    }
    state.setIsSubmitting(true);
    draft.set("");
    void props
      .onSubmit(sent)
      .then((accepted) => {
        // A failed send gives the text back unless something new was typed.
        if (!accepted && draft.getSnapshot().text === "") draft.set(sent);
      })
      .finally(() => {
        state.setIsSubmitting(false);
      });
  };
  return (
    <>
      <ComposerQueue
        state={state}
        queue={queue}
        client={props.connection.client}
        queuedPrompts={props.queuedPrompts}
        unconsumedSteers={props.unconsumedSteers}
        draftScopeKey={scope}
        activeRunId={props.activeRunId}
        disabled={props.disabled}
        busy={sending}
        onResendAccepted={props.onResendAccepted}
      />
      {props.children}
      <OccupiedStrip occupied={occupied} nudge={nudge} />
      <ComposerInput
        inputRef={inputRef}
        textareaRef={textareaRef}
        planMode={false}
        compact={false}
        draft={text}
        ariaLabel={t("sideChat.message")}
        placeholder={occupied ? t("sideChat.draft") : t("sideChat.ask")}
        disabled={sending && queuedEdit !== null}
        readOnly={queuedEdit?.retainedSendText !== undefined}
        onChange={state.updateDraft}
        onKeyDown={(event) => {
          if (isImeComposing(event)) return;
          if (event.key === "Escape" && queuedEdit) {
            event.preventDefault();
            queue.releaseQueuedEdit();
            return;
          }
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            if (occupied) setNudge((count) => count + 1);
            else send();
          }
        }}
        slash={NO_SLASH}
        queueError={state.queueError}
        queuedEdit={queuedEdit}
        controls={
          showStop ? (
            <button
              aria-busy={props.stopLabel !== undefined}
              aria-label={props.stopLabel ?? t("sideChat.stop")}
              className="ohb-stop-button"
              disabled={props.stopLabel !== undefined || !props.canStop}
              onClick={props.onStop}
              title={props.stopLabel ?? t("sideChat.stop")}
              type="button"
            >
              {props.stopLabel ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="ohb-stop-pending"
                  size={14}
                />
              ) : (
                <Square size={10} fill="currentColor" />
              )}
            </button>
          ) : (
            <button
              aria-busy={sending}
              aria-label={queuedSendLabel(queuedEdit)}
              className="ohb-send-button"
              disabled={!canSend}
              onClick={send}
              title={queuedSendLabel(queuedEdit)}
              type="button"
            >
              {sending ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="ohb-send-spinner"
                  size={14}
                />
              ) : (
                <ArrowUp size={15} />
              )}
            </button>
          )
        }
      />
    </>
  );
}

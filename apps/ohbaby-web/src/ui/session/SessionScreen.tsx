import { t, plural } from "../../i18n/index.js";
import {
  getUnconsumedSteers,
  SESSION_OCCUPIED_MESSAGE,
  type UiBackendClient,
  type UiSubagentInstanceReaderState,
} from "ohbaby-sdk";
import type { ReactElement, ReactNode } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import { CommandNoticeList } from "../commands/CommandResultModal.js";
import { StructuredCommandOverlay } from "../commands/StructuredCommandOverlay.js";
import { Composer } from "../composer/Composer.js";
import {
  resolveModelEntry,
  useSettingsModels,
} from "../composer/model-choice.js";
import { ModelMenu } from "../composer/ModelMenu.js";
import { composeSkillText } from "../composer/skill-compose.js";
import type {
  EditedPrompt,
  EditSendResult,
} from "../conversation/UserMessageEditor.js";
import { TodoDock } from "../conversation/TodoDock.js";
import { ApprovalPanel } from "../permissions/ApprovalPanel.js";
import { PermissionPolicyControl } from "../permissions/PermissionPolicyControl.js";
import { Banner } from "../shared/Banner.js";
import { readableError } from "../shared/error-text.js";
import { actionErrorText } from "../ssh/ssh-text.js";
import {
  composerDraftKey,
  readSessionValue,
  type StoredComposerDraft,
} from "../composer/draft-storage.js";
import { DraftHero } from "./DraftHero.js";
import { isConnectionAbnormal } from "./selectors.js";
import { SessionBanners, SessionSyncNotice } from "./SessionBanners.js";
import { SessionConversation } from "./SessionConversation.js";
import { SessionLoading } from "./SessionLoading.js";
import { useCommandOverlays } from "./useCommandOverlays.js";
import { useCompactRequest } from "./use-compact-request.js";
import { usePromptSubmission } from "./usePromptSubmission.js";
import { useSessionInteractions } from "./useSessionInteractions.js";
import {
  useSearchLocation,
  type SearchLocation,
} from "./use-search-location.js";
import { useSessionLoad } from "./useSessionLoad.js";
import { useStopRequest } from "./use-stop-request.js";
import { useRewindEdit } from "./use-rewind-edit.js";
import { useUndoRevert } from "./use-undo-revert.js";

type SelectionSave = ReturnType<UiBackendClient["updateSessionModel"]>;
export interface PendingModelSave {
  readonly selection: number;
  readonly result: SelectionSave;
  readonly includesModel: boolean;
}

/** An editor opened before another window took the chat keeps its text. */
function refuseEdit(): Promise<EditSendResult> {
  return Promise.resolve({ status: "failed", error: SESSION_OCCUPIED_MESSAGE });
}

/**
 * The conversation view of one instance: messages, approvals, the composer,
 * subagent sheet and command overlays. The surrounding shell (sidebar, header,
 * folder picker) lives in `ui/shell`.
 */
export function SessionScreen({
  modelSaves,
  client,
  runtime,
  workspaceControl,
  location,
  clearLocation,
  onOpenModelSettings,
  onError,
  subagentInstances,
  onOpenSubagent,
  onAskInSideChat,
  onFork,
}: {
  readonly runtime: OhbabyWebRuntime;
  readonly modelSaves: Map<string, PendingModelSave>;
  readonly location?: SearchLocation;
  readonly clearLocation?: () => void;
  readonly client: UiBackendClient;
  /** The chat's folders, right of the permission control. */
  readonly workspaceControl?: ReactNode;
  /** Opens Settings › Models; `fromDraft` when a draft send found no model. */
  readonly onOpenModelSettings: (fromDraft: boolean) => void;
  /** Failures away from where the user is looking: the top-right notices. */
  readonly onError: (error: unknown) => void;
  /** The session's instance snapshot, shared with the right panel. */
  readonly subagentInstances?: UiSubagentInstanceReaderState;
  /** Opens an instance in the right panel at one delegation. */
  readonly onOpenSubagent?: (input: {
    readonly subagentId: string;
    readonly executionId: string;
  }) => void;
  /** Quotes selected message text into a side chat. */
  readonly onAskInSideChat?: (selection: string) => void;
  /** Forks the open chat from one answer; resolves once it settled. */
  readonly onFork?: (runId: string) => Promise<unknown>;
}): ReactElement {
  const {
    storeSnapshot,
    view,
    workspace,
    draftScopeKey,
    sessionSyncBanner,
    promptRecoveryReminders,
  } = useSessionLoad(runtime);
  const [actionError, setActionError] = useState<string | null>(null);
  // Bumped when a prompt is actually sent, so the stream follows it (see
  // ConversationStream). Opening a panel from a slash command is not a send.
  const [followToken, setFollowToken] = useState(0);
  const follow = useCallback(() => {
    clearLocation?.();
    setFollowToken((token) => token + 1);
  }, [clearLocation]);
  const reading = useSearchLocation(
    runtime,
    location,
    storeSnapshot,
    view.activeSession?.id,
    follow,
    clearLocation,
  );
  const overlays = useCommandOverlays({
    runtime,
    client,
    draftScopeKey,
    onScopeReset: () => {
      setActionError(null);
    },
  });
  const stopRequest = useStopRequest(
    runtime,
    view.composer.activeSessionId,
    view.composer.activeRunId,
    setActionError,
  );
  const compactRequest = useCompactRequest(
    client,
    view.composer.activeSessionId ?? view.activeSession?.id,
    setActionError,
  );
  // While the transport is down the header shows it; its errors stay quiet.
  const stateError = isConnectionAbnormal(view.header.connectionKind)
    ? null
    : view.error;
  // State errors clear themselves, so only action errors dismiss. A failed
  // turn says why at its own end in the conversation, not up here.
  const errorBanner =
    actionError !== null
      ? { message: actionError, dismissable: true }
      : stateError
        ? { message: stateError, dismissable: false }
        : null;
  const clearActionError = useCallback(() => {
    setActionError(null);
  }, []);
  // The strip by the input says it for as long as it is true. A refused request
  // says the same, so it only stays when the strip is not there.
  const occupied = view.composer.occupied === true;
  const { commandInputError, setCommandInputError } = overlays;
  useLayoutEffect(() => {
    if (!occupied) return;
    if (actionError === SESSION_OCCUPIED_MESSAGE) setActionError(null);
    if (commandInputError?.message === SESSION_OCCUPIED_MESSAGE)
      setCommandInputError(null);
  }, [occupied, actionError, commandInputError, setCommandInputError]);
  const runAction = useCallback(
    async (action: () => Promise<void>): Promise<boolean> => {
      try {
        clearActionError();
        await action();
        return true;
      } catch (error) {
        setActionError(actionErrorText(error));
        return false;
      }
    },
    [clearActionError],
  );
  const { promptProjection, isPromptAdmitting, submitText } =
    usePromptSubmission({
      runtime,
      view,
      selectedDirectory: workspace.selectedDirectory,
      draftScopeKey,
      commandScopeGeneration: overlays.commandScopeGeneration,
      openOverlayForSlashText: overlays.openOverlayForSlashText,
      setCommandInputError: overlays.setCommandInputError,
      clearActionError,
      setActionError,
      onSend: follow,
      followOnReceipt: !!reading.current?.page,
    });
  // Without a configured model, sending opens Settings › Models instead of
  // failing (D16). A failed read of the model is not "missing".
  const { prefillComposer } = overlays;
  const inDraft = view.composer.activeSessionId === undefined;
  // A chat keeps its model on the session (session-model 00 D17); a draft
  // holds the choice here until its first prompt saves it on the new session.
  const models = useSettingsModels(runtime.settings);
  const [draftModel, setDraftModel] = useState<string>();
  // Every draft shares one scope, so the choice ends with the draft it was
  // made in: the next draft starts on the default again.
  useEffect(() => {
    if (!inDraft) setDraftModel(undefined);
  }, [inDraft]);
  const selectedEntryId = inDraft
    ? draftModel
    : view.activeSession?.modelEntryId;
  const modelEntry = resolveModelEntry(models, selectedEntryId);
  const modelMissing =
    storeSnapshot.currentModelLoaded &&
    storeSnapshot.currentModel === null &&
    !(selectedEntryId === modelEntry?.id && modelEntry?.configurationComplete);

  const activeSessionId = view.composer.activeSessionId;
  const recovered = storeSnapshot.recoveredDraft;
  // Model and effort are saved separately but both affect the next send.
  // Serialize writes for this chat so a model switch sees the latest effort.
  const saveSelection = useCallback(
    async (
      sessionId: string,
      kind: "model" | "effort",
      write: () => SelectionSave,
    ): SelectionSave => {
      const previous = modelSaves.get(sessionId);
      const result = previous ? previous.result.then(write) : write();
      const saving = {
        // A second choice must not hide a write started before navigation.
        selection: previous?.selection ?? runtime.getSelectionGeneration(),
        result,
        includesModel: kind === "model" || previous?.includesModel === true,
      };
      modelSaves.set(sessionId, saving);
      try {
        return await result;
      } finally {
        if (modelSaves.get(sessionId) === saving) modelSaves.delete(sessionId);
      }
    },
    [modelSaves, runtime],
  );
  const selectModel = useCallback(
    async (id: string): Promise<void> => {
      if (activeSessionId === undefined) {
        setDraftModel(id);
        return;
      }
      await saveSelection(activeSessionId, "model", () =>
        client.updateSessionModel({
          sessionId: activeSessionId,
          modelEntryId: id,
        }),
      );
    },
    [activeSessionId, client, saveSelection],
  );
  const prepareSend = useCallback(
    async (includesEffort = false): Promise<boolean> => {
      if (modelMissing) {
        onOpenModelSettings(inDraft);
        return false;
      }
      if (activeSessionId === undefined) return true;
      const selection = runtime.getSelectionGeneration();
      for (;;) {
        const saving = modelSaves.get(activeSessionId);
        if (!saving) return true;
        // On returning to a chat the newly mounted menu may still show the
        // old value. Keep the draft instead of sending under a hidden choice.
        if (saving.selection !== selection) {
          setActionError(t("client.changedDevice"));
          return false;
        }
        // The main composer can send its effort directly. Rewind relies on
        // the saved session preference, so it always waits for the write.
        if (includesEffort && !saving.includesModel) return true;
        await saving.result;
        if (
          runtime.client !== client ||
          runtime.getSelectionGeneration() !== selection
        )
          return false;
      }
    },
    [
      modelMissing,
      modelSaves,
      onOpenModelSettings,
      inDraft,
      runtime,
      client,
      activeSessionId,
    ],
  );
  // A choice deleted since it was made falls back to the default, so the
  // draft sends nothing and the server picks the default as well.
  const draftEntryId =
    inDraft && modelEntry?.id === selectedEntryId ? selectedEntryId : undefined;
  const submit = useCallback(
    async (
      text: string,
      clientRequestId?: string,
      reasoning?: Parameters<typeof submitText>[2],
      images?: Parameters<typeof submitText>[4],
    ): ReturnType<typeof submitText> => {
      const command = text.startsWith("/") && !images?.length;
      if (!command) {
        try {
          if (!(await prepareSend(reasoning !== undefined))) return false;
        } catch {
          // The menu reports the error. Returning false restores the draft.
          return false;
        }
      }
      return submitText(text, clientRequestId, reasoning, draftEntryId, images);
    },
    [prepareSend, submitText, draftEntryId],
  );

  // Editing a message: the server stops the chat, rewinds to that message and
  // sends the new text in one call (undo 02 §2.1). Turns that changed files
  // ask first whether to rewind those too (rewind files 02 Stage 3).
  const editSessionId = view.activeSession?.id;
  const onRewound = useCallback(
    (
      result: { readonly sendError?: { readonly message: string } },
      input: EditedPrompt,
      joint: boolean,
    ): void => {
      if (!result.sendError) {
        follow();
        return;
      }
      // The rewind stands but the send did not: the edited request goes
      // to the main input with its token, and any draft already there
      // follows after a blank line, a token of its own as plain text.
      const stored = readSessionValue(
        composerDraftKey(draftScopeKey),
      ) as StoredComposerDraft | null;
      const draft = composeSkillText(
        stored?.skill ?? null,
        stored?.text ?? "",
      ).trimEnd();
      prefillComposer(
        [input.text, draft].filter((part) => part !== "").join("\n\n"),
        input.skill ?? undefined,
      );
      // Images are not refilled; Undo brings back the original message.
      setActionError(
        t("session.notSent", { reason: result.sendError.message }) +
          (joint ? " " + t("session.undo") : ""),
      );
    },
    [draftScopeKey, prefillComposer, follow],
  );
  const rewindEdit = useRewindEdit({
    client,
    sessionId: editSessionId,
    prepareSend,
    workingDirectory: view.activeSession?.workingDirectory,
    running: view.composer.isRunning,
    onRewound,
  });
  const sessionPrompts = (view.snapshot?.prompts ?? []).filter(
    (prompt) => prompt.sessionId === editSessionId,
  );
  const undoRevert = useUndoRevert({
    client,
    sessionId: editSessionId,
    revision: view.activeSession?.undoRewindRevision,
    runId: view.activeSession?.undoRewindRunId,
    running: view.composer.isRunning,
    live: !isConnectionAbnormal(view.header.connectionKind),
    latestPromptId: sessionPrompts.reduce<
      (typeof sessionPrompts)[number] | undefined
    >(
      (newest, prompt) =>
        newest === undefined || prompt.createdAt >= newest.createdAt
          ? prompt
          : newest,
      undefined,
    )?.promptId,
    onNotice: (text) => {
      onError(new Error(text));
    },
  });
  const queuedCount = view.queuedPrompts.length;
  const editStateHints = [
    ...(view.activeGoal ? [t("session.noRefund")] : []),
    ...(view.composer.isRunning ? [t("session.stopFirst")] : []),
    ...(queuedCount > 0
      ? [
          t(
            plural(queuedCount) === "one"
              ? "session.dropOne"
              : "session.dropMany",
            { count: queuedCount },
          ),
        ]
      : []),
    ...(view.activeGoal?.status === "active" ? [t("session.pauseGoal")] : []),
  ];

  // Stable identity: the slash palette refetches its catalog when this changes.
  const listCommands = useCallback(() => runtime.listWebCommands(), [runtime]);

  const contentRef = useRef<HTMLDivElement>(null);
  const interactions = useSessionInteractions({ client, view, contentRef });
  const { approvalDialogVisible } = interactions;

  const showMain =
    !!reading.current?.page ||
    !view.isEmpty ||
    view.commandNotices.length > 0 ||
    promptProjection.rows.length > 0 ||
    promptProjection.startupThinkingAt !== undefined ||
    compactRequest.isCompacting(view.activeSession?.id) ||
    (compactRequest.notice !== null &&
      compactRequest.notice.sessionId === view.activeSession?.id) ||
    // A first-turn rewind leaves no messages; Undo still sits at the bottom.
    undoRevert !== undefined;
  // An existing session being read keeps the chat layout, so the greeting
  // never flashes and the composer stays docked when the messages arrive.
  const loading = !showMain && sessionSyncBanner === "loading";
  const chatLayout = showMain || loading;
  const latestRun = view.snapshot?.runs
    .filter((run) => run.sessionId === view.activeSession?.id)
    .reduce<
      NonNullable<typeof view.snapshot>["runs"][number] | undefined
    >((latest, run) => (!latest || run.startedAt > latest.startedAt ? run : latest), undefined);
  const remainingChildren =
    subagentInstances &&
    !subagentInstances.loading &&
    !subagentInstances.error &&
    subagentInstances.snapshot &&
    subagentInstances.snapshot.rootSessionId === view.activeSession?.id
      ? subagentInstances.snapshot.instances.filter(
          (instance) =>
            instance.status === "pending" || instance.status === "running",
        ).length
      : 0;
  // A Goal session only auto-continues through its Goal driver, which Stop pauses.
  const stoppedWithChildren =
    !view.activeGoal &&
    !view.composer.isRunning &&
    !isConnectionAbnormal(view.header.connectionKind) &&
    latestRun?.outcome === "interrupted" &&
    latestRun.inputsCloseReason === "user-stop" &&
    remainingChildren > 0;
  const selection = runtime.getSelectionGeneration();
  const binding = storeSnapshot.permissionSync.binding;
  const permissionScopeKey = JSON.stringify([
    selection,
    binding?.rootSessionId,
    binding?.bindingGeneration,
    binding?.permissionEpoch,
    storeSnapshot.connectionState,
  ]);
  const updateSessionSettings = (
    input: Pick<
      Parameters<UiBackendClient["setPermission"]>[0],
      "level" | "mode"
    >,
  ): void => {
    const isCurrent = (): boolean => {
      const latest = runtime.store.getSnapshot();
      return (
        runtime.client === client &&
        runtime.getSelectionGeneration() === selection &&
        latest.connectionState === "live" &&
        !!binding &&
        latest.permissionSync.binding === binding
      );
    };
    if (!isCurrent()) return;
    if (!activeSessionId) {
      runtime.store.setDraftPermission({
        ...runtime.store.getSnapshot().draftPermission,
        ...input,
      });
      return;
    }
    clearActionError();
    void client
      .setPermission({ sessionId: activeSessionId, ...input })
      .catch((error: unknown) => {
        if (isCurrent())
          setActionError(
            error instanceof Error ? error.message : String(error),
          );
      });
  };

  return (
    <div
      ref={contentRef}
      className={`ohb-main-body ${
        chatLayout ? "ohb-main-body-chat" : "ohb-main-body-empty"
      }${
        view.activeTodoList ? " has-todos" : ""
      }${approvalDialogVisible ? " has-approval" : ""}`}
    >
      <ApprovalPanel
        disabled={storeSnapshot.permissionSync.status !== "ready"}
        error={storeSnapshot.permissionSync.error}
        syncing={storeSnapshot.permissionSync.status === "syncing"}
        onRetry={() => {
          runtime.retryPermissions();
        }}
        onRespond={(request, choice) =>
          runAction(() =>
            client.respondPermission(request.id, { choiceId: choice.id }),
          )
        }
        permissions={view.pendingPermissions}
        stop={{
          canStop: view.composer.canStop,
          label: stopRequest.label,
          onStop: stopRequest.stop,
        }}
      />
      <div className="ohb-banner-stack">
        <SessionSyncNotice
          state={sessionSyncBanner}
          error={storeSnapshot.sessionSync.error}
          onRetry={() => {
            runtime.retrySession();
          }}
        />
        <Banner
          tone="info"
          message={
            stoppedWithChildren
              ? t(
                  plural(remainingChildren) === "one"
                    ? "session.runningOne"
                    : "session.runningMany",
                  { count: remainingChildren },
                )
              : null
          }
        />
        <Banner
          tone={reading.current?.status === "error" ? "error" : "info"}
          message={
            reading.current?.status === "missing"
              ? t("session.missing")
              : reading.current?.status === "error"
                ? (reading.current.error ?? t("session.historyFailed"))
                : reading.current?.status === "loading" && !reading.current.page
                  ? t("session.locating")
                  : null
          }
          actions={
            reading.current?.status === "error"
              ? [{ label: t("common.retry"), onClick: reading.retry }]
              : undefined
          }
          onDismiss={reading.dismiss}
        />
        {recovered && recovered.sessionId !== activeSessionId ? (
          <Banner
            tone="info"
            message={t("session.accepted")}
            actions={[
              {
                label: t("session.open"),
                onClick: (): void => {
                  void runAction(async () => {
                    await runtime.openSession(
                      recovered.sessionId,
                      recovered.directory,
                    );
                    if (
                      runtime.store.getSnapshot().recoveredDraft === recovered
                    )
                      runtime.store.setRecoveredDraft(undefined);
                  });
                },
              },
            ]}
            onDismiss={() => {
              runtime.store.setRecoveredDraft(undefined);
            }}
          />
        ) : null}
        <SessionBanners
          runtime={runtime}
          promptRecoveryReminders={promptRecoveryReminders}
          reasoningMissing={
            storeSnapshot.sessionSync.view?.reasoningMissing === true
          }
        />
        <Banner
          tone="error"
          message={errorBanner ? readableError(errorBanner.message) : null}
          onDismiss={errorBanner?.dismissable ? clearActionError : undefined}
        />
      </div>
      {showMain ? (
        <SessionConversation
          runtime={runtime}
          client={client}
          view={view}
          storeSnapshot={storeSnapshot}
          promptProjection={promptProjection}
          interactions={interactions}
          compacting={compactRequest.isCompacting(view.activeSession?.id)}
          compactNotice={
            compactRequest.notice &&
            compactRequest.notice.sessionId === view.activeSession?.id
              ? compactRequest.notice.text
              : undefined
          }
          onInsertSkill={(name) => {
            prefillComposer("", name);
          }}
          reading={reading}
          onLatest={follow}
          followToken={followToken}
          subagentInstances={subagentInstances}
          onOpenSubagent={onOpenSubagent}
          onAskInSideChat={onAskInSideChat}
          onFork={onFork}
          undoRevert={
            undoRevert && occupied
              ? { ...undoRevert, disabled: true }
              : undoRevert
          }
          edit={{
            unavailable: occupied
              ? t("session.occupied")
              : compactRequest.isCompacting(view.activeSession?.id)
                ? t("session.compacting")
                : undefined,
            stateHints: editStateHints,
            send: occupied ? refuseEdit : rewindEdit.send,
            listCommands,
            commandCatalogVersion: view.commandCatalogVersion,
          }}
        />
      ) : loading ? (
        <SessionLoading />
      ) : (
        <DraftHero />
      )}
      <div
        className="ohb-root-composer"
        inert={approvalDialogVisible}
        style={{ display: approvalDialogVisible ? "none" : "contents" }}
      >
        <Composer
          client={client}
          saveReasoning={(input) =>
            saveSelection(input.sessionId, "effort", () =>
              client.updateSessionReasoning(input),
            )
          }
          compact={!chatLayout}
          draftScopeKey={draftScopeKey}
          onEditRevision={overlays.trackComposerRevision}
          isPromptAdmitting={isPromptAdmitting}
          prefill={overlays.composerPrefill}
          onListCommands={listCommands}
          onChangeMode={(mode) => {
            updateSessionSettings({ mode });
          }}
          onStructuredCommand={overlays.openStructuredCommand}
          onSubmit={submit}
          onResendAccepted={follow}
          onStop={stopRequest.stop}
          stopLabel={stopRequest.label}
          model={{
            ...view.composer,
            disabled: view.composer.disabled || approvalDialogVisible,
          }}
          modelControl={(reasoning) => (
            <ModelMenu
              key={activeSessionId ?? "draft"}
              settings={runtime.settings}
              models={models}
              selectedEntryId={selectedEntryId}
              onSelect={selectModel}
              fallbackLabel={view.header.modelLabel}
              missing={modelMissing}
              disabled={approvalDialogVisible || occupied || rewindEdit.sending}
              onManage={() => {
                onOpenModelSettings(false);
              }}
              onError={onError}
              reasoning={reasoning}
            />
          )}
          modelEntry={modelEntry}
          onOpenModelSettings={() => {
            onOpenModelSettings(false);
          }}
          activeGoal={view.activeGoal}
          onExecuteGoalCommand={(input) => runtime.executeSlashCommand(input)}
          onOpenGoalPanel={overlays.openGoalPanel}
          activeSession={view.activeSession}
          queuedPrompts={view.queuedPrompts}
          unconsumedSteers={getUnconsumedSteers(view.activeSession)}
          commandCatalogVersion={view.commandCatalogVersion}
          connectionKind={view.header.connectionKind}
          topContent={
            <>
              <Banner
                tone="error"
                message={
                  overlays.commandInputError?.scopeKey === draftScopeKey
                    ? overlays.commandInputError.message
                    : null
                }
                onDismiss={() => {
                  overlays.setCommandInputError(null);
                }}
              />
              <CommandNoticeList
                notices={view.commandNotices.filter(
                  (notice) => notice.kind === "error",
                )}
                onClose={(id) => {
                  runtime.store.consumeCommand(id);
                }}
              />
              <TodoDock
                key={view.activeTodoList?.sessionId ?? "hidden"}
                todoList={view.activeTodoList}
              />
            </>
          }
          permissionControl={
            <>
              <PermissionPolicyControl
                key={permissionScopeKey}
                autoReviewSupported={view.autoReviewSupported}
                unavailable={view.composer.permissionUnavailable}
                level={view.composer.permissionLevel}
                disabled={view.composer.disabled || occupied}
                onSelectLevel={(level) => {
                  updateSessionSettings({ level });
                }}
              />
              {workspaceControl}
            </>
          }
        />
      </div>
      {overlays.structuredOverlay ? (
        <StructuredCommandOverlay
          key={draftScopeKey}
          client={client}
          compacting={compactRequest.isCompacting(
            view.composer.activeSessionId ?? view.activeSession?.id,
          )}
          onCompact={compactRequest.start}
          onExecuteSlashCommand={(input) => runtime.executeSlashCommand(input)}
          onClose={overlays.closeStructuredOverlay}
          overlay={overlays.structuredOverlay}
          sessionId={view.composer.activeSessionId ?? view.activeSession?.id}
          activeGoal={view.activeGoal}
        />
      ) : null}
      {rewindEdit.dialog}
    </div>
  );
}

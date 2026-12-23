import { t } from "../../i18n/index.js";
import type { UiPromptImage, UiReasoningConfig } from "ohbaby-sdk";
import type { RefObject } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import type { PromptProjectionModel } from "../conversation/ConversationStream.js";
import { actionErrorText } from "../ssh/ssh-text.js";
import {
  hasActiveTurnForSession,
  localAttemptSessionMatches,
  type LocalPromptAttempt,
  selectPromptProjection,
  shouldKeepPromptAttempt,
} from "./prompt-projection.js";
import type { ViewModel } from "./selectors.js";
import type { CommandInputError } from "./useCommandOverlays.js";

interface ScopedPromptAttempt extends LocalPromptAttempt {
  readonly client: OhbabyWebRuntime["client"];
  readonly selectionGeneration: number;
}

function hasReceiptReminder(
  runtime: OhbabyWebRuntime,
  requestId: string,
): boolean {
  const state = runtime.store.getSnapshot();
  return (
    state.recoveredDraft?.clientRequestId === requestId ||
    state.unknownPromptRequests.some(
      (entry) => entry.clientRequestId === requestId,
    )
  );
}

/**
 * Submits prompts and slash commands for the active conversation, and keeps the
 * local attempts shown until the server-side prompt record replaces them.
 */
export function usePromptSubmission(input: {
  readonly runtime: OhbabyWebRuntime;
  readonly view: ViewModel;
  readonly selectedDirectory: string | null;
  readonly draftScopeKey: string;
  readonly commandScopeGeneration: RefObject<number>;
  readonly openOverlayForSlashText: (
    text: string,
  ) => Promise<boolean | "goal-resume-with-arguments">;
  readonly setCommandInputError: (error: CommandInputError | null) => void;
  readonly clearActionError: () => void;
  readonly setActionError: (message: string | null) => void;
  /** Called when sending a prompt or accepting a run-starting command; not for a panel open. */
  readonly onSend: () => void;
  /** Keep the old message in view if the daemon rejects the new prompt. */
  readonly followOnReceipt: boolean;
}): {
  readonly promptProjection: {
    readonly rows: readonly PromptProjectionModel[];
    readonly startupThinkingAt?: string;
  };
  readonly isPromptAdmitting: boolean;
  readonly submitText: (
    text: string,
    clientRequestId?: string,
    reasoning?: UiReasoningConfig,
    /** A draft's model choice, saved on the session its first prompt opens. */
    modelEntryId?: string,
    /** Images the browser read; their bytes go only to the daemon. */
    images?: readonly UiPromptImage[],
  ) => Promise<boolean | "unconfirmed">;
} {
  const {
    runtime,
    view,
    selectedDirectory,
    draftScopeKey,
    commandScopeGeneration,
    openOverlayForSlashText,
    setCommandInputError,
    clearActionError,
    setActionError,
    onSend,
    followOnReceipt,
  } = input;
  const [localPromptAttempts, setLocalPromptAttempts] = useState<
    readonly ScopedPromptAttempt[]
  >([]);
  const client = runtime.client;
  const selectionGeneration = runtime.getSelectionGeneration();
  // Empty drafts share a storage key, but belong to their submitting client
  // and selection. A bound session may change clients while following a move.
  const currentPromptAttempts = useMemo(
    () =>
      localPromptAttempts.filter(
        (attempt) =>
          attempt.selectionGeneration === selectionGeneration &&
          (view.composer.activeSessionId !== undefined ||
            attempt.client === client),
      ),
    [
      client,
      localPromptAttempts,
      selectionGeneration,
      view.composer.activeSessionId,
    ],
  );
  const promptProjection = useMemo(
    () => selectPromptProjection({ attempts: currentPromptAttempts, view }),
    [currentPromptAttempts, view],
  );
  const isPromptAdmitting = currentPromptAttempts.some(
    (attempt) =>
      attempt.userMessageId === undefined &&
      localAttemptSessionMatches(attempt, view.composer.activeSessionId),
  );

  useEffect(() => {
    const keepAttempt = (attempt: ScopedPromptAttempt): boolean =>
      attempt.selectionGeneration === selectionGeneration &&
      (attempt.submittedSessionId !== undefined || attempt.client === client) &&
      shouldKeepPromptAttempt(attempt, view.snapshot);
    // Even a same-state setter can schedule work while SyncLane stream updates
    // are pending. Only enqueue cleanup when this snapshot retires an attempt.
    if (!localPromptAttempts.some((attempt) => !keepAttempt(attempt))) return;
    setLocalPromptAttempts((attempts) => {
      const next = attempts.filter(keepAttempt);
      return next.length === attempts.length ? attempts : next;
    });
  }, [client, localPromptAttempts, selectionGeneration, view.snapshot]);

  const submitSlashCommand = useCallback(
    async (text: string, clientRequestId?: string): Promise<boolean> => {
      const generation = commandScopeGeneration.current;
      const opened = await openOverlayForSlashText(text);
      if (generation !== commandScopeGeneration.current) return false;
      if (opened === true) return true;
      const resumeWithArguments = opened === "goal-resume-with-arguments";
      clearActionError();
      try {
        const completion = await runtime.executeSlashCommand({
          ...(resumeWithArguments ? { allowOverlay: true } : {}),
          ...(view.composer.activeSessionId === undefined
            ? {}
            : { sessionId: view.composer.activeSessionId }),
          text,
          clientRequestId,
        });
        // Status/help results open a modal. Only an accepted prompt or a
        // successful goal resume requests new conversation content.
        if (
          generation === commandScopeGeneration.current &&
          (completion.promptReceipt !== undefined ||
            (resumeWithArguments && completion.status === "completed"))
        ) {
          onSend();
        }
        if (
          resumeWithArguments &&
          completion.status === "failed" &&
          generation === commandScopeGeneration.current
        ) {
          setCommandInputError({
            scopeKey: draftScopeKey,
            clientRequestId,
            message: completion.error.message,
          });
        }
        return completion.status === "completed";
      } catch (error) {
        if (
          generation === commandScopeGeneration.current &&
          (resumeWithArguments ||
            !(
              typeof error === "object" &&
              error !== null &&
              "commandFeedback" in error
            ))
        )
          setCommandInputError({
            scopeKey: draftScopeKey,
            clientRequestId,
            message: error instanceof Error ? error.message : String(error),
          });
        return false;
      }
    },
    [
      clearActionError,
      commandScopeGeneration,
      draftScopeKey,
      onSend,
      openOverlayForSlashText,
      runtime,
      setCommandInputError,
      view.composer.activeSessionId,
    ],
  );

  const submitInput = useCallback(
    async (
      text: string,
      onBinding: (opening: Promise<void>) => void,
      clientRequestId?: string,
      reasoning?: UiReasoningConfig,
      modelEntryId?: string,
      images?: readonly UiPromptImage[],
    ): Promise<boolean> => {
      // A message with images is a prompt; only bare text runs a command.
      if (text.startsWith("/") && !images?.length) {
        return submitSlashCommand(text, clientRequestId);
      }
      if (!followOnReceipt) onSend();
      const requestId = clientRequestId ?? globalThis.crypto.randomUUID();
      const submittedSessionId = view.composer.activeSessionId;
      const submittingClient = runtime.client;
      const submittingSelection = runtime.getSelectionGeneration();
      const isCurrentSubmission = (): boolean =>
        runtime.getSelectionGeneration() === submittingSelection &&
        (submittedSessionId === undefined
          ? runtime.client === submittingClient
          : runtime.store.getSnapshot().sessionSync.scope?.sessionId ===
            submittedSessionId);
      const placement =
        submittedSessionId !== undefined &&
        (hasActiveTurnForSession(view.snapshot, submittedSessionId) ||
          currentPromptAttempts.some(
            (attempt) =>
              attempt.placement === "conversation" &&
              localAttemptSessionMatches(attempt, submittedSessionId),
          ))
          ? "queue"
          : "conversation";
      try {
        clearActionError();
        setLocalPromptAttempts((attempts) => [
          ...attempts.filter(
            (attempt) => attempt.clientRequestId !== requestId,
          ),
          {
            client: submittingClient,
            clientRequestId: requestId,
            createdAt: new Date().toISOString(),
            originSessionId: submittedSessionId ?? null,
            placement,
            selectionGeneration: submittingSelection,
            ...(submittedSessionId === undefined ? {} : { submittedSessionId }),
            ...(images?.length
              ? { imageNames: images.map((image) => image.name) }
              : {}),
            text,
          },
        ]);
        const receipt = await runtime.submitPrompt(text, {
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(images?.length ? { images } : {}),
          ...(modelEntryId === undefined || submittedSessionId !== undefined
            ? {}
            : { modelEntryId }),
          clientRequestId: requestId,
          ...(submittedSessionId === undefined
            ? {}
            : { sessionId: submittedSessionId }),
        });
        if (receipt.steer?.status === "error" && isCurrentSubmission()) {
          setActionError(
            t("session.acceptedQueue", { reason: receipt.steer.error.message }),
          );
        }
        if (receipt.clientRequestId !== requestId) {
          throw new Error(t("session.mismatch"));
        }
        if (followOnReceipt && isCurrentSubmission()) onSend();
        let receiptSelection = submittingSelection;
        // A first prompt opens its new session, unless the user moved to
        // another draft or session meanwhile: that choice wins (B15).
        if (
          submittedSessionId === undefined &&
          isCurrentSubmission() &&
          runtime.store.getSnapshot().sessionSync.scope === null &&
          runtime.getWorkspaceSnapshot().selectedDirectory === selectedDirectory
        ) {
          const opening = runtime.selectSession(receipt.sessionId);
          onBinding(opening);
          // Our own selection keeps the accepted prompt visible while binding
          // completes; a later user selection will still hide it.
          receiptSelection = runtime.getSelectionGeneration();
          void opening.catch((error: unknown) => {
            if (
              runtime.client === submittingClient &&
              runtime.getSelectionGeneration() === receiptSelection
            )
              setActionError(
                t("session.acceptedError", {
                  reason:
                    error instanceof Error ? error.message : String(error),
                }),
              );
          });
        }
        setLocalPromptAttempts((attempts) =>
          attempts.map((attempt) =>
            attempt.clientRequestId === requestId
              ? {
                  ...attempt,
                  selectionGeneration: receiptSelection,
                  submittedSessionId: receipt.sessionId,
                  userMessageId: receipt.userMessageId,
                }
              : attempt,
          ),
        );
        return true;
      } catch (error) {
        setLocalPromptAttempts((attempts) =>
          attempts.filter((attempt) => attempt.clientRequestId !== requestId),
        );
        // A second error would outlive the receipt banner after acceptance.
        if (
          isCurrentSubmission() &&
          (submittedSessionId !== undefined ||
            !hasReceiptReminder(runtime, requestId))
        )
          setActionError(actionErrorText(error));
        return false;
      }
    },
    [
      clearActionError,
      currentPromptAttempts,
      onSend,
      followOnReceipt,
      runtime,
      selectedDirectory,
      setActionError,
      submitSlashCommand,
      view.composer.activeSessionId,
      view.snapshot,
    ],
  );

  // The folders a first message goes out with stay frozen until its session
  // is bound; a failed creation hands the draft back as it was.
  const submitText = useCallback(
    async (
      text: string,
      ...rest: [
        clientRequestId?: string,
        reasoning?: UiReasoningConfig,
        modelEntryId?: string,
        images?: readonly UiPromptImage[],
      ]
    ): Promise<boolean | "unconfirmed"> => {
      if (view.composer.activeSessionId !== undefined)
        return submitInput(text, () => undefined, ...rest);
      const release = runtime.draft.hold();
      const selection = runtime.getSelectionGeneration();
      let binding: Promise<void> | undefined;
      try {
        const sent = await submitInput(
          text,
          (opening) => {
            binding = opening;
          },
          ...rest,
        );
        // Empty drafts share one composer key. Only restore a rejected send
        // to the same draft, never one that may have started a chat.
        const [requestId] = rest;
        if (!sent && requestId) {
          if (
            runtime.getSelectionGeneration() !== selection ||
            hasReceiptReminder(runtime, requestId)
          )
            return "unconfirmed";
        }
        return sent;
      } finally {
        if (binding) void binding.then(release, release);
        else release();
      }
    },
    [runtime, submitInput, view.composer.activeSessionId],
  );

  return { promptProjection, isPromptAdmitting, submitText };
}

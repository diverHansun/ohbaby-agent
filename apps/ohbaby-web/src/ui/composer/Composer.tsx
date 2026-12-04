import type {
  UiBackendClient,
  UiGoal,
  UiPermissionLevel,
  UiPermissionMode,
  UiPromptImage,
  UiPromptSubmission,
  UiReasoningConfig,
  UiSession,
  UiSettingsModel,
  UiUnconsumedSteer,
  UiWebCommandCatalog,
} from "ohbaby-sdk";
import { Paperclip } from "lucide-react";
import type {
  ClipboardEvent,
  KeyboardEvent,
  ReactElement,
  ReactNode,
} from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { IconButton } from "../shared/IconButton.js";
import { PreviewableImageCards } from "../shared/ImageCards.js";
import {
  type DraftImage,
  draftImages,
  PROMPT_IMAGE_ACCEPT,
  PROMPT_IMAGE_TYPES,
  promptImagePayload,
  promptRequestFingerprint,
  attachDraftImages,
  isReadingDraftImages,
  releaseImages,
  removeDraftImage,
  setDraftImages,
  subscribeDraftImages,
} from "./prompt-images.js";
import {
  type ExecuteGoalCommand,
  GoalComposerStrip,
  type GoalPanelIntent,
} from "../commands/GoalControl.js";
import { type StructuredCommandRequest } from "../commands/StructuredCommandOverlay.js";
import { Banner } from "../shared/Banner.js";
import { ComposerControls } from "./ComposerControls.js";
import { ComposerInput } from "./ComposerInput.js";
import { fitComposerTextarea } from "./composerTextarea.js";
import {
  composerDraftKey,
  readSessionValue,
  removeSessionValue,
  type StoredComposerDraft,
  writeSessionValue,
} from "./draft-storage.js";
import { isImeComposing } from "./ime.js";
import { composeSkillText } from "./skill-compose.js";
import {
  placeCaretAtStart,
  shouldRemoveSkillToken,
} from "../shared/SkillTokenField.js";
import { PromptQueue } from "./PromptQueue.js";
import { UnconsumedSteers } from "./UnconsumedSteers.js";
import { useComposerDraft } from "./useComposerDraft.js";
import type { ReasoningState } from "./useReasoning.js";
import { useSlashPalette } from "./useSlashPalette.js";
import { useSteerQueue } from "./useSteerQueue.js";

export type { ComposerPrefill } from "./useComposerDraft.js";

export interface ComposerModel {
  readonly activeRunId?: string;
  readonly activeRunStartedAt?: string;
  readonly activeSessionId?: string;
  readonly canSend: boolean;
  readonly canStop: boolean;
  readonly disabled: boolean;
  readonly isRunning: boolean;
  readonly mode: UiPermissionMode;
  readonly permissionLevel: UiPermissionLevel;
}

const TEXTAREA_FIT = { lineHeight: 24, maxLines: 7 } as const;
const DOUBLE_ESCAPE_MS = 650;

/**
 * The composer: draft, slash palette, queued prompts, goal strip and the card
 * with its control row. State lives in `useComposerDraft`, `useSteerQueue` and
 * `useSlashPalette`; this component wires sending and keyboard handling.
 */
export function Composer(props: {
  readonly client: Pick<
    UiBackendClient,
    | "acquirePromptEditLease"
    | "renewPromptEditLease"
    | "releasePromptEditLease"
    | "editQueuedPrompt"
    | "resubmitRetainedPrompt"
    | "cancelQueuedPrompt"
    | "steerQueuedPrompt"
    | "resendSteerInput"
    | "getCurrentModel"
    | "subscribeEvents"
    | "updateSessionReasoning"
  >;
  readonly compact?: boolean;
  readonly unconsumedSteers?: readonly UiUnconsumedSteer[];
  readonly draftScopeKey: string;
  readonly isPromptAdmitting: boolean;
  readonly onListCommands: () => Promise<UiWebCommandCatalog>;
  readonly onSetPermission: (input: {
    readonly level?: UiPermissionLevel;
    readonly mode?: UiPermissionMode;
  }) => void;
  readonly onStructuredCommand: (request: StructuredCommandRequest) => void;
  readonly onStop: () => void;
  readonly stopLabel?: string;
  readonly onSubmit: (
    text: string,
    clientRequestId?: string,
    reasoning?: UiReasoningConfig,
    /** Images read in this browser; the daemon never sees a client path. */
    images?: readonly UiPromptImage[],
  ) => Promise<boolean>;
  /** A recovered steer was resent and accepted: it is a send like onSubmit. */
  readonly onResendAccepted?: () => void;
  readonly prefill?: import("./useComposerDraft.js").ComposerPrefill | null;
  readonly onEditRevision: (revision: number) => void;
  readonly model: ComposerModel;
  /** The model menu in the control row (D15). */
  readonly modelControl?: (reasoning: ReasoningState) => ReactNode;
  readonly onOpenModelSettings: () => void;
  /** The settings entry the next turn uses; feeds the reasoning control. */
  readonly modelEntry?: UiSettingsModel;
  readonly activeGoal?: UiGoal | null;
  readonly onExecuteGoalCommand?: ExecuteGoalCommand;
  readonly onOpenGoalPanel?: (intent?: GoalPanelIntent) => void;
  readonly activeSession: UiSession | null;
  readonly queuedPrompts: readonly UiPromptSubmission[];
  readonly commandCatalogVersion: string | null;
  readonly connectionKind: string;
  readonly topContent: ReactNode;
  readonly permissionControl: ReactNode;
}): ReactElement {
  const selectedReasoning = useRef<UiReasoningConfig | undefined>(undefined);
  useEffect(() => {
    selectedReasoning.current = undefined;
  }, [props.activeSession?.id, props.client]);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerRef = useRef<HTMLElement | null>(null);
  const composerInputRef = useRef<HTMLDivElement | null>(null);
  const lastEscapeAt = useRef(0);
  const resetSlashRef = useRef<() => void>(() => undefined);

  const state = useComposerDraft({
    client: props.client,
    draftScopeKey: props.draftScopeKey,
    onEditRevision: props.onEditRevision,
    prefill: props.prefill,
    onPrefilled: () => {
      resetSlashRef.current();
      textareaRef.current?.focus();
    },
  });
  const {
    draft,
    draftRef,
    skillName,
    skillNameRef,
    setSkillName,
    queuedEdit,
    isSubmitting,
    pendingRequestId,
    setPendingRequestId,
    setPendingText,
    setDraft,
    persistDraft,
    updateDraft,
    draftScopeGeneration,
    editRevision,
  } = state;
  const queue = useSteerQueue({
    client: props.client,
    draftScopeKey: props.draftScopeKey,
    queuedPrompts: props.queuedPrompts,
    state,
    textareaRef,
  });

  // Images are this tab's memory only, one set per draft scope.
  const scopeKey = props.draftScopeKey;
  const images = useSyncExternalStore(subscribeDraftImages, () =>
    draftImages(scopeKey),
  );
  const readingImages = useSyncExternalStore(subscribeDraftImages, () =>
    isReadingDraftImages(scopeKey),
  );
  const currentScope = useRef<string | null>(scopeKey);
  useLayoutEffect(() => {
    currentScope.current = scopeKey;
    return (): void => {
      currentScope.current = null;
    };
  }, [scopeKey]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [attachError, setAttachError] = useState<string | null>(null);
  useEffect(() => {
    setAttachError(null);
  }, [scopeKey]);
  const attachFiles = useCallback(
    (files: readonly File[]): void => {
      if (!files.length || isReadingDraftImages(scopeKey)) return;
      void attachDraftImages(scopeKey, files).then((error) => {
        if (currentScope.current === scopeKey) setAttachError(error ?? null);
      });
    },
    [scopeKey],
  );
  const onPaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>): void => {
      const files = Array.from(event.clipboardData.files).filter((file) =>
        (PROMPT_IMAGE_TYPES as readonly string[]).includes(file.type),
      );
      if (files.length === 0) return;
      event.preventDefault();
      attachFiles(files);
    },
    [attachFiles],
  );

  const tokenBudgetIssue = props.modelEntry?.tokenBudgetIssue;
  // A skill token alone is something to send (skill UX frontend 06 §3.1),
  // and so are images alone.
  const hasContent =
    skillName !== null ||
    draft.trim().length > 0 ||
    (queuedEdit ? queuedEdit.hasImages === true : images.length > 0);
  const canSend =
    props.model.canSend &&
    !tokenBudgetIssue &&
    !readingImages &&
    (!queuedEdit?.leaseLost || queuedEdit.retainedSendText !== undefined) &&
    hasContent &&
    !isSubmitting &&
    !props.isPromptAdmitting;
  const showStop =
    props.stopLabel !== undefined ||
    (tokenBudgetIssue !== undefined && props.model.canStop) ||
    (!queuedEdit &&
      ((props.model.isRunning && !hasContent) ||
        (props.model.canStop && (!props.model.canSend || !hasContent))));
  const canUseSlash =
    props.model.canSend &&
    !tokenBudgetIssue &&
    !queuedEdit &&
    !isSubmitting &&
    !props.isPromptAdmitting;
  const slash = useSlashPalette({
    draftState: state,
    canUseSlash,
    disabled: props.model.disabled,
    commandCatalogVersion: props.commandCatalogVersion,
    onListCommands: props.onListCommands,
    onStructuredCommand: props.onStructuredCommand,
    onSubmit: (text) => props.onSubmit(text),
    onSkillSelected: () => {
      placeCaretAtStart(textareaRef.current);
    },
  });
  resetSlashRef.current = slash.reset;

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (textarea) fitComposerTextarea(textarea, TEXTAREA_FIT);
  }, [draft, skillName, props.model.disabled, slash.slashOpen]);

  // The chat composer floats over the stream, and the dock, queue, Goal strip
  // and steer recovery all grow it, so the stream reserves its measured height.
  useLayoutEffect(() => {
    const composer = composerRef.current;
    const content = composer?.closest(".ohb-root-composer")?.parentElement;
    if (props.compact || !composer || !content) return;
    const measure = (): void => {
      content.style.setProperty(
        "--composer-space",
        `${String(composer.getBoundingClientRect().height)}px`,
      );
    };
    measure();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    observer?.observe(composer);
    return (): void => {
      observer?.disconnect();
      content.style.removeProperty("--composer-space");
    };
  }, [props.compact]);

  useEffect(() => {
    const textarea = textareaRef.current;
    const composerInput = composerInputRef.current;
    if (!textarea || !composerInput || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      fitComposerTextarea(textarea, TEXTAREA_FIT);
    });
    observer.observe(composerInput);
    return (): void => {
      observer.disconnect();
    };
  }, []);

  const send = useCallback(() => {
    // State keeps the token and the request apart; they join only here.
    if (isReadingDraftImages(scopeKey)) return;
    const skill = skillName;
    const request = draft.trim();
    const text = composeSkillText(skill, request);
    if (queuedEdit) {
      if (canSend) queue.finishQueuedEdit();
      return;
    }
    const sentImages: readonly DraftImage[] = images;
    if ((!text && sentImages.length === 0) || !canSend) {
      return;
    }
    const scope = props.draftScopeKey;
    const generation = draftScopeGeneration.current;
    const revision = editRevision.current;
    const clientRequestId = pendingRequestId ?? globalThis.crypto.randomUUID();
    // Stored with the request id: text and image ids, never image bytes.
    const fingerprint = promptRequestFingerprint(text, sentImages);
    setPendingRequestId(clientRequestId);
    setPendingText(fingerprint);
    draftRef.current = "";
    setDraft("");
    setSkillName(null);
    setAttachError(null);
    if (sentImages.length > 0) setDraftImages(scope, []);
    persistDraft("", clientRequestId, fingerprint);
    const submission = sentImages.length
      ? props.onSubmit(
          text,
          clientRequestId,
          selectedReasoning.current,
          promptImagePayload(sentImages),
        )
      : props.onSubmit(text, clientRequestId, selectedReasoning.current);
    void submission.then((sent) => {
      // A failed caption and its images return together, only to the original draft.
      const newerImages =
        draftImages(scope).length > 0 || isReadingDraftImages(scope);
      const finishImages = (restore: boolean): void => {
        if (!sentImages.length) return;
        if (restore) setDraftImages(scope, sentImages);
        else releaseImages(sentImages);
      };
      if (generation !== draftScopeGeneration.current) {
        const key = composerDraftKey(props.draftScopeKey);
        const stored = readSessionValue(key) as StoredComposerDraft | null;
        const pending = stored?.clientRequestId === clientRequestId;
        const storedEmpty =
          pending && !stored.text && stored.skill === undefined && !newerImages;
        finishImages(!sent && storedEmpty);
        if (pending) {
          if (
            sentImages.length &&
            currentScope.current === scope &&
            storedEmpty
          ) {
            setPendingRequestId(null);
            setPendingText(null);
            if (!sent) {
              draftRef.current = request;
              setDraft(request);
              setSkillName(skill);
            }
          }
          if (sent && storedEmpty) removeSessionValue(key);
          else
            writeSessionValue(
              key,
              (storedEmpty
                ? { text: request, ...(skill === null ? {} : { skill }) }
                : {
                    text: stored.text,
                    ...(stored.skill === undefined
                      ? {}
                      : { skill: stored.skill }),
                  }) satisfies StoredComposerDraft,
            );
        }
        return;
      }
      setPendingRequestId(null);
      setPendingText(null);
      const empty =
        draftRef.current.length === 0 && skillNameRef.current === null;
      const restore =
        !sent && editRevision.current === revision && empty && !newerImages;
      finishImages(restore);
      if (sent) {
        if (empty) {
          removeSessionValue(composerDraftKey(props.draftScopeKey));
        } else {
          persistDraft(
            draftRef.current,
            undefined,
            undefined,
            skillNameRef.current,
          );
        }
        return;
      }
      // A failed send comes back, token and all, unless the user has
      // started the next message.
      const restored = restore ? request : draftRef.current;
      const restoredSkill = restore ? skill : skillNameRef.current;
      draftRef.current = restored;
      setDraft(restored);
      setSkillName(restoredSkill);
      persistDraft(restored, undefined, undefined, restoredSkill);
    });
  }, [
    canSend,
    draft,
    draftRef,
    draftScopeGeneration,
    editRevision,
    pendingRequestId,
    persistDraft,
    props.draftScopeKey,
    props.onSubmit,
    scopeKey,
    images,
    queue,
    queuedEdit,
    setDraft,
    setPendingRequestId,
    setPendingText,
    setSkillName,
    skillName,
    skillNameRef,
  ]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (isImeComposing(event)) return;
      if (slash.handlePaletteKey(event)) return;
      if (
        skillName !== null &&
        shouldRemoveSkillToken(event, event.currentTarget)
      ) {
        event.preventDefault();
        updateDraft(draft, null);
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        send();
        return;
      }
      if (event.key === "Escape" && queuedEdit) {
        event.preventDefault();
        queue.releaseQueuedEdit();
        return;
      }
      if (event.key === "Tab" && event.shiftKey) {
        event.preventDefault();
        props.onSetPermission({
          mode: props.model.mode === "auto" ? "plan" : "auto",
        });
        return;
      }
      if (event.key === "Escape" && props.model.canStop) {
        const now = Date.now();
        if (now - lastEscapeAt.current < DOUBLE_ESCAPE_MS) {
          props.onStop();
          lastEscapeAt.current = 0;
        } else {
          lastEscapeAt.current = now;
        }
      }
    },
    [draft, props, queue, queuedEdit, send, skillName, slash, updateDraft],
  );

  return (
    <section
      ref={composerRef}
      className={
        props.compact ? "ohb-composer ohb-composer-hero" : "ohb-composer"
      }
    >
      <div className="ohb-composer-content">
        {props.topContent}
        <div className="ohb-steer-recovery">
          <UnconsumedSteers
            inputs={props.unconsumedSteers ?? []}
            disabled={props.model.disabled || tokenBudgetIssue !== undefined}
            scopeKey={props.draftScopeKey}
            resend={async (input) => {
              const generation = draftScopeGeneration.current;
              state.setResendError(null);
              let receipt: Awaited<
                ReturnType<typeof props.client.resendSteerInput>
              >;
              try {
                receipt = await props.client.resendSteerInput(input);
              } catch (caught: unknown) {
                // Kept here, not on the row: SSE may remove the row first.
                if (generation === draftScopeGeneration.current)
                  state.setResendError(
                    caught instanceof Error ? caught.message : String(caught),
                  );
                throw caught;
              }
              // Another session's late receipt must not move this stream.
              if (generation !== draftScopeGeneration.current) return receipt;
              props.onResendAccepted?.();
              if (receipt.steer?.status === "error") {
                state.setResendError(
                  `Accepted in queue · ${receipt.steer.error.message}`,
                );
              }
              return receipt;
            }}
          />
          {state.resendError ? (
            <p
              className="ohb-unsent-steer ohb-resend-error ohb-slash-error"
              role="alert"
              tabIndex={0}
            >
              {state.resendError}
            </p>
          ) : null}
        </div>
        <PromptQueue
          prompts={props.queuedPrompts}
          expanded={state.queueExpanded}
          onToggleExpanded={() => {
            state.setQueueExpanded((expanded) => !expanded);
          }}
          editingPromptId={queuedEdit?.promptId}
          busy={isSubmitting || state.queueAcquirePending}
          disabled={props.model.disabled}
          activeRunId={props.model.activeRunId}
          steer={(input) => props.client.steerQueuedPrompt(input)}
          onEdit={queue.beginQueuedEdit}
          onCancel={queue.cancelQueuedPrompt}
        />
        <GoalComposerStrip
          disabled={
            props.model.disabled ||
            !props.model.canSend ||
            props.isPromptAdmitting ||
            isSubmitting
          }
          goal={props.activeGoal ?? null}
          onExecuteSlashCommand={props.onExecuteGoalCommand}
          onOpenGoalPanel={props.onOpenGoalPanel}
          scopeKey={props.draftScopeKey}
          sessionId={props.model.activeSessionId ?? props.activeSession?.id}
        />
        <Banner
          tone="attention"
          message={
            tokenBudgetIssue ? "Model token limits are incompatible." : null
          }
          actions={[
            { label: "Check settings", onClick: props.onOpenModelSettings },
          ]}
        />
        <ComposerInput
          inputRef={composerInputRef}
          textareaRef={textareaRef}
          planMode={props.model.mode === "plan"}
          compact={props.compact === true}
          draft={draft}
          skillName={skillName}
          ariaLabel={`Message, ${props.model.mode} mode, ${props.model.permissionLevel} permission`}
          placeholder={composerPlaceholder(
            props.connectionKind,
            props.model.isRunning,
            props.activeSession !== null,
          )}
          disabled={props.model.disabled || isSubmitting}
          readOnly={queuedEdit?.retainedSendText !== undefined}
          onChange={(nextDraft) => {
            updateDraft(nextDraft);
            slash.onDraftEdited(nextDraft);
          }}
          onKeyDown={onKeyDown}
          slash={{
            open: slash.slashOpen,
            items: slash.slashItems,
            selectedIndex: slash.slashIndex,
            error: slash.slashError,
            onHover: slash.setSlashIndex,
            onRun: slash.runSlashCommand,
          }}
          queueError={state.queueError}
          queuedEdit={queuedEdit}
          attachError={attachError}
          onPaste={queuedEdit ? undefined : onPaste}
          attachments={
            queuedEdit ? null : (
              <PreviewableImageCards
                className="ohb-composer-images"
                images={images.map((image) => ({
                  key: image.id,
                  name: image.name,
                  url: image.url,
                }))}
                label="Images to send"
                onRemove={(image) => {
                  removeDraftImage(scopeKey, image.key);
                  setAttachError(null);
                }}
              />
            )
          }
          controls={
            <ComposerControls
              client={props.client}
              session={props.activeSession}
              permissionControl={props.permissionControl}
              permission={{
                level: props.model.permissionLevel,
                disabled: props.model.disabled,
                onSet: props.onSetPermission,
              }}
              modelControl={props.modelControl}
              modelEntry={props.modelEntry}
              onReasoningChange={(reasoning) => {
                selectedReasoning.current = reasoning;
              }}
              showStop={showStop}
              stopLabel={props.stopLabel}
              canStop={props.model.canStop}
              onStop={props.onStop}
              canSend={canSend}
              sendLabel={sendLabel(queuedEdit)}
              admitting={props.isPromptAdmitting}
              onSend={send}
              attachControl={
                <>
                  <input
                    ref={fileInputRef}
                    accept={PROMPT_IMAGE_ACCEPT}
                    className="ohb-visually-hidden"
                    hidden
                    multiple
                    onChange={(event) => {
                      const files = Array.from(event.target.files ?? []);
                      // The same file may be picked again after a remove.
                      event.target.value = "";
                      attachFiles(files);
                    }}
                    tabIndex={-1}
                    type="file"
                  />
                  <IconButton
                    className="ohb-attach-button"
                    disabled={
                      readingImages ||
                      queuedEdit !== null ||
                      props.model.disabled ||
                      isSubmitting
                    }
                    label="Attach images"
                    onClick={() => {
                      fileInputRef.current?.click();
                    }}
                  >
                    <Paperclip aria-hidden="true" size={16} />
                  </IconButton>
                </>
              }
            />
          }
        />
      </div>
    </section>
  );
}

function sendLabel(
  queuedEdit: import("./draft-storage.js").QueuedEditState | null,
): string {
  if (!queuedEdit) return "Send message";
  if (queuedEdit.retainedSendText !== undefined) return "Retry retained send";
  return queuedEdit.status === "retained"
    ? "Send retained prompt"
    : "Save queued prompt";
}

function composerPlaceholder(
  connectionKind: string,
  isRunning: boolean,
  inSession: boolean,
): string {
  if (
    ["connecting", "reconnecting", "resyncing", "disconnected"].includes(
      connectionKind,
    )
  ) {
    return "Draft while reconnecting…";
  }
  if (isRunning) return "Steer now or queue a follow-up...";
  return inSession
    ? "Follow up, or type / for commands"
    : "Describe a task, or type / for commands";
}

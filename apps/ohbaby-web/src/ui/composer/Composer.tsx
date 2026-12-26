import { getLocale, useI18n, t } from "../../i18n/index.js";
import { permissionLevelLabel } from "../../api/daemon/status-settings.js";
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
  clipboardImages,
  draftImages,
  PROMPT_IMAGE_ACCEPT,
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
  queuedSendLabel,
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
import { ComposerQueue } from "./ComposerQueue.js";
import { OccupiedStrip } from "./OccupiedStrip.js";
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
  /** Another window runs this chat; only the draft is ours to edit. */
  readonly occupied?: boolean;
  readonly mode: UiPermissionMode | undefined;
  readonly permissionLevel: UiPermissionLevel | undefined;
  readonly permissionUnavailable?: string;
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
  readonly saveReasoning?: UiBackendClient["updateSessionReasoning"];
  readonly compact?: boolean;
  readonly unconsumedSteers?: readonly UiUnconsumedSteer[];
  readonly draftScopeKey: string;
  readonly isPromptAdmitting: boolean;
  readonly onListCommands: () => Promise<UiWebCommandCatalog>;
  readonly onChangeMode: (mode: UiPermissionMode) => void;
  readonly onStructuredCommand: (request: StructuredCommandRequest) => void;
  readonly onStop: () => void;
  readonly stopLabel?: string;
  readonly onSubmit: (
    text: string,
    clientRequestId?: string,
    reasoning?: UiReasoningConfig,
    /** Images read in this browser; the daemon never sees a client path. */
    images?: readonly UiPromptImage[],
  ) => Promise<boolean | "unconfirmed">;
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
  const { t } = useI18n();
  const selectedReasoning = useRef<UiReasoningConfig | undefined>(undefined);
  useEffect(() => {
    selectedReasoning.current = undefined;
  }, [props.activeSession?.id, props.client]);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerRef = useRef<HTMLElement | null>(null);
  const composerInputRef = useRef<HTMLDivElement | null>(null);
  const lastEscapeAt = useRef(0);
  const occupied = props.model.occupied === true;
  const [nudge, setNudge] = useState(0);
  useEffect(() => {
    setNudge(0);
  }, [occupied, props.draftScopeKey]);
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
      const files = clipboardImages(event.clipboardData);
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
      !occupied &&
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
    onSubmit: async (text) => (await props.onSubmit(text)) === true,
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
    void submission.then((outcome) => {
      const rejected = outcome === false;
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
        finishImages(rejected && storedEmpty);
        if (pending) {
          if (
            sentImages.length &&
            currentScope.current === scope &&
            storedEmpty
          ) {
            setPendingRequestId(null);
            setPendingText(null);
            if (rejected) {
              draftRef.current = request;
              setDraft(request);
              setSkillName(skill);
            }
          }
          if (!rejected && storedEmpty) removeSessionValue(key);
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
        rejected && editRevision.current === revision && empty && !newerImages;
      finishImages(restore);
      if (!rejected) {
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
        if (occupied) setNudge((count) => count + 1);
        else send();
        return;
      }
      if (event.key === "Escape" && queuedEdit) {
        event.preventDefault();
        queue.releaseQueuedEdit();
        return;
      }
      if (event.key === "Tab" && event.shiftKey && props.model.mode) {
        event.preventDefault();
        if (occupied) return;
        props.onChangeMode(props.model.mode === "auto" ? "plan" : "auto");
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
    [
      draft,
      occupied,
      props,
      queue,
      queuedEdit,
      send,
      skillName,
      slash,
      updateDraft,
    ],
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
        <ComposerQueue
          state={state}
          queue={queue}
          client={props.client}
          queuedPrompts={props.queuedPrompts}
          unconsumedSteers={props.unconsumedSteers}
          draftScopeKey={props.draftScopeKey}
          activeRunId={props.model.activeRunId}
          disabled={props.model.disabled || !props.model.canSend}
          recoveryDisabled={tokenBudgetIssue !== undefined}
          busy={isSubmitting || props.isPromptAdmitting}
          onResendAccepted={props.onResendAccepted}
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
          message={tokenBudgetIssue ? t("composer.limits") : null}
          actions={[
            {
              label: t("composer.checkSettings"),
              onClick: props.onOpenModelSettings,
            },
          ]}
        />
        <OccupiedStrip occupied={occupied} nudge={nudge} />
        <ComposerInput
          inputRef={composerInputRef}
          textareaRef={textareaRef}
          planMode={props.model.mode === "plan"}
          compact={props.compact === true}
          draft={draft}
          skillName={skillName}
          ariaLabel={
            props.model.mode && props.model.permissionLevel
              ? t("composer.input", {
                  mode:
                    getLocale() === "en"
                      ? props.model.mode
                      : props.model.mode === "plan"
                        ? t("status.plan")
                        : t("status.auto"),
                  permission: permissionLevelLabel(props.model.permissionLevel),
                })
              : t("composer.message")
          }
          placeholder={composerPlaceholder(
            props.connectionKind,
            props.model.isRunning,
            props.activeSession !== null,
            occupied,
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
                label={t("composer.images")}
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
              saveReasoning={props.saveReasoning}
              permissionControl={props.permissionControl}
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
              sendLabel={queuedSendLabel(queuedEdit)}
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
                    label={t("composer.attach")}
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

function composerPlaceholder(
  connectionKind: string,
  isRunning: boolean,
  inSession: boolean,
  occupied: boolean,
): string {
  if (
    ["connecting", "reconnecting", "resyncing", "disconnected"].includes(
      connectionKind,
    )
  ) {
    return t("composer.reconnecting");
  }
  if (occupied) return t("composer.draft");
  if (isRunning) return t("composer.steerOrQueue");
  return inSession ? t("composer.followUp") : t("composer.task");
}

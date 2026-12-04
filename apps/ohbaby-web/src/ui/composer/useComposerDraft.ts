import type { UiBackendClient } from "ohbaby-sdk";
import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  composerDraftKey,
  composerLeaseKey,
  type QueuedEditState,
  readSessionValue,
  removeSessionValue,
  type StoredComposerDraft,
  type StoredQueuedEdit,
  writeSessionValue,
} from "./draft-storage.js";
import { composeSkillText } from "./skill-compose.js";

export interface ComposerPrefill {
  readonly scopeKey: string;
  readonly editRevision: number;
  readonly nonce: number;
  readonly text: string;
  /** Fills a skill token before `text`; absent, the token is cleared. */
  readonly skill?: string;
}

/** Draft state shared by the composer's send path and the queued-edit lease hook. */
export interface ComposerDraftState {
  readonly draft: string;
  readonly setDraft: (text: string) => void;
  readonly setEditText: (text: string) => void;
  readonly restoreDraftAfterEdit: (original: string) => void;
  readonly draftRef: RefObject<string>;
  /** The skill token before the draft; `draft` is the request after it. */
  readonly skillName: string | null;
  /** Sets the token without counting as an edit (sends and restores). */
  readonly setSkillName: (skill: string | null) => void;
  readonly skillNameRef: RefObject<string | null>;
  readonly pendingRequestId: string | null;
  readonly setPendingRequestId: Dispatch<SetStateAction<string | null>>;
  readonly pendingText: string | null;
  readonly setPendingText: Dispatch<SetStateAction<string | null>>;
  readonly queuedEdit: QueuedEditState | null;
  readonly setQueuedEdit: Dispatch<SetStateAction<QueuedEditState | null>>;
  readonly queuedEditRef: RefObject<QueuedEditState | null>;
  readonly isSubmitting: boolean;
  readonly setIsSubmitting: Dispatch<SetStateAction<boolean>>;
  readonly queueError: string | null;
  readonly setQueueError: Dispatch<SetStateAction<string | null>>;
  readonly resendError: string | null;
  readonly setResendError: Dispatch<SetStateAction<string | null>>;
  readonly leaseActivityVersion: number;
  readonly setLeaseActivityVersion: Dispatch<SetStateAction<number>>;
  readonly queueAcquirePending: boolean;
  readonly setQueueAcquirePending: Dispatch<SetStateAction<boolean>>;
  readonly queueAcquirePendingRef: RefObject<boolean>;
  readonly queueAcquireGenerationRef: RefObject<number>;
  readonly lastLeaseRenewalAt: RefObject<number>;
  readonly queueExpanded: boolean;
  readonly setQueueExpanded: Dispatch<SetStateAction<boolean>>;
  /** Bumped whenever the scope changes, so late async results are dropped. */
  readonly draftScopeGeneration: RefObject<number>;
  /** Bumped on every user edit, so late results never overwrite newer text. */
  readonly editRevision: RefObject<number>;
  readonly persistDraft: (
    text: string,
    requestId?: string,
    requestText?: string,
    skill?: string | null,
  ) => void;
  /** A user edit; `nextSkill` defaults to the current token. */
  readonly updateDraft: (nextDraft: string, nextSkill?: string | null) => void;
}

const noSubscription = (): (() => void) => () => undefined;
const emptyDraft = (): { text: string } => EMPTY_DRAFT;
const EMPTY_DRAFT = { text: "" };

/**
 * Owns the composer draft for one scope: restoring it (and any queued-edit
 * lease) from session storage, persisting edits and applying prefills.
 */
export function useComposerDraft(input: {
  /** Side chat owns its draft across panel unmounts and can append a selection. */
  readonly textStore?: {
    readonly getSnapshot: () => { readonly text: string };
    readonly subscribe: (listener: () => void) => () => void;
    readonly set: (text: string) => void;
  };
  readonly client: Pick<UiBackendClient, "renewPromptEditLease">;
  readonly draftScopeKey: string;
  readonly onEditRevision?: (revision: number) => void;
  readonly prefill?: ComposerPrefill | null;
  readonly onPrefilled?: () => void;
}): ComposerDraftState {
  const { client, draftScopeKey, textStore } = input;
  const [localDraft, setLocalDraft] = useState("");
  const external = useSyncExternalStore(
    textStore?.subscribe ?? noSubscription,
    textStore?.getSnapshot ?? emptyDraft,
  );

  const setDraft = textStore?.set ?? setLocalDraft;
  const [skillName, setSkillNameState] = useState<string | null>(null);
  const skillNameRef = useRef<string | null>(null);
  const setSkillName = useCallback((skill: string | null): void => {
    skillNameRef.current = skill;
    setSkillNameState(skill);
  }, []);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const [pendingText, setPendingText] = useState<string | null>(null);
  const [queuedEdit, setQueuedEdit] = useState<QueuedEditState | null>(null);
  const draft = textStore && !queuedEdit ? external.text : localDraft;
  const restoreDraftAfterEdit = useCallback(
    (original: string): void => {
      if (textStore) removeSessionValue(composerDraftKey(draftScopeKey));
      else setLocalDraft(original);
    },
    [draftScopeKey, textStore],
  );
  const [leaseActivityVersion, setLeaseActivityVersion] = useState(0);
  const [queueAcquirePending, setQueueAcquirePending] = useState(false);
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);
  const draftRef = useRef("");
  const queuedEditRef = useRef(queuedEdit);
  useLayoutEffect(() => {
    draftRef.current = draft;
    queuedEditRef.current = queuedEdit;
  }, [draft, queuedEdit]);
  const draftScopeGeneration = useRef(0);
  const editRevision = useRef(0);
  const consumedPrefillNonce = useRef(0);
  const lastLeaseRenewalAt = useRef(0);
  const queueAcquirePendingRef = useRef(false);
  const queueAcquireGenerationRef = useRef(0);
  const onEditRevisionRef = useRef(input.onEditRevision);
  useLayoutEffect(() => {
    onEditRevisionRef.current = input.onEditRevision;
  }, [input.onEditRevision]);
  const advanceEditRevision = useCallback((): void => {
    editRevision.current += 1;
    onEditRevisionRef.current?.(editRevision.current);
  }, []);
  useLayoutEffect(
    () => (): void => {
      draftScopeGeneration.current += 1;
      queueAcquireGenerationRef.current += 1;
    },
    [],
  );

  useLayoutEffect(() => {
    draftScopeGeneration.current += 1;
    const generation = draftScopeGeneration.current;
    advanceEditRevision();
    setIsSubmitting(false);
    const stored = readSessionValue(
      composerDraftKey(draftScopeKey),
    ) as StoredComposerDraft | null;
    draftRef.current = textStore?.getSnapshot().text ?? stored?.text ?? "";
    setDraft(draftRef.current);
    setSkillName(stored?.skill ?? null);
    setPendingRequestId(stored?.clientRequestId ?? null);
    setPendingText(stored?.pendingText ?? null);
    setQueueExpanded(false);
    queueAcquireGenerationRef.current += 1;
    queueAcquirePendingRef.current = false;
    setQueueAcquirePending(false);
    setQueueError(null);
    setResendError(null);
    setLeaseActivityVersion(0);

    const storedLease = readSessionValue(
      composerLeaseKey(draftScopeKey),
    ) as StoredQueuedEdit | null;
    if (!storedLease) {
      setQueuedEdit(null);
      return;
    }
    if (textStore && !textStore.getSnapshot().text) {
      textStore.set(stored?.text ?? storedLease.originalDraft);
    }
    draftRef.current = storedLease.editText;
    setLocalDraft(storedLease.editText);
    setSkillName(null);
    setQueuedEdit({ ...storedLease, leaseLost: true });
    if (storedLease.retainedSendText !== undefined) {
      setQueueError(
        "Send outcome unknown. Retry the same send to recover its receipt. Esc restores your draft.",
      );
      return;
    }
    void client
      .renewPromptEditLease({
        editLeaseId: storedLease.editLeaseId,
        promptId: storedLease.promptId,
      })
      .then((lease) => {
        const current = queuedEditRef.current;
        if (
          generation !== draftScopeGeneration.current ||
          current?.editLeaseId !== storedLease.editLeaseId
        )
          return;
        setQueuedEdit({
          ...current,
          status: lease.prompt.status === "retained" ? "retained" : "queued",
          expiresAt: lease.expiresAt,
          leaseLost: false,
        });
        lastLeaseRenewalAt.current = Date.now();
        const storedNow = readSessionValue(
          composerLeaseKey(draftScopeKey),
        ) as StoredQueuedEdit | null;
        writeSessionValue(composerLeaseKey(draftScopeKey), {
          ...current,
          editText: draftRef.current,
          expiresAt: lease.expiresAt,
          lastActivityAt: storedNow?.lastActivityAt ?? Date.now(),
        } satisfies StoredQueuedEdit);
      })
      .catch(() => {
        if (
          generation !== draftScopeGeneration.current ||
          queuedEditRef.current?.editLeaseId !== storedLease.editLeaseId
        )
          return;
        setQueuedEdit((current) =>
          current ? { ...current, leaseLost: true } : current,
        );
        setQueueError(
          "Edit lease expired. Your edited text is preserved. Esc restores your draft.",
        );
      });
  }, [
    client,
    draftScopeKey,
    advanceEditRevision,
    setSkillName,
    textStore,
    setDraft,
  ]);

  // Quotes can still change the underlying side draft while a queue mutation
  // is in flight. Save that draft separately from the text frozen for delivery.
  const editLeaseId = queuedEdit?.editLeaseId;
  useLayoutEffect(() => {
    if (!textStore || !editLeaseId) return;
    const saveOriginal = (): void => {
      writeSessionValue(composerDraftKey(draftScopeKey), {
        text: textStore.getSnapshot().text,
      } satisfies StoredComposerDraft);
    };
    saveOriginal();
    return textStore.subscribe(saveOriginal);
  }, [textStore, editLeaseId, draftScopeKey]);

  const persistDraft = useCallback(
    (
      text: string,
      requestId?: string,
      requestText?: string,
      skill?: string | null,
    ): void => {
      if (textStore) return;
      writeSessionValue(composerDraftKey(draftScopeKey), {
        ...(requestId === undefined ? {} : { clientRequestId: requestId }),
        ...(requestText === undefined ? {} : { pendingText: requestText }),
        ...(skill === undefined || skill === null ? {} : { skill }),
        text,
      } satisfies StoredComposerDraft);
    },
    [draftScopeKey, textStore],
  );

  const updateDraft = useCallback(
    (nextDraft: string, nextSkill = skillNameRef.current): void => {
      if (queuedEdit?.retainedSendText !== undefined) return;
      advanceEditRevision();
      draftRef.current = nextDraft;
      if (queuedEdit) setLocalDraft(nextDraft);
      else setDraft(nextDraft);
      setSkillName(nextSkill);
      // Same text under another skill is another request: a new request id.
      const keepPending =
        pendingRequestId !== null &&
        pendingText === composeSkillText(nextSkill, nextDraft.trim());
      if (!keepPending) {
        setPendingRequestId(null);
        setPendingText(null);
      }
      if (!queuedEdit)
        persistDraft(
          nextDraft,
          keepPending ? pendingRequestId : undefined,
          keepPending ? pendingText : undefined,
          nextSkill,
        );
      if (queuedEdit) {
        setLeaseActivityVersion((version) => version + 1);
        writeSessionValue(composerLeaseKey(draftScopeKey), {
          ...queuedEdit,
          editText: nextDraft,
          lastActivityAt: Date.now(),
        } satisfies StoredQueuedEdit);
      }
    },
    [
      advanceEditRevision,
      setDraft,
      pendingRequestId,
      pendingText,
      persistDraft,
      draftScopeKey,
      queuedEdit,
      setSkillName,
    ],
  );

  const onPrefilledRef = useRef(input.onPrefilled);
  useLayoutEffect(() => {
    onPrefilledRef.current = input.onPrefilled;
  }, [input.onPrefilled]);
  useEffect(() => {
    const prefill = input.prefill;
    if (!prefill || prefill.nonce <= consumedPrefillNonce.current) return;
    consumedPrefillNonce.current = prefill.nonce;
    if (
      prefill.scopeKey !== draftScopeKey ||
      prefill.editRevision !== editRevision.current
    )
      return;
    updateDraft(prefill.text, prefill.skill ?? null);
    onPrefilledRef.current?.();
  }, [draftScopeKey, input.prefill, updateDraft]);

  return {
    draft,
    setDraft,
    setEditText: setLocalDraft,
    restoreDraftAfterEdit,
    draftRef,
    skillName,
    setSkillName,
    skillNameRef,
    pendingRequestId,
    setPendingRequestId,
    pendingText,
    setPendingText,
    queuedEdit,
    setQueuedEdit,
    queuedEditRef,
    isSubmitting,
    setIsSubmitting,
    queueError,
    setQueueError,
    resendError,
    setResendError,
    leaseActivityVersion,
    setLeaseActivityVersion,
    queueAcquirePending,
    setQueueAcquirePending,
    queueAcquirePendingRef,
    queueAcquireGenerationRef,
    lastLeaseRenewalAt,
    queueExpanded,
    setQueueExpanded,
    draftScopeGeneration,
    editRevision,
    persistDraft,
    updateDraft,
  };
}

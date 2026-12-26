import { sessionActionErrorText } from "../shared/error-text.js";
import { t } from "../../i18n/index.js";
import {
  isSessionOccupiedError,
  REWIND_FILES_CONFLICT_ERROR_CODE,
  type UiBackendClient,
  type UiPreviewRewindResult,
  type UiRewindSessionResult,
} from "ohbaby-sdk";
import type { ReactNode } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { NoticeStack, type NoticeItem } from "../shared/Notice.js";
import { composeSkillText } from "../composer/skill-compose.js";
import type {
  EditedPrompt,
  EditSendResult,
} from "../conversation/UserMessageEditor.js";
import {
  type RewindFilesChoice,
  RewindFilesDialog,
  remoteRewindNotice,
} from "./RewindFilesDialog.js";

interface DialogState {
  readonly preview: UiPreviewRewindResult;
  readonly notice?: string;
  readonly busy: boolean;
  /** A fresh preview opens a fresh dialog: `Rewind files` starts unchecked. */
  readonly round: number;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * Sending an edited message (rewind files 02 Stage 3 steps 2–4). A read-only
 * preview comes first; turns without file changes rewind and resend at once,
 * others ask in `RewindFilesDialog`. The rewind runs once, always with the
 * edited text. Only `REWIND_FILES_CONFLICT` previews again and asks anew.
 */
export function useRewindEdit(options: {
  readonly client: UiBackendClient;
  readonly sessionId: string | undefined;
  readonly workingDirectory?: string;
  readonly prepareSend: () => Promise<boolean>;
  /** A Send stops this running task first. */
  readonly running: boolean;
  /** The rewind went through; `joint` when files were rewound with it. */
  readonly onRewound: (
    result: UiRewindSessionResult,
    input: EditedPrompt,
    joint: boolean,
  ) => void;
}): {
  readonly send: (
    promptId: string,
    input: EditedPrompt,
    signal: AbortSignal,
  ) => Promise<EditSendResult>;
  readonly dialog: ReactNode;
  readonly sending: boolean;
} {
  const [sendingSession, setSendingSession] = useState<string>();
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [remote, setRemote] = useState<NoticeItem | null>(null);
  const dismiss = useCallback(() => {
    setRemote(null);
  }, []);
  const latest = useRef(options);
  useLayoutEffect(() => {
    latest.current = options;
  });
  const answer = useRef<((choice: RewindFilesChoice | null) => void) | null>(
    null,
  );
  const tickets = useRef(0);
  // Another chat cancels a question still open for this one.
  useEffect(
    () => (): void => {
      answer.current?.(null);
      setRemote(null);
    },
    [options.sessionId],
  );

  const send = useCallback(
    async (
      promptId: string,
      input: EditedPrompt,
      signal: AbortSignal,
    ): Promise<EditSendResult> => {
      const { client, sessionId, prepareSend } = latest.current;
      if (sessionId === undefined) return { status: "cancelled" };
      const ticket = ++tickets.current;
      setSendingSession(sessionId);
      setRemote(null);
      // A newer edit or another chat supersedes this one.
      const superseded = (): boolean =>
        tickets.current !== ticket ||
        latest.current.sessionId !== sessionId ||
        latest.current.client !== client;
      // A late answer belongs to a closed editor, another message or chat.
      const stale = (): boolean => signal.aborted || superseded();
      const ask = (
        preview: UiPreviewRewindResult,
        notice: string | undefined,
        round: number,
      ): Promise<RewindFilesChoice | null> =>
        new Promise((resolve) => {
          const settle = (choice: RewindFilesChoice | null): void => {
            signal.removeEventListener("abort", cancel);
            if (answer.current === settle) answer.current = null;
            resolve(choice);
          };
          const cancel = (): void => {
            settle(null);
          };
          signal.addEventListener("abort", cancel, { once: true });
          answer.current = settle;
          setDialog({ preview, notice, busy: false, round });
        });
      const text = composeSkillText(input.skill, input.text);
      let notice: string | undefined;
      try {
        if (!(await prepareSend()) || stale()) return { status: "cancelled" };
        for (let round = 0; ; round += 1) {
          const preview = client.previewRewind
            ? await client.previewRewind({ sessionId, promptId })
            : undefined;
          if (stale()) return { status: "cancelled" };
          let choice: RewindFilesChoice = {};
          if (preview && preview.changedFileCount > 0) {
            const picked = await ask(preview, notice, round);
            if (picked === null || stale()) return { status: "cancelled" };
            choice = picked;
            setDialog((current) => current && { ...current, busy: true });
          } else if (notice !== undefined) {
            // The files that needed asking are gone; a new Send previews again.
            return { status: "failed", error: notice };
          }
          // Recheck availability after the preview or file confirmation.
          if (!(await latest.current.prepareSend()) || stale())
            return { status: "cancelled" };
          const running = latest.current.running;
          try {
            const result = await client.rewindSession({
              sessionId,
              promptId,
              text,
              ...(choice.files && preview
                ? { files: choice.files, planHash: preview.planHash }
                : {}),
            });
            // The rewound session often arrives first and closes the editor;
            // the result still owes the user a resend error and the draft.
            if (!superseded()) {
              if (result.remoteWrites)
                setRemote({
                  id: String(ticket),
                  kind: "info",
                  message: remoteRewindNotice(result.remoteWrites),
                });
              latest.current.onRewound(
                result,
                input,
                choice.files !== undefined,
              );
            }
            return { status: "sent" };
          } catch (error) {
            if (
              choice.files === undefined ||
              errorCode(error) !== REWIND_FILES_CONFLICT_ERROR_CODE
            )
              throw error;
            // The backend stopped the task before it found the change.
            notice = [
              sessionActionErrorText("edit", error),
              ...(running ? [t("session.stopped")] : []),
            ].join(" ");
          }
        }
      } catch (error) {
        return stale()
          ? { status: "cancelled" }
          : {
              status: "failed",
              error: isSessionOccupiedError(error)
                ? t("session.occupied")
                : sessionActionErrorText("edit", error),
            };
      } finally {
        if (tickets.current === ticket) {
          setDialog(null);
          setSendingSession(undefined);
        }
      }
    },
    [],
  );

  return {
    send,
    sending:
      sendingSession !== undefined && sendingSession === options.sessionId,
    dialog: dialog ? (
      <RewindFilesDialog
        key={dialog.round}
        preview={dialog.preview}
        workingDirectory={options.workingDirectory}
        notice={dialog.notice}
        busy={dialog.busy}
        onConfirm={(choice) => {
          answer.current?.(choice);
        }}
        onCancel={() => {
          answer.current?.(null);
        }}
      />
    ) : remote ? (
      <NoticeStack notices={[remote]} onDismiss={dismiss} />
    ) : null,
  };
}

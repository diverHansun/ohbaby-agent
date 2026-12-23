import { sessionActionErrorText } from "../shared/error-text.js";
import { t } from "../../i18n/index.js";
import {
  isSessionOccupiedError,
  REWIND_FILES_CONFLICT_ERROR_CODE,
  REWIND_FILES_FAILED_ERROR_CODE,
  REWIND_UNDO_EXPIRED_ERROR_CODE,
  type UiBackendClient,
} from "ohbaby-sdk";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/** Undo can't go ahead as checked: the icon goes until a check passes again. */
const GONE_CODES: readonly (string | undefined)[] = [
  REWIND_UNDO_EXPIRED_ERROR_CODE,
  REWIND_FILES_CONFLICT_ERROR_CODE,
  REWIND_FILES_FAILED_ERROR_CODE,
];

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * A file differs from what Undo expects. Putting it back brings Undo back, so
 * this is not "can no longer be undone". The backend reports it as a conflict,
 * or as an expired Undo whose message names the files or a backup.
 */
function filesChanged(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === REWIND_FILES_CONFLICT_ERROR_CODE ||
    (code === REWIND_UNDO_EXPIRED_ERROR_CODE &&
      error instanceof Error &&
      /\b(files?|backup)\b/iu.test(error.message))
  );
}

/** One Undo candidate: a session and the rewind revision it can undo. */
function keyOf(input: {
  readonly sessionId: string | undefined;
  readonly revision: number | undefined;
}): string | undefined {
  return input.sessionId === undefined || input.revision === undefined
    ? undefined
    : JSON.stringify([input.sessionId, input.revision]);
}

/**
 * The `Undo revert` icon of the session's last joint rewind (rewind files
 * 02 Stage 3 step 5). It shows only after the read-only check passed. The
 * check runs while the session is idle: when the candidate appears, a run
 * ends, the connection comes back, or the window regains focus. There is no
 * polling and no file watching; a hand edit is noticed on the next of these.
 */
export function useUndoRevert(options: {
  readonly client: UiBackendClient;
  readonly sessionId: string | undefined;
  /** The backend's Undo candidate; gone once the next message is accepted. */
  readonly revision: number | undefined;
  readonly runId: string | undefined;
  readonly running: boolean;
  readonly live: boolean;
  /** The newest prompt: a new one makes a check in flight stale. */
  readonly latestPromptId: string | undefined;
  readonly onNotice: (text: string) => void;
}):
  | {
      readonly runId?: string;
      readonly disabled: boolean;
      readonly busy: boolean;
      readonly onUndo: () => void;
    }
  | undefined {
  const [checked, setChecked] = useState<{
    readonly key: string;
    readonly available: boolean;
  } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const latest = useRef(options);
  useLayoutEffect(() => {
    latest.current = options;
  });
  // Any change that can alter the answer starts a new generation: a check
  // from an older one neither shows the icon nor blocks the next check.
  const generation = useRef(0);
  const inFlight = useRef<number | null>(null);
  const undoTicket = useRef(0);

  const check = useCallback((): void => {
    const current = latest.current;
    const { client, sessionId, revision, latestPromptId } = current;
    const key = keyOf(current);
    if (
      !client.checkUndoRewind ||
      sessionId === undefined ||
      revision === undefined ||
      key === undefined ||
      current.running ||
      !current.live ||
      // Focus and visibility often fire together: one check answers both.
      inFlight.current === generation.current
    )
      return;
    const asked = generation.current;
    inFlight.current = asked;
    const settle = (): boolean => {
      if (inFlight.current === asked) inFlight.current = null;
      const now = latest.current;
      return (
        generation.current === asked &&
        keyOf(now) === key &&
        now.latestPromptId === latestPromptId
      );
    };
    void client.checkUndoRewind({ sessionId, revision }).then(
      ({ available }) => {
        if (settle()) setChecked({ key, available });
      },
      () => {
        // An unanswered check changes nothing; the next trigger asks again.
        settle();
      },
    );
  }, []);

  const key = keyOf(options);
  // Runs before the check below, so that check belongs to the new state.
  useLayoutEffect(() => {
    generation.current += 1;
  }, [key, options.running, options.live, options.latestPromptId]);
  useEffect(() => {
    if (key !== undefined && !options.running && options.live) check();
  }, [key, options.running, options.live, check]);

  useEffect(() => {
    if (key === undefined) return;
    const onFocus = (): void => {
      check();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") check();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return (): void => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [key, check]);

  const onUndo = useCallback((): void => {
    const { client, sessionId, revision } = latest.current;
    const undoKey = keyOf(latest.current);
    if (
      !client.undoRewind ||
      sessionId === undefined ||
      revision === undefined ||
      undoKey === undefined
    )
      return;
    const ticket = ++undoTicket.current;
    generation.current += 1;
    setBusyKey(undoKey);
    const release = (): void => {
      setBusyKey((current) => (current === undoKey ? null : current));
    };
    // A late answer for another chat or candidate says nothing about this one.
    const current = (): boolean =>
      undoTicket.current === ticket && keyOf(latest.current) === undoKey;
    void client.undoRewind({ sessionId, revision }).then(
      () => {
        // The rebuilt session clears the candidate and with it this icon.
        release();
      },
      (error: unknown) => {
        release();
        if (!current()) return;
        generation.current += 1;
        const gone = GONE_CODES.includes(errorCode(error));
        if (gone) setChecked({ key: undoKey, available: false });
        latest.current.onNotice(
          filesChanged(error)
            ? t("session.undoFailed")
            : isSessionOccupiedError(error)
              ? t("session.occupied")
              : sessionActionErrorText("edit", error),
        );
      },
    );
  }, []);

  if (key === undefined || checked?.key !== key || !checked.available)
    return undefined;
  const busy = busyKey === key;
  return {
    ...(options.runId === undefined ? {} : { runId: options.runId }),
    disabled: options.running || busy,
    busy,
    onUndo,
  };
}

import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { UiGlobalSession } from "ohbaby-sdk";

/**
 * Turn end times (epoch ms) this page has reported as seen, by session. The
 * server owns the read mark; this only covers the gap until the list is read
 * again, so a dot does not come back from rows read before the report.
 */
export type SeenReports = ReadonlyMap<string, number>;

/** Unread for every client, not open here and not just reported from here. */
export function isUnread(
  session: Pick<UiGlobalSession, "id" | "lastTurnEndedAt" | "unread">,
  reported: SeenReports,
  activeId: string | null | undefined,
): boolean {
  return (
    session.unread === true &&
    session.id !== activeId &&
    turnEnd(session) > (reported.get(session.id) ?? 0)
  );
}

/**
 * Reports the open chat's replies as seen while it is on screen and this
 * window has focus. A failed report is forgotten and sent again once the list
 * has been re-read or the user comes back to the chat.
 */
export function useSeenReports(input: {
  readonly sessions: readonly UiGlobalSession[];
  readonly activeSessionId: string | null;
  /** Epoch ms the open chat's latest reply ended, from its own runs. */
  readonly activeTurnEndedAt: number | undefined;
  /** Something hides the open chat. */
  readonly covered: boolean;
  readonly report: (sessionId: string, endedAt: string) => Promise<void>;
}): SeenReports {
  const { sessions, activeSessionId, activeTurnEndedAt, covered } = input;
  const focused = useSyncExternalStore(subscribeFocus, pageFocused);
  const latest = useRef<SeenReports>(new Map());
  const [reported, setReported] = useState<SeenReports>(latest.current);
  const record = (sessionId: string, at: number | undefined): void => {
    const next = new Map(latest.current);
    if (at === undefined) next.delete(sessionId);
    else next.set(sessionId, at);
    latest.current = next;
    setReported(next);
  };
  const reportSeen = useEffectEvent((): void => {
    // Focus inside an embedded page changes without an event here.
    if (!activeSessionId || covered || !pageFocused()) return;
    const row = sessions.find((session) => session.id === activeSessionId);
    const listed = row ? turnEnd(row) : 0;
    const at = Math.max(listed, activeTurnEndedAt ?? 0);
    const known = Math.max(
      row && !row.unread ? listed : 0,
      latest.current.get(activeSessionId) ?? 0,
    );
    if (at <= known) return;
    record(activeSessionId, at);
    input.report(activeSessionId, new Date(at).toISOString()).catch(() => {
      if (latest.current.get(activeSessionId) === at)
        record(activeSessionId, undefined);
    });
  });
  // `sessions` is a new array after every refresh, which is what retries.
  useEffect(() => {
    reportSeen();
  }, [sessions, activeSessionId, activeTurnEndedAt, covered, focused]);
  return reported;
}

function turnEnd(session: Pick<UiGlobalSession, "lastTurnEndedAt">): number {
  const ended = Date.parse(session.lastTurnEndedAt ?? "");
  return Number.isFinite(ended) ? ended : 0;
}

function subscribeFocus(listener: () => void): () => void {
  window.addEventListener("focus", listener);
  window.addEventListener("blur", listener);
  document.addEventListener("visibilitychange", listener);
  return () => {
    window.removeEventListener("focus", listener);
    window.removeEventListener("blur", listener);
    document.removeEventListener("visibilitychange", listener);
  };
}

/** A visible window on another screen is not being read; a focused one is. */
function pageFocused(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

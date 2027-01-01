import { latestTurnEnd, type UiPromptSubmission, type UiRun } from "ohbaby-sdk";
import { useEffect, useMemo, useRef } from "react";
import type { TerminalClient } from "../store/snapshot.js";

/**
 * Reports the chat's replies as seen while it is being watched, which clears
 * its unread dot in Web and the desktop app. Each turn end is sent once; a
 * failed report is tried again when the chat is next watched or answers.
 */
export function useSeenReport(input: {
  readonly client: Pick<TerminalClient, "markSessionSeen">;
  readonly sessionId: string | null;
  readonly runs: readonly UiRun[];
  /** Also covers a turn that failed too early to be listed in `runs`. */
  readonly prompts: readonly UiPromptSubmission[];
  /** The conversation is on screen and the terminal has focus. */
  readonly watching: boolean;
}): void {
  const { client, sessionId, runs, prompts, watching } = input;
  const endedAt = useMemo(
    () => latestTurnEnd([...runs, ...prompts], sessionId),
    [runs, prompts, sessionId],
  );
  const reported = useRef(new Map<string, number>());
  useEffect(() => {
    if (!watching || sessionId === null || endedAt === undefined) return;
    const sent = reported.current;
    if (endedAt <= (sent.get(sessionId) ?? 0)) return;
    sent.set(sessionId, endedAt);
    client
      .markSessionSeen?.({
        sessionId,
        endedAt: new Date(endedAt).toISOString(),
      })
      .catch(() => {
        if (sent.get(sessionId) === endedAt) sent.delete(sessionId);
      });
  }, [client, sessionId, endedAt, watching]);
}

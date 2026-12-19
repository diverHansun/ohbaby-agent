import type { UiBackendClient, UiWorkspaceSelection } from "ohbaby-sdk";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import {
  SessionWorkspaces,
  type SessionWorkspacesState,
} from "../../runtime/session-workspaces.js";

const NO_SUBSCRIPTION = (): (() => void) => () => undefined;
const NO_STATE = (): undefined => undefined;

/**
 * Keeps the open chat's folders in step with every other page on the same
 * daemon, whether or not the Files panel is open. One instance per chat: a
 * client replaced to follow a move keeps it, and any save under way.
 */
export function useSessionWorkspaces(input: {
  readonly runtime: OhbabyWebRuntime;
  readonly client: UiBackendClient | null;
  readonly sessionId: string | null;
  /** What the page already knows of the chat's folders. */
  readonly seed: () => UiWorkspaceSelection | undefined;
}): {
  readonly workspaces: SessionWorkspaces | undefined;
  readonly state: SessionWorkspacesState | undefined;
} {
  const { runtime, client, sessionId, seed } = input;
  const workspaces = useMemo(
    () =>
      sessionId === null
        ? undefined
        : new SessionWorkspaces(runtime, sessionId, seed()),
    // The seed is only what the chat opens with.
    [runtime, sessionId],
  );
  const state = useSyncExternalStore(
    workspaces?.subscribe ?? NO_SUBSCRIPTION,
    workspaces?.getSnapshot ?? NO_STATE,
  );

  // Each new connection may have missed a change.
  useEffect(() => {
    if (!workspaces || !client) return;
    const stops = [
      runtime.sessionFiles.subscribe((event) => {
        workspaces.receive(event);
      }),
      client.subscribeEvents((event) => {
        if (event.type === "session.resync-required" && !event.disconnected)
          void workspaces.refresh();
      }),
    ];
    void workspaces.refresh();
    return (): void => {
      for (const stop of stops) stop();
    };
  }, [runtime, client, workspaces]);

  useEffect(() => {
    if (!workspaces) return;
    const refresh = (): void => {
      if (document.visibilityState === "visible") void workspaces.refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return (): void => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [workspaces]);

  return { workspaces, state };
}

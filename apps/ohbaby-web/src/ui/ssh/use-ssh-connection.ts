import { isDaemonRequestError } from "../../api/daemon/http.js";
import { useEffect, useState } from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import type { RemoteDraft } from "../../store/draft.js";
import { panelSelection } from "../../runtime/draft-panels.js";

interface Failure {
  readonly key: string;
  readonly code?: string;
  readonly watchStopped?: boolean;
}

/** A watch only observes the current device. The server owns retry and backoff. */
export function useSshConnection(
  runtime: OhbabyWebRuntime,
  sessionId?: string,
  remote?: RemoteDraft,
  terminalDraftId?: string,
): {
  offline: boolean;
  code?: string;
  failed: (code: string) => void;
  retry: () => Promise<void>;
} {
  const [failure, setFailure] = useState<Failure>();
  const key =
    sessionId ?? (remote && JSON.stringify([remote.draftId, remote.deviceId]));
  const active = failure?.key === key ? failure : undefined;
  const watchStopped = active?.watchStopped;
  useEffect(() => {
    if (!runtime.ssh.available || !key || watchStopped) return;
    const target = sessionId
      ? { sessionId }
      : terminalDraftId
        ? { terminalDraftId }
        : remote?.folders.every((folder) => folder.confirmed)
          ? { draft: panelSelection(remote) }
          : undefined;
    if (!target) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const watch = async (revision?: number): Promise<void> => {
      try {
        const result = await runtime.ssh.request(
          { action: "watch", ...target, revision },
          signal,
        );
        if (signal.aborted || result.kind !== "connection") return;
        if (result.state === "offline")
          setFailure((old) => (old?.key === key && old.code ? old : { key }));
        if (result.state === "unavailable")
          setFailure({ key, code: result.code ?? "FAILED" });
        // An idle or stale watch is never proof that identity verification passed.
        if (result.state === "online")
          setFailure((old) =>
            old?.key === key && !old.code ? undefined : old,
          );
        timer = setTimeout(() => void watch(result.revision), 200);
      } catch (error) {
        if (signal.aborted) return;
        const http = isDaemonRequestError(error) ? error : undefined;
        if (
          http
            ? http.status === 408 || http.status === 429 || http.status >= 500
            : error instanceof TypeError
        ) {
          // Repeat the passive poll, never a login, prompt or terminal command.
          timer = setTimeout(() => void watch(revision), 3000);
          return;
        }
        // Idle drafts renew expired selections on the next panel action.
        // An offline panel needs an actionable error to offer that same path.
        setFailure((old) =>
          old?.key === key
            ? {
                key,
                code: old.code ?? http?.code ?? "FAILED",
                watchStopped: true,
              }
            : old,
        );
      }
    };
    void watch();
    return (): void => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [runtime, sessionId, remote, terminalDraftId, key, watchStopped]);
  return {
    offline: !!active,
    code: active?.code,
    failed: (code): void => {
      if (key) setFailure({ key, code });
    },
    retry: async (): Promise<void> => {
      if (!active?.code) return;
      if (sessionId) {
        await runtime.ssh.request({ action: "watch", retry: true, sessionId });
      } else if (terminalDraftId) {
        await runtime.ssh.request({
          action: "watch",
          retry: true,
          terminalDraftId,
        });
      } else {
        const current = runtime.draft.getSnapshot().remote;
        if (
          !remote ||
          !runtime.withPanelDraft ||
          current?.draftId !== remote.draftId ||
          current.deviceId !== remote.deviceId
        )
          return;
        await runtime.withPanelDraft((draft) =>
          runtime.ssh.request({ action: "watch", draft, retry: true }),
        );
      }
      setFailure((old) => (old === active ? { key: active.key } : old));
    },
  };
}

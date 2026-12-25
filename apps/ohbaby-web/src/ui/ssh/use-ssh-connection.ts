import { isDaemonRequestError } from "../../api/daemon/http.js";
import { useEffect, useState } from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import type { RemoteDraft } from "../../store/draft.js";
import { panelSelection } from "../../runtime/draft-panels.js";

interface Failure {
  readonly key: string;
  readonly code?: string;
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
  const key = sessionId ?? remote?.deviceId;
  useEffect(() => {
    if (!runtime.ssh.available || !key) return;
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
        if (result.state === "offline") setFailure({ key });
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
        if (isDaemonRequestError(error) || !(error instanceof TypeError))
          return;
        timer = setTimeout(() => void watch(revision), 3000);
      }
    };
    void watch();
    return (): void => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [runtime, sessionId, remote, terminalDraftId, key]);
  const active = failure?.key === key ? failure : undefined;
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
      } else if (
        remote &&
        runtime.draft.getSnapshot().remote?.deviceId === remote.deviceId
      ) {
        await runtime.withPanelDraft?.((draft) =>
          runtime.ssh.request({ action: "watch", draft, retry: true }),
        );
      }
      setFailure((old) => (old === active ? { key: active.key } : old));
    },
  };
}

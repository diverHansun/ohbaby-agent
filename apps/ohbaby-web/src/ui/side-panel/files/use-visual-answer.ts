import { useEffect, useLayoutEffect, useRef } from "react";
import { t } from "../../../i18n/index.js";
import type { ViewModel } from "../../session/selectors.js";
import { visibleConversationMessages } from "../../conversation/ConversationStream.js";
import { projectRunProcesses } from "../../conversation/run-process.js";
import { messageBodyText } from "../../conversation/message-text.js";
import type { SidePanelControls } from "../use-side-panel.js";
import { answerVisualLinks, sessionVisualTarget } from "./visual-links.js";
import type { FilesStore } from "./files-store.js";

/** A terminal run update can precede the final assistant message. */
export function finishedVisualAnswer(
  view: ViewModel,
  runId: string,
): string[] | undefined {
  const { activeSession: session, snapshot } = view;
  if (!session || !snapshot) return;
  const run = snapshot.runs.find(
    (r) => r.id === runId && r.sessionId === session.id,
  );
  if (!run?.endedAt && !run?.outcome) return;
  if (run.outcome && run.outcome !== "succeeded") return [];
  const messages = session.messages.filter((m) => m.runId === runId);
  const turn = projectRunProcesses(
    visibleConversationMessages(messages),
    snapshot.prompts ?? [],
    session.id,
    view.reasoningByMessageId,
    [run],
    messages,
  ).find((p) => p.runId === runId);
  if (!turn) return;
  if (turn.trigger !== "user" || turn.timing.status !== "succeeded") return [];
  const answer = messages.find((m) => m.id === turn.answerId);
  if (answer?.status === "completed")
    return answerVisualLinks(messageBodyText(answer));
  return;
}

export function useVisualAnswer(
  view: ViewModel,
  store: FilesStore | undefined,
  panel: SidePanelControls,
  connected: boolean,
  notify: (message: string) => void,
): void {
  const sessionId = view.activeSession?.id;
  const active = view.composer.activeRunId;
  const pending = useRef<string>(undefined);
  const controller = useRef<AbortController>(undefined);
  const last = useRef<{ path: string; text: string }>(undefined);
  const { canStageFile, stageFile, cancelStaged } = panel;
  const { open, activeTabId, tabs } = panel.state;
  const selected = tabs.find((t) => t.id === activeTabId);
  const file = selected?.kind === "files" ? selected.state.preview : undefined;
  const current =
    store?.rootSessionId === sessionId && connected ? store : undefined;

  useLayoutEffect(() => {
    pending.current = undefined;
    last.current = undefined;
    return (): void => {
      controller.current?.abort();
      cancelStaged();
    };
  }, [current, sessionId, cancelStaged]);
  // A selection made while the file was in flight always wins.
  useLayoutEffect(
    () => (): void => {
      controller.current?.abort();
    },
    [open, activeTabId, file?.path, file?.root],
  );
  useLayoutEffect(() => {
    if (!current) return;
    if (!active) return;
    current.setVisualWriteActive(true);
    return (): void => {
      current.setVisualWriteActive(false);
    };
  }, [current, active]);
  useEffect(() => {
    if (!current) return;
    if (active) {
      if (pending.current !== active) {
        controller.current?.abort();
        cancelStaged();
        pending.current = active;
      }
      return;
    }
    const id = pending.current;
    if (!id) return;
    const links = finishedVisualAnswer(view, id);
    if (!links) return;
    pending.current = undefined;
    const succeeded =
      view.snapshot?.runs.some(
        (r) => r.id === id && r.outcome === "succeeded",
      ) === true;
    const refreshed = current.finishVisualWrite(succeeded);
    if (!succeeded && refreshed.size) notify(t("panel.visualInterrupted"));
    if (!links.length || !canStageFile()) return;
    const abort = new AbortController();
    controller.current = abort;
    const { signal } = abort;
    const start = async (): Promise<void> => {
      const scope = await current.sessionFileScope(signal, false);
      if (!scope || abort.signal.aborted) return;
      const target = links
        .map((href) => sessionVisualTarget(href, scope))
        .find(Boolean);
      if (!target) return;
      const { path } = target;
      if (
        open &&
        file?.root === "session" &&
        file.path === path &&
        refreshed.has(path)
      )
        return;
      const candidate = await current.prepareVisual(path, signal);
      if (signal.aborted || current.isDisposed) return;
      if (!candidate) {
        notify(t("panel.fileError"));
        return;
      }
      const { text } = candidate.content;
      if (!open && last.current?.path === path && last.current.text === text)
        return;
      if (open && file?.root === "session" && file.path === path) {
        candidate.accept();
        last.current = { path, text };
        return;
      }
      stageFile({
        path,
        text,
        onSettled(result) {
          if (signal.aborted || current.isDisposed) return;
          if (result.status === "shown" && candidate.accept())
            last.current = { path, text };
          else if (result.status === "failed") notify(result.reason);
        },
      });
    };
    void start().catch(() => {
      if (!signal.aborted && !current.isDisposed) notify(t("panel.fileError"));
    });
  }, [
    current,
    active,
    view,
    canStageFile,
    stageFile,
    cancelStaged,
    notify,
    open,
    file,
  ]);
}

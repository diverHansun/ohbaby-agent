import { t } from "../../../i18n/index.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { TERMINAL_ERROR_CODES, type TerminalInfo } from "ohbaby-sdk";
import { isDaemonRequestError } from "../../../api/daemon/http.js";
import type { DraftPanels } from "../../../runtime/draft-panels.js";
import type { OhbabyWebRuntime } from "../../../runtime/index.js";
import type { TerminalApi } from "../../../api/daemon/terminals.js";
import type { SidePageStates, SidePanelTab } from "../side-pages.js";
import type { SidePanelControls } from "../use-side-panel.js";

type TerminalTab = Extract<SidePanelTab, { kind: "terminal" }>;

/** Asked before closing a terminal that still runs a program (D7). */
export interface TerminalCloseConfirmation {
  readonly tab: TerminalTab;
  readonly process: string;
  readonly remove?: (id: string) => void;
}

/** The terminal's cols and rows before the view measures the panel. */
const INITIAL_SIZE = { cols: 80, rows: 24 } as const;

function sameInfo(left: TerminalInfo, right: TerminalInfo): boolean {
  return (
    left.state === right.state &&
    left.error === right.error &&
    left.title === right.title
  );
}

function createFailure(error: unknown): Error {
  if (isDaemonRequestError(error)) {
    if (error.code === TERMINAL_ERROR_CODES.LIMIT_REACHED)
      return new Error(t("panel.term.limit"));
    if (error.code === TERMINAL_ERROR_CODES.UNAVAILABLE)
      return new Error(t("panel.term.error", { error: error.message }));
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Terminal tabs follow the daemon's terminals (D9, F1b): a load or window
 * focus re-reads the list, adds the missing tabs without moving the panel,
 * and marks tabs whose terminal is gone. Opening and closing go through the
 * server first, so a tab always stands for a real terminal (D1, D7).
 */
export function useTerminalTabs(input: {
  readonly api: TerminalApi;
  readonly clientId?: string | null;
  readonly panel: SidePanelControls;
  readonly directory: () => string | null;
  /** The open chat, whose folder a new terminal starts in. */
  readonly sessionId?: () => string | undefined;
  readonly draft?: DraftPanels;
  readonly withPanelDraft?: OhbabyWebRuntime["withPanelDraft"];
  readonly blocked?: boolean;
  readonly onCreated?: (terminal: TerminalInfo) => void;
  readonly onError: (error: unknown) => void;
}): {
  /** `replaceId` is the New tab it was picked in, if any (D39). */
  readonly createTerminal: (replaceId?: string) => void;
  /** A create is waiting for the server; the launcher tile spins meanwhile. */
  readonly creating: boolean;
  /** `remove` takes the tab away once closed; the panel passes its focus-keeping close. */
  readonly closeTerminal: (
    tab: TerminalTab,
    force?: boolean,
    remove?: (id: string) => void,
  ) => void;
  readonly confirmation: TerminalCloseConfirmation | null;
  readonly dismissConfirmation: () => void;
  readonly markExited: (
    tab: TerminalTab,
    exitCode: number,
    disconnected?: boolean,
  ) => void;
  readonly sync: () => void;
} {
  const { api, onError, draft, clientId } = input;
  const session = input.sessionId?.();
  const draftId = !session ? draft?.snapshot().id : undefined;
  const current = useRef(input);
  current.current = input;
  const { addTabs, updateTabs, closeTab } = input.panel;
  // Patch by terminal id, so a close and an exit arriving together both land.
  const patch = useCallback(
    (
      id: string,
      change: (state: SidePageStates["terminal"]) => SidePageStates["terminal"],
    ): void => {
      updateTabs("terminal", (state) =>
        state.terminal.id === id ? change(state) : state,
      );
    },
    [updateTabs],
  );
  const directory = useRef(input.directory);
  directory.current = input.directory;
  const sessionId = useRef(input.sessionId);
  sessionId.current = input.sessionId;
  const onCreated = useRef(input.onCreated);
  onCreated.current = input.onCreated;
  const [confirmation, setConfirmation] =
    useState<TerminalCloseConfirmation | null>(null);
  // Creates and closes finished during a list read make that read stale.
  const writes = useRef(0);

  const sync = useCallback((): void => {
    if (clientId === null || (draft && !session && !draftId)) return;
    const before = writes.current;
    const reading = session
      ? api.list({ sessionId: session })
      : draftId
        ? api.list({ draftId })
        : api.list();
    void reading.then(
      (terminals) => {
        if (writes.current !== before) return;
        if (
          draftId &&
          !terminals.some((item) => item.state !== "exited") &&
          !current.current.panel.state.tabs.some(
            (tab) =>
              tab.kind === "terminal" && tab.state.terminal.draftId === draftId,
          )
        )
          draft?.released(draftId);
        const byId = new Map(
          terminals.map((terminal) => [terminal.id, terminal]),
        );
        updateTabs("terminal", (state) => {
          // A close in progress owns the tab; the screen stays until it ends.
          if (state.closing) return state;
          const current = byId.get(state.terminal.id);
          if (!current) return state.gone ? state : { ...state, gone: true };
          if (!state.gone && sameInfo(current, state.terminal)) return state;
          return { ...state, terminal: current, gone: false };
        });
        addTabs(
          "terminal",
          [...terminals]
            .filter((terminal) => terminal.state !== "exited")
            .sort((left, right) => left.createdAt - right.createdAt)
            .map((terminal) => ({ terminal })),
          (left, right) => left.terminal.id === right.terminal.id,
        );
      },
      // A failed read proves nothing about the terminals; keep the tabs as they are.
      () => undefined,
    );
  }, [api, addTabs, updateTabs, session, draftId, draft, clientId]);

  useEffect(() => {
    sync();
    window.addEventListener("focus", sync);
    return (): void => {
      writes.current++;
      window.removeEventListener("focus", sync);
    };
  }, [sync]);

  // The ref ignores a second click before the state has rendered.
  const [creating, setCreating] = useState(false);
  const pendingCreate = useRef(false);
  const createTerminal = useCallback(
    (replaceId?: string): void => {
      if (pendingCreate.current || current.current.blocked) return;
      pendingCreate.current = true;
      setCreating(true);
      const id = sessionId.current?.();
      const options = {
        directory: directory.current(),
        sessionId: id,
        ...INITIAL_SIZE,
      };
      const withDraft = current.current.withPanelDraft;
      const creating =
        !id && draft && withDraft
          ? draft.register(() =>
              withDraft((selection) =>
                api.create({
                  ...options,
                  draft: selection,
                  draftId: draft.snapshot().id,
                }),
              ),
            )
          : api.create(options);
      void creating
        .then(
          (terminal) => {
            writes.current += 1;
            if (current.current.panel.addTabs === addTabs)
              onCreated.current?.(terminal);
            // A focus sync may have added this terminal already; select that tab.
            addTabs(
              "terminal",
              [{ terminal }],
              (left, right) => left.terminal.id === right.terminal.id,
              true,
              replaceId,
            );
          },
          (error: unknown) => {
            if (current.current.panel.addTabs === addTabs)
              onError(createFailure(error));
          },
        )
        .finally(() => {
          pendingCreate.current = false;
          setCreating(false);
        });
    },
    [api, addTabs, onError, draft],
  );

  const closeTerminal = useCallback(
    (
      tab: TerminalTab,
      force = false,
      remove: (id: string) => void = closeTab,
    ): void => {
      if (tab.state.closing) return;
      const {
        id,
        draftId: terminalDraftId,
        sessionId: ownerSession,
      } = tab.state.terminal;
      const removed = (): void => {
        writes.current += 1;
        if (
          current.current.panel.closeTab === closeTab &&
          current.current.panel.updateTabs === updateTabs
        )
          remove(tab.id);
        else closeTab(tab.id);
        if (terminalDraftId) {
          void api.list({ draftId: terminalDraftId }).then(
            (remaining) => {
              if (
                !remaining.some(
                  (item) =>
                    item.state !== "exited" ||
                    current.current.panel.state.tabs.some(
                      (opened) =>
                        opened.kind === "terminal" &&
                        opened.state.terminal.id === item.id,
                    ),
                )
              )
                draft?.released(terminalDraftId);
            },
            () => undefined,
          );
        }
      };
      if (tab.state.gone) {
        removed();
        return;
      }
      setConfirmation(null);
      patch(id, (state) => ({ ...state, closing: true }));
      const closing = ownerSession
        ? api.close(id, force, { sessionId: ownerSession })
        : terminalDraftId
          ? api.close(id, force, { draftId: terminalDraftId })
          : api.close(id, force);
      void closing.then(removed, (error: unknown) => {
        if (isDaemonRequestError(error)) {
          if (error.status === 404) {
            removed();
            return;
          }
          if (error.code === TERMINAL_ERROR_CODES.BUSY) {
            patch(id, (state) => ({ ...state, closing: false }));
            if (current.current.panel.updateTabs !== updateTabs) return;
            setConfirmation({
              tab,
              process: error.process ?? t("panel.term.program"),
              remove,
            });
            return;
          }
          if (error.code === TERMINAL_ERROR_CODES.CLOSE_FAILED) {
            patch(id, (state) => ({
              ...state,
              closing: false,
              terminal: {
                ...state.terminal,
                state: "close_failed",
                error: error.message,
              },
            }));
            return;
          }
        }
        patch(id, (state) => ({ ...state, closing: false }));
        onError(error);
      });
    },
    [api, closeTab, onError, patch, draft, updateTabs],
  );

  const markExited = useCallback(
    (tab: TerminalTab, exitCode: number, disconnected?: boolean): void => {
      patch(tab.state.terminal.id, (state) => ({
        ...state,
        exitCode,
        terminal: { ...state.terminal, state: "exited", disconnected },
      }));
    },
    [patch],
  );

  return {
    createTerminal,
    creating,
    closeTerminal,
    confirmation:
      confirmation &&
      input.panel.state.tabs.some((tab) => tab.id === confirmation.tab.id)
        ? confirmation
        : null,
    dismissConfirmation: (): void => {
      setConfirmation(null);
    },
    markExited,
    sync,
  };
}

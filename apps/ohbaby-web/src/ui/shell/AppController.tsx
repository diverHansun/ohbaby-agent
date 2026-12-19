import { sessionActionErrorText, type UiWorkspaceSelection } from "ohbaby-sdk";
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import type { WorkspaceSaveResult } from "../../runtime/session-workspaces.js";
import { recentWorkspaces } from "../composer/recent-workspaces.js";
import { WorkspacePicker } from "../composer/WorkspacePicker.js";
import { DraftFallback } from "../session/DraftFallback.js";
import { selectViewModel } from "../session/selectors.js";
import type { SearchLocation } from "../session/use-search-location.js";
import { SessionScreen } from "../session/SessionScreen.js";
import { downloadTextFile } from "../shared/download-file.js";
import { readableError, sessionOpenError } from "../shared/error-text.js";
import { type NoticeItem, NoticeStack } from "../shared/Notice.js";
import { ConnectionOverlay } from "./ConnectionOverlay.js";
import type { SubagentReadingCache } from "../session/SubagentConversationBody.js";
import { useSubagentInstances } from "../shared/subagent-instances.js";
import {
  BackgroundTaskOpener,
  useBackgroundTaskProbe,
} from "../shared/background-tasks.js";
import { SidePanel } from "../side-panel/SidePanel.js";
import {
  type SidePageContext,
  SidePanelPage,
} from "../side-panel/SidePanelPage.js";
import { useSidePanel } from "../side-panel/use-side-panel.js";
import type { SidePageKind } from "../side-panel/side-pages.js";
import { useSideChats } from "../side-chat/use-side-chats.js";
import { useTerminalTabs } from "../side-panel/terminal/use-terminal-tabs.js";
import {
  ChatFilesContext,
  FileOpener,
  useFilesPanel,
} from "../side-panel/files/use-files-panel.js";
import { ConfirmDialog } from "../shared/ConfirmDialog.js";
import { Sidebar } from "../sidebar/Sidebar.js";
import { latestTurnEnd } from "../sidebar/session-seen.js";
import type {
  SessionActivity,
  SidebarSessionItem,
} from "../../store/sidebar-groups.js";
import type { SessionExportFormat } from "../sidebar/SessionMenu.js";
import { SettingsDialog } from "../settings/SettingsDialog.js";
import { useSettingsDialog } from "../settings/useSettingsDialog.js";
import { DirectoryPickerDialog } from "../workspace/directory-picker/DirectoryPickerDialog.js";
import { useSessionWorkspaces } from "../workspace/use-session-workspaces.js";
import { WorkspacesDialog } from "../workspace/WorkspacesDialog.js";
import { AppShell } from "./AppShell.js";
import { MainHeader } from "./MainHeader.js";

const NO_HIDDEN_PAGES: readonly SidePageKind[] = [];
const HIDE_BACKGROUND_TASKS: readonly SidePageKind[] = ["backgroundTasks"];
const MAX_NOTICES = 3;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Connects the runtime to the shell: sidebar, header, main area and the folder
 * picker. Workspace and session-list actions live here; the conversation itself
 * stays in `SessionScreen`. Failures surface as top-right notices.
 */
export function AppController(props: {
  readonly runtime: OhbabyWebRuntime;
}): ReactElement {
  const { runtime } = props;
  // Workspace changes can replace runtime.client; keep the shell subscribed.
  useSyncExternalStore(
    (listener) => runtime.subscribeWorkspaces(listener),
    () => runtime.getWorkspaceSnapshot(),
    () => runtime.getWorkspaceSnapshot(),
  );
  const storeSnapshot = useSyncExternalStore(
    (listener) => runtime.store.subscribe(listener),
    () => runtime.store.getSnapshot(),
    () => runtime.store.getSnapshot(),
  );
  const view = useMemo(() => selectViewModel(storeSnapshot), [storeSnapshot]);
  const client = runtime.client;
  const [searchOpen, setSearchOpen] = useState(false);
  const [location, setLocation] = useState<SearchLocation>();
  const searchTicket = useRef(0);
  const openingSession = useRef<number>(undefined);
  const clearLocation = useCallback(() => {
    setLocation(undefined);
  }, []);
  const openSearch = useCallback(() => {
    setSearchOpen(true);
  }, []);
  const searchSessions = useCallback<OhbabyWebRuntime["searchSessions"]>(
    (input) => runtime.searchSessions(input),
    [runtime],
  );
  const [notices, setNotices] = useState<readonly NoticeItem[]>([]);
  const settingsDialog = useSettingsDialog(runtime.settings);
  const { open: openSettings } = settingsDialog;
  const openModelSettings = useCallback(
    (fromDraft: boolean): void => {
      openSettings({ section: "models", fromDraft });
    },
    [openSettings],
  );
  // Where the folder picker was opened: from the draft it also selects the
  // new workspace; from the sidebar it only registers it (06 §1.1).
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState<
    "draft" | "sidebar" | null
  >(null);
  const [workspaceActionCount, setWorkspaceActionCount] = useState(0);
  const catalog = useSyncExternalStore(
    (listener) => runtime.catalog.subscribe(listener),
    () => runtime.catalog.getSnapshot(),
    () => runtime.catalog.getSnapshot(),
  );
  const draft = useSyncExternalStore(
    (listener) => runtime.draft.subscribe(listener),
    () => runtime.draft.getSnapshot(),
    () => runtime.draft.getSnapshot(),
  );

  const pushError = useCallback((error: unknown): void => {
    const text = readableError(message(error));
    const notice: NoticeItem = {
      id: globalThis.crypto.randomUUID(),
      kind: "error",
      message: text,
    };
    setNotices((current) =>
      current.some((item) => item.kind === notice.kind && item.message === text)
        ? current
        : [...current.slice(1 - MAX_NOTICES), notice],
    );
  }, []);
  const dismissNotice = useCallback((id: string): void => {
    setNotices((current) => current.filter((notice) => notice.id !== id));
  }, []);
  const runAction = useCallback(
    async (action: () => Promise<void>): Promise<boolean> => {
      try {
        await action();
        return true;
      } catch (error) {
        pushError(error);
        return false;
      }
    },
    [pushError],
  );
  const runWorkspaceAction = useCallback(
    async (action: () => Promise<void>): Promise<boolean> => {
      setWorkspaceActionCount((count) => count + 1);
      try {
        return await runAction(action);
      } finally {
        setWorkspaceActionCount((count) => count - 1);
      }
    },
    [runAction],
  );

  useEffect(() => {
    void runtime.refreshCatalog().catch(pushError);
  }, [runtime, pushError]);

  const exportSession = useCallback(
    (session: SidebarSessionItem, format: SessionExportFormat): void => {
      void runAction(async () => {
        try {
          downloadTextFile(
            await runtime.exportSession(
              session.id,
              format,
              session.requestDirectory,
            ),
          );
        } catch (error) {
          if (
            error instanceof Error &&
            "status" in error &&
            error.status === 404 &&
            (!("code" in error) || error.code === undefined)
          ) {
            throw new Error("Export is not supported by this backend.", {
              cause: error,
            });
          }
          throw error;
        }
      });
    },
    [runAction, runtime],
  );

  // Fork switches to the new chat; a refusal says why in a notice (design §4.1).
  const forkSession = useCallback(
    (
      sessionId: string,
      options?: { readonly runId?: string; readonly directory?: string },
    ): Promise<boolean> =>
      runAction(async () => {
        try {
          await runtime.forkSession(sessionId, options);
        } catch (error) {
          throw new Error(sessionActionErrorText("fork", error), {
            cause: error,
          });
        }
      }),
    [runAction, runtime],
  );

  const selectDirectory = useCallback(
    async (directory: string): Promise<void> => {
      if (
        await runWorkspaceAction(async () => {
          const opened = await runtime.openFolder(directory);
          if (directoryPickerOpen === "draft") await runtime.openDraft(opened);
        })
      ) {
        setDirectoryPickerOpen(null);
      }
    },
    [directoryPickerOpen, runWorkspaceAction, runtime],
  );

  // Only the connected instance reports runs and approvals (06 §3.4).
  const activeId = view.activeSession?.id;
  const awaiting = view.pendingPermissions.length > 0;
  const running = view.composer.activeRunId !== undefined;
  const activity = useMemo(
    (): ReadonlyMap<string, SessionActivity> =>
      activeId && (awaiting || running)
        ? new Map([[activeId, awaiting ? "awaiting" : "running"]])
        : new Map(),
    [activeId, awaiting, running],
  );
  // The open chat's own runs say when its reply ended, before the list is
  // re-read, so switching away right after does not light it (unread 02 F4).
  const activeTurnEndedAt = useMemo(
    () => latestTurnEnd(view.snapshot?.runs ?? [], activeId),
    [view.snapshot?.runs, activeId],
  );

  // A past chat has no usage until the daemon estimates it; ask once when the
  // chat opens so the ring shows real numbers without a click. The answer
  // arrives as a context.window.updated event.
  const hasUsage = view.header.contextWindowUsage !== null;
  useEffect(() => {
    if (!activeId || !client || hasUsage) return;
    void client
      .getContextWindowUsage({ sessionId: activeId })
      .catch(() => undefined);
  }, [activeId, client, hasUsage]);

  const backgroundTaskProbe = useBackgroundTaskProbe(client, activeId);
  // An entry line in the chat proves a task exists before the probe hears of
  // it, so opening one shows the page at once (README D1, D7).
  const [tasksRevealedFor, setTasksRevealedFor] = useState<string>();
  const backgroundTasksShown =
    backgroundTaskProbe.hasTasks ||
    (activeId !== undefined && tasksRevealedFor === activeId);
  const sidePanel = useSidePanel(
    activeId,
    backgroundTasksShown ? NO_HIDDEN_PAGES : HIDE_BACKGROUND_TASKS,
  );
  const hasTaskDetail = sidePanel.state.tabs.some(
    (tab) => tab.kind === "backgroundTasks" && tab.state.jobId !== undefined,
  );
  useEffect(() => {
    if (tasksRevealedFor !== activeId || !hasTaskDetail)
      setTasksRevealedFor(undefined);
  }, [activeId, hasTaskDetail, tasksRevealedFor]);
  // Only a panel the user just opened takes focus (see SidePanel focusOnOpen).
  const [panelOpenedByUser, setPanelOpenedByUser] = useState(false);
  // Reading positions in the panel's subagent details; a new chat starts afresh.
  const panelReadingCache = useMemo<SubagentReadingCache>(
    () => new Map(),
    [activeId],
  );
  const subagentInstances = useSubagentInstances(client, activeId);
  const terminalDirectory = useCallback(
    () => runtime.terminalDirectory(),
    [runtime],
  );
  // A side chat reads the main chat's history, so that chat must have begun:
  // a message on screen, or a first prompt already accepted (side chat 00 P17).
  const mainStarted =
    activeId !== undefined &&
    (!view.isEmpty ||
      (view.snapshot?.prompts ?? []).some(
        (prompt) => prompt.sessionId === activeId,
      ));
  const sideChats = useSideChats({
    runtime,
    panel: sidePanel,
    mainSessionId: activeId,
    started: mainStarted,
    onError: pushError,
  });
  const pushText = useCallback(
    (text: string): void => {
      pushError(new Error(text));
    },
    [pushError],
  );
  const filesPanel = useFilesPanel({
    api: runtime.sessionFiles,
    client,
    rootSessionId: activeId,
    panel: sidePanel,
    onError: pushText,
  });
  const filesStore = filesPanel.store;
  const terminalTabs = useTerminalTabs({
    api: runtime.terminals,
    panel: sidePanel,
    directory: terminalDirectory,
    sessionId: () => activeId,
    // The chat's new terminal may have just created its session folder.
    onCreated: () => {
      filesStore?.scratchMayExist();
    },
    onError: pushError,
  });
  const openSideChat = sideChats.open;
  const sideChatAvailable = sideChats.unavailable === undefined;
  useEffect(() => {
    const shortcut = (event: KeyboardEvent): void => {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.key !== ";" ||
        event.altKey ||
        event.shiftKey ||
        event.repeat
      )
        return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      if (sideChatAvailable) openSideChat();
    };
    document.addEventListener("keydown", shortcut);
    return (): void => {
      document.removeEventListener("keydown", shortcut);
    };
  }, [openSideChat, sideChatAvailable]);
  const sidePageContext: SidePageContext = {
    client,
    rootSessionId: activeId,
    subagentReadingCache: panelReadingCache,
    subagentInstances,
    backgroundTaskProbe,
    setTabState: sidePanel.setTabState,
    files: {
      store: filesPanel.store,
      targets: filesPanel.targets,
      onMenuOpen: filesPanel.loadTargets,
      onOpenIn: filesPanel.openIn,
      onCopy: filesPanel.copy,
      onDownload: filesPanel.download,
    },
    terminals: runtime.terminals,
    onTerminalExit: terminalTabs.markExited,
    onTerminalMissing: terminalTabs.sync,
    sideChat: sideChats.connection,
  };
  const { revealPage } = sidePanel;
  const anchorToken = useRef(0);
  // The chat's delegation entries open the instance in the right panel,
  // located at that delegation (improve-4/02 §2.7).
  const openSubagent = useCallback(
    (input: { subagentId: string; executionId: string }): void => {
      anchorToken.current += 1;
      setPanelOpenedByUser(true);
      revealPage("subagents", {
        subagentId: input.subagentId,
        anchor: { executionId: input.executionId, token: anchorToken.current },
      });
    },
    [revealPage],
  );
  const openBackgroundTask = useCallback(
    (jobId: string): void => {
      setTasksRevealedFor(activeId);
      setPanelOpenedByUser(false);
      revealPage("backgroundTasks", { jobId });
    },
    [revealPage, activeId],
  );

  const recentDraftWorkspaces = useMemo(
    () => recentWorkspaces(catalog.workspaces, catalog.sessions),
    [catalog.workspaces, catalog.sessions],
  );
  // The chat this page is in stays the same while its client is replaced to
  // follow a move, so neither the button nor an open dialog falls back to
  // the draft meanwhile.
  const workspaceSessionId =
    activeId ?? (client ? runtime.openSessionId() : null);
  const { workspaces: sessionWorkspaces, state: sessionWorkspacesState } =
    useSessionWorkspaces({
      runtime,
      client,
      sessionId: workspaceSessionId,
      seed: () => {
        const known = [
          catalog.sessions.find((row) => row.id === workspaceSessionId),
          view.activeSession,
        ].find((row) => row?.workspaceDirectory !== undefined);
        return known?.workspaceDirectory === undefined
          ? undefined
          : {
              workspaceDirectory: known.workspaceDirectory,
              additionalWorkspaceDirectories:
                known.additionalWorkspaceDirectories ?? [],
            };
      },
    });
  // The chat (null for the draft) whose folders are being edited. It closes
  // with that chat, e.g. when another page archives it.
  const [editingWorkspacesOf, setEditingWorkspacesOf] = useState<
    string | null | undefined
  >(undefined);
  useEffect(() => {
    setEditingWorkspacesOf((current) =>
      current === workspaceSessionId ? current : undefined,
    );
  }, [workspaceSessionId]);
  const closeWorkspacesDialog = useCallback((): void => {
    setEditingWorkspacesOf(undefined);
  }, []);
  const workspaceSelection = sessionWorkspaces
    ? sessionWorkspacesState?.selection
    : draft;
  const saveWorkspaces = useCallback(
    async (selection: UiWorkspaceSelection): Promise<WorkspaceSaveResult> => {
      if (sessionWorkspaces) return sessionWorkspaces.save(selection);
      try {
        await runtime.saveDraftWorkspaces(selection);
        return { status: "saved" };
      } catch (error) {
        return { status: "failed", error };
      }
    },
    [runtime, sessionWorkspaces],
  );
  const workspaceControl = (
    <WorkspacePicker
      selection={workspaceSelection}
      inSession={sessionWorkspaces !== undefined}
      workspaces={recentDraftWorkspaces}
      disabled={
        sessionWorkspaces === undefined &&
        (workspaceActionCount > 0 || draft.locked)
      }
      onEdit={() => {
        setEditingWorkspacesOf(workspaceSessionId);
      }}
      loadFailed={catalog.workspacesStatus === "error"}
      onChange={(directory) => {
        void runWorkspaceAction(() => runtime.openDraft(directory));
      }}
      onOpenFolder={() => {
        setDirectoryPickerOpen("draft");
      }}
      onRetry={() => {
        void runtime.refreshCatalog();
      }}
    />
  );

  const chatFiles = useMemo(
    () =>
      activeId && filesPanel.store?.rootSessionId === activeId
        ? {
            openTarget: filesPanel.openTarget,
            loadImage: filesPanel.loadImage,
          }
        : undefined,
    [activeId, filesPanel.store, filesPanel.openTarget, filesPanel.loadImage],
  );

  return (
    <BackgroundTaskOpener.Provider
      value={client ? openBackgroundTask : undefined}
    >
      <FileOpener.Provider value={activeId ? filesPanel.openFile : undefined}>
        <ChatFilesContext.Provider value={chatFiles}>
          <AppShell
            onSearch={openSearch}
            renderSidebar={(close, dismissDrawer) => (
              <Sidebar
                serverUrl={runtime.serverUrl}
                searchOpen={searchOpen}
                onSearchOpenChange={setSearchOpen}
                searchSessions={searchSessions}
                catalog={catalog}
                activeSessionId={view.activeSession?.id ?? null}
                activity={activity}
                activeTurnEndedAt={activeTurnEndedAt}
                disabled={view.composer.disabled}
                onCollapse={close}
                onNewChat={(workspaceDirectory) => {
                  dismissDrawer();
                  void runWorkspaceAction(() =>
                    runtime.openDraft(workspaceDirectory),
                  );
                }}
                onSelectSession={(session, search) => {
                  dismissDrawer();
                  const ticket = ++searchTicket.current;
                  const alreadyOpen =
                    search &&
                    openingSession.current === undefined &&
                    session.id === activeId &&
                    storeSnapshot.sessionSync.status === "ready";
                  const opening = alreadyOpen
                    ? undefined
                    : runtime.openSession(session.id, session.requestDirectory);
                  const generation = runtime.getSelectionGeneration();
                  setLocation(
                    search
                      ? {
                          sessionId: session.id,
                          messageId: search.messageId,
                          ticket,
                          selection: generation,
                        }
                      : undefined,
                  );
                  if (!opening) return;
                  openingSession.current = ticket;
                  void opening
                    .catch((error: unknown) => {
                      if (
                        ticket === searchTicket.current &&
                        generation === runtime.getSelectionGeneration()
                      ) {
                        clearLocation();
                        pushError(sessionOpenError(error));
                      }
                    })
                    .finally(() => {
                      if (openingSession.current === ticket)
                        openingSession.current = undefined;
                    });
                }}
                onArchiveSession={(session) =>
                  runAction(() =>
                    runtime.archiveSession(
                      session.id,
                      session.requestDirectory,
                    ),
                  )
                }
                onRenameSession={(session, title) => {
                  void runAction(() =>
                    runtime.renameSession(
                      session.id,
                      title,
                      session.requestDirectory,
                    ),
                  );
                }}
                onExportSession={exportSession}
                onForkSession={(session) => {
                  void forkSession(session.id, {
                    directory: session.requestDirectory,
                  });
                }}
                onMoveSession={(session, directory) =>
                  runAction(() => runtime.moveSession(session.id, directory))
                }
                onHideWorkspace={(directory) => {
                  void runAction(() => runtime.hideWorkspace(directory));
                }}
                onOpenFolder={() => {
                  setDirectoryPickerOpen("sidebar");
                }}
                onRetry={() => {
                  void runtime.refreshCatalog();
                }}
                onOpenSettings={(trigger) => {
                  openSettings({ trigger });
                }}
                onLoadMore={(enough) => runtime.loadMoreSessions(enough)}
              />
            )}
            renderHeader={(sidebarOpen, openSidebar) => (
              <MainHeader
                sidebarOpen={sidebarOpen}
                onOpenSidebar={openSidebar}
                title={view.activeSession?.title}
                header={view.header}
                hasClient={client !== null}
                sessionId={view.activeSession?.id ?? null}
                sidePanelOpen={sidePanel.state.open}
                onOpenSidePanel={() => {
                  setPanelOpenedByUser(true);
                  sidePanel.setOpen(true);
                }}
              />
            )}
            main={
              client ? (
                <SessionScreen
                  location={location}
                  clearLocation={clearLocation}
                  client={client}
                  runtime={runtime}
                  workspaceControl={workspaceControl}
                  onOpenModelSettings={openModelSettings}
                  onError={pushError}
                  subagentInstances={subagentInstances.state}
                  onOpenSubagent={openSubagent}
                  onAskInSideChat={sideChats.quote}
                  onFork={
                    activeId === undefined
                      ? undefined
                      : (runId): Promise<boolean> =>
                          forkSession(activeId, { runId })
                  }
                />
              ) : (
                <DraftFallback
                  workspaceControl={workspaceControl}
                  reason={
                    workspaceActionCount > 0
                      ? "Connecting…"
                      : (storeSnapshot.error ??
                        "The default directory is not available. Choose a workspace to start.")
                  }
                />
              )
            }
            asideExpanded={sidePanel.state.expanded}
            aside={
              sidePanel.state.open ? (
                <SidePanel
                  controls={sidePanel}
                  focusOnOpen={panelOpenedByUser}
                  onNewTerminal={terminalTabs.createTerminal}
                  onCloseTerminal={(tab, remove) => {
                    terminalTabs.closeTerminal(tab, false, remove);
                  }}
                  onNewSideChat={openSideChat}
                  sideChatUnavailable={sideChats.unavailable}
                  onCloseSideChat={sideChats.close}
                  onClosed={() => {
                    setPanelOpenedByUser(false);
                    requestAnimationFrame(() => {
                      document
                        .querySelector<HTMLElement>("[data-side-panel-toggle]")
                        ?.focus();
                    });
                  }}
                  renderPage={(tab) => (
                    <SidePanelPage
                      key={tab.id}
                      tab={tab}
                      context={sidePageContext}
                    />
                  )}
                />
              ) : undefined
            }
            blocking={
              client && storeSnapshot.connectionNotice ? (
                <ConnectionOverlay
                  notice={storeSnapshot.connectionNotice}
                  onReconnect={() => {
                    runtime.reconnectNow();
                  }}
                />
              ) : null
            }
            overlays={
              <>
                <NoticeStack notices={notices} onDismiss={dismissNotice} />
                {terminalTabs.confirmation ? (
                  <ConfirmDialog
                    title="Close terminal?"
                    description={`${terminalTabs.confirmation.process} is still running in this terminal. Closing it ends the program too.`}
                    confirmLabel="Close"
                    danger
                    onConfirm={() => {
                      const pending = terminalTabs.confirmation;
                      if (pending)
                        terminalTabs.closeTerminal(
                          pending.tab,
                          true,
                          pending.remove,
                        );
                    }}
                    onCancel={terminalTabs.dismissConfirmation}
                  />
                ) : null}
                {settingsDialog.state.mounted ? (
                  <SettingsDialog
                    settings={runtime.settings}
                    archive={runtime}
                    state={settingsDialog.state}
                    onClose={settingsDialog.close}
                    onSelectSection={settingsDialog.selectSection}
                    onShowNav={settingsDialog.showNav}
                  />
                ) : null}
                {editingWorkspacesOf === workspaceSessionId &&
                workspaceSelection ? (
                  <WorkspacesDialog
                    key={workspaceSessionId ?? "draft"}
                    selection={workspaceSelection}
                    unavailable={sessionWorkspacesState?.unavailable ?? []}
                    directoryPicker={runtime}
                    onSave={saveWorkspaces}
                    onClose={closeWorkspacesDialog}
                  />
                ) : null}
                {directoryPickerOpen !== null ? (
                  <DirectoryPickerDialog
                    directoryPicker={runtime}
                    onClose={() => {
                      setDirectoryPickerOpen(null);
                    }}
                    onSelect={selectDirectory}
                  />
                ) : null}
              </>
            }
          />
        </ChatFilesContext.Provider>
      </FileOpener.Provider>
    </BackgroundTaskOpener.Provider>
  );
}

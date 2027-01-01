import { useVisualAnswer } from "../side-panel/files/use-visual-answer.js";
import { VisualFrame } from "../shared/VisualFrame.js";
import { latestTurnEnd } from "ohbaby-sdk";
import { sessionActionErrorText } from "../shared/error-text.js";
import { t, useI18n } from "../../i18n/index.js";
import type { UiRemoteWorkspace, UiWorkspaceSelection } from "ohbaby-sdk";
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
import { hasUnknownDraft } from "../../store/draft.js";
import { recentWorkspaces } from "../composer/recent-workspaces.js";
import { WorkspacePicker } from "../composer/WorkspacePicker.js";
import { visibleConversationMessages } from "../conversation/ConversationStream.js";
import { DraftFallback } from "../session/DraftFallback.js";
import { selectViewModel } from "../session/selectors.js";
import type { SearchLocation } from "../session/use-search-location.js";
import {
  SessionScreen,
  type PendingModelSave,
} from "../session/SessionScreen.js";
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
import type {
  SessionActivity,
  SidebarSessionItem,
} from "../../store/sidebar-groups.js";
import type { SessionExportFormat } from "../sidebar/SessionMenu.js";
import { SettingsDialog } from "../settings/SettingsDialog.js";
import { useSettingsDialog } from "../settings/useSettingsDialog.js";
import { DevicePicker } from "../ssh/DevicePicker.js";
import {
  remoteSelection,
  RemoteWorkspacesDialog,
  type RemoteWorkspacesOwner,
} from "../ssh/RemoteWorkspacesDialog.js";
import { RemoteMoveDialog, remoteMove } from "../ssh/RemoteMoveDialog.js";
import {
  latestSshFailure,
  SshAccess,
  useAnsweredCalls,
} from "../ssh/SshAccessPrompt.js";
import {
  actionErrorText,
  sshAddress,
  sshFailureText,
} from "../ssh/ssh-text.js";
import { sameSshAddress } from "../../runtime/draft-panels.js";
import { useSshConnection } from "../ssh/use-ssh-connection.js";
import { SshResumeDialog } from "../ssh/SshResumeDialog.js";
import { useSshDialogs } from "../ssh/use-ssh-dialogs.js";
import { DirectoryPickerDialog } from "../workspace/directory-picker/DirectoryPickerDialog.js";
import { useSessionWorkspaces } from "../workspace/use-session-workspaces.js";
import { WorkspacesDialog } from "../workspace/WorkspacesDialog.js";
import { AppShell } from "./AppShell.js";
import { MainHeader } from "./MainHeader.js";

const NO_HIDDEN_PAGES: readonly SidePageKind[] = [];
const HIDE_BACKGROUND_TASKS: readonly SidePageKind[] = ["backgroundTasks"];
const MAX_NOTICES = 3;

/**
 * Connects the runtime to the shell: sidebar, header, main area and the folder
 * picker. Workspace and session-list actions live here; the conversation itself
 * stays in `SessionScreen`. Failures surface as top-right notices.
 */
export function AppController(props: {
  readonly runtime: OhbabyWebRuntime;
}): ReactElement {
  const { locale } = useI18n();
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
  const view = useMemo(
    () => selectViewModel(storeSnapshot),
    [storeSnapshot, locale],
  );
  const client = runtime.client;
  const [searchOpen, setSearchOpen] = useState(false);
  const [location, setLocation] = useState<SearchLocation>();
  // Navigating between workspaces can unmount SessionScreen while a PATCH
  // is still in flight. Only pending writes need to outlive the screen.
  const [modelSaves] = useState(() => new Map<string, PendingModelSave>());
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
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState(false);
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

  const pushNotice = useCallback(
    (kind: NoticeItem["kind"], message: string): void => {
      const notice: NoticeItem = {
        id: globalThis.crypto.randomUUID(),
        kind,
        message,
      };
      setNotices((current) =>
        current.some((item) => item.kind === kind && item.message === message)
          ? current
          : [...current.slice(1 - MAX_NOTICES), notice],
      );
    },
    [],
  );
  const pushError = useCallback(
    (error: unknown): void => {
      pushNotice("error", readableError(actionErrorText(error)));
    },
    [pushNotice],
  );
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

  // Desktop only, and only in the window that started the new service. The answer
  // comes once, so a repeated effect (StrictMode) must not discard the first.
  useEffect(() => {
    void window.ohbabyDesktop
      ?.takeCleanupNotice?.()
      .then((pending) => {
        if (pending) pushNotice("info", t("shell.cleanupUnconfirmed"));
      })
      .catch(() => undefined);
  }, [pushNotice]);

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
            throw new Error(t("shell.noExport"), {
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
          await runtime.openFolder(directory);
        })
      ) {
        setDirectoryPickerOpen(false);
      }
    },
    [runWorkspaceAction, runtime],
  );

  // The open chat only; the sidebar reads other chats' running state from the
  // global list (06 §3.4).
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
  const requestContextUsage = useCallback((): void => {
    if (!activeId || !client) return;
    void client
      .getContextWindowUsage({ sessionId: activeId })
      .catch(() => undefined);
  }, [activeId, client]);
  useEffect(() => {
    if (!hasUsage) requestContextUsage();
  }, [hasUsage, requestContextUsage]);

  const backgroundTaskProbe = useBackgroundTaskProbe(client, activeId);
  // An entry line in the chat proves a task exists before the probe hears of
  // it, so opening one shows the page at once (README D1, D7).
  const [tasksRevealedFor, setTasksRevealedFor] = useState<string>();
  const backgroundTasksShown =
    backgroundTaskProbe.hasTasks ||
    (activeId !== undefined && tasksRevealedFor === activeId);
  const panelDraft = useSyncExternalStore(
    (listen) =>
      runtime.draftPanels?.subscribe(listen) ?? ((): void => undefined),
    () => runtime.draftPanels?.snapshot(),
    () => undefined,
  );
  const openRowId = activeId ?? (client ? runtime.openSessionId() : null);
  const sidePanel = useSidePanel(
    openRowId ?? undefined,
    backgroundTasksShown ? NO_HIDDEN_PAGES : HIDE_BACKGROUND_TASKS,
    runtime.draftPanels,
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
  // Which device the open chat, or the new one, runs on. The list and the open
  // chat can each be behind; every change raises the access version.
  const sessionRemote = [
    catalog.sessions.find((row) => row.id === openRowId)?.remoteWorkspace,
    view.activeSession?.remoteWorkspace,
  ].reduce(
    (latest, item) =>
      item && item.accessVersion > (latest?.accessVersion ?? -1)
        ? item
        : latest,
    undefined,
  );
  const remoteOwner: RemoteWorkspacesOwner | undefined =
    openRowId !== null
      ? sessionRemote && {
          kind: "session",
          sessionId: openRowId,
          remote: sessionRemote,
        }
      : draft.remote && { kind: "draft", remote: draft.remote };
  const paused = sessionRemote?.disconnected === true;
  const connection = useSshConnection(
    runtime,
    sessionRemote && !paused ? (openRowId ?? undefined) : undefined,
    openRowId === null ? draft.remote : undefined,
    openRowId === null ? panelDraft?.id : undefined,
  );
  const { offline } = connection;
  const unavailable =
    remoteOwner && !runtime.ssh.available
      ? t("shell.remote", { device: remoteOwner.remote.label })
      : offline && !connection.code
        ? t("shell.disconnected")
        : undefined;
  const [restoreDevice, setRestoreDevice] = useState<string>();
  const passwordUnsaved = useCallback((): void => {
    pushError(new Error(t("ssh.passwordUnsaved")));
  }, [pushError]);
  const [panelLogin, setPanelLogin] = useState(0);
  const afterLogin = (): void => {
    setPanelLogin((value) => value + 1);
    if (connection.code) void connection.retry().catch(pushError);
  };
  const sshDialogs = useSshDialogs(
    runtime,
    draft.remote,
    passwordUnsaved,
    afterLogin,
  );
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

  const accessError = (code: string): void => {
    if (remoteOwner && (code === "MISMATCH" || code === "UNVERIFIED")) {
      connection.failed(code);
      pushText(sshFailureText(code));
      return;
    }
    if (!remoteOwner || !/^(SSH_)?PASSWORD_(REQUIRED|REJECTED)$/u.test(code))
      return;
    if (remoteOwner.kind === "draft") {
      const current = runtime.draft.getSnapshot().remote;
      if (
        current &&
        !current.loginNeeded &&
        current.deviceId === remoteOwner.remote.deviceId
      )
        runtime.draft.setRemote({
          ...current,
          loginNeeded: true,
          folders: current.folders.map(({ directory }) => ({ directory })),
        });
    } else {
      sshDialogs.loginToSession(
        remoteOwner.remote.label,
        remoteOwner.sessionId,
        () => {
          if (runtime.openSessionId() === remoteOwner.sessionId) afterLogin();
        },
      );
    }
  };
  const disconnected = (): void => {
    const { code } = connection;
    if (!code) {
      pushText(t("shell.disconnected"));
      return;
    }
    if (/^(SSH_)?PASSWORD_(REQUIRED|REJECTED)$/u.test(code)) {
      accessError(code);
      return;
    }
    pushText(sshFailureText(code));
    void connection.retry().catch(pushError);
  };
  const filesPanel = useFilesPanel({
    api: runtime.sessionFiles,
    client,
    rootSessionId:
      paused || (remoteOwner && !runtime.ssh.available)
        ? undefined
        : (openRowId ??
          (draft.remote || draft.workspaceDirectory ? "draft" : undefined)),
    remote: !!remoteOwner,
    offline,
    onAccessError: accessError,
    foldersKey:
      openRowId === null
        ? JSON.stringify([
            draft.workspaceDirectory,
            draft.additionalWorkspaceDirectories,
            draft.remote?.deviceId,
            draft.remote?.folders.map((folder) => folder.directory),
            panelLogin,
          ])
        : sessionRemote
          ? JSON.stringify([sessionRemote.accessVersion, panelLogin])
          : undefined,
    panel: sidePanel,
    onError: pushText,
  });
  const filesStore = filesPanel.store;
  useVisualAnswer(
    view,
    filesStore,
    sidePanel,
    !offline && storeSnapshot.sessionSync.status === "ready" && !paused,
    pushText,
  );
  // A replacement client is registered before its binding arrives. Do not
  // interpret an unbound list as evidence that a remembered terminal is gone.
  const terminalClientId =
    runtime.draftPanels &&
    storeSnapshot.permissionSync.binding?.rootSessionId !== openRowId
      ? null
      : runtime.terminalClientId;
  const terminalTabs = useTerminalTabs({
    clientId: terminalClientId,
    api: runtime.terminals,
    panel: sidePanel,
    directory: terminalDirectory,
    sessionId: () => openRowId ?? undefined,
    blocked:
      terminalClientId === null ||
      offline ||
      paused ||
      (openRowId === null && (draft.locked || hasUnknownDraft(storeSnapshot))),
    draft: runtime.draftPanels,
    withPanelDraft: runtime.withPanelDraft?.bind(runtime),
    // The chat's new terminal may have just created its session folder.
    onCreated: () => {
      filesStore?.scratchMayExist();
    },
    onError: pushError,
  });
  const sidePageContext: SidePageContext = {
    client,
    rootSessionId: activeId,
    subagentReadingCache: panelReadingCache,
    subagentInstances,
    backgroundTaskProbe,
    setTabState: sidePanel.setTabState,
    files: {
      visualPreview: VisualFrame,
      ...(unavailable && !offline ? { unavailable: unavailable } : {}),
      ...(openRowId === null && !draft.remote && !draft.workspaceDirectory
        ? {
            chooseWorkspace: (): void => {
              setEditingWorkspacesOf(null);
            },
          }
        : {}),
      store: filesPanel.store,
      targets: filesPanel.targets,
      onMenuOpen: remoteOwner ? undefined : filesPanel.loadTargets,
      onOpenIn: remoteOwner ? undefined : filesPanel.openIn,
      onCopy: filesPanel.copy,
      onDownload: filesPanel.download,
      staged: sidePanel.staged,
      preparing: sidePanel.preparing !== undefined,
      onStaged: sidePanel.settleStaged,
    },
    terminals: runtime.terminals,
    terminalClientId,
    offline,
    disconnected,
    onTerminalError: accessError,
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

  // The chat this page is in stays the same while its client is replaced to
  // follow a move, so neither the button nor an open dialog falls back to
  // the draft meanwhile.
  const workspaceSessionId = openRowId;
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
  const workspaceSelection = remoteOwner
    ? remoteSelection(remoteOwner)
    : sessionWorkspaces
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
  const draftBusy =
    workspaceSessionId === null &&
    (workspaceActionCount > 0 ||
      draft.locked ||
      hasUnknownDraft(storeSnapshot));
  const [answeredCalls, answerCall] = useAnsweredCalls();
  const answeredCall =
    openRowId === null ? undefined : answeredCalls[openRowId];
  const restoreAccess = useCallback((): void => {
    if (openRowId === null || !sessionRemote?.disconnected) return;
    const { activeSession } = selectViewModel(runtime.store.getSnapshot());
    const refused =
      activeSession?.id === openRowId
        ? latestSshFailure(visibleConversationMessages(activeSession.messages))
        : undefined;
    void runAction(async () => {
      await runtime.changeRemoteSession({
        action: "restoreAccess",
        sessionId: openRowId,
        accessVersion: sessionRemote.accessVersion,
      });
      if (refused?.sshCode === "DISCONNECTED")
        answerCall(openRowId, refused.callId);
    });
  }, [answerCall, openRowId, runAction, runtime, sessionRemote]);
  const { loginToSession } = sshDialogs;
  const sshAccess = useMemo(
    () =>
      runtime.ssh.available && openRowId !== null && sessionRemote
        ? {
            label: sessionRemote.label,
            disconnected: sessionRemote.disconnected,
            answeredCall,
            resume: restoreAccess,
            login: (callId: string): void => {
              loginToSession(sessionRemote.label, openRowId, () => {
                answerCall(openRowId, callId);
              });
            },
          }
        : undefined,
    [
      runtime,
      openRowId,
      sessionRemote,
      answeredCall,
      answerCall,
      restoreAccess,
      loginToSession,
    ],
  );
  // Any listed SSH chat can move, open or not.
  const remoteOf = (sessionId: string): UiRemoteWorkspace | undefined =>
    sessionId === openRowId
      ? sessionRemote
      : catalog.sessions.find((row) => row.id === sessionId)?.remoteWorkspace;
  const [movingRemote, setMovingRemote] = useState<{
    readonly sessionId: string;
    readonly startDirectory?: string;
  }>();
  const movingWorkspace = movingRemote && remoteOf(movingRemote.sessionId);
  const workspaceControl = (
    <>
      <DevicePicker
        ssh={runtime.ssh}
        device={
          workspaceSessionId === null
            ? { kind: "draft", ...(draft.remote && { remote: draft.remote }) }
            : {
                kind: "session",
                ...(sessionRemote && { remote: sessionRemote }),
              }
        }
        disabled={draftBusy || view.composer.occupied === true}
        onLocal={() => {
          void runWorkspaceAction(() => runtime.useLocalDraft());
        }}
        onConnect={({ label, host, user, port }) => {
          if (
            (panelDraft?.id || terminalTabs.creating) &&
            (!draft.remote ||
              !sameSshAddress(draft.remote.target, { host, user, port }))
          ) {
            pushText(t("panel.term.switchDevice"));
            return;
          }
          sshDialogs.connect(sshAddress({ host: label, port }), {
            host,
            ...(user === undefined ? {} : { user }),
            ...(port === undefined ? {} : { port }),
          });
        }}
        onManage={() => {
          openSettings({ section: "connections" });
        }}
      />
      <WorkspacePicker
        selection={workspaceSelection}
        disabled={
          view.composer.occupied === true ||
          (remoteOwner
            ? !runtime.ssh.available || draftBusy
            : sessionWorkspaces === undefined && draftBusy)
        }
        onEdit={() => {
          setEditingWorkspacesOf(workspaceSessionId);
        }}
      />
    </>
  );

  const chatFiles = useMemo(
    () =>
      activeId && filesPanel.store?.rootSessionId === activeId
        ? {
            openTarget: filesPanel.openTarget,
            ...(remoteOwner ? {} : { loadImage: filesPanel.loadImage }),
          }
        : undefined,
    [
      activeId,
      remoteOwner,
      filesPanel.store,
      filesPanel.openTarget,
      filesPanel.loadImage,
    ],
  );

  return (
    <BackgroundTaskOpener.Provider
      value={client ? openBackgroundTask : undefined}
    >
      <FileOpener.Provider
        value={activeId && !remoteOwner ? filesPanel.openFile : undefined}
      >
        <ChatFilesContext.Provider value={chatFiles}>
          <SshAccess.Provider value={sshAccess}>
            <AppShell
              onSearch={openSearch}
              renderSidebar={(close, dismissDrawer, chatCovered) => (
                <Sidebar
                  serverUrl={runtime.serverUrl}
                  searchOpen={searchOpen}
                  onSearchOpenChange={setSearchOpen}
                  searchSessions={searchSessions}
                  catalog={catalog}
                  activeSessionId={view.activeSession?.id ?? null}
                  activity={activity}
                  activeTurnEndedAt={activeTurnEndedAt}
                  chatCovered={chatCovered}
                  onSessionSeen={(sessionId, endedAt) =>
                    runtime.markSessionSeen(sessionId, endedAt)
                  }
                  disabled={view.composer.disabled}
                  onCollapse={close}
                  onNewChat={(workspaceDirectory) => {
                    dismissDrawer();
                    void runWorkspaceAction(() =>
                      runtime.openDraft(workspaceDirectory),
                    );
                  }}
                  {...(runtime.ssh.available
                    ? {
                        onNewRemoteChat: ({ label, groupId }): void => {
                          dismissDrawer();
                          sshDialogs.connect(label, { groupId });
                        },
                      }
                    : {})}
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
                      : runtime.openSession(
                          session.id,
                          session.requestDirectory,
                        );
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
                  deletion={runtime}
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
                    runAction(async () => {
                      const remote = remoteOf(session.id);
                      if (!remote || directory === null)
                        await runtime.moveSession(session.id, directory);
                      else
                        await runtime.changeRemoteSession(
                          remoteMove(session.id, remote, { directory }),
                        );
                    })
                  }
                  {...(runtime.ssh.available
                    ? {
                        onChooseRemoteFolder: (
                          { id },
                          startDirectory,
                        ): void => {
                          dismissDrawer();
                          setMovingRemote({ sessionId: id, startDirectory });
                        },
                      }
                    : {})}
                  onHideWorkspace={(directory) => {
                    void runAction(() => runtime.hideWorkspace(directory));
                  }}
                  onOpenFolder={() => {
                    setDirectoryPickerOpen(true);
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
                  onRequestContextUsage={requestContextUsage}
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
                    modelSaves={modelSaves}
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
                        ? t("shell.connecting")
                        : (storeSnapshot.error ?? t("shell.noDirectory"))
                    }
                  />
                )
              }
              asideExpanded={sidePanel.state.expanded}
              asidePreparing={sidePanel.preparing !== undefined}
              aside={
                sidePanel.state.open || sidePanel.preparing ? (
                  <SidePanel
                    controls={sidePanel}
                    focusOnOpen={panelOpenedByUser}
                    onNewTerminal={terminalTabs.createTerminal}
                    onCloseTerminal={(tab, remove) => {
                      terminalTabs.closeTerminal(tab, false, remove);
                    }}
                    onNewSideChat={sideChats.open}
                    creating={
                      terminalTabs.creating
                        ? "terminal"
                        : sideChats.opening
                          ? "sideChat"
                          : undefined
                    }
                    sideChatUnavailable={sideChats.unavailable}
                    localUnavailable={unavailable}
                    onRestore={
                      connection.code
                        ? disconnected
                        : paused && openRowId
                          ? (): void => {
                              setRestoreDevice(openRowId);
                            }
                          : undefined
                    }
                    onCloseSideChat={sideChats.close}
                    onClosed={() => {
                      setPanelOpenedByUser(false);
                      requestAnimationFrame(() => {
                        document
                          .querySelector<HTMLElement>(
                            "[data-side-panel-toggle]",
                          )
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
                  {restoreDevice && restoreDevice === openRowId && paused ? (
                    <SshResumeDialog
                      key={restoreDevice}
                      runtime={runtime}
                      sessionId={restoreDevice}
                      remote={sessionRemote}
                      onClose={() => {
                        setRestoreDevice(undefined);
                      }}
                    />
                  ) : null}
                  {terminalTabs.confirmation ? (
                    <ConfirmDialog
                      title={t("shell.closeTerminal")}
                      description={
                        terminalTabs.confirmation.tab.state.terminal.remoteLabel
                          ? t("panel.term.closeRemote")
                          : t("shell.terminal", {
                              process: terminalTabs.confirmation.process,
                            })
                      }
                      confirmLabel={t("common.close")}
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
                      ssh={runtime.ssh}
                      state={settingsDialog.state}
                      onClose={settingsDialog.close}
                      onSelectSection={settingsDialog.selectSection}
                      onShowNav={settingsDialog.showNav}
                    />
                  ) : null}
                  {sshDialogs.dialogs}
                  {movingRemote && movingWorkspace ? (
                    <RemoteMoveDialog
                      onPasswordUnsaved={passwordUnsaved}
                      runtime={runtime}
                      sessionId={movingRemote.sessionId}
                      remote={movingWorkspace}
                      startDirectory={movingRemote.startDirectory}
                      onClose={() => {
                        setMovingRemote(undefined);
                      }}
                    />
                  ) : null}
                  {editingWorkspacesOf === workspaceSessionId && remoteOwner ? (
                    <RemoteWorkspacesDialog
                      onPasswordUnsaved={passwordUnsaved}
                      key={workspaceSessionId ?? "draft"}
                      runtime={runtime}
                      owner={remoteOwner}
                      recentFolders={catalog.remoteGroups
                        .filter(
                          ({ label }) => label === remoteOwner.remote.label,
                        )
                        .map(({ path }) => path)}
                      onClose={closeWorkspacesDialog}
                    />
                  ) : editingWorkspacesOf === workspaceSessionId &&
                    workspaceSelection ? (
                    <WorkspacesDialog
                      key={workspaceSessionId ?? "draft"}
                      selection={workspaceSelection}
                      recentFolders={recentWorkspaces(
                        catalog.workspaces,
                        catalog.sessions,
                      )
                        .filter((workspace) => workspace.available)
                        .map((workspace) => workspace.directory)}
                      unavailable={sessionWorkspacesState?.unavailable ?? []}
                      directoryPicker={runtime}
                      onSave={saveWorkspaces}
                      onClose={closeWorkspacesDialog}
                    />
                  ) : null}
                  {directoryPickerOpen ? (
                    <DirectoryPickerDialog
                      directoryPicker={runtime}
                      onClose={() => {
                        setDirectoryPickerOpen(false);
                      }}
                      onSelect={selectDirectory}
                    />
                  ) : null}
                </>
              }
            />
          </SshAccess.Provider>
        </ChatFilesContext.Provider>
      </FileOpener.Provider>
    </BackgroundTaskOpener.Provider>
  );
}

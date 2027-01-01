import { t } from "../i18n/index.js";
import { DraftPanels, panelSelection, sameSshAddress } from "./draft-panels.js";
import {
  type SubmitPromptOptions,
  globalSessionRequestDirectory,
  parseSlashCommandInput,
  resolveSlashCommand,
  SESSION_RUNNING_ERROR_CODE,
  type UiBackendClient,
  type UiCommandCompletion,
  type UiGlobalSession,
  type UiGlobalSessionPage,
  type UiPromptReceipt,
  type UiSessionExport,
  type UiSessionActiveOwner,
  type UiSessionSearchPage,
  type UiSlashCommandInvocation,
  type UiSshRequest,
  type UiSshResult,
  type UiWebCommandCatalog,
  type UiWorkspaceSelection,
} from "ohbaby-sdk";
import type {
  DirectoryPickerListResponse,
  DirectoryPickerRootsResponse,
  OhbabyBootstrapConfig,
  WorkspaceSnapshot,
} from "../api/daemon/wire.js";
import {
  createDraftStore,
  type DraftStore,
  hasUnknownDraft,
  normalizeSelection,
  type RemoteDraft,
} from "../store/draft.js";
import type { GlobalCatalogStore } from "../store/global-catalog.js";
import { createOhbabyWebStore, type OhbabyWebStore } from "../store/store.js";
import { sessionMovedTarget, waitForSessionReady } from "./session-moved.js";
import type { RestartAutoReloadOptions } from "../api/daemon/client-sync.js";
import { isDaemonRequestError } from "../api/daemon/http.js";
import { SettingsClient } from "../api/daemon/settings-client.js";
import { TerminalClient, type TerminalApi } from "../api/daemon/terminals.js";
import type { SessionFilesApi } from "../api/daemon/session-files.js";
import { GlobalLayer } from "./global-layer.js";
import { InstanceLayer } from "./instance-layer.js";
import { SettingsLayer } from "./settings-layer.js";
import {
  connectSideChat,
  type SideChatConnection,
  type SideChatEntry,
} from "./side-chat.js";

/** A prompt is resent at most twice after `SESSION_MOVED` (three tries in all). */
const MAX_MOVED_RESENDS = 2;
/**
 * Other chats' turns end on other instances, which send this page no events,
 * so the list is re-read while the page is visible (unread dot 02 B2).
 */
export const CATALOG_POLL_INTERVAL_MS = 15_000;
/** Used instead while another chat runs, so its running mark ends promptly. */
export const CATALOG_RUNNING_POLL_INTERVAL_MS = 3_000;

/** SSH management on the host; every call names one operation of the contract. */
export interface SshApi {
  /** False when the host did not let this page manage SSH. */
  readonly available: boolean;
  request(input: UiSshRequest, signal?: AbortSignal): Promise<UiSshResult>;
  /** Tells the host an operation is no longer needed; failures don't matter. */
  release(operationId: string): void;
}

export interface OhbabyWebRuntime {
  readonly serverUrl?: string;
  /** The connected instance client; null while no directory is usable. */
  readonly client: UiBackendClient | null;
  readonly ready: Promise<void>;
  /** Instance state of the open session or draft; reset on every switch. */
  readonly store: OhbabyWebStore;
  /** Workspaces and the global session list; survives switches. */
  readonly catalog: GlobalCatalogStore;
  readonly draft: DraftStore;
  readonly draftPanels?: DraftPanels;
  /** Uses the draft's verified folders without consuming a first-send confirmation. */
  withPanelDraft?<T>(
    open: (draft: UiWorkspaceSelection) => Promise<T>,
  ): Promise<T>;
  /** Settings cache, reads and writes; survives switches like the catalog. */
  readonly settings: SettingsLayer;
  retryPermissions(): void;
  retrySession(): void;
  /** Retries a dropped daemon connection now rather than after the backoff. */
  reconnectNow(): void;
  loadEarlierHistory(): Promise<boolean>;
  retryUnknownPrompts(): Promise<void>;
  forgetUnknownPrompt(clientRequestId: string): void;
  /** Submits to the connected instance, following `SESSION_MOVED` to the new directory. */
  submitPrompt(
    text: string,
    options?: SubmitPromptOptions,
  ): Promise<UiPromptReceipt>;
  abortSession(sessionId: string, runId?: string): Promise<void>;
  /** `directory` defaults to the session's request directory. */
  archiveSession(sessionId: string, directory?: string): Promise<void>;
  /**
   * Shows the new title at once and keeps the row's place; the old row
   * returns if the server refuses. `directory` as for archiving.
   */
  renameSession(
    sessionId: string,
    title: string,
    directory?: string,
  ): Promise<void>;
  moveSession(
    sessionId: string,
    workspaceDirectory: string | null,
  ): Promise<void>;
  /** Replaces a chat's folders; the reply carries the new `fileGeneration`. */
  updateSessionWorkspaces(
    sessionId: string,
    selection: UiWorkspaceSelection,
  ): Promise<UiGlobalSession>;
  /** The chat's saved folders and which of them cannot be used now. */
  sessionOwner(sessionId: string): Promise<UiSessionActiveOwner>;
  /**
   * The chat this page is in, including while it reconnects to follow a move;
   * null for a new-chat draft.
   */
  openSessionId(): string | null;
  /**
   * Saves the new-chat draft's folders. A new primary is registered and
   * connected first; if that fails, the previous selection returns.
   */
  saveDraftWorkspaces(selection: UiWorkspaceSelection): Promise<void>;
  readonly ssh: SshApi;
  /** Moves the new-chat draft to folders the user confirmed on an SSH device. */
  saveRemoteDraft(remote: RemoteDraft, intent?: "new"): Promise<void>;
  /** Back to this computer, with the local folders the draft had before. */
  useLocalDraft(): Promise<void>;
  /**
   * Confirms the SSH draft's folders again within a logged-in operation, after
   * a reload or a long idle dropped the earlier confirmations.
   */
  confirmRemoteDraft(operationId: string): Promise<void>;
  /** Changes an SSH chat's folders or restores a previously paused chat. */
  changeRemoteSession(
    input: Extract<UiSshRequest, { action: "update" | "restoreAccess" }>,
  ): Promise<UiGlobalSession>;
  /** Settings › Archived: one page, most recently archived first. */
  listArchivedSessions(cursor?: string): Promise<UiGlobalSessionPage>;
  /** Puts an archived chat back in the sidebar, in its workspace or Recents. */
  unarchiveSession(sessionId: string): Promise<void>;
  /** Clears a chat's unread dot in every client, up to the turn that ended then. */
  markSessionSeen(sessionId: string, endedAt: string): Promise<void>;
  /** Permanently deletes an archived chat; the server refuses any other. */
  deleteSession(sessionId: string): Promise<void>;
  /**
   * Permanently deletes a chat from the sidebar without archiving it first.
   * The row stays until the server confirms.
   */
  deleteActiveSession(sessionId: string): Promise<void>;
  /** Session files a permanent delete would remove with the chat. */
  archiveImpact(sessionId: string, signal?: AbortSignal): Promise<number>;
  searchSessions(input: {
    query: string;
    /** By update time; newest first unless asked otherwise. */
    order?: "desc" | "asc";
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<UiSessionSearchPage>;
  exportSession(
    sessionId: string,
    format: "html" | "jsonl",
    directory?: string,
  ): Promise<UiSessionExport>;
  /**
   * Opens a new side chat of the open main chat. Its history is a snapshot of
   * that chat up to the last finished turn (side chat 02 §2.1).
   */
  openSideChat(mainSessionId: string): Promise<SideChatEntry>;
  /** The main chat's side chats still open in this daemon, oldest first. */
  listSideChats(mainSessionId: string): Promise<readonly SideChatEntry[]>;
  /** Aborts and deletes a side chat, in the directory it was opened in. */
  closeSideChat(entry: SideChatEntry): Promise<void>;
  /** A separate client bound to the side chat; the caller closes it. */
  connectSideChat(entry: SideChatEntry): SideChatConnection;
  /**
   * Copies a chat up to one answer (`runId`), or up to its latest answer, into
   * a new chat and opens it. The source chat is left as it is.
   */
  forkSession(
    sessionId: string,
    options?: { readonly runId?: string; readonly directory?: string },
  ): Promise<void>;
  /** Creates or reuses an empty session in the connected instance. */
  createSession(): Promise<void>;
  /** A new-chat draft; `null` is No workspace and runs in the default directory. */
  openDraft(workspaceDirectory?: string | null): Promise<void>;
  /** Opens a session at `directory`, or at its request directory when known. */
  openSession(sessionId: string, directory?: string): Promise<void>;
  /** Selects a session in the connected instance, e.g. after a first prompt. */
  selectSession(sessionId: string): Promise<void>;
  /** Changes whenever the user opens a draft or a session; late results compare it. */
  getSelectionGeneration(): number;
  dispose(): Promise<void>;
  executeSlashCommand(input: {
    readonly allowOverlay?: boolean;
    readonly clientRequestId?: string;
    readonly sessionId?: string;
    readonly text: string;
  }): Promise<UiCommandCompletion>;
  /** The daemon's user terminals (right panel). */
  readonly terminals: TerminalApi;
  readonly terminalClientId?: string;
  /** Workspace a new terminal opens in; null opens it in the home directory (D3). */
  terminalDirectory(): string | null;
  /** The open chat's workspace and scratch files (right panel Files page). */
  readonly sessionFiles: SessionFilesApi;
  /** Workspaces plus the connected instance directory. */
  getWorkspaceSnapshot(): WorkspaceSnapshot;
  subscribeWorkspaces(listener: () => void): () => void;
  getDirectoryPickerRoots(): Promise<DirectoryPickerRootsResponse>;
  listDirectoryPicker(directory: string): Promise<DirectoryPickerListResponse>;
  listWebCommands(): Promise<UiWebCommandCatalog>;
  /** Registers a folder as a workspace and returns its directory; it does not switch. */
  openFolder(directory: string): Promise<string>;
  hideWorkspace(directory: string): Promise<void>;
  refreshCatalog(): Promise<void>;
  loadMoreSessions(
    enough: (sessions: readonly UiGlobalSession[]) => boolean,
  ): Promise<void>;
}

function createClientInvocationId(): string {
  return globalThis.crypto.randomUUID();
}

/** A pending move's owner could not be looked up: retry rather than guess. */
class ChatOwnerUnknownError extends Error {
  constructor(cause: unknown) {
    super(t("client.find"), {
      cause,
    });
  }
}

class RunningChatConnectionError extends Error {
  constructor(cause: unknown) {
    super(t("client.connect"), {
      cause,
    });
  }
}

/** Façade over the global layer (workspaces, sessions) and the instance layer (connection). */
class BrowserOhbabyWebRuntime implements OhbabyWebRuntime {
  readonly store = createOhbabyWebStore();
  readonly draft = createDraftStore();
  readonly draftPanels = new DraftPanels(() => this.draft.getSnapshot().remote);
  readonly ready: Promise<void>;
  readonly settings: SettingsLayer;
  readonly terminals: TerminalApi;
  readonly ssh: SshApi;
  readonly sessionFiles: SessionFilesApi = {
    scope: (rootSessionId, signal) =>
      rootSessionId === "draft"
        ? this.withPanelDraft((draft) =>
            this.instance
              .requireClient()
              .getFileScope(rootSessionId, signal, draft),
          )
        : this.instance.requireClient().getFileScope(rootSessionId, signal),
    owner: async (rootSessionId) => {
      const { directory } = this.instance;
      if (rootSessionId === "draft")
        return { here: true, ...normalizeSelection(this.draft.getSnapshot()) };
      const owner = await this.global.activeOwner(rootSessionId);
      return {
        here: servedAt(owner, directory),
        workspaceDirectory: owner.workspaceDirectory,
        additionalWorkspaceDirectories:
          owner.additionalWorkspaceDirectories ?? [],
      };
    },
    list: (request) =>
      request.rootSessionId === "draft"
        ? this.withPanelDraft((draft) =>
            this.instance.requireClient().listFiles({ ...request, draft }),
          )
        : this.instance.requireClient().listFiles(request),
    read: (request) =>
      request.rootSessionId === "draft"
        ? this.withPanelDraft((draft) =>
            this.instance.requireClient().readFile({ ...request, draft }),
          )
        : this.instance.requireClient().readFile(request),
    download: (request) =>
      request.rootSessionId === "draft"
        ? this.withPanelDraft((draft) =>
            this.instance.requireClient().downloadFile({ ...request, draft }),
          )
        : this.instance.requireClient().downloadFile(request),
    watch: (input) => this.instance.requireClient().watchFiles(input),
    open: (request) =>
      request.rootSessionId === "draft"
        ? this.withPanelDraft((draft) =>
            this.instance.requireClient().openFile({ ...request, draft }),
          )
        : this.instance.requireClient().openFile(request),
    openTargets: (signal) =>
      this.instance.requireClient().getOpenTargets(signal),
    subscribe: (handler) =>
      this.instance.requireClient().subscribeFileEvents(handler),
  };
  private readonly global: GlobalLayer;
  private readonly instance: InstanceLayer;
  private workspaceSnapshot: WorkspaceSnapshot = {
    scopes: [],
    selectedDirectory: null,
  };
  private readonly cleanups: (() => void)[] = [];
  private readonly sideChatConnections = new Set<SideChatConnection>();
  /** A bound session missing from the list is refreshed for once, not on every index change. */
  private refreshedForSession: string | null = null;
  /** Titles in flight; the instance index must not put the old one back. */
  private readonly pendingRenames = new Map<
    string,
    { title: string; confirmedTitle: string | undefined; write: Promise<void> }
  >();

  constructor(
    private readonly config: OhbabyBootstrapConfig,
    private readonly fetchImpl: typeof fetch | undefined,
    autoReloadOnRestart?: RestartAutoReloadOptions,
  ) {
    this.global = new GlobalLayer(config, fetchImpl);
    this.terminals = new TerminalClient(
      config,
      fetchImpl,
      () => this.terminalClientId,
    );
    this.ssh = {
      available: config.sshManagementToken !== undefined,
      request: (input, signal): Promise<UiSshResult> =>
        this.global.ssh(input, signal),
      release: (operationId): void => {
        void this.global
          .ssh({ action: "cancel", operationId })
          .catch(() => undefined);
      },
    };
    const hasUnsentSideChatDraft = (): boolean => {
      for (const connection of this.sideChatConnections) {
        if (connection.draft.getSnapshot().text.trim().length > 0) return true;
      }
      return false;
    };
    const restartReload: RestartAutoReloadOptions | undefined =
      autoReloadOnRestart === undefined
        ? undefined
        : {
            ...autoReloadOnRestart,
            canReload: (): boolean =>
              !hasUnsentSideChatDraft() &&
              (autoReloadOnRestart.canReload?.() ?? true),
          };
    this.instance = new InstanceLayer(
      config,
      fetchImpl,
      this.store,
      restartReload,
    );
    this.settings = new SettingsLayer(
      new SettingsClient(config, fetchImpl),
      () => this.settingsDirectory(),
    );
    this.watchCatalogTriggers();
    this.watchCommittedMoves();
    this.watchSettingsEvents();
    this.releaseUnusedOperations();
    this.cleanups.push(
      this.store.subscribe(() => {
        const recovered = this.store.getSnapshot().recoveredDraft;
        if (recovered)
          this.draftPanels.accepted(
            recovered.clientRequestId,
            recovered.sessionId,
          );
      }),
    );
    this.ready = this.initialize();
  }

  get catalog(): GlobalCatalogStore {
    return this.global.catalog;
  }

  get serverUrl(): string {
    return this.config.baseUrl;
  }

  get terminalClientId(): string | undefined {
    return this.instance.client?.clientId;
  }

  get client(): UiBackendClient | null {
    return this.instance.client ?? null;
  }

  retryPermissions(): void {
    this.instance.client?.retryPermissions();
  }
  retrySession(): void {
    this.instance.client?.retrySession();
  }
  reconnectNow(): void {
    this.instance.client?.reconnectNow();
  }
  async loadEarlierHistory(): Promise<boolean> {
    return (await this.instance.client?.loadEarlierHistory()) ?? false;
  }
  async retryUnknownPrompts(): Promise<void> {
    await this.instance.client?.retryUnknownPrompts();
  }
  forgetUnknownPrompt(clientRequestId: string): void {
    this.draftPanels.forget(clientRequestId);
    this.instance.client?.forgetUnknownPrompt(clientRequestId);
  }

  async submitPrompt(
    text: string,
    options?: SubmitPromptOptions,
  ): Promise<UiPromptReceipt> {
    const generation = this.instance.selection;
    if (options?.sessionId === undefined && this.boundSessionId() === null) {
      await this.draftPanels.beforeSend();
      if (generation !== this.instance.selection)
        throw new Error(t("client.changed"));
      return this.withRemoteDraft(() =>
        this.sendPrompt(text, generation, options),
      );
    }
    return this.sendPrompt(text, generation, options);
  }

  private async sendPrompt(
    text: string,
    generation: number,
    options?: SubmitPromptOptions,
  ): Promise<UiPromptReceipt> {
    if (this.instance.selection !== generation)
      throw new Error(t("client.changed"));
    const initialWorkspaces =
      options?.sessionId === undefined
        ? (options?.initialWorkspaces ?? this.initialWorkspaces())
        : undefined;
    const promptOptions = {
      ...options,
      ...(initialWorkspaces ? { initialWorkspaces } : {}),
      clientRequestId:
        options?.clientRequestId ?? globalThis.crypto.randomUUID(),
    };
    for (let resends = 0; ; resends++) {
      const client = this.instance.requireClient();
      const directory = this.instance.directory;
      try {
        const first =
          options?.sessionId === undefined && this.boundSessionId() === null;
        if (first) this.draftPanels.sent(promptOptions.clientRequestId);
        const receipt = await client.submitPromptAccepted(text, promptOptions);
        if (first)
          this.draftPanels.accepted(receipt.clientRequestId, receipt.sessionId);
        return receipt;
      } catch (error) {
        if (!client.hasUnknownPrompt(promptOptions.clientRequestId))
          this.draftPanels.forget(promptOptions.clientRequestId);
        const target = sessionMovedTarget(error);
        const sessionId = options?.sessionId;
        // Only an explicit rejection is resent: the server never admitted it.
        if (!target || !sessionId || resends >= MAX_MOVED_RESENDS) throw error;
        // The running turn keeps its stream, approvals and Stop (02 §3.2).
        if (this.turnInProgress(sessionId))
          throw new Error(
            t("client.move", { workspace: workspaceName(target) }),
            { cause: error },
          );
        await this.instance.followMove(sessionId, target, generation);
        if (this.instance.selection !== generation) throw error;
        await waitForSessionReady(this.store, sessionId);
      } finally {
        // A replacement client may have inherited this in-flight ledger entry.
        // Clear only an outcome the submitting client has proved, in its directory.
        if (
          client !== this.instance.client &&
          directory === this.instance.directory &&
          !client.hasUnknownPrompt(promptOptions.clientRequestId)
        )
          this.instance.client?.forgetUnknownPrompt(
            promptOptions.clientRequestId,
          );
      }
    }
  }

  getSelectionGeneration(): number {
    return this.instance.selection;
  }

  async createSession(): Promise<void> {
    this.instance.beginUserSelection();
    await this.instance.requireClient().createSessionForRuntime();
  }

  openDraft(workspaceDirectory: string | null = null): Promise<void> {
    // Always a fresh selection, even when the primary stays the same.
    this.draftPanels.detachSubmitted();
    return this.openDraftWith({
      workspaceDirectory,
      additionalWorkspaceDirectories: [],
    });
  }

  private checkDraftTargetChange(): void {
    if (
      this.boundSessionId() === null &&
      hasUnknownDraft(this.store.getSnapshot())
    )
      throw new Error(t("client.pending"));
  }

  async saveDraftWorkspaces(selection: UiWorkspaceSelection): Promise<void> {
    this.checkDraftTargetChange();
    if (this.draft.getSnapshot().remote) return this.openDraftWith(selection);
    const primary = selection.workspaceDirectory;
    if (primary === this.draft.getSnapshot().workspaceDirectory) {
      this.draft.setSelection(selection);
      return;
    }
    await this.openDraftWith({
      ...selection,
      workspaceDirectory:
        primary === null ? null : await this.openFolder(primary),
    });
  }

  async saveRemoteDraft(remote: RemoteDraft, intent?: "new"): Promise<void> {
    if (intent !== "new") this.checkDraftTargetChange();
    else this.draftPanels.detachSubmitted();
    const previous = this.draft.getSnapshot().remote;
    if (
      previous?.deviceId !== remote.deviceId ||
      !sameSshAddress(previous.target, remote.target) ||
      (intent === "new" &&
        (this.draft.getSnapshot().locked ||
          hasUnknownDraft(this.store.getSnapshot())))
    )
      this.draftPanels.changeDevice();
    // An SSH draft connects at the default directory, which routes its chat.
    // A new chat chosen in the sidebar while a first send is pending must
    // have its own client and selection, even at that same directory.
    if (
      intent !== "new" &&
      this.instance.client &&
      !this.draft.getSnapshot().locked &&
      this.boundSessionId() === null &&
      this.instance.directory === this.catalog.getSnapshot().defaultDirectory
    ) {
      this.draft.setRemote(remote);
      return;
    }
    await this.openDraftAs(() => {
      this.draft.setRemote(remote);
    });
  }

  async useLocalDraft(): Promise<void> {
    if (!this.draft.getSnapshot().remote) return;
    this.checkDraftTargetChange();
    const local = this.draft.localSelection();
    const primary = local.workspaceDirectory;
    await this.openDraftWith(
      primary === null ||
        (this.workspaceOf(primary) !== null && !this.unavailable(primary))
        ? local
        : { workspaceDirectory: null, additionalWorkspaceDirectories: [] },
    );
  }

  async confirmRemoteDraft(operationId: string): Promise<void> {
    const remote = this.draft.getSnapshot().remote;
    if (!remote) {
      this.ssh.release(operationId);
      return;
    }
    await this.confirmFolders(operationId, remote, this.instance.selection);
  }

  // A different device or an edit to its folders replaces this immutable
  // draft. Selecting an existing chat changes generation but keeps the draft.
  private checkDraft(remote: RemoteDraft, generation: number): void {
    if (
      this.instance.selection !== generation ||
      this.draft.getSnapshot().remote !== remote ||
      this.boundSessionId() !== null
    )
      throw new Error(t("client.changedDevice"));
  }

  private async confirmFolders(
    operationId: string,
    remote: RemoteDraft,
    generation: number,
  ): Promise<RemoteDraft> {
    const folders: RemoteDraft["folders"][number][] = [];
    for (const folder of remote.folders) {
      if (folder.confirmed) {
        folders.push(folder);
        continue;
      }
      const result = await this.global.ssh({
        action: "confirm",
        operationId,
        directory: folder.directory,
      });
      this.checkDraft(remote, generation);
      if (result.kind !== "selection") this.askForLogin(remote);
      folders.push({
        directory: result.directory,
        confirmed: { operationId, selectionId: result.selectionId },
      });
    }
    const confirmed = { ...remote, folders, loginNeeded: undefined };
    this.draft.setRemote(confirmed);
    return confirmed;
  }

  private renewing?: { remote: RemoteDraft; pending: Promise<RemoteDraft> };

  private renewForAccess(
    remote: RemoteDraft,
    generation: number,
  ): Promise<RemoteDraft> {
    if (this.renewing?.remote === remote) return this.renewing.pending;
    const pending = this.renewRemoteDraft(remote, generation).finally(() => {
      if (this.renewing?.pending === pending) this.renewing = undefined;
    });
    this.renewing = { remote, pending };
    return pending;
  }

  async withPanelDraft<T>(
    open: (draft: UiWorkspaceSelection) => Promise<T>,
  ): Promise<T> {
    if (this.openSessionId() !== null) throw new Error(t("client.changed"));
    const state = this.draft.getSnapshot();
    if (!state.remote) return open(normalizeSelection(state));
    const generation = this.instance.selection;
    const current = await this.renewForAccess(state.remote, generation);
    this.checkDraft(current, generation);
    try {
      return await open(panelSelection(current));
    } catch (error) {
      if (
        !isDaemonRequestError(error) ||
        error.code !== "SSH_SELECTION_EXPIRED"
      )
        throw error;
      this.checkDraft(current, generation);
      const renewed = await this.renewForAccess(
        this.dropConfirmations(current),
        generation,
      );
      this.checkDraft(renewed, generation);
      return open(panelSelection(renewed));
    }
  }

  /**
   * Runs a first send. The host may have dropped the folders' confirmations
   * (a reload, 30 idle minutes), so they are renewed first; when the device
   * wants a login, the draft says so and nothing is sent.
   */
  private async withRemoteDraft<T>(send: () => Promise<T>): Promise<T> {
    const remote = this.draft.getSnapshot().remote;
    if (!remote) return send();
    const generation = this.instance.selection;
    let current = await this.renewForAccess(remote, generation);
    this.checkDraft(current, generation);
    let result: T;
    try {
      result = await send();
    } catch (error) {
      if (
        !isDaemonRequestError(error) ||
        error.code !== "SSH_SELECTION_EXPIRED"
      )
        throw error;
      // The host refused before accepting anything, so sending again is safe.
      this.checkDraft(current, generation);
      current = await this.renewRemoteDraft(
        this.dropConfirmations(current),
        generation,
      );
      this.checkDraft(current, generation);
      result = await send();
    }
    // The chat holds the device now; the draft's own operations can go.
    if (this.draft.getSnapshot().remote === current)
      this.dropConfirmations(current);
    return result;
  }

  private dropConfirmations(remote: RemoteDraft): RemoteDraft {
    const unconfirmed = {
      ...remote,
      folders: remote.folders.map(({ directory }) => ({ directory })),
    };
    this.draft.setRemote(unconfirmed);
    return unconfirmed;
  }

  private async renewRemoteDraft(
    remote: RemoteDraft,
    generation: number,
  ): Promise<RemoteDraft> {
    if (remote.folders.every((folder) => folder.confirmed)) return remote;
    const { draftId, deviceId, target, folders } = remote;
    const result = await this.global.ssh({
      action: "browse",
      draftId,
      deviceId,
      ...target,
      directory: folders[0].directory,
    });
    if (result.kind === "directory") {
      try {
        this.checkDraft(remote, generation);
        return await this.confirmFolders(
          result.operationId,
          remote,
          generation,
        );
      } catch (error) {
        this.ssh.release(result.operationId);
        throw error;
      }
    }
    if ("operationId" in result) this.ssh.release(result.operationId);
    this.checkDraft(remote, generation);
    this.askForLogin(remote);
  }

  private askForLogin(remote: RemoteDraft): never {
    this.draft.setRemote({ ...remote, loginNeeded: true });
    throw new Error(t("client.login", { device: remote.label }));
  }

  /** Cancels host operations the draft let go of, whatever the reason. */
  private releaseUnusedOperations(): void {
    let held: ReadonlySet<string> = new Set();
    this.cleanups.push(
      this.draft.subscribe(() => {
        const next = new Set(
          (this.draft.getSnapshot().remote?.folders ?? []).flatMap((folder) =>
            folder.confirmed ? [folder.confirmed.operationId] : [],
          ),
        );
        for (const id of held) if (!next.has(id)) this.ssh.release(id);
        held = next;
      }),
    );
  }

  changeRemoteSession(
    input: Parameters<OhbabyWebRuntime["changeRemoteSession"]>[0],
  ): Promise<UiGlobalSession> {
    return this.global.changeRemoteSession(input);
  }

  private async openDraftWith(selection: UiWorkspaceSelection): Promise<void> {
    if (this.draft.getSnapshot().remote) this.draftPanels.changeDevice();
    return this.openDraftAs(() => {
      this.draft.setSelection(selection);
    });
  }

  private async openDraftAs(select: () => void): Promise<void> {
    const previous = this.draft.getSnapshot();
    this.draft.releaseHolds();
    select();
    const directory = this.draftDirectory();
    if (directory === null) {
      this.draft.restore(previous);
      throw new Error(t("client.unavailableDirectory"));
    }
    const opening = this.instance.openDraft(directory);
    const generation = this.instance.selection;
    try {
      await opening;
    } catch (error) {
      // The instance rolled back; the picker must name where a send would go.
      if (this.instance.selection === generation) {
        const restored = this.workspaceOf(this.instance.directory);
        if (restored === previous.workspaceDirectory)
          this.draft.restore(previous);
        else this.draft.resetWorkspace(restored);
      }
      throw error;
    }
  }

  async openSession(sessionId: string, directory?: string): Promise<void> {
    // The caller uses this selection to associate errors and search results
    // with this click, including while the owner's request is still in flight.
    const selection = this.instance.beginUserSelection();
    const owner = await this.movingOwner(sessionId);
    if (selection !== this.instance.selection) return;
    const target =
      owner?.directory ??
      directory ??
      this.requestDirectory(sessionId) ??
      this.instance.directory;
    if (target === null) throw new Error(t("client.noWorkspace"));
    try {
      await this.instance.openSession(sessionId, target, selection);
    } catch (error) {
      throw owner?.running ? new RunningChatConnectionError(error) : error;
    }
    if (owner?.running) {
      const next = await this.recheckOwner(sessionId, target, selection);
      if (next !== undefined)
        await this.instance.followMove(sessionId, next, selection);
    }
  }

  async selectSession(sessionId: string): Promise<void> {
    const directory = this.instance.directory;
    if (directory === null) throw new Error(t("client.noWorkspace"));
    const selection = this.instance.beginUserSelection();
    await this.instance.openSession(sessionId, directory, selection);
  }

  async dispose(): Promise<void> {
    for (const cleanup of this.cleanups) cleanup();
    this.sideChatConnections.clear();
    await this.instance.dispose();
  }

  async archiveSession(sessionId: string, directory?: string): Promise<void> {
    const target = directory ?? this.sessionDirectory(sessionId);
    const row = this.catalog
      .getSnapshot()
      .sessions.find((session) => session.id === sessionId);
    const wasOpen = this.boundSessionId() === sessionId;
    const generation = this.instance.selection;
    // The row leaves the sidebar at once
    // and returns if the server refuses.
    this.catalog.removeSession(sessionId);
    const settle = this.global.beginWrite();
    try {
      if (wasOpen && target === this.instance.directory && this.instance.client)
        await this.instance.client.archiveSession({ sessionId });
      else
        await (await this.global.scopedHttp(target)).archiveSession(sessionId);
    } catch (error) {
      if (row) this.catalog.upsertSession(row);
      settle();
      // The sidebar only knows activity for the connected instance (04 §2.3).
      if (
        isDaemonRequestError(error) &&
        error.code === SESSION_RUNNING_ERROR_CODE
      )
        throw new Error(t("client.archive"), { cause: error });
      throw error;
    }
    settle();
    void this.global.refresh();
    // The server may bind another session after archiving; the draft wins.
    if (wasOpen && this.instance.selection === generation)
      await this.openDraft(null).catch(() => undefined);
  }

  async deleteActiveSession(sessionId: string): Promise<void> {
    const wasOpen = this.openSessionId() === sessionId;
    const generation = this.instance.selection;
    try {
      await this.global.deleteActiveSession(sessionId);
    } catch (error) {
      // Covers side chats and background work the sidebar cannot see.
      if (
        isDaemonRequestError(error) &&
        error.code === SESSION_RUNNING_ERROR_CODE
      )
        throw new Error(t("client.delete"), { cause: error });
      throw error;
    }
    // Only if the user has not opened something else meanwhile.
    if (wasOpen && this.instance.selection === generation)
      await this.openDraft(null).catch(() => undefined);
  }

  async renameSession(
    sessionId: string,
    title: string,
    directory?: string,
  ): Promise<void> {
    const target = directory ?? this.sessionDirectory(sessionId);
    const currentRow = (): UiGlobalSession | undefined =>
      this.catalog.getSnapshot().sessions.find((row) => row.id === sessionId);
    const row = currentRow();
    const pending = this.pendingRenames.get(sessionId) ?? {
      title,
      confirmedTitle: row?.title,
      write: Promise.resolve(),
    };
    const save = async (): Promise<void> => {
      if (
        this.boundSessionId() === sessionId &&
        target === this.instance.directory &&
        this.instance.client
      )
        await this.instance.client.renameSession({ sessionId, title });
      else
        await (
          await this.global.scopedHttp(target)
        ).renameSession({ sessionId, title });
      pending.confirmedTitle = title;
    };
    // Show the latest edit immediately, but send this chat's writes in order.
    // An earlier rejection still reaches its caller and allows the next edit.
    const write = pending.write.then(save, save);
    pending.write = write;
    pending.title = title;
    this.pendingRenames.set(sessionId, pending);
    const settle = this.global.beginWrite();
    if (row) this.catalog.upsertSession({ ...row, title });
    try {
      await write;
    } catch (error) {
      const current = currentRow();
      if (
        pending.write === write &&
        current &&
        pending.confirmedTitle !== undefined
      )
        this.catalog.upsertSession({
          ...current,
          title: pending.confirmedTitle,
        });
      throw error;
    } finally {
      settle();
      if (pending.write === write) {
        this.pendingRenames.delete(sessionId);
        void this.global.refresh();
      }
    }
  }

  moveSession(
    sessionId: string,
    workspaceDirectory: string | null,
  ): Promise<void> {
    return this.global.moveSession(sessionId, workspaceDirectory);
  }

  updateSessionWorkspaces(
    sessionId: string,
    selection: UiWorkspaceSelection,
  ): Promise<UiGlobalSession> {
    return this.global.updateSessionWorkspaces(sessionId, selection);
  }

  sessionOwner(sessionId: string): Promise<UiSessionActiveOwner> {
    return this.global.activeOwner(sessionId);
  }

  openSessionId(): string | null {
    return this.boundSessionId() ?? this.instance.following;
  }

  /**
   * The draft's whole selection at this moment, for the prompt that creates
   * its session. A lone folder that is not the connected one is left out, so
   * the session keeps the connected folder as before (a daemon without
   * workspace routes, or a chat that went away under this page).
   */
  private initialWorkspaces(): UiWorkspaceSelection | undefined {
    if (this.boundSessionId() !== null) return undefined;
    const { remote } = this.draft.getSnapshot();
    const { id: terminalDraftId } = this.draftPanels.snapshot();
    const selection = remote
      ? panelSelection(remote)
      : normalizeSelection(this.draft.getSnapshot());
    if (terminalDraftId) return { ...selection, terminalDraftId };
    if (remote) return selection;
    const connected =
      this.global.controlPlaneAvailable &&
      this.draftDirectory() === this.instance.directory;
    return connected || selection.additionalWorkspaceDirectories.length > 0
      ? selection
      : undefined;
  }

  listArchivedSessions(cursor?: string): Promise<UiGlobalSessionPage> {
    return this.global.listArchivedSessions(cursor);
  }

  unarchiveSession(sessionId: string): Promise<void> {
    return this.global.unarchiveSession(sessionId);
  }

  markSessionSeen(sessionId: string, endedAt: string): Promise<void> {
    return this.global.markSessionSeen(sessionId, endedAt);
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.global.deleteSession(sessionId);
  }

  archiveImpact(sessionId: string, signal?: AbortSignal): Promise<number> {
    return this.global.archiveImpact(sessionId, signal);
  }

  searchSessions(input: {
    query: string;
    /** By update time; newest first unless asked otherwise. */
    order?: "desc" | "asc";
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<UiSessionSearchPage> {
    return this.global.searchSessions(input);
  }

  async exportSession(
    sessionId: string,
    format: "html" | "jsonl",
    directory?: string,
  ): Promise<UiSessionExport> {
    const target = directory ?? this.sessionDirectory(sessionId);
    if (target === this.instance.directory && this.instance.client)
      return this.instance.client.exportSession({ sessionId, format });
    const http = await this.global.scopedHttp(target);
    return (await http.exportSession({ sessionId, format })).export;
  }

  async forkSession(
    sessionId: string,
    options: { readonly runId?: string; readonly directory?: string } = {},
  ): Promise<void> {
    const target = options.directory ?? this.sessionDirectory(sessionId);
    const input = {
      sessionId,
      ...(options.runId === undefined ? {} : { runId: options.runId }),
    };
    // The request goes to the source chat's directory, so the copy keeps its
    // prompt records (fork 02 Stage 2 step 3).
    const forked =
      this.boundSessionId() === sessionId &&
      target === this.instance.directory &&
      this.instance.client
        ? await this.instance.client.forkSession(input)
        : await (await this.global.scopedHttp(target)).forkSession(input);
    void this.global.refresh();
    await this.openSession(forked.sessionId, target);
  }

  async openSideChat(mainSessionId: string): Promise<SideChatEntry> {
    const client = this.instance.requireClient();
    const workingDirectory = this.instance.directory;
    if (workingDirectory === null) throw new Error(t("client.noWorkspace"));
    const opened = await client.openSideChat({ mainSessionId });
    return { ...opened, workingDirectory };
  }

  async listSideChats(
    mainSessionId: string,
  ): Promise<readonly SideChatEntry[]> {
    const client = this.instance.requireClient();
    return (await client.listSideChats({ mainSessionId })).sideChats;
  }

  async closeSideChat(entry: SideChatEntry): Promise<void> {
    // A side chat stays in the directory it was opened in, even after its
    // main chat moved (side chat 02 §2.5), so the request goes there.
    const http = await this.global.scopedHttp(entry.workingDirectory);
    await http.send(`/v1/side-chats/${encodeURIComponent(entry.sideChatId)}`, {
      method: "DELETE",
    });
  }

  connectSideChat(entry: SideChatEntry): SideChatConnection {
    const connection = connectSideChat({
      config: this.config,
      ...(this.fetchImpl === undefined ? {} : { fetch: this.fetchImpl }),
      entry,
    });
    const tracked: SideChatConnection = {
      ...connection,
      close: async (): Promise<void> => {
        this.sideChatConnections.delete(tracked);
        await connection.close();
      },
    };
    this.sideChatConnections.add(tracked);
    return tracked;
  }

  async abortSession(sessionId: string, runId?: string): Promise<void> {
    await this.instance
      .requireClient()
      .abortSessionForRuntime(sessionId, runId);
  }

  async executeSlashCommand(input: {
    readonly allowOverlay?: boolean;
    readonly clientRequestId?: string;
    readonly sessionId?: string;
    readonly text: string;
  }): Promise<UiCommandCompletion> {
    const client = this.instance.requireClient();
    const selection = this.instance.selection;
    const binding = this.store.getSnapshot().permissionSync.binding;
    const sessionId = input.sessionId ?? binding?.rootSessionId ?? undefined;
    if (!sessionId) await this.draftPanels.beforeSend();
    const draftWorkspaces =
      sessionId === undefined ? this.initialWorkspaces() : undefined;
    const originalRemote = this.draft.getSnapshot().remote;
    const catalog = await client.listWebCommandsForRuntime();
    const changed = (): boolean =>
      this.instance.client !== client ||
      this.instance.selection !== selection ||
      this.store.getSnapshot().permissionSync.binding?.bindingGeneration !==
        binding?.bindingGeneration ||
      this.store.getSnapshot().permissionSync.binding?.permissionEpoch !==
        binding?.permissionEpoch;
    if (
      changed() ||
      (sessionId === undefined &&
        this.draft.getSnapshot().remote !== originalRemote)
    )
      throw new Error(t("client.changedCommand"));
    const resolved = resolveSlashCommand(
      catalog,
      parseSlashCommandInput(input.text),
      { surface: "tui" },
    );
    if (!resolved.ok) {
      throw new Error(resolved.error.message);
    }
    const webCommand = catalog.commands.find(
      (command) => command.id === resolved.command.id,
    );
    if (
      webCommand?.executionKind === "overlay" &&
      input.allowOverlay !== true
    ) {
      throw new Error(t("client.openUi", { command: input.text }));
    }
    if (resolved.command.id === "new" || resolved.command.id === "resume") {
      this.instance.beginUserSelection();
    }
    const initialPermission =
      sessionId === undefined &&
      (resolved.command.id.startsWith("skill.") ||
        resolved.command.id === "status")
        ? this.store.getSnapshot().draftPermission
        : undefined;
    const skill = resolved.command.id.startsWith("skill.");
    const send = (): Promise<UiCommandCompletion> => {
      if (skill && draftWorkspaces?.ssh && changed())
        throw new Error(t("client.changedCommand"));
      // An SSH draft's confirmations may have been renewed just before this.
      const initialWorkspaces = !skill
        ? undefined
        : draftWorkspaces?.ssh
          ? this.initialWorkspaces()
          : draftWorkspaces;
      const invocation = {
        ...(initialPermission ? { initialPermission } : {}),
        ...(initialWorkspaces ? { initialWorkspaces } : {}),
        argumentMode: resolved.command.argumentMode,
        argv: resolved.argv,
        body: resolved.body,
        clientInvocationId: createClientInvocationId(),
        ...(input.clientRequestId === undefined
          ? {}
          : { clientRequestId: input.clientRequestId }),
        commandId: resolved.command.id,
        path: resolved.path,
        raw: resolved.raw,
        rawArgs: resolved.rawArgs,
        ...(sessionId === undefined ? {} : { sessionId }),
        surface: "tui",
      } satisfies UiSlashCommandInvocation;
      this.store.beginCommand(invocation, input.allowOverlay === true);
      if (!skill || sessionId !== undefined)
        return client.executeCommand(invocation);
      const clientRequestId =
        input.clientRequestId ?? createClientInvocationId();
      this.draftPanels.sent(clientRequestId);
      return client
        .executeCommand({ ...invocation, clientRequestId })
        .then((result) => {
          if (result.promptReceipt)
            this.draftPanels.accepted(
              result.promptReceipt.clientRequestId,
              result.promptReceipt.sessionId,
            );
          else this.draftPanels.forget(clientRequestId);
          return result;
        })
        .catch((error: unknown) => {
          if (!client.hasUnknownPrompt(clientRequestId))
            this.draftPanels.forget(clientRequestId);
          throw error;
        });
    };
    return skill && draftWorkspaces?.ssh ? this.withRemoteDraft(send) : send();
  }

  terminalDirectory(): string | null {
    const bound = this.boundSessionId();
    if (bound === null) return this.draft.getSnapshot().workspaceDirectory;
    const row = this.catalog
      .getSnapshot()
      .sessions.find((session) => session.id === bound);
    return row
      ? row.workspaceDirectory
      : this.workspaceOf(this.instance.directory);
  }

  getWorkspaceSnapshot(): WorkspaceSnapshot {
    const scopes = this.catalog.getSnapshot().workspaces;
    const selectedDirectory = this.instance.directory;
    if (
      scopes !== this.workspaceSnapshot.scopes ||
      selectedDirectory !== this.workspaceSnapshot.selectedDirectory
    )
      this.workspaceSnapshot = { scopes, selectedDirectory };
    return this.workspaceSnapshot;
  }

  subscribeWorkspaces(listener: () => void): () => void {
    const stopCatalog = this.catalog.subscribe(listener);
    const stopInstance = this.instance.subscribe(listener);
    return () => {
      stopCatalog();
      stopInstance();
    };
  }

  refreshCatalog(): Promise<void> {
    return this.global.refresh();
  }

  loadMoreSessions(
    enough: (sessions: readonly UiGlobalSession[]) => boolean,
  ): Promise<void> {
    return this.global.loadMore(enough);
  }

  async openFolder(directory: string): Promise<string> {
    const opened = await this.global.openScope(directory);
    await this.global.refresh();
    return opened;
  }

  getDirectoryPickerRoots(): Promise<DirectoryPickerRootsResponse> {
    return this.global.getDirectoryPickerRoots();
  }

  listDirectoryPicker(directory: string): Promise<DirectoryPickerListResponse> {
    return this.global.listDirectoryPicker(directory);
  }

  listWebCommands(): Promise<UiWebCommandCatalog> {
    return this.instance.requireClient().listWebCommandsForRuntime();
  }

  /** The open session stays open; a draft aimed at the workspace falls back to No workspace. */
  async hideWorkspace(directory: string): Promise<void> {
    await this.global.hideScope(directory);
    await this.global.refresh();
    if (this.draft.getSnapshot().workspaceDirectory !== directory) return;
    if (this.boundSessionId() === null && this.instance.directory === directory)
      await this.openDraft(null);
    else this.draft.setWorkspace(null);
  }

  private async initialize(): Promise<void> {
    const trimmed = this.config.directory?.trim();
    const hinted = trimmed === "" ? undefined : trimmed;
    const intent = this.config.startupIntent;
    try {
      await this.global.refreshWorkspaces();
    } catch (error) {
      if (!hinted) throw error;
      // A single-workspace daemon: no workspace or global session routes.
      this.global.controlPlaneAvailable = false;
      this.catalog.setWorkspaces(
        [
          {
            available: true,
            directory: hinted,
            lastOpenedAt: 0,
            loaded: true,
            position: 0,
          },
        ],
        hinted,
      );
    }
    // Past this point the app always mounts: a directory that cannot be
    // reached falls back to a draft, or to no instance with the reason shown.
    try {
      await this.startup(hinted, intent);
    } catch (error) {
      await this.recoverStartup(error);
    }
  }

  private async startup(
    hinted: string | undefined,
    intent: OhbabyBootstrapConfig["startupIntent"],
  ): Promise<void> {
    const selection = this.instance.selection;
    const fresh = intent?.startupSessionMode?.type === "fresh";
    const resumeId = intent?.resumeSessionId;
    if (!this.global.controlPlaneAvailable && hinted) {
      await this.restoreOrDraft(
        hinted,
        resumeId ??
          (!fresh && this.instance.lastSession?.directory === hinted
            ? this.instance.lastSession.sessionId
            : undefined),
        fresh || resumeId !== undefined,
      );
      return;
    }
    await this.global.refreshSessions();
    if (selection !== this.instance.selection) return;
    const { defaultDirectory, workspaces } = this.catalog.getSnapshot();
    const draftWorkspace = this.draft.getSnapshot().workspaceDirectory;
    if (
      draftWorkspace !== null &&
      !workspaces.some(
        (workspace) =>
          workspace.directory === draftWorkspace && workspace.available,
      )
    )
      this.draft.setWorkspace(null);
    const last = this.instance.lastSession;
    const restoring =
      resumeId ?? (!hinted && !fresh ? last?.sessionId : undefined);
    const owner =
      restoring === undefined
        ? undefined
        : await this.movingOwner(restoring).catch((error: unknown) => {
            if (selection === this.instance.selection) throw error;
            return undefined;
          });
    if (selection !== this.instance.selection) return;
    if (resumeId !== undefined) {
      const directory =
        owner?.directory ??
        this.requestDirectory(resumeId) ??
        hinted ??
        defaultDirectory;
      if (!directory) return;
      await this.restoreOrDraft(directory, resumeId, true, owner?.running);
      return;
    }
    if (hinted) {
      let directory = hinted;
      if (
        directory !== defaultDirectory &&
        !workspaces.some(
          (workspace) =>
            workspace.directory === directory && workspace.available,
        )
      ) {
        directory = await this.global.openScope(directory);
        await this.global.refresh();
      }
      this.draft.setWorkspace(
        directory === defaultDirectory ? null : directory,
      );
      await this.restoreOrDraft(
        directory,
        !fresh && last?.directory === directory ? last.sessionId : undefined,
        fresh,
      );
      return;
    }
    if (last && !fresh) {
      const directory =
        owner?.directory ??
        this.requestDirectory(last.sessionId) ??
        last.directory;
      if (owner?.running || !this.unavailable(directory)) {
        await this.restoreOrDraft(
          directory,
          last.sessionId,
          false,
          owner?.running,
        );
        return;
      }
      this.instance.forgetLastSession();
    }
    const directory = this.draftDirectory();
    if (directory) await this.instance.openDraft(directory);
  }

  /**
   * Connects at `directory` and reopens `sessionId`. When the session is
   * gone, a draft takes over so the picker and the connection agree. With
   * `keepEmpty`, an explicit fresh start stays connected there unbound.
   */
  private async restoreOrDraft(
    directory: string,
    sessionId: string | undefined,
    keepEmpty: boolean,
    recheckRunningOwner = false,
  ): Promise<void> {
    if (sessionId === undefined && !keepEmpty) {
      await this.instance.openDraft(directory);
      return;
    }
    const selection = this.instance.selection;
    const restored = await this.instance.restore(directory, sessionId).then(
      (found) => ({ found }),
      (error: unknown) => ({ error }),
    );
    if (sessionId !== undefined && recheckRunningOwner) {
      const next = await this.recheckOwner(sessionId, directory, selection);
      if (next !== undefined) {
        await this.instance.followMove(sessionId, next, selection);
        return;
      }
    }
    if (selection !== this.instance.selection) return;
    if ("error" in restored) {
      throw recheckRunningOwner
        ? new RunningChatConnectionError(restored.error)
        : restored.error;
    }
    if (restored.found || this.instance.restorePending) return;
    this.instance.forgetLastSession();
    const draft = this.draftDirectory();
    if (draft !== null && draft !== this.instance.directory)
      await this.instance.openDraft(draft);
    else this.draft.setWorkspace(this.workspaceOf(this.instance.directory));
  }

  /** Unreachable running chats keep their resume link for the next retry. */
  private async recoverStartup(error: unknown): Promise<void> {
    if (error instanceof RunningChatConnectionError) {
      this.store.setError(error.message);
      return;
    }
    this.instance.forgetLastSession();
    const message = error instanceof Error ? error.message : String(error);
    const failed = this.instance.directory;
    if (
      this.workspaceOf(failed) === this.draft.getSnapshot().workspaceDirectory
    )
      this.draft.setWorkspace(null);
    // The draft's workspace, then the default directory: a listed workspace
    // can still be gone from disk.
    while (!this.instance.client) {
      const directory = this.draftDirectory();
      if (directory === null || directory === failed) break;
      try {
        await this.instance.openDraft(directory);
        // The chat is still in the sidebar: say why it isn't open (06 §1).
        if (error instanceof ChatOwnerUnknownError)
          this.store.setError(message);
        return;
      } catch {
        // With no workspace left to drop, the draft shows why.
        if (this.draft.getSnapshot().workspaceDirectory === null) break;
        this.draft.setWorkspace(null);
      }
    }
    this.store.setError(message);
  }

  /** A run or an approval is open for this session in the connected instance. */
  private turnInProgress(sessionId: string): boolean {
    const { sessionControl, permissionSync } = this.store.getSnapshot();
    return (
      (sessionControl?.sessionId === sessionId &&
        sessionControl.runId !== null) ||
      (permissionSync.binding?.rootSessionId === sessionId &&
        permissionSync.requests.length > 0)
    );
  }

  /** The workspace a directory belongs to in the draft picker; null for none. */
  private workspaceOf(directory: string | null): string | null {
    if (directory === null) return null;
    return this.catalog
      .getSnapshot()
      .workspaces.some((workspace) => workspace.directory === directory)
      ? directory
      : null;
  }

  private unavailable(directory: string): boolean {
    return this.catalog
      .getSnapshot()
      .workspaces.some(
        (workspace) =>
          workspace.directory === directory && !workspace.available,
      );
  }

  /**
   * Instance settings (MCP status, Skills) are read where the user is: the
   * open chat's request directory, or the draft's directory (06 §3.7).
   */
  private settingsDirectory(): string | null {
    const bound = this.boundSessionId();
    if (bound === null) return this.draftDirectory();
    return this.requestDirectory(bound) ?? this.instance.directory;
  }

  /**
   * Change events of the connected instance expire settings caches. Agent
   * edits to config files may send none, so focus rereads visible sections.
   */
  private watchSettingsEvents(): void {
    let client: UiBackendClient | undefined;
    let unsubscribe: (() => void) | undefined;
    const follow = (): void => {
      if (this.instance.client === client) return;
      unsubscribe?.();
      client = this.instance.client;
      unsubscribe = client?.subscribeEvents((event) => {
        if (event.type === "settings.changed")
          this.settings.invalidate(event.domains);
        else if (event.type === "model.invalidated")
          this.settings.invalidate(["model"]);
      });
    };
    follow();
    this.cleanups.push(this.instance.subscribe(follow), () => {
      unsubscribe?.();
    });
    if (typeof window === "undefined") return;
    const onVisible = (): void => {
      if (document.visibilityState !== "visible") return;
      this.settings.reactivate();
      // File edits need not emit SSE. Refresh the send guard as well as settings.
      void this.instance.client?.getCurrentModel().catch(() => undefined);
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    this.cleanups.push(() => {
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    });
  }

  /** Directory a new-chat draft runs in: its workspace, else the default directory. */
  private draftDirectory(): string | null {
    return (
      this.draft.getSnapshot().workspaceDirectory ??
      this.catalog.getSnapshot().defaultDirectory
    );
  }

  private requestDirectory(sessionId: string): string | undefined {
    const row = this.catalog
      .getSnapshot()
      .sessions.find((session) => session.id === sessionId);
    return row ? globalSessionRequestDirectory(row) : undefined;
  }

  /**
   * Where a reopened chat connects while its move is pending (06 §1, F-12):
   * the running turn's directory keeps its approvals and Stop, otherwise the
   * next turn's. `undefined` when no move is pending. An unknown owner throws:
   * guessing the next turn's directory could hide a turn still waiting in
   * the old one, so the user retries instead.
   */
  private async movingOwner(
    sessionId: string,
  ): Promise<{ directory: string; running: boolean } | undefined> {
    const row = this.catalog
      .getSnapshot()
      .sessions.find((session) => session.id === sessionId);
    if (row?.pendingWorkingDirectory === undefined) return undefined;
    let owner: Awaited<ReturnType<GlobalLayer["activeOwner"]>>;
    try {
      owner = await this.global.activeOwner(sessionId);
    } catch (error) {
      throw new ChatOwnerUnknownError(error);
    }
    return owner.activeRun
      ? { directory: owner.activeRun.directory, running: true }
      : { directory: owner.nextDirectory, running: false };
  }

  /**
   * The turn found at `directory` may end before the page connects there:
   * ask once more, even if the refreshed catalog no longer shows a pending
   * move, then follow the server's answer (06 §1).
   */
  private async recheckOwner(
    sessionId: string,
    directory: string,
    selection: number,
  ): Promise<string | undefined> {
    // The user opened something else meanwhile: never pull them back.
    if (selection !== this.instance.selection) return;
    const owner = await this.global
      .activeOwner(sessionId)
      .catch(() => undefined);
    if (owner === undefined || selection !== this.instance.selection) return;
    const current = owner.activeRun?.directory ?? owner.nextDirectory;
    return current === directory ? undefined : current;
  }

  /** Where archive and export go: the request directory, else the open instance. */
  private sessionDirectory(sessionId: string): string {
    const directory =
      this.requestDirectory(sessionId) ?? this.instance.directory;
    if (directory === null) throw new Error(t("client.noWorkspace"));
    return directory;
  }

  private boundSessionId(): string | null {
    return (
      this.store.getSnapshot().permissionSync.binding?.rootSessionId ?? null
    );
  }

  /**
   * Keeps the global list current: a newly created session, titles from the
   * live index, the open chat starting, ending or leaving a run, SSE
   * reconnects, the window regaining focus, and a poll while visible that
   * brings other chats' running state and turn end times.
   */
  private watchCatalogTriggers(): void {
    let index = this.store.getSnapshot().sessionIndex;
    let connection = this.store.getSnapshot().connectionState;
    let wasLive = false;
    const openRunSession = (): string | null => {
      const live = this.store.getSnapshot().view.snapshot;
      return live?.status.kind === "running" ||
        live?.status.kind === "waiting-for-permission"
        ? live.activeSessionId
        : null;
    };
    let runSession = openRunSession();
    this.cleanups.push(
      this.store.subscribe(() => {
        const snapshot = this.store.getSnapshot();
        if (snapshot.connectionState !== connection) {
          connection = snapshot.connectionState;
          if (connection === "live") {
            if (wasLive) void this.global.refresh();
            wasLive = true;
          }
        }
        if (snapshot.sessionIndex !== index) {
          index = snapshot.sessionIndex;
          this.syncFromInstanceIndex();
        }
        // The list then already marks this chat when the user switches away.
        const nextRunSession = openRunSession();
        if (nextRunSession !== runSession) {
          runSession = nextRunSession;
          void this.global.refresh();
        }
      }),
    );
    // A new instance's first "live" is not a reconnect.
    this.cleanups.push(
      this.instance.subscribe(() => {
        wasLive = false;
      }),
    );
    if (typeof window === "undefined") return;
    const onVisible = (): void => {
      if (document.visibilityState === "visible") void this.global.refresh();
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    let sincePoll = 0;
    const poll = setInterval(() => {
      sincePoll += CATALOG_RUNNING_POLL_INTERVAL_MS;
      const open = this.boundSessionId();
      const othersRunning = this.catalog
        .getSnapshot()
        .sessions.some((row) => row.running && row.id !== open);
      if (!othersRunning && sincePoll < CATALOG_POLL_INTERVAL_MS) return;
      sincePoll = 0;
      if (document.visibilityState === "visible") void this.global.refresh();
    }, CATALOG_RUNNING_POLL_INTERVAL_MS);
    this.cleanups.push(() => {
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(poll);
    });
  }

  /**
   * Follows the open chat once its move is committed elsewhere, for example
   * by another page's next turn (06 §3: refresh the client binding). The old
   * instance no longer serves it: its view, Files and terminals would be
   * stale. While the move still waits for a turn here, both directories
   * count, so a running turn keeps its approvals and Stop.
   */
  private watchCommittedMoves(): void {
    let followed: string | undefined;
    const check = (): void => {
      const sessionId = this.boundSessionId();
      const directory = this.instance.directory;
      if (sessionId === null || directory === null) return;
      const row = this.catalog
        .getSnapshot()
        .sessions.find((session) => session.id === sessionId);
      if (row === undefined) return;
      if (servedAt(row, directory)) {
        // Arrived: the same move may happen again later.
        followed = undefined;
        return;
      }
      const target = globalSessionRequestDirectory(row);
      const key = `${sessionId}\n${target}`;
      if (followed === key) return;
      followed = key;
      this.instance
        .followMove(sessionId, target, this.instance.selection)
        .catch(() => undefined);
    };
    this.cleanups.push(this.catalog.subscribe(check));
  }

  /**
   * Titles and times from the live index update rows in place, and a newly
   * bound session triggers one refresh. Without global routes the index is
   * the whole list.
   */
  private syncFromInstanceIndex(): void {
    const index = this.store.getSnapshot().sessionIndex;
    const directory = this.instance.directory;
    if (!this.global.controlPlaneAvailable) {
      if (directory !== null)
        this.catalog.replaceSessions(
          index
            .filter(
              (entry) =>
                !entry.parentId && !entry.isSubagent && !entry.isSideChat,
            )
            .map((entry) => ({
              id: entry.id,
              title: this.pendingRenames.get(entry.id)?.title ?? entry.title,
              status: "active" as const,
              createdAt: entry.createdAt,
              updatedAt: entry.updatedAt,
              messageCount: 0,
              workspaceDirectory: directory,
              workingDirectory: directory,
            })),
          undefined,
        );
      return;
    }
    const rows = new Map(
      this.catalog.getSnapshot().sessions.map((row) => [row.id, row]),
    );
    for (const entry of index) {
      const row = rows.get(entry.id);
      const title = this.pendingRenames.get(entry.id)?.title ?? entry.title;
      // Another page may have changed an SSH chat's folders or access.
      const remote =
        row?.remoteWorkspace &&
        entry.remoteWorkspace &&
        entry.remoteWorkspace.accessVersion > row.remoteWorkspace.accessVersion
          ? entry.remoteWorkspace
          : row?.remoteWorkspace;
      if (
        row &&
        (row.title !== title ||
          row.updatedAt !== entry.updatedAt ||
          remote !== row.remoteWorkspace)
      ) {
        this.catalog.upsertSession({
          ...row,
          ...(remote ? { remoteWorkspace: remote } : {}),
          title,
          updatedAt: entry.updatedAt,
        });
        this.global.noteWrite();
      }
    }
    const bound = this.boundSessionId();
    if (
      bound !== null &&
      !rows.has(bound) &&
      bound !== this.refreshedForSession
    ) {
      this.refreshedForSession = bound;
      void this.global.refresh();
    }
  }
}

/** Both the last turn's instance and the next turn's serve a chat. */
function servedAt(
  session: Pick<
    UiGlobalSession,
    "workingDirectory" | "pendingWorkingDirectory"
  >,
  directory: string | null,
): boolean {
  return (
    session.workingDirectory === directory ||
    session.pendingWorkingDirectory === directory
  );
}

function workspaceName(directory: string): string {
  return directory.split(/[\\/]/u).filter(Boolean).at(-1) ?? directory;
}

export function createOhbabyWebRuntime(
  config: OhbabyBootstrapConfig,
  options: {
    readonly fetch?: typeof fetch;
    readonly autoReloadOnRestart?: boolean | RestartAutoReloadOptions;
  } = {},
): OhbabyWebRuntime {
  const autoReload =
    options.autoReloadOnRestart === true
      ? {}
      : options.autoReloadOnRestart === false
        ? undefined
        : options.autoReloadOnRestart;
  return new BrowserOhbabyWebRuntime(config, options.fetch, autoReload);
}

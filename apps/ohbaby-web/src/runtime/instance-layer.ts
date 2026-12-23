import { t } from "../i18n/index.js";
import {
  createBrowserDaemonClient,
  type BrowserDaemonClient,
} from "../api/daemon/client.js";
import type { RestartAutoReloadOptions } from "../api/daemon/client-sync.js";
import {
  readWebNavigationState,
  replaceNavigationHash,
  writeWebNavigationState,
  type WebNavigationState,
} from "../api/daemon/navigation-state.js";
import type { OhbabyBootstrapConfig } from "../api/daemon/wire.js";
import type { OhbabyWebStore } from "../store/store.js";

/**
 * The single directory-bound connection: one `BrowserDaemonClient` and its
 * SSE at a time, chosen by the open session's request directory or, for a
 * draft, by the draft's directory. Switching closes the old client before
 * the new one starts, and a selection generation keeps late restores from
 * overriding a newer user choice.
 */
export class InstanceLayer {
  private activeClient: BrowserDaemonClient | undefined;
  private directoryValue: string | null = null;
  private disposed = false;
  private connectedOnce = false;
  /** A user's own draft or chat choice never inherits the bootstrap intent. */
  private startupIntentSpent = false;
  private restoring = false;
  /** A remembered session whose index read failed; retried when the index arrives. */
  private pendingRestore: string | null = null;
  private selectionGeneration = 0;
  private followingSession: string | null = null;
  private navigationState: WebNavigationState;
  private queue: Promise<void> = Promise.resolve();
  /** The client whose connect finished; selecting in place needs it. */
  private connectedClient: BrowserDaemonClient | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly config: OhbabyBootstrapConfig,
    private readonly fetchImpl: typeof fetch | undefined,
    private readonly store: OhbabyWebStore,
    private readonly autoReloadOnRestart?: RestartAutoReloadOptions,
  ) {
    this.navigationState = readWebNavigationState();
    let priorIndex = this.store.getSnapshot().sessionIndex;
    this.store.subscribe(() => {
      const index = this.store.getSnapshot().sessionIndex;
      if (index !== priorIndex) {
        priorIndex = index;
        void this.retryPendingRestore();
      }
      this.persistActiveSession();
    });
  }

  get client(): BrowserDaemonClient | undefined {
    return this.activeClient;
  }

  /** Directory of the connected instance; null before the first connection. */
  get directory(): string | null {
    return this.directoryValue;
  }

  /** A remembered session is still waiting for its index to arrive. */
  get restorePending(): boolean {
    return this.pendingRestore !== null;
  }

  /** The chat being followed to its new directory; unbound until it arrives. */
  get following(): string | null {
    return this.followingSession;
  }

  get lastSession(): WebNavigationState["lastSession"] {
    return this.navigationState.lastSession;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  requireClient(): BrowserDaemonClient {
    if (!this.activeClient) {
      throw new Error(t("client.noWorkspace"));
    }
    return this.activeClient;
  }

  /** Bumped by every user choice of draft or session; late results compare it. */
  get selection(): number {
    return this.selectionGeneration;
  }

  /** An explicit user selection wins over any pending restore. */
  beginUserSelection(): number {
    this.selectionGeneration += 1;
    if (this.store.getSnapshot().draftPermission)
      this.store.setDraftPermission(undefined);
    this.startupIntentSpent = true;
    this.pendingRestore = null;
    this.followingSession = null;
    return this.selectionGeneration;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.activeClient?.close();
    this.activeClient = undefined;
  }

  /**
   * A new-chat draft: a client at `directory` with no session bound. The
   * first prompt creates the session there. A fresh client is needed even in
   * the same directory, since the server keeps one selection per client.
   */
  openDraft(directory: string): Promise<void> {
    this.beginUserSelection();
    this.forgetLastSession();
    const generation = this.selectionGeneration;
    return this.enqueue(async () => {
      // A later choice already superseded this one.
      if (generation !== this.selectionGeneration) return;
      await this.connect(directory);
    });
  }

  /**
   * Opens a session at its request directory. In the connected directory it
   * selects at once, even while a restore waits; elsewhere it reconnects.
   */
  openSession(
    sessionId: string,
    directory: string,
    generation: number,
  ): Promise<void> {
    if (
      this.activeClient &&
      this.activeClient === this.connectedClient &&
      this.directoryValue === directory
    )
      return this.activeClient.selectSessionForRuntime(sessionId);
    return this.enqueue(async () => {
      if (generation !== this.selectionGeneration) return;
      const client =
        this.activeClient && this.directoryValue === directory
          ? this.activeClient
          : await this.connect(directory);
      if (this.disposed || generation !== this.selectionGeneration) return;
      await client.selectSessionForRuntime(sessionId);
    });
  }

  /**
   * Follows a session the server reports as moved. Not a user choice: it is
   * dropped when the user picked something else since `generation`.
   */
  followMove(
    sessionId: string,
    directory: string,
    generation: number,
  ): Promise<void> {
    return this.enqueue(async () => {
      if (generation !== this.selectionGeneration) return;
      this.followingSession = sessionId;
      try {
        const client = await this.connect(directory);
        if (this.disposed || generation !== this.selectionGeneration) return;
        await client.selectSessionForRuntime(sessionId);
      } finally {
        if (generation === this.selectionGeneration)
          this.followingSession = null;
      }
    });
  }

  /**
   * Startup: connect and reopen a remembered session if it still exists.
   * The server's own startup selection (a `resumeSessionId` hint) wins.
   */
  /** Resolves to false when the remembered session is known to be gone. */
  restore(directory: string, sessionId: string | undefined): Promise<boolean> {
    const generation = this.selectionGeneration;
    let found = true;
    return this.enqueue(async () => {
      this.restoring = true;
      try {
        const client = await this.connect(directory);
        if (this.disposed) return;
        found = await this.restoreRememberedSession(
          client,
          sessionId,
          generation,
        );
      } finally {
        this.restoring = false;
        // Index recovery can finish while the connection was still settling.
        await this.retryPendingRestore();
        this.persistActiveSession();
      }
    }).then(() => found);
  }

  // A method, not the field, so narrowing does not survive an await.
  private isDisposed(): boolean {
    return this.disposed;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const pending = this.queue.then(() => (this.disposed ? undefined : task()));
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  private async connect(directory: string): Promise<BrowserDaemonClient> {
    // A superseded selection can connect without binding a chat. Use the
    // last bound chat in that case. Opening a draft clears it explicitly.
    const boundSession =
      this.store.getSnapshot().permissionSync.binding?.rootSessionId;
    const remembered =
      this.directoryValue !== null && !boundSession
        ? this.navigationState.lastSession
        : null;
    const previousDirectory = remembered?.directory ?? this.directoryValue;
    const previousSession = boundSession ?? remembered?.sessionId;
    const generation = this.selectionGeneration;
    await this.activeClient?.close();
    this.store.reset();
    const client = this.createClient(directory, this.config.clientId);
    this.activeClient = client;
    this.directoryValue = directory;
    this.notify();
    try {
      await client.connect();
      if (this.disposed) {
        await client.close();
        if (this.activeClient === client) this.activeClient = undefined;
        return client;
      }
      this.connectedOnce = true;
      if (this.activeClient === client) this.connectedClient = client;
      return client;
    } catch (error) {
      await client.close();
      if (this.disposed) {
        // Disposal won the race; the caller sees `disposed` and stops.
        if (this.activeClient === client) this.activeClient = undefined;
        return client;
      }
      this.store.reset();
      this.activeClient =
        previousDirectory === null
          ? undefined
          : this.createClient(
              previousDirectory,
              globalThis.crypto.randomUUID(),
            );
      this.directoryValue = previousDirectory;
      this.notify();
      const rollbackClient = this.activeClient;
      if (rollbackClient) {
        try {
          await rollbackClient.connect();
          if (this.isDisposed()) return client;
          if (generation === this.selectionGeneration && previousSession) {
            await rollbackClient.selectSessionForRuntime(previousSession);
          }
          if (!this.isDisposed()) this.connectedClient = rollbackClient;
        } catch {
          // Report the original failure. The rollback client owns its state.
        }
      }
      throw error;
    }
  }

  private async restoreRememberedSession(
    client: BrowserDaemonClient,
    sessionId: string | undefined,
    generation: number,
  ): Promise<boolean> {
    if (!sessionId || (await client.getSelectedSessionId()) === sessionId) {
      return true;
    }
    // Navigation needs only lightweight metadata, never the history/model
    // refresh that runs independently from the live permission subscription.
    const sessions = await client.getSessionIndex().catch((error: unknown) => {
      if (this.disposed || this.activeClient !== client) return [];
      // Failed metadata is not evidence that the remembered session vanished.
      // Keep that preference until a subsequent explicit user selection.
      if (this.selectionGeneration === generation)
        this.pendingRestore = sessionId;
      this.store.setError(errorMessage(error));
      return [];
    });
    if (
      this.disposed ||
      this.activeClient !== client ||
      this.selectionGeneration !== generation ||
      this.pendingRestore !== null
    )
      return true;
    if (
      !sessions.some(
        (session) =>
          session.id === sessionId && !session.parentId && !session.isSubagent,
      )
    )
      return false;
    await client.selectSessionForRuntime(sessionId);
    return true;
  }

  private async retryPendingRestore(): Promise<void> {
    const client = this.activeClient;
    const sessionId = this.pendingRestore;
    if (this.disposed || !client || this.restoring || !sessionId) return;
    if (
      !this.store
        .getSnapshot()
        .sessionIndex.some(
          (session) =>
            session.id === sessionId &&
            !session.parentId &&
            !session.isSubagent,
        )
    )
      return;
    const generation = this.selectionGeneration;
    this.restoring = true;
    try {
      await client.selectSessionForRuntime(sessionId);
      if (
        this.activeClient === client &&
        generation === this.selectionGeneration
      )
        this.pendingRestore = null;
    } catch (error) {
      if (
        !this.isDisposed() &&
        this.activeClient === client &&
        generation === this.selectionGeneration
      )
        this.store.setError(errorMessage(error));
    } finally {
      if (this.activeClient === client) {
        this.restoring = false;
        this.persistActiveSession();
      }
    }
  }

  /** Remembers the bound session for reloads and the shareable hash. */
  private persistActiveSession(): void {
    // Closing a client publishes cleanup state with its old session still
    // present. It must not overwrite the user's newly selected draft.
    if (
      !this.activeClient ||
      this.activeClient.closed ||
      this.restoring ||
      this.pendingRestore
    )
      return;
    const directory = this.directoryValue;
    const { permissionSync, view } = this.store.getSnapshot();
    // A delayed history response may still describe the previous selection.
    // The live transport binding owns the selected session when available.
    const sessionId = permissionSync.binding
      ? permissionSync.binding.rootSessionId
      : view.snapshot?.activeSessionId;
    if (!directory || !sessionId) return;
    const last = this.navigationState.lastSession;
    if (last?.sessionId === sessionId && last.directory === directory) return;
    this.navigationState = { lastSession: { sessionId, directory } };
    writeWebNavigationState(this.navigationState);
    replaceNavigationHash({ directory, sessionId });
  }

  forgetLastSession(): void {
    this.navigationState = { lastSession: null };
    writeWebNavigationState(this.navigationState);
    replaceNavigationHash({ directory: null });
  }

  private createClient(
    directory: string,
    firstClientId: string,
  ): BrowserDaemonClient {
    // The bootstrap startup intent (a hashed session or fresh start) applies
    // only to the first connection, and only in the directory it was made for.
    const { startupIntent, ...rest } = this.config;
    const config: OhbabyBootstrapConfig = {
      ...rest,
      ...(!this.connectedOnce &&
      !this.startupIntentSpent &&
      startupIntent !== undefined &&
      (this.config.directory === undefined ||
        this.config.directory === directory)
        ? { startupIntent }
        : {}),
      clientId: this.connectedOnce
        ? globalThis.crypto.randomUUID()
        : firstClientId,
      directory,
    };
    return createBrowserDaemonClient({
      config,
      ...(this.fetchImpl === undefined ? {} : { fetch: this.fetchImpl }),
      ...(this.autoReloadOnRestart === undefined
        ? {}
        : { autoReloadOnRestart: this.autoReloadOnRestart }),
      store: this.store,
    });
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

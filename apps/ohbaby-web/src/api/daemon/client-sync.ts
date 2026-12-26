import { t } from "../../i18n/index.js";
import {
  createPermissionSync,
  createSessionSync,
  sameSessionGeneration,
  type FilesSseEvent,
  type PermissionSync,
  type SessionSync,
  type UiBackendClient,
  type UiEventHandler,
  type UiPermissionBinding,
  type UiPermissionEvent,
  type UiSessionControl,
  type UiSessionHistory,
  type UiSessionScope,
  type UiUnsubscribe,
} from "ohbaby-sdk";
import type { OhbabyWebStore } from "../../store/store.js";
import {
  DaemonEventsRejectedError,
  type FetchDaemonEventStream,
} from "./events.js";
import type { DaemonHttpClient } from "./http.js";
import type { OhbabyBootstrapConfig, WebSseEvent } from "./wire.js";

/** Callbacks into the other client parts, kept narrow so sync owns no prompt or command state. */
export interface ClientSyncHooks {
  /** A binding became usable; unresolved prompt receipts may be queried. */
  readonly onScopeReady: () => void;
  readonly onCommandCatalogUpdated: () => void;
}

function reportEventSubscriberFailure(): void {
  try {
    globalThis.console.error(
      '{"stage":"event-subscriber","type":"ui.observation.failure"}',
    );
  } catch {
    // Diagnostics are fail-open and must not affect event delivery.
  }
}

/** How long the connection may stay down before the page says it is lost. */
export const CONNECTION_LOST_AFTER_MS = 10_000;
/** Streamed text redraws the conversation at most this often. */
const TEXT_FLUSH_MS = 50;
/** Minimum interval between automatic reloads after a daemon restart. */
export const AUTO_RELOAD_COOLDOWN_MS = 30_000;
export const AUTO_RELOAD_STORAGE_KEY = "ohbaby:web-auto-reload-at";

export interface RestartAutoReloadOptions {
  /** Skip auto-reload (leaving the manual Refresh notice) when false. */
  readonly canReload?: () => boolean;
  readonly now?: () => number;
  readonly reload?: () => void;
  readonly storage?: Pick<Storage, "getItem" | "setItem">;
}

function isWithinReloadCooldown(
  lastReloadRaw: string | null,
  now: number,
): boolean {
  if (lastReloadRaw === null || lastReloadRaw.trim() === "") return false;
  const lastReloadAt = Number(lastReloadRaw);
  return (
    Number.isFinite(lastReloadAt) &&
    now >= lastReloadAt &&
    now - lastReloadAt < AUTO_RELOAD_COOLDOWN_MS
  );
}

function resolveReloadAction(
  reload: RestartAutoReloadOptions["reload"],
): (() => void) | undefined {
  if (reload) return reload;
  const loc = globalThis.location as { reload?: () => void } | undefined;
  return loc?.reload ? (): void => loc.reload?.() : undefined;
}

function resolveStorage(
  storage: RestartAutoReloadOptions["storage"],
): Pick<Storage, "getItem" | "setItem"> | undefined {
  if (storage) return storage;
  return (
    globalThis as {
      readonly sessionStorage?: Pick<Storage, "getItem" | "setItem">;
    }
  ).sessionStorage;
}

/**
 * Reloads the page at most once per cooldown window after a daemon restart.
 * Writes the timestamp before reloading so a stale page cannot loop; storage
 * errors or an active guard fall back to the manual Refresh overlay.
 */
export function tryAutoReloadOnRestart(
  options: RestartAutoReloadOptions = {},
): boolean {
  if (options.canReload && !options.canReload()) return false;
  const reload = resolveReloadAction(options.reload);
  if (!reload) return false;
  const current = (options.now ?? Date.now)();
  try {
    const storage = resolveStorage(options.storage);
    if (!storage) return false;
    if (
      isWithinReloadCooldown(storage.getItem(AUTO_RELOAD_STORAGE_KEY), current)
    )
      return false;
    storage.setItem(AUTO_RELOAD_STORAGE_KEY, String(current));
  } catch {
    return false;
  }
  reload();
  return true;
}

/**
 * Connection, SSE delivery, the selected-session binding and its derived
 * views (session view, history, control, index, model). The prompt and
 * command parts read the binding and tickets from here.
 */
export class ClientSync {
  readonly config: OhbabyBootstrapConfig;
  readonly http: DaemonHttpClient;
  readonly store: OhbabyWebStore;
  readonly permissionSync: PermissionSync;
  readonly sessionSync: SessionSync;
  private readonly events: FetchDaemonEventStream;
  private readonly hooks: ClientSyncHooks;
  private readonly restartReload: RestartAutoReloadOptions | undefined;
  /** Pending "lost" notice for the current outage; see `trackOutage`. */
  private outageTimer: ReturnType<typeof setTimeout> | undefined;
  private outageOpen = false;
  private everLive = false;
  private stopOutageTracking: (() => void) | undefined;
  private recoverySupportedValue = false;
  private subagentConversationSupportedValue = false;
  private scopeTicketValue = 0;
  private selectionTicket = 0;
  private modelTicketValue = 0;
  private modelRead:
    | {
        scope: number;
        promise: ReturnType<UiBackendClient["getCurrentModel"]>;
      }
    | undefined;
  private indexTicket = 0;
  private controlTicket = 0;
  private historyTicket = 0;
  private controlValue: UiSessionControl | null = null;
  private readonly permissionHandlers = new Set<{
    handler: (event: UiPermissionEvent) => void;
    onError?: (error: unknown) => void;
  }>();
  private readonly fileHandlers = new Set<(event: FilesSseEvent) => void>();
  private connectionGeneration = 0;
  private transportLive = false;
  private readonly eventHandlers = new Set<UiEventHandler>();
  private readonly lifecycleController = new AbortController();
  private connectPromise: Promise<void> | undefined;
  private connected = false;
  private closedValue = false;
  private registered = false;
  private markRegistered: () => void = () => undefined;
  private readonly registration: Promise<void>;

  constructor(input: {
    readonly config: OhbabyBootstrapConfig;
    readonly events: FetchDaemonEventStream;
    readonly http: DaemonHttpClient;
    readonly store: OhbabyWebStore;
    readonly hooks: ClientSyncHooks;
    readonly autoReloadOnRestart?: boolean | RestartAutoReloadOptions;
  }) {
    this.config = input.config;
    this.events = input.events;
    this.http = input.http;
    this.store = input.store;
    this.hooks = input.hooks;
    this.registration = new Promise((resolve, reject) => {
      this.markRegistered = resolve;
      this.signal.addEventListener(
        "abort",
        () => {
          reject(this.signal.reason as Error);
        },
        { once: true },
      );
    });
    // Closing with nobody waiting is not an error.
    this.registration.catch(() => undefined);
    this.restartReload =
      input.autoReloadOnRestart === true
        ? {}
        : input.autoReloadOnRestart === false
          ? undefined
          : input.autoReloadOnRestart;
    this.sessionSync = createSessionSync({
      query: async (scope, signal) =>
        (await this.http.getSessionView({ ...scope, signal })).view,
      onChange: (state) => {
        if (this.closedValue) return;
        const becameReady =
          state.status === "ready" &&
          this.store.getSnapshot().sessionSync.status !== "ready";
        this.store.setSessionSync(state);
        // A page asked for before a rebaseline describes the old baseline; its
        // revision can equal the new one, so drop it by ticket instead.
        if (state.status !== "ready") {
          ++this.historyTicket;
          if (this.store.getSnapshot().historyState === "loading")
            this.store.setHistoryState("ready");
        }
        if (becameReady) void this.refreshControl();
      },
      textFlushMs: TEXT_FLUSH_MS,
    });
    let validatedPermissionScope: string | undefined;
    this.permissionSync = createPermissionSync({
      query: async (binding, signal) => {
        const scope = JSON.stringify([
          binding.permissionEpoch,
          binding.rootSessionId,
          binding.bindingGeneration,
        ]);
        if (validatedPermissionScope !== scope) {
          const index = await this.http.getSessionIndex({ signal });
          const selected = index.sessions.find(
            (session) => session.id === binding.rootSessionId,
          );
          if (!selected || selected.parentId || selected.isSubagent) {
            throw new Error(t("client.returnMain"));
          }
          validatedPermissionScope = scope;
        }
        return (await this.http.getPermissionSnapshot({ ...binding, signal }))
          .snapshot;
      },
      onChange: (state) => {
        this.store.setPermissionSync(state);
      },
    });
  }

  get closed(): boolean {
    return this.closedValue;
  }
  // A method, not the getter, so narrowing does not survive an await.
  private isClosed(): boolean {
    return this.closedValue;
  }
  get signal(): AbortSignal {
    return this.lifecycleController.signal;
  }
  get binding(): UiPermissionBinding | null {
    return this.permissionSync.getState().binding ?? null;
  }
  get recoverySupported(): boolean {
    return this.recoverySupportedValue;
  }
  get subagentConversationSupported(): boolean {
    return this.subagentConversationSupportedValue;
  }
  /** Changes whenever the selected session binding changes. */
  get scopeTicket(): number {
    return this.scopeTicketValue;
  }
  get control(): UiSessionControl | null {
    return this.controlValue;
  }
  get modelTicket(): number {
    return this.modelTicketValue;
  }
  /** Model writes and reads share one ticket so the latest one wins. */
  nextModelTicket(): number {
    return ++this.modelTicketValue;
  }

  /**
   * Settles once the server knows this client; it refuses client-scoped reads
   * before that. The page shows a new client while it still connects, so what
   * mounts with it waits here. Closing the client rejects.
   */
  whenRegistered(): Promise<void> {
    return this.registration;
  }

  async connect(): Promise<void> {
    if (this.closedValue) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    if (this.connected) {
      return;
    }
    this.connectPromise = this.doConnect().finally(() => {
      this.connectPromise = undefined;
    });
    return this.connectPromise;
  }

  private async doConnect(): Promise<void> {
    this.connected = true;
    this.stopOutageTracking ??= this.store.subscribe(() => {
      this.trackOutage();
    });
    this.store.setConnectionState("connecting");
    this.store.setError(null);
    try {
      const intent = this.config.startupIntent;
      const probe = intent?.initialPermission?.level === "auto-review";
      const options = { signal: this.lifecycleController.signal };
      let registration = await this.http.registerClient(
        {
          startupIntent: probe
            ? { ...intent, initialPermission: undefined }
            : intent,
        },
        options,
      );
      if (probe) {
        if (registration.autoReview !== true)
          throw new Error(t("client.reviewUpgrade"));
        registration = await this.http.registerClient(
          { startupIntent: intent },
          options,
        );
      }
      if (this.isClosed()) return;
      this.registered = true;
      this.markRegistered();
      if (typeof window !== "undefined")
        window.addEventListener("pagehide", this.onPageHide);
      this.store.setSessionSettingsSupported(
        registration.sessionSettings === true,
        registration.autoReview === true,
      );
      if (
        registration.rootSessionId === null &&
        this.config.startupIntent?.initialPermission
      )
        this.store.setDraftPermission(
          this.config.startupIntent.initialPermission,
        );
      await this.events.start({
        onConnectionState: (state) => {
          if (this.closedValue) return;
          if (state === "live") {
            if (!this.transportLive) this.connectionGeneration += 1;
            this.transportLive = true;
            this.store.setError(null);
          } else {
            this.transportLive = false;
            this.permissionSync.disconnect();
            this.sessionSync.disconnect();
            this.clearControl();
            this.notifyConversationResync(true);
          }
          this.store.setConnectionState(state);
        },
        onError: (error) => {
          if (this.closedValue) return;
          if (error instanceof DaemonEventsRejectedError) {
            // Set first: clearing "lost" before it would reopen an outage.
            this.store.setConnectionNotice("restarted");
            this.endOutage();
            if (this.restartReload) {
              tryAutoReloadOnRestart(this.restartReload);
            }
          }
          this.transportLive = false;
          this.permissionSync.disconnect();
          this.sessionSync.disconnect();
          this.clearControl();
          this.notifyConversationResync(true);
          this.store.setError(error.message);
        },
        onEvent: (event) => {
          this.handleSseEvent(event.payload, event.id);
        },
      });
      if (this.isClosed()) return;
    } catch (error) {
      this.connected = false;
      if (!this.isClosed()) {
        this.store.setError(
          error instanceof Error ? error.message : String(error),
        );
        this.store.setConnectionState("disconnected");
      }
      await this.events.close();
      throw error;
    }
    // History and model failures do not own the transport or approval readiness.
  }

  /** Tries the event stream again now, on the same loop. */
  reconnectNow(): void {
    this.events.wake();
  }

  refreshBinding(): void {
    this.events.refreshBinding();
  }

  /**
   * The page says the connection is lost only after it has stayed down for a
   * while: brief drops keep the header's Reconnecting. The outage starts at
   * the first drop after the page was live and ends once the transport is
   * live and the conversation is no longer re-syncing, so a hello that drops
   * again does not restart the clock. The stream keeps retrying throughout.
   */
  private trackOutage(): void {
    if (this.closedValue) return;
    const snapshot = this.store.getSnapshot();
    if (snapshot.connectionState === "disconnected") {
      this.endOutage();
      return;
    }
    if (snapshot.connectionNotice === "restarted") return;
    // The transport flag flips before the store hears about a drop.
    if (this.transportLive && snapshot.connectionState === "live") {
      this.everLive = true;
      if (snapshot.sessionSync.status !== "syncing") this.endOutage();
      return;
    }
    if (!this.everLive || this.outageOpen) return;
    this.outageOpen = true;
    this.outageTimer = setTimeout(() => {
      this.outageTimer = undefined;
      if (
        !this.closedValue &&
        this.store.getSnapshot().connectionNotice !== "restarted"
      )
        this.store.setConnectionNotice("lost");
    }, CONNECTION_LOST_AFTER_MS);
  }

  private endOutage(): void {
    clearTimeout(this.outageTimer);
    this.outageTimer = undefined;
    this.outageOpen = false;
    if (this.store.getSnapshot().connectionNotice === "lost")
      this.store.setConnectionNotice(null);
  }

  /**
   * Leaving the page is an explicit exit. A page kept for back/forward may
   * return, so that one counts as a dropped connection instead.
   */
  private readonly onPageHide = (event: PageTransitionEvent): void => {
    if (!event.persisted) void this.close();
  };

  async close(): Promise<void> {
    if (typeof window !== "undefined")
      window.removeEventListener("pagehide", this.onPageHide);
    if (this.registered && !this.closedValue)
      // Without an answer the daemon lets go by itself after a few seconds.
      void this.http.releaseClient().catch(() => undefined);
    this.closedValue = true;
    this.connected = false;
    clearTimeout(this.outageTimer);
    this.stopOutageTracking?.();
    this.stopOutageTracking = undefined;
    this.store.setConnectionNotice(null);
    this.lifecycleController.abort();
    this.permissionSync.dispose();
    this.sessionSync.dispose();
    this.permissionHandlers.clear();
    this.fileHandlers.clear();
    this.store.clearCommands();
    await this.events.close();
    this.store.setConnectionState("disconnected");
  }

  refreshUnrelatedViews(): void {
    void this.refreshModel();
    void this.refreshIndex();
  }

  /** The store and thinking control share the same in-flight metadata read. */
  getCurrentModel(): ReturnType<UiBackendClient["getCurrentModel"]> {
    const scope = this.scopeTicketValue;
    if (this.modelRead?.scope === scope) return this.modelRead.promise;
    const ticket = this.nextModelTicket();
    const promise = this.whenRegistered()
      .then(() =>
        this.http.getCurrentModel({
          signal: this.lifecycleController.signal,
        }),
      )
      .then(({ model }) => {
        if (
          !this.closedValue &&
          ticket === this.modelTicketValue &&
          scope === this.scopeTicketValue
        )
          this.store.setCurrentModel(model);
        return model;
      })
      .finally(() => {
        if (this.modelRead?.promise === promise) this.modelRead = undefined;
      });
    this.modelRead = { scope, promise };
    return promise;
  }

  private async refreshModel(): Promise<void> {
    const pending = this.getCurrentModel();
    const ticket = this.modelTicketValue;
    const scope = this.scopeTicketValue;
    try {
      await pending;
    } catch (error) {
      if (
        !this.closedValue &&
        ticket === this.modelTicketValue &&
        scope === this.scopeTicketValue
      )
        this.store.setError(errorMessage(error));
    }
  }

  async refreshIndex(): Promise<void> {
    const ticket = ++this.indexTicket;
    const scope = this.scopeTicketValue;
    try {
      const sessions = await this.getSessionIndex();
      if (
        !this.closedValue &&
        ticket === this.indexTicket &&
        scope === this.scopeTicketValue
      )
        this.store.setSessionIndex(sessions);
    } catch (error) {
      if (
        !this.closedValue &&
        ticket === this.indexTicket &&
        scope === this.scopeTicketValue
      )
        this.store.setError(errorMessage(error));
    }
  }

  async getSessionIndex(): ReturnType<UiBackendClient["getSessionIndex"]> {
    return (
      await this.http.getSessionIndex({
        signal: this.lifecycleController.signal,
      })
    ).sessions;
  }

  acceptBinding(
    binding: UiPermissionBinding & {
      readonly runtimeEpoch?: string;
      readonly sessionRecoveryVersion?: number;
      readonly sessionSettings?: boolean;
      readonly autoReview?: boolean;
      readonly subagentConversationVersion?: number;
    },
    fromHello = false,
  ): void {
    if (
      typeof binding.permissionEpoch !== "string" ||
      !Number.isSafeInteger(binding.bindingGeneration) ||
      (binding.rootSessionId !== null &&
        typeof binding.rootSessionId !== "string")
    ) {
      this.permissionSync.disconnect();
      this.store.setError(
        "Permission subscription binding is missing or invalid",
      );
      return;
    }
    const previous = this.permissionSync.getState().binding;
    if (
      previous &&
      ((!fromHello && previous.permissionEpoch !== binding.permissionEpoch) ||
        (previous.permissionEpoch === binding.permissionEpoch &&
          previous.bindingGeneration > binding.bindingGeneration))
    )
      return;
    if (fromHello)
      this.store.setSessionSettingsSupported(
        binding.sessionSettings === true,
        binding.autoReview === true,
      );
    const changed =
      previous?.rootSessionId !== binding.rootSessionId ||
      previous.bindingGeneration !== binding.bindingGeneration ||
      previous.permissionEpoch !== binding.permissionEpoch;
    if (changed) {
      ++this.scopeTicketValue;
      ++this.historyTicket;
      this.clearControl();
    } else if (!fromHello) {
      // Same scope (for example New session reusing the current empty session,
      // or a prompt receipt): the live chat and approval subscriptions are
      // still valid, so restarting them would only flash a recovery state.
      const sync = this.sessionSync.getState();
      if (this.transportLive && binding.rootSessionId) {
        if (sync.status === "error") this.sessionSync.retry();
        else if (sync.status === "idle")
          this.sessionSync.begin(
            this.currentScope(),
            this.connectionGeneration,
          );
      }
      if (
        this.transportLive &&
        this.permissionSync.getState().status === "error"
      )
        this.permissionSync.retry();
      void this.refreshControl();
      this.hooks.onScopeReady();
      this.refreshUnrelatedViews();
      return;
    }
    if (this.transportLive)
      this.permissionSync.begin(binding, this.connectionGeneration);
    if (binding.sessionRecoveryVersion !== undefined || fromHello) {
      this.recoverySupportedValue =
        binding.sessionRecoveryVersion === 1 &&
        binding.runtimeEpoch === binding.permissionEpoch;
    }
    if (binding.subagentConversationVersion !== undefined || fromHello)
      this.subagentConversationSupportedValue =
        binding.subagentConversationVersion === 1 &&
        binding.runtimeEpoch === binding.permissionEpoch;
    if (!this.recoverySupportedValue) {
      this.sessionSync.disconnect();
      this.store.setSessionSync({
        status: "error",
        scope: null,
        attempts: 0,
        error: t("client.recovery"),
      });
      return;
    }
    if (this.transportLive)
      this.sessionSync.begin(this.currentScope(), this.connectionGeneration);
    void this.refreshControl();
    this.hooks.onScopeReady();
    this.refreshUnrelatedViews();
    if (fromHello) this.notifyConversationResync(false);
  }

  private notifyConversationResync(disconnected: boolean): void {
    const binding = this.permissionSync.getState().binding;
    if (!binding) return;
    this.notifyUiEvent({
      type: "session.resync-required",
      runtimeEpoch: binding.permissionEpoch,
      sessionId: binding.rootSessionId,
      bindingGeneration: binding.bindingGeneration,
      connectionGeneration: this.connectionGeneration,
      disconnected,
    });
  }

  currentScope(): UiSessionScope | null {
    const binding = this.permissionSync.getState().binding;
    return binding?.rootSessionId
      ? {
          sessionId: binding.rootSessionId,
          runtimeEpoch: binding.permissionEpoch,
          bindingGeneration: binding.bindingGeneration,
        }
      : null;
  }

  private clearControl(): void {
    ++this.controlTicket;
    this.controlValue = null;
    this.store.setSessionControl(null);
  }

  async refreshControl(): Promise<void> {
    const scope = this.currentScope();
    if (!this.transportLive || !this.recoverySupportedValue || !scope) {
      this.clearControl();
      return;
    }
    const scopeTicket = this.scopeTicketValue;
    const ticket = ++this.controlTicket;
    try {
      const control = (
        await this.http.getSessionControl({
          ...scope,
          signal: this.lifecycleController.signal,
        })
      ).control;
      if (
        this.closedValue ||
        scopeTicket !== this.scopeTicketValue ||
        ticket !== this.controlTicket
      )
        return;
      if (
        control.runtimeEpoch !== scope.runtimeEpoch ||
        control.sessionId !== scope.sessionId ||
        control.rootSessionId !== scope.sessionId ||
        control.bindingGeneration !== scope.bindingGeneration
      )
        throw new Error(t("client.scope"));
      this.controlValue = control;
      this.store.setSessionControl(control);
    } catch {
      if (
        !this.closedValue &&
        scopeTicket === this.scopeTicketValue &&
        ticket === this.controlTicket
      )
        this.clearControl();
    }
  }

  retrySession(): void {
    this.sessionSync.retry();
    void this.refreshControl();
  }

  /** Resolves true when a page moved the cursor or no earlier page remains. */
  async loadEarlierHistory(): Promise<boolean> {
    const state = this.sessionSync.getState();
    const scope = this.currentScope();
    if (!scope || state.status !== "ready" || !state.view) return false;
    const stored = this.store.getSnapshot();
    const before = stored.historyStale
      ? state.view.history.before
      : stored.historyBefore;
    if (!before) {
      if (!stored.historyStale) return false;
      // The live window already holds the whole session: an empty last page
      // clears the stale pages through the usual install path.
      return this.store.installSessionHistory({
        version: state.view.version,
        bindingGeneration: state.view.bindingGeneration,
        messages: [],
        runs: [],
        prompts: [],
        hasMore: false,
        reasoningMissing: false,
      });
    }
    const ticket = ++this.historyTicket;
    const scopeTicket = this.scopeTicketValue;
    this.store.setHistoryState("loading");
    try {
      const history: UiSessionHistory = (
        await this.http.getSessionHistory({
          ...scope,
          before,
          signal: this.lifecycleController.signal,
        })
      ).history;
      const current = this.sessionSync.getState().view;
      if (
        this.closedValue ||
        scopeTicket !== this.scopeTicketValue ||
        ticket !== this.historyTicket
      )
        return false;
      if (
        !current ||
        history.bindingGeneration !== scope.bindingGeneration ||
        !sameSessionGeneration(history.version, current.version)
      )
        throw new Error(t("client.history"));
      // The page may already hold text the store has not been told about.
      this.sessionSync.flush();
      const installed = this.store.installSessionHistory(history);
      this.store.setHistoryState("ready");
      return installed && (history.before !== before || !history.hasMore);
    } catch (error) {
      if (
        !this.closedValue &&
        scopeTicket === this.scopeTicketValue &&
        ticket === this.historyTicket
      )
        this.store.setHistoryState("error", errorMessage(error));
      return false;
    }
  }

  async createSession(
    input?: Parameters<UiBackendClient["createSession"]>[0],
  ): ReturnType<UiBackendClient["createSession"]> {
    const ticket = ++this.selectionTicket;
    const response = await this.http.createSession(input);
    if (!this.closedValue && ticket === this.selectionTicket)
      this.acceptBinding(response);
    this.refreshUnrelatedViews();
    return { ...response.session, created: response.created };
  }

  async selectSession(sessionId: string): Promise<void> {
    const ticket = ++this.selectionTicket;
    const response = await this.http.selectSession(sessionId);
    if (!this.closedValue && ticket === this.selectionTicket)
      this.acceptBinding(response);
    this.refreshUnrelatedViews();
  }

  subscribePermissionEvents(
    handler: (event: UiPermissionEvent) => void,
    onError?: (error: unknown) => void,
  ): UiUnsubscribe {
    const subscription = { handler, onError };
    this.permissionHandlers.add(subscription);
    return () => {
      this.permissionHandlers.delete(subscription);
    };
  }

  subscribeEvents(handler: UiEventHandler): UiUnsubscribe {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  subscribeFileEvents(handler: (event: FilesSseEvent) => void): () => void {
    this.fileHandlers.add(handler);
    return () => {
      this.fileHandlers.delete(handler);
    };
  }

  private handleSseEvent(event: WebSseEvent, seqNum: number | undefined): void {
    if (this.closedValue) {
      return;
    }
    switch (event.type) {
      case "hello":
        this.store.resetSessionOccupancy(
          event.rootSessionId,
          event.sessionOccupied === true,
        );
        this.acceptBinding(event, true);
        return;
      case "error":
        this.store.setError(event.message);
        return;
      case "resync-required":
        this.permissionSync.resync();
        this.sessionSync.resync();
        this.notifyConversationResync(false);
        return;
      case "files.changed":
      case "files.scope-changed": {
        let failed = false;
        for (const handler of Array.from(this.fileHandlers)) {
          try {
            handler(event);
          } catch {
            failed = true;
          }
        }
        if (failed) reportEventSubscriberFailure();
        return;
      }
      case "ui.event": {
        if (
          event.event.type === "permission.requested" ||
          event.event.type === "permission.resolved" ||
          event.event.type === "permission.unavailable" ||
          event.event.type === "permission.resync-required"
        ) {
          this.permissionSync.receive(event.event);
          for (const subscription of this.permissionHandlers) {
            try {
              subscription.handler(event.event);
            } catch (error) {
              this.permissionHandlers.delete(subscription);
              try {
                subscription.onError?.(error);
              } catch {
                // A failed observer must not interrupt the live event reader.
              }
            }
          }
          return;
        }
        if (
          event.event.type === "session.changed" ||
          event.event.type === "session.unavailable"
        ) {
          if (event.event.type === "session.changed")
            this.store.invalidateSessionHistory(event.event);
          this.sessionSync.receive(event.event);
          if (event.event.type === "session.changed" && event.event.runs)
            void this.refreshControl();
          this.notifyUiEvent(event.event);
          if (
            seqNum !== undefined &&
            Number.isSafeInteger(seqNum) &&
            seqNum >= 0
          )
            this.events.setLastEventId(seqNum);
          return;
        }
        // Told to this client alone and never replayed, so it has no id.
        if (event.event.type === "session.occupancy.updated") {
          this.store.setSessionOccupied(
            event.event.sessionId,
            event.event.occupied,
          );
          return;
        }
        // Pending questions accompany the binding of a newly joined window.
        // They have no replay cursor. Live questions keep their sequence id.
        if (
          event.event.type === "interaction.requested" &&
          seqNum === undefined
        ) {
          this.notifyUiEvent(event.event);
          return;
        }
        if (event.event.type === "session.index.invalidated") {
          void this.refreshIndex();
          return;
        }
        if (event.event.type === "model.invalidated") {
          // An earlier read may predate this change. Start a fresh one;
          // subscribers notified below will join it.
          this.modelRead = undefined;
          void this.refreshModel();
          this.notifyUiEvent(event.event);
          return;
        }
        if (event.event.type === "settings.changed") {
          this.notifyUiEvent(event.event);
          if (
            seqNum !== undefined &&
            Number.isSafeInteger(seqNum) &&
            seqNum >= 0
          )
            this.events.setLastEventId(seqNum);
          return;
        }
        if (event.event.type === "session.resync-required") {
          this.sessionSync.resync();
          this.notifyUiEvent(event.event);
          return;
        }
        if (
          event.event.type === "subagent.conversation.changed" ||
          event.event.type === "subagent.conversation.unavailable"
        ) {
          if (
            seqNum === undefined ||
            !Number.isSafeInteger(seqNum) ||
            seqNum < 0
          ) {
            this.store.setError("Daemon event is missing a valid sequence id");
            return;
          }
          this.notifyUiEvent(event.event);
          this.events.setLastEventId(seqNum);
          return;
        }
        if (event.event.type === "snapshot.replaced") return;
        if (
          [
            "message.appended",
            "message.updated",
            "message.part.delta",
            "message.reasoning.delta",
            "message.reasoning.end",
            "session.updated",
            "session.archived",
            "run.updated",
            "run.interrupted",
            "prompt.submitted",
            "prompt.updated",
            "todo.updated",
            "goal.updated",
            "context.window.updated",
          ].includes(event.event.type)
        ) {
          this.notifyUiEvent(event.event);
          return;
        }
        if (
          seqNum === undefined ||
          !Number.isSafeInteger(seqNum) ||
          seqNum < 0
        ) {
          this.store.setError("Daemon event is missing a valid sequence id");
          return;
        }
        if (this.dispatchUiEvent(event.event, seqNum, "incremental"))
          this.events.setLastEventId(seqNum);
      }
    }
  }

  private notifyUiEvent(event: Parameters<UiEventHandler>[0]): void {
    let failed = false;
    for (const handler of this.eventHandlers) {
      try {
        handler(event);
      } catch {
        failed = true;
      }
    }
    if (failed) reportEventSubscriberFailure();
  }

  private dispatchUiEvent(
    event: Parameters<UiEventHandler>[0],
    seqNum: number,
    source: "incremental" | "snapshot-barrier",
  ): boolean {
    if (!this.store.applyEvent(event, seqNum, source)) return false;
    if (event.type === "command.catalog.updated") {
      this.hooks.onCommandCatalogUpdated();
    }
    let subscriberFailed = false;
    for (const handler of Array.from(this.eventHandlers)) {
      try {
        handler(event);
      } catch {
        subscriberFailed = true;
      }
    }
    if (subscriberFailed) {
      reportEventSubscriberFailure();
    }
    return true;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

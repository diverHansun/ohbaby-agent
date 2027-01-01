import { emitDiagnosticSafely } from "../../observability/emit.js";
import { DaemonForbiddenError } from "../../coordination/client-view.js";
import { SshManagement } from "../../coordination/ssh-management.js";
import { remoteWorkspaceSummary } from "ohbaby-agent";
import { ExternalOpenService } from "../../files/external-open.js";
import {
  externalOpenGate,
  registerOpenTargetsRoute,
} from "../../protocols/web/routes/files.js";
import { stat } from "node:fs/promises";
import {
  FileGenerationRegistry,
  fileWorkspaces,
} from "../../files/generation.js";
import { dirname } from "node:path";
import { homedir } from "node:os";
import { readJsonWithLimit } from "../../protocols/web/request-helpers.js";
import { registerGlobalSettingsRoutes } from "../../protocols/web/routes/global-settings.js";
import type {
  InstanceSettingsReader,
  InstanceSettingsControl,
  SettingsDomain,
} from "ohbaby-agent";
import {
  isLoopbackHost,
  parseMarkSessionSeenInput,
  REQUEST_DIRECTORY_ENCODING_HEADER,
  REQUEST_DIRECTORY_ENCODING_PERCENT_UTF8,
  REQUEST_DIRECTORY_HEADER,
  SSH_MANAGEMENT_HEADER,
  type UiWorkspaceSelection,
  type TerminalCreateRequest,
  type TerminalInfo,
  type TerminalOwner,
  type UiSessionActiveOwner,
  type UiGlobalSession,
  type UiGlobalSessionPage,
  type UiSessionSearchPage,
  type UiSessionArchiveImpact,
  type UiBackendClient,
} from "ohbaby-sdk";
import {
  normalizeWorkspaceSelection,
  bindTerminalDraft,
  SshRequestError,
  type RemoteSessionWorkspace,
  assertArchivedRoot,
  assertSessionRoot,
  interactionCleanupFailure,
  type PersistentUiBackendClient,
  countSessionFiles,
  KeyLockManager,
  prepareExecutionDirectory,
  resolveSessionOwnerId,
  sessionExecutionTarget,
  sessionTargetWorkingDirectory,
  createSessionIdGenerator,
  SessionArchiveError,
  SessionMovedError,
  createShutdownOptions,
  collectCleanup,
  ensureDefaultDirectory,
  refreshStaleModelMetadata,
  disposeSilentModelMetadataRefreshes,
  isDefaultDirectory,
  type CoreSession,
  type GlobalSession,
  type SessionWorkspaceMovePlan,
  type CleanupResult,
  type CleanupTaskResult,
  type ShutdownOptions,
  type Logger,
  type UiPromptQueueExecutionPort,
  type WorkspaceRegistryStore,
} from "ohbaby-agent";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import {
  createDaemonServerApp,
  type DaemonServerAppHandle,
} from "../../app/create-app.js";
import { PermissionRouter } from "../../coordination/permission-router.js";
import {
  listenToNodeServer,
  type NodeListenHandle,
} from "../../transport/node-listen.js";
import { SharedService, type ExitItem } from "./shared-service.js";
import { registerIdleShutdownRoute } from "../../protocols/web/routes/system.js";
import {
  MAINTENANCE_ADMISSION_MESSAGE,
  MaintenanceAdmission,
} from "../../coordination/maintenance-admission.js";
import { InstanceStore } from "../instance-store.js";
import {
  createDirectoryBrowser,
  DirectoryBrowserError,
  type DirectoryBrowser,
} from "../directory-browser.js";
import {
  resolveWorkspaceScope,
  WorkspaceScopeError,
} from "../workspace-scope.js";
import { isAuthorizedDaemonRequest } from "../../auth/token.js";
import { isAllowedDaemonHost } from "../../auth/host-check.js";
import { TerminalError } from "../../terminal/errors.js";
import {
  TerminalManager,
  type TerminalLocation,
} from "../../terminal/terminal-manager.js";
import {
  registerTerminalRoutes,
  createTerminalWebSocketTransport,
} from "../../protocols/web/routes/terminals.js";
import {
  moveSessionWorkspace,
  type GlobalSessionCatalog,
} from "../../coordination/session-workspace-move.js";
import {
  globalSessionErrorStatus,
  parseGlobalSessionLimit,
  parseGlobalSessionStatus,
  parseSessionSearchOrder,
  parseSessionWorkspaceUpdate,
  toUiGlobalSession,
  toUiGlobalSessionPage,
  toUiSessionSearchPage,
} from "../../protocols/global-sessions.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4096;

export interface DaemonHttpServerOptions {
  readonly backend: WorkspaceBackend;
  readonly enableSilentModelMetadataRefresh?: boolean;
  /** Shares shutdown cancellation with the execution backends in daemon/main. */
  readonly modelMetadataRefreshController?: AbortController;
  readonly authToken?: string;
  readonly clientDisconnectRetentionMs?: number;
  readonly createSessionId?: () => string;
  readonly createWorkspaceBackend?: (
    scopeKey: string,
  ) => Promise<WorkspaceBackend> | WorkspaceBackend;
  readonly directoryBrowser?: DirectoryBrowser;
  readonly eventBufferCapacity?: number;
  readonly host?: string;
  readonly listKnownWorkspaceScopes?: () =>
    | Promise<readonly string[]>
    | readonly string[];
  readonly logger?: Logger;
  readonly now?: () => number;
  readonly sessionCatalog?: GlobalSessionCatalog;
  readonly workspaceRegistry?: WorkspaceRegistryStore;
  readonly onClientConnected?: (clientId: string) => void;
  readonly onClientDisconnected?: (clientId: string) => void;
  readonly onShutdown?: () => Promise<void> | void;
  readonly pidToken?: string;
  readonly packageVersion?: string;
  readonly diagnosticsFile?: string;
  readonly port?: number;
  readonly permissionRouter?: PermissionRouter;
  readonly scopeRoot?: string;
  readonly webAssetsDir?: string;
  readonly desktopKey?: string;
  readonly shared?: boolean;
}

export type WorkspaceBackend = UiBackendClient &
  UiPromptQueueExecutionPort &
  Partial<InstanceSettingsReader & InstanceSettingsControl> & {
    getLocalActiveRunId?(sessionId: string): Promise<string | undefined>;
    /** Persistent workspaces take over a moved session's queued prompts. */
    adoptSessionWorkspaceMove?(plan: SessionWorkspaceMovePlan): Promise<void>;
    reserveSessionDeletion?: PersistentUiBackendClient["reserveSessionDeletion"];
    notifyRemoteWorkspaceChanged?: PersistentUiBackendClient["notifyRemoteWorkspaceChanged"];
    preflightSideChatShell?(sessionId: string): Promise<void>;
    releaseSideChatShell?(sessionId: string): void;
    getActivityReasons?(): Promise<readonly string[]> | readonly string[];
    getSharedActivityReasons?(): Promise<readonly string[]>;
    /** Resolves to a synchronous read of what quitting would affect right now,
     * which returns undefined if that cannot be verified. */
    prepareExitItems?(): Promise<() => readonly ExitItem[] | undefined>;
    closeAdmission?(): void;
    dispose?(
      options?: ShutdownOptions,
    ): Promise<CleanupTaskResult> | CleanupTaskResult;
  };

export interface DaemonHttpServerHandle {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  start(): Promise<void>;
  notifySettingsChanged(domains: readonly SettingsDomain[]): Promise<void>;
  releaseSideChatShellInWorkspace(
    directory: string,
    sideChatId: string,
  ): Promise<void>;
  preflightSideChatInWorkspace(
    directory: string,
    sideChatId: string,
  ): Promise<void>;
  closeSideChatInWorkspace(
    directory: string,
    sideChatId: string,
  ): Promise<void>;
  closeAdmission?(): void;
  stop(options?: ShutdownOptions): Promise<CleanupTaskResult>;
  loadWorkspaceScopes?(scopeKeys: readonly string[]): Promise<void>;
}

export interface ActiveDaemonConnection {
  readonly clientId: string;
  readonly connectedAt: number;
  readonly scopeKey: string;
}

type NormalizedDaemonHttpServerOptions = Omit<
  DaemonHttpServerOptions,
  "createSessionId" | "directoryBrowser" | "host" | "now" | "port"
> & {
  readonly createSessionId: () => string;
  readonly directoryBrowser: DirectoryBrowser;
  readonly host: string;
  readonly now: () => number;
  readonly port: number;
};

interface WorkspaceAppInstance {
  readonly appHandle: DaemonServerAppHandle;
  readonly scopeKey: string;
  readonly backend: WorkspaceBackend;
  closeAdmission(): void;
  dispose(options?: ShutdownOptions): Promise<void>;
}

/** For a backend that cannot list its work: only being idle right now passes.
 * An asynchronous answer would be outdated by the time it arrives. */
function itemsWhenIdle(
  backend: WorkspaceBackend,
): readonly ExitItem[] | undefined {
  const reasons = backend.getActivityReasons?.() ?? [];
  if (reasons instanceof Promise) {
    void reasons.catch(() => undefined);
    return undefined;
  }
  return reasons.length ? undefined : [];
}

class DaemonHttpServer implements DaemonHttpServerHandle {
  private assertOpen(): void {
    if (this.closing) throw new Error("Daemon server is closing");
  }
  private readonly app = new Hono();
  private readonly shared?: SharedService;
  // The terminal transport is shared across instances. Resolve a client to
  // its live view instead of trusting the session ID in its attach URL.
  private readonly terminalClients = new Map<string, DaemonServerAppHandle>();
  private readonly terminalManager = new TerminalManager({
    onSshLost: (target): void => {
      this.ssh.watch.lost(target);
    },
  });
  private readonly externalOpen = new ExternalOpenService();
  private readonly ssh = new SshManagement(
    (id) => this.terminalManager.draftTarget(id),
    (target) => this.terminalManager.hasRunningSsh(target),
  );
  private readonly fileGenerations = new FileGenerationRegistry();
  // Hold through PTY spawn/termination so permanent deletion cannot race a pending owner.
  private readonly sessionLifecycle = new KeyLockManager();
  private readonly maintenanceAdmission = new MaintenanceAdmission();
  private readonly appHandle: DaemonServerAppHandle;
  private readonly instanceStore:
    | InstanceStore<WorkspaceAppInstance>
    | undefined;
  private readonly connections = new Map<
    string,
    ActiveDaemonConnection & { readonly count: number }
  >();
  private readonly modelMetadataRefreshController?: AbortController;
  private closing = false;
  private stopPromise?: Promise<CleanupResult>;
  private nodeServer: NodeListenHandle | undefined;

  constructor(private readonly options: NormalizedDaemonHttpServerOptions) {
    if (options.enableSilentModelMetadataRefresh)
      this.modelMetadataRefreshController =
        options.modelMetadataRefreshController ?? new AbortController();
    if (options.shared) {
      if (
        !options.pidToken ||
        !options.authToken ||
        !options.packageVersion ||
        !options.onShutdown
      )
        throw new Error("Shared daemon identity is incomplete.");
      this.shared = new SharedService({
        pidToken: options.pidToken,
        authToken: options.authToken,
        packageVersion: options.packageVersion,
        admission: this.maintenanceAdmission,
        reasons: (includeOtherProcesses): Promise<readonly string[]> =>
          this.activityReasons(includeOtherProcesses),
        prepareExitItems: (): Promise<() => readonly ExitItem[] | undefined> =>
          this.prepareExitItems(),
        closeAdmission: (): boolean => {
          if (this.closing) return false;
          this.closeAdmission();
          return true;
        },
        shutdown: options.onShutdown,
      });
    }
    this.appHandle = this.createApp(options.backend, options.scopeRoot);
    this.instanceStore =
      options.scopeRoot === undefined ||
      options.createWorkspaceBackend === undefined
        ? undefined
        : new InstanceStore({
            create: (scopeKey: string): Promise<WorkspaceAppInstance> =>
              this.createWorkspaceInstance(scopeKey),
          });
    this.mountRoutes();
  }

  private createApp(
    backend: WorkspaceBackend,
    scopeKey: string | undefined,
  ): DaemonServerAppHandle {
    const localManagement =
      this.options.sessionCatalog && isLoopbackHost(this.options.host);
    const handle: DaemonServerAppHandle = createDaemonServerApp({
      resolveSidebar: (context, owner) => this.resolveSidebar(context, owner),
      prepareTerminalDraft: this.options.sessionCatalog
        ? (context, selection): void => {
            const id = selection.terminalDraftId;
            if (!id) return;
            bindTerminalDraft(selection, {
              check: (target) => {
                if (
                  target &&
                  (!localManagement || !this.ssh.authorized(context))
                )
                  throw new DaemonForbiddenError("Reload the local SSH page");
                // Another viewer may have closed the last tab before admission.
                this.terminalManager.assertDraft(id, target, true);
              },
              commit: (sessionId, target) => {
                this.terminalManager.adoptDraft(id, sessionId, target);
              },
            });
          }
        : undefined,
      checkSshAccess: (context, id) => {
        if (localManagement && this.ssh.authorized(context)) return;
        const catalog = this.options.sessionCatalog;
        const session = catalog?.get(id);
        const owner = session?.sideChat?.mainSessionId ?? session?.parentId;
        if (
          session?.remoteWorkspace ||
          (owner && catalog?.get(owner)?.remoteWorkspace)
        )
          throw new DaemonForbiddenError(
            "Open this SSH session in the local ohbaby app",
          );
      },
      ssh:
        localManagement && scopeKey && isDefaultDirectory(scopeKey)
          ? this.ssh
          : undefined,
      fileGenerations: this.fileGenerations,
      externalOpen: this.externalOpen,
      ...(this.options.sessionCatalog
        ? {
            workspaceOf: (id: string) =>
              fileWorkspaces(this.options.sessionCatalog?.get(id)),
          }
        : {}),
      allowExternalOpen: isLoopbackHost(this.options.host),
      authToken: this.options.authToken,
      backend,
      clientDisconnectRetentionMs: this.options.clientDisconnectRetentionMs,
      createSessionId: this.options.createSessionId,
      eventBufferCapacity: this.options.eventBufferCapacity,
      logger: this.options.logger,
      onClientRegistered: (clientId, signal): void => {
        this.terminalClients.set(clientId, handle);
        this.shared?.registered(
          signal,
          `${scopeKey ?? ""}\u0000${clientId}`,
          () => {
            handle.expireClient(clientId);
          },
        );
      },
      onClientExpired: (clientId): void => {
        if (this.terminalClients.get(clientId) === handle)
          this.terminalClients.delete(clientId);
        this.shared?.expired(`${scopeKey ?? ""}\u0000${clientId}`);
      },
      onStreamConnected: (clientId, signal, announceShutdown): void => {
        this.shared?.connected(signal, clientId, () => {
          announceShutdown();
          handle.expireClient(clientId);
        });
      },
      onStreamDisconnected: (signal): void => {
        this.shared?.disconnected(signal);
      },
      onClientConnected: (clientId): void => {
        this.clientConnected(scopeKey, clientId);
      },
      onClientDisconnected: (clientId): void => {
        this.clientDisconnected(scopeKey, clientId);
      },
      onShutdown: this.options.onShutdown,
      ...(this.options.pidToken && this.options.onShutdown
        ? {
            tryEnterMaintenanceAdmission: () =>
              this.maintenanceAdmission.tryEnter(),
          }
        : {}),
      packageVersion: this.options.packageVersion,
      ...(scopeKey === this.options.scopeRoot
        ? {
            permissionRouter: this.options.permissionRouter,
          }
        : {}),
      ...(this.options.webAssetsDir === undefined
        ? {}
        : {
            webAssets: {
              allowTokenInjection: isLoopbackHost(this.options.host),
              issueSshToken: localManagement
                ? (): string | undefined => this.ssh.issue()
                : undefined,
              desktopKey: this.options.desktopKey,
              directory: this.options.webAssetsDir,
              ...(scopeKey === undefined
                ? {}
                : { workspaceDirectory: scopeKey }),
            },
          }),
    });
    return handle;
  }

  async notifySettingsChanged(
    domains: readonly SettingsDomain[],
  ): Promise<void> {
    const store = this.instanceStore;
    if (!store) {
      await this.options.backend.notifySettingsChanged?.(domains);
      return;
    }
    // Failed creation/delivery must not turn a completed disk save into a failure.
    await Promise.allSettled(
      store.loadedScopeKeys().map(async (key) => {
        const instance = await store.get(key);
        await instance?.backend.notifySettingsChanged?.(domains);
      }),
    );
  }

  private async createWorkspaceInstance(
    scopeKey: string,
  ): Promise<WorkspaceAppInstance> {
    const isInitialScope = scopeKey === this.options.scopeRoot;
    const backend = isInitialScope
      ? this.options.backend
      : await this.options.createWorkspaceBackend?.(scopeKey);
    if (!backend) {
      throw new Error(`No backend factory is available for ${scopeKey}`);
    }
    const appHandle = isInitialScope
      ? this.appHandle
      : this.createApp(backend, scopeKey);
    try {
      if (!this.closing) await appHandle.start();
    } catch (error) {
      await appHandle.dispose().catch(() => undefined);
      if (!isInitialScope) {
        await backend.dispose?.();
      }
      throw error;
    }
    return {
      appHandle,
      scopeKey,
      backend,
      closeAdmission(): void {
        backend.closeAdmission?.();
      },
      async dispose(options = createShutdownOptions()): Promise<void> {
        backend.closeAdmission?.();
        const result = await collectCleanup(options, {
          app: () => appHandle.dispose(),
          ...(isInitialScope
            ? {}
            : {
                backend: (): Promise<CleanupTaskResult> | CleanupTaskResult =>
                  backend.dispose?.(options),
              }),
        });
        if (result.status === "unconfirmed")
          throw new Error(result.errors.join("; "));
      },
    };
  }

  private mountRoutes(): void {
    this.app.use("*", async (context, next) => {
      if (!isAllowedDaemonHost(context.req.header("host"), this.options.host)) {
        return context.json(
          { ok: false, error: { message: "Forbidden Host" } },
          403,
        );
      }
      await next();
      return;
    });
    this.app.use("*", async (context, next) => {
      if (this.closing)
        return context.json(
          { ok: false, error: { message: "Daemon server is closing" } },
          503,
        );
      await next();
      return;
    });
    this.shared?.mount(this.app);
    // Installed Web is same-origin. A developer can opt in one local dev server.
    const devOrigin = process.env.OHBABY_WEB_DEV_ORIGIN;
    if (
      isLoopbackHost(this.options.host) &&
      devOrigin &&
      /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/u.test(
        devOrigin,
      )
    ) {
      const filesCors = cors({
        origin: devOrigin,
        allowMethods: ["GET", "PUT", "POST", "OPTIONS"],
        allowHeaders: [
          "Authorization",
          "Content-Type",
          "x-ohbaby-directory",
          "x-ohbaby-directory-encoding",
          "x-ohbaby-client-id",
          SSH_MANAGEMENT_HEADER,
          "x-ohbaby-files-draft",
        ],
        exposeHeaders: [
          "X-Ohbaby-File-Generation",
          "X-Ohbaby-File-Workspace",
          "X-Ohbaby-File-Size",
          "X-Ohbaby-File-Mtime",
          "Content-Disposition",
        ],
      });
      this.app.use("/v1/sessions/:id/files/*", filesCors);
      this.app.use("/v1/files/open-targets", filesCors);
      this.app.use("/v1/sessions/:id/active-owner", filesCors);
    }
    if (this.options.pidToken && this.options.onShutdown) {
      registerIdleShutdownRoute(this.app, {
        pidToken: this.options.pidToken,
        isAuthorized: (header) =>
          isAuthorizedDaemonRequest(header, this.options.authToken),
        checkIdle: (signal) => this.checkIdleShutdown(signal),
        onShutdown: this.options.onShutdown,
      });
      this.app.use("/v1/*", async (context, next) => {
        const { method, path } = context.req;
        // Like the RPC methods without admission: none of these starts work.
        const controlsExistingWork =
          method === "POST" &&
          /^\/v1\/(?:sessions\/[^/]+\/(?:abort|seen)|permissions\/[^/]+|interactions\/[^/]+\/respond)$/.test(
            path,
          );
        if (
          ["GET", "HEAD", "OPTIONS"].includes(method) ||
          controlsExistingWork ||
          !isAuthorizedDaemonRequest(
            context.req.header("authorization"),
            this.options.authToken,
          )
        ) {
          return next();
        }
        const release = this.maintenanceAdmission.tryEnter();
        if (!release)
          return context.json(
            { ok: false, error: { message: MAINTENANCE_ADMISSION_MESSAGE } },
            503,
          );
        try {
          await next();
        } finally {
          release();
        }
      });
    }
    const localApps = {
      externalOpen: this.externalOpen,
      allowExternalOpen: isLoopbackHost(this.options.host),
      isAuthorized: (header: string | undefined): boolean =>
        isAuthorizedDaemonRequest(header, this.options.authToken),
    };
    registerOpenTargetsRoute(this.app, localApps);
    if (!localApps.allowExternalOpen) {
      // A remote listener rejects local launches before resolving any workspace.
      this.app.use(
        "/v1/sessions/:id/files/open",
        async (context, next) =>
          externalOpenGate(
            localApps.isAuthorized(context.req.header("authorization")),
            false,
          ) ?? next(),
      );
    }
    const catalog = this.options.sessionCatalog;
    registerTerminalRoutes(this.app, {
      manager: this.terminalManager,
      authorizedSsh: (token) => this.ssh.supportsToken(token),
      authorizedOwner: this.authorizedTerminalOwner,
      host: this.options.host,
      authToken: this.options.authToken,
      resolveDraft: async (context, draft) =>
        this.terminalDraftLocation(context, draft),
      createForSession: catalog
        ? (id, size, context): Promise<TerminalInfo> =>
            this.createSessionTerminal(catalog, id, size, context)
        : undefined,
    });
    this.app.get("/v1/sessions/:sessionId/active-owner", (context) =>
      this.sessionActiveOwner(context),
    );
    this.app.get("/v1/sessions/:sessionId/archive-impact", (context) =>
      this.sessionArchiveImpact(context),
    );
    if (!this.instanceStore) {
      this.app.all("*", (context) => this.appHandle.app.fetch(context.req.raw));
      return;
    }

    registerGlobalSettingsRoutes(this.app, {
      isAuthorized: (header) =>
        isAuthorizedDaemonRequest(header, this.options.authToken),
      loadedDirectories: () => this.instanceStore?.loadedScopeKeys() ?? [],
      notify: (domains) => this.notifySettingsChanged(domains),
      modelMetadataRefreshSignal: this.modelMetadataRefreshController?.signal,
      packageVersion: this.options.packageVersion,
      diagnosticsFile: this.options.diagnosticsFile,
      logDirectory: this.options.diagnosticsFile
        ? dirname(this.options.diagnosticsFile)
        : undefined,
    });

    this.app.get("/v1/scopes", (context) => this.listScopes(context));
    this.app.post("/v1/scopes/open", (context) => this.openScope(context));
    this.app.post("/v1/scopes/hide", (context) => this.hideScope(context));
    this.app.get("/v1/directory-picker/roots", (context) =>
      this.listDirectoryPickerRoots(context),
    );
    this.app.post("/v1/directory-picker/list", (context) =>
      this.listDirectoryPickerDirectory(context),
    );
    this.app.post("/v1/ssh", (context) => {
      const denied = this.directoryBrowserForbidden(context);
      if (denied) return denied;
      if (!this.options.sessionCatalog) return context.notFound();
      return this.ssh.handle(
        context,
        this.fileGenerations,
        (id, write) => this.sessionLifecycle.exclusive(id, write),
        async (saved) => {
          // Only notify an existing default instance. Updating a binding must
          // never launch an instance, connect to SSH or restart the last run.
          const backend =
            saved.workingDirectory === this.options.scopeRoot
              ? this.options.backend
              : (await this.instanceStore?.get(saved.workingDirectory))
                  ?.backend;
          backend?.notifyRemoteWorkspaceChanged?.(saved);
        },
      );
    });
    this.app.get("/v1/connections", (context) => this.listConnections(context));
    this.app.get("/v1/sessions/search", (context) =>
      this.searchGlobalSessions(context),
    );
    this.app.get("/v1/sessions", (context) => this.listGlobalSessions(context));
    this.app.post("/v1/sessions/:sessionId/workspace", (context) =>
      this.moveSessionWorkspace(context),
    );
    this.app.post("/v1/sessions/:sessionId/seen", (context) =>
      this.markSessionSeen(context),
    );
    this.app.post("/v1/sessions/:sessionId/unarchive", (context) =>
      this.restoreArchivedSession(context),
    );
    this.app.delete("/v1/sessions/:sessionId/active", (context) =>
      this.deleteActiveSession(context),
    );
    this.app.delete("/v1/sessions/:sessionId", (context) =>
      this.deleteArchivedSession(context),
    );
    // A retired global endpoint must not fall through to scoped dispatch,
    // which would otherwise require a request-directory header and return 400.
    this.app.post("/v1/sessions/:sessionId/project", (context) =>
      context.notFound(),
    );
    const dispatch = (context: Context): Promise<Response> =>
      this.dispatchWorkspaceRequest(context);
    this.app.all("/api/rpc", dispatch);
    this.app.all("/api/rpc/prompt-images", dispatch);
    this.app.all("/api/events", dispatch);
    this.app.all("/v1", dispatch);
    this.app.all("/v1/*", dispatch);
    this.app.all("*", (context) => this.appHandle.app.fetch(context.req.raw));
  }

  private checkIdleShutdown(signal: AbortSignal): Promise<readonly string[]> {
    return this.maintenanceAdmission.check(
      signal,
      () => this.activityReasons(true),
      () => {
        if (this.closing) return false;
        this.closeAdmission();
        return true;
      },
    );
  }

  private async loadedInstances(): Promise<
    readonly (WorkspaceAppInstance | undefined)[]
  > {
    const store = this.instanceStore;
    return store
      ? Promise.all(store.loadedScopeKeys().map(async (key) => store.get(key)))
      : [];
  }

  /** One workspace can start work while another is still being prepared, so
   * nothing is read until all of them are ready. */
  private async prepareExitItems(): Promise<
    () => readonly ExitItem[] | undefined
  > {
    const workspaces = new Map<
      WorkspaceBackend,
      Pick<WorkspaceAppInstance, "appHandle"> & { readonly scopeKey?: string }
    >([
      [
        this.options.backend,
        { appHandle: this.appHandle, scopeKey: this.options.scopeRoot },
      ],
    ]);
    for (const instance of await this.loadedInstances())
      if (instance && !workspaces.has(instance.backend))
        workspaces.set(instance.backend, instance);
    const prepared = await Promise.all(
      [...workspaces].map(async ([backend, { appHandle, scopeKey = "" }]) => ({
        read:
          (await backend.prepareExitItems?.()) ??
          ((): readonly ExitItem[] | undefined => itemsWhenIdle(backend)),
        appHandle,
        scopeKey,
      })),
    );
    return () => {
      const items: ExitItem[] = this.terminalManager
        .list()
        .map(({ id }) => ({ id, category: "terminals" }));
      for (const { read, appHandle, scopeKey } of prepared) {
        const work = read();
        if (!work) return undefined;
        // IDs are only unique within their workspace, so each one carries it.
        for (const { id, category } of work)
          items.push({ id: `${scopeKey}\u0000${id}`, category });
        for (const id of appHandle.pendingInteractionIds())
          items.push({
            id: `${scopeKey}\u0000interaction:${id}`,
            category: "interactions",
          });
      }
      return items;
    };
  }

  private async activityReasons(
    includeOtherProcesses: boolean,
  ): Promise<readonly string[]> {
    const instances = await this.loadedInstances();
    const backends = new Map([[this.options.backend, this.options.scopeRoot]]);
    for (const instance of instances) {
      if (!instance || backends.has(instance.backend)) continue;
      backends.set(instance.backend, instance.scopeKey);
    }
    const shared = includeOtherProcesses
      ? ((await this.options.backend.getSharedActivityReasons?.()) ?? [])
      : [];
    const workspaces = await Promise.all(
      [...backends].map(async ([backend, scopeKey]) => {
        const reasons = (await backend.getActivityReasons?.()) ?? [];
        return reasons.map((reason) =>
          scopeKey ? `${scopeKey}: ${reason}` : reason,
        );
      }),
    );
    const terminals = this.terminalManager
      .list()
      .map(
        ({ id, title }) =>
          `Close Web terminal "${title}" (${id}) before stopping the daemon.`,
      );
    const interactions = [
      this.appHandle,
      ...instances.flatMap((instance) =>
        instance ? [instance.appHandle] : [],
      ),
    ];
    return [
      ...shared,
      ...workspaces.flat(),
      ...terminals,
      ...[...new Set(interactions)].flatMap((app) => app.interactionReasons()),
    ];
  }

  private clientConnected(
    scopeKey: string | undefined,
    clientId: string,
  ): void {
    if (scopeKey === undefined) {
      this.options.onClientConnected?.(clientId);
      return;
    }
    const key = `${scopeKey}\u0000${clientId}`;
    const current = this.connections.get(key);
    this.connections.set(key, {
      clientId,
      connectedAt: current?.connectedAt ?? this.options.now(),
      count: (current?.count ?? 0) + 1,
      scopeKey,
    });
    this.options.onClientConnected?.(key);
  }

  private clientDisconnected(
    scopeKey: string | undefined,
    clientId: string,
  ): void {
    if (scopeKey === undefined) {
      this.options.onClientDisconnected?.(clientId);
      return;
    }
    const key = `${scopeKey}\u0000${clientId}`;
    const current = this.connections.get(key);
    if (current && current.count > 1) {
      this.connections.set(key, { ...current, count: current.count - 1 });
    } else {
      this.connections.delete(key);
    }
    this.options.onClientDisconnected?.(key);
  }

  private isAuthorized(context: Context): boolean {
    return isAuthorizedDaemonRequest(
      context.req.header("authorization"),
      this.options.authToken,
    );
  }

  private async listScopes(context: Context): Promise<Response> {
    if (!this.isAuthorized(context)) {
      return context.json(
        { error: { message: "Unauthorized" }, ok: false },
        401,
      );
    }
    // The default directory runs sessions without a workspace; it is never
    // listed or registered as one.
    const defaultDirectory = {
      directory: await ensureDefaultDirectory(),
    };
    const loaded = new Set(
      (this.instanceStore?.loadedScopeKeys() ?? []).filter(
        (directory) => !isDefaultDirectory(directory),
      ),
    );
    // A loaded instance outlives its folder, so loaded scopes are checked on
    // disk too: new clients there fail the same check.
    const available = new Set<string>();
    for (const directory of [
      ...loaded,
      ...((await this.options.listKnownWorkspaceScopes?.()) ?? []),
    ]) {
      try {
        const scope = await resolveWorkspaceScope(directory);
        if (!isDefaultDirectory(scope)) available.add(scope);
      } catch (error) {
        if (!(error instanceof WorkspaceScopeError)) {
          throw error;
        }
      }
    }
    // Display metadata stays separate from local paths and SSH administration.
    const remoteGroups = this.options.sessionCatalog
      ?.remoteGroups?.()
      .map(({ groupId, label, path, updatedAt }) => ({
        groupId,
        label,
        path,
        updatedAt,
      }));
    const registry = this.options.workspaceRegistry;
    if (!registry) {
      const scopes = [...available]
        .map((directory) => ({ directory, loaded: loaded.has(directory) }))
        .sort(
          (left, right) =>
            Number(right.loaded) - Number(left.loaded) ||
            left.directory.localeCompare(right.directory),
        );
      return context.json({ defaultDirectory, ok: true, scopes, remoteGroups });
    }

    for (const entry of registry.list()) {
      if (
        entry.visibility !== "visible" ||
        available.has(entry.scopeKey) ||
        isDefaultDirectory(entry.scopeKey)
      ) {
        continue;
      }
      try {
        const canonical = await resolveWorkspaceScope(entry.scopeKey);
        if (canonical === entry.scopeKey) {
          available.add(entry.scopeKey);
        }
      } catch (error) {
        if (!(error instanceof WorkspaceScopeError)) {
          throw error;
        }
      }
    }
    await registry.ensureDiscovered([...available]);
    const scopes = registry
      .list()
      .filter(
        (entry) =>
          entry.visibility === "visible" && !isDefaultDirectory(entry.scopeKey),
      )
      .map((entry) => ({
        available: available.has(entry.scopeKey),
        directory: entry.scopeKey,
        lastOpenedAt: entry.lastOpenedAt,
        loaded: loaded.has(entry.scopeKey),
        position: entry.position,
      }));
    return context.json({ defaultDirectory, ok: true, scopes, remoteGroups });
  }

  private async readDirectoryBody(
    context: Context,
  ): Promise<{ readonly directory: string } | Response> {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json(
        {
          error: { code: "INVALID_JSON", message: "Expected a JSON body" },
          ok: false,
        },
        400,
      );
    }
    if (
      typeof body !== "object" ||
      body === null ||
      !("directory" in body) ||
      typeof body.directory !== "string" ||
      body.directory.length === 0
    ) {
      return context.json(
        {
          error: {
            code: "INVALID_DIRECTORY",
            message: "directory must be a non-empty string",
          },
          ok: false,
        },
        400,
      );
    }
    return { directory: body.directory };
  }

  private async openScope(context: Context): Promise<Response> {
    if (!this.isAuthorized(context)) {
      return context.json(
        { error: { message: "Unauthorized" }, ok: false },
        401,
      );
    }
    const input = await this.readDirectoryBody(context);
    if (input instanceof Response) {
      return input;
    }
    return this.openScopeDirectory(context, input.directory);
  }

  private async openScopeDirectory(
    context: Context,
    requestedDirectory: string,
    options: { readonly cancelled?: false } = {},
  ): Promise<Response> {
    try {
      const directory = await resolveWorkspaceScope(requestedDirectory);
      if (isDefaultDirectory(directory)) {
        return context.json(
          {
            error: {
              code: "DEFAULT_DIRECTORY_NOT_WORKSPACE",
              message: "The default directory cannot be opened as a workspace",
            },
            ok: false,
          },
          400,
        );
      }
      const entry = await this.options.workspaceRegistry?.open(directory);
      return context.json({
        ...options,
        ok: true,
        scope: {
          available: true,
          directory,
          lastOpenedAt: entry?.lastOpenedAt ?? this.options.now(),
          loaded: this.instanceStore?.get(directory) !== undefined,
          position: entry?.position ?? 0,
        },
      });
    } catch (error) {
      if (error instanceof WorkspaceScopeError) {
        return context.json(
          { error: { code: error.code, message: error.message }, ok: false },
          400,
        );
      }
      throw error;
    }
  }

  private async listDirectoryPickerRoots(context: Context): Promise<Response> {
    const forbidden = this.directoryBrowserForbidden(context);
    if (forbidden) {
      return forbidden;
    }
    return context.json({
      ok: true,
      roots: await this.options.directoryBrowser.listRoots(),
    });
  }

  private async listDirectoryPickerDirectory(
    context: Context,
  ): Promise<Response> {
    const forbidden = this.directoryBrowserForbidden(context);
    if (forbidden) {
      return forbidden;
    }
    const input = await this.readDirectoryBody(context);
    if (input instanceof Response) {
      return input;
    }
    try {
      return context.json({
        ok: true,
        ...(await this.options.directoryBrowser.list(input.directory)),
      });
    } catch (error) {
      if (error instanceof DirectoryBrowserError) {
        return context.json(
          { error: { code: error.code, message: error.message }, ok: false },
          400,
        );
      }
      throw error;
    }
  }

  private directoryBrowserForbidden(context: Context): Response | undefined {
    if (!this.isAuthorized(context)) {
      return context.json(
        { error: { message: "Unauthorized" }, ok: false },
        401,
      );
    }
    if (!isLoopbackHost(this.options.host)) {
      return context.json(
        {
          error: {
            code: "DIRECTORY_BROWSER_LOOPBACK_ONLY",
            message: "Directory browsing is available only on loopback hosts",
          },
          ok: false,
        },
        403,
      );
    }
    return undefined;
  }

  private async hideScope(context: Context): Promise<Response> {
    if (!this.isAuthorized(context)) {
      return context.json(
        { error: { message: "Unauthorized" }, ok: false },
        401,
      );
    }
    const input = await this.readDirectoryBody(context);
    if (input instanceof Response) {
      return input;
    }
    const registry = this.options.workspaceRegistry;
    if ((await registry?.hide(input.directory)) !== true) {
      return context.json(
        {
          error: {
            code: "WORKSPACE_NOT_REGISTERED",
            message: "Workspace is not registered",
          },
          ok: false,
        },
        404,
      );
    }
    return context.json({ directory: input.directory, ok: true });
  }

  private unauthorized(context: Context): Response | undefined {
    return this.isAuthorized(context)
      ? undefined
      : context.json({ error: { message: "Unauthorized" }, ok: false }, 401);
  }

  /** Global session routes report typed failures; anything else is a server error. */
  private globalSessionFailure(context: Context, error: unknown): Response {
    if (error instanceof TerminalError)
      return context.json(
        { ok: false, error: { code: error.code, message: error.message } },
        error.status,
      );
    const status = globalSessionErrorStatus(error);
    if (status === 500) throw error;
    const failure = error as {
      readonly code: string;
      readonly message: string;
    };
    return context.json(
      { error: { code: failure.code, message: failure.message }, ok: false },
      status,
    );
  }

  private globalSessionCatalog(
    context: Context,
  ): GlobalSessionCatalog | Response {
    return (
      this.unauthorized(context) ??
      this.options.sessionCatalog ??
      context.json(
        {
          error: {
            code: "SESSION_CATALOG_UNAVAILABLE",
            message: "Global session catalog is not configured",
          },
          ok: false,
        },
        501,
      )
    );
  }

  private async sessionPage<
    T extends UiGlobalSessionPage | UiSessionSearchPage,
  >(
    read: (project: (session: GlobalSession) => UiGlobalSession) => T,
  ): Promise<T> {
    for (;;) {
      const pending: string[] = [];
      const page = read((session) => {
        if (session.sideChat || session.isSubagent || session.parentId)
          return toUiGlobalSession(session);
        if (this.fileGenerations.isPending(session.id))
          pending.push(session.id);
        return toUiGlobalSession(
          session,
          this.fileGenerations.current(session.id),
        );
      });
      if (!pending.length) return page;
      // A Move can have written the catalog before publishing its generation.
      await Promise.all(pending.map((id) => this.fileGenerations.settled(id)));
    }
  }

  private async listGlobalSessions(context: Context): Promise<Response> {
    const catalog = this.globalSessionCatalog(context);
    if (catalog instanceof Response) return catalog;
    try {
      context.header("Cache-Control", "no-store");
      const query = {
        status: parseGlobalSessionStatus(context.req.query("status")),
        limit: parseGlobalSessionLimit(context.req.query("limit")),
        cursor: context.req.query("cursor"),
      };
      const page = await this.sessionPage((project) =>
        toUiGlobalSessionPage(catalog.list(query), project),
      );
      return context.json({ ok: true, ...page });
    } catch (error) {
      return this.globalSessionFailure(context, error);
    }
  }

  private async searchGlobalSessions(context: Context): Promise<Response> {
    const catalog = this.globalSessionCatalog(context);
    if (catalog instanceof Response) return catalog;
    try {
      context.header("Cache-Control", "no-store");
      const query = {
        query: context.req.query("q") ?? "",
        order: parseSessionSearchOrder(context.req.query("order")),
        limit: parseGlobalSessionLimit(context.req.query("limit")),
        cursor: context.req.query("cursor"),
      };
      const page = await this.sessionPage((project) =>
        toUiSessionSearchPage(catalog.search(query), project),
      );
      return context.json({ ok: true, ...page });
    } catch (error) {
      return this.globalSessionFailure(context, error);
    }
  }

  private readonly authorizedTerminalOwner = (
    clientId: string | undefined,
    owner: TerminalOwner,
  ): boolean => {
    if (!clientId) {
      // Existing direct local terminal clients have no Web view.
      if (!owner.sessionId) return false;
      const session = this.options.sessionCatalog?.get(owner.sessionId);
      return (
        !!session &&
        !session.remoteWorkspace &&
        !session.parentId &&
        !session.sideChat
      );
    }
    return (
      this.terminalClients
        .get(clientId)
        ?.hasActiveOwner(clientId, owner.sessionId ?? null) === true
    );
  };

  private async resolveSidebar(
    context: Context,
    owner: string | UiWorkspaceSelection,
  ): Promise<{
    workspaceDirectory: string | null;
    additionalWorkspaceDirectories: readonly string[];
    remoteWorkspace?: RemoteSessionWorkspace;
    check: () => void;
  }> {
    const authorized = (): void => {
      context.req.raw.signal.throwIfAborted();
      if (
        (typeof owner === "string" || owner.ssh) &&
        (!isLoopbackHost(this.options.host) || !this.ssh.authorized(context))
      )
        throw new SshRequestError(
          "SSH_MANAGEMENT_REQUIRED",
          "Open a trusted local page to access this device",
        );
    };
    authorized();
    const catalog = this.options.sessionCatalog;
    let workspace: RemoteSessionWorkspace;
    let verify: () => void;
    if (typeof owner === "string") {
      const current = (): RemoteSessionWorkspace => {
        const session = catalog?.get(owner);
        if (
          !session?.remoteWorkspace ||
          session.parentId ||
          session.sideChat ||
          session.status !== "active"
        )
          throw new SshRequestError(
            "SSH_SELECTION_EXPIRED",
            "Refresh the session",
          );
        if (session.remoteWorkspace.disconnected)
          throw new SshRequestError(
            "SSH_DISCONNECTED",
            "Restore access to this SSH session first",
          );
        return session.remoteWorkspace;
      };
      workspace = current();
      verify = (): void => {
        if (JSON.stringify(current()) !== JSON.stringify(workspace))
          throw new SshRequestError(
            "SSH_SELECTION_EXPIRED",
            "Refresh the session",
          );
      };
    } else if (owner.ssh) {
      const draft = this.ssh.sidebar(context, owner);
      workspace = draft.workspace;
      verify = draft.check;
    } else {
      const local = await normalizeWorkspaceSelection(
        owner,
        resolveWorkspaceScope,
        isDefaultDirectory,
      );
      authorized();
      return {
        workspaceDirectory: local.workspaceDirectory,
        additionalWorkspaceDirectories: local.additionalWorkspaceDirectories,
        check: authorized,
      };
    }
    return {
      workspaceDirectory: workspace.directories[0]?.path ?? null,
      additionalWorkspaceDirectories: workspace.directories
        .slice(1)
        .map((d) => d.path),
      remoteWorkspace: workspace,
      check: (): void => {
        authorized();
        verify();
      },
    };
  }

  private remoteTerminalLocation(
    workspace: RemoteSessionWorkspace,
  ): TerminalLocation {
    const directory = workspace.directories[0]?.path;
    if (!directory)
      throw new TerminalError(
        "SSH_DIRECTORY_REQUIRED",
        "Choose a remote workspace first",
        409,
      );
    return {
      directory,
      ssh: {
        target: workspace.target,
        windows: /^(?:[a-z]:[\\/]|\\\\)/i.test(directory),
        label: remoteWorkspaceSummary(workspace).label,
      },
    };
  }

  private async terminalDraftLocation(
    context: Context,
    draft: UiWorkspaceSelection,
  ): Promise<TerminalLocation> {
    if (!draft.ssh) {
      const local = await normalizeWorkspaceSelection(
        draft,
        resolveWorkspaceScope,
        isDefaultDirectory,
      );
      return { directory: local.workspaceDirectory ?? homedir() };
    }
    const { workspace, check } = this.ssh.sidebar(context, draft);
    check();
    return this.remoteTerminalLocation(workspace);
  }

  private async createSessionTerminal(
    catalog: GlobalSessionCatalog,
    sessionId: string,
    size: TerminalCreateRequest,
    context: Context,
  ): Promise<TerminalInfo> {
    const active = (id: string): CoreSession => {
      const session = catalog.get(id);
      if (!session) throw new SessionArchiveError("SESSION_NOT_FOUND", id);
      if (session.status === "archived")
        throw new SessionArchiveError("SESSION_ARCHIVED", id);
      return session;
    };
    const ownerId = await resolveSessionOwnerId(active(sessionId), (id) =>
      Promise.resolve(active(id)),
    );
    return this.sessionLifecycle.exclusive(ownerId, async () => {
      active(sessionId);
      const owner = active(ownerId);
      if (owner.remoteWorkspace) {
        if (
          !this.ssh.authorized(context) ||
          !this.authorizedTerminalOwner(
            context.req.header("x-ohbaby-client-id"),
            { sessionId: ownerId },
          )
        )
          throw new SshRequestError(
            "SSH_MANAGEMENT_REQUIRED",
            "Open a local SSH page",
          );
        if (owner.remoteWorkspace.disconnected)
          throw new TerminalError(
            "SSH_DISCONNECTED",
            "Restore access to this SSH session first",
            409,
          );
        return this.terminalManager.create(
          {
            ...size,
            sessionId: ownerId,
            ...this.remoteTerminalLocation(owner.remoteWorkspace),
          },
          true,
        );
      }
      const directory = await prepareExecutionDirectory(
        sessionExecutionTarget(
          ownerId,
          sessionTargetWorkingDirectory(owner),
          owner.workspaceDirectory,
        ),
      );
      return this.terminalManager.create({
        ...size,
        sessionId: ownerId,
        directory,
      });
    });
  }

  private async sessionActiveOwner(context: Context): Promise<Response> {
    context.header("Cache-Control", "no-store");
    context.header("X-Content-Type-Options", "nosniff");
    const catalog = this.globalSessionCatalog(context);
    if (catalog instanceof Response) return catalog;
    const id = context.req.param("sessionId") ?? "";
    try {
      for (;;) {
        await this.fileGenerations.settled(id);
        const session = catalog.get(id);
        if (!session) throw new SessionArchiveError("SESSION_NOT_FOUND", id);
        if (session.isSubagent || session.parentId || session.sideChat)
          throw new SessionArchiveError("SESSION_NOT_ROOT", id);
        const fileGeneration = this.fileGenerations.current(id);
        const selection = fileWorkspaces(session);
        const directories = selection.workspaceDirectory
          ? [
              selection.workspaceDirectory,
              ...selection.additionalWorkspaceDirectories,
            ]
          : [];
        const available = await Promise.all(
          directories.map((directory) =>
            resolveWorkspaceScope(directory).then(
              (resolved) => resolved === directory,
              () => false,
            ),
          ),
        );
        let activeRun: UiSessionActiveOwner["activeRun"] = null;
        for (const directory of new Set([
          session.workingDirectory,
          session.pendingWorkingDirectory,
        ])) {
          if (!directory) continue;
          // An instance that failed to start cannot own a live run.
          const backend = this.instanceStore
            ? (await this.instanceStore.get(directory)?.catch(() => undefined))
                ?.backend
            : this.options.backend;
          const runId = await backend?.getLocalActiveRunId?.(id);
          if (runId) {
            activeRun = { runId, directory };
            break;
          }
          if (!this.instanceStore) break;
        }
        const latest = catalog.get(id);
        if (!latest) throw new SessionArchiveError("SESSION_NOT_FOUND", id);
        if (
          !this.fileGenerations.isCurrent(id, fileGeneration) ||
          latest.workingDirectory !== session.workingDirectory ||
          latest.pendingWorkingDirectory !== session.pendingWorkingDirectory
        )
          continue;
        return context.json({
          sessionId: id,
          workingDirectory: session.workingDirectory,
          pendingWorkingDirectory: session.pendingWorkingDirectory,
          nextDirectory: sessionTargetWorkingDirectory(session),
          ...selection,
          ...(session.remoteWorkspace
            ? {
                remoteWorkspace: remoteWorkspaceSummary(
                  session.remoteWorkspace,
                ),
              }
            : {}),
          unavailableWorkspaceDirectories: directories.filter(
            (_, index) => !available[index],
          ),
          fileGeneration,
          activeRun,
        } satisfies UiSessionActiveOwner);
      }
    } catch (error) {
      return this.globalSessionFailure(context, error);
    }
  }

  private async sessionArchiveImpact(context: Context): Promise<Response> {
    context.header("Cache-Control", "no-store");
    context.header("X-Content-Type-Options", "nosniff");
    const catalog = this.globalSessionCatalog(context);
    if (catalog instanceof Response) return catalog;
    const id = context.req.param("sessionId") ?? "";
    try {
      assertSessionRoot(catalog.get(id), id);
      const scratchFileCount = await countSessionFiles(
        id,
        context.req.raw.signal,
      );
      assertSessionRoot(catalog.get(id), id);
      return context.json({
        scratchFileCount,
      } satisfies UiSessionArchiveImpact);
    } catch (error) {
      return this.globalSessionFailure(context, error);
    }
  }

  /** Only a timestamp write: no workspace is loaded and no session lock taken. */
  private async markSessionSeen(context: Context): Promise<Response> {
    const catalog = this.globalSessionCatalog(context);
    if (catalog instanceof Response) return catalog;
    try {
      const body = await readJsonWithLimit(context.req.raw);
      if (!body.ok && body.status === 413)
        return context.json({ error: { message: body.message } }, 413);
      const { sessionId, endedAt } = parseMarkSessionSeenInput(
        body.ok ? body.value : undefined,
        context.req.param("sessionId"),
      );
      await catalog.markSeen(sessionId, Date.parse(endedAt));
      return context.json({ ok: true });
    } catch (error) {
      return this.globalSessionFailure(context, error);
    }
  }

  private async restoreArchivedSession(context: Context): Promise<Response> {
    const catalog = this.globalSessionCatalog(context);
    if (catalog instanceof Response) return catalog;
    try {
      const sessionId = context.req.param("sessionId") ?? "";
      const current = catalog.get(sessionId);
      if (!current)
        throw new SessionArchiveError("SESSION_NOT_FOUND", sessionId);
      const workspaceAvailable =
        current.workspaceDirectory !== undefined &&
        (await resolveWorkspaceScope(current.workspaceDirectory).then(
          (directory) => directory === current.workspaceDirectory,
          () => false,
        ));
      const nextDirectoryExists = await stat(
        current.pendingWorkingDirectory ?? current.workingDirectory,
      ).then(
        (info) => info.isDirectory(),
        () => false,
      );
      const defaultDirectory = await ensureDefaultDirectory();
      const { result: session, fileGeneration } =
        await this.fileGenerations.commit(sessionId, () =>
          this.sessionLifecycle.exclusive(sessionId, () =>
            catalog.restore(sessionId, {
              workspaceAvailable,
              nextDirectoryExists,
              defaultDirectory,
              now: this.options.now(),
            }),
          ),
        );
      if (session.workspaceDirectory)
        await this.options.workspaceRegistry?.open(session.workspaceDirectory);
      return context.json({
        ok: true,
        session: toUiGlobalSession(session, fileGeneration),
      });
    } catch (error) {
      return this.globalSessionFailure(context, error);
    }
  }

  private async deleteActiveSession(context: Context): Promise<Response> {
    const catalog = this.globalSessionCatalog(context);
    if (catalog instanceof Response) return catalog;
    const { prepareActiveDelete, deleteActive } = catalog;
    const store = this.instanceStore;
    if (!store || !prepareActiveDelete || !deleteActive)
      return context.notFound();
    const id = context.req.param("sessionId") ?? "";
    try {
      await this.sessionLifecycle.exclusive(id, async () => {
        const roots = prepareActiveDelete(id);
        // A moved chat may still have a side chat or pending work in another instance.
        const finish: ((deletedIds?: readonly string[]) => Promise<void>)[] =
          [];
        let deleted: readonly string[] | undefined;
        try {
          for (const key of store.loadedScopeKeys()) {
            const backend = (await store.get(key))?.backend;
            if (backend?.reserveSessionDeletion)
              finish.push(await backend.reserveSessionDeletion(roots));
          }
          await this.terminalManager.closeForSession(id);
          deleted = (await deleteActive(id, roots)).sessionIds;
          for (const sessionId of deleted)
            this.fileGenerations.forget(sessionId);
        } finally {
          const results = await Promise.allSettled(
            finish.map((release) => release(deleted)),
          );
          const logger = this.options.logger;
          if (logger)
            for (const result of results) {
              if (result.status === "rejected")
                emitDiagnosticSafely(logger, interactionCleanupFailure, {
                  operation: "deleteSession",
                  error: result.reason,
                });
            }
        }
      });
      return context.json({ ok: true });
    } catch (error) {
      return this.globalSessionFailure(context, error);
    }
  }

  private async deleteArchivedSession(context: Context): Promise<Response> {
    const catalog = this.globalSessionCatalog(context);
    if (catalog instanceof Response) return catalog;
    try {
      const id = context.req.param("sessionId") ?? "";
      const result = await this.sessionLifecycle.exclusive(id, async () => {
        assertArchivedRoot(catalog.get(id), id);
        await catalog.prepareDelete?.(id);
        await this.terminalManager.closeForSession(id);
        return catalog.delete(id);
      });
      for (const sessionId of result.sessionIds)
        this.fileGenerations.forget(sessionId);
      return context.json({ ok: true, deletedSessionIds: result.sessionIds });
    } catch (error) {
      return this.globalSessionFailure(context, error);
    }
  }

  private async moveSessionWorkspace(context: Context): Promise<Response> {
    const catalog = this.globalSessionCatalog(context);
    if (catalog instanceof Response) return catalog;
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json(
        {
          error: { code: "INVALID_JSON", message: "Expected a JSON body" },
          ok: false,
        },
        400,
      );
    }
    try {
      const id = context.req.param("sessionId") ?? "";
      if (catalog.get(id)?.remoteWorkspace)
        return context.json(
          {
            ok: false,
            error: {
              code: "SSH_WORKSPACE_REQUIRED",
              message: "Update SSH directories by workspace ID.",
            },
          },
          409,
        );
      const destination = parseSessionWorkspaceUpdate(body);
      const { result: session, fileGeneration } =
        await this.fileGenerations.commit(id, () =>
          moveSessionWorkspace(
            {
              catalog,
              resolveScope: resolveWorkspaceScope,
              isDefaultDirectory: isDefaultDirectory,
              defaultDirectory: () => ensureDefaultDirectory(),
              discoverWorkspace: (directory) =>
                this.options.workspaceRegistry?.ensureDiscovered([directory]) ??
                Promise.resolve(),
              loadQueueOwner: async (directory) =>
                (await this.instanceStore?.load(directory))?.backend,
            },
            id,
            destination,
          ),
        );
      return context.json({
        ok: true,
        session: toUiGlobalSession(session, fileGeneration),
      });
    } catch (error) {
      return this.globalSessionFailure(context, error);
    }
  }

  private listConnections(context: Context): Response {
    if (!this.isAuthorized(context)) {
      return context.json(
        { error: { message: "Unauthorized" }, ok: false },
        401,
      );
    }
    const connections = [...this.connections.values()]
      .map(({ clientId, connectedAt, scopeKey }) => ({
        clientId,
        connectedAt,
        scopeKey,
      }))
      .sort(
        (left, right) =>
          left.scopeKey.localeCompare(right.scopeKey) ||
          left.clientId.localeCompare(right.clientId),
      );
    return context.json({ connections, ok: true });
  }

  private async dispatchWorkspaceRequest(context: Context): Promise<Response> {
    const directory = this.workspaceDirectoryFromRequest(context);
    if (directory instanceof Response) {
      return directory;
    }
    try {
      const scopeKey = await resolveWorkspaceScope(directory);
      const existing = this.instanceStore?.get(scopeKey);
      if (!existing && this.maintenanceAdmission.isPaused)
        return context.json(
          { ok: false, error: { message: MAINTENANCE_ADMISSION_MESSAGE } },
          503,
        );
      const instance = await (existing ??
        this.instanceStore?.loadScope(scopeKey));
      if (!instance) {
        throw new Error("Workspace routing is not configured");
      }
      return await instance.appHandle.app.fetch(context.req.raw);
    } catch (error) {
      if (error instanceof WorkspaceScopeError) {
        // An open Files panel still belongs to its instance if the project
        // folder disappears. Its requested file root is checked by Files.
        if (
          (error.code === "directory-unavailable" ||
            error.code === "directory-not-directory") &&
          /^\/v1\/sessions\/[^/]+\/files(?:\/|$)/u.test(context.req.path)
        ) {
          const existing = await this.instanceStore?.get(directory);
          if (existing) return existing.appHandle.app.fetch(context.req.raw);
        }
        return context.json(
          { error: { code: error.code, message: error.message }, ok: false },
          400,
        );
      }
      throw error;
    }
  }

  private workspaceDirectoryFromRequest(context: Context): string | Response {
    const directory = context.req.header(REQUEST_DIRECTORY_HEADER) ?? "";
    if (
      context.req.header(REQUEST_DIRECTORY_ENCODING_HEADER) !==
      REQUEST_DIRECTORY_ENCODING_PERCENT_UTF8
    ) {
      return directory;
    }
    try {
      return decodeURIComponent(directory);
    } catch {
      return context.json(
        {
          error: {
            code: "INVALID_DIRECTORY",
            message: "x-ohbaby-directory percent encoding is invalid",
          },
          ok: false,
        },
        400,
      );
    }
  }

  get host(): string {
    return this.nodeServer?.host ?? this.options.host;
  }

  get port(): number {
    return this.nodeServer?.port ?? this.options.port;
  }

  get url(): string {
    return this.nodeServer?.url ?? `http://${this.host}:${String(this.port)}`;
  }

  async start(): Promise<void> {
    this.assertOpen();
    if (this.nodeServer) {
      return;
    }

    const transport = createTerminalWebSocketTransport({
      manager: this.terminalManager,
      authorizedSsh: (token) => this.ssh.supportsToken(token),
      authorizedOwner: this.authorizedTerminalOwner,
      host: this.options.host,
      authToken: this.options.authToken,
    });
    const nodeServer = await listenToNodeServer({
      app: this.app,
      host: this.options.host,
      port: this.options.port,
      webSocket: this.shared?.wrapWebSocket(transport) ?? transport,
    });
    try {
      this.assertOpen();
      if (this.instanceStore && this.options.scopeRoot) {
        await this.instanceStore.loadScope(this.options.scopeRoot);
      } else {
        await this.appHandle.start();
      }
      this.assertOpen();
    } catch (error) {
      await nodeServer.stop();
      throw error;
    }
    this.nodeServer = nodeServer;
    this.shared?.start();
    if (this.modelMetadataRefreshController)
      void refreshStaleModelMetadata({
        selectedOnly: true,
        signal: this.modelMetadataRefreshController.signal,
        onChange: () => this.notifySettingsChanged(["model"]),
      });
  }

  async loadWorkspaceScopes(scopeKeys: readonly string[]): Promise<void> {
    if (!this.instanceStore) {
      return;
    }
    for (const scopeKey of scopeKeys) {
      const canonical = await resolveWorkspaceScope(scopeKey);
      const existing = this.instanceStore.get(canonical);
      if (!existing && this.maintenanceAdmission.isPaused)
        throw new Error(MAINTENANCE_ADMISSION_MESSAGE);
      await (existing ?? this.instanceStore.loadScope(canonical));
    }
  }

  async releaseSideChatShellInWorkspace(
    directory: string,
    sideChatId: string,
  ): Promise<void> {
    const instance = await this.instanceStore?.get(directory);
    instance?.backend.releaseSideChatShell?.(sideChatId);
  }

  async preflightSideChatInWorkspace(
    directory: string,
    sideChatId: string,
  ): Promise<void> {
    const instance = await this.instanceStore?.get(directory);
    if (!instance?.backend.preflightSideChatShell)
      throw new SessionMovedError(sideChatId, directory);
    await instance.backend.preflightSideChatShell(sideChatId);
  }

  async closeSideChatInWorkspace(
    directory: string,
    sideChatId: string,
  ): Promise<void> {
    // Pending approvals and runs belong to the instance that opened the side chat.
    const instance = await this.instanceStore?.get(directory);
    if (!instance) throw new SessionMovedError(sideChatId, directory);
    await instance.backend.closeSideChat({
      sideChatId,
    });
  }

  closeAdmission(): void {
    if (this.closing) return;
    this.closing = true;
    this.ssh.close();
    if (this.modelMetadataRefreshController) {
      this.modelMetadataRefreshController.abort();
      disposeSilentModelMetadataRefreshes();
    }
    this.terminalManager.closeAdmission();
    this.options.backend.closeAdmission?.();
    this.instanceStore?.closeAdmission();
  }

  stop(options = createShutdownOptions()): Promise<CleanupResult> {
    if (this.stopPromise) return this.stopPromise;
    this.closeAdmission();
    const nodeServer = this.nodeServer;
    this.nodeServer = undefined;
    this.connections.clear();
    this.shared?.dispose();
    this.stopPromise = collectCleanup(options, {
      terminals: () => this.terminalManager.stop(),
      workspaces: () =>
        this.instanceStore
          ? this.instanceStore.disposeAll(options)
          : this.appHandle.dispose(),
      transport: () => nodeServer?.stop(),
    });
    return this.stopPromise;
  }
}

export function createDaemonHttpServer(
  options: DaemonHttpServerOptions,
): DaemonHttpServerHandle {
  return new DaemonHttpServer({
    backend: options.backend,
    enableSilentModelMetadataRefresh: options.enableSilentModelMetadataRefresh,
    modelMetadataRefreshController: options.modelMetadataRefreshController,
    authToken: options.authToken,
    clientDisconnectRetentionMs: options.clientDisconnectRetentionMs,
    createSessionId: options.createSessionId ?? createSessionIdGenerator(),
    createWorkspaceBackend: options.createWorkspaceBackend,
    directoryBrowser: options.directoryBrowser ?? createDirectoryBrowser(),
    eventBufferCapacity: options.eventBufferCapacity,
    host: options.host ?? DEFAULT_HOST,
    listKnownWorkspaceScopes: options.listKnownWorkspaceScopes,
    logger: options.logger,
    sessionCatalog: options.sessionCatalog,
    workspaceRegistry: options.workspaceRegistry,
    now: options.now ?? Date.now,
    onClientConnected: options.onClientConnected,
    onClientDisconnected: options.onClientDisconnected,
    onShutdown: options.onShutdown,
    pidToken: options.pidToken,
    packageVersion: options.packageVersion,
    diagnosticsFile: options.diagnosticsFile,
    permissionRouter: options.permissionRouter ?? new PermissionRouter(),
    port: options.port ?? DEFAULT_PORT,
    scopeRoot: options.scopeRoot,
    webAssetsDir: options.webAssetsDir,
    desktopKey: options.desktopKey,
    shared: options.shared,
  });
}

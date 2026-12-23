import { resolve } from "node:path";
import { createServer as createNetServer } from "node:net";
import {
  closePersistentUiBackendDatabase,
  createPersistentUiBackendClient,
  getAgentPackageVersion,
  commitSessionWorkspaceMove,
  restoreArchivedSession,
  type DeletedSessionData,
  deleteActiveSession,
  prepareActiveDelete,
  deleteArchivedSession,
  recoverArchivedSessionShellJobs,
  cleanupDeletedSessionFiles,
  sessionFilesCleanupFailed,
  getGlobalSession,
  isDefaultDirectory,
  listGlobalSessions,
  listRemoteGroups,
  listKnownSessionWorkingDirectories,
  McpManager,
  planSessionWorkspaceMove,
  searchGlobalSessions,
  NOOP_LOGGER,
  beginDatabaseShutdown,
  createShutdownOptions,
  collectCleanup,
  type CleanupResult,
  resolveOhbabyHome,
  serverStartFailed,
  serverStarted,
  type Logger,
  type ProcessLoggerHandle,
  type PersistentUiBackendClient,
  type PersistentUiBackendOptions,
} from "ohbaby-agent";
import * as AgentRuntime from "ohbaby-agent";
import { emitDiagnosticSafely } from "../../observability/emit.js";
import { createDaemonAuthToken } from "../../auth/token.js";
import {
  createDaemonHttpServer,
  type DaemonHttpServerHandle,
} from "./server.js";
import { FilePidFile } from "./pid-file.js";
import { JsonDaemonStateFile } from "./state-file.js";
import { Supervisor } from "./supervisor.js";
import { fetchDaemonHealth, type DaemonHealthCheck } from "./health.js";
import { resolveDaemonScope } from "./scope.js";
import type { DaemonRuntimeHandle, DaemonState } from "./types.js";
import { isAddressInUseError } from "../../transport/node-listen.js";
import { WorkspaceScopeError } from "../workspace-scope.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4096;
const STARTUP_READINESS_TIMEOUT_MS = 2_000;
const STARTUP_READINESS_POLL_MS = 25;
let activeLocalDaemonDatabases = 0;

function retainLocalDaemonDatabase(): () => void {
  activeLocalDaemonDatabases += 1;
  let released = false;
  return (): void => {
    if (released) {
      return;
    }
    released = true;
    activeLocalDaemonDatabases = Math.max(0, activeLocalDaemonDatabases - 1);
    if (activeLocalDaemonDatabases === 0) {
      closePersistentUiBackendDatabase();
    }
  };
}

function createWorkspaceRegistryIfAvailable():
  | import("ohbaby-agent").WorkspaceRegistryStore
  | undefined {
  if (!("createWorkspaceRegistryStore" in AgentRuntime)) {
    return undefined;
  }
  try {
    return AgentRuntime.createWorkspaceRegistryStore();
  } catch (error) {
    // Unit tests may replace the persistent backend with a lightweight fake
    // that intentionally does not initialize SQLite.
    if (
      error instanceof Error &&
      error.name === "DatabaseNotInitializedError"
    ) {
      return undefined;
    }
    throw error;
  }
}

export interface StartDaemonServerOptions {
  readonly sharedHost?: boolean;
  /** Private launch credential for desktop assets. Never written to daemon state. */
  readonly desktopKey?: string;
  readonly beforeBackendStart?: () => Promise<void>;
  readonly backendCleanup?: () => Promise<void>;
  readonly host?: string;
  readonly port?: number;
  readonly authToken?: string;
  readonly defaultPort?: number;
  readonly packageVersion?: string;
  readonly dbPath?: string;
  readonly diagnosticsFactory?: (
    context: ServeDiagnosticsContext,
  ) => Promise<ProcessLoggerHandle | undefined>;
  readonly healthCheck?: DaemonHealthCheck;
  readonly homeDirectory?: string;
  readonly llmClient?: PersistentUiBackendOptions["llmClient"];
  readonly pidFilePath?: string;
  readonly stateFilePath?: string;
  readonly scopeRoot?: string;
  readonly webAssetsDir?: string;
  readonly workdir?: string;
}

export interface ServeDiagnosticsContext {
  readonly ohbabyHome: string;
  readonly workspaceRoot: string;
}

export interface RunningDaemonServer {
  readonly diagnosticsFilePath?: string;
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly reused: boolean;
  readonly scopeRoot: string;
  stop(): Promise<void>;
}

export interface ReadDaemonStatusOptions {
  readonly homeDirectory?: string;
  readonly workdir?: string;
}

export interface DaemonConnectionInfo {
  readonly clientId: string;
  readonly connectedAt: number;
  readonly scopeKey: string;
}

export interface ListDaemonConnectionsOptions extends ReadDaemonStatusOptions {
  readonly fetch?: typeof fetch;
  readonly packageVersion?: string;
}

export {
  stopDaemonFromState,
  type StopDaemonFromStateOptions,
  type StopDaemonResult,
} from "./stop.js";

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function createServerRuntime(input: {
  readonly authToken: string;
  readonly desktop: boolean;
  readonly shared?: boolean;
  readonly backend: PersistentUiBackendClient;
  readonly backendCleanup?: () => Promise<void>;
  readonly packageVersion: string;
  readonly releaseDatabase: () => void;
  readonly scopeRoot: string;
  readonly server: DaemonHttpServerHandle;
}): DaemonRuntimeHandle {
  return {
    get connection(): NonNullable<DaemonRuntimeHandle["connection"]> {
      return {
        authToken: input.authToken,
        ...(input.desktop ? { desktop: true } : {}),
        ...(input.shared ? { shared: true } : {}),
        host: input.server.host,
        packageVersion: input.packageVersion,
        port: input.server.port,
        scopeRoot: input.scopeRoot,
      };
    },
    async start(): Promise<void> {
      // The root backend cleans dead side-chat owners across the shared database.
      // Finish its startup before recovering or opening another workspace queue.
      await input.backend.initialize();
      let queuedScopes: readonly string[] = [];
      let promptStore:
        | InstanceType<typeof AgentRuntime.DatabasePromptSubmissionStore>
        | undefined;
      if ("DatabasePromptSubmissionStore" in AgentRuntime) {
        try {
          promptStore = new AgentRuntime.DatabasePromptSubmissionStore();
          await promptStore.recoverAllInterrupted();
          queuedScopes = await promptStore.listScopesWithQueued();
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.name !== "DatabaseNotInitializedError"
          ) {
            throw error;
          }
        }
      }
      await input.server.start();
      for (const scopeKey of queuedScopes) {
        try {
          await input.server.loadWorkspaceScopes?.([scopeKey]);
        } catch (error) {
          if (
            error instanceof WorkspaceScopeError &&
            (error.code === "directory-unavailable" ||
              error.code === "directory-not-directory")
          ) {
            await promptStore?.failQueuedScope(scopeKey, {
              code: "WORKSPACE_UNAVAILABLE",
              message: `Queued prompt workspace is unavailable: ${scopeKey}`,
              retryable: true,
              source: "runtime",
            });
            continue;
          }
          throw error;
        }
      }
    },
    closeAdmission(): void {
      input.server.closeAdmission?.();
      (input.backend as { closeAdmission?(): void }).closeAdmission?.();
    },
    async stop(options = createShutdownOptions()): Promise<CleanupResult> {
      input.server.closeAdmission?.();
      (input.backend as { closeAdmission?(): void }).closeAdmission?.();
      if (activeLocalDaemonDatabases === 1) {
        try {
          beginDatabaseShutdown(options.deadlineAt);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.name !== "DatabaseNotInitializedError"
          )
            throw error;
        }
      }
      const result = await collectCleanup(options, {
        server: () => input.server.stop(options),
        backend: () => input.backend.dispose(options),
        mcp: () => McpManager.disposeAll(),
      });
      input.releaseDatabase();
      const network = await collectCleanup(options, {
        network: async () => {
          await input.backendCleanup?.();
        },
      });
      return {
        status:
          result.status === "confirmed" && network.status === "confirmed"
            ? "confirmed"
            : "unconfirmed",
        errors: [...result.errors, ...network.errors],
      };
    },
  };
}

function isProcessAlive(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ESRCH") {
      return false;
    }
    return true;
  }
}

function urlFromState(state: DaemonState): string | undefined {
  if (!state.host || !state.port) {
    return undefined;
  }
  return `http://${state.host}:${String(state.port)}`;
}

function urlWithWorkspaceHint(url: string, scopeRoot: string): string {
  const hinted = new URL(url);
  hinted.hash = new URLSearchParams({ directory: scopeRoot }).toString();
  return hinted.toString();
}

async function isPortAvailable(host: string, port: number): Promise<boolean> {
  if (port === 0) {
    return true;
  }

  return new Promise<boolean>((resolveAvailable) => {
    const probe = createNetServer();
    let settled = false;
    const settle = (available: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolveAvailable(available);
    };

    probe.once("error", () => {
      settle(false);
    });
    probe.once("listening", () => {
      probe.close(() => {
        settle(true);
      });
    });
    probe.listen({ host, port });
  });
}

function assertRequestedEndpointMatchesState(input: {
  readonly explicitHost: boolean;
  readonly explicitPort: boolean;
  readonly requestedHost: string;
  readonly requestedPort: number;
  readonly state: DaemonState;
  readonly url: string;
}): void {
  const hostChanged =
    input.explicitHost && input.state.host !== input.requestedHost;
  const portChanged =
    input.explicitPort && input.state.port !== input.requestedPort;
  if (!hostChanged && !portChanged) {
    return;
  }

  throw new Error(
    `ohbaby server is already running globally at ${input.url}. Stop it with ohbaby serve stop before changing host or port.`,
  );
}

function assertPackageVersionMatches(input: {
  readonly packageVersion: string;
  readonly state: DaemonState;
  readonly url: string;
}): void {
  if (input.state.packageVersion === input.packageVersion) {
    return;
  }

  throw new Error(
    `ohbaby server version ${input.state.packageVersion ?? "unknown"} is already running at ${input.url}, but this CLI is version ${input.packageVersion}. Restart it explicitly with ohbaby serve stop, then ohbaby serve. The existing server was not stopped automatically.`,
  );
}

async function resolveStartScope(options: StartDaemonServerOptions): Promise<{
  readonly legacyPidFilePath?: string;
  readonly legacyStateFilePath?: string;
  readonly pidFilePath: string;
  readonly scopeRoot: string;
  readonly stateFilePath: string;
}> {
  if (options.pidFilePath && options.stateFilePath) {
    return {
      pidFilePath: options.pidFilePath,
      scopeRoot: options.scopeRoot ?? resolve(options.workdir ?? process.cwd()),
      stateFilePath: options.stateFilePath,
    };
  }

  const scope = await resolveDaemonScope({
    homeDirectory: options.homeDirectory,
    workdir: options.workdir,
  });
  const legacySharesGlobalState =
    resolve(scope.legacyStateFilePath) === resolve(scope.stateFilePath);
  return {
    legacyPidFilePath: legacySharesGlobalState
      ? undefined
      : scope.legacyPidFilePath,
    legacyStateFilePath: legacySharesGlobalState
      ? undefined
      : scope.legacyStateFilePath,
    pidFilePath: options.pidFilePath ?? scope.pidFilePath,
    scopeRoot: options.scopeRoot ?? scope.scopeRoot,
    stateFilePath: options.stateFilePath ?? scope.stateFilePath,
  };
}

async function assertNoLiveLegacyDaemon(input: {
  readonly legacyStateFilePath?: string;
  readonly scopeRoot: string;
}): Promise<void> {
  if (!input.legacyStateFilePath) {
    return;
  }

  const state = await new JsonDaemonStateFile(input.legacyStateFilePath).read();
  if (
    state?.status !== "running" ||
    state.pid === undefined ||
    !isProcessAlive(state.pid)
  ) {
    return;
  }

  throw new Error(
    `A legacy per-project ohbaby server is still running for ${input.scopeRoot}. Stop it explicitly with ohbaby serve stop from that project before starting the global server. It was not stopped automatically.`,
  );
}

async function tryReuseRunningDaemon(input: {
  readonly desktop: boolean;
  readonly explicitHost: boolean;
  readonly explicitPort: boolean;
  readonly healthCheck: DaemonHealthCheck;
  readonly packageVersion: string;
  readonly pidRecord: Awaited<ReturnType<FilePidFile["read"]>>;
  readonly requestedHost: string;
  readonly requestedPort: number;
  readonly scopeRoot: string;
  readonly stateFile: JsonDaemonStateFile;
}): Promise<RunningDaemonServer | undefined> {
  if (!input.pidRecord || !isProcessAlive(input.pidRecord.pid))
    return undefined;
  const state = await input.stateFile.read();
  if (
    state?.status !== "running" ||
    state.pid !== input.pidRecord.pid ||
    state.pidToken !== input.pidRecord.token
  ) {
    return undefined;
  }

  const url = urlFromState(state);
  if (!url || !state.host || !state.port) {
    return undefined;
  }

  // The PID lock also serializes simultaneous desktop and Web startups.
  // Reject ownership conflicts before any probe or workspace mutation.
  if (state.desktop) {
    throw new Error(
      input.desktop
        ? "An ohbaby desktop service is already running."
        : "Close the ohbaby desktop app before starting Web.",
    );
  }
  if (input.desktop) {
    throw new Error(
      "Stop ohbaby Web with ohbaby serve stop before starting the desktop app.",
    );
  }

  assertPackageVersionMatches({
    packageVersion: input.packageVersion,
    state,
    url,
  });

  if (!(await input.healthCheck(state))) {
    throw new Error(
      `ohbaby server is running globally at ${url}, but it did not answer the health check. Stop it with ohbaby serve stop. If the process is stale, inspect the user-level ~/.ohbaby/server state before removing it.`,
    );
  }

  assertRequestedEndpointMatchesState({
    explicitHost: input.explicitHost,
    explicitPort: input.explicitPort,
    requestedHost: input.requestedHost,
    requestedPort: input.requestedPort,
    state,
    url,
  });

  return {
    host: state.host,
    port: state.port,
    reused: true,
    scopeRoot: input.scopeRoot,
    stop(): Promise<void> {
      return Promise.resolve();
    },
    url: urlWithWorkspaceHint(url, input.scopeRoot),
  };
}

async function restoreWorkspaceInRunningDaemon(input: {
  readonly scopeRoot: string;
  readonly stateFile: JsonDaemonStateFile;
}): Promise<void> {
  if (isDefaultDirectory(input.scopeRoot)) return;
  const state = await input.stateFile.read();
  const url = state === undefined ? undefined : urlFromState(state);
  if (!url || !state?.authToken) {
    throw new Error("Global ohbaby server state is incomplete");
  }
  const response = await fetch(`${url}/v1/scopes/open`, {
    body: JSON.stringify({ directory: input.scopeRoot }),
    headers: {
      authorization: `Bearer ${state.authToken}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  if (!response.ok) {
    throw new Error(
      `Could not restore ${input.scopeRoot} in the workspace list (HTTP ${String(response.status)})`,
    );
  }
}

async function waitForRunningDaemon(
  input: Parameters<typeof tryReuseRunningDaemon>[0],
): Promise<RunningDaemonServer> {
  const deadline = Date.now() + STARTUP_READINESS_TIMEOUT_MS;
  for (;;) {
    const reusable = await tryReuseRunningDaemon(input);
    if (reusable) {
      return reusable;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        "ohbaby server owns the global pid file but did not become ready in time. It was not stopped automatically; inspect it with ohbaby serve status and restart it explicitly if needed.",
      );
    }
    await delay(STARTUP_READINESS_POLL_MS);
  }
}

async function startFreshDaemon(input: {
  readonly authToken: string;
  readonly options: StartDaemonServerOptions;
  readonly packageVersion: string;
  readonly pidFilePath: string;
  readonly port: number;
  readonly scopeRoot: string;
  readonly stateFilePath: string;
  readonly diagnosticsHandle?: ProcessLoggerHandle;
}): Promise<RunningDaemonServer> {
  let server: DaemonHttpServerHandle | undefined;
  let backendCleanupComplete = false;
  const cleanupBackend = async (): Promise<void> => {
    if (backendCleanupComplete) return;
    backendCleanupComplete = true;
    await input.options.backendCleanup?.();
  };
  const logger = input.diagnosticsHandle?.logger ?? NOOP_LOGGER;
  const supervisor = new Supervisor({
    async bootstrap(identity): Promise<DaemonRuntimeHandle> {
      await input.options.beforeBackendStart?.();
      const modelMetadataRefreshController =
        input.options.llmClient === undefined
          ? new AbortController()
          : undefined;
      const daemonJobOwners: NonNullable<
        PersistentUiBackendOptions["daemonJobOwners"]
      > = new Map();
      const createBackend = (workdir: string): PersistentUiBackendClient =>
        createPersistentUiBackendClient({
          daemonJobOwners,
          ...(input.options.dbPath === undefined
            ? {}
            : { dbPath: input.options.dbPath }),
          ...(input.options.llmClient === undefined
            ? {}
            : { llmClient: input.options.llmClient }),
          ...(modelMetadataRefreshController
            ? {
                silentModelMetadataRefresh: {
                  signal: modelMetadataRefreshController.signal,
                  onChange: () => daemon.notifySettingsChanged(["model"]),
                },
              }
            : {}),
          workdir,
          logger,
          releaseSideChatShellInWorkspace: (directory, sideChatId) =>
            daemon.releaseSideChatShellInWorkspace(directory, sideChatId),
          preflightSideChatInWorkspace: (directory, sideChatId) =>
            daemon.preflightSideChatInWorkspace(directory, sideChatId),
          closeSideChatInWorkspace: (directory, sideChatId) =>
            daemon.closeSideChatInWorkspace(directory, sideChatId),
        });
      const backend = createBackend(input.scopeRoot);
      const releaseDatabase = retainLocalDaemonDatabase();
      const workspaceRegistry = createWorkspaceRegistryIfAvailable();
      if (!isDefaultDirectory(input.scopeRoot))
        await workspaceRegistry?.open(input.scopeRoot);
      const cleanupDeleted = async (
        result: DeletedSessionData,
      ): Promise<DeletedSessionData> => {
        await cleanupDeletedSessionFiles(result, {
          log: (error) => {
            emitDiagnosticSafely(logger, sessionFilesCleanupFailed, { error });
          },
        });
        return result;
      };
      const daemon = createDaemonHttpServer({
        authToken: input.authToken,
        backend,
        createWorkspaceBackend: createBackend,
        enableSilentModelMetadataRefresh:
          modelMetadataRefreshController !== undefined,
        modelMetadataRefreshController,
        host: input.options.host ?? DEFAULT_HOST,
        listKnownWorkspaceScopes: () => listKnownSessionWorkingDirectories(),
        logger,
        sessionCatalog: {
          restore: (sessionId, restoreInput) =>
            restoreArchivedSession(sessionId, restoreInput),
          prepareDelete: recoverArchivedSessionShellJobs,
          prepareActiveDelete,
          deleteActive: (id, roots) =>
            deleteActiveSession(id, roots).then(cleanupDeleted),
          delete: (id) => deleteArchivedSession(id).then(cleanupDeleted),
          list: (query) => listGlobalSessions(query),
          remoteGroups: () => listRemoteGroups(),
          search: (query) => searchGlobalSessions(query),
          get: (sessionId) => getGlobalSession(sessionId),
          planMove: (sessionId, change, leaveTo) =>
            planSessionWorkspaceMove(sessionId, change, undefined, leaveTo),
          commitMove: (plan) => commitSessionWorkspaceMove(plan),
        },
        workspaceRegistry,
        onClientConnected: (clientId) => {
          supervisor.clientConnected(clientId);
        },
        onClientDisconnected: (clientId) => {
          supervisor.clientDisconnected(clientId);
        },
        onShutdown: () => supervisor.stopAndExit("requested"),
        pidToken: identity?.token,
        diagnosticsFile: input.diagnosticsHandle?.logFilePath,
        packageVersion: input.packageVersion,
        port: input.port,
        scopeRoot: input.scopeRoot,
        webAssetsDir: input.options.webAssetsDir,
        desktopKey: input.options.desktopKey,
        shared: input.options.sharedHost,
      });
      server = daemon;
      return createServerRuntime({
        authToken: input.authToken,
        desktop: input.options.desktopKey !== undefined,
        shared: input.options.sharedHost,
        backend,
        backendCleanup: cleanupBackend,
        packageVersion: input.packageVersion,
        releaseDatabase,
        scopeRoot: input.scopeRoot,
        server,
      });
    },
    pidFilePath: input.pidFilePath,
    stateFilePath: input.stateFilePath,
    ...(input.diagnosticsHandle === undefined
      ? {}
      : {
          logger,
          async disposeDiagnostics(): Promise<void> {
            await input.diagnosticsHandle?.dispose();
          },
        }),
  });

  try {
    await supervisor.start();
  } catch (error) {
    try {
      await cleanupBackend();
    } catch {
      /* Preserve startup failure. */
    }
    throw error;
  }
  const startedServer = server;
  if (!startedServer) {
    throw new Error("daemon server failed to initialize");
  }
  if (input.diagnosticsHandle !== undefined) {
    emitDiagnosticSafely(logger, serverStarted, {
      endpoint: startedServer.url,
    });
  }

  return {
    get host(): string {
      return startedServer.host;
    },
    get port(): number {
      return startedServer.port;
    },
    reused: false,
    ...(input.diagnosticsHandle?.logFilePath === undefined
      ? {}
      : { diagnosticsFilePath: input.diagnosticsHandle.logFilePath }),
    scopeRoot: input.scopeRoot,
    stop(): Promise<void> {
      return supervisor.stop();
    },
    get url(): string {
      return urlWithWorkspaceHint(startedServer.url, input.scopeRoot);
    },
  };
}

/** Inspect without creating a backend or touching the database. Another launcher
 * may own the startup lock before publishing its ready record. */
export async function inspectServeTarget(
  options: StartDaemonServerOptions = {},
): Promise<DaemonState | undefined> {
  const scope = await resolveStartScope(options);
  await assertNoLiveLegacyDaemon({
    legacyStateFilePath: scope.legacyStateFilePath,
    scopeRoot: scope.scopeRoot,
  });
  const pidFile = new FilePidFile(scope.pidFilePath);
  const file = new JsonDaemonStateFile(scope.stateFilePath);
  const deadline = Date.now() + 45_000;
  for (;;) {
    const state = await file.read();
    const lock = await pidFile.readForStartup();
    if (
      (state?.status === "running" || state?.status === "stopping") &&
      state.pid !== lock?.pid &&
      isProcessAlive(state.pid)
    )
      throw new Error(
        "Cannot verify the live ohbaby service's process lock. Check ohbaby serve status.",
      );
    if (!lock || !isProcessAlive(lock.pid)) return undefined;
    if (
      state?.status === "running" &&
      state.pid === lock.pid &&
      state.pidToken === lock.token
    ) {
      const url = urlFromState(state);
      if (!url || !state.authToken)
        throw new Error("Global ohbaby server state is incomplete");
      assertRequestedEndpointMatchesState({
        explicitHost: options.host !== undefined,
        explicitPort: !!options.port,
        requestedHost: options.host ?? DEFAULT_HOST,
        requestedPort: options.port ?? DEFAULT_PORT,
        state,
        url,
      });
      if (
        options.authToken !== undefined &&
        state.authToken !== options.authToken
      )
        throw new Error(
          "The running daemon uses a different authentication token.",
        );
      return state;
    }
    if (
      state?.status === "running" &&
      state.pid === lock.pid &&
      state.pidToken !== lock.token
    )
      throw new Error(
        "The running daemon identity does not match its process lock.",
      );
    if (Date.now() >= deadline)
      throw new Error(
        "The ohbaby daemon did not become ready. Check ohbaby serve status.",
      );
    await delay(50);
  }
}

export async function startDaemonServer(
  options: StartDaemonServerOptions = {},
): Promise<RunningDaemonServer> {
  const authToken = options.authToken ?? createDaemonAuthToken();
  const packageVersion = options.packageVersion ?? getAgentPackageVersion();
  const scope = await resolveStartScope(options);
  const healthCheck = options.healthCheck ?? fetchDaemonHealth;
  const stateFile = new JsonDaemonStateFile(scope.stateFilePath);
  const pidRecord = await new FilePidFile(scope.pidFilePath).readForStartup();
  const explicitHost = options.host !== undefined;
  const explicitPort = options.port !== undefined;
  const requestedHost = options.host ?? DEFAULT_HOST;
  const requestedPort = options.port ?? options.defaultPort ?? DEFAULT_PORT;
  await assertNoLiveLegacyDaemon({
    legacyStateFilePath: scope.legacyStateFilePath,
    scopeRoot: scope.scopeRoot,
  });
  if (options.sharedHost && pidRecord && isProcessAlive(pidRecord.pid))
    throw new Error("A daemon already holds the process lock.");
  const reusable = await tryReuseRunningDaemon({
    desktop: options.desktopKey !== undefined,
    explicitHost,
    explicitPort,
    healthCheck,
    packageVersion,
    pidRecord,
    requestedHost,
    requestedPort,
    scopeRoot: scope.scopeRoot,
    stateFile,
  });
  if (reusable) {
    if (options.healthCheck === undefined) {
      await restoreWorkspaceInRunningDaemon({
        scopeRoot: scope.scopeRoot,
        stateFile,
      });
    }
    return reusable;
  }
  if (pidRecord !== undefined && isProcessAlive(pidRecord.pid)) {
    const running = await waitForRunningDaemon({
      desktop: options.desktopKey !== undefined,
      explicitHost,
      explicitPort,
      healthCheck,
      packageVersion,
      pidRecord,
      requestedHost,
      requestedPort,
      scopeRoot: scope.scopeRoot,
      stateFile,
    });
    if (options.healthCheck === undefined) {
      await restoreWorkspaceInRunningDaemon({
        scopeRoot: scope.scopeRoot,
        stateFile,
      });
    }
    return running;
  }

  const diagnosticsHandle = await options.diagnosticsFactory?.({
    ohbabyHome: resolveOhbabyHome({ homeDirectory: options.homeDirectory }),
    workspaceRoot: scope.scopeRoot,
  });
  const logger: Logger = diagnosticsHandle?.logger ?? NOOP_LOGGER;

  try {
    const firstPort =
      explicitPort || (await isPortAvailable(requestedHost, requestedPort))
        ? requestedPort
        : 0;

    try {
      return await startFreshDaemon({
        authToken,
        diagnosticsHandle,
        options,
        packageVersion,
        pidFilePath: scope.pidFilePath,
        port: firstPort,
        scopeRoot: scope.scopeRoot,
        stateFilePath: scope.stateFilePath,
      });
    } catch (error) {
      if (!isAddressInUseError(error)) {
        throw error;
      }
      if (explicitPort) {
        throw new Error(
          `Port ${String(requestedPort)} is already in use for ${requestedHost}. Choose another port with --port, or stop the process currently using it.`,
          { cause: error },
        );
      }
      return await startFreshDaemon({
        authToken,
        diagnosticsHandle,
        options,
        packageVersion,
        pidFilePath: scope.pidFilePath,
        port: 0,
        scopeRoot: scope.scopeRoot,
        stateFilePath: scope.stateFilePath,
      });
    }
  } catch (error) {
    if (diagnosticsHandle !== undefined) {
      emitDiagnosticSafely(logger, serverStartFailed, { error });
    }
    try {
      await diagnosticsHandle?.dispose();
    } catch {
      // Diagnostics teardown cannot replace the authoritative startup error.
    }
    throw error;
  }
}

export async function readDaemonStatus(
  options: ReadDaemonStatusOptions = {},
): Promise<DaemonState | undefined> {
  const scope = await resolveDaemonScope({
    homeDirectory: options.homeDirectory,
    workdir: options.workdir,
  });
  const globalState = await new JsonDaemonStateFile(scope.stateFilePath).read();
  if (globalState !== undefined) {
    return globalState;
  }
  return new JsonDaemonStateFile(scope.legacyStateFilePath).read();
}

function isDaemonConnectionInfo(value: unknown): value is DaemonConnectionInfo {
  return (
    typeof value === "object" &&
    value !== null &&
    "clientId" in value &&
    typeof value.clientId === "string" &&
    "connectedAt" in value &&
    typeof value.connectedAt === "number" &&
    "scopeKey" in value &&
    typeof value.scopeKey === "string"
  );
}

export async function listDaemonConnections(
  options: ListDaemonConnectionsOptions = {},
): Promise<readonly DaemonConnectionInfo[]> {
  const scope = await resolveDaemonScope({
    homeDirectory: options.homeDirectory,
    workdir: options.workdir,
  });
  const state = await new JsonDaemonStateFile(scope.stateFilePath).read();
  if (state?.status !== "running") {
    return [];
  }
  const url = urlFromState(state);
  if (!url || !state.authToken) {
    throw new Error("Global ohbaby server state is incomplete");
  }
  assertPackageVersionMatches({
    packageVersion: options.packageVersion ?? getAgentPackageVersion(),
    state,
    url,
  });
  const response = await (options.fetch ?? globalThis.fetch)(
    `${url}/v1/connections`,
    {
      headers: { authorization: `Bearer ${state.authToken}` },
    },
  );
  if (!response.ok) {
    throw new Error(
      `Could not read ohbaby server connections (HTTP ${String(response.status)})`,
    );
  }
  const body: unknown = await response.json();
  if (
    typeof body !== "object" ||
    body === null ||
    !("connections" in body) ||
    !Array.isArray(body.connections) ||
    !body.connections.every(isDaemonConnectionInfo)
  ) {
    throw new Error("ohbaby server returned an invalid connections response");
  }
  return body.connections;
}

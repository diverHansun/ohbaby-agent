#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CoreAPI, DaemonStartupIntent } from "ohbaby-sdk";
import type { RemoteDaemonClientOptions } from "ohbaby-server";
import { createRPC } from "ohbaby-sdk";
import yargs from "yargs/yargs";
import { hideBin } from "yargs/helpers";
import { createRunCommand } from "./cli/commands/run.js";
import {
  startServeForeground,
  type InspectServeTarget,
} from "./cli/foreground.js";
import { createServeCommand } from "./cli/commands/serve.js";
import { createTerminalCommand } from "./cli/commands/terminal.js";
import { createUninstallCommand } from "./cli/commands/uninstall.js";
import {
  createUpdateCommand,
  runAutomaticUpdate,
} from "./cli/commands/update.js";
import type {
  CliCommandRuntime,
  CliCoreHost,
  CliCoreHostResult,
  CliGlobalOptions,
  CliStartupUpdate,
  CliWritable,
} from "./cli/commands/types.js";
import { readInstallInfo } from "./install/install-info.js";
import { readAutoUpdate } from "./update/settings.js";
import {
  reviewUpgrade,
  runUninstallPreflight,
  runUpgradePreflight,
  type UpgradePreflightRuntime,
} from "./update/preflight.js";
import {
  readUpdateNotice,
  refreshVersionCacheInBackground,
} from "./update/version-check.js";
import { EXIT_CODES } from "./cli/exit-codes.js";
import { readStdin } from "./cli/stdin.js";
import {
  explainStartupFailure,
  readStartupFailure,
} from "./cli/startup-failure.js";
import { createStdoutRenderer } from "./cli/stdout-renderer.js";
import { getCliPackageVersion } from "./package-version.js";
import { preloadReact } from "./react-production.js";
import { readServeCoexistenceNotice } from "./serve-awareness.js";
import type {
  DiagnosticEventDefinition,
  LoadRuntimeEnvOptions,
  LoadRuntimeEnvResult,
  Logger,
  ProcessLoggerHandle,
  ShutdownOptions,
  collectCleanup,
  createShutdownOptions,
  matchRecordedProcess,
  resolveOhbabyHome,
} from "ohbaby-agent";
import { StartupNoticeBuffer } from "./cli/startup-notice-buffer.js";

const VERSION = getCliPackageVersion();
const AGENT_RUNTIME_MODULE = "ohbaby-agent";
const SERVER_RUNTIME_MODULE = "ohbaby-server";

type RealpathResolver = (path: string) => string;

export function isDirectCliInvocation(
  moduleUrl: string,
  argvEntry: string | undefined,
  realpath: RealpathResolver = realpathSync.native,
): boolean {
  if (argvEntry === undefined) {
    return false;
  }
  if (moduleUrl === pathToFileURL(argvEntry).href) {
    return true;
  }
  try {
    return realpath(fileURLToPath(moduleUrl)) === realpath(argvEntry);
  } catch {
    return false;
  }
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

const DATABASE_NEWER_THAN_PROGRAM = "DATABASE_NEWER_THAN_PROGRAM";

/** Matches by structural code because the error class may come from another package copy. */
function findDatabaseNewerThanProgram(error: unknown): Error | undefined {
  for (let current = error, depth = 0; depth < 5; depth += 1) {
    if (!(current instanceof Error)) return undefined;
    if ((current as { code?: unknown }).code === DATABASE_NEWER_THAN_PROGRAM) {
      return current;
    }
    current = current.cause;
  }
  return undefined;
}

const AUTO_UPDATE_HINT =
  "Run ohbaby update --auto on to enable automatic updates.";

/**
 * Startup update hooks for the local TUI and `serve start`. The cache reads stay
 * offline; only automatic update initializes the proxy, right before it runs.
 */
function createStartupUpdate(input: {
  readonly resolveOhbabyHome: () => string;
  readonly initializeProxy: () => Promise<void>;
  readonly runtime: () => CliCommandRuntime;
  readonly pushStartupNotice: (message: string) => void;
}): CliStartupUpdate {
  const readNotice = (
    ohbabyHome: string,
  ): ReturnType<typeof readUpdateNotice> =>
    readUpdateNotice({ ohbabyHome, currentVersion: VERSION });
  return {
    readNotice(): string | undefined {
      const ohbabyHome = input.resolveOhbabyHome();
      const notice = readNotice(ohbabyHome);
      if (notice === undefined) return undefined;
      return readAutoUpdate(ohbabyHome)
        ? notice.message
        : `${notice.message} ${AUTO_UPDATE_HINT}`;
    },
    async runAutomaticUpdate(): Promise<"continue" | "exit"> {
      const ohbabyHome = input.resolveOhbabyHome();
      if (!readAutoUpdate(ohbabyHome)) return "continue";
      const notice = readNotice(ohbabyHome);
      if (notice === undefined) return "continue";
      await input.initializeProxy();
      const runtime = input.runtime();
      const messages: string[] = [];
      const decision = await runAutomaticUpdate({
        ohbabyHome,
        currentVersion: VERSION,
        targetVersion: notice.latestVersion,
        runtime: {
          ...runtime,
          stderr: {
            write(chunk: string): void {
              messages.push(chunk);
              runtime.stderr.write(chunk);
            },
          },
        },
      });
      if (decision === "continue") {
        // The TUI clears the screen on start, so repeat the reason inside it.
        for (const line of messages.join("").split("\n")) {
          if (line.trim().length > 0) input.pushStartupNotice(line);
        }
      }
      return decision;
    },
    refreshInBackground(): void {
      refreshVersionCacheInBackground({
        ohbabyHome: input.resolveOhbabyHome(),
      });
    },
  };
}

export interface RunOhbabyCliIo {
  readonly stderr?: CliWritable;
  readonly stdin?: Readable & { readonly isTTY?: boolean };
  readonly stdout?: CliWritable;
}

interface NetworkProxyHandle {
  dispose(): Promise<void>;
}
type InstallSystemProxy = (options?: {
  readonly onStatus?: (message: string) => void;
}) => Promise<NetworkProxyHandle>;

export interface RunOhbabyCliDependencies {
  readonly prepareSystemProxy?: (signal: AbortSignal) => InstallSystemProxy;
  readonly installSystemProxy?: InstallSystemProxy;
  readonly onHostShutdownComplete?: () => void;
  readonly createCoreHost?: (options: CliGlobalOptions) => CliCoreHostResult;
  readonly listDaemonConnections?: NonNullable<
    CliCommandRuntime["listDaemonConnections"]
  >;
  readonly loadRuntimeEnvIntoProcessEnv?: (
    options?: LoadRuntimeEnvOptions,
  ) => Promise<void> | void;
  readonly openUrl?: CliCommandRuntime["openUrl"];
  readonly readServeCoexistenceNotice?: () => Promise<string | undefined>;
  /** Enables startup update checks; injected tests opt in explicitly. */
  readonly resolveOhbabyHome?: () => string;
  readonly resolveOhbabyDataPaths?: CliCommandRuntime["resolveOhbabyDataPaths"];
  readonly reviewUpgrade?: CliCommandRuntime["reviewUpgrade"];
  readonly runUpgradePreflight?: CliCommandRuntime["runUpgradePreflight"];
  readonly runUninstallPreflight?: CliCommandRuntime["runUninstallPreflight"];
  readonly readDaemonStatus?: CliCommandRuntime["readDaemonStatus"];
  readonly startDaemonServer?: (
    options: Parameters<CliCommandRuntime["startDaemonServer"]>[0] & {
      readonly beforeBackendStart?: () => Promise<void>;
      readonly backendCleanup?: () => Promise<void>;
    },
  ) => ReturnType<CliCommandRuntime["startDaemonServer"]>;
  readonly stopDaemonFromState?: CliCommandRuntime["stopDaemonFromState"];
}

interface AgentRuntimeModule {
  readonly OHBABY_DATABASE_FILE_NAME?: unknown;
  readonly resolveOhbabyDataRoot?: unknown;
  readonly installSystemProxy?: unknown;
  readonly collectCleanup?: typeof collectCleanup;
  readonly createShutdownOptions?: typeof createShutdownOptions;
  readonly buildCoreAPIImpl?: unknown;
  readonly createProcessLogger?: unknown;
  readonly durationClockAnomaly?: unknown;
  readonly loadRuntimeEnvIntoProcessEnv?: unknown;
  readonly resolveOhbabyHome?: typeof resolveOhbabyHome;
  readonly matchRecordedProcess?: typeof matchRecordedProcess;
}

type AgentCoreFactoryOptions = CliGlobalOptions & {
  readonly watchModelConfig?: boolean;
  readonly diagnosticsFilePath?: string;
  readonly logger?: Logger;
};

type DefaultStartDaemonServerOptions = Parameters<
  NonNullable<CliCommandRuntime["startDaemonServer"]>
>[0] & {
  readonly sharedHost?: boolean;
  readonly beforeBackendStart?: () => Promise<void>;
  readonly backendCleanup?: () => Promise<void>;
  readonly diagnosticsFactory?: (context: {
    readonly ohbabyHome: string;
    readonly workspaceRoot: string;
  }) => Promise<ProcessLoggerHandle | undefined>;
};

type DefaultStartDaemonServer = (
  options: DefaultStartDaemonServerOptions,
) => ReturnType<NonNullable<CliCommandRuntime["startDaemonServer"]>>;

function emitWithoutAffectingProduct<Input>(
  logger: Logger,
  definition: DiagnosticEventDefinition<Input>,
  input: NoInfer<Input>,
): void {
  try {
    logger.emit(definition, input);
  } catch {
    // Diagnostics failures must not interrupt the terminal UI.
  }
}

interface ServerRuntimeModule {
  readonly createRemoteCoreApiHost?: unknown;
  readonly inspectDaemonForMaintenance?: unknown;
  readonly inspectDaemonForUpgrade?: unknown;
  readonly listDaemonConnections?: unknown;
  readonly readDaemonStatus?: unknown;
  readonly startDaemonServer?: unknown;
  readonly inspectServeTarget?: unknown;
  readonly stopDaemonFromState?: unknown;
}

function createRpcCoreHost(host: CliCoreHost): CliCoreHost {
  const rpc = createRPC<CoreAPI>();
  rpc.connectImpl(host.core);
  return {
    remoteDisconnected: host.remoteDisconnected,
    reportDurationClockAnomaly: host.reportDurationClockAnomaly,
    callbacks: host.callbacks,
    core: rpc.createProxy(host.callbacks),
    dispose: host.dispose,
    closeAdmission: host.closeAdmission,
    ...(host.diagnosticsFilePath === undefined
      ? {}
      : { diagnosticsFilePath: host.diagnosticsFilePath }),
    ...(host.diagnosticsUnavailable === undefined
      ? {}
      : { diagnosticsUnavailable: host.diagnosticsUnavailable }),
    ...(host.subscribeDiagnosticsUnavailable === undefined
      ? {}
      : {
          subscribeDiagnosticsUnavailable: host.subscribeDiagnosticsUnavailable,
        }),
  };
}

async function importRuntimeModule(specifier: string): Promise<unknown> {
  // eslint-disable-next-line no-restricted-syntax -- Audited composition-root runtime loader; all other CLI variable imports are forbidden.
  return import(specifier);
}

function requireFunction(
  value: unknown,
  name: string,
  moduleName: string,
): (...args: unknown[]) => unknown {
  if (typeof value !== "function") {
    throw new Error(`Missing ${name} export from ${moduleName}`);
  }
  return value as (...args: unknown[]) => unknown;
}

type RuntimeExportFunction = (...args: unknown[]) => unknown;

function optionalRuntimeExport(
  runtimeModule: Record<string, unknown>,
  name: string,
): RuntimeExportFunction | undefined {
  const value = Object.prototype.hasOwnProperty.call(runtimeModule, name)
    ? runtimeModule[name]
    : undefined;
  return typeof value === "function"
    ? (value as RuntimeExportFunction)
    : undefined;
}

function missingRuntimeDependency(name: string): never {
  throw new Error(`CLI runtime dependency ${name} was not initialized`);
}

async function openUrlWithSystemBrowser(url: string): Promise<void> {
  const command =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function assertStartupOptions(options: CliGlobalOptions): void {
  if (options.resume !== undefined && options.continue === true) {
    throw new Error("--resume and --continue cannot be used together");
  }
}

function startupIntentFromOptions(
  options: CliGlobalOptions,
): DaemonStartupIntent {
  return {
    ...(options.continue === true
      ? { startupSessionMode: { type: "continue" as const } }
      : { startupSessionMode: { type: "fresh" as const } }),
    ...(options.resume === undefined
      ? {}
      : { resumeSessionId: options.resume }),
    ...(!options.mode && !options.permission
      ? {}
      : {
          initialPermission: {
            ...(options.permission && { level: options.permission }),
            ...(options.mode && { mode: options.mode }),
          },
        }),
  };
}

function remoteHostOptionsFromCliOptions(
  options: CliGlobalOptions,
): RemoteDaemonClientOptions | undefined {
  if (options.remotePort === undefined) {
    return undefined;
  }
  assertStartupOptions(options);
  return {
    ...(options.remoteAuthToken === undefined
      ? {}
      : { authToken: options.remoteAuthToken }),
    directory: process.cwd(),
    host: options.remoteHost,
    port: options.remotePort,
    startupIntent: startupIntentFromOptions(options),
  };
}

class RemoteTuiError extends Error {}

/** Check before creating a client: initializeClient can open or resume a session. */
async function verifyRemoteTuiVersion({
  host,
  port,
  authToken,
}: RemoteDaemonClientOptions): Promise<void> {
  const url = `http://${host ?? "127.0.0.1"}:${String(port)}/api/health`;
  let version: string | undefined;
  try {
    const response = await fetch(url, {
      headers: {
        ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
        "x-ohbaby-client-kind": "tui",
        "x-ohbaby-version": VERSION,
      },
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (response.status === 401 || response.status === 403)
      throw new RemoteTuiError(
        "Remote TUI access denied. Check --remote-auth-token and run ohbaby serve on the remote host.",
      );
    if (response.ok) {
      const health = (await response.json()) as {
        ok?: boolean;
        packageVersion?: unknown;
      };
      if (
        health.ok &&
        typeof health.packageVersion === "string" &&
        health.packageVersion.trim()
      )
        version = health.packageVersion;
    }
  } catch (error) {
    if (error instanceof RemoteTuiError) throw error;
  }
  if (version !== VERSION)
    throw new RemoteTuiError(
      `Remote TUI ${VERSION} requires a matching daemon (found ${version ?? "unknown"}). Check ohbaby serve on the remote host and use the same ohbaby version on both machines.`,
    );
}

async function loadDefaultDependencies(
  onServeDiagnosticsUnavailable: () => void,
): Promise<RunOhbabyCliDependencies> {
  const runtimeModule = (await importRuntimeModule(
    AGENT_RUNTIME_MODULE,
  )) as AgentRuntimeModule;
  const buildCoreAPIImpl = requireFunction(
    runtimeModule.buildCoreAPIImpl,
    "buildCoreAPIImpl",
    AGENT_RUNTIME_MODULE,
  ) as (options: AgentCoreFactoryOptions) => CliCoreHost | Promise<CliCoreHost>;
  const createProcessLogger = (options: {
    readonly ohbabyHome?: string;
    readonly onUnavailable?: () => void;
    readonly role: "serve" | "tui";
    readonly workspaceRoot: string;
  }): Promise<ProcessLoggerHandle> => {
    const createLogger = requireFunction(
      runtimeModule.createProcessLogger,
      "createProcessLogger",
      AGENT_RUNTIME_MODULE,
    ) as (input: typeof options) => Promise<ProcessLoggerHandle>;
    return createLogger(options);
  };
  const loadRuntimeEnvIntoProcessEnv = requireFunction(
    runtimeModule.loadRuntimeEnvIntoProcessEnv,
    "loadRuntimeEnvIntoProcessEnv",
    AGENT_RUNTIME_MODULE,
  ) as (
    options?: LoadRuntimeEnvOptions,
  ) => Promise<LoadRuntimeEnvResult> | LoadRuntimeEnvResult;
  let runtimeEnvResult: LoadRuntimeEnvResult | undefined;

  let serverRuntimePromise: Promise<ServerRuntimeModule> | undefined;
  const loadServerRuntimeModule = (): Promise<ServerRuntimeModule> => {
    serverRuntimePromise ??= importRuntimeModule(
      SERVER_RUNTIME_MODULE,
    ) as Promise<ServerRuntimeModule>;
    return serverRuntimePromise;
  };
  const requireServerFunction = async (
    name: keyof ServerRuntimeModule,
  ): Promise<(...args: unknown[]) => unknown> => {
    const serverModule = await loadServerRuntimeModule();
    return requireFunction(
      optionalRuntimeExport(serverModule as Record<string, unknown>, name),
      name,
      SERVER_RUNTIME_MODULE,
    );
  };

  const resolveHomeExport = optionalRuntimeExport(
    runtimeModule as Record<string, unknown>,
    "resolveOhbabyHome",
  ) as typeof resolveOhbabyHome | undefined;

  const loadPreflightRuntime = async (): Promise<UpgradePreflightRuntime> => {
    if (!resolveHomeExport) {
      throw new Error("Missing resolveOhbabyHome export from ohbaby-agent");
    }
    return {
      resolveOhbabyHome: resolveHomeExport,
      inspectDaemonForMaintenance: (await requireServerFunction(
        "inspectDaemonForMaintenance",
      )) as UpgradePreflightRuntime["inspectDaemonForMaintenance"],
      inspectDaemonForUpgrade: (await requireServerFunction(
        "inspectDaemonForUpgrade",
      )) as UpgradePreflightRuntime["inspectDaemonForUpgrade"],
      stopDaemonFromState: (await requireServerFunction(
        "stopDaemonFromState",
      )) as UpgradePreflightRuntime["stopDaemonFromState"],
    };
  };

  return {
    ...(resolveHomeExport === undefined
      ? {}
      : { resolveOhbabyHome: (): string => resolveHomeExport() }),
    resolveOhbabyDataPaths() {
      const resolveDataRoot = requireFunction(
        runtimeModule.resolveOhbabyDataRoot,
        "resolveOhbabyDataRoot",
        AGENT_RUNTIME_MODULE,
      ) as () => string;
      const databaseName = runtimeModule.OHBABY_DATABASE_FILE_NAME;
      if (typeof databaseName !== "string") {
        throw new Error("Missing database file name from ohbaby-agent");
      }
      const dataRoot = resolveDataRoot();
      const configuredDatabase = process.env.OHBABY_DB_PATH;
      return {
        dataRoot,
        databasePath:
          configuredDatabase === undefined
            ? join(dataRoot, databaseName)
            : resolve(configuredDatabase),
      };
    },
    async reviewUpgrade(options) {
      return reviewUpgrade(options, await loadPreflightRuntime());
    },
    async runUpgradePreflight(options) {
      return runUpgradePreflight(options, await loadPreflightRuntime());
    },
    async runUninstallPreflight(options) {
      return runUninstallPreflight(options, await loadPreflightRuntime());
    },
    readServeCoexistenceNotice(): Promise<string | undefined> {
      const resolveHome = runtimeModule.resolveOhbabyHome;
      const matchProcess = runtimeModule.matchRecordedProcess;
      return resolveHome && matchProcess
        ? readServeCoexistenceNotice(
            { packageVersion: VERSION },
            resolveHome,
            matchProcess,
          )
        : Promise.resolve(undefined);
    },
    prepareSystemProxy: optionalRuntimeExport(
      runtimeModule as Record<string, unknown>,
      "prepareSystemProxy",
    ) as RunOhbabyCliDependencies["prepareSystemProxy"],
    installSystemProxy: requireFunction(
      runtimeModule.installSystemProxy,
      "installSystemProxy",
      AGENT_RUNTIME_MODULE,
    ) as InstallSystemProxy,
    async createCoreHost(options): Promise<CliCoreHost> {
      const { diagnosticsRole, ...agentOptions } = options;
      const remoteOptions = remoteHostOptionsFromCliOptions(options);
      if (remoteOptions !== undefined) {
        const createRemoteCoreApiHost = (await requireServerFunction(
          "createRemoteCoreApiHost",
        )) as (
          remoteOptions: RemoteDaemonClientOptions,
        ) => CliCoreHost | Promise<CliCoreHost>;
        await verifyRemoteTuiVersion(remoteOptions);
        const disconnect = new AbortController();
        const host = await createRemoteCoreApiHost({
          ...remoteOptions,
          tui: {
            version: VERSION,
            onDisconnect: () => {
              disconnect.abort();
            },
          },
        });
        return { ...host, remoteDisconnected: disconnect.signal };
      }
      if (diagnosticsRole !== "tui") {
        return buildCoreAPIImpl(agentOptions);
      }
      let diagnosticsUnavailable = false;
      let diagnosticsUnavailablePresented = false;
      const diagnosticsUnavailableListeners = new Set<() => void>();
      const handle = await createProcessLogger({
        onUnavailable(): void {
          if (diagnosticsUnavailable) {
            return;
          }
          diagnosticsUnavailable = true;
          if (diagnosticsUnavailableListeners.size > 0) {
            diagnosticsUnavailablePresented = true;
          }
          for (const listener of diagnosticsUnavailableListeners) {
            listener();
          }
        },
        role: "tui",
        workspaceRoot: runtimeEnvResult?.projectRoot ?? process.cwd(),
      });
      const diagnosticsFilePath = handle.logFilePath;
      try {
        const host = await buildCoreAPIImpl({
          ...agentOptions,
          watchModelConfig: true,
          ...(diagnosticsFilePath === undefined ? {} : { diagnosticsFilePath }),
          logger: handle.logger,
        });
        return {
          ...host,
          reportDurationClockAnomaly: (identity: string): void => {
            emitWithoutAffectingProduct(
              handle.logger,
              runtimeModule.durationClockAnomaly as DiagnosticEventDefinition<{
                readonly identity: string;
              }>,
              { identity },
            );
          },
          ...(diagnosticsFilePath === undefined ? {} : { diagnosticsFilePath }),
          diagnosticsUnavailable: () =>
            diagnosticsUnavailable && !diagnosticsUnavailablePresented,
          subscribeDiagnosticsUnavailable(listener): () => void {
            if (diagnosticsUnavailable) {
              diagnosticsUnavailablePresented = true;
              listener();
              return () => undefined;
            }
            diagnosticsUnavailableListeners.add(listener);
            return (): void => {
              diagnosticsUnavailableListeners.delete(listener);
            };
          },
          async dispose(options?: ShutdownOptions): Promise<void> {
            const sharedOptions =
              options ?? runtimeModule.createShutdownOptions?.();
            if (!sharedOptions || !runtimeModule.collectCleanup)
              throw new Error(
                "Agent runtime is missing shared shutdown support",
              );
            host.closeAdmission?.();
            const result = await runtimeModule.collectCleanup(sharedOptions, {
              host: () => host.dispose(sharedOptions),
            });
            const diagnostics = await runtimeModule.collectCleanup(
              sharedOptions,
              {
                diagnostics: () => handle.dispose(),
              },
            );
            const errors = [...result.errors, ...diagnostics.errors];
            if (errors.length) throw new Error(errors.join("; "));
          },
        };
      } catch (error) {
        await handle.dispose();
        throw error;
      }
    },
    async loadRuntimeEnvIntoProcessEnv(options): Promise<void> {
      runtimeEnvResult = await loadRuntimeEnvIntoProcessEnv(options);
    },
    async listDaemonConnections(): Promise<
      readonly import("./cli/commands/types.js").CliDaemonConnection[]
    > {
      const listDaemonConnections = (await requireServerFunction(
        "listDaemonConnections",
      )) as NonNullable<CliCommandRuntime["listDaemonConnections"]>;
      return listDaemonConnections();
    },
    async readDaemonStatus(): ReturnType<
      CliCommandRuntime["readDaemonStatus"]
    > {
      const readDaemonStatus = (await requireServerFunction(
        "readDaemonStatus",
      )) as CliCommandRuntime["readDaemonStatus"];
      return readDaemonStatus();
    },
    async startDaemonServer(
      options,
    ): ReturnType<CliCommandRuntime["startDaemonServer"]> {
      if (process.env.OHBABY_SHARED_DAEMON !== "1" && !options.desktopKey) {
        const inspect = (await requireServerFunction(
          "inspectServeTarget",
        )) as InspectServeTarget;
        try {
          return await startServeForeground(options, VERSION, inspect);
        } catch (error) {
          const configured = process.env.OHBABY_LOG_DIR?.trim();
          const logRoot = configured
            ? configured
            : resolveHomeExport && join(resolveHomeExport(), "logs");
          throw logRoot && error instanceof Error
            ? explainStartupFailure(error, logRoot)
            : error;
        }
      }
      const sharedHost = process.env.OHBABY_SHARED_DAEMON === "1";
      delete process.env.OHBABY_SHARED_DAEMON;
      // Both launchers close the startup diagnostics pipe when the daemon is ready.
      // A later stderr write (for example a ConPTY warning) must not take it down.
      if (sharedHost) {
        process.stderr.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "EPIPE") throw error;
        });
      }
      const startDaemonServer = (await requireServerFunction(
        "startDaemonServer",
      )) as DefaultStartDaemonServer;
      const starting = startDaemonServer({
        ...options,
        sharedHost,
        diagnosticsFactory: async (context: {
          readonly ohbabyHome: string;
          readonly workspaceRoot: string;
        }): Promise<ProcessLoggerHandle | undefined> => {
          const handle = await createProcessLogger({
            ohbabyHome: context.ohbabyHome,
            onUnavailable(): void {
              onServeDiagnosticsUnavailable();
            },
            role: "serve",
            workspaceRoot: context.workspaceRoot,
          });
          if (handle.logFilePath === undefined) {
            return undefined;
          }
          return handle;
        },
      });
      if (!sharedHost) return starting;
      try {
        return { ...(await starting), foreground: "host" };
      } catch (error) {
        // Text on stderr cannot tell the launcher whether a retry makes sense.
        const failure = readStartupFailure(error);
        if (failure && process.connected) process.send?.(failure);
        throw error;
      }
    },
    async stopDaemonFromState(
      options,
    ): ReturnType<CliCommandRuntime["stopDaemonFromState"]> {
      const stopDaemonFromState = (await requireServerFunction(
        "stopDaemonFromState",
      )) as CliCommandRuntime["stopDaemonFromState"];
      return stopDaemonFromState(options);
    },
  };
}

export async function runOhbabyCli(
  argv: readonly string[] = process.argv,
  io: RunOhbabyCliIo = {},
  dependencies: RunOhbabyCliDependencies = {},
): Promise<number> {
  // The desktop launcher hands off its key once. Consume it before loading
  // project configuration or creating any workers, tools or child processes.
  const desktop = process.env.OHBABY_DESKTOP === "1";
  const desktopKey = process.env.OHBABY_DESKTOP_KEY;
  delete process.env.OHBABY_DESKTOP;
  delete process.env.OHBABY_DESKTOP_KEY;
  // Taken before project configuration is loaded; see preloadReact.
  const initialNodeEnv = process.env.NODE_ENV;
  const stderr = io.stderr ?? process.stderr;
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  // The installers and the desktop app run these to inspect an installation.
  // Answer before loading the agent, project configuration or the database.
  // Any other combination of arguments goes through the full parser.
  const args = hideBin([...argv]);
  if (args.length === 1 && args[0] === "--version") {
    stdout.write(`${VERSION}\n`);
    return EXIT_CODES.ok;
  }
  if (args.length === 1 && args[0] === "--install-info") {
    stdout.write(`${JSON.stringify(readInstallInfo())}\n`);
    return EXIT_CODES.ok;
  }
  const startupNotices = new StartupNoticeBuffer();
  const defaultDependencies =
    dependencies.createCoreHost && dependencies.loadRuntimeEnvIntoProcessEnv
      ? undefined
      : await loadDefaultDependencies(() => {
          stderr.write(
            "Diagnostics file logging became unavailable; the server continued without it.\n",
          );
        });
  const createCoreHost =
    dependencies.createCoreHost ?? defaultDependencies?.createCoreHost;
  const loadRuntimeEnvIntoProcessEnv =
    dependencies.loadRuntimeEnvIntoProcessEnv ??
    defaultDependencies?.loadRuntimeEnvIntoProcessEnv;
  const readDaemonStatus =
    dependencies.readDaemonStatus ??
    defaultDependencies?.readDaemonStatus ??
    ((): ReturnType<CliCommandRuntime["readDaemonStatus"]> =>
      missingRuntimeDependency("readDaemonStatus"));
  const listDaemonConnections =
    dependencies.listDaemonConnections ??
    defaultDependencies?.listDaemonConnections;
  const startDaemonServer =
    dependencies.startDaemonServer ??
    defaultDependencies?.startDaemonServer ??
    ((): ReturnType<CliCommandRuntime["startDaemonServer"]> =>
      missingRuntimeDependency("startDaemonServer"));
  const stopDaemonFromState =
    dependencies.stopDaemonFromState ??
    defaultDependencies?.stopDaemonFromState ??
    ((): ReturnType<CliCommandRuntime["stopDaemonFromState"]> =>
      missingRuntimeDependency("stopDaemonFromState"));
  const openUrl = dependencies.openUrl ?? openUrlWithSystemBrowser;
  const coexistenceNotice =
    dependencies.readServeCoexistenceNotice ??
    defaultDependencies?.readServeCoexistenceNotice;
  const resolveHome =
    dependencies.resolveOhbabyHome ?? defaultDependencies?.resolveOhbabyHome;

  if (!createCoreHost || !loadRuntimeEnvIntoProcessEnv) {
    throw new Error("CLI runtime dependencies were not initialized");
  }

  const proxyOwnership = { server: false };
  let proxyHandle: NetworkProxyHandle | undefined;
  const initializeProxy = async (
    install = dependencies.installSystemProxy ??
      defaultDependencies?.installSystemProxy,
  ): Promise<void> => {
    if (!proxyHandle && install) {
      proxyHandle = await install({
        onStatus: (message) => {
          stderr.write(`${message}\n`);
        },
      });
    }
  };
  const disposeProxy = async (): Promise<void> => {
    const handle = proxyHandle;
    proxyHandle = undefined;
    await handle?.dispose();
  };
  let exitCode: number = EXIT_CODES.ok;
  const runtime: CliCommandRuntime = {
    onHostShutdownComplete: dependencies.onHostShutdownComplete,
    initializeProxy,
    resolveOhbabyDataPaths:
      dependencies.resolveOhbabyDataPaths ??
      defaultDependencies?.resolveOhbabyDataPaths,
    reviewUpgrade:
      dependencies.reviewUpgrade ?? defaultDependencies?.reviewUpgrade,
    runUpgradePreflight:
      dependencies.runUpgradePreflight ??
      defaultDependencies?.runUpgradePreflight,
    runUninstallPreflight:
      dependencies.runUninstallPreflight ??
      defaultDependencies?.runUninstallPreflight,
    ...(resolveHome === undefined ? {} : { resolveOhbabyHome: resolveHome }),
    ...(resolveHome === undefined
      ? {}
      : {
          startupUpdate: createStartupUpdate({
            resolveOhbabyHome: resolveHome,
            initializeProxy,
            runtime: () => runtime,
            pushStartupNotice: (message) => {
              startupNotices.push(message);
            },
          }),
        }),
    async createCoreHost(options) {
      if (options.remotePort === undefined) await initializeProxy();
      return createRpcCoreHost(await createCoreHost(options));
    },
    createStdoutRenderer(options = {}) {
      return createStdoutRenderer({
        ...options,
        write:
          options.write ??
          ((chunk: string): void => {
            stdout.write(chunk);
          }),
        writeError:
          options.writeError ??
          ((chunk: string): void => {
            stderr.write(chunk);
          }),
      });
    },
    failUsage(message): never {
      throw new CliUsageError(message);
    },
    isStdinTTY() {
      return stdin.isTTY === true;
    },
    isStdoutTTY() {
      return (stdout as { readonly isTTY?: boolean }).isTTY === true;
    },
    listDaemonConnections,
    openUrl,
    readDaemonStatus,
    readStdin() {
      return readStdin(stdin);
    },
    async loadTerminalUi() {
      await preloadReact(initialNodeEnv);
      return import("./tui-entry.js");
    },
    setExitCode(code) {
      exitCode = code;
    },
    ...(coexistenceNotice === undefined
      ? {}
      : {
          async showServeCoexistenceNotice(): Promise<void> {
            const notice = await coexistenceNotice();
            if (notice) {
              stderr.write(notice);
            }
          },
        }),
    async startDaemonServer(options) {
      if (
        desktop !== (desktopKey !== undefined) ||
        (desktop && !desktopKey?.trim())
      ) {
        throw new CliUsageError("Invalid ohbaby desktop launch credentials.");
      }
      const query = new AbortController();
      const prepare =
        dependencies.prepareSystemProxy ??
        defaultDependencies?.prepareSystemProxy;
      const prepared =
        process.platform === "win32" &&
        process.env.OHBABY_SHARED_DAEMON === "1" &&
        !dependencies.installSystemProxy
          ? prepare?.(query.signal)
          : undefined;
      const server = await startDaemonServer({
        ...options,
        ...(desktop ? { desktopKey } : {}),
        beforeBackendStart: () => initializeProxy(prepared),
        backendCleanup: disposeProxy,
      }).finally(() => {
        query.abort();
      });
      proxyOwnership.server = !server.reused;
      return server;
    },
    stderr,
    stdout,
    stopDaemonFromState,
    takeStartupNotices: () => startupNotices.takeAll(),
  };

  try {
    await loadRuntimeEnvIntoProcessEnv();
    await yargs(args)
      .scriptName("ohbaby")
      .option("mode", {
        choices: ["plan", "auto"] as const,
        describe: "set initial execution mode",
        type: "string",
      })
      .option("permission", {
        choices: ["default", "auto-review", "full-access"] as const,
        describe: "set initial permission level",
        type: "string",
      })
      .command(createTerminalCommand(runtime))
      .command(createRunCommand(runtime))
      .command(createServeCommand(runtime, stdin))
      .command(createUpdateCommand(runtime, stdin))
      .command(createUninstallCommand(runtime, stdin))
      .demandCommand(0, 1)
      .strict()
      .help()
      .version(VERSION)
      .exitProcess(false)
      .fail((message, error) => {
        // Handler failures reach here too; keep structured errors intact.
        if (
          error instanceof RemoteTuiError ||
          findDatabaseNewerThanProgram(error)
        )
          throw error;
        throw new CliUsageError(message);
      })
      .parseAsync();
    return exitCode;
  } catch (error) {
    if (error instanceof RemoteTuiError) {
      stderr.write(`${error.message}\n`);
      return EXIT_CODES.failure;
    }
    if (error instanceof CliUsageError) {
      stderr.write(`${error.message}\n`);
      return EXIT_CODES.usage;
    }
    const newerDatabase = findDatabaseNewerThanProgram(error);
    if (newerDatabase) {
      stderr.write(`${newerDatabase.message}\n`);
      return EXIT_CODES.databaseNewer;
    }
    throw error;
  } finally {
    if (!proxyOwnership.server) await disposeProxy();
  }
}

if (isDirectCliInvocation(import.meta.url, process.argv[1])) {
  let hostShutdownComplete = false;
  runOhbabyCli(
    process.argv,
    {},
    {
      onHostShutdownComplete: () => {
        hostShutdownComplete = true;
      },
    },
  )
    .then((code) => {
      if (hostShutdownComplete) process.exit(code);
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      if (hostShutdownComplete) process.exit(EXIT_CODES.failure);
      process.exitCode = EXIT_CODES.failure;
    });
}

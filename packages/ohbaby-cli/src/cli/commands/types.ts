import type {
  InstallPreflightOptions,
  UpgradePreflight,
  UpgradePreflightOptions,
  UpgradeReview,
  UpgradeReviewOptions,
} from "../../update/preflight.js";
import type {
  CoreAPI,
  SDKAPI,
  UiEventHandler,
  UiInitialPermission,
  UiUnsubscribe,
} from "ohbaby-sdk";
import type { createStdoutRenderer } from "../stdout-renderer.js";
import type { ShutdownOptions } from "ohbaby-agent";
import type {
  StopDaemonFromStateOptions,
  StopDaemonResult,
} from "ohbaby-server";

export type CliDaemonStatus = "running" | "stopping" | "stopped" | "crashed";

export interface CliDaemonState {
  readonly status: CliDaemonStatus;
  readonly pid?: number;
  readonly startedAt?: number;
  readonly updatedAt: number;
  readonly error?: string;
  readonly host?: string;
  readonly packageVersion?: string;
  readonly port?: number;
  readonly scopeRoot?: string;
}

export interface CliStartDaemonServerOptions {
  readonly authToken?: string;
  readonly desktopKey?: string;
  readonly host?: string;
  readonly port?: number;
  readonly dbPath?: string;
  readonly webAssetsDir?: string;
}

export interface CliRunningDaemonServer {
  readonly foreground?: "acquired" | "duplicate" | "host";
  readonly waitUntilClosed?: () => Promise<void>;
  readonly diagnosticsFilePath?: string;
  /** Only for the launcher that started this service. */
  readonly pidToken?: string;
  readonly cleanupUnconfirmed?: boolean;
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly reused: boolean;
  readonly scopeRoot: string;
  stop(): Promise<void>;
}

export interface CliDaemonConnection {
  readonly clientId: string;
  readonly connectedAt: number;
  readonly scopeKey: string;
}

export interface CliGlobalOptions {
  readonly continue?: boolean;
  readonly diagnosticsRole?: "tui";
  readonly inProcess?: boolean;
  readonly mode?: "plan" | "auto";
  readonly permission?: "default" | "auto-review" | "full-access";
  readonly remoteHost?: string;
  readonly remotePort?: number;
  readonly remoteAuthToken?: string;
  readonly resume?: string;
}

export interface CliCoreHost {
  readonly remoteDisconnected?: AbortSignal;
  readonly reportDurationClockAnomaly?: (identity: string) => void;
  readonly core: CoreAPI;
  readonly callbacks: SDKAPI;
  readonly closeAdmission?: () => void;
  readonly dispose: (options?: ShutdownOptions) => Promise<void>;
  readonly diagnosticsFilePath?: string;
  readonly diagnosticsUnavailable?: () => boolean;
  readonly subscribeDiagnosticsUnavailable?: (
    listener: () => void,
  ) => () => void;
}

export type CliCoreHostResult = CliCoreHost | Promise<CliCoreHost>;

export interface CliWritable {
  write(chunk: string): unknown;
}

export interface TerminalUiLifecycle {
  readonly waitUntilExit?: () => Promise<unknown>;
  readonly unmount?: () => void;
}

interface CliTerminalUi {
  /** Terminal capability probes that must finish before Ink owns stdin. */
  readonly prepareTerminalUi?: () => Promise<void>;
  readonly renderTerminalUi: (options: {
    readonly initialPermission?: UiInitialPermission;
    /** Connected to a daemon with --remote-port. */
    readonly remote?: boolean;
    readonly reportDurationClockAnomaly?: (identity: string) => void;
    readonly pendingPromptWorkspace?: string;
    readonly clearOnStart?: boolean;
    readonly client: CoreAPI;
    readonly initialNotices?: readonly string[];
    readonly subscribeEvents: (handler: UiEventHandler) => UiUnsubscribe;
    readonly subscribeDiagnosticsUnavailable?: (
      listener: () => void,
    ) => () => void;
  }) => TerminalUiLifecycle;
}

export type CliStartupUpdateDecision = "continue" | "exit";

/** Startup update hooks used only by the local TUI and `serve start`. */
export interface CliStartupUpdate {
  /** Reads the cached update notice. It never touches the network. */
  readonly readNotice: () => string | undefined;
  /** Runs the automatic update when it is enabled and the cache has a newer version. */
  readonly runAutomaticUpdate: () => Promise<CliStartupUpdateDecision>;
  /** Refreshes the cache without delaying startup. Callers must own an initialized proxy. */
  readonly refreshInBackground: () => void;
}

export interface CliCommandRuntime {
  readonly onHostShutdownComplete?: () => void;
  /** Installs the shared network proxy once; later calls are no-ops. */
  readonly initializeProxy?: () => Promise<void>;
  /** Resolves <OHBABY_HOME> without opening the database. */
  readonly resolveOhbabyHome?: () => string;
  readonly resolveOhbabyDataPaths?: () => {
    readonly dataRoot: string;
    readonly databasePath: string;
  };
  /** Reads what an update would run into, before asking the user. */
  readonly reviewUpgrade?: (
    options: UpgradeReviewOptions,
  ) => Promise<UpgradeReview>;
  readonly runUpgradePreflight?: (
    options: UpgradePreflightOptions,
  ) => Promise<UpgradePreflight>;
  readonly runUninstallPreflight?: (
    options: InstallPreflightOptions,
  ) => Promise<UpgradePreflight>;
  readonly startupUpdate?: CliStartupUpdate;
  readonly createCoreHost: (options: CliGlobalOptions) => CliCoreHostResult;
  readonly createStdoutRenderer: typeof createStdoutRenderer;
  readonly failUsage: (message: string) => never;
  readonly isStdinTTY: () => boolean;
  readonly isStdoutTTY: () => boolean;
  readonly listDaemonConnections?: () => Promise<
    readonly CliDaemonConnection[]
  >;
  readonly openUrl: (url: string) => Promise<void>;
  readonly readDaemonStatus: () => Promise<CliDaemonState | undefined>;
  readonly readStdin: () => Promise<string>;
  /** Loads React, Ink and the terminal UI, which other commands do without. */
  readonly loadTerminalUi: () => Promise<CliTerminalUi>;
  readonly setExitCode: (code: number) => void;
  readonly showServeCoexistenceNotice?: () => Promise<void>;
  readonly takeStartupNotices?: () => readonly string[];
  readonly startDaemonServer: (
    options: CliStartDaemonServerOptions,
  ) => Promise<CliRunningDaemonServer>;
  readonly stderr: CliWritable;
  readonly stdout: CliWritable;
  readonly stopDaemonFromState: (
    options: Pick<StopDaemonFromStateOptions, "confirm" | "onStopping">,
  ) => Promise<StopDaemonResult>;
}

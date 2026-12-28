import type {
  CleanupResult,
  CleanupTaskResult,
  ShutdownOptions,
} from "ohbaby-agent";
export type DaemonStatus = "running" | "stopping" | "stopped" | "crashed";

export interface DaemonState {
  readonly status: DaemonStatus;
  readonly desktop?: boolean;
  readonly shared?: boolean;
  readonly pid?: number;
  readonly pidToken?: string;
  /** System creation marker of `pid`. Older or restricted records omit it. */
  readonly startToken?: string;
  readonly startedAt?: number;
  readonly updatedAt: number;
  readonly error?: string;
  readonly host?: string;
  readonly port?: number;
  readonly packageVersion?: string;
  readonly authToken?: string;
  readonly idleSince?: number;
  readonly scopeRoot?: string;
}

export interface DaemonShutdownReport {
  readonly pid: number;
  readonly pidToken: string;
  readonly recordedAt: number;
  readonly cleanup: CleanupResult;
}

export interface DaemonStateFile {
  removeStaleFiles?(): Promise<void>;
  writeShutdownReport?(report: DaemonShutdownReport): Promise<void>;
  /** Throws instead of reporting a damaged or unreadable record as absent. */
  readForStartup?(): Promise<DaemonState | undefined>;
  readCleanup?(run: {
    readonly pid: number;
    readonly token: string;
  }): Promise<CleanupResult | undefined>;
  write(state: DaemonState): Promise<void>;
}

export interface DaemonPidRecord {
  readonly pid: number;
  readonly startedAt: number;
  readonly token: string;
  /** System creation marker of `pid`. Unlike `token`, it survives PID reuse. */
  readonly startToken?: string;
}

export interface DaemonPidLock {
  readonly record?: DaemonPidRecord;
  release(): Promise<void>;
}

export interface DaemonPidFile {
  read?(): Promise<DaemonPidRecord | undefined>;
  acquire(): Promise<DaemonPidLock>;
}

export interface DaemonRuntimeHandle {
  readonly connection?: {
    readonly host: string;
    readonly desktop?: boolean;
    readonly shared?: boolean;
    readonly port: number;
    readonly authToken?: string;
    readonly packageVersion?: string;
    readonly scopeRoot?: string;
  };
  start(): Promise<void>;
  closeAdmission?(): void;
  stop(options?: ShutdownOptions): Promise<CleanupTaskResult>;
}

export interface DaemonSignalTarget {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
}

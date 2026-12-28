import { resolve } from "node:path";
import {
  DatabaseNewerThanProgramError,
  NOOP_LOGGER,
  Ssh,
  collectCleanup,
  createShutdownOptions,
  matchRecordedProcess,
  withinShutdown,
  type CleanupResult,
  serverPreviousCleanupUnconfirmed,
  serverPreviousRunUnclean,
  serverStateFilesCleanupFailed,
  serverStopFailed,
  serverStopped,
  type Logger,
} from "ohbaby-agent";
import { emitDiagnosticSafely } from "../../observability/emit.js";
import { FilePidFile } from "./pid-file.js";
import {
  identityConflict,
  previousRunFinished,
  type MatchProcess,
} from "./startup-records.js";
import { JsonDaemonStateFile } from "./state-file.js";
import type {
  DaemonPidFile,
  DaemonPidLock,
  DaemonPidRecord,
  DaemonRuntimeHandle,
  DaemonSignalTarget,
  DaemonState,
  DaemonStateFile,
} from "./types.js";

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const DEFAULT_STATE_DIR = ".ohbaby";

export type DaemonStopReason = "idle" | "requested" | "signal";

function errorToMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function toError(error: unknown, fallbackMessage: string): Error {
  if (error instanceof Error) {
    return error;
  }

  return new Error(fallbackMessage, { cause: error });
}

export interface SupervisorOptions {
  readonly pidFile?: DaemonPidFile;
  readonly stateFile?: DaemonStateFile;
  readonly pidFilePath?: string;
  readonly stateFilePath?: string;
  readonly bootstrap: (
    identity: DaemonPidRecord | undefined,
  ) => DaemonRuntimeHandle | Promise<DaemonRuntimeHandle>;
  readonly signalTarget?: DaemonSignalTarget | null;
  readonly shutdownTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly exit?: (code: number) => void;
  readonly logger?: Logger;
  readonly disposeDiagnostics?: () => Promise<void>;
  /** The last shutdown reported that it could not confirm its own cleanup. */
  readonly onPreviousCleanupUnconfirmed?: () => void;
  readonly matchProcess?: MatchProcess;
  readonly now?: () => number;
}

export class Supervisor {
  private readonly pidFile: DaemonPidFile;
  private readonly stateFile: DaemonStateFile;
  private readonly signalTarget: DaemonSignalTarget | null;
  private readonly shutdownTimeoutMs: number;
  private readonly exit: (code: number) => void;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly matchProcess: MatchProcess;
  private pidLock: DaemonPidLock | undefined;
  private runtime: DaemonRuntimeHandle | undefined;
  private startedAt: number | undefined;
  private stopPromise: Promise<void> | undefined;
  private exiting = false;
  private stopReason: DaemonStopReason = "requested";
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private signalsRegistered = false;
  private readonly activeClients = new Set<string>();

  private readonly signalHandler = (): void => {
    void this.stopAndExit("signal");
  };

  constructor(private readonly options: SupervisorOptions) {
    this.matchProcess = options.matchProcess ?? matchRecordedProcess;
    this.pidFile =
      options.pidFile ??
      new FilePidFile(
        options.pidFilePath ?? resolve(DEFAULT_STATE_DIR, "daemon.pid"),
        {
          matchProcess: this.matchProcess,
          now: options.now,
          statePath: options.stateFilePath,
        },
      );
    this.stateFile =
      options.stateFile ??
      new JsonDaemonStateFile(
        options.stateFilePath ??
          resolve(DEFAULT_STATE_DIR, "daemon-state.json"),
      );
    this.signalTarget =
      options.signalTarget === undefined ? process : options.signalTarget;
    this.shutdownTimeoutMs =
      options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.exit =
      options.exit ??
      ((code: number): never => {
        process.exit(code);
      });
    this.logger = options.logger ?? NOOP_LOGGER;
    this.now = options.now ?? Date.now;
  }

  async start(): Promise<void> {
    if (this.runtime) {
      return;
    }
    if (this.pidLock) {
      throw new Error("Cannot restart a supervisor that retained its PID lock");
    }

    this.stopPromise = undefined;
    this.exiting = false;
    this.pidLock = await this.pidFile.acquire();
    let previous: DaemonState | undefined;
    try {
      previous = await this.readPreviousRun();
    } catch (error) {
      // The records still belong to the previous run. Give back only our lock,
      // without writing "crashed" over the evidence.
      await this.releasePidLock().catch(() => undefined);
      throw error;
    }
    try {
      await this.recordPreviousRun(previous);
      try {
        await this.stateFile.removeStaleFiles?.();
      } catch (error) {
        emitDiagnosticSafely(this.logger, serverStateFilesCleanupFailed, {
          error,
        });
      }
      this.startedAt = this.now();
      this.runtime = await this.options.bootstrap(this.pidLock.record);
      await this.runtime.start();
      await this.writeState("running");
      this.registerSignals();
    } catch (error) {
      // A rejected database is closed before a runtime exists. Keep the
      // previous lifecycle record so this attempt does not block an update.
      if (this.runtime || !(error instanceof DatabaseNewerThanProgramError)) {
        try {
          await this.writeState("crashed", errorToMessage(error));
        } catch {
          // The original startup failure remains authoritative.
        }
      }
      try {
        await this.runtime?.stop();
      } catch {
        // The original startup failure remains authoritative.
      }
      try {
        await this.releasePidLock();
      } catch {
        // The original startup failure remains authoritative.
      } finally {
        this.unregisterSignals();
        this.runtime = undefined;
        this.startedAt = undefined;
      }
      throw toError(error, "daemon start failed");
    }
  }

  async stop(reason: DaemonStopReason = "requested"): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.stopReason = reason;
    this.stopPromise = this.stopInternal();
    return this.stopPromise;
  }

  clientConnected(clientId: string): void {
    this.activeClients.add(clientId);
    this.clearIdleTimer();
  }

  clientDisconnected(clientId: string): void {
    this.activeClients.delete(clientId);
    if (this.activeClients.size === 0) {
      this.scheduleIdleStop();
    }
  }

  async retire(reason: string): Promise<void> {
    void reason;
    await this.stop();
  }

  async stopAndExit(reason: DaemonStopReason = "requested"): Promise<void> {
    this.exiting = true;
    try {
      await this.stop(reason);
      this.exit(0);
    } catch {
      this.exit(1);
    }
  }

  private async stopInternal(): Promise<void> {
    const options = createShutdownOptions(this.shutdownTimeoutMs);
    // Reserve part of the same budget for the final state and report.
    const cleanupOptions = {
      ...options,
      deadlineAt:
        options.deadlineAt - Math.min(100, this.shutdownTimeoutMs / 4),
    };
    const identity = this.pidLock?.record;
    const errors: string[] = [];
    try {
      this.runtime?.closeAdmission?.();
    } catch (error) {
      errors.push(errorToMessage(error));
    }
    this.clearIdleTimer();
    this.activeClients.clear();
    if (!this.runtime && !this.pidLock) return;

    let pendingStateWrite: Promise<void> | undefined;
    const writeStopState = (
      status: DaemonState["status"],
      error?: string,
    ): Promise<void> => {
      const write = this.writeState(status, error);
      pendingStateWrite = write;
      const settled = (): void => {
        if (pendingStateWrite === write) pendingStateWrite = undefined;
      };
      void write.then(settled, settled);
      return write;
    };
    const stopping = withinShutdown(cleanupOptions, "state.stopping", () =>
      writeStopState("stopping"),
    );
    const runtime = collectCleanup(cleanupOptions, {
      runtime: () => this.runtime?.stop(cleanupOptions),
      // The SSH pool belongs to the process. Embedded servers can stop and restart.
      ssh: () => (this.exiting ? Ssh.connections.close() : undefined),
    });
    try {
      await stopping;
    } catch (error) {
      errors.push(errorToMessage(error));
    }
    const runtimeResult = await runtime;
    errors.push(...runtimeResult.errors);
    try {
      // The stage deadline stops waiting, but it does not cancel the write.
      const earlierWrite = pendingStateWrite;
      if (earlierWrite) {
        await withinShutdown(options, "state.stopping", () =>
          earlierWrite.catch(() => undefined),
        );
      }
      await withinShutdown(options, "state.final", () =>
        writeStopState(
          runtimeResult.status === "confirmed" ? "stopped" : "crashed",
          runtimeResult.errors.at(0),
        ),
      );
    } catch (error) {
      errors.push(errorToMessage(error));
    }
    const retainLock = pendingStateWrite !== undefined;
    // Emit while the sink still accepts events; its disposal flushes this record.
    if (this.logger !== NOOP_LOGGER) {
      if (!errors.length)
        emitDiagnosticSafely(this.logger, serverStopped, {
          reason: this.stopReason,
        });
      else
        emitDiagnosticSafely(this.logger, serverStopFailed, {
          error: new Error(errors.join("; ")),
          reason: this.stopReason,
        });
    }
    const diagnostics = await collectCleanup(options, {
      diagnostics: async () => {
        try {
          await this.options.disposeDiagnostics?.();
        } catch {
          /* Ordinary logging errors are observational. */
        }
      },
    });
    errors.push(...diagnostics.errors);
    // A successor must not acquire the lock while an earlier write can still publish.
    if (!retainLock) {
      const finalCleanup = await collectCleanup(options, {
        "pid.release": () => this.releasePidLock(),
      });
      errors.push(...finalCleanup.errors);
      const cleanup: CleanupResult = {
        status: errors.length ? "unconfirmed" : "confirmed",
        errors,
      };
      try {
        if (identity && this.stateFile.writeShutdownReport) {
          await withinShutdown(
            options,
            "shutdown-report",
            () =>
              this.stateFile.writeShutdownReport?.({
                pid: identity.pid,
                pidToken: identity.token,
                recordedAt: this.now(),
                cleanup,
              }) ?? Promise.resolve(),
          );
        }
      } catch (error) {
        errors.push(errorToMessage(error));
      }
    }
    this.unregisterSignals();
    this.runtime = undefined;
    this.startedAt = undefined;
    if (errors.length) throw new Error(errors.join("; "));
  }

  /** Holding the lock does not prove that a service which lost it has exited. */
  private async readPreviousRun(): Promise<DaemonState | undefined> {
    const state = await this.stateFile.readForStartup?.();
    if (state?.pid !== undefined) {
      const previous = await this.matchProcess({
        pid: state.pid,
        startToken: state.startToken,
      });
      if (!previousRunFinished(state, previous))
        throw identityConflict(state.pid);
    }
    return state;
  }

  /** Runs before the sweep, which removes reports in the older format. */
  private async recordPreviousRun(
    state: DaemonState | undefined,
  ): Promise<void> {
    if (state?.pid === undefined) return;
    if (state.status === "running" || state.status === "stopping") {
      emitDiagnosticSafely(this.logger, serverPreviousRunUnclean, {
        previousPid: state.pid,
        previousStatus: state.status,
        previousStartedAt: state.startedAt,
        previousUpdatedAt: state.updatedAt,
      });
    }
    if (!state.pidToken) return;
    const cleanup = await this.stateFile.readCleanup?.({
      pid: state.pid,
      token: state.pidToken,
    });
    if (cleanup?.status !== "unconfirmed") return;
    emitDiagnosticSafely(this.logger, serverPreviousCleanupUnconfirmed, {
      previousPid: state.pid,
      errorCount: cleanup.errors.length,
    });
    this.options.onPreviousCleanupUnconfirmed?.();
  }

  private scheduleIdleStop(): void {
    if (
      this.options.idleTimeoutMs === undefined ||
      this.idleTimer !== undefined ||
      this.runtime === undefined
    ) {
      return;
    }

    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      void this.stop("idle").catch(() => undefined);
    }, this.options.idleTimeoutMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === undefined) {
      return;
    }
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private async writeState(
    status: DaemonState["status"],
    error?: string,
  ): Promise<void> {
    await this.stateFile.write({
      status,
      pid: process.pid,
      ...(this.pidLock?.record?.token === undefined
        ? {}
        : { pidToken: this.pidLock.record.token }),
      ...(this.pidLock?.record?.startToken === undefined
        ? {}
        : { startToken: this.pidLock.record.startToken }),
      startedAt: this.startedAt,
      updatedAt: this.now(),
      error,
      ...(status === "running" && this.runtime?.connection
        ? this.runtime.connection
        : {}),
    });
  }

  private registerSignals(): void {
    if (!this.signalTarget || this.signalsRegistered) {
      return;
    }

    this.signalTarget.on("SIGTERM", this.signalHandler);
    this.signalTarget.on("SIGINT", this.signalHandler);
    if (process.platform !== "win32")
      this.signalTarget.on("SIGHUP", this.signalHandler);
    this.signalsRegistered = true;
  }

  private unregisterSignals(): void {
    if (!this.signalTarget || !this.signalsRegistered) {
      return;
    }

    this.signalTarget.off("SIGTERM", this.signalHandler);
    this.signalTarget.off("SIGINT", this.signalHandler);
    if (process.platform !== "win32")
      this.signalTarget.off("SIGHUP", this.signalHandler);
    this.signalsRegistered = false;
  }

  private async releasePidLock(): Promise<void> {
    const lock = this.pidLock;
    this.pidLock = undefined;
    await lock?.release();
  }
}

import { remoteFailure } from "../execution/remote/diagnostics.js";
import { sshResultHint } from "../shell/ssh-hints.js";
import { AdmissionChangedError } from "../core/tool-scheduler/tool-admission.js";
import { ShellJobManagementError } from "./recovery.js";
import type { ProcessIdentity } from "../shell/process-identity.js";
import fs from "node:fs";
import { CHILD_CLEANUP_NOTE, initialShellJobNoticeState } from "./notice.js";
import { isShellJobUnsettled } from "./query.js";
import {
  decodeShellJobCursor,
  encodeShellJobCursor,
  shellJobSummary,
  type ShellJobPublicSummary,
} from "./reader.js";
import {
  canWakeShellJob,
  InMemoryShellJobStore,
  ShellJobCapacityError,
  type ShellJobStore,
  type ShellJobRecord,
  type ShellJobPatch,
  type ShellJobPromotionPatch,
  type ShellJobStatus,
  type ShellJobStopReason,
} from "./store.js";
import {
  waitForCleanup,
  type RunCleanupSnapshot,
  type ToolCleanupState,
} from "../core/tool-scheduler/run-cleanup.js";
import type {
  ProcessHandle,
  ProcessTreeState,
  ProcessCleanup,
} from "../execution/types.js";
import { beginSourceCleanup } from "../core/tool-scheduler/source-cleanup.js";
import type { ToolExecutionOwner } from "../core/tool-scheduler/types.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  CappedOutputFile,
  outputFileNotice,
} from "../utils/capped-output-file.js";
import { sanitizeToolText, sliceHeadSafe } from "../utils/truncate.js";
import { prepareForegroundBashOutput } from "../core/context/tool-metadata-projection.js";
import { ForegroundOutput } from "./foreground-output.js";
import { ToolParameterError } from "../tools/utils/params.js";

export const SHELL_JOB_TERMINATION_GRACE_MS = 1_000;
const CHILD_EXIT_GRACE_MS = 50;

export type { ShellJobStatus };

type TerminationReason = "cancelled" | "timed_out";

/** How a foreground wait's promotion attempt ended. */
export type ShellJobPromotion =
  | "converted"
  | "already_finished"
  /** Stopped before commit by Stop, closed owner admission or the hard deadline. */
  | "cancelled_before_commit"
  | "capacity_rejected"
  | "persistence_error";

export interface ForegroundWaitResult {
  readonly snapshot: ShellJobSnapshot;
  /** Absent when this call did not try to move the job to the background. */
  readonly promotion?: ShellJobPromotion;
}

type PromotionBlock =
  | { readonly kind: "finished" | "stopping" }
  | {
      readonly kind: "stop";
      readonly reason: TerminationReason;
      readonly stopReason: ShellJobStopReason;
    };

export interface ShellJobStartInput {
  readonly disconnected?: AbortSignal;
  /** Already prepared by the caller; the registry owns only jobId.log and capture. */
  readonly outputDirectory?: string;
  readonly background?: boolean;
  readonly signal?: AbortSignal;
  /** Called once the reservation is committed and registry owns the release. */
  readonly onReserved?: () => void;
  readonly onForeground?: (read: () => ShellJobSnapshot | undefined) => void;
  /** Revalidate after the asynchronous reservation, before synchronously spawning. */
  readonly beforeSpawn?: () => Promise<void>;
  readonly spawn: () => ProcessHandle;
  readonly owner?: ToolExecutionOwner;
  readonly release?: () => void | Promise<void>;
  readonly reportCleanupError?: (error: unknown) => void;
  readonly reportCleanup?: (state: ToolCleanupState) => void;
  readonly contextScopeId?: string;
  readonly sessionId: string;
  readonly timeoutMs: number | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ShellJobSnapshot {
  readonly jobId: string;
  readonly status: ShellJobStatus;
  readonly output: string;
  readonly truncated: boolean;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface ShellJobListOptions {
  readonly includeFinished?: boolean;
  readonly status?: ShellJobStatus;
  readonly limit?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

/** The shared public summary plus output counters for the model's own jobs. */
export type ShellJobSummary = ShellJobPublicSummary &
  Pick<
    ShellJobRecord,
    "outputBytes" | "outputComplete" | "outputTruncated" | "outputCheckpointAt"
  >;

export interface ShellJobList {
  readonly jobs: readonly ShellJobSummary[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
  readonly filteredCount: number;
  readonly pendingStartCount: number;
}

export type ShellCleanupResult = RunCleanupSnapshot;

export interface ShellJobRegistryOptions {
  /** Upper bound for custom termination helpers that fail to settle. */
  readonly cleanupObservationMs?: number;
  /** The built-in terminator owns TERM and post-KILL observation budgets. */
  readonly terminationManagesObservation?: boolean;
  readonly outputDrainMs?: number;
  readonly maxOutputBytes?: number;
  readonly store?: ShellJobStore;
  /** Live handles shared only among workspace instances of one daemon. */
  readonly daemonJobOwners?: Map<string, ShellJobRegistry>;
  readonly ownerId?: string;
  readonly readProcessIdentity?: (pid: number) => Promise<ProcessIdentity>;
  readonly createJobId?: () => string;
  readonly admitsOwner?: (owner: ToolExecutionOwner) => boolean;
  readonly backgroundLimit?: (
    owner: ToolExecutionOwner | undefined,
  ) => Promise<number>;
  readonly recovery?: import("./recovery.js").ShellJobRecovery;
  readonly refreshOwner?: (
    sessionId: string,
    contextScopeId: string | null,
  ) => Promise<void>;
}

export interface ShellExitJob {
  readonly jobId: string;
  readonly runId?: string;
  readonly background: boolean;
}

interface UnspawnedJob {
  readonly jobId: string;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly rootRunId?: string;
  readonly background: boolean;
  readonly reportCleanupError?: (error: unknown) => void;
  pendingPatch: ShellJobPatch;
  writing: boolean;
  releaseComplete: boolean;
  readonly waiters: Set<() => void>;
}

interface ShellJob {
  readonly outputFile: CappedOutputFile;
  outputBytes: number;
  checkpointBytes: number;
  tail: Buffer;
  persist: Promise<void>;
  pendingPatch: ShellJobPatch;
  identityPending: boolean;
  settling: boolean;
  resultReadyAt: number | null;
  foregroundObserved: boolean;
  outputComplete: boolean | null;
  stopReason: ShellJobStopReason | null;
  background: boolean;
  promotedAt: number | null;
  readonly timeoutMs: number | null;
  releaseComplete: boolean;
  releaseTask?: Promise<void>;
  readonly owner?: ToolExecutionOwner;
  readonly release?: () => void | Promise<void>;
  readonly reportCleanup?: ShellJobStartInput["reportCleanup"];
  readonly reportCleanupError?: ShellJobStartInput["reportCleanupError"];
  cleanup?: ToolCleanupState;
  sourceCleanup?: ReturnType<typeof beginSourceCleanup>;
  cleanupTask?: Promise<void>;
  resolveCleanup?: () => void;
  confirmationWaiters?: Set<() => void>;
  readonly resultWaiters: Set<() => void>;
  observation?: ReturnType<typeof setTimeout>;
  outputDrain?: ReturnType<typeof setTimeout>;
  childGrace?: ReturnType<typeof setTimeout>;
  closed: boolean;
  closing: boolean;
  exited: boolean;
  endedAt?: number;
  outputCloseRequested: boolean;
  /** Why cleanup is unconfirmed; kept in memory for errors and snapshots. */
  cleanupReason?: string;
  readonly handle: ProcessHandle;
  removeDisconnect?: () => void;
  remoteDelivery?: ShellJobRecord["remoteDelivery"];
  remoteEnded?: boolean;
  readonly contextScopeId?: string;
  readonly jobId: string;
  readonly startedAt: number;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly sessionId: string;
  foregroundOutput?: ForegroundOutput;
  status: ShellJobStatus;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  stdinFailed?: boolean;
  terminatedChildren?: boolean;
  terminationStarted: boolean;
  terminationReason?: TerminationReason;
  timeoutId?: ReturnType<typeof setTimeout>;
  terminal: Promise<void>;
  resolveTerminal: () => void;
}

function emptyOutputMessage(job: ShellJob): string {
  if (job.error) {
    return `Command error: ${job.error}`;
  }
  switch (job.status) {
    case "running":
      return "Command is still running with no output.";
    case "completed":
      return "Command completed with no output.";
    case "failed":
      return "Command failed with no output.";
    case "cancelled":
      return "Command was cancelled with no output.";
    case "timed_out":
      return "Command timed out with no output.";
    case "lost":
      return "Command result is unknown.";
  }
}

/** Selects jobs by owner; applies to launched and never-launched jobs alike. */
type JobFilter = (job: {
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly rootRunId?: string;
}) => boolean;
const inRootRun =
  (rootRunId: string): JobFilter =>
  (job) =>
    job.rootRunId === rootRunId;
const inSession =
  (sessionId: string): JobFilter =>
  (job) =>
    job.sessionId === sessionId;
const inScope =
  (sessionId: string, contextScopeId: string): JobFilter =>
  (job) =>
    job.sessionId === sessionId && job.contextScopeId === contextScopeId;

function isTerminal(status: ShellJobStatus): boolean {
  return status !== "running";
}

export class ShellJobRegistry {
  private admissionClosed = false;
  private readonly jobs = new Map<string, ShellJob>();
  private readonly unspawnedJobs = new Map<string, UnspawnedJob>();
  private readonly startingBackground = new Set<string>();
  private readonly foregroundResults = new Map<
    string,
    { snapshot: ShellJobSnapshot; sessionId: string; contextScopeId?: string }
  >();
  private readonly store: ShellJobStore;
  private checkpointTimer?: ReturnType<typeof setTimeout>;
  private ownerIdentity?: Promise<ProcessIdentity>;
  private readonly createJobId: () => string;

  constructor(private readonly options: ShellJobRegistryOptions = {}) {
    this.store = options.store ?? new InMemoryShellJobStore();
    this.createJobId = options.createJobId ?? randomUUID;
  }

  async start(input: ShellJobStartInput): Promise<ShellJobSnapshot> {
    // Allocate identity before launch: registration failure must not orphan work.
    const jobId = this.createJobId();
    if (this.jobs.has(jobId))
      throw new Error("Shell job identity already exists.");
    if (!input.background) return this.launch(jobId, input);
    this.startingBackground.add(jobId);
    try {
      return await this.launch(jobId, input);
    } finally {
      this.startingBackground.delete(jobId);
    }
  }

  private async launch(
    jobId: string,
    input: ShellJobStartInput,
  ): Promise<ShellJobSnapshot> {
    const owner = input.owner;
    const rejected = (): boolean =>
      this.admissionClosed ||
      (owner !== undefined && this.options.admitsOwner?.(owner) === false);
    if (rejected()) throw new Error("Shell root run is closed.");
    const createdAt = Date.now();
    const identity = this.options.readProcessIdentity
      ? await (this.ownerIdentity ??= this.options.readProcessIdentity(
          process.pid,
        ))
      : undefined;
    const record = this.newRecord(
      jobId,
      input,
      createdAt,
      identity?.state === "present" ? identity.startToken : null,
    );
    const maxBackgroundJobs = input.background
      ? await this.backgroundCapacity(
          record.sessionId,
          record.contextScopeId,
          owner,
        )
      : undefined;
    const assertAdmitted = (): undefined => {
      if (input.signal?.aborted) throw new Error("Command was cancelled.");
      if (rejected()) throw new Error("Shell root run is closed.");
      return undefined;
    };
    await this.store.insert(record, { assertAdmitted, maxBackgroundJobs });
    input.onReserved?.();
    let handle: ProcessHandle;
    let cancelledBeforeSpawn = false;
    try {
      cancelledBeforeSpawn = input.signal?.aborted === true || rejected();
      assertAdmitted();
      if (input.beforeSpawn) {
        await input.beforeSpawn();
        assertAdmitted();
      }
      handle = input.spawn();
    } catch (error) {
      cancelledBeforeSpawn ||= input.signal?.aborted === true;
      await this.recordSpawnFailure(jobId, input, error, cancelledBeforeSpawn);
      throw error;
    }
    const job = this.newJob(jobId, input, handle);
    this.jobs.set(job.jobId, job);
    this.options.daemonJobOwners?.set(job.jobId, this);
    this.persist(job, {
      ...this.outputFilePatch(job),
      status: "running",
      startedAt: job.startedAt,
      pid: handle.local?.pid ?? null,
      pgid: handle.local?.pgid ?? null,
    });
    const registration = job.persist;
    // The factory may cancel or close admission synchronously. Consume any
    // buffered events before checking again, while the registry owns cleanup.
    let observing = false;
    try {
      // Bind the actual job before observe() can synchronously report exit.
      // A promotion transfers ownership and stops the turn from reading it.
      if (!job.background)
        input.onForeground?.(() =>
          job.background ? undefined : this.snapshot(job, true),
        );
      this.attach(job);
      const disconnected = input.disconnected;
      if (disconnected && !job.closed) {
        const stop = (): void => {
          job.remoteDelivery = "disconnected";
          this.terminate(job, "cancelled", "user");
        };
        job.removeDisconnect = (): void => {
          disconnected.removeEventListener("abort", stop);
        };
        disconnected.addEventListener("abort", stop, { once: true });
        if (disconnected.aborted) stop();
      }
      observing = true;
      // An explicit background launch detached from its turn at reservation.
      if (
        this.admissionClosed ||
        (!job.background && (input.signal?.aborted || rejected()))
      ) {
        this.terminate(
          job,
          "cancelled",
          this.admissionClosed
            ? "shutdown"
            : input.signal?.aborted
              ? "user"
              : "owner-ended",
        );
        this.closeOutput(job);
      }
      await registration;
      await this.recordProcessIdentity(job);
      await job.persist;
    } catch (error) {
      // The reservation owns cleanup even if attachment or persistence fails.
      job.identityPending = false;
      this.terminate(job, "cancelled", "owner-ended");
      // A failed attachment leaves no observer to acknowledge the closed output.
      if (this.closeOutput(job) && !observing)
        this.finishOutput(job, null, null);
      this.settle(job);
      throw error;
    }
    return this.snapshot(job);
  }

  /** The placeholder committed before spawn; later facts arrive as patches. */
  private newRecord(
    jobId: string,
    input: ShellJobStartInput,
    createdAt: number,
    ownerStartToken: string | null,
  ): ShellJobRecord {
    const owner = input.owner;
    const text = (key: string): string | undefined => {
      const field = input.metadata?.[key];
      return typeof field === "string" ? field : undefined;
    };
    return {
      jobId,
      sessionId: input.sessionId,
      contextScopeId: input.contextScopeId ?? null,
      rootSessionId: owner?.rootSessionId ?? input.sessionId,
      workspaceKey: owner?.workspaceKey ?? null,
      remoteFsId: text("remoteFsId") ?? null,
      remoteWorkspace: text("remoteWorkspace") ?? null,
      remoteDelivery: null,
      rootRunId: owner?.rootRunId ?? null,
      runId: owner?.runId ?? null,
      messageId: owner?.messageId ?? null,
      callId: owner?.callId ?? null,
      mode: input.background ? "background" : "foreground",
      promotedAt: null,
      command: text("command") ?? "",
      description: text("description") ?? null,
      cwd: text("cwd") ?? "",
      shell: text("shell") ?? "",
      timeoutMs: input.timeoutMs,
      status: null,
      stopReason: null,
      exitCode: null,
      signal: null,
      error: null,
      pid: null,
      pgid: null,
      processStartToken: null,
      recoveryClaim: null,
      ownerPid: process.pid,
      ownerId: this.options.ownerId ?? null,
      ownerStartToken,
      goalId: owner?.goalId ?? null,
      createdAt,
      startedAt: null,
      endedAt: null,
      settledAt: null,
      resultReadyAt: null,
      outputPath: null,
      outputBytes: 0,
      outputTruncated: false,
      outputTail: null,
      outputCheckpointAt: null,
      outputComplete: null,
      cleanup: null,
      terminatedChildren: false,
      trackingReleasedAt: null,
      noticeState: input.background ? null : "suppressed",
      noticeBatchId: null,
      noticePayload: null,
      noticeInputId: null,
      noticeWakeRunId: null,
    };
  }

  /** The reservation exists but no process does: record the outcome and release. */
  private async recordSpawnFailure(
    jobId: string,
    input: ShellJobStartInput,
    error: unknown,
    cancelled: boolean,
  ): Promise<void> {
    const pending: UnspawnedJob = {
      jobId,
      sessionId: input.sessionId,
      contextScopeId: input.contextScopeId,
      rootRunId: input.owner?.rootRunId,
      background: input.background ?? false,
      reportCleanupError: input.reportCleanupError,
      pendingPatch: {},
      writing: false,
      releaseComplete: false,
      waiters: new Set(),
    };
    this.unspawnedJobs.set(jobId, pending);
    try {
      await this.persistUnspawned(pending, {
        status: cancelled ? "cancelled" : "failed",
        stopReason: cancelled
          ? input.signal?.aborted
            ? "user"
            : "owner-ended"
          : null,
        error: cancelled
          ? null
          : typeof input.metadata?.remoteWorkspace === "string"
            ? remoteFailure(
                error,
                input.metadata.remoteWorkspace,
                "bash",
                "launch",
              )
            : error instanceof Error
              ? error.message
              : String(error),
        cleanup: "confirmed",
        outputComplete: true,
        noticeState:
          input.background &&
          !input.metadata?.remoteFsId &&
          !cancelled &&
          !(error instanceof AdmissionChangedError)
            ? "pending"
            : "suppressed",
        resultReadyAt: Date.now(),
      });
    } finally {
      try {
        await input.release?.();
        pending.releaseComplete = true;
        await this.persistUnspawned(pending, {});
      } catch (releaseError) {
        try {
          input.reportCleanupError?.(releaseError);
        } catch {
          /* Observer does not own cleanup. */
        }
      }
    }
  }

  private newJob(
    jobId: string,
    input: ShellJobStartInput,
    handle: ProcessHandle,
  ): ShellJob {
    let resolveTerminal!: () => void;
    const terminal = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });
    const job: ShellJob = {
      outputFile: new CappedOutputFile(
        input.outputDirectory
          ? path.join(input.outputDirectory, `${jobId}.log`)
          : undefined,
      ),
      handle,
      outputBytes: 0,
      checkpointBytes: 0,
      tail: Buffer.alloc(0),
      persist: Promise.resolve(),
      pendingPatch: {},
      // Enabling owner identity capture also opts local jobs into recovery.
      // The handle supplies the child identity, not the owner reader.
      identityPending: Boolean(
        handle.local && this.options.readProcessIdentity,
      ),
      settling: false,
      resultReadyAt: null,
      foregroundObserved: false,
      outputComplete: null,
      stopReason: null,
      background: input.background ?? false,
      promotedAt: null,
      timeoutMs: input.timeoutMs,
      releaseComplete: !input.release,
      owner: input.owner,
      release: input.release,
      reportCleanup: input.reportCleanup,
      reportCleanupError: input.reportCleanupError,
      closed: false,
      closing: false,
      exited: false,
      outputCloseRequested: false,
      contextScopeId: input.contextScopeId,
      jobId,
      startedAt: Date.now(),
      metadata: { ...input.metadata, pid: handle.local?.pid },
      foregroundOutput: input.background ? undefined : new ForegroundOutput(),
      resolveTerminal,
      resultWaiters: new Set(),
      sessionId: input.sessionId,
      status: "running",
      terminal,
      terminationStarted: false,
      timeoutId:
        input.timeoutMs === null
          ? undefined
          : setTimeout(() => {
              this.terminate(job, "timed_out");
            }, input.timeoutMs),
    };
    return job;
  }

  private attach(job: ShellJob): void {
    job.handle.observe({
      stdout: (chunk) => {
        this.capture(job, chunk, "stdout");
      },
      stderr: (chunk) => {
        this.capture(job, chunk, "stderr");
      },
      error: (error, source) => {
        if (source === "stdout" || source === "stderr") {
          job.outputComplete = false;
          job.outputFile.finish(false);
          job.reportCleanupError?.(error);
          return;
        }
        if (source === "stdin" && job.exited) return;
        job.error =
          typeof job.metadata.remoteWorkspace === "string" && source === "spawn"
            ? remoteFailure(
                error,
                job.metadata.remoteWorkspace,
                "bash",
                "launch",
              )
            : error.message;
        if (source === "stdin") {
          job.stdinFailed = true;
          this.terminate(job, "cancelled", "internal-error");
        }
      },
      exit: (exitCode, signal) => {
        job.exited = true;
        job.endedAt = Date.now();
        this.persist(job, { endedAt: job.endedAt, exitCode, signal });
        job.exitCode = exitCode;
        job.signal = signal;
        this.observeStopped(job);
        if (job.handle.local && !job.terminationStarted && !job.cleanup)
          this.cleanupAfterExit(job);
      },
      close: (exitCode, signal, info) => {
        if (info && !job.closed) {
          job.outputComplete =
            job.outputComplete !== false && info.outputComplete;
          job.remoteDelivery ??= info.outcomeUnknown
            ? "unknown"
            : info.delivery;
          this.recordRemoteCleanup(job, info);
        }
        this.finishOutput(job, exitCode, signal);
      },
      cleanup: (info) => {
        this.recordRemoteCleanup(job, info);
        this.settle(job);
      },
    });
  }

  private recordRemoteCleanup(job: ShellJob, info: ProcessCleanup): void {
    job.cleanup = info.cleanup;
    if (info.terminatedChildren) job.terminatedChildren = true;
    job.remoteEnded = !info.pending;
    clearTimeout(job.timeoutId);
    if (job.observation) clearTimeout(job.observation);
    if (job.remoteEnded) {
      job.removeDisconnect?.();
      job.resolveCleanup?.();
      job.sourceCleanup?.confirm();
      job.reportCleanup?.(info.cleanup);
    }
    this.persist(job, {
      cleanup: job.cleanup,
      remoteDelivery: job.remoteDelivery,
      terminatedChildren: job.terminatedChildren,
      ...(job.remoteEnded && info.cleanup === "unconfirmed"
        ? { trackingReleasedAt: Date.now() }
        : {}),
    });
  }

  private finishOutput(
    job: ShellJob,
    exitCode: number | null,
    signal: string | null,
  ): void {
    if (job.closed) return;
    job.closing = true;
    job.closed = true;
    job.foregroundOutput?.finish();
    if (job.outputDrain) clearTimeout(job.outputDrain);
    job.outputComplete ??= true;
    job.outputFile.finish(
      job.terminationReason === undefined && job.outputComplete,
    );
    job.exitCode ??= exitCode;
    job.signal ??= signal;
    // Pipes can close while a redirected child still owns the process group.
    // Let the bounded post-exit check publish the result and the cleanup facts together.
    if (job.cleanup === "in-progress" && !job.terminationReason) {
      job.closing = false;
      return;
    }
    this.observeStopped(job);
    // The shell exit result is distinct from proof that descendants stopped.
    this.finishFromProcess(job, job.exitCode ?? null, job.signal ?? null);
    this.persist(job, {
      exitCode: job.exitCode ?? null,
      signal: job.signal ?? null,
      outputBytes: job.outputBytes,
      outputComplete: job.outputComplete,
      ...this.outputFilePatch(job),
      ...this.resultReadyPatch(job),
      outputTail: job.background ? this.tailText(job) : null,
      outputCheckpointAt: job.background ? Date.now() : null,
    });
    job.closing = false;
    this.settle(job);
  }

  private closeOutput(job: ShellJob): boolean {
    if (job.closed || job.outputCloseRequested) return false;
    job.outputCloseRequested = true;
    job.outputFile.finish(false);
    job.outputComplete ??= job.handle.outputComplete ?? false;
    try {
      job.handle.closeOutput();
      return true;
    } catch (error) {
      try {
        job.reportCleanupError?.(error);
      } catch {
        // An observer must not throw out of the output drain timer.
      }
      return false;
    }
  }

  /** Recovery may signal a recorded group only when its birth identity matches. */
  private async recordProcessIdentity(job: ShellJob): Promise<void> {
    const local = job.handle.local;
    if (!local || !job.identityPending) return;
    try {
      const identity = await local.readIdentity();
      if (
        !job.exited &&
        identity.state === "present" &&
        identity.pid === local.pid &&
        identity.pgid === local.pid
      )
        this.persist(job, {
          pgid: identity.pgid,
          processStartToken: identity.startToken,
        });
    } catch (error) {
      job.reportCleanupError?.(error);
    } finally {
      job.identityPending = false;
      this.settle(job);
    }
  }

  get(
    jobId: string,
    sessionId: string,
    contextScopeId?: string,
  ): ShellJobSnapshot {
    const job = this.jobs.get(jobId);
    if (job)
      return this.snapshot(this.getOwnedJob(jobId, sessionId, contextScopeId));
    return this.snapshotRecord(
      this.getOwnedRecord(jobId, sessionId, contextScopeId),
    );
  }

  /** Resolve only from persisted identity. The owner still checks session and scope. */
  livePeer(record: ShellJobRecord): ShellJobRegistry | undefined {
    const owner = this.options.daemonJobOwners?.get(record.jobId);
    return owner && owner !== this && owner.options.ownerId === record.ownerId
      ? owner
      : undefined;
  }

  /** Raw live facts for backend readers; tool-formatted output is deliberately separate. */
  getCurrentRecord(
    jobId: string,
    sessionId: string,
    contextScopeId?: string,
  ): {
    readonly record: ShellJobRecord;
    readonly source: "live" | "saved";
    readonly sampledAt: number;
    readonly cleanupReason?: string;
  } {
    const record = this.getOwnedRecord(jobId, sessionId, contextScopeId);
    const peer = this.livePeer(record);
    if (peer) return peer.getCurrentRecord(jobId, sessionId, contextScopeId);
    const job = this.jobs.get(jobId);
    const sampledAt = Date.now();
    if (!job) return { record, source: "saved", sampledAt };
    this.getOwnedJob(jobId, sessionId, contextScopeId);
    return {
      source: "live",
      sampledAt,
      ...(job.cleanupReason ? { cleanupReason: job.cleanupReason } : {}),
      record: {
        ...record,
        ...this.outputFilePatch(job),
        status: job.status,
        stopReason: job.stopReason,
        exitCode: job.exitCode ?? record.exitCode,
        signal: job.signal ?? record.signal,
        error: job.error ?? record.error,
        cleanup: job.cleanup ?? record.cleanup,
        terminatedChildren: job.terminatedChildren ?? record.terminatedChildren,
        outputBytes: job.outputBytes,
        outputComplete: job.outputComplete,
        outputTail: job.background ? this.tailText(job) : null,
      },
    };
  }

  /** Query-time observation only. It neither sends a signal nor claims foreign work. */
  async refreshRoot(rootSessionId: string): Promise<void> {
    const rows = this.store.listUnsettled(rootSessionId);
    const owners = new Map(
      rows.map((row) => [
        JSON.stringify([row.sessionId, row.contextScopeId]),
        row,
      ]),
    );
    for (const row of owners.values())
      await this.refreshLocalOwner(row.sessionId, row.contextScopeId);
    for (const row of rows) {
      if (!this.store.get(row.jobId)) continue;
      try {
        await this.options.recovery?.refresh(row.jobId);
      } catch (error) {
        // Another backend may delete a now-settled session during the probe.
        if (this.store.get(row.jobId)) throw error;
      }
    }
  }

  hasPendingCleanup(): boolean {
    return (
      [...this.jobs.values()].some(
        (job) => job.terminationStarted || (!job.background && job.closed),
      ) || this.unspawnedJobs.size > 0
    );
  }

  hasBackgroundWork(): boolean {
    return (
      [...this.jobs.values()].some((job) => job.background) ||
      [...this.unspawnedJobs.values()].some((job) => job.background)
    );
  }

  /**
   * Every command held here, from before a background one spawns until its
   * cleanup is confirmed. A subagent's commands are included: they normally end
   * with it, but keep running when that cleanup fails.
   */
  getExitJobs(): readonly ShellExitJob[] {
    const jobs = new Map<string, ShellExitJob>();
    for (const jobId of this.startingBackground)
      jobs.set(jobId, { jobId, background: true });
    for (const { background, jobId, rootRunId } of this.unspawnedJobs.values())
      jobs.set(jobId, { jobId, background, runId: rootRunId });
    for (const { background, jobId, owner } of this.jobs.values())
      jobs.set(jobId, { jobId, background, runId: owner?.rootRunId });
    return [...jobs.values()];
  }

  hasActiveWork(rootRunId?: string): boolean {
    if (rootRunId === undefined)
      return this.jobs.size > 0 || this.unspawnedJobs.size > 0;
    const filter = inRootRun(rootRunId);
    return (
      this.jobsWhere(filter).length > 0 ||
      this.unspawnedWhere(filter).length > 0
    );
  }

  private jobsWhere(filter: JobFilter): ShellJob[] {
    return [...this.jobs.values()].filter((job) =>
      filter({
        sessionId: job.sessionId,
        contextScopeId: job.contextScopeId,
        rootRunId: job.owner?.rootRunId,
      }),
    );
  }

  private unspawnedWhere(filter: JobFilter): UnspawnedJob[] {
    return [...this.unspawnedJobs.values()].filter(filter);
  }

  /** Stop the selected jobs and report whether their cleanup is confirmed. */
  private async stopJobs(
    jobs: readonly ShellJob[],
    filter: JobFilter,
    reason: ShellJobStopReason,
  ): Promise<ShellCleanupResult> {
    for (const job of jobs)
      if (job.cleanup === "unconfirmed") this.observeStopped(job);
    await this.disposeJobs(jobs, reason);
    return this.confirmCleanup(jobs, this.unspawnedWhere(filter));
  }

  stopForeground(rootRunId: string, reason: ShellJobStopReason): void {
    for (const job of this.jobsWhere(inRootRun(rootRunId)))
      if (!job.background) this.terminate(job, "cancelled", reason);
  }

  markRootRunStopped(rootRunId: string, reason: ShellJobStopReason): void {
    for (const job of this.jobsWhere(inRootRun(rootRunId)))
      this.terminate(job, "cancelled", reason);
  }

  stopByRootRun(
    rootRunId: string,
    reason: ShellJobStopReason,
  ): Promise<ShellCleanupResult> {
    const filter = inRootRun(rootRunId);
    return this.stopJobs(this.jobsWhere(filter), filter, reason);
  }

  /** Refreshes the owner's stale rows, then reads its limit; none is enforced without one. */
  private async backgroundCapacity(
    sessionId: string,
    contextScopeId: string | null,
    owner: ToolExecutionOwner | undefined,
  ): Promise<number | undefined> {
    await this.refreshLocalOwner(sessionId, contextScopeId);
    await this.options.refreshOwner?.(sessionId, contextScopeId);
    return this.options.backgroundLimit?.(owner);
  }

  async refreshLocalOwner(
    sessionId: string,
    contextScopeId: string | null,
  ): Promise<void> {
    const jobs = [...this.jobs.values()].filter(
      (job) =>
        job.sessionId === sessionId &&
        (job.contextScopeId ?? null) === contextScopeId &&
        (job.cleanup === "unconfirmed" ||
          (job.closed && job.cleanup !== "confirmed")),
    );
    for (const job of jobs) this.observeStopped(job);
    await Promise.all(jobs.map((job) => job.persist.catch(() => undefined)));
  }

  /**
   * Model reads are always scoped to the trusted calling session and context.
   * The task tool validates input; the store still enforces the page bound.
   */
  async list(
    sessionId: string,
    options: ShellJobListOptions = {},
    contextScopeId?: string,
  ): Promise<ShellJobList> {
    const scope = { sessionId, contextScopeId: contextScopeId ?? null };
    const filter = {
      includeFinished: options.includeFinished ?? true,
      ...(options.status ? { statuses: [options.status] } : {}),
    };
    const before = decodeShellJobCursor(options.cursor, scope, filter);
    options.signal?.throwIfAborted();
    await this.refreshLocalOwner(sessionId, scope.contextScopeId);
    await this.options.refreshOwner?.(sessionId, scope.contextScopeId);
    options.signal?.throwIfAborted();
    const page = this.store.query({
      scope,
      ...filter,
      limit: options.limit ?? 20,
      before,
    });
    // Project saved metadata only: listing does not open or stat individual logs.
    const jobs = page.rows.map(
      (record): ShellJobSummary => ({
        ...shellJobSummary(record),
        outputBytes: record.outputBytes,
        outputComplete: record.outputComplete,
        outputTruncated: record.outputTruncated,
        outputCheckpointAt: record.outputCheckpointAt,
      }),
    );
    return {
      jobs,
      hasMore: page.hasMore,
      ...(page.next
        ? { nextCursor: encodeShellJobCursor(scope, filter, page.next) }
        : {}),
      filteredCount: page.filteredCount,
      pendingStartCount: page.pendingStartCount,
    };
  }

  async cleanupScope(
    sessionId: string,
    contextScopeId: string,
  ): Promise<ShellCleanupResult> {
    const filter = inScope(sessionId, contextScopeId);
    const jobs = this.jobsWhere(filter);
    await this.refreshLocalOwner(sessionId, contextScopeId);
    return this.stopJobs(jobs, filter, "owner-ended");
  }

  private async confirmCleanup(
    jobs: readonly ShellJob[],
    unspawned: readonly UnspawnedJob[] = [],
  ): Promise<ShellCleanupResult> {
    await Promise.all(
      jobs.flatMap((job) => (job.cleanupTask ? [job.cleanupTask] : [])),
    );
    await Promise.all(jobs.map((job) => job.persist.catch(() => undefined)));
    const pending = jobs.filter((job) => this.jobs.has(job.jobId));
    const pendingUnspawned = unspawned.filter((job) =>
      this.unspawnedJobs.has(job.jobId),
    );
    if (pending.length === 0 && pendingUnspawned.length === 0)
      return { confirmed: true };
    const removers: (() => void)[] = [];
    const waiting = [
      ...pending.map(
        (job) =>
          new Promise<void>((resolve) => {
            const waiters = (job.confirmationWaiters ??= new Set());
            waiters.add(resolve);
            removers.push(() => {
              waiters.delete(resolve);
            });
          }),
      ),
      ...pendingUnspawned.map(
        (job) =>
          new Promise<void>((resolve) => {
            job.waiters.add(resolve);
            removers.push(() => {
              job.waiters.delete(resolve);
            });
          }),
      ),
    ];
    return {
      confirmed: false,
      settled: Promise.all(waiting).then(() => undefined),
      cancelWait: (): void => {
        for (const remove of removers) remove();
      },
    };
  }

  /** Wait belongs to this invocation; the process deadline remains with the job. */
  async waitForForeground(
    jobId: string,
    sessionId: string,
    input: {
      readonly waitMs?: number;
      readonly signal: AbortSignal;
      readonly onBackground: () => void;
    },
    contextScopeId?: string,
  ): Promise<ForegroundWaitResult> {
    const job = this.jobs.get(jobId);
    if (!job)
      return {
        snapshot: await this.waitForTerminal(jobId, sessionId, contextScopeId),
      };
    this.getOwnedJob(jobId, sessionId, contextScopeId);
    const abort = (): void => {
      if (!job.background) this.terminate(job, "cancelled", "user");
    };
    const detach = (): void => {
      input.signal.removeEventListener("abort", abort);
      input.onBackground();
    };
    input.signal.addEventListener("abort", abort, { once: true });
    if (input.signal.aborted) abort();
    try {
      if (input.waitMs !== undefined) {
        const waitUntil = job.startedAt + input.waitMs;
        while (job.status === "running" && !job.exited) {
          const remaining = waitUntil - Date.now();
          if (remaining <= 0) break;
          await this.output(
            jobId,
            sessionId,
            { block: true, waitMs: remaining },
            contextScopeId,
          );
        }
        const promotion = await this.promote(job, input.signal, detach);
        return {
          snapshot:
            promotion === "converted"
              ? this.snapshot(job)
              : await this.waitForTerminal(jobId, sessionId, contextScopeId),
          promotion,
        };
      }
      return {
        snapshot: await this.waitForTerminal(jobId, sessionId, contextScopeId),
      };
    } finally {
      if (!job.background) input.signal.removeEventListener("abort", abort);
    }
  }

  private async promote(
    job: ShellJob,
    signal: AbortSignal,
    onCommitted: () => void,
  ): Promise<ShellJobPromotion> {
    const early = this.promotionBlock(job, signal, Date.now());
    if (early) return this.applyPromotionBlock(job, early);
    // Decided under the write lock but applied after it, because stopping a job
    // reports cleanup to its caller and must not run inside the transaction.
    let blocked = null as PromotionBlock | null;
    try {
      const maxBackgroundJobs = await this.backgroundCapacity(
        job.sessionId,
        job.contextScopeId ?? null,
        job.owner,
      );
      const promotion = job.persist.then(() =>
        this.store.promote(job.jobId, {
          maxBackgroundJobs,
          prepare: () => {
            const now = Date.now();
            blocked = this.promotionBlock(job, signal, now);
            return blocked ? null : this.promotionCheckpoint(job, now);
          },
          onCommitted: (record) => {
            job.background = true;
            job.foregroundOutput = undefined;
            job.promotedAt = record.promotedAt;
            onCommitted();
          },
        }),
      );
      job.persist = promotion.then(() => undefined);
      if (await promotion) {
        this.scheduleCheckpoint();
        return "converted";
      }
    } catch (error) {
      job.error = error instanceof Error ? error.message : String(error);
      const capacity = error instanceof ShellJobCapacityError;
      this.terminate(
        job,
        "cancelled",
        capacity ? "capacity-limit" : "internal-error",
      );
      return capacity ? "capacity_rejected" : "persistence_error";
    }
    // The store declines only when the runtime recheck did, so blocked is set.
    return this.applyPromotionBlock(job, blocked ?? { kind: "finished" });
  }

  /** Pure check: why this job can no longer move to the background, if at all. */
  private promotionBlock(
    job: ShellJob,
    signal: AbortSignal,
    now: number,
  ): PromotionBlock | null {
    if (job.terminationReason) return { kind: "stopping" };
    // Exit precedes close/output drainage; it is already too late to detach.
    if (job.status !== "running" || job.exited || job.closed)
      return { kind: "finished" };
    if (signal.aborted)
      return { kind: "stop", reason: "cancelled", stopReason: "user" };
    if (
      this.admissionClosed ||
      (job.owner && this.options.admitsOwner?.(job.owner) === false)
    )
      return { kind: "stop", reason: "cancelled", stopReason: "owner-ended" };
    if (job.timeoutMs !== null && now >= job.startedAt + job.timeoutMs)
      return { kind: "stop", reason: "timed_out", stopReason: "timeout" };
    return null;
  }

  private applyPromotionBlock(
    job: ShellJob,
    block: PromotionBlock,
  ): ShellJobPromotion {
    if (block.kind === "finished") return "already_finished";
    if (block.kind === "stop")
      this.terminate(job, block.reason, block.stopReason);
    return "cancelled_before_commit";
  }

  private promotionCheckpoint(
    job: ShellJob,
    now: number,
  ): ShellJobPromotionPatch {
    return {
      promotedAt: now,
      outputTail: this.tailText(job),
      outputBytes: job.outputBytes,
      outputCheckpointAt: now,
      ...this.outputFilePatch(job),
      noticeState: null,
    };
  }

  async waitForTerminal(
    jobId: string,
    sessionId: string,
    contextScopeId?: string,
  ): Promise<ShellJobSnapshot> {
    const job = this.jobs.get(jobId);
    if (!job) {
      const record = this.getOwnedRecord(jobId, sessionId, contextScopeId);
      const result = this.foregroundResults.get(jobId);
      this.foregroundResults.delete(jobId);
      return result?.snapshot ?? this.snapshotRecord(record);
    }
    this.getOwnedJob(jobId, sessionId, contextScopeId);
    if (!isTerminal(job.status)) {
      await job.terminal;
    }
    job.foregroundObserved = true;
    return this.snapshot(job);
  }

  async output(
    jobId: string,
    sessionId: string,
    input: {
      readonly block: boolean;
      readonly signal?: AbortSignal;
      readonly waitMs: number;
      readonly subscribeSteer?: (wake: () => void) => Promise<() => void>;
    },
    contextScopeId?: string,
  ): Promise<ShellJobSnapshot> {
    const record = this.getOwnedRecord(jobId, sessionId, contextScopeId);
    const peer = this.livePeer(record);
    if (peer) return peer.output(jobId, sessionId, input, contextScopeId);
    const job = this.jobs.get(jobId);
    const ready = (): boolean =>
      job
        ? job.resultReadyAt !== null
        : this.getOwnedRecord(jobId, sessionId, contextScopeId)
            .resultReadyAt !== null;
    let waitReason: "ready" | "timeout" | "steer" | undefined;
    input.signal?.throwIfAborted();
    if (input.block) {
      waitReason = ready()
        ? "ready"
        : await new Promise<"ready" | "timeout" | "steer">(
            (resolve, reject) => {
              let settled = false;
              let unsubscribeSteer: (() => void) | undefined;
              let poll: ReturnType<typeof setTimeout> | undefined;
              const finish = (
                reason: "ready" | "timeout" | "steer",
                error?: unknown,
              ): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                clearTimeout(poll);
                input.signal?.removeEventListener("abort", onAbort);
                job?.resultWaiters.delete(onReady);
                unsubscribeSteer?.();
                if (error)
                  reject(
                    error instanceof Error
                      ? error
                      : new Error("Task output wait failed.", { cause: error }),
                  );
                else resolve(reason);
              };
              const onReady = (): void => {
                finish("ready");
              };
              const onAbort = (): void => {
                finish("timeout", new Error("Task output wait was cancelled."));
              };
              const timer = setTimeout(() => {
                finish("timeout");
              }, input.waitMs);
              if (job) job.resultWaiters.add(onReady);
              else {
                // Only foreign/saved tasks need polling, and only while this read waits.
                const check = (): void => {
                  try {
                    if (ready()) finish("ready");
                    else poll = setTimeout(check, 100);
                  } catch (error) {
                    finish("timeout", error);
                  }
                };
                check();
              }
              if (input.subscribeSteer)
                void input
                  .subscribeSteer(() => {
                    finish("steer");
                  })
                  .then((unsubscribe) => {
                    if (settled) unsubscribe();
                    else unsubscribeSteer = unsubscribe;
                  })
                  .catch((error: unknown) => {
                    finish("steer", error);
                  });
              input.signal?.addEventListener("abort", onAbort, { once: true });
              if (input.signal?.aborted) onAbort();
            },
          );
    }
    const snapshot = job
      ? this.snapshot(job)
      : this.snapshotRecord(
          input.block
            ? this.getOwnedRecord(jobId, sessionId, contextScopeId)
            : record,
        );
    return {
      ...snapshot,
      metadata: { ...snapshot.metadata, ...(waitReason ? { waitReason } : {}) },
    };
  }

  hasLocalHandle(jobId: string): boolean {
    return this.jobs.has(jobId) || this.unspawnedJobs.has(jobId);
  }

  async stopForUser(
    jobId: string,
    sessionId: string,
    contextScopeId: string | undefined,
    beforeAccept?: () => void,
  ): Promise<{ outcome: "accepted" | "already-terminal" }> {
    const job = this.jobs.get(jobId);
    if (!job) {
      const record = this.getOwnedRecord(jobId, sessionId, contextScopeId);
      const peer = this.livePeer(record);
      if (peer)
        return peer.stopForUser(jobId, sessionId, contextScopeId, beforeAccept);
      if (!this.options.recovery) {
        beforeAccept?.();
        return { outcome: "already-terminal" };
      }
      await this.options.recovery.assertCanManage(jobId);
      const result = await this.options.recovery.recoverForUser(
        jobId,
        beforeAccept,
      );
      if (
        !result.accepted &&
        (result.record.status === null || result.record.status === "running")
      )
        throw new ShellJobManagementError(
          "SHELL_JOB_CLEANUP_BUSY",
          "Task recovery is already in progress; refresh before trying again.",
        );
      return { outcome: result.accepted ? "accepted" : "already-terminal" };
    }
    this.getOwnedJob(jobId, sessionId, contextScopeId);
    beforeAccept?.();
    const accepted = await this.stopLive(job, "user");
    return { outcome: accepted ? "accepted" : "already-terminal" };
  }

  /** Returns whether this call started the termination. */
  private async stopLive(
    job: ShellJob,
    reason: ShellJobStopReason,
  ): Promise<boolean> {
    if (job.cleanup === "unconfirmed") this.observeStopped(job);
    const accepted = !job.terminationStarted && job.cleanup !== "confirmed";
    if (accepted) this.terminate(job, "cancelled", reason);
    await job.terminal;
    return accepted;
  }

  async kill(
    jobId: string,
    sessionId: string,
    contextScopeId?: string,
    stopReason: ShellJobStopReason = "model",
  ): Promise<ShellJobSnapshot> {
    const job = this.jobs.get(jobId);
    let snapshot: ShellJobSnapshot;
    let stopResult:
      | "requested"
      | "already_finished"
      | "tracking_released"
      | "cleanup_pending";
    if (job) {
      this.getOwnedJob(jobId, sessionId, contextScopeId);
      const accepted = await this.stopLive(job, stopReason);
      snapshot = this.snapshot(job);
      // An earlier stop or timeout already owns termination; report its unfinished cleanup.
      stopResult = accepted
        ? "requested"
        : job.cleanup === "confirmed" && job.releaseComplete
          ? "already_finished"
          : "cleanup_pending";
    } else {
      let record = this.getOwnedRecord(jobId, sessionId, contextScopeId);
      const peer = this.livePeer(record);
      if (peer) return peer.kill(jobId, sessionId, contextScopeId, stopReason);
      let accepted = false;
      if (record.trackingReleasedAt === null && this.options.recovery) {
        await this.options.recovery.assertCanManage(jobId);
        const recovered = await this.options.recovery.recoverForUser(jobId);
        record = recovered.record;
        accepted = recovered.accepted;
      }
      snapshot = this.snapshotRecord(record);
      stopResult =
        record.trackingReleasedAt !== null
          ? "tracking_released"
          : accepted
            ? "requested"
            : isShellJobUnsettled(record)
              ? "cleanup_pending"
              : "already_finished";
    }
    return { ...snapshot, metadata: { ...snapshot.metadata, stopResult } };
  }

  cleanupSession(sessionId: string): Promise<ShellCleanupResult> {
    const filter = inSession(sessionId);
    return this.stopJobs(this.jobsWhere(filter), filter, "session-closed");
  }

  disposeSession(sessionId: string): Promise<void> {
    return this.disposeWhere(inSession(sessionId), "session-closed");
  }

  disposeScope(sessionId: string, contextScopeId: string): Promise<void> {
    return this.disposeWhere(inScope(sessionId, contextScopeId), "owner-ended");
  }

  /** Stop the selected jobs and forget their unread foreground results. */
  private async disposeWhere(
    filter: JobFilter,
    reason: ShellJobStopReason,
  ): Promise<void> {
    await this.disposeJobs(this.jobsWhere(filter), reason);
    if (this.unspawnedWhere(filter).length > 0)
      throw new Error("Shell resource cleanup is unconfirmed");
    for (const [id, result] of this.foregroundResults)
      if (filter(result)) this.foregroundResults.delete(id);
  }

  private async disposeJobs(
    ownedJobs: readonly ShellJob[],
    reason: ShellJobStopReason,
  ): Promise<void> {
    await Promise.all(
      ownedJobs.map(async (job) => {
        if (job.cleanup !== "confirmed")
          this.terminate(job, "cancelled", reason);
        await job.cleanupTask;
        // This waits for the tree only. Output may still be draining, so
        // confirmCleanup tracks final release via the job's removal.
        this.settle(job);
      }),
    );
  }

  closeAdmission(): void {
    this.admissionClosed = true;
    for (const job of this.jobs.values())
      if (job.cleanup !== "confirmed")
        this.terminate(job, "cancelled", "shutdown");
  }

  async dispose(): Promise<void> {
    this.closeAdmission();
    await Promise.all(
      [...this.jobs.values()].map(async (job) => {
        if (job.cleanup !== "confirmed") this.terminate(job, "cancelled");
        await job.cleanupTask;
        // Closing the pipes can start release. Wait for final settlement
        // through confirmCleanup below, even if release has not begun yet.
        if (!job.closed) this.finishIncompleteOutput(job);
        await job.persist;
      }),
    );
    if (this.unspawnedJobs.size > 0 || this.jobs.size > 0) {
      const cleanup = await this.confirmCleanup(
        [...this.jobs.values()],
        [...this.unspawnedJobs.values()],
      );
      if (
        !cleanup.confirmed &&
        (!cleanup.settled ||
          !(await waitForCleanup(
            cleanup.settled,
            this.options.outputDrainMs ?? SHELL_JOB_TERMINATION_GRACE_MS,
            cleanup.cancelWait,
          )))
      )
        throw new Error("Shell process cleanup is unconfirmed");
    }
  }

  private async persistUnspawned(
    job: UnspawnedJob,
    patch: ShellJobPatch,
  ): Promise<void> {
    job.pendingPatch = { ...job.pendingPatch, ...patch };
    if (job.writing) return;
    job.writing = true;
    try {
      let settledWritten = false;
      while (Object.keys(job.pendingPatch).length > 0) {
        const pending = job.pendingPatch;
        job.pendingPatch = {};
        try {
          await this.store.update(job.jobId, pending);
          if (pending.settledAt !== undefined && pending.settledAt !== null)
            settledWritten = true;
        } catch (error) {
          job.pendingPatch = { ...pending, ...job.pendingPatch };
          throw error;
        }
      }
      if (job.releaseComplete) {
        if (!settledWritten) {
          const settledAt = Date.now();
          try {
            await this.store.update(job.jobId, { settledAt });
          } catch (error) {
            job.pendingPatch = { ...job.pendingPatch, settledAt };
            throw error;
          }
        }
        this.unspawnedJobs.delete(job.jobId);
        for (const resolve of job.waiters) resolve();
        job.waiters.clear();
      }
    } catch (error) {
      this.scheduleCheckpoint();
      try {
        job.reportCleanupError?.(error);
      } catch {
        /* Observer does not own cleanup. */
      }
    } finally {
      job.writing = false;
    }
  }

  private persist(job: ShellJob, patch: ShellJobPatch): void {
    job.persist = job.persist
      .catch(() => undefined)
      .then(async () => {
        const pending = { ...job.pendingPatch, ...patch };
        job.pendingPatch = {};
        try {
          await this.store.update(job.jobId, pending);
        } catch (error) {
          job.pendingPatch = { ...pending, ...job.pendingPatch };
          this.scheduleCheckpoint();
          job.reportCleanupError?.(error);
          if (patch.status === "running" && !job.terminationStarted)
            this.terminate(job, "cancelled", "owner-ended");
          throw error;
        }
      });
    void job.persist.catch(() => undefined);
  }

  private resultReadyPatch(job: ShellJob): ShellJobPatch {
    if (job.resultReadyAt !== null) return {};
    job.resultReadyAt = Date.now();
    for (const waiter of job.resultWaiters) waiter();
    job.resultWaiters.clear();
    return {
      resultReadyAt: job.resultReadyAt,
      noticeState:
        typeof job.metadata.remoteFsId === "string" &&
        !canWakeShellJob({
          status: job.status,
          remoteFsId: job.metadata.remoteFsId,
          remoteDelivery: job.remoteDelivery,
        })
          ? "suppressed"
          : initialShellJobNoticeState({
              mode: job.background ? "background" : "foreground",
              status: job.status,
              stopReason: job.stopReason,
              contextScopeId: job.contextScopeId ?? null,
            }),
    };
  }

  private outputFilePatch(
    job: ShellJob,
  ): Pick<ShellJobPatch, "outputPath" | "outputTruncated"> {
    const file = job.outputFile.snapshot();
    return {
      outputPath: file.status === "unavailable" ? null : file.path,
      outputTruncated:
        file.status === "partial" && file.reason === "size-limit",
    };
  }

  private tailText(job: ShellJob): string {
    // A background launch failure has no process output. Retain the safe reason
    // for task(output) without trusting arbitrary errors in older job records.
    if (
      !job.outputBytes &&
      job.error &&
      (job.remoteDelivery === "not-sent" || job.remoteDelivery === "rejected")
    )
      return job.error;
    // Keep incomplete trailing bytes for the next chunk; checkpoints expose only
    // valid UTF-8 rather than writing a replacement character prematurely.
    return new TextDecoder("utf-8").decode(job.tail, { stream: true });
  }

  private scheduleCheckpoint(): void {
    if (this.checkpointTimer) return;
    this.checkpointTimer = setTimeout(() => {
      this.checkpointTimer = undefined;
      for (const job of this.unspawnedJobs.values()) {
        if (Object.keys(job.pendingPatch).length > 0)
          void this.persistUnspawned(job, {});
      }
      for (const job of this.jobs.values()) {
        if (job.closed && Object.keys(job.pendingPatch).length > 0) {
          if (
            !job.settling &&
            (job.cleanup === "confirmed" || job.remoteEnded) &&
            job.releaseComplete &&
            !job.identityPending
          )
            this.settle(job);
          else if (!job.settling) this.persist(job, {});
        } else if (
          job.background &&
          !job.closed &&
          job.outputBytes !== job.checkpointBytes
        ) {
          job.checkpointBytes = job.outputBytes;
          this.persist(job, {
            ...this.outputFilePatch(job),
            outputBytes: job.outputBytes,
            outputTail: this.tailText(job),
            outputCheckpointAt: Date.now(),
          });
        } else if (Object.keys(job.pendingPatch).length > 0) {
          this.persist(job, {});
        }
      }
    }, 1000);
    this.checkpointTimer.unref();
  }

  private capture(
    job: ShellJob,
    chunk: Uint8Array,
    stream: "stdout" | "stderr",
  ): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    job.outputFile.append(bytes);
    job.outputBytes += bytes.length;
    job.foregroundOutput?.append(stream, bytes);
    if (job.background) this.scheduleCheckpoint();
    const tail =
      bytes.length >= 32 * 1024 ? bytes : Buffer.concat([job.tail, bytes]);
    let start = Math.max(0, tail.length - 32 * 1024);
    while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
    job.tail = Buffer.from(tail.subarray(start));
    if (
      job.outputBytes >= (this.options.maxOutputBytes ?? 1024 * 1024 * 1024)
    ) {
      if (job.childGrace) {
        clearTimeout(job.childGrace);
        job.childGrace = undefined;
        job.outputComplete = false;
        this.signalProcess(job);
      } else if (!job.terminationStarted) {
        this.terminate(job, "cancelled", "output-limit");
      }
    }
  }

  private settle(job: ShellJob): void {
    if (
      !job.closed ||
      job.closing ||
      (job.cleanup !== "confirmed" && !job.remoteEnded) ||
      job.identityPending ||
      job.settling ||
      !isTerminal(job.status)
    )
      return;
    // Exit, pipe closure and tree confirmation can arrive in any order. Only
    // release the retained execution environment once both resources are done.
    if (job.resolveCleanup) {
      job.resolveCleanup = undefined;
      job.sourceCleanup?.confirm();
      if (!job.remoteEnded) job.reportCleanup?.("confirmed");
    }
    if (!job.releaseComplete && job.release) {
      job.releaseTask ??= Promise.resolve()
        .then(job.release)
        .then(() => {
          job.releaseComplete = true;
          this.settle(job);
        })
        .catch((error: unknown) => {
          // A failed one-shot release cannot safely be retried.
          try {
            job.reportCleanupError?.(error);
          } catch {
            /* Observers do not own cleanup. */
          }
        });
      return;
    }
    job.settling = true;
    this.persist(job, { settledAt: Date.now(), ...this.outputFilePatch(job) });
    void job.persist
      .then(() => {
        if (
          job.closed &&
          (job.cleanup === "confirmed" || job.remoteEnded) &&
          job.releaseComplete
        ) {
          if (!job.background && !job.foregroundObserved) {
            this.foregroundResults.set(job.jobId, {
              snapshot: this.snapshot(job),
              sessionId: job.sessionId,
              contextScopeId: job.contextScopeId,
            });
          }
          this.jobs.delete(job.jobId);
          this.options.daemonJobOwners?.delete(job.jobId);
          for (const resolve of job.confirmationWaiters ?? []) resolve();
          job.confirmationWaiters?.clear();
        }
      })
      .catch(() => {
        job.settling = false;
      });
  }

  private getOwnedRecord(
    jobId: string,
    sessionId: string,
    contextScopeId?: string,
  ): ShellJobRecord {
    const record = this.store.get(jobId);
    if (
      record?.sessionId !== sessionId ||
      record.contextScopeId !== (contextScopeId ?? null)
    )
      throw new ToolParameterError(
        `Shell job "${jobId}" is unavailable in this session/context scope.`,
      );
    return record;
  }

  private snapshotRecord(record: ShellJobRecord): ShellJobSnapshot {
    if (!record.status)
      throw new ToolParameterError(`Shell job "${record.jobId}" is starting.`);
    const truncated =
      record.outputTruncated ||
      (record.outputTail !== null &&
        record.outputBytes > Buffer.byteLength(record.outputTail, "utf8"));
    const output =
      record.outputTail !== null
        ? sanitizeToolText(record.outputTail)
        : record.mode === "foreground"
          ? "Output tail is not retained for foreground jobs."
          : "No output tail is available.";
    let outputFile:
      | {
          status: "full" | "partial";
          path: string;
          sizeBytes: number;
          reason?: "size-limit" | "stdio-incomplete";
        }
      | undefined;
    if (record.outputPath) {
      try {
        const stat = fs.statSync(record.outputPath);
        if (stat.isFile())
          outputFile = {
            status:
              record.outputTruncated || record.outputComplete === false
                ? "partial"
                : "full",
            path: record.outputPath,
            sizeBytes: stat.size,
            ...(record.outputTruncated
              ? { reason: "size-limit" as const }
              : record.outputComplete === false
                ? { reason: "stdio-incomplete" as const }
                : {}),
          };
      } catch {
        /* A disappeared or inaccessible log must not be advertised. */
      }
    }
    return {
      jobId: record.jobId,
      status: record.status,
      output,
      truncated,
      exitCode: record.exitCode,
      signal: record.signal,
      metadata: {
        jobId: record.jobId,
        command: record.command,
        description: record.description,
        mode: record.mode,
        truncated,
        promotedAt: record.promotedAt,
        timeoutMs: record.timeoutMs,
        deadline:
          record.startedAt !== null && record.timeoutMs !== null
            ? record.startedAt + record.timeoutMs
            : null,
        status: record.status,
        cleanup: record.cleanup,
        terminatedChildren: record.terminatedChildren,
        stopReason: record.stopReason,
        tailAvailable:
          record.mode === "background" && record.outputTail !== null,
        resultReadyAt: record.resultReadyAt,
        settledAt: record.settledAt,
        remoteFsId: record.remoteFsId,
        remoteWorkspace: record.remoteWorkspace,
        remoteDelivery: record.remoteDelivery,
        trackingReleasedAt: record.trackingReleasedAt,
        outputBytes: record.outputBytes,
        startedAt: record.startedAt,
        endedAt: record.endedAt,
        outputComplete: record.outputComplete,
        outputCheckpointAt: record.outputCheckpointAt,
        outputFile,
        exitCode: record.exitCode,
        signal: record.signal,
      },
    };
  }

  private getOwnedJob(
    jobId: string,
    sessionId: string,
    contextScopeId?: string,
  ): ShellJob {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new ToolParameterError(
        `Shell job "${jobId}" is unavailable in this session/context scope.`,
      );
    }
    if (job.sessionId !== sessionId || job.contextScopeId !== contextScopeId) {
      throw new ToolParameterError(
        `Shell job "${jobId}" is unavailable in this session/context scope.`,
      );
    }
    return job;
  }

  private snapshot(job: ShellJob, interrupted = false): ShellJobSnapshot {
    const includeOutcome = interrupted || isTerminal(job.status);
    const outputComplete =
      job.outputComplete ?? job.handle.outputComplete ?? null;
    const outputFile = job.outputFile.snapshot(
      job.terminationReason !== undefined,
    );
    const metadata = {
      ...job.metadata,
      remoteDelivery: job.remoteDelivery,
      mode: job.background ? "background" : "foreground",
      promotedAt: job.promotedAt,
      timeoutMs: job.timeoutMs,
      deadline: job.timeoutMs === null ? null : job.startedAt + job.timeoutMs,
      tailAvailable: job.background,
      resultReadyAt: job.resultReadyAt,
      outputBytes: job.outputBytes,
      startedAt: job.startedAt,
      endedAt: job.endedAt ?? null,
      outputComplete,
      stopReason: job.stopReason,
      jobId: job.jobId,
      status: job.status,
      truncated: false,
      outputFile,
      ...(job.cleanup ? { cleanup: job.cleanup } : {}),
      ...(job.terminatedChildren ? { terminatedChildren: true } : {}),
      ...(job.cleanupReason ? { cleanupReason: job.cleanupReason } : {}),
      ...(job.error ? { error: job.error } : {}),
      ...(includeOutcome
        ? { exitCode: job.exitCode ?? null, signal: job.signal ?? null }
        : {}),
    };
    let output: string;
    if (job.foregroundOutput) {
      const { text, omittedUnits } = job.foregroundOutput.snapshot();
      const stopped =
        job.stopReason === "capacity-limit"
          ? "Cancellation requested because the background job limit was reached."
          : job.stdinFailed
            ? "The command was stopped because closing its input failed."
            : job.stopReason === "internal-error"
              ? `Cancellation requested because the move to the background could not be saved.${job.error ? " " + sliceHeadSafe(sanitizeToolText(job.error), 1024) : ""}`
              : "";
      const cleanup = stopped
        ? `${stopped} Process cleanup ${job.cleanup ?? "unconfirmed"}.`
        : job.terminatedChildren
          ? CHILD_CLEANUP_NOTE
          : "";
      const preview = prepareForegroundBashOutput({
        text:
          text ||
          (interrupted || stopped || (job.error && job.remoteDelivery)
            ? ""
            : emptyOutputMessage(job)),
        omittedUnits,
        prefix: [
          job.remoteDelivery === "not-sent" || job.remoteDelivery === "rejected"
            ? job.error
            : job.remoteDelivery === "unknown"
              ? "The remote command may have run. Its outcome is unknown."
              : "",
          typeof job.metadata.remoteWorkspace === "string" && includeOutcome
            ? [
                "Workspace " + job.metadata.remoteWorkspace,
                job.stopReason === "user" &&
                job.remoteDelivery === "disconnected"
                  ? "disconnected by user"
                  : "",
                job.remoteDelivery === "unknown"
                  ? "command may have executed, outcome unknown"
                  : job.remoteDelivery === "not-sent"
                    ? "command not sent"
                    : job.remoteDelivery === "rejected"
                      ? "launch rejected"
                      : job.signal
                        ? "signal " + job.signal
                        : job.exitCode === null || job.exitCode === undefined
                          ? "exit unknown"
                          : "exit " + String(job.exitCode),
                outputComplete === null
                  ? "output completeness unconfirmed"
                  : outputComplete
                    ? "output complete"
                    : "output incomplete",
                "cleanup " + (job.cleanup ?? "unconfirmed"),
              ]
                .filter(Boolean)
                .join(", ")
            : "",
          cleanup,
          sshResultHint(job.metadata.command, job, text),
        ]
          .filter(Boolean)
          .join("\n"),
        file: outputFile,
        metadata,
      });
      output = preview.output;
      metadata.truncated = preview.truncated;
    } else {
      metadata.truncated = job.outputBytes > job.tail.length;
      const tail =
        sanitizeToolText(this.tailText(job)).trimEnd() ||
        emptyOutputMessage(job);
      output = metadata.truncated
        ? `${tail}\n\n${outputFileNotice(outputFile)}`
        : tail;
    }
    return {
      jobId: job.jobId,
      metadata,
      output,
      status: job.status,
      truncated: metadata.truncated,
      ...(includeOutcome
        ? { exitCode: job.exitCode ?? null, signal: job.signal ?? null }
        : {}),
    };
  }

  private finishFromProcess(
    job: ShellJob,
    exitCode: number | null,
    signal: string | null,
  ): void {
    if (job.terminationReason !== undefined) {
      this.finish(job, job.terminationReason, exitCode, signal);
      return;
    }
    if (job.remoteDelivery === "unknown") {
      this.finish(job, "lost", exitCode, signal);
      return;
    }
    if (job.error) {
      this.finish(job, "failed", exitCode, signal);
      return;
    }
    this.finish(job, exitCode === 0 ? "completed" : "failed", exitCode, signal);
  }

  private finish(
    job: ShellJob,
    status: Exclude<ShellJobStatus, "running">,
    exitCode: number | null,
    signal: string | null,
  ): void {
    if (isTerminal(job.status)) {
      return;
    }
    if (job.terminationStarted || job.cleanup === "confirmed")
      clearTimeout(job.timeoutId);
    job.status = status;
    job.exitCode = exitCode;
    job.signal = signal;
    job.resolveTerminal();
    this.persist(job, {
      status,
      exitCode,
      signal,
      error: job.error ?? null,
      stopReason: job.stopReason,
      ...(job.closed
        ? {
            outputComplete: job.outputComplete,
            ...this.outputFilePatch(job),
            ...this.resultReadyPatch(job),
            outputBytes: job.outputBytes,
            outputTail: job.background ? this.tailText(job) : null,
            outputCheckpointAt: job.background ? Date.now() : null,
          }
        : {}),
    });
  }

  private probe(job: ShellJob): ProcessTreeState {
    try {
      return job.handle.probeTree();
    } catch {
      return "unknown";
    }
  }

  private observeStopped(job: ShellJob): void {
    if (job.cleanup === "confirmed") return;
    if (job.cleanup === "in-progress" && !job.terminationReason) return;
    if (this.probe(job) === "stopped") this.confirmStopped(job);
    // An uncertain event probe is not the end of the terminator observation.
    // Only its authoritative result (or the legacy helper budget) ends that wait.
  }

  private confirmStopped(job: ShellJob): void {
    if (job.cleanup === "confirmed") return;
    job.cleanup = "confirmed";
    clearTimeout(job.timeoutId);
    if (job.observation) clearTimeout(job.observation);
    job.resolveCleanup?.();
    this.persist(job, { cleanup: "confirmed" });
    this.finishOrDrain(job);
    this.settle(job);
  }

  private finishOrDrain(job: ShellJob): void {
    if (job.closed)
      this.finishFromProcess(job, job.exitCode ?? null, job.signal ?? null);
    else if (!job.outputDrain) {
      job.outputDrain = setTimeout(() => {
        this.finishIncompleteOutput(job);
      }, this.options.outputDrainMs ?? SHELL_JOB_TERMINATION_GRACE_MS);
      job.outputDrain.unref();
    }
  }

  private finishIncompleteOutput(job: ShellJob): void {
    if (job.outputDrain) clearTimeout(job.outputDrain);
    this.closeOutput(job);
    // Notification eligibility depends on the terminal status, including on shutdown.
    this.finishFromProcess(job, job.exitCode ?? null, job.signal ?? null);
    this.persist(job, {
      outputComplete: false,
      ...this.outputFilePatch(job),
      ...this.resultReadyPatch(job),
      outputBytes: job.outputBytes,
      outputTail: job.background ? this.tailText(job) : null,
      outputCheckpointAt: job.background ? Date.now() : null,
    });
  }

  private markUnconfirmed(
    job: ShellJob,
    reason: string,
    detail?: string,
  ): void {
    if (job.cleanup === "confirmed" || job.cleanup === "unconfirmed") return;
    job.cleanup = "unconfirmed";
    job.cleanupReason = reason;
    if (job.terminationReason) {
      this.persist(job, {
        cleanup: "unconfirmed",
        outputComplete: false,
        ...this.outputFilePatch(job),
        ...this.resultReadyPatch(job),
        outputBytes: job.outputBytes,
        outputTail: job.background ? this.tailText(job) : null,
      });
    } else {
      if (job.owner)
        job.sourceCleanup = beginSourceCleanup(job.owner, job.jobId);
      this.persist(job, { cleanup: "unconfirmed" });
      this.finishOrDrain(job);
    }
    if (job.observation) clearTimeout(job.observation);
    job.sourceCleanup?.markUnconfirmed(
      detail ? `${reason}: ${detail}` : reason,
    );
    job.reportCleanup?.("unconfirmed");
    job.resolveCleanup?.();
  }

  private cleanupAfterExit(job: ShellJob): void {
    this.beginTermination(job);
    this.persist(job, { cleanup: "in-progress" });
    // Give short-lived helpers one chance to exit on their own. Never signal
    // an unknown tree, or interpret this cleanup as cancellation of the command.
    const check = (last: boolean): void => {
      job.childGrace = undefined;
      const state = this.probe(job);
      if (state === "stopped") this.confirmStopped(job);
      else if (!last && (state === "unknown" || !job.closed)) {
        // A slow filter may still be writing the command's final output.
        job.childGrace = setTimeout(() => {
          check(true);
        }, this.options.outputDrainMs ?? SHELL_JOB_TERMINATION_GRACE_MS);
      } else {
        // The local terminator rechecks ownership before signalling and knows
        // why a native Job may be unavailable. Preserve that diagnostic.
        if (state === "running" && !job.closed) job.outputComplete = false;
        this.signalProcess(job);
      }
    };
    job.childGrace = setTimeout(() => {
      check(false);
    }, CHILD_EXIT_GRACE_MS);
  }

  private beginTermination(job: ShellJob): void {
    job.terminationStarted = true;
    clearTimeout(job.timeoutId);
    job.cleanup = "in-progress";
    job.cleanupTask = new Promise<void>((resolve) => {
      job.resolveCleanup = resolve;
    });
    job.reportCleanup?.("in-progress");
  }

  private terminate(
    job: ShellJob,
    reason: TerminationReason,
    stopReason: ShellJobStopReason = "model",
  ): void {
    if (job.terminationStarted || job.cleanup === "confirmed") return;
    job.terminationReason = reason;
    this.beginTermination(job);
    const alreadyTerminal = isTerminal(job.status);
    if (!alreadyTerminal)
      job.stopReason = reason === "timed_out" ? "timeout" : stopReason;
    this.persist(job, {
      ...(!alreadyTerminal
        ? { status: reason, stopReason: job.stopReason }
        : {}),
      cleanup: "in-progress",
    });
    if (job.owner) job.sourceCleanup = beginSourceCleanup(job.owner, job.jobId);
    // Stop intent is durable before signalling. Keep the process and lease managed
    // if the write fails; a failed commit is not evidence of cleanup.
    const signalProcess = (): void => {
      this.signalProcess(job);
    };
    void job.persist.then(signalProcess, signalProcess);
    this.finish(job, reason, job.exitCode ?? null, job.signal ?? null);
  }

  private signalProcess(job: ShellJob): void {
    if (job.cleanup === "confirmed") return;
    if (!this.options.terminationManagesObservation) {
      job.observation = setTimeout(() => {
        this.markUnconfirmed(job, "observation-expired");
      }, this.options.cleanupObservationMs ?? 1200);
      job.observation.unref();
    }
    try {
      void job.handle.stop().then(
        (result) => {
          if (result.terminatedChildren) {
            job.terminatedChildren = true;
            this.persist(job, { terminatedChildren: true });
          }
          if (result.status === "confirmed") this.confirmStopped(job);
          else
            this.markUnconfirmed(
              job,
              result.reason ?? "termination-failed",
              result.detail,
            );
        },
        () => {
          this.markUnconfirmed(job, "termination-failed");
        },
      );
    } catch {
      this.markUnconfirmed(job, "termination-failed");
    }
  }
}

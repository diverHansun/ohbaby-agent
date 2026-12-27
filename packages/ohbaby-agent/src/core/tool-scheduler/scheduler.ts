import { isFilePreview } from "../../tools/utils/file-access.js";
import { ExecError } from "../../execution/remote/protocol.js";
import {
  remoteFailure,
  WriteVerificationError,
} from "../../execution/remote/diagnostics.js";
import { SshLoginError } from "../../execution/ssh/identity.js";
import {
  NoSshWorkspace,
  selectTarget,
  SshDisconnected,
  TargetBinding,
  TargetRevoked,
} from "../../execution/targets.js";
import {
  prepareReview,
  ReviewBudgetError,
} from "../../permission/auto-review.js";
import { requestApproval } from "../../permission/manager.js";
import { authorizeShell } from "../../permission/shell.js";
import {
  admit,
  decideTool,
  type PolicyResult,
  type PolicyAdmission,
} from "../../permission/evaluator.js";
import {
  authorizedFiles,
  captureWriteGrants,
  inspectFileAccess,
  isToolResultsRead,
  reviewFileAccess,
  type FileAccess,
} from "../../sandbox/authorized-files.js";
import { containsOrEqualPath } from "../../sandbox/boundary.js";
import { pathKey, resolveToolPath } from "../../utils/path-canonicalize.js";
import { cancelledAfterToolReturn, guardToolOutput } from "./output-guard.js";
import { projectToolMetadataForModel } from "../context/tool-metadata-projection.js";
import { CallDelivery, ToolDeliveryError } from "./delivery.js";
import { RunCleanupTracker, type ToolCleanupState } from "./run-cleanup.js";
import {
  getSourceCleanupState,
  SourceCleanupUnavailableError,
  unconfirmedSourceCleanupJobs,
  unconfirmedSourceCleanupReasons,
} from "./source-cleanup.js";
import path from "node:path";
import { createPermissionState } from "../../permission/index.js";
import { ShellPreflightError } from "../../shell/preflight.js";
import type { ShellAnalysisResult } from "../../shell/analysis/types.js";
import type { BashPreparation } from "../../shell/execution.js";
import {
  DEFAULT_TOOL_SCHEDULER_CONFIG,
  FILE_PATH_TOOL_NAMES,
  HOST_FILE_OP_KEY,
} from "./constants.js";
import { ConcurrencyController, type CapacityLease } from "./concurrency.js";
import {
  acquireResources,
  resourcePathFor,
  ResourceUnavailableError,
  resourcesConflict,
  wakeResourceWaiters,
  type ResourceAccess,
  type ResourceLease,
} from "./resources.js";
import {
  AdmissionChangedError,
  trustedToolAdmission,
} from "./tool-admission.js";
import { ToolSchedulerEvent } from "./events.js";
import {
  createToolRegistry,
  inferToolCategory,
  isToolAvailableToAgent,
} from "./registry.js";
import type {
  AgentToolConfig,
  BatchToolCallRequest,
  FinalToolCallStatus,
  PermissionResponse,
  Tool,
  ToolCall,
  ToolCallError,
  ToolCallRequest,
  ToolCallResult,
  ToolCallStatus,
  ToolCategory,
  ToolDefinition,
  ToolExecutionEnvironment,
  ToolExecutionContext,
  ToolExecutionOwner,
  ToolExecutionFact,
  ToolExecutionResult,
  ToolExecutionObservation,
  ToolRegistry,
  ToolResolutionScope,
  ToolScheduler,
  ToolSchedulerConfig,
  ToolSchedulerOptions,
  TimeoutPolicy,
} from "./types.js";

interface ScheduledCall {
  readonly index: number;
  readonly request: ToolCallRequest;
  readonly category: ToolCategory;
}

interface BatchPredecessor {
  readonly callId: string;
  readonly completion: Promise<unknown>;
  required: boolean | undefined;
  onResolved?: () => void;
}

interface PreparedCall extends ScheduledCall {
  readonly call: ToolCall;
  readonly tool: Tool;
  readonly controller: AbortController;
  readonly cleanup: () => Promise<void>;
  readonly source: ToolCallRequest;
  readonly target?: TargetBinding;
  readonly startingGrants?: ReadonlyMap<string, string>;
  readonly canManageBackgroundShellJobs?: boolean;
  permissionContext: ToolPermissionContext;
  owner: ToolExecutionOwner;
  policy?: PolicyResult;
  admission?: PolicyAdmission;
  // Owned by the original call, including any admission restarts.
  approvedReview?: { key: string; round: number; policy: PolicyResult };
  shellPreparation?: BashPreparation;
  foreground?: () =>
    | Pick<ToolExecutionResult, "output" | "metadata">
    | undefined;
}

interface ToolPermissionContext {
  readonly shellAnalysis?: ShellAnalysisResult;
  readonly file?: FileAccess;
  readonly environment?: ToolExecutionEnvironment;
  readonly requireExplicitApproval: boolean;
  readonly params: Record<string, unknown>;
}

async function reviewPreparedAccess(
  prepared: PreparedCall,
  policy: PolicyResult,
): Promise<boolean> {
  const shell = prepared.shellPreparation?.shellExecution;
  const { environment, file } = prepared.permissionContext;
  if (shell?.review) return policy.covers(await shell.review());
  if (file && environment)
    return policy.covers(await reviewFileAccess(environment, file));
  return true;
}

class SchedulerAbortError extends Error {
  constructor(readonly kind: "cancelled" | "timeout") {
    super(kind === "timeout" ? "Tool call timed out" : "Tool call cancelled");
  }
}

function mergeConfig(
  input: ToolSchedulerOptions["config"],
): ToolSchedulerConfig {
  return {
    concurrency: {
      ...DEFAULT_TOOL_SCHEDULER_CONFIG.concurrency,
      ...input?.concurrency,
    },
    timeout: {
      ...DEFAULT_TOOL_SCHEDULER_CONFIG.timeout,
      ...input?.timeout,
      // Merge per-tool overrides instead of replacing built-in tool budgets.
      byTool: {
        ...DEFAULT_TOOL_SCHEDULER_CONFIG.timeout.byTool,
        ...input?.timeout?.byTool,
      },
    },
  };
}

export function timeoutForTool(
  config: TimeoutPolicy,
  toolName: string,
): number {
  return config.byTool?.[toolName] ?? config.defaultTimeout;
}

// This value is minted only for a bound builtin, never copied from a tool.
// S6 compares it with the final first line after truncation and cancellation.
function diagnostic(
  workspace: string | undefined,
  message: string,
  metadata?: Record<string, unknown>,
): Pick<ToolCallResult, "error" | "metadata"> {
  return {
    error: createError("ExecutionError", message),
    metadata: {
      ...metadata,
      uiToolSource: "builtin",
      workspace,
      __hostErrorSummary: message.split("\n", 1)[0],
    },
  };
}

// Read once at the result boundary. A later receipt belongs to the journal,
// never to a second terminal result for the same call.
function writeFacts(
  prepared: PreparedCall,
  env: ToolExecutionEnvironment | undefined,
): { output: string; metadata: Record<string, unknown> } | undefined {
  const progress = env?.approvedWrite?.progress;
  if (
    !progress ||
    (env.fs.id !== "local" && (!env.workspace || !prepared.target)) ||
    trustedToolAdmission(prepared.tool)?.fileOpKind !== "modified" ||
    prepared.call.params.dry_run === true ||
    prepared.call.startedAt === undefined
  )
    return;
  const { id, status, parents } = progress;
  const directoriesCreated = parents === "created" || !!progress.createdCount;
  const metadata = hostResultMetadata(
    prepared,
    directoriesCreated
      ? {
          directoriesCreated,
          ...(progress.createdCount && {
            directoriesCreatedCount: progress.createdCount,
          }),
        }
      : undefined,
    false,
  );
  const notes = directoriesCreated
    ? [
        progress.createdCount
          ? "Parent directories created: " + String(progress.createdCount) + "."
          : "Parent directories created.",
      ]
    : [];
  if (progress.stagingCleanupUnconfirmed) {
    metadata.stagingCleanupUnconfirmed = true;
    notes.push("Temporary file cleanup is unconfirmed.");
  }
  if (parents === "creating")
    notes.push(
      "Parent directory creation is unconfirmed. Check the directory.",
    );
  if (status === "committed") {
    notes.push("File committed. Do not replay the write.");
    if (progress.metadataWarning) {
      notes.push(progress.metadataWarning);
      metadata.metadataWarning = progress.metadataWarning;
    }
  } else if (status === "submitted" && env.fs.id === "local") {
    metadata.outcomeUnknown = true;
    notes.push(
      "Outcome unknown. The file may have been committed. Check the file. Do not replay the write.",
    );
  } else if (status === "submitted" && id && env.workspace && prepared.target) {
    metadata.remoteWriteId = id;
    metadata.outcomeUnknown = true;
    notes.push(
      "Outcome unknown. The file may have been committed. Do not replay the write.",
    );
    notes.push(
      prepared.target.hasAccess()
        ? "Check the original path with read workspace=" +
            env.workspace +
            " file_path=" +
            (prepared.permissionContext.file?.accessIdentity ?? "") +
            " verify_write=" +
            id +
            "."
        : "Write " +
            id +
            " cannot be verified while the original workspace is unavailable.",
    );
  } else notes.push("The file was not committed.");
  return { output: notes.join(" "), metadata };
}

function executionFailure(
  prepared: PreparedCall,
  error: unknown,
  stage: "preflight" | "execution",
  write?: ReturnType<typeof writeFacts>,
): Pick<ToolCallResult, "error" | "metadata" | "output"> {
  const { environment: env } = prepared.request;
  const remote = prepared.target && env?.workspace && env.fs.id !== "local";
  const cause =
    error instanceof Error &&
    (error.cause instanceof ExecError || error.cause instanceof TargetRevoked)
      ? error.cause
      : error;
  if (
    cause instanceof ExecError ||
    (remote && cause instanceof TargetRevoked)
  ) {
    if (!remote)
      return {
        error: createError("ExecutionError", "The remote request failed."),
      };
    const message =
      cause instanceof TargetRevoked
        ? "The workspace became unavailable.\nWorkspace " +
          env.workspace +
          " · " +
          prepared.tool.name +
          (stage === "preflight"
            ? " stopped before execution."
            : " stopped during execution.")
        : remoteFailure(cause, env.workspace, prepared.tool.name, stage);
    // The model's error envelope already includes output. Keep the verification
    // instructions in one place for both the live result and persisted history.
    const verify =
      prepared.call.params.verify_write !== undefined &&
      trustedToolAdmission(prepared.tool)?.fileOpKind === "read";
    const result = diagnostic(
      env.workspace,
      write && !write.metadata.outcomeUnknown
        ? message + " " + write.output
        : message,
      write?.metadata ?? hostResultMetadata(prepared, undefined, false),
    );
    if (verify)
      return {
        ...result,
        output:
          error instanceof WriteVerificationError
            ? error.message
            : "Current contents could not be verified. Do not replay the write.",
      };
    if (write?.metadata.outcomeUnknown === true)
      return { ...result, output: write.output };
    return result;
  }
  if (write && remote)
    return {
      error: createError("ExecutionError", errorMessage(error)),
      output: write.output,
      metadata: write.metadata,
    };
  const metadata =
    isRecord(error) && isRecord(error.metadata)
      ? hostResultMetadata(prepared, error.metadata, false)
      : undefined;
  // Only the registered Bash implementation can return a registry snapshot.
  if (
    remote &&
    trustedToolAdmission(prepared.tool)?.prepareShell &&
    (metadata?.remoteDelivery === "rejected" ||
      metadata?.remoteDelivery === "not-sent" ||
      metadata?.remoteDelivery === "unknown")
  )
    return diagnostic(env.workspace, errorMessage(error), metadata);
  if (remote && stage === "preflight")
    return {
      metadata,
      error: createError(
        "ExecutionError",
        errorMessage(error) +
          "\nWorkspace " +
          env.workspace +
          " · " +
          prepared.tool.name +
          " preflight failed. The requested operation did not run.",
      ),
    };
  return {
    metadata,
    error: createError(
      "ExecutionError",
      errorMessage(error),
      remote ? undefined : error,
    ),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hostResultMetadata(
  { tool, call, request }: PreparedCall,
  returned: Record<string, unknown> | undefined,
  succeeded: boolean,
): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    ...returned,
    uiToolSource: tool.source,
    ...(request.environment?.workspace
      ? {
          workspace: request.environment.workspace,
          fsId: request.environment.fs.id,
        }
      : {}),
  };
  Reflect.deleteProperty(metadata, "sshCode");
  Reflect.deleteProperty(metadata, "__hostErrorSummary");
  Reflect.deleteProperty(metadata, "hasErrorSummary");
  Reflect.deleteProperty(metadata, "remoteWriteId");
  Reflect.deleteProperty(metadata, "outcomeUnknown");
  Reflect.deleteProperty(metadata, HOST_FILE_OP_KEY);
  const role = trustedToolAdmission(tool)?.fileOpKind;
  if (!role) {
    // A durable sentinel distinguishes an override from an unmarked legacy call.
    if (call.toolName === "bash" || FILE_PATH_TOOL_NAMES.has(call.toolName))
      metadata[HOST_FILE_OP_KEY] = { version: 1, kind: "none" };
  } else if (
    succeeded &&
    metadata.dryRun !== true &&
    call.params.dry_run !== true
  ) {
    const filePath =
      typeof metadata.path === "string" && metadata.path.trim()
        ? metadata.path
        : call.params.file_path;
    const rawPath = role === "bash-read" ? metadata.observedReadPath : filePath;
    if (typeof rawPath === "string" && rawPath.trim()) {
      const workdir = request.environment?.workdir;
      metadata[HOST_FILE_OP_KEY] = {
        version: 1,
        kind: role === "modified" ? "modified" : "read",
        ...(request.environment?.workspace &&
        request.environment.fs.id !== "local"
          ? { fsId: request.environment.fs.id }
          : {}),
        path: workdir
          ? resolveToolPath(workdir, rawPath, request.environment.fs.paths)
          : path.normalize(rawPath),
      };
    }
  }
  return metadata;
}

function getFilePathParam(params: Record<string, unknown>): string | undefined {
  for (const key of ["file_path", "filePath", "path"]) {
    const value = params[key];
    if (typeof value === "string" && value.trim() !== "") {
      return value;
    }
  }
  return undefined;
}

function paramsWithCanonicalPath(
  params: Record<string, unknown>,
  canonicalPath: string,
): Record<string, unknown> {
  const next = { ...params };
  for (const key of ["file_path", "filePath", "path"]) {
    if (typeof next[key] === "string") {
      next[key] = canonicalPath;
    }
  }
  return next;
}

function getSchemaType(schema: unknown): string | undefined {
  return isRecord(schema) && typeof schema.type === "string"
    ? schema.type
    : undefined;
}

function matchesJsonSchemaType(value: unknown, type: string): boolean {
  switch (type) {
    case "array":
      return Array.isArray(value);
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "null":
      return value === null;
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "object":
      return isRecord(value);
    case "string":
      return typeof value === "string";
    default:
      return true;
  }
}

function validateParameters(
  params: Record<string, unknown>,
  schema: Record<string, unknown>,
): string | null {
  const rootType = getSchemaType(schema);
  if (rootType && rootType !== "object") {
    return `Tool parameters schema must describe an object, got ${rootType}`;
  }
  const required = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === "string")
    : [];
  for (const key of required) {
    if (!(key in params)) {
      return `Missing required tool parameter: ${key}`;
    }
  }
  const properties = isRecord(schema.properties) ? schema.properties : {};
  for (const [key, propertySchema] of Object.entries(properties)) {
    if (!(key in params)) {
      continue;
    }
    const type = getSchemaType(propertySchema);
    if (type && !matchesJsonSchemaType(params[key], type)) {
      return `Invalid type for tool parameter ${key}: expected ${type}`;
    }
  }

  return null;
}

function isPermissionRejectedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name.includes("Rejected") ||
      error.constructor.name.includes("Rejected"))
  );
}

function isPermissionCancelledError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name.includes("Cancelled") ||
      error.constructor.name.includes("Cancelled") ||
      error.name.includes("Canceled") ||
      error.constructor.name.includes("Canceled"))
  );
}

function createError(
  type: ToolCallError["type"],
  message: string,
  details?: unknown,
): ToolCallError {
  return { type, message, details };
}

function isFinal(status: ToolCallStatus): status is FinalToolCallStatus {
  return (
    status === "success" ||
    status === "error" ||
    status === "rejected" ||
    status === "cancelled"
  );
}

function isCancelled(call: ToolCall): boolean {
  return call.status === "cancelled";
}

function isStopped(call: ToolCall, controller: AbortController): boolean {
  return isCancelled(call) || controller.signal.aborted;
}

function isSchedulerAbortError(error: unknown): error is SchedulerAbortError {
  return error instanceof SchedulerAbortError;
}

function isStructuredAgentToolsConfig(
  tools: AgentToolConfig | undefined,
): tools is {
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
} {
  return (
    tools !== undefined &&
    (Array.isArray((tools as { readonly include?: unknown }).include) ||
      Array.isArray((tools as { readonly exclude?: unknown }).exclude))
  );
}

function normalizeAgentToolsConfig(
  tools: AgentToolConfig | undefined,
): Record<string, boolean> | undefined {
  if (!tools) {
    return undefined;
  }
  if (!isStructuredAgentToolsConfig(tools)) {
    return tools;
  }
  const result: Record<string, boolean> = {};
  if (tools.include) {
    result["*"] = false;
    for (const toolName of tools.include) {
      result[toolName] = true;
    }
  }
  for (const toolName of tools.exclude ?? []) {
    result[toolName] = false;
  }
  return result;
}

export function createToolScheduler(
  options: ToolSchedulerOptions,
): ToolScheduler {
  const bus = options.bus;
  const permissionState =
    options.permissionState ??
    options.permission?.state ??
    createPermissionState({ bus });
  const config = mergeConfig(options.config);
  const concurrency = new ConcurrencyController(config.concurrency);
  concurrency.subscribeAvailability(wakeResourceWaiters);
  const registry: ToolRegistry = createToolRegistry();
  const now = options.now ?? Date.now;
  const calls = new Map<string, ToolCall>();
  const controllers = new Map<string, AbortController>();
  const runCleanup = new RunCleanupTracker();
  const identity = (
    call: Pick<ToolCallRequest, "sessionId" | "runId" | "messageId" | "callId">,
  ): string =>
    JSON.stringify([call.sessionId, call.runId, call.messageId, call.callId]);
  const findCall = (callId: string): ToolCall | undefined =>
    Array.from(calls.values())
      .reverse()
      .find((call) => call.callId === callId);
  const deliveries = new WeakMap<ToolCall, CallDelivery>();
  const requestDeliveries = new WeakMap<ToolCallRequest, CallDelivery>();

  function factPublisher(
    owner: ToolExecutionOwner,
    delivery?: CallDelivery,
  ): (
    fact: Omit<ToolExecutionFact, "owner" | "timestamp"> & {
      readonly timestamp?: number;
    },
  ) => void {
    let pending = Promise.resolve();
    return (fact) => {
      const record = { ...fact, owner, timestamp: fact.timestamp ?? now() };
      if (fact.phase === "waiting")
        void delivery?.update({
          phase:
            fact.reason === "predecessor" ? "waiting-predecessor" : "queued",
          phaseStartedAt: record.timestamp,
          waitReason: fact.reason,
          blockingCallIds: fact.blockingCallIds,
          predecessorsKnown: fact.predecessorsKnown,
        });
      if (fact.phase === "started")
        void delivery?.update({
          phase: "executing",
          phaseStartedAt: record.timestamp,
          executionStartedAt: record.timestamp,
        });
      if (fact.phase === "cleanup" && fact.cleanup)
        void delivery?.update({ cleanup: fact.cleanup });
      pending = pending
        .then(() => options.onExecutionFact?.(record))
        .catch((error: unknown) => {
          options.onExecutionFactError?.(error, record);
        });
      void pending.catch(() => undefined);
    };
  }

  function transition(call: ToolCall, status: ToolCallStatus): void {
    if (call.status === status) {
      return;
    }
    if (isFinal(call.status)) {
      return;
    }
    const previousStatus = call.status;
    call.status = status;
    if (
      status === "awaiting_approval" ||
      status === "checking_permission" ||
      status === "queued"
    ) {
      void deliveries.get(call)?.update({
        phase:
          status === "awaiting_approval"
            ? "awaiting-approval"
            : status === "queued"
              ? "queued"
              : "preparing",
        phaseStartedAt: now(),
      });
    }
    if (isFinal(status)) {
      call.completedAt = now();
      if (call.startedAt !== undefined) {
        call.durationMs = call.completedAt - call.startedAt;
      }
    }
    bus.publish(ToolSchedulerEvent.StatusChanged, {
      callId: call.callId,
      toolName: call.toolName,
      previousStatus,
      currentStatus: status,
      timestamp: now(),
    });
  }

  function makeResult(
    call: ToolCall,
    status: FinalToolCallStatus,
    input: {
      readonly output?: string;
      readonly executionOutcome?: ToolExecutionObservation["outcome"];
      readonly media?: ToolExecutionResult["media"];
      readonly metadata?: Record<string, unknown>;
      readonly error?: ToolCallError;
    } = {},
  ): ToolCallResult {
    const result = {
      callId: call.callId,
      status,
      output: input.output,
      ...(input.media?.length ? { media: input.media } : {}),
      ...(input.executionOutcome !== undefined
        ? { executionOutcome: input.executionOutcome }
        : {}),
      metadata: input.metadata,
      error: input.error,
      duration: call.durationMs,
    };
    call.result = result;
    call.error = input.error;
    return result;
  }

  function createCall(
    request: ToolCallRequest,
    category: ToolCategory,
  ): ToolCall {
    const call = {
      callId: request.callId,
      toolName: request.toolName,
      params: request.params,
      sessionId: request.sessionId,
      runId: request.runId,
      contextScopeId: request.contextScopeId,
      messageId: request.messageId,
      category,
      status: "pending",
      createdAt: now(),
    } satisfies ToolCall;
    const delivery = requestDeliveries.get(request);
    if (delivery) deliveries.set(call, delivery);
    calls.set(identity(call), call);
    return call;
  }

  function makeCancelledResult(
    call: ToolCall,
    message = "Tool call was cancelled",
    knownResult?: ToolCallResult,
    facts?: Pick<ToolCallResult, "output" | "metadata">,
  ): ToolCallResult {
    const retained =
      facts ?? (knownResult && cancelledAfterToolReturn(knownResult));
    const reason: unknown = controllers.get(identity(call))?.signal.reason;
    if (reason instanceof TargetRevoked) {
      transition(call, "error");
      return makeResult(
        call,
        "error",
        reason.remoteWorkspace
          ? diagnostic(
              reason.remoteWorkspace,
              "The workspace became unavailable.\nWorkspace " +
                reason.remoteWorkspace +
                " · " +
                call.toolName +
                " stopped before execution. Check the selected workspace.",
            )
          : {
              ...retained,
              error: createError("ExecutionError", reason.message),
            },
      );
    }
    transition(call, "cancelled");
    return makeResult(call, "cancelled", {
      ...retained,
      error: createError("CancelledError", message),
    });
  }

  function cancelCall(call: ToolCall): boolean {
    if (isFinal(call.status)) {
      return false;
    }
    concurrency.cancel(call.callId);
    controllers.get(identity(call))?.abort();
    transition(call, "cancelled");
    return true;
  }

  function bindRequestSignal(
    call: ToolCall,
    signal: AbortSignal | undefined,
  ): () => void {
    if (!signal) {
      return () => undefined;
    }
    const onAbort = (): void => {
      cancelCall(call);
    };
    if (signal.aborted) {
      onAbort();
      return () => undefined;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return () => {
      signal.removeEventListener("abort", onAbort);
    };
  }

  async function waitForAbortable<T>(
    work: () => Promise<T> | T,
    signal: AbortSignal,
  ): Promise<T> {
    if (signal.aborted) {
      throw new SchedulerAbortError("cancelled");
    }
    const workPromise = Promise.resolve().then(work);
    void workPromise.catch(() => undefined);
    let removeAbortListener = (): void => undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => {
        reject(new SchedulerAbortError("cancelled"));
      };
      removeAbortListener = (): void => {
        signal.removeEventListener("abort", onAbort);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });

    try {
      return await Promise.race([workPromise, abortPromise]);
    } finally {
      removeAbortListener();
    }
  }

  async function executeToolWithTimeout(
    prepared: PreparedCall,
    environment: ToolExecutionEnvironment | undefined,
    params: Record<string, unknown>,
    resourceLease: ResourceLease,
    resources: readonly ResourceAccess[],
    publish: ReturnType<typeof factPublisher>,
    takeOwnership: () => void,
    checkAdmission: () => void,
  ): Promise<ToolExecutionResult> {
    const { call, tool, controller, owner } = prepared;
    controller.signal.throwIfAborted();
    const releaseEnvironment = environment?.retain?.();
    try {
      // Status observers and retain() can synchronously introduce protection.
      // Recheck after those callbacks, before taking ownership or recording start.
      controller.signal.throwIfAborted();
      environment?.assertCurrent?.();
      checkAdmission();
    } catch (error) {
      if (releaseEnvironment) {
        try {
          await releaseEnvironment();
        } catch (releaseError) {
          void Promise.resolve()
            .then(() =>
              options.onExecutionFactError?.(releaseError, {
                owner,
                phase: "cleanup",
                timestamp: now(),
              }),
            )
            .catch(() => undefined);
        }
      }
      throw error;
    }
    // A Shell reservation can still go back to approval. Transfer its
    // cancellation listener only when the process actually dispatches.
    if (
      environment?.fs.id !== "local" &&
      !trustedToolAdmission(tool)?.prepareShell
    )
      prepared.target?.handoff();
    takeOwnership();
    const cleanup = runCleanup.begin(owner.runId);
    let timedOut = false;
    let settled = false;
    let deadline: NodeJS.Timeout | undefined;
    let observation: NodeJS.Timeout | undefined;
    let cleaning = false;
    let startPublished = false;
    const earlyCleanup: ToolCleanupState[] = [];
    let rejectAbort!: (reason: unknown) => void;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const admission = trustedToolAdmission(tool);
    const toolOwnsCleanup = admission?.cleanupOwner === "tool";
    let backgroundOwnsCleanup = false;
    const onAbort = (): void => {
      if (!settled && !cleaning && !toolOwnsCleanup) {
        cleaning = true;
        cleanup.report("in-progress");
        // The original resource owner and scope reference already exist before
        // returning a logical result or making ordinary capacity available.
        if (startPublished)
          publish({ phase: "cleanup", cleanup: "in-progress" });
        observation = setTimeout(() => {
          if (settled) return;
          resourceLease.markUnconfirmed();
          publish({ phase: "cleanup", cleanup: "unconfirmed" });
        }, options.cleanupObservationMs ?? 1_000);
        observation.unref();
      }
      rejectAbort(new SchedulerAbortError(timedOut ? "timeout" : "cancelled"));
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    if (tool.timeoutOwner !== "tool") {
      deadline = setTimeout(
        () => {
          timedOut = true;
          controller.abort();
        },
        timeoutForTool(config.timeout, tool.name),
      );
    }
    // No await, notification callback, or storage write between the timestamp
    // and invoking the actual tool. A cancelled preparation has no start fact.
    const firstStart = call.startedAt === undefined;
    call.startedAt ??= now();
    const toolRunId = call.runId;
    const subscribeSteer = options.subscribeRunSteer;
    let operation: Promise<ToolExecutionResult>;
    try {
      operation = Promise.resolve(
        tool.execute(params, {
          singleFileSearch: prepared.permissionContext.file?.singleFileSearch,
          spillExempt: isToolResultsRead(prepared.permissionContext.file),
          mediaCapabilities: prepared.request.mediaCapabilities,
          mediaProtocol: prepared.request.mediaProtocol,
          callId: call.callId,
          runId: call.runId,
          ...(prepared.request.configScope === undefined
            ? {}
            : { configScope: prepared.request.configScope }),
          contextScopeId: call.contextScopeId,
          environment,
          shellExecution: authorizeShell(
            prepared.shellPreparation?.shellExecution,
            call,
            controller.signal,
            prepared.policy,
            environment,
          ),
          messageId: call.messageId,
          sessionId: call.sessionId,
          signal: controller.signal,
          subscribeSteer:
            toolRunId && subscribeSteer
              ? (wake): Promise<() => void> =>
                  subscribeSteer(toolRunId, wake, controller.signal)
              : undefined,
          resourceLease,
          owner,
          permissionLevel: prepared.admission?.level,
          fileHistory:
            environment?.fs.id === "local" ? options.fileHistory : undefined,
          canManageBackgroundShellJobs: prepared.canManageBackgroundShellJobs,
          onForeground:
            admission?.bashBackground &&
            environment?.workspace &&
            environment.fs.id !== "local"
              ? (read): void => {
                  prepared.foreground = read;
                }
              : undefined,
          detachCleanupOwnership:
            toolOwnsCleanup && admission.bashBackground
              ? (): void => {
                  backgroundOwnsCleanup = true;
                  // Only the scheduler's environment reference is still owned by the run.
                  cleanup.report("confirmed");
                }
              : undefined,
          reportCleanupError: toolOwnsCleanup
            ? (error): void => {
                const fact: ToolExecutionFact = {
                  owner,
                  phase: "cleanup",
                  timestamp: now(),
                };
                void Promise.resolve()
                  .then(() => options.onExecutionFactError?.(error, fact))
                  .catch(() => undefined);
              }
            : undefined,
          reportCleanup: toolOwnsCleanup
            ? (state): void => {
                if (backgroundOwnsCleanup) return;
                cleanup.report(state);
                if (startPublished)
                  publish({ phase: "cleanup", cleanup: state });
                else earlyCleanup.push(state);
              }
            : undefined,
        }),
      );
    } catch (error) {
      if (error instanceof ToolDeliveryError) throw error;
      operation = Promise.reject(
        error instanceof Error
          ? error
          : new Error(errorMessage(error), { cause: error }),
      );
    }
    transition(call, "executing");
    if (firstStart)
      publish({ phase: "started", timestamp: call.startedAt, resources });
    startPublished = true;
    for (const cleanup of earlyCleanup) publish({ phase: "cleanup", cleanup });
    // execute can synchronously trigger onAbort.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (cleaning) publish({ phase: "cleanup", cleanup: "in-progress" });
    if (firstStart)
      bus.publish(ToolSchedulerEvent.ExecutionStarted, {
        callId: call.callId,
        toolName: call.toolName,
        params: call.params,
        timestamp: call.startedAt,
      });
    const finish = (): void => {
      settled = true;
      if (observation) clearTimeout(observation);
      resourceLease.release();
      cleanup.settle(
        releaseEnvironment
          ? async (): Promise<void> => {
              try {
                await releaseEnvironment();
              } catch (error) {
                options.onExecutionFactError?.(error, {
                  owner,
                  phase: "cleanup",
                  timestamp: now(),
                  cleanup: "unconfirmed",
                });
                throw error;
              }
            }
          : undefined,
      );
      if (cleaning) {
        cleanup.report(
          trustedToolAdmission(tool)?.settlementConfirmsCleanup === false
            ? "unconfirmed"
            : "confirmed",
        );
        publish({
          phase: "cleanup",
          cleanup:
            trustedToolAdmission(tool)?.settlementConfirmsCleanup === false
              ? "unconfirmed"
              : "confirmed",
        });
      }
    };
    // Both branches observe the original operation, including rejection after
    // timeout. Cleanup observation failure never stands in for this settlement.
    const observed = operation.then(
      (value) => {
        finish();
        return value;
      },
      (error: unknown) => {
        finish();
        throw error;
      },
    );
    void observed.catch(() => undefined);
    try {
      return await Promise.race([observed, abortPromise]);
    } finally {
      if (deadline) clearTimeout(deadline);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }

  async function preflightCall(
    prepared: PreparedCall,
  ): Promise<ToolCallResult | null> {
    const { call, tool, permissionContext: context, admission } = prepared;
    if (!admission) throw new Error("Missing permission admission");
    transition(call, "checking_permission");
    const trusted = trustedToolAdmission(tool);
    const shell = prepared.shellPreparation?.shellExecution;
    const facts = shell?.facts ?? context.file?.facts;
    const cwd = shell?.cwd ?? context.environment?.workdir;
    const policy = decideTool(permissionState, admission, {
      callId: call.callId,
      sessionId: call.sessionId,
      messageId: call.messageId,
      toolName: call.toolName,
      category:
        call.category === "subagent-control" ? "subagent" : call.category,
      params: context.params,
      environment: context.environment,
      facts,
      resolvedPath: context.file?.accessIdentity,
      shellAnalysis: context.shellAnalysis,
      explicitApproval: context.requireExplicitApproval,
      readsRegisteredSkill: trusted?.readsRegisteredSkill,
      legacyDenyToolName: trusted?.legacyDenyToolName?.(context.params),
      toolResults: isToolResultsRead(context.file),
      externalTool: tool.source === "mcp",
      customPath: !!context.file && !trusted?.pathParam,
      directory: context.file?.directory,
      expandedSearch: context.file?.expandedSearch,
    });
    prepared.policy = policy;
    const { decision } = policy;
    if (decision.type === "deny") {
      transition(call, "rejected");
      return makeResult(call, "rejected", {
        error: createError("PermissionDeniedError", decision.reason),
      });
    }
    const previous = prepared.approvedReview;
    const key =
      admission.automatic && (previous || decision.type === "ask")
        ? JSON.stringify(
            [
              context.params,
              context.environment?.scopeKey,
              cwd,
              facts,
              policy.basis,
              decision,
            ],
            (_name, value: unknown) =>
              typeof value === "bigint" ? String(value) : value,
          )
        : undefined;
    if (previous && previous.key === key && previous.policy.current())
      return null;
    if (previous && (!previous.policy.current() || previous.round >= 2)) {
      transition(call, "rejected");
      return makeResult(call, "rejected", {
        error: createError(
          "PermissionDeniedError",
          "Auto-review scope changed. Tool not executed.",
        ),
      });
    }
    if (decision.type === "allow") return null;
    const controller = controllers.get(identity(call));
    if (!controller) {
      return makeCancelledResult(call);
    }
    if (isCancelled(call) || controller.signal.aborted) {
      return makeCancelledResult(call);
    }
    if (admission.automatic && key !== undefined) {
      const round = (previous?.round ?? 0) + 1;
      const delivery = deliveries.get(call);
      await delivery?.update({ review: { round, status: "reviewing" } });
      const deadline = AbortSignal.timeout(30000);
      const signal = AbortSignal.any([controller.signal, deadline]);
      let status: "cancelled" | "denied" | "failed" | "allowed";
      let reason: string | undefined;
      try {
        const review = options.review;
        if (!review) throw new Error("Missing review hook");
        const answer = await waitForAbortable(
          () =>
            review(
              prepareReview({
                call,
                rootSessionId: admission.rootSessionId,
                round,
                signal,
                facts,
                cwd,
                summary: policy.summary,
                basis: policy.basis,
                reason: decision.reason ?? "Approval required",
              }),
            ),
          signal,
        );
        signal.throwIfAborted();
        context.environment?.assertCurrent?.();
        status = answer === true ? "allowed" : "denied";
        if (typeof answer === "object") reason = answer.reason;
      } catch (error) {
        status =
          isStopped(call, controller) ||
          (error instanceof Error &&
            error.name === "AbortError" &&
            !deadline.aborted)
            ? "cancelled"
            : "failed";
        if (status === "failed")
          reason = deadline.aborted
            ? "Auto-review timed out."
            : error instanceof ReviewBudgetError
              ? error.message
              : "Auto-review could not complete.";
      }
      await delivery?.update({ review: { round, status, reason } });
      if (status === "cancelled" || isStopped(call, controller))
        return makeCancelledResult(call);
      if (status === "allowed") {
        prepared.approvedReview = { key, round, policy };
        return null;
      }
      const result = status === "denied" ? "rejected" : "error";
      transition(call, result);
      const message =
        status === "denied"
          ? ["Auto-review denied this action. Tool not executed.", reason]
              .filter(Boolean)
              .join("\n")
          : [reason, "Tool not executed."].join(" ");
      return makeResult(call, result, {
        error: createError(
          status === "denied" ? "PermissionDeniedError" : "ExecutionError",
          message,
        ),
      });
    }
    transition(call, "awaiting_approval");
    let response: PermissionResponse;
    try {
      await deliveries.get(call)?.flush();
      if (isStopped(call, controller)) return makeCancelledResult(call);
      response = await waitForAbortable(
        () =>
          requestApproval({
            permission: options.permission,
            admission,
            policy,
            signal: controller.signal,
            call,
            params: context.file?.accessIdentity
              ? paramsWithCanonicalPath(
                  context.params,
                  context.file.accessIdentity,
                )
              : context.params,
            shellAnalysis: context.shellAnalysis,
            explicitApproval: context.requireExplicitApproval,
            fsId: context.environment?.fs.id,
            assertTarget:
              prepared.target || context.file?.write
                ? (): void => context.environment?.assertCurrent?.()
                : undefined,
            revalidate: async () =>
              (await reviewPreparedAccess(prepared, policy)) &&
              policy.current(),
          }),
        controller.signal,
      );
    } catch (error) {
      if (error instanceof ToolDeliveryError) throw error;
      if (isSchedulerAbortError(error)) {
        return makeCancelledResult(call);
      }
      if (isPermissionRejectedError(error)) {
        transition(call, "rejected");
        return makeResult(call, "rejected", {
          error: createError(
            "PermissionRejectedError",
            `Tool rejected by user: ${call.toolName}`,
            error,
          ),
        });
      }
      if (isPermissionCancelledError(error)) {
        return makeCancelledResult(call, "Tool permission was cancelled");
      }
      transition(call, "error");
      return makeResult(
        call,
        "error",
        executionFailure(prepared, error, "preflight"),
      );
    }
    if (isCancelled(call)) {
      return makeCancelledResult(call);
    }
    if (response !== "cancel" && response !== "reject")
      context.environment?.assertCurrent?.();
    if (response === "cancel") {
      return makeCancelledResult(call, "Tool permission was cancelled");
    }
    if (response === "reject") {
      transition(call, "rejected");
      return makeResult(call, "rejected", {
        error: createError(
          "PermissionRejectedError",
          `Tool rejected by user: ${call.toolName}`,
        ),
      });
    }

    return null;
  }

  function contextFor(
    prepared: PreparedCall,
    environment = prepared.request.environment,
  ): ToolExecutionContext {
    return {
      spillExempt: isToolResultsRead(prepared.permissionContext.file),
      callId: prepared.call.callId,
      runId: prepared.call.runId,
      sessionId: prepared.call.sessionId,
      messageId: prepared.call.messageId,
      contextScopeId: prepared.call.contextScopeId,
      signal: prepared.controller.signal,
      environment,
      shellExecution: prepared.shellPreparation?.shellExecution,
      owner: prepared.owner,
    };
  }

  // Planning a remote scratch read also creates that directory and reports a
  // redirected one. No other file plan does more than name its resource.
  function planPreparesScratch({ tool, request }: PreparedCall): boolean {
    const admission = trustedToolAdmission(tool);
    const env = request.environment;
    if (
      !env ||
      env.fs.id === "local" ||
      !admission?.pathParam ||
      admission.fileAccess === "write"
    )
      return false;
    const value = request.params[admission.pathParam] ?? ".";
    if (typeof value !== "string") return false;
    const { paths } = env.fs;
    const target = resolveToolPath(env.workdir, value, paths);
    return !!env
      .trustedRoots?.()
      .some(
        (root) =>
          root.kind === "session-scratch" &&
          containsOrEqualPath(root.path, target, paths),
      );
  }

  async function runTool(
    prepared: PreparedCall,
    publish: ReturnType<typeof factPublisher>,
  ): Promise<ToolCallResult> {
    const { call, tool, controller } = prepared;
    let capacity: CapacityLease | undefined;
    let resourceLease: ResourceLease | undefined;
    let invoked = false;
    let environment: ToolExecutionEnvironment | undefined;
    const cancelExecution = (known?: ToolCallResult): ToolCallResult => {
      const foreground = !known && prepared.foreground?.();
      const facts = foreground
        ? {
            output: foreground.output,
            metadata: hostResultMetadata(
              prepared,
              projectToolMetadataForModel("bash", foreground.metadata),
              false,
            ),
          }
        : writeFacts(prepared, environment);
      return makeCancelledResult(call, undefined, known, facts);
    };
    try {
      environment = executionEnvironmentFor(prepared);
      let params = executionParamsFor(prepared);
      const admission = trustedToolAdmission(tool);
      const capacityKind =
        typeof admission?.capacity === "function"
          ? admission.capacity(params)
          : (admission?.capacity ?? "ordinary");
      const access = await waitForAbortable(
        () =>
          admission?.resolve?.(params, contextFor(prepared, environment)) ?? {
            resources: [],
          },
        controller.signal,
      );
      const resolvedFile = access.resources.some(
        (resource) => resource.kind === "file",
      );
      const plan =
        resolvedFile && !planPreparesScratch(prepared)
          ? undefined
          : admission?.plan;
      const plannedResources = plan
        ? await waitForAbortable(
            () => plan(params, contextFor(prepared, environment)),
            controller.signal,
          )
        : undefined;
      const sourceSensitive =
        capacityKind !== "control" &&
        (resolvedFile ||
          (plannedResources === undefined &&
            admission?.resolve === undefined) ||
          plannedResources?.some((resource) => resource.kind === "file"));
      const sourceWait = (): "source-cleanup" | undefined => {
        if (!sourceSensitive) return undefined;
        options.refreshSourceCleanup?.(prepared.owner);
        const state = getSourceCleanupState(prepared.owner);
        if (state === "unconfirmed")
          throw new SourceCleanupUnavailableError(
            unconfirmedSourceCleanupJobs(prepared.owner),
            unconfirmedSourceCleanupReasons(prepared.owner),
          );
        return state === "in-progress" ? "source-cleanup" : undefined;
      };
      params = access.params ?? params;
      const target = prepared.permissionContext.file?.accessIdentity;
      const paths = environment?.fs.paths;
      if (
        target &&
        paths &&
        access.resources.some(
          (resource) =>
            resource.kind === "file" &&
            pathKey(resource.path, paths) !== pathKey(target, paths),
        )
      )
        throw new AdmissionChangedError();
      transition(call, "queued");
      resourceLease = await acquireResources(access.resources, {
        resourcePath: resourcePathFor(environment),
        signal: controller.signal,
        admissionWait: sourceWait,
        canAcquire: () => {
          if (isStopped(call, controller)) return false;
          capacity = concurrency.tryAcquire(capacityKind, call.sessionId);
          return capacity !== undefined;
        },
        onWait: (reason) => {
          publish({ phase: "waiting", reason, resources: access.resources });
        },
      });
      if (isStopped(call, controller)) return makeCancelledResult(call);
      if (!prepared.policy?.current()) throw new AdmissionChangedError();
      if (sourceWait()) throw new AdmissionChangedError();
      await deliveries.get(call)?.flush();
      if (isStopped(call, controller)) return makeCancelledResult(call);
      if (options.permission?.resolveSource) {
        const source = await options.permission.resolveSource({
          sessionId: call.sessionId,
          contextScopeId: call.contextScopeId,
          runId: call.runId,
          signal: controller.signal,
        });
        if (isStopped(call, controller)) return makeCancelledResult(call);
        if (
          !source ||
          source.rootSessionId !== prepared.admission?.rootSessionId
        )
          throw new Error("Permission source changed before execution");
      }
      prepared.request.environment?.assertCurrent?.();
      if (!(await reviewPreparedAccess(prepared, prepared.policy)))
        throw new AdmissionChangedError();
      const output = await executeToolWithTimeout(
        prepared,
        environment,
        params,
        resourceLease,
        access.resources,
        publish,
        () => {
          invoked = true;
        },
        () => {
          if (sourceWait() || !prepared.policy?.current())
            throw new AdmissionChangedError();
        },
      );
      if (
        isFilePreview(admission, params) &&
        prepared.permissionContext.file &&
        !(await reviewPreparedAccess(prepared, prepared.policy))
      )
        throw new Error("Preview target changed.");
      // A read can spend time decoding media or formatting a result after
      // the remote receipt. The original grant must still cover delivery.
      if (environment?.approvedRead) environment.assertCurrent?.();
      // The operation won the race. Keep its bounded result even if a stop
      // arrived before this continuation, without starting a new spill.
      const bounded = await guardToolOutput(
        call.toolName,
        {
          ...output,
          callId: call.callId,
          status: "success",
        },
        environment,
        {
          spillExempt:
            isStopped(call, controller) ||
            isToolResultsRead(prepared.permissionContext.file),
        },
      );
      if (environment?.approvedRead) environment.assertCurrent?.();
      const stopped = isStopped(call, controller);
      const result = {
        ...bounded,
        metadata: hostResultMetadata(
          prepared,
          bounded.metadata,
          !stopped &&
            (bounded.executionOutcome === undefined ||
              bounded.executionOutcome === "success"),
        ),
      };
      if (stopped) return cancelExecution(result);
      transition(call, "success");
      return makeResult(call, "success", result);
    } catch (error) {
      if (error instanceof ToolDeliveryError) throw error;
      if (
        error instanceof AdmissionChangedError ||
        error instanceof ShellPreflightError
      )
        throw error;
      if (isSchedulerAbortError(error) && error.kind === "timeout") {
        transition(call, "error");
        return makeResult(call, "error", {
          ...writeFacts(prepared, environment),
          error: createError(
            "TimeoutError",
            `Tool call timed out: ${call.toolName}`,
          ),
        });
      }
      if (
        isSchedulerAbortError(error) ||
        isCancelled(call) ||
        controller.signal.aborted
      )
        return cancelExecution();
      const bounded = await guardToolOutput(
        call.toolName,
        {
          callId: call.callId,
          status: "error",
          ...(tool.source === "mcp" &&
          isRecord(error) &&
          Array.isArray(error.media) &&
          error.media.every(
            (ref) =>
              isRecord(ref) &&
              typeof ref.path === "string" &&
              typeof ref.mimeType === "string" &&
              Number.isSafeInteger(ref.byteLength) &&
              (ref.afterText === undefined ||
                Number.isSafeInteger(ref.afterText)),
          )
            ? { media: error.media as ToolExecutionResult["media"] }
            : {}),
          ...(error instanceof ResourceUnavailableError
            ? {
                error: createError(
                  "ExecutionError",
                  "Tool not executed: a previous operation has unconfirmed cleanup and related resources remain protected. Continue independent work; if blocked, explain the reason to the user; do not automatically retry, poll, or repeatedly kill.",
                  error,
                ),
              }
            : executionFailure(
                prepared,
                error,
                call.startedAt !== undefined ? "execution" : "preflight",
                writeFacts(prepared, environment),
              )),
        },
        environment,
        {
          spillExempt: isToolResultsRead(prepared.permissionContext.file),
        },
      );
      if (isStopped(call, controller))
        return cancelExecution(
          // Set synchronously when executeToolWithTimeout takes ownership.
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
          invoked ? bounded : undefined,
        );
      transition(call, "error");
      return makeResult(call, "error", bounded);
    } finally {
      // Ownership can be transferred synchronously by the invocation callback.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (!invoked) resourceLease?.release();
      capacity?.release();
    }
  }

  function makeImmediateErrorResult(
    request: ToolCallRequest,
    error: ToolCallError,
  ): ToolCallResult {
    return {
      callId: request.callId,
      error,
      status: "error",
    };
  }

  function validateBasicRequest(
    request: ToolCallRequest,
  ): ToolCallError | null {
    if (!request.callId.trim()) {
      return createError("ValidationError", "Tool callId must be non-empty");
    }
    if (calls.has(identity(request))) {
      return createError(
        "ValidationError",
        `Tool callId already exists: ${request.callId}`,
      );
    }
    if (!request.toolName.trim()) {
      return createError("ValidationError", "Tool name must be non-empty");
    }
    if (!request.sessionId.trim()) {
      return createError("ValidationError", "Tool sessionId must be non-empty");
    }
    if (!request.messageId.trim()) {
      return createError("ValidationError", "Tool messageId must be non-empty");
    }

    return null;
  }

  function lookupTool(
    toolName: string,
    scope?: ToolResolutionScope,
  ): Tool | undefined {
    return (
      options.resolveScopedTool?.(toolName, scope) ?? registry.get(toolName)
    );
  }

  function categoryForTool(
    toolName: string,
    tool: Tool | undefined,
    params?: Record<string, unknown>,
  ): ToolCategory {
    if (tool && params) {
      const admittedCategory = trustedToolAdmission(tool)?.category?.(params);
      if (admittedCategory) return admittedCategory;
    }
    if (tool && tool !== registry.get(toolName)) return inferToolCategory(tool);
    return registry.getCategory(toolName) ?? "write";
  }

  async function configuredToolsFor(
    agentName: string | undefined,
    scope?: ToolResolutionScope,
  ): Promise<Record<string, boolean> | undefined> {
    const agentConfig = await options.agentTools?.getAgentConfig(
      agentName,
      scope,
    );
    return normalizeAgentToolsConfig(agentConfig?.tools);
  }

  function canManageBackgroundShellJobs(
    jobRegistry: object,
    tools: Record<string, boolean> | undefined,
    isSubagent: boolean | undefined,
  ): boolean {
    const tool = registry.get("task");
    return (
      tool !== undefined &&
      trustedToolAdmission(tool)?.shellJobController === jobRegistry &&
      isToolAvailableToAgent(tool, tools, isSubagent)
    );
  }

  async function createPermissionContext(
    prepared: PreparedCall,
  ): Promise<ToolPermissionContext> {
    const { request, tool, category } = prepared;
    const { environment, params } = request;
    const base = {
      environment,
      params,
      requireExplicitApproval: tool.requireExplicitApproval === true,
      shellAnalysis: prepared.shellPreparation?.shellAnalysis,
    };
    if (
      !environment ||
      base.shellAnalysis ||
      !["readonly", "write"].includes(category)
    )
      return base;
    const trusted = trustedToolAdmission(tool);
    const field = trusted?.pathParam;
    const value = field
      ? (params[field] ?? (field === "path" ? "." : undefined))
      : getFilePathParam(params);
    if (typeof value !== "string" || !value) return base;
    const file = await inspectFileAccess(
      environment,
      value,
      tool.source === "builtin" &&
        tool === registry.get(tool.name) &&
        isFilePreview(trusted, params)
        ? "read"
        : (trusted?.fileAccess ?? (category === "write" ? "write" : "read")),
      !!trusted?.toolResultsReadOnly &&
        !!field &&
        params[field] !== undefined &&
        tool.source === "builtin" &&
        registry.get(tool.name) === tool,
      prepared.permissionContext.file,
      prepared.startingGrants,
    );
    if (!file) throw new AdmissionChangedError();
    const permissionParams = { ...params };
    if (field) {
      delete permissionParams.file_path;
      delete permissionParams.filePath;
      delete permissionParams.path;
      permissionParams[field] = value;
    }
    return { ...base, file, params: permissionParams };
  }
  function executionEnvironmentFor(
    prepared: PreparedCall,
  ): ToolExecutionEnvironment | undefined {
    const { file, environment } = prepared.permissionContext;
    return environment && file
      ? authorizedFiles(
          environment,
          file,
          prepared.policy?.allowSensitive ?? false,
        )
      : environment;
  }
  function executionParamsFor(prepared: PreparedCall): Record<string, unknown> {
    const { params, file } = prepared.permissionContext;
    return file?.useCanonicalPath
      ? paramsWithCanonicalPath(params, file.accessIdentity)
      : prepared.call.params;
  }
  async function prepareCall(
    request: ToolCallRequest,
    index: number,
    selected?: (fsId: string) => void,
  ): Promise<
    { readonly prepared: PreparedCall } | { readonly result: ToolCallResult }
  > {
    await requestDeliveries.get(request)?.update({ phase: "preparing" });
    const basicError =
      validateBasicRequest(request) ??
      (request.parseError === undefined
        ? null
        : createError("ValidationError", request.parseError, {
            rawArgumentsExcerpt: request.rawArgumentsExcerpt,
          }));
    if (basicError)
      return { result: makeImmediateErrorResult(request, basicError) };
    const resolutionScope: ToolResolutionScope = {
      runId: request.runId,
      sessionId: request.sessionId,
      contextScopeId: request.contextScopeId,
      configScope: request.configScope,
    };
    const tool = lookupTool(request.toolName, resolutionScope);
    const category = categoryForTool(request.toolName, tool, request.params);
    // Register identity and cancellation before any asynchronous policy lookup.
    const call = createCall(request, category);
    const controller = new AbortController();
    controllers.set(identity(call), controller);
    const unbind = bindRequestSignal(call, request.signal);
    let selectingRemote = false;
    let selectedId: string | undefined;
    let target: TargetBinding | undefined;
    const cleanup = async (): Promise<void> => {
      unbind();
      controllers.delete(identity(call));
      await target?.release();
    };
    let transferred = false;
    try {
      if (isStopped(call, controller))
        return { result: makeCancelledResult(call) };
      if (!tool) {
        transition(call, "error");
        return {
          result: makeResult(call, "error", {
            error: createError(
              "ToolNotFoundError",
              ["task_output", "task_kill", "task_list"].includes(
                request.toolName,
              )
                ? `Tool ${request.toolName} has been replaced by task. Use task with action=${request.toolName === "task_output" ? "output" : request.toolName === "task_kill" ? "stop" : "list"}; the retired call was not executed.`
                : `Tool not found: ${request.toolName}`,
            ),
          }),
        };
      }
      const paramsError = validateParameters(
        request.params,
        tool.parametersJsonSchema,
      );
      if (paramsError) {
        transition(call, "error");
        return {
          result: makeResult(call, "error", {
            error: createError("ValidationError", paramsError),
          }),
        };
      }
      const configuredTools = await waitForAbortable(
        () => configuredToolsFor(request.agentName, resolutionScope),
        controller.signal,
      );
      if (!isToolAvailableToAgent(tool, configuredTools, request.isSubagent)) {
        transition(call, "rejected");
        return {
          result: makeResult(call, "rejected", {
            error: createError(
              "PermissionDeniedError",
              `Tool not available for agent: ${request.toolName}`,
            ),
          }),
        };
      }
      const denied = await waitForAbortable(
        () => options.accessGuard?.({ request, tool }),
        controller.signal,
      );
      if (denied) {
        transition(call, "rejected");
        return {
          result: makeResult(call, "rejected", {
            error: createError("PermissionDeniedError", denied),
          }),
        };
      }
      const admission = trustedToolAdmission(tool);
      const bashBackground = admission?.bashBackground;
      const host = request.environment;
      let environment = host?.targets ? { ...host, targets: undefined } : host;
      if (
        tool.source === "builtin" &&
        registry.get(tool.name) === tool &&
        ((admission?.fileAccess && admission.pathParam) ||
          admission?.prepareShell)
      ) {
        selectingRemote = !!host?.targets?.ssh;
        if (selectingRemote && !Object.hasOwn(request.params, "workspace"))
          selectedId = host?.targets?.defaultId;
        const workspace = selectTarget(host, request.params);
        if (host && workspace) {
          if (admission.pathParam) selected?.(workspace.fsId);
          selectingRemote = workspace.fsId !== "local";
          selectedId = workspace.id;
          const binding = new TargetBinding(host, workspace, controller);
          target = binding;
          environment = await waitForAbortable(
            () =>
              binding.acquire(
                admission.prepareShell
                  ? "shell"
                  : isFilePreview(admission, request.params) ||
                      (admission.fileAccess === "read" &&
                        request.params.verify_write !== undefined)
                    ? "inspect"
                    : admission.fileAccess === "write"
                      ? "write"
                      : !!admission.fileAccess,
              ),
            controller.signal,
          );
        } else if (host && admission.pathParam) selected?.(host.fs.id);
      }
      transferred = true;
      return {
        prepared: {
          call,
          category,
          canManageBackgroundShellJobs:
            bashBackground &&
            canManageBackgroundShellJobs(
              bashBackground.registry,
              configuredTools,
              request.isSubagent,
            ),
          controller,
          cleanup,
          index,
          source: request,
          startingGrants:
            environment &&
            admission?.fileAccess === "write" &&
            !isFilePreview(admission, request.params)
              ? captureWriteGrants(environment)
              : undefined,
          target,
          request: environment === host ? request : { ...request, environment },
          tool,
          permissionContext: {
            environment,
            requireExplicitApproval: tool.requireExplicitApproval === true,
            params: request.params,
          },
          owner: {
            sessionId: request.sessionId,
            runId: request.runId,
            messageId: request.messageId,
            callId: request.callId,
            contextScopeId: request.contextScopeId,
            scopeKey: request.environment?.scopeKey,
            workspaceKey: request.environment?.workdir,
          },
        },
      };
    } catch (error) {
      if (error instanceof ToolDeliveryError) throw error;
      if (isStopped(call, controller) || isSchedulerAbortError(error))
        return { result: makeCancelledResult(call) };
      transition(call, "error");
      if (!selectingRemote) {
        return {
          result: makeResult(call, "error", {
            error: createError(
              "ExecutionError",
              error instanceof ExecError
                ? "The remote request failed."
                : errorMessage(error),
            ),
          }),
        };
      }
      const sshCode =
        error instanceof SshDisconnected
          ? "DISCONNECTED"
          : error instanceof SshLoginError &&
              (error.code === "PASSWORD_REQUIRED" ||
                error.code === "PASSWORD_REJECTED")
            ? error.code
            : undefined;
      const failure = diagnostic(
        selectedId,
        error instanceof SshDisconnected || error instanceof NoSshWorkspace
          ? error.message
          : error instanceof SshLoginError
            ? error.publicMessage
            : selectedId
              ? remoteFailure(error, selectedId, request.toolName, "workspace")
              : "The requested workspace is unavailable.\nCheck the workspace selection. The requested operation did not run.",
        sshCode ? { sshCode } : undefined,
      );
      return { result: makeResult(call, "error", failure) };
    } finally {
      if (!transferred) await cleanup();
    }
  }

  async function executePrepared(
    prepared: PreparedCall,
    predecessors: readonly BatchPredecessor[] = [],
  ): Promise<ToolCallResult> {
    let publish = factPublisher(prepared.owner, deliveries.get(prepared.call));
    try {
      const resolveOwner = options.resolveOwner;
      if (resolveOwner)
        prepared.owner = await waitForAbortable(
          () => resolveOwner(prepared.source),
          prepared.controller.signal,
        );
      publish = factPublisher(prepared.owner, deliveries.get(prepared.call));
      if (predecessors.length) {
        transition(prepared.call, "queued");
        const timestamp = now();
        const publishPredecessors = (): void => {
          publish({
            phase: "waiting",
            reason: "predecessor",
            timestamp,
            blockingCallIds: predecessors
              .filter((p) => p.required === true)
              .map((p) => p.callId),
            predecessorsKnown: predecessors.every(
              (p) => p.required !== undefined,
            ),
          });
        };
        for (const predecessor of predecessors)
          predecessor.onResolved = publishPredecessors;
        publishPredecessors();
        try {
          await waitForAbortable(
            () => Promise.all(predecessors.map((p) => p.completion)),
            prepared.controller.signal,
          );
        } finally {
          for (const predecessor of predecessors)
            predecessor.onResolved = undefined;
        }
      }
      if (isStopped(prepared.call, prepared.controller))
        return makeCancelledResult(prepared.call);
      // Only standalone schedulers without host identity resolution own their calls directly.
      const rootSessionId =
        resolveOwner || options.permission?.resolveSource
          ? prepared.owner.rootSessionId
          : prepared.call.sessionId;
      if (!rootSessionId?.trim())
        throw new Error("Missing rootSessionId for tool permission");
      prepared.admission = admit(
        permissionState,
        rootSessionId,
        options.policyLevel,
      );
      const admission = trustedToolAdmission(prepared.tool);
      const prepareShell = admission?.prepareShell;
      const env = prepared.request.environment;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          env?.assertCurrent?.();
          if (prepareShell)
            prepared.shellPreparation = await waitForAbortable(
              () =>
                prepared.shellPreparation?.refreshPreparation?.() ??
                prepareShell(prepared.request.params, contextFor(prepared)),
              prepared.controller.signal,
            );
          prepared.permissionContext = await waitForAbortable(
            () => createPermissionContext(prepared),
            prepared.controller.signal,
          );
          const preflightResult = await preflightCall(prepared);
          if (preflightResult) return preflightResult;
          const file = prepared.permissionContext.file;
          if (env && file && prepared.policy?.decision.type === "ask") {
            const check = await waitForAbortable(
              () => reviewFileAccess(env, file),
              prepared.controller.signal,
            );
            if (!prepared.policy.covers(check)) {
              if (prepared.target)
                throw new Error("Approved workspace target changed");
              continue;
            }
          }
          if (!prepared.policy?.current()) continue;
          return await runTool(prepared, publish);
        } catch (error) {
          if (error instanceof ToolDeliveryError) throw error;
          if (!(error instanceof AdmissionChangedError)) throw error;
          // Registered Bash raises AdmissionChangedError only before spawn.
          if (
            (prepared.target && env?.fs.id !== "local" && !prepareShell) ||
            (prepared.call.startedAt !== undefined && !prepareShell)
          )
            throw new Error("Execution target or permission changed");
        }
        // Policy/target changed during admission. Locks and capacity have been
        // returned by runTool; permission preparation may safely ask again.
      }
      throw new Error(
        "Execution target or permission changed repeatedly during admission (3 attempts)",
      );
    } catch (error) {
      if (error instanceof ToolDeliveryError) throw error;
      if (
        isStopped(prepared.call, prepared.controller) ||
        isSchedulerAbortError(error)
      )
        return makeCancelledResult(prepared.call);
      if (error instanceof ShellPreflightError) {
        transition(prepared.call, "rejected");
        return makeResult(prepared.call, "rejected", {
          error: createError("PermissionDeniedError", error.message, error),
        });
      }
      transition(prepared.call, "error");
      return makeResult(
        prepared.call,
        "error",
        executionFailure(prepared, error, "preflight"),
      );
    } finally {
      if (prepared.call.result) {
        publish({ phase: "settled", outcome: prepared.call.result });
        bus.publish(ToolSchedulerEvent.ExecutionCompleted, {
          callId: prepared.call.callId,
          toolName: prepared.call.toolName,
          result: prepared.call.result,
          timestamp: now(),
        });
      }
      await prepared.cleanup();
    }
  }

  async function execute(request: ToolCallRequest): Promise<ToolCallResult> {
    const result = await prepareCall(request, 0);
    return "result" in result
      ? result.result
      : executePrepared(result.prepared);
  }

  function batchConflict(
    left: { tool?: Tool; resources?: readonly ResourceAccess[] },
    right: { tool?: Tool; resources?: readonly ResourceAccess[] },
  ): boolean {
    const a = left.resources;
    const b = right.resources;
    if (a && b) return resourcesConflict(a, b);
    // Unknown effects are a batch barrier, not a fictitious process-wide lock.
    // Explicit internal scopes/control/network operations can remain independent.
    if (a?.every((resource) => resource.kind !== "file")) return false;
    if (b?.every((resource) => resource.kind !== "file")) return false;
    const parallelRead = (item: typeof left): boolean =>
      item.tool?.source === "mcp" &&
      item.tool.isTrusted === true &&
      item.tool.annotations?.readOnlyHint === true;
    if (!a && !b && parallelRead(left) && parallelRead(right)) return false;
    return true;
  }

  async function executeBatch(
    request: BatchToolCallRequest,
  ): Promise<ToolCallResult[]> {
    const batchController = new AbortController();
    let fatal: ToolDeliveryError | undefined;
    let rejectFatal!: (error: ToolDeliveryError) => void;
    const fatalPromise = new Promise<never>((_resolve, reject) => {
      rejectFatal = reject;
    });
    void fatalPromise.catch(() => undefined);
    const fail = (error: ToolDeliveryError): void => {
      if (fatal) return;
      fatal = error;
      batchController.abort();
      rejectFatal(error);
    };
    const batchCalls = request.calls.map((call, index) => {
      const bound = {
        ...call,
        signal: call.signal
          ? AbortSignal.any([call.signal, batchController.signal])
          : batchController.signal,
      };
      if (request.observer)
        requestDeliveries.set(
          bound,
          new CallDelivery(
            call,
            index,
            request.observer,
            (error, state) => {
              fail(error);
              // Report the original failed fact even when the batch race has already
              // resolved. Never redirect a late failure to the session's newer run.
              bus.publish(ToolSchedulerEvent.DeliveryFailed, {
                sessionId: call.sessionId,
                runId: call.runId,
                messageId: call.messageId,
                callId: call.callId,
                timestamp: now(),
                phase: state.phase,
                cleanup: state.cleanup,
                message: error.message,
              });
              const fact: ToolExecutionFact = {
                owner: {
                  sessionId: call.sessionId,
                  runId: call.runId,
                  messageId: call.messageId,
                  callId: call.callId,
                  contextScopeId: call.contextScopeId,
                },
                phase: state.cleanup
                  ? "cleanup"
                  : state.phase === "ended"
                    ? "settled"
                    : state.phase === "executing"
                      ? "started"
                      : "waiting",
                timestamp: now(),
                cleanup: state.cleanup,
              };
              void Promise.resolve()
                .then(() => options.onExecutionFactError?.(error, fact))
                .catch(() => undefined);
              request.observer?.onDeliveryError?.(call, error, state);
            },
            now(),
          ),
        );
      return bound;
    });
    const selectedFilesystems: (string | undefined)[] = [];
    const preparations = batchCalls.map((call, index) =>
      prepareCall(call, index, (fsId) => {
        selectedFilesystems[index] = fsId;
      }),
    );
    const resolvedPlans: (
      | { tool?: Tool; resources?: readonly ResourceAccess[] }
      | undefined
    )[] = [];
    const plans = batchCalls.map(async (call, index) => {
      const item = await preparations[index].catch(() => undefined);
      if (!item || "result" in item) {
        const plan = { resources: [] };
        resolvedPlans[index] = plan;
        return plan;
      }
      const { tool, controller } = item.prepared;
      let resources: readonly ResourceAccess[] | undefined;
      try {
        // A lone call has no sibling to compare with.
        if (batchCalls.length > 1 || planPreparesScratch(item.prepared))
          resources = await waitForAbortable(
            () =>
              trustedToolAdmission(tool)?.plan?.(
                call.params,
                contextFor(item.prepared),
              ),
            controller.signal,
          );
      } catch {
        /* Actual preparation reports errors; unknown scope stays conservative. */
      }
      const plan = { tool, resources };
      resolvedPlans[index] = plan;
      return plan;
    });
    const running: Promise<ToolCallResult>[] = [];
    for (const [index, preparation] of preparations.entries()) {
      running.push(
        preparation.then(async (item) => {
          if ("result" in item) return item.result;
          const current = await plans[index];
          const predecessors = plans
            .slice(0, index)
            .flatMap((previousPlan, previousIndex) => {
              const known = resolvedPlans[previousIndex];
              const previousTool = known?.tool;
              if (
                current.resources?.some((r) => r.kind === "file") &&
                selectedFilesystems[previousIndex] !== undefined &&
                selectedFilesystems[index] !== undefined &&
                selectedFilesystems[previousIndex] !==
                  selectedFilesystems[index]
              )
                return [];
              // Empty access is explicitly independent. A scoped call must first
              // resolve an earlier declared plan that could name the same scope;
              // an undeclared unknown (such as Bash) keeps its existing semantics.
              const pendingScopePlan =
                known === undefined &&
                current.resources?.some(
                  (resource) => resource.kind === "scope",
                );
              if (
                !pendingScopePlan &&
                !batchConflict(known ?? { tool: previousTool }, current)
              )
                return [];
              const predecessor: BatchPredecessor = {
                callId: batchCalls[previousIndex].callId,
                required:
                  known === undefined
                    ? undefined
                    : batchConflict(known, current),
                completion: previousPlan.then((previous) => {
                  predecessor.required = batchConflict(previous, current);
                  predecessor.onResolved?.();
                  return predecessor.required
                    ? running[previousIndex]
                    : undefined;
                }),
              };
              return [predecessor];
            });
          return executePrepared(item.prepared, predecessors);
        }),
      );
    }
    const delivered = running.map(async (operation, index) => {
      const result = await operation;
      const delivery = requestDeliveries.get(batchCalls[index]);
      await delivery?.settle(
        result,
        calls.get(identity(batchCalls[index]))?.completedAt ?? now(),
      );
      return delivery ? { ...result, execution: delivery.state } : result;
    });
    return Promise.race([Promise.all(delivered), fatalPromise]);
  }

  return {
    register(tool: Tool): void {
      registry.register(tool);
    },

    unregister(toolName: string): void {
      registry.unregister(toolName);
    },

    registerCategory(toolName: string, category: ToolCategory): void {
      registry.registerCategory(toolName, category);
    },

    get(toolName: string): Tool | undefined {
      return lookupTool(toolName);
    },

    getCategory(toolName: string): ToolCategory | undefined {
      const scoped = options.resolveScopedTool?.(toolName);
      if (scoped && scoped !== registry.get(toolName))
        return inferToolCategory(scoped);
      return registry.getCategory(toolName);
    },

    async getAvailableTools(input = {}): Promise<ToolDefinition[]> {
      const resolutionScope: ToolResolutionScope = {
        runId: input.runId,
        sessionId: input.sessionId,
        contextScopeId: input.contextScopeId,
        configScope: input.configScope,
      };
      const tools = await configuredToolsFor(input.agentName, resolutionScope);
      const scopedTools = options.listScopedTools?.(resolutionScope) ?? [];
      const scopedByName = new Map(
        scopedTools.map((tool) => [tool.name, tool]),
      );
      const merged: ToolDefinition[] = [];
      const seen = new Set<string>();
      for (const definition of registry.getAvailableTools({
        tools,
        isSubagent: input.isSubagent,
      })) {
        seen.add(definition.name);
        const override = scopedByName.get(definition.name);
        const tool = override ?? registry.get(definition.name);
        let nextDefinition: ToolDefinition = override
          ? {
              name: override.name,
              description: override.description,
              parameters: override.parametersJsonSchema,
              category: categoryForTool(override.name, override),
              source: override.source,
            }
          : definition;
        const admission = tool && trustedToolAdmission(tool);
        if (!input.hasExecutionTargets && admission?.localParameters) {
          nextDefinition = {
            ...nextDefinition,
            parameters: admission.localParameters,
          };
        }
        const bashBackground = admission?.bashBackground;
        merged.push(
          bashBackground
            ? {
                ...nextDefinition,
                description: bashBackground.describe(
                  canManageBackgroundShellJobs(
                    bashBackground.registry,
                    tools,
                    input.isSubagent,
                  ),
                  input.hasExecutionTargets,
                ),
              }
            : nextDefinition,
        );
      }
      for (const tool of scopedTools) {
        if (seen.has(tool.name)) continue;
        if (!isToolAvailableToAgent(tool, tools, input.isSubagent)) continue;
        seen.add(tool.name);
        merged.push({
          name: tool.name,
          description: tool.description,
          parameters: tool.parametersJsonSchema,
          category: inferToolCategory(tool),
          source: tool.source,
        });
      }
      return merged;
    },

    execute,
    executeBatch,

    cancel(callId: string): boolean {
      const call = findCall(callId);
      if (!call) {
        return false;
      }
      return cancelCall(call);
    },

    cancelAll(): void {
      concurrency.cancelAll();
      for (const call of calls.values()) {
        if (!isFinal(call.status)) {
          controllers.get(identity(call))?.abort();
          transition(call, "cancelled");
        }
      }
    },

    getStatus(callId: string): ToolCallStatus | null {
      return findCall(callId)?.status ?? null;
    },

    getPendingCalls(): ToolCall[] {
      return Array.from(calls.values()).filter((call) => !isFinal(call.status));
    },
    getRunCleanup: (runId) => runCleanup.snapshot(runId),
  };
}

import {
  PROVIDER_ERROR_KINDS,
  SAFE_UPSTREAM_REASONS,
  SAFE_PROVIDER_ERROR_CODES,
  SAFE_PROVIDER_ERROR_TYPES,
  SAFE_PROVIDER_NETWORK_CODES,
} from "ohbaby-llm";
import { defineDiagnosticEvent, diagnosticField } from "./logger.js";

const unusedSummaryReasons = [
  "aborted",
  "failed",
  "inflated",
  "stale",
  "summary-body-limit",
] as const;
export type UnusedSummaryReason = (typeof unusedSummaryReasons)[number];

export const contextSummaryUnused = defineDiagnosticEvent({
  component: "llm",
  event: "llm.context_summary.unused",
  fields: {
    // Stable diagnostic fingerprints of the request and compaction identities.
    operationId: diagnosticField.externalId("operation"),
    compactionId: diagnosticField.externalId("operation"),
    attempt: diagnosticField.integer(),
    reason: diagnosticField.stringEnum(unusedSummaryReasons),
    inputTokens: diagnosticField.optional(diagnosticField.integer()),
    outputTokens: diagnosticField.optional(diagnosticField.integer()),
    totalTokens: diagnosticField.optional(diagnosticField.integer()),
    reasoningTokens: diagnosticField.optional(diagnosticField.integer()),
    cacheReadTokens: diagnosticField.optional(diagnosticField.integer()),
    cacheWriteTokens: diagnosticField.optional(diagnosticField.integer()),
  },
  level: "warn",
});

export const diagnosticsStarted = defineDiagnosticEvent({
  component: "diagnostics",
  event: "diagnostics.started",
  fields: {
    role: diagnosticField.stringEnum(["tui", "serve", "cli"]),
  },
  level: "info",
});

export const loggerEventsDropped = defineDiagnosticEvent({
  component: "diagnostics",
  event: "logger.events_dropped",
  fields: {
    debug: diagnosticField.integer(),
    error: diagnosticField.integer(),
    info: diagnosticField.integer(),
    trace: diagnosticField.integer(),
    warn: diagnosticField.integer(),
  },
  level: "warn",
});

export const sessionTitleGenerationFailed = defineDiagnosticEvent({
  component: "session",
  event: "session.title_generation.failed",
  fields: {
    error: diagnosticField.externalError(),
  },
  level: "warn",
});

export const tokenUsageNormalization = defineDiagnosticEvent({
  component: "llm",
  event: "llm.usage.normalization",
  fields: {
    code: diagnosticField.stringEnum([
      "input-breakdown-conflict",
      "non-monotonic-cumulative-field",
      "raw-total-mismatch",
    ]),
    field: diagnosticField.optional(
      diagnosticField.stringEnum([
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
        "input_tokens",
        "output_tokens",
      ]),
    ),
    normalizedTotal: diagnosticField.optional(diagnosticField.integer()),
    protocol: diagnosticField.stringEnum([
      "anthropic",
      "openai-compatible",
      "openai-responses",
    ]),
    received: diagnosticField.optional(diagnosticField.integer()),
    retained: diagnosticField.optional(diagnosticField.integer()),
  },
  level: "debug",
});

export const serverStarted = defineDiagnosticEvent({
  component: "server",
  event: "server.started",
  fields: {
    endpoint: diagnosticField.url(),
  },
  level: "info",
});

export const serverStartFailed = defineDiagnosticEvent({
  component: "server",
  event: "server.start.failed",
  fields: {
    error: diagnosticField.externalError(),
  },
  level: "error",
});

export const serverStopped = defineDiagnosticEvent({
  component: "server",
  event: "server.stopped",
  fields: {
    reason: diagnosticField.stringEnum([
      "idle",
      "requested",
      "signal",
      "startup-failed",
    ]),
  },
  level: "info",
});

export const serverStopFailed = defineDiagnosticEvent({
  component: "server",
  event: "server.stop.failed",
  fields: {
    error: diagnosticField.externalError(),
    reason: diagnosticField.stringEnum([
      "idle",
      "requested",
      "signal",
      "startup-failed",
    ]),
  },
  level: "error",
});

export const serverPreviousRunUnclean = defineDiagnosticEvent({
  component: "server",
  event: "server.previous_run.unclean",
  fields: {
    previousPid: diagnosticField.integer(),
    previousStatus: diagnosticField.stringEnum(["running", "stopping"]),
    previousStartedAt: diagnosticField.optional(diagnosticField.integer()),
    previousUpdatedAt: diagnosticField.integer(),
  },
  level: "warn",
});

/** Counts only: raw cleanup errors can name commands and paths. */
export const serverPreviousCleanupUnconfirmed = defineDiagnosticEvent({
  component: "server",
  event: "server.previous_cleanup.unconfirmed",
  fields: {
    previousPid: diagnosticField.integer(),
    errorCount: diagnosticField.integer(),
  },
  level: "warn",
});

export const serverStateFilesCleanupFailed = defineDiagnosticEvent({
  component: "server",
  event: "server.state_files.cleanup.failed",
  fields: { error: diagnosticField.externalError() },
  level: "warn",
});

export const interactionCleanupFailure = defineDiagnosticEvent({
  component: "server",
  event: "ui.interaction.cleanup.failure",
  fields: {
    error: diagnosticField.externalError(),
    operation: diagnosticField.stringEnum([
      "disconnect",
      "shutdown",
      "deleteSession",
    ]),
  },
  level: "warn",
});

export const durationClockAnomaly = defineDiagnosticEvent({
  component: "diagnostics",
  event: "ui.duration.clock_anomaly",
  fields: { identity: diagnosticField.externalId("operation") },
  level: "warn",
});

export const sessionFilesCleanupFailed = defineDiagnosticEvent({
  component: "server",
  event: "session.files.cleanup.failed",
  fields: { error: diagnosticField.externalError() },
  level: "warn",
});

export const sessionStoragePreparationFailed = defineDiagnosticEvent({
  component: "session",
  event: "session.storage.preparation_failed",
  fields: { error: diagnosticField.externalError() },
  level: "warn",
});

const fileHistoryFields = {
  sessionId: diagnosticField.externalId("session"),
  runId: diagnosticField.externalId("operation"),
  path: diagnosticField.path(),
  error: diagnosticField.externalError(),
};

export const fileHistoryBackupFailed = defineDiagnosticEvent({
  component: "session",
  event: "session.file_history.backup_failed",
  fields: { ...fileHistoryFields, tooLarge: diagnosticField.boolean() },
  level: "warn",
});

export const fileHistoryCommitFailed = defineDiagnosticEvent({
  component: "session",
  event: "session.file_history.commit_failed",
  fields: fileHistoryFields,
  level: "warn",
});

export const fileHistoryRestoreFailed = defineDiagnosticEvent({
  component: "session",
  event: "session.file_history.restore_failed",
  fields: {
    sessionId: diagnosticField.externalId("session"),
    path: diagnosticField.optional(diagnosticField.path()),
    rollback: diagnosticField.boolean(),
    error: diagnosticField.externalError(),
  },
  level: "warn",
});

export const rewindWriterReleaseFailed = defineDiagnosticEvent({
  component: "session",
  event: "session.file_history.writer_release_failed",
  fields: {
    sessionId: diagnosticField.externalId("session"),
    error: diagnosticField.externalError(),
  },
  level: "warn",
});

export const fileHistoryCleanupFailed = defineDiagnosticEvent({
  component: "session",
  event: "session.file_history.cleanup_failed",
  fields: {
    sessionId: diagnosticField.externalId("session"),
    error: diagnosticField.externalError(),
  },
  level: "warn",
});

export const historyConfigReadFailed = defineDiagnosticEvent({
  component: "session",
  event: "session.history.config_read_failed",
  fields: { error: diagnosticField.externalError() },
  level: "warn",
});

/** Per-attempt facts only. Local IDs use stable fingerprints; upstreamId is a validated support reference. */
export const modelRequestFailed = defineDiagnosticEvent({
  component: "llm",
  event: "llm.request.failed",
  level: "warn",
  fields: {
    operationId: diagnosticField.externalId("operation"),
    runId: diagnosticField.externalId("operation"),
    entryId: diagnosticField.externalId("operation"),
    sessionId: diagnosticField.externalId("session"),
    providerId: diagnosticField.externalId("provider"),
    modelId: diagnosticField.externalId("provider"),
    step: diagnosticField.integer(),
    attempt: diagnosticField.integer(),
    kind: diagnosticField.stringEnum(PROVIDER_ERROR_KINDS),
    statusCode: diagnosticField.optional(diagnosticField.integer()),
    upstreamCode: diagnosticField.optional(
      diagnosticField.stringEnum(SAFE_PROVIDER_ERROR_CODES),
    ),
    upstreamType: diagnosticField.optional(
      diagnosticField.stringEnum(SAFE_PROVIDER_ERROR_TYPES),
    ),
    networkCode: diagnosticField.optional(
      diagnosticField.stringEnum(SAFE_PROVIDER_NETWORK_CODES),
    ),
    upstreamReason: diagnosticField.optional(
      diagnosticField.stringEnum(SAFE_UPSTREAM_REASONS),
    ),
    upstreamId: diagnosticField.optional(diagnosticField.upstreamId()),
    retryScheduled: diagnosticField.boolean(),
    retryDelayMs: diagnosticField.optional(diagnosticField.number()),
  },
});

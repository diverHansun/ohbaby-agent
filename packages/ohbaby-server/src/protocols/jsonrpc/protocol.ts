import {
  parseFilesSseEvent,
  type FilesSseEvent,
  type DaemonStartupIntent,
  type UiEvent,
} from "ohbaby-sdk";

export const DAEMON_RPC_METHODS = [
  "getSnapshot",
  "listSubagentExecutions",
  "listShellJobs",
  "getShellJobOutput",
  "readShellJobLog",
  "stopShellJob",
  "abandonShellJob",
  "listSubagentInstances",
  "stopSubagent",
  "getSubagentExecutionView",
  "getSubagentConversationView",
  "watchSubagentConversation",
  "unwatchSubagentConversation",
  "getSessionView",
  "getSessionHistory",
  "getSessionControl",
  "getPromptReceipt",
  "getSessionIndex",
  "exportSession",
  "getSelectedSessionId",
  "getPermissionSnapshot",
  "createSession",
  "selectSession",
  "initializeClient",
  "disconnectClient",
  "getContextWindowUsage",
  "listCommands",
  "submitPromptAccepted",
  "editQueuedPrompt",
  "resubmitRetainedPrompt",
  "cancelQueuedPrompt",
  "steerQueuedPrompt",
  "resendSteerInput",
  "acquirePromptEditLease",
  "renewPromptEditLease",
  "releasePromptEditLease",
  "waitForPrompt",
  "compactSession",
  "archiveSession",
  "forkSession",
  "rewindSession",
  "previewRewind",
  "checkUndoRewind",
  "undoRewind",
  "openSideChat",
  "listSideChats",
  "closeSideChat",
  "updateSessionReasoning",
  "renameSession",
  "markSessionSeen",
  "updateSessionModel",
  "selectDefaultModel",
  "selectSubagentModel",
  "getCurrentModel",
  "probeModelContextWindow",
  "connectModel",
  "setSearchApiKey",
  "setPermission",
  "executeCommand",
  "respondPermission",
  "respondInteraction",
  "abortRun",
] as const;

export type DaemonRpcMethod = (typeof DAEMON_RPC_METHODS)[number];

export type { DaemonStartupIntent };

export interface DaemonRpcRequest {
  readonly id: string;
  readonly clientId: string;
  readonly method: DaemonRpcMethod;
  readonly params: readonly unknown[];
}

export type DaemonRpcResponse =
  | {
      readonly id: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly id: string;
      readonly ok: false;
      readonly error: {
        readonly message: string;
        readonly name?: string;
        readonly code?: string;
        readonly source?: "provider" | "runtime" | "scheduler" | "validation";
        readonly retryable?: boolean;
        readonly providerId?: string;
        readonly statusCode?: number;
        readonly attempts?: number;
        readonly limit?: number;
        readonly terminalReason?: string;
        /** SESSION_MOVED: the directory that runs the session's next turn. */
        readonly targetDirectory?: string;
      };
    };

export type DaemonSseEvent =
  | FilesSseEvent
  | {
      readonly type: "hello";
      readonly sessionSettings?: boolean;
      readonly autoReview?: boolean;
      readonly heartbeatIntervalMs?: number;
      readonly runtimeEpoch?: string;
      readonly sessionRecoveryVersion?: number;
      readonly subagentConversationVersion?: number;
      readonly clientId: string;
      readonly permissionEpoch: string;
      readonly rootSessionId: string | null;
      readonly bindingGeneration: number;
      /** Another client is operating the selected session. */
      readonly sessionOccupied?: boolean;
    }
  | {
      readonly type: "ui.event";
      readonly event: UiEvent;
    }
  | {
      readonly type: "resync-required";
      readonly maxSeqNum: number;
      readonly minSeqNum: number;
    }
  | {
      readonly type: "error";
      readonly message: string;
    };

const DAEMON_RPC_METHOD_SET = new Set<string>(DAEMON_RPC_METHODS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(
  record: Record<string, unknown>,
  key: string,
  message: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(message);
  }
  return value;
}

function requireNonNegativeInteger(
  record: Record<string, unknown>,
  key: string,
  message: string,
): number {
  const value = record[key];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(message);
  }
  return value as number;
}

export function createDaemonRpcRequest(
  request: DaemonRpcRequest,
): DaemonRpcRequest {
  return {
    clientId: request.clientId,
    id: request.id,
    method: request.method,
    params: [...request.params],
  };
}

export function parseDaemonRpcRequest(value: unknown): DaemonRpcRequest {
  if (!isRecord(value)) {
    throw new TypeError("Daemon rpc request must be an object");
  }

  const id = requireString(value, "id", "Daemon rpc request id is required");
  const clientId = requireString(
    value,
    "clientId",
    "Daemon rpc clientId is required",
  );
  const method = requireString(
    value,
    "method",
    "Daemon rpc method is required",
  );
  if (!DAEMON_RPC_METHOD_SET.has(method)) {
    throw new TypeError(`Unsupported daemon rpc method: ${method}`);
  }

  const params = value.params;
  if (!Array.isArray(params)) {
    throw new TypeError("Daemon rpc params must be an array");
  }
  if (
    method === "abortRun" &&
    (typeof params[0] !== "string" || params[0].trim().length === 0)
  ) {
    throw new TypeError("abortRun requires a non-empty runId");
  }

  return {
    clientId,
    id,
    method: method as DaemonRpcMethod,
    params,
  };
}

export function createDaemonRpcSuccess(
  id: string,
  result: unknown,
): DaemonRpcResponse {
  return {
    id,
    ok: true,
    result,
  };
}

export function createDaemonRpcFailure(
  id: string,
  error: unknown,
): DaemonRpcResponse {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : undefined;
  const detail = isRecord(error) ? error : {};
  const source =
    detail.source === "provider" ||
    detail.source === "runtime" ||
    detail.source === "scheduler" ||
    detail.source === "validation"
      ? detail.source
      : undefined;
  return {
    error: {
      message,
      ...(name ? { name } : {}),
      ...(typeof detail.code === "string" ? { code: detail.code } : {}),
      ...(source === undefined ? {} : { source }),
      ...(typeof detail.retryable === "boolean"
        ? { retryable: detail.retryable }
        : {}),
      ...(typeof detail.providerId === "string"
        ? { providerId: detail.providerId }
        : {}),
      ...(typeof detail.statusCode === "number"
        ? { statusCode: detail.statusCode }
        : {}),
      ...(typeof detail.attempts === "number"
        ? { attempts: detail.attempts }
        : {}),
      ...(typeof detail.limit === "number" ? { limit: detail.limit } : {}),
      ...(typeof detail.terminalReason === "string"
        ? { terminalReason: detail.terminalReason }
        : {}),
      ...(typeof detail.targetDirectory === "string"
        ? { targetDirectory: detail.targetDirectory }
        : {}),
    },
    id,
    ok: false,
  };
}

export function parseDaemonSseEvent(value: unknown): DaemonSseEvent {
  if (!isRecord(value)) {
    throw new TypeError("Daemon SSE event must be an object");
  }

  const type = requireString(
    value,
    "type",
    "Daemon SSE event type is required",
  );
  switch (type) {
    case "files.scope-changed":
    case "files.changed": {
      const event = parseFilesSseEvent(value);
      if (!event) throw new TypeError("Invalid daemon Files event");
      return event;
    }
    case "hello":
      if (
        value.rootSessionId !== null &&
        typeof value.rootSessionId !== "string"
      )
        throw new TypeError("Daemon SSE hello rootSessionId is required");
      return {
        ...(typeof value.runtimeEpoch === "string"
          ? { runtimeEpoch: value.runtimeEpoch }
          : {}),
        ...(value.autoReview === true ? { autoReview: true } : {}),
        ...(value.sessionOccupied === true ? { sessionOccupied: true } : {}),
        ...(value.sessionSettings === true ? { sessionSettings: true } : {}),
        ...(typeof value.sessionRecoveryVersion === "number"
          ? { sessionRecoveryVersion: value.sessionRecoveryVersion }
          : {}),
        permissionEpoch: requireString(
          value,
          "permissionEpoch",
          "Daemon SSE hello permissionEpoch is required",
        ),
        rootSessionId: value.rootSessionId,
        bindingGeneration: requireNonNegativeInteger(
          value,
          "bindingGeneration",
          "Daemon SSE hello bindingGeneration is required",
        ),
        clientId: requireString(
          value,
          "clientId",
          "Daemon SSE hello clientId is required",
        ),
        type,
      };
    case "ui.event": {
      const event = value.event;
      if (!isRecord(event) || typeof event.type !== "string") {
        throw new TypeError("Daemon SSE ui.event payload is required");
      }
      return {
        // SAFETY: the same-version daemon wrote it; `type` was checked above.
        event: event as unknown as UiEvent,
        type,
      };
    }
    case "resync-required":
      return {
        maxSeqNum: requireNonNegativeInteger(
          value,
          "maxSeqNum",
          "Daemon SSE resync maxSeqNum is required",
        ),
        minSeqNum: requireNonNegativeInteger(
          value,
          "minSeqNum",
          "Daemon SSE resync minSeqNum is required",
        ),
        type,
      };
    case "error":
      return {
        message: requireString(
          value,
          "message",
          "Daemon SSE error message is required",
        ),
        type,
      };
    default:
      throw new TypeError(`Unsupported daemon SSE event type: ${type}`);
  }
}

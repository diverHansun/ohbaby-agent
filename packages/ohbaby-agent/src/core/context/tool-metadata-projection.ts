import { isStructuredContentText } from "../../utils/structured-content.js";
import { BASH_OUTPUT_MAX_UNITS } from "../../shell-jobs/foreground-output.js";
import {
  outputFileNotice,
  legacyOutputFileNotice,
  type OutputFileSnapshot,
} from "../../utils/capped-output-file.js";
import {
  TOOL_OUTPUT_MAX_BYTES,
  sliceHeadSafe,
  truncateHeadTailSafe,
} from "../../utils/truncate.js";

type ToolMetadata = Record<string, unknown>;

const SHELL_JOB_FACT_FIELDS = [
  "remoteWorkspace",
  "remoteDelivery",
  "jobId",
  "mode",
  "promotedAt",
  "timeoutMs",
  "deadline",
  "status",
  "stopReason",
  "cleanup",
  "truncated",
  "exitCode",
  "signal",
  "outputBytes",
  "startedAt",
  "endedAt",
  "settledAt",
  "resultReadyAt",
  "outputComplete",
  "outputCheckpointAt",
  "tailAvailable",
  "trackingReleasedAt",
] as const;

/**
 * Enough for the model to pick its next output/stop call. Commands, timestamps
 * and output counters stay in stored metadata instead of repeating on every page.
 */
const TASK_LIST_JOB_FIELDS = [
  "remoteWorkspace",
  "remoteDelivery",
  "jobId",
  "mode",
  "status",
  "stopReason",
  "cleanup",
  "exitCode",
] as const;

function hasOwnMetadataValue(metadata: ToolMetadata, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(metadata, key);
}

function copyMetadataFields(
  metadata: ToolMetadata,
  fields: readonly string[],
): ToolMetadata {
  const projected: ToolMetadata = {};
  for (const field of fields) {
    if (hasOwnMetadataValue(metadata, field) && metadata[field] !== undefined) {
      projected[field] = metadata[field];
    }
  }
  return projected;
}

function nestedMetadata(
  metadata: ToolMetadata,
  key: string,
): ToolMetadata | undefined {
  const value = metadata[key];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as ToolMetadata;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function mcpSelectionMetadata(metadata: ToolMetadata): ToolMetadata {
  const selection = nestedMetadata(metadata, "mcpSelection");
  if (selection === undefined) {
    return {};
  }
  const candidates = Array.isArray(selection.candidates)
    ? selection.candidates.flatMap((candidate) => {
        if (
          typeof candidate !== "object" ||
          candidate === null ||
          Array.isArray(candidate)
        ) {
          return [];
        }
        const value = candidate as ToolMetadata;
        return typeof value.name === "string" &&
          typeof value.score === "number" &&
          Number.isFinite(value.score)
          ? [{ name: value.name, score: value.score }]
          : [];
      })
    : [];
  return {
    mcpSelection: {
      alreadyLoaded: stringArray(selection.alreadyLoaded),
      candidates,
      limitReached: stringArray(selection.limitReached),
      loaded: stringArray(selection.loaded),
      unknown: stringArray(selection.unknown),
    },
  };
}

export function projectToolMetadataForModel(
  tool: string,
  metadata?: ToolMetadata,
  content?: string,
): ToolMetadata {
  if (metadata === undefined) {
    return {};
  }

  if (metadata.source === "mcp") {
    const fields = copyMetadataFields(metadata, [
      "server",
      "tool",
      "isError",
      "contentTypes",
      "structuredContent",
    ]);
    if (content !== undefined && fields.structuredContent !== undefined) {
      let body = content;
      if (fields.isError === true) {
        try {
          const parsed = JSON.parse(content) as {
            error?: { message?: unknown };
          } | null;
          if (typeof parsed?.error?.message === "string")
            body = parsed.error.message;
        } catch {
          /* Some older errors store only the message. */
        }
        if (
          typeof fields.server === "string" &&
          typeof fields.tool === "string"
        ) {
          // Legacy McpToolExecutionError wraps the server's original text.
          const prefix = `MCP tool "${fields.server}.${fields.tool}" execution failed: `;
          if (body.startsWith(prefix)) body = body.slice(prefix.length);
        }
      }
      const serialized = JSON.stringify(fields.structuredContent);
      if (
        typeof serialized !== "string" ||
        isStructuredContentText(body, serialized)
      )
        delete fields.structuredContent;
    }
    return fields;
  }

  switch (tool) {
    case "select_tools":
      return mcpSelectionMetadata(metadata);
    case "bash":
    case "task_output":
    case "task_kill":
      return copyMetadataFields(metadata, SHELL_JOB_FACT_FIELDS);
    case "task": {
      if (metadata.taskAction === "list") {
        return {
          ...copyMetadataFields(metadata, [
            "taskAction",
            "hasMore",
            "nextCursor",
            "filteredCount",
            "pendingStartCount",
          ]),
          jobs: Array.isArray(metadata.jobs)
            ? metadata.jobs
                .slice(0, 100)
                .flatMap((job) =>
                  typeof job === "object" && job !== null && !Array.isArray(job)
                    ? [
                        copyMetadataFields(
                          job as ToolMetadata,
                          TASK_LIST_JOB_FIELDS,
                        ),
                      ]
                    : [],
                )
            : [],
        };
      }
      if (metadata.taskAction !== "output" && metadata.taskAction !== "stop") {
        return {};
      }
      return copyMetadataFields(metadata, [
        ...SHELL_JOB_FACT_FIELDS,
        "taskAction",
        "stopResult",
        "waitReason",
      ]);
    }
    case "view_image":
      return copyMetadataFields(metadata, ["workspace"]);
    case "read":
      return copyMetadataFields(metadata, [
        "workspace",
        "path",
        "mtimeMs",
        "hasMore",
        "nextOffset",
        "nextCursor",
        "lineCount",
      ]);
    case "write":
      return copyMetadataFields(metadata, [
        "workspace",
        "path",
        "mtimeMs",
        "created",
        "dryRun",
      ]);
    case "edit":
      return copyMetadataFields(metadata, [
        "workspace",
        "path",
        "mtimeMs",
        "replacementCount",
        "dryRun",
      ]);
    case "glob":
      return copyMetadataFields(metadata, [
        "workspace",
        "count",
        "truncated",
        "scanComplete",
        "displayLimited",
        "stopReason",
      ]);
    case "list":
      return copyMetadataFields(metadata, [
        "workspace",
        "count",
        "truncated",
        "skippedBinaryFiles",
        "skippedLargeFiles",
      ]);
    case "grep":
      return copyMetadataFields(metadata, [
        "workspace",
        "count",
        "truncated",
        "scanComplete",
        "displayLimited",
        "stopReason",
        "processExited",
      ]);
    case "web_search":
    case "web_fetch":
      return copyMetadataFields(metadata, [
        "count",
        "successCount",
        "failedCount",
        "truncated",
      ]);
    case "agent": {
      const subagent = nestedMetadata(metadata, "subagent");
      if (subagent)
        return {
          ...projectToolMetadataForModel("subagent_run", metadata),
          ...copyMetadataFields(subagent, [
            "action",
            "started",
            "accepted",
            "inputId",
            "agentId",
            "executionId",
            "mode",
            "reason",
          ]),
        };
      if (nestedMetadata(metadata, "subagentStatus"))
        return projectToolMetadataForModel("subagent_status", metadata);
      // Monitor already budgets its complete model-visible JSON, including cursors.
      if (nestedMetadata(metadata, "agentMonitor")) return {};
      const control =
        nestedMetadata(metadata, "subagentStop") ??
        nestedMetadata(metadata, "subagentClose");
      return control
        ? {
            ...copyMetadataFields(control, [
              "subagentId",
              "stopped",
              "previousStatus",
              "cleanup",
              "reason",
            ]),
            unprocessedMessages: Array.isArray(control.unprocessedMessages)
              ? control.unprocessedMessages.map((message) =>
                  typeof message === "object" && message !== null
                    ? copyMetadataFields(message as ToolMetadata, [
                        "inputId",
                        "reason",
                      ])
                    : {},
                )
              : [],
          }
        : {};
    }
    case "subagent_run": {
      const subagent = nestedMetadata(metadata, "subagent");
      const execution = subagent && nestedMetadata(subagent, "execution");
      if (execution)
        return {
          ...copyMetadataFields(nestedMetadata(subagent, "item") ?? {}, [
            "subagentId",
            "sessionId",
            "contextScopeId",
            "role",
            "name",
            "description",
          ]),
          ...copyMetadataFields(execution, [
            "executionId",
            "subagentId",
            "childSessionId",
            "childScopeId",
            "childRunId",
            "mode",
            "status",
            "reason",
            "resultStored",
            "sizeBytes",
          ]),
          ...copyMetadataFields(subagent, ["success", "paused"]),
        };
      const item =
        subagent === undefined ? undefined : nestedMetadata(subagent, "item");
      const paused = subagent?.paused === true;
      const queued =
        subagent?.success === undefined &&
        Array.isArray(item?.pendingQueue) &&
        item.pendingQueue.length > 0;
      return subagent === undefined || item === undefined
        ? {}
        : {
            ...copyMetadataFields(item, [
              "subagentId",
              "sessionId",
              "contextScopeId",
              "role",
              "name",
              "description",
            ]),
            ...(paused
              ? { status: "paused", paused: true }
              : queued
                ? { status: "queued" }
                : copyMetadataFields(item, ["status", "error"])),
            ...copyMetadataFields(subagent, ["success"]),
          };
    }
    case "subagent_status": {
      const status = nestedMetadata(metadata, "subagentStatus");
      return status
        ? {
            items: Array.isArray(status.items)
              ? status.items.map((item) =>
                  typeof item === "object" && item !== null
                    ? copyMetadataFields(item as ToolMetadata, [
                        "subagentId",
                        "sessionId",
                        "contextScopeId",
                        "role",
                        "status",
                        "currentRunId",
                        "lastRunId",
                        "pendingInputs",
                      ])
                    : {},
                )
              : [],
            ...(Array.isArray(status.executions)
              ? {
                  executions: status.executions.map((execution) =>
                    typeof execution === "object" && execution !== null
                      ? copyMetadataFields(execution as ToolMetadata, [
                          "executionId",
                          "subagentId",
                          "childRunId",
                          "status",
                          "reason",
                          "resultStored",
                          "sizeBytes",
                        ])
                      : {},
                  ),
                }
              : {}),
          }
        : {};
    }
    case "subagent_close": {
      const close = nestedMetadata(metadata, "subagentClose");
      const item =
        close === undefined ? undefined : nestedMetadata(close, "item");
      return item === undefined
        ? copyMetadataFields(metadata, ["error"])
        : {
            ...copyMetadataFields(close ?? {}, ["previousStatus", "reason"]),
            ...copyMetadataFields(item, [
              "subagentId",
              "sessionId",
              "contextScopeId",
              "role",
              "name",
              "description",
              "status",
            ]),
          };
    }
    default:
      return {};
  }
}

function toolMetadataBlock(metadata: ToolMetadata): string | undefined {
  if (Object.keys(metadata).length === 0) {
    return undefined;
  }
  return `<tool_metadata>\n${JSON.stringify(metadata)}\n</tool_metadata>`;
}

const USER_ABORT_ERROR = "Tool execution aborted by user";

function bashModelFooter(
  metadata: ToolMetadata,
  block: string | undefined,
  abortedError?: typeof USER_ABORT_ERROR,
): string {
  const lines: string[] = [];
  if (typeof metadata.exitCode === "number" && metadata.exitCode !== 0)
    lines.push(`Exit code: ${String(metadata.exitCode)}`);
  if (typeof metadata.signal === "string")
    lines.push(`Signal: ${sliceHeadSafe(metadata.signal, 128)}`);
  if (metadata.status === "timed_out") lines.push("Command timed out.");
  if (abortedError) lines.push(abortedError);
  else if (metadata.status === "cancelled")
    lines.push("Command was cancelled.");
  if (
    metadata.cleanup === "unconfirmed" &&
    metadata.stopReason !== "capacity-limit" &&
    metadata.stopReason !== "internal-error"
  )
    lines.push("Process cleanup unconfirmed.");
  return [lines.join("\n"), block].filter(Boolean).join("\n\n");
}

function fitsBashBudget(text: string): boolean {
  return (
    text.length <= BASH_OUTPUT_MAX_UNITS &&
    Buffer.byteLength(text) <= TOOL_OUTPUT_MAX_BYTES
  );
}

/** A truncated preview must fit even if delivery is subsequently aborted. */
export function prepareForegroundBashOutput(input: {
  text: string;
  omittedUnits: number;
  prefix: string;
  metadata: ToolMetadata;
  file: OutputFileSnapshot;
}): { output: string; truncated: boolean } {
  const { text, omittedUnits, prefix, metadata, file } = input;
  const footerFor = (
    truncated: boolean,
    abortedError?: typeof USER_ABORT_ERROR,
  ): string =>
    bashModelFooter(
      metadata,
      toolMetadataBlock(
        projectToolMetadataForModel("bash", { ...metadata, truncated }),
      ),
      abortedError,
    );
  const body = [prefix, text].filter(Boolean).join("\n\n");
  if (
    !omittedUnits &&
    fitsBashBudget([body, footerFor(false)].filter(Boolean).join("\n\n"))
  )
    return { output: body, truncated: false };
  const notice = outputFileNotice(file);
  const reserved =
    (prefix ? prefix + "\n\n" : "") +
    "\n\n" +
    notice +
    "\n\n" +
    footerFor(true, USER_ABORT_ERROR);
  const preview = truncateHeadTailSafe(
    text,
    {
      maxUnits: BASH_OUTPUT_MAX_UNITS - reserved.length,
      maxBytes: TOOL_OUTPUT_MAX_BYTES - Buffer.byteLength(reserved),
    },
    {
      marker: (removed) =>
        `\n... [results truncated: ${String(omittedUnits + removed)} UTF-16 units omitted] ...\n`,
    },
  );
  return {
    output: [prefix, preview.text, notice].filter(Boolean).join("\n\n"),
    truncated: true,
  };
}

interface ModelToolResult {
  readonly content: string;
  readonly abortedError?: typeof USER_ABORT_ERROR;
  readonly metadata?: ToolMetadata;
  readonly tool: string;
}

// Only clip decoded message text. Cutting the serialized JSON can split an
// escape sequence or a string, and the old receipt is inside that string.
function replayErrorBody(
  content: string,
  notices: readonly string[],
  maxBytes: number,
  requireReceipt: boolean,
): string | undefined {
  if (!content.startsWith("{")) return undefined;
  let envelope: {
    status?: unknown;
    error?: { type?: unknown; message?: unknown };
  } | null;
  try {
    envelope = JSON.parse(content) as typeof envelope;
  } catch {
    return undefined;
  }
  if (
    envelope?.status !== "error" ||
    typeof envelope.error?.message !== "string"
  )
    return undefined;
  const original = envelope.error.message;
  const previous = notices.find((notice) => original.endsWith("\n\n" + notice));
  if (requireReceipt && !previous) return undefined;
  if ((!notices.length || previous) && Buffer.byteLength(content) <= maxBytes)
    return content;

  const text = previous ? original.slice(0, -(2 + previous.length)) : original;
  const suffix = notices.length ? "\n\n" + notices[0] : "";
  let error = { ...envelope.error, message: suffix };
  let result = { ...envelope, error };
  let overhead = Buffer.byteLength(JSON.stringify(result));
  if (overhead > maxBytes) {
    // Historical output or details can themselves exceed the entire preview.
    error = { type: envelope.error.type, message: suffix };
    result = { status: "error", error };
    if (Buffer.byteLength(JSON.stringify(result)) > maxBytes) delete error.type;
    overhead = Buffer.byteLength(JSON.stringify(result));
  }
  let budget = maxBytes - overhead;
  for (;;) {
    error.message =
      truncateHeadTailSafe(text, { maxUnits: Infinity, maxBytes: budget })
        .text + suffix;
    const json = JSON.stringify(result);
    if (Buffer.byteLength(json) <= maxBytes) return json;
    // JSON escaping of quotes and control characters also counts in the budget.
    budget = Math.floor(budget / 2);
  }
}

/** Compose exactly what chat and summary read, including JSON escaping and tags. */
export function formatToolResultContentForModel(
  input: ModelToolResult,
  options: { readonly applyLimit?: boolean } = {},
): string {
  const projected = projectToolMetadataForModel(
    input.tool,
    input.metadata,
    input.content,
  );
  const bash =
    input.tool === "bash" && input.metadata?.mode === "foreground"
      ? input.metadata
      : undefined;
  const footerFor = (block: string | undefined): string =>
    bash
      ? bashModelFooter(bash, block, input.abortedError)
      : [input.abortedError, block].filter(Boolean).join("\n\n");
  const footer = footerFor(toolMetadataBlock(projected));
  const full = [input.content, footer].filter(Boolean).join("\n\n");
  const maxUnits = bash ? BASH_OUTPUT_MAX_UNITS : Infinity;
  if (
    options.applyLimit === false ||
    (full.length <= maxUnits &&
      Buffer.byteLength(full) <= TOOL_OUTPUT_MAX_BYTES)
  )
    return full;

  const file = recordedOutputFile(input.metadata?.outputFile);
  const notices = file
    ? knownModelOutputFileNotices(
        file,
        Math.min(32 * 1024 - 256, maxUnits - 512),
      )
    : [];
  const fileNotice = notices[0];
  // A foreground command may itself print JSON. Only treat it as an error
  // receipt if its message ends in the recorded notice.
  const statusFooter = footerFor(undefined);
  const statusSuffix = statusFooter ? "\n\n" + statusFooter : "";
  const bodyLimit = Math.min(32 * 1024, maxUnits - statusSuffix.length - 2);
  const errorBody = replayErrorBody(
    input.content,
    notices,
    bodyLimit,
    Boolean(bash),
  );
  if (errorBody !== undefined) {
    const reserved = errorBody + statusSuffix + "\n\n";
    const block = boundedMetadataBlock(
      projected,
      Math.min(
        TOOL_OUTPUT_MAX_BYTES - Buffer.byteLength(reserved),
        maxUnits - reserved.length,
      ),
    );
    return [errorBody, footerFor(block)].filter(Boolean).join("\n\n");
  }
  const log = fileNotice;
  const logSuffix = log ? "\n\n" + log : "";
  const oldFooter = notices.find((notice) =>
    input.content.endsWith("\n\n" + notice),
  );
  const body = oldFooter
    ? input.content.slice(0, -(2 + oldFooter.length))
    : input.content;
  // Keep scalar cursors and IDs even when a legacy list or structured value is large.
  const reserved = logSuffix + "\n\n" + footerFor(undefined) + "\n\n";
  const block = boundedMetadataBlock(
    projected,
    Math.min(
      32 * 1024,
      maxUnits - reserved.length,
      TOOL_OUTPUT_MAX_BYTES - Buffer.byteLength(reserved),
    ),
  );
  const suffix = [log, footerFor(block)]
    .filter((part): part is string => !!part)
    .map((part) => "\n\n" + part)
    .join("");
  return (
    truncateHeadTailSafe(body, {
      maxUnits: maxUnits - suffix.length,
      maxBytes: TOOL_OUTPUT_MAX_BYTES - Buffer.byteLength(suffix),
    }).text + suffix
  );
}

function boundedMetadataBlock(
  metadata: ToolMetadata,
  maxBytes: number,
): string | undefined {
  const full = toolMetadataBlock(metadata);
  if (!full || Buffer.byteLength(full) <= maxBytes) return full;
  const entries = Object.entries(metadata)
    .flatMap(([key, value]) => {
      const encoded = JSON.stringify(value);
      return typeof encoded === "string"
        ? [{ key, value, encoded, bytes: Buffer.byteLength(encoded) }]
        : [];
    })
    .sort((a, b) => a.bytes - b.bytes);
  const bounded: ToolMetadata = {};
  for (const { key, value, encoded, bytes } of entries) {
    const remaining =
      maxBytes -
      Buffer.byteLength(
        toolMetadataBlock(bounded) ?? "<tool_metadata>\n{}\n</tool_metadata>",
      ) -
      Buffer.byteLength(JSON.stringify(key)) -
      4;
    if (bytes <= remaining) {
      bounded[key] = value;
    } else if (remaining >= 256) {
      // A UTF-8 byte can expand to six ASCII bytes when escaped inside JSON.
      bounded[key] = truncateHeadTailSafe(
        typeof value === "string" ? value : encoded,
        {
          maxUnits: Infinity,
          maxBytes: Math.floor(remaining / 6),
        },
      ).text;
    }
  }
  return toolMetadataBlock(bounded);
}

export function recordedOutputFile(
  value: unknown,
): OutputFileSnapshot | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const file = value as ToolMetadata;
  if (file.status === "unavailable") return { status: "unavailable" };
  if (
    typeof file.path !== "string" ||
    !file.path.trim() ||
    file.path.includes("\0")
  )
    return undefined;
  const details = {
    path: file.path,
    sizeBytes: typeof file.sizeBytes === "number" ? file.sizeBytes : 0,
  };
  if (file.status === "partial")
    return {
      ...details,
      status: "partial",
      reason:
        file.reason === "size-limit" || file.reason === "source-truncated"
          ? file.reason
          : "stdio-incomplete",
    };
  if (file.status === "full" || file.status === "in-progress")
    return { ...details, status: file.status };
  return undefined;
}

export function modelOutputFileNotice(
  file: OutputFileSnapshot,
  maxBytes = 32 * 1024 - 256,
): string {
  return boundedNotice(outputFileNotice(file), maxBytes);
}

export function knownModelOutputFileNotices(
  file: OutputFileSnapshot,
  maxBytes = 32 * 1024 - 256,
): string[] {
  return [
    ...new Set([
      modelOutputFileNotice(file, maxBytes),
      boundedNotice(legacyOutputFileNotice(file), maxBytes),
    ]),
  ];
}

function boundedNotice(notice: string, maxBytes: number): string {
  return Buffer.byteLength(JSON.stringify(notice)) <= maxBytes
    ? notice
    : "The recorded output path is too long to display.";
}

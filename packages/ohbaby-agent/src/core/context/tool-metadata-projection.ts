import { BASH_OUTPUT_MAX_UNITS } from "../../shell-jobs/foreground-output.js";
import {
  outputFileNotice,
  type OutputFileSnapshot,
} from "../../utils/capped-output-file.js";
import {
  TOOL_OUTPUT_MAX_BYTES,
  truncateHeadTailSafe,
} from "../../utils/truncate.js";

type ToolMetadata = Record<string, unknown>;

const SHELL_JOB_FACT_FIELDS = [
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
): ToolMetadata {
  if (metadata === undefined) {
    return {};
  }

  if (metadata.source === "mcp") {
    return copyMetadataFields(metadata, [
      "server",
      "tool",
      "isError",
      "contentTypes",
      "structuredContent",
    ]);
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
    case "read":
      return copyMetadataFields(metadata, [
        "path",
        "mtimeMs",
        "hasMore",
        "nextOffset",
        "nextCursor",
        "lineCount",
      ]);
    case "write":
      return copyMetadataFields(metadata, [
        "path",
        "mtimeMs",
        "created",
        "dryRun",
      ]);
    case "edit":
      return copyMetadataFields(metadata, [
        "path",
        "mtimeMs",
        "replacementCount",
        "dryRun",
      ]);
    case "glob":
      return copyMetadataFields(metadata, [
        "count",
        "truncated",
        "scanComplete",
        "displayLimited",
        "stopReason",
      ]);
    case "list":
      return copyMetadataFields(metadata, [
        "count",
        "truncated",
        "skippedBinaryFiles",
        "skippedLargeFiles",
      ]);
    case "grep":
      return copyMetadataFields(metadata, [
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
    lines.push(`Signal: ${metadata.signal}`);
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

export function formatToolResultContentForModel(input: {
  readonly content: string;
  readonly abortedError?: typeof USER_ABORT_ERROR;
  readonly metadata?: ToolMetadata;
  readonly tool: string;
}): string {
  const block = toolMetadataBlock(
    projectToolMetadataForModel(input.tool, input.metadata),
  );
  if (input.tool === "bash" && input.metadata?.mode === "foreground") {
    const footer = bashModelFooter(input.metadata, block, input.abortedError);
    const full = [input.content, footer].filter(Boolean).join("\n\n");
    if (fitsBashBudget(full)) return full;
    // Older histories and previously untruncated results may still need fitting.
    const log = replayBashLogNotice(
      nestedMetadata(input.metadata, "outputFile"),
    );
    const logSuffix = log ? "\n\n" + log : "";
    const body =
      logSuffix && input.content.endsWith(logSuffix)
        ? input.content.slice(0, -logSuffix.length)
        : input.content;
    const suffix = logSuffix + "\n\n" + footer;
    return (
      truncateHeadTailSafe(body, {
        maxUnits: BASH_OUTPUT_MAX_UNITS - suffix.length,
        maxBytes: TOOL_OUTPUT_MAX_BYTES - Buffer.byteLength(suffix),
      }).text + suffix
    );
  }
  return [input.content, input.abortedError, block]
    .filter(Boolean)
    .join("\n\n");
}

function replayBashLogNotice(
  file: ToolMetadata | undefined,
): string | undefined {
  if (file?.status === "unavailable")
    return outputFileNotice({ status: "unavailable" });
  if (typeof file?.path !== "string") return undefined;
  const details = {
    path: file.path,
    sizeBytes: typeof file.sizeBytes === "number" ? file.sizeBytes : 0,
  };
  return outputFileNotice(
    file.status === "partial"
      ? {
          ...details,
          status: "partial",
          reason:
            file.reason === "size-limit" ? "size-limit" : "stdio-incomplete",
        }
      : {
          ...details,
          status: file.status === "in-progress" ? "in-progress" : "full",
        },
  );
}

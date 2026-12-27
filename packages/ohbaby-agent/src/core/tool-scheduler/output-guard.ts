import {
  SPILL_EXEMPT_DISPLAY_NOTICE,
  SPILL_EXEMPT_GUARD_NOTICE,
  type OutputFileSnapshot,
} from "../../utils/capped-output-file.js";
import {
  formatToolResultContentForModel,
  modelOutputFileNotice,
  knownModelOutputFileNotices,
  recordedOutputFile,
} from "../context/tool-metadata-projection.js";
import { writeToolOutput } from "../../services/session-storage.js";
import {
  TOOL_OUTPUT_MAX_BYTES,
  truncateHeadTailSafe,
} from "../../utils/truncate.js";
import { toolResultBaseContent } from "./result-content.js";
import type { ToolCallResult, ToolExecutionEnvironment } from "./types.js";

const PREVIEW_MAX_BYTES = 32 * 1024;

export async function guardToolOutput(
  tool: string,
  result: ToolCallResult,
  environment?: ToolExecutionEnvironment,
  options: { readonly spillExempt?: boolean } = {},
): Promise<ToolCallResult> {
  let body: string;
  try {
    body = toolResultBaseContent(result);
  } catch (error) {
    // Arbitrary thrown objects can have circular or non-JSON details.
    if (!result.error) throw error;
    result = {
      ...result,
      error: { type: result.error.type, message: result.error.message },
    };
    body = toolResultBaseContent(result);
  }
  const full = formatToolResultContentForModel(
    {
      tool,
      content: body,
      metadata: result.metadata,
    },
    { applyLimit: false },
  );
  if (Buffer.byteLength(full) <= TOOL_OUTPUT_MAX_BYTES) return result;

  const previous = recordedOutputFile(result.metadata?.outputFile);
  const existing =
    previous && previous.status !== "unavailable" ? previous : undefined;
  // glob/list distinguish a bounded display from their scan or entry limit.
  const sourceTruncated =
    (result.metadata?.displayLimited ?? result.metadata?.truncated) === true;
  const original = result.error?.message ?? body;
  const notices =
    previous && (existing || sourceTruncated)
      ? knownModelOutputFileNotices(previous)
      : [];
  // Thrown errors can carry the clipped display text without its metadata.
  if (
    options.spillExempt &&
    (result.error || result.metadata?.displayLimited === true)
  )
    notices.push(SPILL_EXEMPT_DISPLAY_NOTICE);
  const previousNotice = notices
    .map((notice) => "\n\n" + notice)
    .find((notice) => original.endsWith(notice));
  const text = previousNotice
    ? original.slice(0, -previousNotice.length)
    : original;

  let file: OutputFileSnapshot | undefined = existing;
  if (!file && !options.spillExempt) {
    // Keep the original error envelope and model-only metadata in the saved copy.
    const cleanedBody = result.error
      ? toolResultBaseContent({
          ...result,
          error: { ...result.error, message: text },
        })
      : text;
    const saved = await writeToolOutput({
      callId: result.callId,
      environment,
      text: text === original ? full : cleanedBody + full.slice(body.length),
    }).catch(() => ({ status: "unavailable" as const }));
    file =
      sourceTruncated && saved.status === "full"
        ? { ...saved, status: "partial", reason: "source-truncated" }
        : saved;
  }
  const suffix =
    "\n\n" + (file ? modelOutputFileNotice(file) : SPILL_EXEMPT_GUARD_NOTICE);
  const metadata = file
    ? { ...result.metadata, outputFile: file }
    : result.metadata;
  let maxBytes = PREVIEW_MAX_BYTES - Buffer.byteLength(suffix);
  for (;;) {
    const preview =
      truncateHeadTailSafe(text, {
        maxUnits: Infinity,
        maxBytes,
      }).text + suffix;
    if (!result.error) return { ...result, output: preview, metadata };
    const bounded = {
      ...result,
      // A failed write can carry its only verification receipt in output.
      output:
        result.output === undefined
          ? undefined
          : truncateHeadTailSafe(result.output, {
              maxUnits: Infinity,
              maxBytes,
            }).text,
      metadata,
      error: { type: result.error.type, message: preview },
    };
    // Control characters, quotes and backslashes expand in the failure envelope.
    if (
      Buffer.byteLength(toolResultBaseContent(bounded)) <= PREVIEW_MAX_BYTES ||
      maxBytes === 0
    )
      return bounded;
    maxBytes = Math.floor(maxBytes / 2);
  }
}

export function cancelledAfterToolReturn(
  result: ToolCallResult,
): Pick<ToolCallResult, "output" | "metadata"> {
  const note =
    "The tool had already returned this result before the run was stopped.";
  const body = result.error
    ? `${result.error.type}: ${result.error.message}`
    : toolResultBaseContent(result);
  return {
    output:
      note +
      "\n\n" +
      truncateHeadTailSafe(body, {
        maxUnits: Infinity,
        maxBytes: TOOL_OUTPUT_MAX_BYTES - Buffer.byteLength(note) - 2,
      }).text,
    metadata: result.metadata,
  };
}

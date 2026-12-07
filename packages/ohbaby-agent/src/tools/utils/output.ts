import { createTwoFilesPatch } from "diff";
import { toUSVString } from "node:util";
import {
  TOOL_OUTPUT_MAX_BYTES,
  truncateIfTooLong,
} from "../../utils/truncate.js";
import type {
  ToolExecutionContext,
  ToolExecutionResult,
} from "../../core/tool-scheduler/types.js";
import { writeToolOutput } from "../../services/session-storage.js";
import { outputFileNotice } from "../../utils/capped-output-file.js";

export const SPILL_EXEMPT_DISPLAY_NOTICE =
  "Output truncated to fit the context limit; not saved to a new file because it already comes from tool-results/. Narrow your grep/glob/list target or page the file with read(file_path, offset, limit).";

const DEFAULT_OUTPUT_TOKEN_LIMIT = 8_000;

/** Persist only acquired content that the caller's existing display limit omitted. */
export async function persistDisplayedOutput(input: {
  readonly context: ToolExecutionContext;
  readonly content: string | readonly string[];
  readonly notice?: string;
  readonly metadata: (displayLimited: boolean) => Record<string, unknown>;
}): Promise<ToolExecutionResult> {
  const { content, notice = "" } = input;
  const acquired = typeof content === "string" ? content : content.join("\n");
  const render = (budget: number): string => {
    const bytes = budget - Buffer.byteLength(notice);
    const body =
      typeof content === "string"
        ? truncateIfTooLong(content, DEFAULT_OUTPUT_TOKEN_LIMIT, bytes)
        : truncateIfTooLong(content, DEFAULT_OUTPUT_TOKEN_LIMIT, bytes).join(
            "\n",
          );
    return body + notice;
  };
  const displayed = render(TOOL_OUTPUT_MAX_BYTES);
  if (
    displayed.length === acquired.length + notice.length &&
    displayed === toUSVString(acquired) + notice
  )
    return { output: displayed, metadata: input.metadata(false) };
  const outputFile = input.context.spillExempt
    ? undefined
    : await writeToolOutput({
        environment: input.context.environment,
        callId: input.context.callId,
        text: acquired + notice,
      });
  const fileNotice =
    "\n\n" +
    (outputFile ? outputFileNotice(outputFile) : SPILL_EXEMPT_DISPLAY_NOTICE);
  const remaining = TOOL_OUTPUT_MAX_BYTES - Buffer.byteLength(fileNotice);
  return {
    output:
      (Buffer.byteLength(displayed) <= remaining
        ? displayed
        : render(remaining)) + fileNotice,
    metadata: { ...input.metadata(true), ...(outputFile && { outputFile }) },
  };
}

export function renderReplacementDiff(input: {
  readonly newString: string;
  readonly oldString: string;
  readonly replacementCount: number;
}): string {
  return [
    `Replacements: ${String(input.replacementCount)}`,
    renderUnifiedDiff({
      after: input.newString,
      before: input.oldString,
    }),
  ].join("\n");
}

export function renderUnifiedDiff(input: {
  readonly after: string;
  readonly afterLabel?: string;
  readonly before: string;
  readonly beforeLabel?: string;
}): string {
  // jsdiff keeps line endings and missing-final-newline markers intact.
  const patch = createTwoFilesPatch(
    input.beforeLabel ?? "before",
    input.afterLabel ?? "after",
    input.before,
    input.after,
    undefined,
    undefined,
    { context: 3, timeout: 1000 },
  );
  if (patch === undefined)
    throw new Error("Diff calculation exceeded its time budget");
  return patch.replace(/^={3,}\n/u, "").replace(/\n$/u, "");
}

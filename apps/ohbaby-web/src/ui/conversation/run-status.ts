import type {
  UiMessage,
  UiModelActivity,
  UiPromptSubmission,
  UiRun,
  UiToolCall,
} from "ohbaby-sdk";
import { isHiddenTool } from "./message-parts.js";
import { isDelegation, toolEnded, toolSummary } from "./tool-kinds.js";

/** What a running turn is doing now, for the one row that says so. */
export type RunStatus =
  | { readonly kind: "compacting" }
  | { readonly kind: "recalling"; readonly count: number }
  | { readonly kind: "approval" }
  | { readonly kind: "subagent"; readonly id: string }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly name: string;
      readonly detail: string;
    }
  | { readonly kind: "tools"; readonly count: number }
  | { readonly kind: "retrying"; readonly retry: number }
  | { readonly kind: "replying" }
  | { readonly kind: "thinking" };

/**
 * Reads the status from the run's latest step. Undefined until the run has
 * asked the model for something: a run alone is not yet work to report.
 */
export function projectRunStatus(input: {
  readonly run: UiRun | undefined;
  readonly messages: readonly UiMessage[];
  readonly compacting?: boolean;
}): RunStatus | undefined {
  const { run } = input;
  if (input.compacting) return { kind: "compacting" };
  if (run?.status.kind !== "running" || run.outcome !== undefined)
    return undefined;
  const owned = input.messages.filter((message) => message.runId === run.id);
  const step = owned.filter((message) => message.role === "assistant").at(-1);
  const activity = waitingActivity(run);
  if (!step && !activity) return undefined;

  const retry = retryNumber(activity);
  if (retry !== undefined) return { kind: "retrying", retry };
  // A new request, or one that failed and will be retried, has said nothing yet.
  if (
    !step ||
    (activity &&
      (activity.outcome !== "running" || activity.messageId !== step.id))
  )
    return { kind: "thinking" };

  const calls = openCalls(step, owned);
  const recalls = calls.filter((call) => call.name === "history").length;
  if (recalls > 0) return { count: recalls, kind: "recalling" };
  if (calls.some((call) => call.execution?.phase === "awaiting-approval"))
    return { kind: "approval" };
  const tools = calls.filter((call) => !isHiddenTool(call.name));
  const executing = tools.filter(
    (call) => call.execution?.phase === "executing",
  );
  const current = executing.length > 0 ? executing : tools;
  if (current.length === 1) {
    const { id, input: args, name } = current[0];
    return isDelegation(current[0])
      ? { id, kind: "subagent" }
      : { detail: toolSummary(args), id, kind: "tool", name };
  }
  if (current.length > 1) return { count: current.length, kind: "tools" };
  return { kind: endsInText(step) ? "replying" : "thinking" };
}

/**
 * When the running turn began, by the rule its end line uses (`listEndedTurns`
 * in the SDK), so the row's clock runs into the turn's total.
 */
export function runStartedAt(
  run: UiRun | undefined,
  prompts: readonly UiPromptSubmission[],
): number | undefined {
  if (!run) return undefined;
  const prompt = prompts.find((item) => item.runId === run.id);
  const at = Date.parse(
    prompt ? (prompt.acceptedAt ?? prompt.createdAt) : run.startedAt,
  );
  return Number.isFinite(at) ? at : undefined;
}

/** The step's calls that have neither ended nor been cut off. */
function openCalls(
  step: UiMessage,
  owned: readonly UiMessage[],
): readonly UiToolCall[] {
  const answered = new Set(
    owned.flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "tool-result" ? [part.result.callId] : [],
      ),
    ),
  );
  return step.parts.flatMap((part) =>
    part.type === "tool-call" &&
    part.endReason === undefined &&
    !answered.has(part.call.id) &&
    !toolEnded(part.call, undefined)
      ? [part.call]
      : [],
  );
}

function waitingActivity(run: UiRun): UiModelActivity | undefined {
  const activity = run.modelActivity;
  if (activity?.purpose !== "agent-step" || activity.runId !== run.id)
    return undefined;
  // Servers without `phase` only know the open request.
  if (activity.phase === undefined)
    return activity.outcome === "running" && activity.endedAt === undefined
      ? activity
      : undefined;
  return activity;
}

/**
 * Which retry this is: a failed attempt with a retry scheduled points at the
 * next one; a request running inside a retried chain is that retry.
 */
function retryNumber(
  activity: UiModelActivity | undefined,
): number | undefined {
  if (activity?.phase !== "retrying") return undefined;
  const retry =
    activity.outcome === "running" ? activity.attempt - 1 : activity.attempt;
  return retry >= 1 ? retry : undefined;
}

/** Whether the step's latest content is the model's own text. */
function endsInText(step: UiMessage): boolean {
  const last = step.parts
    .filter(
      (part) =>
        part.metadata?.kind !== "lifecycle-interruption" &&
        part.metadata?.kind !== "context-compaction" &&
        ((part.type !== "text" && part.type !== "reasoning") ||
          part.text.trim() !== ""),
    )
    .at(-1);
  return last?.type === "text";
}

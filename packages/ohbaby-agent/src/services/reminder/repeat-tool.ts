import { escapeReminderValue } from "../../core/message/origin.js";
import type { MessageWithParts, ToolPart } from "../../core/message/types.js";
import type { ReminderBody, ReminderProvider } from "./index.js";

function humanInputId(message: MessageWithParts): string | undefined {
  const origin = message.info.runtimeInput;
  if (
    message.info.role === "user" &&
    (origin?.kind === "user-steer" || origin?.kind === "subagent-message")
  )
    return origin.inputId;
  return undefined;
}

function argumentFingerprint(input: ToolPart["state"]["input"]): string {
  return JSON.stringify(input, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, record[key]]),
    );
  });
}

function hasUnparseableArguments(part: ToolPart): boolean {
  if (part.state.status !== "error") return false;
  try {
    const result = JSON.parse(part.state.error) as {
      error?: { type?: unknown; details?: { rawArgumentsExcerpt?: unknown } };
    } | null;
    return (
      result?.error?.type === "ValidationError" &&
      typeof result.error.details?.rawArgumentsExcerpt === "string"
    );
  } catch {
    return false;
  }
}

const advice = {
  3: ". Before calling it again, state in one sentence what new information you expect the next call to give you. If it would not tell you anything the previous result did not, use the result you already have and take a different next step.",
  5: ", and it is not making progress. Pick exactly one of the following and say which before acting: (1) Run the cheapest check that could prove your current approach wrong. (2) Ask the user for the specific information or decision you need. (3) Finish with your best answer from the evidence you already have, and list what is still uncertain.",
  8: ". Stop calling tools and write your final response now. Cover what is blocking you, each approach you tried and what it showed, and what you need from the user to continue.",
} as const;

export function createRepeatToolReminderProvider(): ReminderProvider {
  return {
    type: "repeat-tool",
    kind: "event",
    audience: "both",
    collect({ runId, fullHistory, protectedInputs }): ReminderBody | undefined {
      if (!runId || protectedInputs.some((m) => humanInputId(m) !== undefined))
        return undefined;

      // A steer may have been stored before the step that actually received it.
      const humanInputs = new Set<string>();
      for (const message of fullHistory) {
        if (message.info.runId !== runId) continue;
        const id = humanInputId(message);
        if (id !== undefined) humanInputs.add(id);
      }

      let first: ToolPart | undefined;
      let fingerprint: string | undefined;
      let count = 0;
      history: for (let i = fullHistory.length - 1; i >= 0; i--) {
        const { info, parts } = fullHistory[i];
        if (info.role !== "assistant" || info.runId !== runId) continue;
        if (info.finish !== "error") {
          for (let j = parts.length - 1; j >= 0; j--) {
            const part = parts[j];
            if (part.type !== "tool") continue;
            // Malformed arguments are stored as {}; they cannot match a valid call.
            if (hasUnparseableArguments(part)) break history;
            if (first && first.tool !== part.tool) break history;
            const current = argumentFingerprint(part.state.input);
            if (fingerprint !== undefined && fingerprint !== current)
              break history;
            fingerprint = current;
            first = part;
            count++;
          }
        }
        if (
          info.modelRequests?.some((request) =>
            request.inputIds?.some((id) => humanInputs.has(id)),
          )
        )
          break;
      }
      if (!first || count < 3) return undefined;
      const tier = count >= 8 ? 8 : count >= 5 ? 5 : 3;
      return {
        key: `${runId}:${first.id}:${String(tier)}`,
        text: `You have called \`${escapeReminderValue(first.tool)}\` with the same arguments ${String(count)} times in a row${advice[tier]}`,
      };
    },
  };
}

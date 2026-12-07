import { isActivePart } from "../../core/context/filters.js";
import { isSummaryMessage } from "../../core/context/summary.js";
import type { MessageWithParts } from "../../core/message/index.js";
import {
  renderGoalCompactionReminder,
  renderGoalUntrustedDataTags,
} from "../../goals/injection.js";
import type { GoalSnapshot } from "../../goals/types.js";
import type { ReminderProvider } from "./index.js";

function latestCompactionId(
  history: readonly MessageWithParts[],
): string | undefined {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    for (const part of history[index].parts) {
      if (
        isActivePart(part) &&
        part.type === "text" &&
        !part.ignored &&
        part.text.trim() !== "" &&
        part.metadata?.kind === "context-summary" &&
        typeof part.metadata.compactionId === "string" &&
        part.metadata.compactionId.trim() !== ""
      )
        return part.metadata.compactionId;
    }
  }
  return undefined;
}

export function createGoalReminderProvider(
  getActiveGoalForRun: (
    sessionId: string,
    runId: string,
  ) => GoalSnapshot | undefined,
): ReminderProvider {
  return {
    type: "goal",
    kind: "snapshot",
    audience: "primary",
    collect(context) {
      if (!context.runId) return undefined;
      const compactionId = latestCompactionId(context.history);
      if (compactionId === undefined) return undefined;
      const snapshot = getActiveGoalForRun(context.sessionId, context.runId);
      if (snapshot === undefined) return undefined;

      const tags = renderGoalUntrustedDataTags(snapshot);
      for (const message of [...context.history, ...context.protectedInputs]) {
        if (message.info.role !== "user" || isSummaryMessage(message)) continue;
        const runtimeInput = message.info.runtimeInput;
        const sourceId = runtimeInput?.sourceId;
        if (
          runtimeInput !== undefined &&
          !sourceId?.startsWith("goal-reminder:")
        )
          continue;
        if (
          message.parts.some(
            (part) =>
              isActivePart(part) &&
              part.type === "text" &&
              !part.ignored &&
              part.text.includes(tags),
          )
        )
          return undefined;
      }
      return {
        key: JSON.stringify(["goal:v1", snapshot.goalId, compactionId]),
        text: renderGoalCompactionReminder(snapshot),
      };
    },
  };
}

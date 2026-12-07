import { isActivePart } from "../../core/context/filters.js";
import { isSummaryMessage } from "../../core/context/summary.js";
import { latestActiveCompactionId } from "./compaction-id.js";
import {
  renderGoalCompactionReminder,
  renderGoalUntrustedDataTags,
} from "../../goals/injection.js";
import type { GoalSnapshot } from "../../goals/types.js";
import type { ReminderProvider } from "./index.js";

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
      const compactionId = latestActiveCompactionId(context.history);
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

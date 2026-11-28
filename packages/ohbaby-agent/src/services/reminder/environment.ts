import { escapeReminderValue } from "../../core/message/origin.js";
import { canonicalizeResourcePath } from "../../utils/path-canonicalize.js";
import type { ReminderBody, ReminderProvider } from "./index.js";

export function createEnvironmentReminderProvider(): ReminderProvider {
  return {
    type: "environment",
    kind: "snapshot",
    audience: "both",
    async collect(context): Promise<ReminderBody | undefined> {
      if (context.environment === undefined) return undefined;
      const info = context.environment;
      const scratch = context.sessionScratchDirectory;
      let scratchLine = "unavailable";
      if (scratch) {
        let same = context.scratchIsWorkingDirectory;
        if (same === undefined) {
          try {
            const [cwdKey, scratchKey] = await Promise.all([
              canonicalizeResourcePath(info.cwd),
              canonicalizeResourcePath(scratch),
            ]);
            same = cwdKey === scratchKey;
          } catch {
            // If identity cannot be established, keep both paths visible.
          }
        }
        scratchLine = same
          ? "same as current working directory (no workspace bound)"
          : escapeReminderValue(scratch);
      }
      const text = [
        `Current working directory: ${escapeReminderValue(info.cwd)}`,
        `Platform: ${escapeReminderValue(info.platform)}`,
        ...(!context.isSubagent && info.osVersion
          ? [`OS version: ${escapeReminderValue(info.osVersion)}`]
          : []),
        `Date: ${escapeReminderValue(info.date)}`,
        `Git repository: ${String(info.isGitRepo)}`,
        `Session scratch directory: ${scratchLine}`,
      ].join("\n");
      return { key: text, text };
    },
  };
}

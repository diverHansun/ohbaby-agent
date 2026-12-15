import { createHash } from "node:crypto";
import path from "node:path";
import { canonicalizeResourcePath } from "../../utils/path-canonicalize.js";
import {
  sanitizeReminderLine,
  type ReminderBody,
  type ReminderProvider,
} from "./index.js";

/** Build a per-execution prefix without creating it (read-only roles receive the same environment). */
export function resolveSubagentHandoffDirectory(
  scratch?: string,
  executionId?: string,
): string | undefined {
  if (!scratch || !executionId) return undefined;
  // Hash lossy conversions, including Windows device names, to keep distinct IDs distinct.
  // Reserve ten bytes for "handoffs/" and the trailing separator. The hashed form
  // uses 76 portable characters plus "~", "-", and 32 hex digits.
  const portable =
    /^[a-zA-Z0-9_-]{1,110}$/u.test(executionId) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(executionId);
  const safeId = portable
    ? executionId
    : `~${executionId.slice(0, 76).replace(/[^A-Za-z0-9_-]/gu, "_")}-${createHash("sha256").update(executionId).digest("hex").slice(0, 32)}`;
  return path.join(scratch, "handoffs", safeId) + path.sep;
}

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
      let same = context.scratchIsWorkingDirectory;
      if (scratch) {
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
          : sanitizeReminderLine(scratch);
      }
      const text = [
        `Current working directory: ${sanitizeReminderLine(info.cwd)}`,
        `Platform: ${sanitizeReminderLine(info.platform)}`,
        ...(!context.isSubagent && info.osVersion
          ? [`OS version: ${sanitizeReminderLine(info.osVersion)}`]
          : []),
        `Date: ${sanitizeReminderLine(info.date)}`,
        `Git repository: ${String(info.isGitRepo)}`,
        ...(!info.isGitRepo && !same
          ? [
              "File changes here can't be recovered with git; rewind can only restore changes made with the edit and write tools.",
            ]
          : []),
        `Session scratch directory: ${scratchLine}`,
        ...(context.isSubagent && scratch && context.subagentHandoffDirectory
          ? [
              `Subagent handoff directory: ${sanitizeReminderLine(context.subagentHandoffDirectory)}`,
            ]
          : []),
      ].join("\n");
      return { key: text, text };
    },
  };
}

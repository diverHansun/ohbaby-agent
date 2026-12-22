import type { UiRewindSkippedFile } from "ohbaby-sdk";
import { remoteWriteSummary } from "../remote-writes.js";
import type { DatabaseConnection } from "../database/index.js";
import {
  sanitizeReminderLine,
  type ReminderProvider,
  type ReminderBody,
} from "./index.js";

export interface RewindNotice {
  revision: number;
  remoteRunIds?: string[];
  restored: string[];
  retained: string[];
  skipped: readonly UiRewindSkippedFile[];
  bash: boolean;
  mcp: boolean;
  subagent: boolean;
}

export function rewindNoticeBody(
  notice: RewindNotice,
  remote?: ReturnType<typeof remoteWriteSummary>,
): ReminderBody {
  const lines = [
    "Earlier turns were removed from this conversation. Their actions are no longer visible in the conversation.",
  ];
  let remaining = 10;
  const list = (heading: string, entries: readonly string[]): void => {
    if (!entries.length) return;
    const shown = entries.slice(0, remaining);
    remaining -= shown.length;
    lines.push(
      heading,
      ...shown.map((entry) => "- " + sanitizeReminderLine(entry)),
    );
    if (shown.length < entries.length)
      lines.push(`and ${String(entries.length - shown.length)} more`);
  };
  list(
    "These files could not be restored.",
    notice.skipped.map((item) => `${item.path} (${item.reason})`),
  );
  list(
    "These files were restored to their state before the removed edits.",
    notice.restored,
  );
  list("Changes to these files may still be on disk.", notice.retained);
  if (remote?.retained)
    lines.push(
      "Remote file changes were kept. File restoration only affected local files.",
    );
  if (remote?.pending)
    lines.push(
      `${String(remote.pending)} remote ${remote.pending === 1 ? "write remains" : "writes remain"} unconfirmed. Rewind made no retry.`,
    );
  const tools = [
    notice.bash && "bash",
    notice.mcp && "MCP tools",
    notice.subagent && "subagents",
  ].filter(Boolean);
  if (tools.length)
    lines.push(
      `The removed turns used ${tools.join(", ")}. Other files may also have changed.`,
    );
  return { key: `rewind:${String(notice.revision)}`, text: lines.join("\n") };
}

export function createRewindReminderProvider(
  db: DatabaseConnection,
): ReminderProvider {
  return {
    type: "rewind",
    kind: "event",
    audience: "primary",
    collect({ sessionId }): ReminderBody | undefined {
      const json = db
        .prepare<{
          rewind_notice: string | null;
        }>("SELECT rewind_notice FROM session WHERE id=?")
        .get(sessionId)?.rewind_notice;
      if (!json) return undefined;
      const notice = JSON.parse(json) as RewindNotice;
      // Recheck the journal so a write verified since rewind is no longer
      // reported as pending. No device connection is needed.
      const remote = notice.remoteRunIds?.length
        ? remoteWriteSummary(db, sessionId, new Set(notice.remoteRunIds))
        : undefined;
      return rewindNoticeBody(notice, remote);
    },
  };
}

import type { UiRewindSkippedFile } from "ohbaby-sdk";
import { readSessionMessages } from "../../core/message/database-store.js";
import type { DatabaseConnection } from "../../services/database/index.js";
import { deliveredReminderEvents } from "../../services/reminder/index.js";
import type { RewindNotice } from "../../services/reminder/rewind.js";

function delivered(
  db: DatabaseConnection,
  sessionId: string,
  revision: number,
): boolean {
  const key = "rewind:" + String(revision);
  const pairs = db
    .prepare<{ id: string; anchor: string }>(
      `SELECT p.message_id AS id,json_extract(p.data,'$.metadata.anchorAssistantId') AS anchor
  FROM part p JOIN message m ON m.id=p.message_id
  WHERE m.session_id=? AND m.context_scope_id IS NULL AND m.rewound_at IS NULL AND p.type='text'
  AND json_extract(p.data,'$.metadata.reminderType')='rewind' AND json_extract(p.data,'$.metadata.key')=?`,
    )
    .all(sessionId, key);
  if (!pairs.length) return false;
  const ids = pairs.flatMap((pair) => [pair.id, pair.anchor]);
  return (
    deliveredReminderEvents([
      ...readSessionMessages(
        db,
        sessionId,
        { contextScopeId: undefined },
        undefined,
        ids,
      ),
    ])
      .get("rewind")
      ?.has(key) ?? false
  );
}

/** Evaluate delivery after hiding the cut, so a removed anchor cannot retire the old notice. */
export function buildRewindNotice(
  db: DatabaseConnection,
  sessionId: string,
  input: {
    revision: number;
    previous: string | null;
    messageIds: string[];
    executionIds: string[];
    restored: string[];
    retained: string[];
    remoteRunIds: string[];
    skipped: readonly UiRewindSkippedFile[];
  },
): string | null {
  const { revision, restored, skipped } = input;
  const retained = new Set(input.retained);
  const remoteRunIds = new Set(input.remoteRunIds);
  if (input.previous) {
    const previous = JSON.parse(input.previous) as RewindNotice;
    if (!delivered(db, sessionId, previous.revision)) {
      for (const id of previous.remoteRunIds ?? []) remoteRunIds.add(id);
      for (const file of previous.retained) retained.add(file);
      for (const file of previous.skipped) retained.add(file.path);
      for (const file of restored) retained.delete(file);
      for (const file of skipped) retained.delete(file.path);
    }
  }
  const tools = db
    .prepare<{ tool: string }>(
      `SELECT DISTINCT json_extract(p.data,'$.tool') AS tool
   FROM part p WHERE p.type='tool' AND p.message_id IN (
   SELECT value FROM json_each(?) UNION
   SELECT m.id FROM subagent_execution e JOIN message m ON m.session_id=e.child_session_id
     AND json_extract(m.data,'$.runId')=e.child_run_id
   WHERE e.execution_id IN (SELECT value FROM json_each(?)) AND m.rewound_at IS NULL)`,
    )
    .all(JSON.stringify(input.messageIds), JSON.stringify(input.executionIds))
    .map((row) => row.tool);
  const bash = tools.includes("bash"),
    mcp = tools.some((tool) => tool.startsWith("mcp_")),
    subagent = tools.includes("agent") || input.executionIds.length > 0;
  if (
    !restored.length &&
    !retained.size &&
    !remoteRunIds.size &&
    !skipped.length &&
    !bash &&
    !mcp &&
    !subagent
  )
    return null;
  return JSON.stringify({
    revision,
    restored,
    retained: [...retained],
    ...(remoteRunIds.size ? { remoteRunIds: [...remoteRunIds] } : {}),
    skipped,
    bash,
    mcp,
    subagent,
  } satisfies RewindNotice);
}

import type { UiUndoRewindInput } from "ohbaby-sdk";
import { markRewoundByRootRuns } from "../../agents/subagents/execution-store.js";
import { markPromptsRewound } from "../../runtime/prompt-scheduler/database-store.js";
import { SessionRunBusyError } from "../../runtime/run-ledger/errors.js";
import {
  runWriteTransaction,
  SHELL_JOB_UNSETTLED_SQL,
  type DatabaseConnection,
} from "../../services/database/index.js";
import {
  deleteFileHistoryForRuns,
  rewindRecords,
  undoExpired,
} from "../../services/file-history/index.js";
import { readActiveMainSession } from "../../services/session/database-store.js";
import {
  readUndo,
  type RewindUndo,
} from "../../services/session/rewind-undo.js";
import { assertSessionInWorkspace } from "../../services/session/working-directory.js";
import { isOwnerProcessAlive } from "../../utils/process-owner.js";
import {
  assertRewindIdle,
  rewindState,
  type RewindChange,
} from "./session-rewind.js";

interface UndoCut extends ReturnType<typeof rewindRecords> {
  undo: RewindUndo;
  roots: string[];
  prompts: { id: string; request: string; message: string }[];
}

export function readUndoCut(
  db: DatabaseConnection,
  { sessionId, revision }: UiUndoRewindInput,
  scopeKey: string,
  writing = false,
): UndoCut {
  assertSessionInWorkspace(readActiveMainSession(db, sessionId), scopeKey);
  const undo = readUndo(db, sessionId);
  const state = rewindState(db, sessionId);
  if (undo?.revision !== revision || state.revision !== revision)
    throw undoExpired();
  if (undo.incomplete)
    throw undoExpired(
      "A later file change was not recorded. Undo is unavailable.",
    );
  if (
    writing
      ? state.pid !== process.pid
      : state.pid !== null && isOwnerProcessAlive(state.pid)
  )
    throw new SessionRunBusyError(sessionId, []);
  assertRewindIdle(db, sessionId);
  const prompts = db
    .prepare<UndoCut["prompts"][number]>(
      `SELECT prompt_id AS id,client_request_id AS request,user_message_id AS message FROM prompt_submission
 WHERE session_id=? AND admission_order>? AND rewound_at IS NULL`,
    )
    .all(sessionId, undo.admission);
  if (prompts.some((p) => p.request !== undo.replacementClientRequestId))
    throw undoExpired();
  const roots = db
    .prepare<{ id: string }>(
      `SELECT run_id AS id FROM run_ledger WHERE session_id=? AND context_scope_id IS NULL AND rowid>? ORDER BY rowid`,
    )
    .all(sessionId, undo.lastRun)
    .map((row) => row.id);
  const { runs, rows } = rewindRecords(db, sessionId, roots);
  if (
    db
      .prepare(
        `SELECT 1 FROM subagent_execution WHERE root_session_id=? AND rewound_at IS NULL AND status IN ('queued','running')
  UNION ALL SELECT 1 FROM shell_job WHERE root_session_id=? AND ${SHELL_JOB_UNSETTLED_SQL} LIMIT 1`,
      )
      .get(sessionId, sessionId)
  )
    throw new SessionRunBusyError(sessionId, []);
  return { undo, roots, runs, rows, prompts };
}

export function commitUndo(
  db: DatabaseConnection,
  input: UiUndoRewindInput,
  scopeKey: string,
  before: UndoCut,
  rewoundAt: string,
  assertNoPeerWork: () => void,
): Promise<RewindChange> {
  const { sessionId, revision } = input;
  return runWriteTransaction(db, (tx) => {
    assertNoPeerWork();
    const cut = readUndoCut(tx, input, scopeKey, true);
    if (JSON.stringify(cut) !== JSON.stringify(before))
      throw new SessionRunBusyError(sessionId, []);
    const { undo, roots, runs, prompts } = cut;
    const messageIds = tx
      .prepare<{ id: string }>(
        `UPDATE message SET rewound_at=? WHERE session_id=? AND context_scope_id IS NULL AND rewound_at IS NULL
     AND (json_extract(data,'$.runId') IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?))) RETURNING id`,
      )
      .all(
        rewoundAt,
        sessionId,
        JSON.stringify(roots),
        JSON.stringify([...undo.summaryIds, ...prompts.map((p) => p.message)]),
      )
      .map((row) => row.id);
    const removedPrompts = markPromptsRewound(
      tx,
      sessionId,
      prompts.map((p) => p.id),
      rewoundAt,
    );
    markRewoundByRootRuns(tx, sessionId, roots, rewoundAt);
    deleteFileHistoryForRuns(tx, sessionId, runs);
    tx.prepare(
      "UPDATE message SET rewound_at=NULL WHERE session_id=? AND rewound_at=? AND id IN (SELECT value FROM json_each(?))",
    ).run(sessionId, undo.rewoundAt, JSON.stringify(undo.messageIds));
    tx.prepare(
      "UPDATE prompt_submission SET rewound_at=NULL,updated_at=MAX(updated_at+1,?) WHERE session_id=? AND rewound_at=? AND prompt_id IN (SELECT value FROM json_each(?))",
    ).run(
      Date.parse(rewoundAt),
      sessionId,
      undo.rewoundAt,
      JSON.stringify(undo.promptIds),
    );
    tx.prepare(
      "UPDATE subagent_execution SET rewound_at=NULL WHERE root_session_id=? AND rewound_at=? AND execution_id IN (SELECT value FROM json_each(?))",
    ).run(sessionId, undo.rewoundAt, JSON.stringify(undo.executionIds));
    tx.prepare(
      `UPDATE part SET data=json_remove(data,'$.time.compacted') WHERE id IN (SELECT value FROM json_each(?))
     AND message_id IN (SELECT id FROM message WHERE session_id=? AND rewound_at IS NULL)`,
    ).run(JSON.stringify(undo.partIds), sessionId);
    tx.prepare(
      "UPDATE session SET rewind_notice=?,rewind_undo=NULL,rewind_revision=rewind_revision+1 WHERE id=?",
    ).run(undo.previousNotice, sessionId);
    return { messageIds, removedPrompts, revision: revision + 1 };
  });
}

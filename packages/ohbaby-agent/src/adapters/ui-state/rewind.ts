import type { UiSession } from "ohbaby-sdk";
import type { DatabaseConnection } from "../../services/database/index.js";

export function rewindMetadata(
  db: DatabaseConnection | undefined,
  id: string,
): Pick<
  UiSession,
  "rewindRevision" | "undoRewindRevision" | "undoRewindRunId"
> {
  const state = db
    ?.prepare<{ revision: number; undo: number | null; runId: string | null }>(
      `
    SELECT s.rewind_revision AS revision,
      CASE WHEN json_extract(s.rewind_undo,'$.incomplete') IS NULL THEN json_extract(s.rewind_undo,'$.revision') END AS undo,
      (SELECT p.run_id FROM prompt_submission p WHERE p.session_id=s.id AND p.rewound_at IS NULL
        AND p.client_request_id=json_extract(s.rewind_undo,'$.replacementClientRequestId')
        AND p.admission_order>json_extract(s.rewind_undo,'$.admission') LIMIT 1) AS runId
    FROM session s WHERE s.id=?`,
    )
    .get(id);
  if (!state) return {};
  return {
    rewindRevision: state.revision,
    undoRewindRevision: state.undo ?? undefined,
    undoRewindRunId: state.undo ? (state.runId ?? undefined) : undefined,
  };
}

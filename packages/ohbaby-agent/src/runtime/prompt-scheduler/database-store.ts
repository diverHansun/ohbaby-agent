import { expireUndo } from "../../services/session/rewind-undo.js";
import { cleanupFileHistory } from "../../services/file-history/index.js";
import type { Logger } from "../../observability/logger.js";
import { samePromptImages } from "../../services/prompt-images.js";
import { editedNamingSource, initialWorkspaceKey } from "./types.js";
import { bindInitialRemoteWorkspace } from "../../services/session/remote-workspace.js";
import { assertActiveSessionForWork } from "../../services/session/work-admission.js";
import { sameReasoning } from "./types.js";
/* eslint-disable @typescript-eslint/require-await -- SQLite operations are synchronous behind the shared async store contract. */
import { randomUUID } from "node:crypto";
import {
  SESSION_OCCUPIED_ERROR_CODE,
  SESSION_OCCUPIED_MESSAGE,
  type UiPromptError,
} from "ohbaby-sdk";
import {
  isValidOwnerPid,
  isOwnerProcessAlive,
} from "../../utils/process-owner.js";
import {
  getDatabase,
  runWriteTransaction,
  schema,
  type DatabaseConnection,
} from "../../services/database/index.js";
import {
  InvalidPromptClientRequestIdError,
  InvalidPromptTransitionError,
  PromptEditLeaseHeldError,
  PromptEditLeaseLostError,
  PromptIdempotencyConflictError,
  PromptNotQueuedError,
  PromptQueueFullError,
  PromptSubmissionNotFoundError,
  PromptVersionConflictError,
} from "./errors.js";
import type {
  AcceptPromptSubmissionInput,
  AcceptPromptSubmissionResult,
  FinishPromptSubmissionInput,
  PromptEditLease,
  PromptSubmissionRecord,
  PromptHistoryWindow,
  PromptSubmissionStatus,
  PromptSubmissionStore,
  PromptResubmissionReceipt,
  ResubmitRetainedPromptInput,
  ResubmitRetainedPromptResult,
  RecoverPromptSubmissionsOptions,
} from "./types.js";

export interface PromptSubmissionRow {
  readonly initial_workspace_key: string | null;
  readonly rewound_at: string | null;
  readonly resend_of_prompt_id: string | null;
  readonly steer_receipt: string | null;
  readonly prompt_id: string;
  readonly client_request_id: string;
  readonly scope_key: string;
  readonly session_id: string;
  readonly user_message_id: string;
  readonly text: string;
  readonly images: string | null;
  readonly reasoning_data: string | null;
  readonly model_entry_id: string | null;
  readonly naming_source: string | null;
  readonly title_expected: string | null;
  readonly status: PromptSubmissionStatus;
  readonly run_id: string | null;
  readonly owner_id: string | null;
  readonly owner_pid: number | null;
  readonly edit_lease_id: string | null;
  readonly edit_lease_owner_id: string | null;
  readonly edit_lease_expires_at: number | null;
  readonly error_data: string | null;
  readonly accepted_at: number;
  readonly admission_order: number;
  readonly end_time_source: "recovery" | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly started_at: number | null;
  readonly ended_at: number | null;
}

export interface DatabasePromptSubmissionStoreOptions {
  readonly logger?: Logger;
  readonly db?: DatabaseConnection;
  readonly isOwnerAlive?: (pid: number) => boolean;
  readonly now?: () => number;
  readonly ownerId?: string;
  readonly ownerPid?: number;
}

// Must run inside the same SQLite write transaction as acceptance or mutation.
// The queue covers the gaps before and between runs. The ledger also covers
// work without a queued prompt (e.g. a goal waiting for input).
export function assertSessionWriter(
  db: DatabaseConnection,
  sessionId: string,
  pid = process.pid,
  alive = isOwnerProcessAlive,
): void {
  const owners = db
    .prepare<{ owner_pid: number | null }>(
      `SELECT owner_pid FROM prompt_submission
      WHERE session_id = ? AND status IN ('queued','starting','running')
     UNION SELECT owner_pid FROM run_ledger
      WHERE session_id = ? AND context_scope_id IS NULL AND status IN ('pending','running')`,
    )
    .all(sessionId, sessionId);
  if (
    owners.some(
      ({ owner_pid }) =>
        isValidOwnerPid(owner_pid) && owner_pid !== pid && alive(owner_pid),
    )
  )
    throw Object.assign(new Error(SESSION_OCCUPIED_MESSAGE), {
      code: SESSION_OCCUPIED_ERROR_CODE,
    });
}

function parseError(value: string | null): UiPromptError | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value) as Partial<UiPromptError>;
    if (
      typeof parsed.code === "string" &&
      typeof parsed.message === "string" &&
      typeof parsed.source === "string" &&
      typeof parsed.retryable === "boolean"
    ) {
      return parsed as UiPromptError;
    }
  } catch {
    // Fall through to a safe compatibility error.
  }
  return {
    code: "UNKNOWN",
    message: "Stored prompt error could not be decoded",
    source: "runtime",
    retryable: false,
  };
}

export function promptSubmissionRowToRecord(
  row: PromptSubmissionRow,
): PromptSubmissionRecord {
  return {
    ...(row.initial_workspace_key
      ? { initialWorkspaceKey: row.initial_workspace_key }
      : {}),
    ...(row.rewound_at ? { rewoundAt: row.rewound_at } : {}),
    promptId: row.prompt_id,
    resendOfPromptId: row.resend_of_prompt_id ?? undefined,
    steerReceipt: row.steer_receipt
      ? (JSON.parse(
          row.steer_receipt,
        ) as PromptSubmissionRecord["steerReceipt"])
      : undefined,
    clientRequestId: row.client_request_id,
    scopeKey: row.scope_key,
    sessionId: row.session_id,
    userMessageId: row.user_message_id,
    text: row.text,
    ...(row.images && {
      images: JSON.parse(row.images) as PromptSubmissionRecord["images"],
    }),
    titleExpected: row.title_expected ?? undefined,
    namingSource: row.naming_source
      ? (JSON.parse(
          row.naming_source,
        ) as PromptSubmissionRecord["namingSource"])
      : undefined,
    modelEntryId: row.model_entry_id ?? undefined,
    reasoning: row.reasoning_data
      ? (JSON.parse(row.reasoning_data) as PromptSubmissionRecord["reasoning"])
      : undefined,
    status: row.status,
    runId: row.run_id ?? undefined,
    ownerId: row.owner_id ?? undefined,
    ownerPid: row.owner_pid ?? undefined,
    editLeaseId: row.edit_lease_id ?? undefined,
    editLeaseOwnerId: row.edit_lease_owner_id ?? undefined,
    editLeaseExpiresAt: row.edit_lease_expires_at ?? undefined,
    error: parseError(row.error_data),
    acceptedAt: row.accepted_at,
    admissionOrder: row.admission_order,
    endTimeSource: row.end_time_source ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
  };
}

/** Materialized prompts follow the model's message order, including queued steers.
 * A cancelled or queued prompt may only have a reserved message ID. Use its
 * latest admission (including retained resubmission) in that case.
 */
export function listRewindPrompts(
  db: DatabaseConnection,
  sessionId: string,
  fromPromptId: string,
): PromptSubmissionRecord[] {
  return db
    .prepare<PromptSubmissionRow>(
      `WITH readmitted(id) AS (SELECT DISTINCT prompt_id FROM prompt_resubmission),
      target AS (
        SELECT p.*, p.rowid AS position, m.created_at AS message_time, m.rowid AS message_position
        FROM prompt_submission p JOIN message m ON m.id = p.user_message_id AND m.session_id = p.session_id
        WHERE p.session_id = ? AND p.prompt_id = ? AND p.rewound_at IS NULL
          AND m.context_scope_id IS NULL AND m.rewound_at IS NULL
      )
      SELECT p.* FROM target t JOIN prompt_submission p ON p.session_id = t.session_id
      LEFT JOIN message m ON m.id = p.user_message_id AND m.session_id = p.session_id
      WHERE p.rewound_at IS NULL AND CASE
        WHEN m.id IS NOT NULL THEN m.context_scope_id IS NULL AND m.rewound_at IS NULL
          AND (m.created_at, m.rowid) >= (t.message_time, t.message_position)
        -- Historical clocks and counters were workspace-local. First admissions have a global insert order.
        WHEN p.scope_key <> t.scope_key AND p.prompt_id NOT IN readmitted AND t.prompt_id NOT IN readmitted
          THEN p.rowid >= t.position
        ELSE (p.accepted_at, p.admission_order, p.rowid) >= (t.accepted_at, t.admission_order, t.position)
      END
      ORDER BY (p.prompt_id = t.prompt_id) DESC, p.accepted_at, p.admission_order, p.rowid`,
    )
    .all(sessionId, fromPromptId)
    .map(promptSubmissionRowToRecord);
}

export function markPromptsRewound(
  tx: DatabaseConnection,
  sessionId: string,
  promptIds: readonly string[],
  rewoundAt: string,
): PromptSubmissionRecord[] {
  return tx
    .prepare<PromptSubmissionRow>(
      `UPDATE prompt_submission SET rewound_at = ?, updated_at = MAX(updated_at + 1, ?)
       WHERE session_id = ? AND rewound_at IS NULL
         AND prompt_id IN (SELECT value FROM json_each(?)) RETURNING *`,
    )
    .all(rewoundAt, Date.parse(rewoundAt), sessionId, JSON.stringify(promptIds))
    .map(promptSubmissionRowToRecord);
}

export class DatabasePromptSubmissionStore implements PromptSubmissionStore {
  private readonly db: DatabaseConnection;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private readonly isOwnerAlive: (pid: number) => boolean;
  private readonly ownerId: string;
  private readonly ownerPid: number;
  private readonly tableName = schema.promptSubmission.tableName;

  constructor(options: DatabasePromptSubmissionStoreOptions = {}) {
    this.db = options.db ?? getDatabase();
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.isOwnerAlive = options.isOwnerAlive ?? isOwnerProcessAlive;
    this.ownerId = options.ownerId ?? `owner_${randomUUID()}`;
    this.ownerPid = options.ownerPid ?? process.pid;
  }

  async assertCapacity(
    scopeKey: string,
    maxQueuedPrompts: number,
  ): Promise<void> {
    const count = this.db
      .prepare<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM ${this.tableName}
         WHERE scope_key = ? AND status = 'queued'`,
      )
      .get(scopeKey)?.count;
    if ((count ?? 0) >= maxQueuedPrompts) {
      throw new PromptQueueFullError(scopeKey, maxQueuedPrompts);
    }
  }

  async accept(
    input: AcceptPromptSubmissionInput,
  ): Promise<AcceptPromptSubmissionResult> {
    if (
      input.clientRequestId.trim() === "" ||
      input.clientRequestId.startsWith("legacy:")
    ) {
      throw new InvalidPromptClientRequestIdError(input.clientRequestId);
    }
    const selection = initialWorkspaceKey(input);
    const { expired, ...accepted } = await this.transaction(
      (db) => {
        const existing = this.rowByClientRequestFrom(
          db,
          input.scopeKey,
          input.clientRequestId,
        );
        if (existing) {
          if (
            existing.initialWorkspaceKey !== selection ||
            existing.sessionId !== input.sessionId ||
            existing.text !== input.text ||
            !samePromptImages(
              existing.images,
              input.images?.map((image) => image.sourceDigest),
            ) ||
            existing.resendOfPromptId !== input.resendOfPromptId ||
            (input.modelEntryIdExplicit !== false &&
              existing.modelEntryId !== input.modelEntryId) ||
            (input.reasoningExplicit !== false &&
              !sameReasoning(existing.reasoning, input.reasoning))
          ) {
            throw new PromptIdempotencyConflictError(input.clientRequestId);
          }
          return { record: existing, inserted: false, expired: false };
        }
        const session = db
          .prepare<{
            readonly remote: number;
          }>(
            "SELECT remote_workspace IS NOT NULL AS remote FROM session WHERE id = ?",
          )
          .get(input.sessionId);
        if (!session) {
          throw new Error(
            `Prompt session was not persisted before admission: ${input.sessionId}`,
          );
        }
        assertActiveSessionForWork(db, input.sessionId);
        assertSessionWriter(
          db,
          input.sessionId,
          this.ownerPid,
          this.isOwnerAlive,
        );
        input.checkInitialWorkspace?.();
        if (input.initialRemoteWorkspace) {
          bindInitialRemoteWorkspace(
            db,
            input.sessionId,
            input.initialRemoteWorkspace,
          );
        } else if (session.remote && input.initialWorkspaces) {
          throw new PromptIdempotencyConflictError(input.clientRequestId);
        }
        const count = db
          .prepare<{ readonly count: number }>(
            `SELECT COUNT(*) AS count FROM ${this.tableName}
           WHERE scope_key = ? AND status = 'queued'`,
          )
          .get(input.scopeKey)?.count;
        if ((count ?? 0) >= input.maxQueuedPrompts) {
          throw new PromptQueueFullError(
            input.scopeKey,
            input.maxQueuedPrompts,
          );
        }
        const latestCreatedAt = db
          .prepare<{ readonly created_at: number | null }>(
            `SELECT MAX(created_at) AS created_at FROM ${this.tableName}
           WHERE scope_key = ?`,
          )
          .get(input.scopeKey)?.created_at;
        const admission = this.nextAdmission(
          db,
          input.scopeKey,
          input.sessionId,
        );
        const at = Math.max(admission.acceptedAt, (latestCreatedAt ?? 0) + 1);
        db.prepare(
          `INSERT INTO ${this.tableName}
          (prompt_id, client_request_id, scope_key, session_id,
           user_message_id, text, images, reasoning_data, model_entry_id, naming_source, title_expected, resend_of_prompt_id, status,
           created_at, updated_at, owner_id, owner_pid, accepted_at, admission_order, initial_workspace_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          input.promptId,
          input.clientRequestId,
          input.scopeKey,
          input.sessionId,
          input.userMessageId,
          input.text,
          input.images?.length ? JSON.stringify(input.images) : null,
          input.reasoning ? JSON.stringify(input.reasoning) : null,
          input.modelEntryId ?? null,
          input.namingSource ? JSON.stringify(input.namingSource) : null,
          input.titleExpected ?? null,
          input.resendOfPromptId ?? null,
          at,
          at,
          this.ownerId,
          this.ownerPid,
          at,
          admission.order,
          selection ?? null,
        );
        return {
          expired: expireUndo(db, input.sessionId, input.clientRequestId),
          record: this.requireFrom(db, input.promptId),
          inserted: true,
        };
      },
      ({ inserted }) => {
        if (inserted) input.commitInitialWorkspace?.(input.sessionId);
      },
    );
    if (expired) void cleanupFileHistory(this.db, input.sessionId, this.logger);
    return accepted;
  }

  async get(promptId: string): Promise<PromptSubmissionRecord | undefined> {
    return this.row(promptId);
  }

  async getByClientRequestId(
    scopeKey: string,
    clientRequestId: string,
  ): Promise<PromptSubmissionRecord | undefined> {
    return this.rowByClientRequestFrom(this.db, scopeKey, clientRequestId);
  }

  async acquireEditLease(
    promptId: string,
    ownerClientId: string,
    ttlMs: number,
  ): Promise<PromptEditLease> {
    return this.transaction((db) => {
      const current = this.requireFrom(db, promptId);
      this.assertQueued(current);
      const now = this.now();
      if (
        current.editLeaseId !== undefined &&
        (current.editLeaseExpiresAt ?? 0) > now
      ) {
        throw new PromptEditLeaseHeldError(promptId);
      }
      const editLeaseId = `lease_${randomUUID()}`;
      const expiresAt = now + ttlMs;
      const result = db
        .prepare(
          `UPDATE ${this.tableName}
           SET edit_lease_id = ?, edit_lease_owner_id = ?,
               edit_lease_expires_at = ?, updated_at = ?
           WHERE prompt_id = ? AND status IN ('queued', 'retained')
             AND (edit_lease_id IS NULL OR edit_lease_expires_at <= ?)`,
        )
        .run(
          editLeaseId,
          ownerClientId,
          expiresAt,
          this.nextTime(current),
          promptId,
          now,
        );
      if (result.changes !== 1) {
        throw new PromptEditLeaseHeldError(promptId);
      }
      return {
        editLeaseId,
        ownerClientId,
        expiresAt,
        prompt: this.requireFrom(db, promptId),
      };
    });
  }

  async renewEditLease(
    promptId: string,
    editLeaseId: string,
    ownerClientId: string,
    ttlMs: number,
  ): Promise<PromptEditLease> {
    return this.transaction((db) => {
      const current = this.requireFrom(db, promptId);
      this.assertLease(current, editLeaseId, ownerClientId);
      const expiresAt = this.now() + ttlMs;
      const result = db
        .prepare(
          `UPDATE ${this.tableName}
           SET edit_lease_owner_id = ?, edit_lease_expires_at = ?,
               updated_at = ?
           WHERE prompt_id = ? AND status IN ('queued', 'retained')
             AND edit_lease_id = ? AND edit_lease_owner_id = ?
             AND edit_lease_expires_at > ?`,
        )
        .run(
          ownerClientId,
          expiresAt,
          this.nextTime(current),
          promptId,
          editLeaseId,
          ownerClientId,
          this.now(),
        );
      if (result.changes !== 1) {
        throw new PromptEditLeaseLostError(promptId);
      }
      return {
        editLeaseId,
        ownerClientId,
        expiresAt,
        prompt: this.requireFrom(db, promptId),
      };
    });
  }

  async commitEdit(
    promptId: string,
    editLeaseId: string,
    text: string,
    ownerClientId?: string,
    namingSource?: PromptSubmissionRecord["namingSource"] | null,
  ): Promise<PromptSubmissionRecord> {
    return this.updateWithLease(
      promptId,
      editLeaseId,
      ownerClientId,
      (db, current) => {
        const source = editedNamingSource(current, text, namingSource);
        const result = db
          .prepare(
            `UPDATE ${this.tableName}
           SET naming_source = ?,
               text = ?, edit_lease_id = NULL,
               edit_lease_owner_id = NULL, edit_lease_expires_at = NULL,
               updated_at = ?
           WHERE prompt_id = ? AND status IN ('queued', 'retained')
             AND edit_lease_id = ? AND edit_lease_expires_at > ?
             AND (? IS NULL OR edit_lease_owner_id = ?)`,
          )
          .run(
            source ? JSON.stringify(source) : null,
            text,
            this.nextTime(current),
            promptId,
            editLeaseId,
            this.now(),
            ownerClientId ?? null,
            ownerClientId ?? null,
          );
        if (result.changes !== 1) {
          throw new PromptEditLeaseLostError(promptId);
        }
      },
    );
  }

  async releaseEditLease(
    promptId: string,
    editLeaseId: string,
    ownerClientId?: string,
  ): Promise<PromptSubmissionRecord> {
    return this.updateWithLease(
      promptId,
      editLeaseId,
      ownerClientId,
      (db, current) => {
        const result = db
          .prepare(
            `UPDATE ${this.tableName}
           SET edit_lease_id = NULL, edit_lease_owner_id = NULL,
               edit_lease_expires_at = NULL, updated_at = ?
           WHERE prompt_id = ? AND status IN ('queued', 'retained')
             AND edit_lease_id = ? AND edit_lease_expires_at > ?
             AND (? IS NULL OR edit_lease_owner_id = ?)`,
          )
          .run(
            this.nextTime(current),
            promptId,
            editLeaseId,
            this.now(),
            ownerClientId ?? null,
            ownerClientId ?? null,
          );
        if (result.changes !== 1) {
          throw new PromptEditLeaseLostError(promptId);
        }
      },
    );
  }

  async cancelQueued(
    promptId: string,
    editLeaseId?: string,
    ownerClientId?: string,
  ): Promise<PromptSubmissionRecord> {
    return this.transaction((db) => {
      const current = this.requireFrom(db, promptId);
      this.assertQueued(current);
      const now = this.now();
      if ((current.editLeaseExpiresAt ?? 0) > now) {
        if (editLeaseId === undefined) {
          throw new PromptEditLeaseHeldError(promptId);
        }
        this.assertLease(current, editLeaseId, ownerClientId);
      }
      const at = this.nextTime(current);
      const result = db
        .prepare(
          `UPDATE ${this.tableName}
           SET status = 'cancelled', updated_at = ?, ended_at = ?,
               edit_lease_id = NULL, edit_lease_owner_id = NULL,
               edit_lease_expires_at = NULL
           WHERE prompt_id = ? AND status IN ('queued', 'retained')
             AND (edit_lease_id IS NULL OR edit_lease_expires_at <= ?
                  OR (edit_lease_id = ?
                      AND (? IS NULL OR edit_lease_owner_id = ?)))`,
        )
        .run(
          at,
          at,
          promptId,
          now,
          editLeaseId ?? null,
          ownerClientId ?? null,
          ownerClientId ?? null,
        );
      if (result.changes !== 1) {
        throw new PromptEditLeaseLostError(promptId);
      }
      return this.requireFrom(db, promptId);
    });
  }

  async claim(promptId: string): Promise<PromptSubmissionRecord | null> {
    return this.transaction((db) => {
      const current = this.rowFrom(db, promptId);
      if (current?.status !== "queued" || !this.owns(current)) {
        return null;
      }
      const now = this.now();
      if ((current.editLeaseExpiresAt ?? 0) > now) {
        return null;
      }
      const at = this.nextTime(current);
      const result = db
        .prepare(
          `UPDATE ${this.tableName}
           SET status = 'starting', updated_at = ?, started_at = ?,
               edit_lease_id = NULL,
               edit_lease_owner_id = NULL, edit_lease_expires_at = NULL
           WHERE prompt_id = ? AND status = 'queued'
             AND owner_id = ? AND owner_pid = ?
             AND (edit_lease_id IS NULL OR edit_lease_expires_at <= ?)`,
        )
        .run(at, at, promptId, this.ownerId, this.ownerPid, now);
      return result.changes === 1 ? this.requireFrom(db, promptId) : null;
    });
  }

  async markRunning(
    promptId: string,
    runId: string,
  ): Promise<PromptSubmissionRecord> {
    return this.transaction((db) => {
      const current = this.requireFrom(db, promptId);
      this.assertOwned(current);
      if (current.status !== "starting") {
        throw new InvalidPromptTransitionError(
          promptId,
          current.status,
          "running",
        );
      }
      const at = this.nextTime(current);
      const result = db
        .prepare(
          `UPDATE ${this.tableName}
           SET status = 'running', run_id = ?, updated_at = ?
           WHERE prompt_id = ? AND status = 'starting'`,
        )
        .run(runId, at, promptId);
      if (result.changes !== 1) {
        throw new PromptVersionConflictError(promptId);
      }
      return this.requireFrom(db, promptId);
    });
  }

  async requeueBusy(promptId: string): Promise<PromptSubmissionRecord> {
    return this.transaction((db) => {
      const current = this.requireFrom(db, promptId);
      this.assertOwned(current);
      if (current.status !== "starting" || current.runId !== undefined) {
        throw new InvalidPromptTransitionError(
          promptId,
          current.status,
          "queued",
        );
      }
      const result = db
        .prepare(
          `UPDATE ${this.tableName}
           SET status = 'queued', updated_at = ?, started_at = NULL
           WHERE prompt_id = ? AND status = 'starting' AND run_id IS NULL`,
        )
        .run(this.nextTime(current), promptId);
      if (result.changes !== 1) {
        throw new PromptVersionConflictError(promptId);
      }
      return this.requireFrom(db, promptId);
    });
  }

  async finish(
    promptId: string,
    input: FinishPromptSubmissionInput,
  ): Promise<PromptSubmissionRecord> {
    return this.transaction((db) => {
      const current = this.requireFrom(db, promptId);
      this.assertOwned(current);
      if (
        input.expectedRunId !== undefined &&
        current.runId !== input.expectedRunId
      )
        throw new PromptVersionConflictError(promptId);
      if (
        ["succeeded", "failed", "cancelled", "interrupted"].includes(
          current.status,
        )
      )
        return current;
      if (current.status !== "starting" && current.status !== "running")
        throw new InvalidPromptTransitionError(
          promptId,
          current.status,
          input.status,
        );
      const at = this.nextTime(current);
      const result = db
        .prepare(
          `UPDATE ${this.tableName}
        SET status = ?, error_data = ?, updated_at = ?, ended_at = ?, end_time_source = ?
        WHERE prompt_id = ? AND status IN ('starting', 'running')
          AND owner_id = ? AND owner_pid = ? AND run_id IS ?`,
        )
        .run(
          input.status,
          input.error ? JSON.stringify(input.error) : null,
          at,
          input.endedAt ?? at,
          input.endTimeSource ?? null,
          promptId,
          this.ownerId,
          this.ownerPid,
          current.runId ?? null,
        );
      if (result.changes !== 1) throw new PromptVersionConflictError(promptId);
      return this.requireFrom(db, promptId);
    });
  }

  listOwnedUnfinished(scopeKey: string): readonly PromptSubmissionRecord[] {
    return this.db
      .prepare<PromptSubmissionRow>(
        `SELECT * FROM ${this.tableName}
         WHERE scope_key = ? AND owner_id = ? AND owner_pid = ?
           AND status IN ('queued', 'starting', 'running')
         ORDER BY accepted_at ASC, admission_order ASC, prompt_id ASC`,
      )
      .all(scopeKey, this.ownerId, this.ownerPid)
      .map(promptSubmissionRowToRecord);
  }

  async listQueued(
    scopeKey: string,
  ): Promise<readonly PromptSubmissionRecord[]> {
    return this.db
      .prepare<PromptSubmissionRow>(
        `SELECT * FROM ${this.tableName}
         WHERE scope_key = ? AND status = 'queued' AND owner_id = ? AND owner_pid = ?
         ORDER BY accepted_at ASC, admission_order ASC, prompt_id ASC`,
      )
      .all(scopeKey, this.ownerId, this.ownerPid)
      .map(promptSubmissionRowToRecord);
  }

  markRewound(
    sessionId: string,
    promptIds: readonly string[],
    rewoundAt: string,
  ): Promise<PromptSubmissionRecord[]> {
    return this.transaction((tx) =>
      markPromptsRewound(tx, sessionId, promptIds, rewoundAt),
    );
  }

  async listVisible(
    scopeKey: string,
  ): Promise<readonly PromptSubmissionRecord[]> {
    return this.db
      .prepare<PromptSubmissionRow>(
        `SELECT * FROM ${this.tableName}
         WHERE scope_key = ? AND rewound_at IS NULL
         ORDER BY created_at ASC, prompt_id ASC`,
      )
      .all(scopeKey)
      .map(promptSubmissionRowToRecord);
  }

  async hasRewoundForSession(sessionId: string): Promise<boolean> {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM prompt_submission WHERE session_id = ? AND rewound_at IS NOT NULL LIMIT 1",
        )
        .get(sessionId) !== undefined
    );
  }

  async getSessionTitleExpected(
    scopeKey: string,
    sessionId: string,
  ): Promise<string | undefined> {
    return this.db
      .prepare<{
        title_expected: string;
      }>(
        `SELECT title_expected FROM ${this.tableName} WHERE scope_key = ? AND session_id = ? AND title_expected IS NOT NULL ORDER BY created_at ASC, prompt_id ASC LIMIT 1`,
      )
      .get(scopeKey, sessionId)?.title_expected;
  }

  async hasUnfinishedForSession(sessionId: string): Promise<boolean> {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM ${this.tableName} WHERE session_id = ? AND status IN ('queued', 'starting', 'running') LIMIT 1`,
        )
        .get(sessionId) !== undefined
    );
  }

  async hasForSession(scopeKey: string, sessionId: string): Promise<boolean> {
    return (
      this.db
        .prepare<{
          present: number;
        }>(
          `SELECT 1 AS present FROM ${this.tableName} WHERE scope_key = ? AND session_id = ? LIMIT 1`,
        )
        .get(scopeKey, sessionId) !== undefined
    );
  }

  async listResendChildren(
    scopeKey: string,
    parentPromptId: string,
  ): Promise<readonly PromptSubmissionRecord[]> {
    return this.db
      .prepare<PromptSubmissionRow>(
        `SELECT * FROM ${this.tableName} WHERE rewound_at IS NULL AND scope_key = ? AND resend_of_prompt_id = ? ORDER BY created_at, prompt_id`,
      )
      .all(scopeKey, parentPromptId)
      .map(promptSubmissionRowToRecord);
  }

  async listForSession(
    scopeKey: string,
    sessionId: string,
    window: PromptHistoryWindow = {},
  ): Promise<readonly PromptSubmissionRecord[]> {
    const messageIds = [...new Set(window.messageIds ?? [])];
    const runIds = [...new Set(window.runIds ?? [])];
    const associations = [
      "status IN ('queued', 'retained', 'starting', 'running')",
    ];
    const values: string[] = [scopeKey, sessionId];
    if (messageIds.length > 0) {
      associations.push("user_message_id IN (SELECT value FROM json_each(?))");
      values.push(JSON.stringify(messageIds));
    }
    if (runIds.length > 0) {
      associations.push("run_id IN (SELECT value FROM json_each(?))");
      values.push(JSON.stringify(runIds));
    }
    return this.db
      .prepare<PromptSubmissionRow>(
        `SELECT * FROM ${this.tableName}
       WHERE scope_key = ? AND session_id = ? AND rewound_at IS NULL AND (${associations.join(" OR ")})
       ORDER BY created_at ASC, prompt_id ASC`,
      )
      .all(...values)
      .map(promptSubmissionRowToRecord);
  }

  async adoptQueuedSession(input: {
    readonly sessionId: string;
    readonly scopeKey: string;
    readonly beforeAdopt?: () => void;
  }): Promise<number> {
    return this.transaction((db) => {
      input.beforeAdopt?.();
      return db
        .prepare(
          `UPDATE ${this.tableName}
           SET scope_key = ?, owner_id = ?, owner_pid = ?, updated_at = ?
           WHERE session_id = ? AND status = 'queued'`,
        )
        .run(
          input.scopeKey,
          this.ownerId,
          this.ownerPid,
          this.now(),
          input.sessionId,
        ).changes;
    });
  }

  async listScopesWithQueued(): Promise<readonly string[]> {
    return this.db
      .prepare<{ readonly scope_key: string }>(
        `SELECT DISTINCT scope_key FROM ${this.tableName}
         WHERE status = 'queued' AND owner_id = ? AND owner_pid = ? ORDER BY scope_key ASC`,
      )
      .all(this.ownerId, this.ownerPid)
      .map((row) => row.scope_key);
  }

  async resubmitRetained(
    input: ResubmitRetainedPromptInput,
  ): Promise<ResubmitRetainedPromptResult> {
    if (!input.operationId.trim() || input.operationId.startsWith("legacy:"))
      throw new InvalidPromptClientRequestIdError(input.operationId);
    const { expired, ...accepted } = await this.transaction((db) => {
      const previous = db
        .prepare<{
          prompt_id: string;
          text: string;
          receipt: string;
        }>(
          "SELECT prompt_id,text,receipt FROM prompt_resubmission WHERE scope_key=? AND operation_id=?",
        )
        .get(input.scopeKey, input.operationId);
      if (previous) {
        if (
          previous.prompt_id !== input.promptId ||
          previous.text !== input.text
        )
          throw new PromptIdempotencyConflictError(input.operationId);
        return {
          record: this.requireFrom(db, input.promptId),
          receipt: JSON.parse(previous.receipt) as PromptResubmissionReceipt,
          expired: false,
          inserted: false,
        };
      }
      const current = this.requireFrom(db, input.promptId);
      if (current.scopeKey !== input.scopeKey || current.status !== "retained")
        throw new PromptVersionConflictError(input.promptId);
      this.assertLease(current, input.editLeaseId, input.ownerClientId);
      if (!input.text.trim() && !current.images?.length)
        throw new Error("Prompt text must not be empty");
      const count =
        db
          .prepare<{
            count: number;
          }>(
            `SELECT COUNT(*) AS count FROM ${this.tableName} WHERE scope_key=? AND status='queued'`,
          )
          .get(input.scopeKey)?.count ?? 0;
      if (count >= input.maxQueuedPrompts)
        throw new PromptQueueFullError(input.scopeKey, input.maxQueuedPrompts);
      const { acceptedAt, order } = this.nextAdmission(
        db,
        input.scopeKey,
        current.sessionId,
      );
      const source = editedNamingSource(
        current,
        input.text,
        input.namingSource,
      );
      const result = db
        .prepare(
          `UPDATE ${this.tableName} SET naming_source=?, text=?, status='queued', owner_id=?, owner_pid=?,
        accepted_at=?, admission_order=?, updated_at=?, run_id=NULL, started_at=NULL, ended_at=NULL,
        end_time_source=NULL, error_data=NULL, edit_lease_id=NULL, edit_lease_owner_id=NULL, edit_lease_expires_at=NULL
        WHERE prompt_id=? AND status='retained' AND edit_lease_id=? AND edit_lease_expires_at>?
          AND (? IS NULL OR edit_lease_owner_id=?)`,
        )
        .run(
          source ? JSON.stringify(source) : null,
          input.text,
          this.ownerId,
          this.ownerPid,
          acceptedAt,
          order,
          this.nextTime(current),
          input.promptId,
          input.editLeaseId,
          this.now(),
          input.ownerClientId ?? null,
          input.ownerClientId ?? null,
        );
      if (result.changes !== 1)
        throw new PromptEditLeaseLostError(input.promptId);
      const receipt: PromptResubmissionReceipt = {
        operationId: input.operationId,
        promptId: current.promptId,
        sessionId: current.sessionId,
        userMessageId: current.userMessageId,
        acceptedAt,
      };
      db.prepare(
        "INSERT INTO prompt_resubmission(scope_key,operation_id,prompt_id,text,receipt) VALUES(?,?,?,?,?)",
      ).run(
        input.scopeKey,
        input.operationId,
        input.promptId,
        input.text,
        JSON.stringify(receipt),
      );
      return {
        expired: expireUndo(db, current.sessionId),
        record: this.requireFrom(db, input.promptId),
        receipt,
        inserted: true,
      };
    });
    if (expired)
      void cleanupFileHistory(this.db, accepted.record.sessionId, this.logger);
    return accepted;
  }

  async getResubmissionReceipt(
    scopeKey: string,
    operationId: string,
  ): Promise<PromptResubmissionReceipt | undefined> {
    const row = this.db
      .prepare<{
        receipt: string;
      }>(
        "SELECT receipt FROM prompt_resubmission WHERE scope_key=? AND operation_id=?",
      )
      .get(scopeKey, operationId);
    return row
      ? (JSON.parse(row.receipt) as PromptResubmissionReceipt)
      : undefined;
  }

  async retainOwnedQueued(scopeKey?: string): Promise<number> {
    return this.transaction(
      (db) =>
        db
          .prepare(
            `UPDATE ${this.tableName} SET status='retained', updated_at=?, ended_at=NULL,
      edit_lease_id=NULL, edit_lease_owner_id=NULL, edit_lease_expires_at=NULL
      WHERE status='queued' AND owner_id=? AND owner_pid=? AND (? IS NULL OR scope_key=?)`,
          )
          .run(
            this.now(),
            this.ownerId,
            this.ownerPid,
            scopeKey ?? null,
            scopeKey ?? null,
          ).changes,
    );
  }

  async recoverInterrupted(scopeKey: string): Promise<number> {
    return this.recoverAllInterrupted({ scopeKey });
  }

  async recoverAllInterrupted(
    options: RecoverPromptSubmissionsOptions = {},
  ): Promise<number> {
    return this.transaction((db) => {
      const rows = db
        .prepare<PromptSubmissionRow>(
          `SELECT * FROM ${this.tableName}
        WHERE status IN ('queued','starting','running') AND (? IS NULL OR scope_key=?) AND (? IS NULL OR session_id=?)`,
        )
        .all(
          options.scopeKey ?? null,
          options.scopeKey ?? null,
          options.sessionId ?? null,
          options.sessionId ?? null,
        );
      let count = 0;
      for (const row of rows) {
        const owned =
          row.owner_id === this.ownerId && row.owner_pid === this.ownerPid;
        const unknown = !row.owner_id || !isValidOwnerPid(row.owner_pid);
        const recover = unknown
          ? options.recoverUnknownOwner === true
          : owned
            ? options.includeCurrentOwner === true
            : !this.isOwnerAlive(row.owner_pid);
        if (!recover) continue;
        const retained = row.status === "queued";
        const at = Math.max(this.now(), row.updated_at + 1);
        const error: UiPromptError = {
          code: "PROCESS_INTERRUPTED",
          message: "Process interrupted before prompt completed",
          source: "runtime",
          retryable: true,
        };
        count += db
          .prepare(
            `UPDATE ${this.tableName} SET status=?, error_data=?, updated_at=?, ended_at=?, end_time_source=?,
          edit_lease_id=NULL, edit_lease_owner_id=NULL, edit_lease_expires_at=NULL
          WHERE prompt_id=? AND status=? AND owner_id IS ? AND owner_pid IS ?`,
          )
          .run(
            retained ? "retained" : "interrupted",
            retained ? null : JSON.stringify(error),
            at,
            retained ? null : at,
            retained ? null : "recovery",
            row.prompt_id,
            row.status,
            row.owner_id,
            row.owner_pid,
          ).changes;
      }
      return count;
    });
  }

  async failQueuedScope(
    scopeKey: string,
    error: UiPromptError,
  ): Promise<number> {
    return this.transaction((db) => {
      const at = this.now();
      return db
        .prepare(
          `UPDATE ${this.tableName}
           SET status = 'failed', error_data = ?, updated_at = ?, ended_at = ?
           WHERE scope_key = ? AND status = 'queued' AND owner_id = ? AND owner_pid = ?`,
        )
        .run(
          JSON.stringify(error),
          at,
          at,
          scopeKey,
          this.ownerId,
          this.ownerPid,
        ).changes;
    });
  }

  private owns(record: PromptSubmissionRecord): boolean {
    return record.ownerId === this.ownerId && record.ownerPid === this.ownerPid;
  }
  private assertOwned(record: PromptSubmissionRecord): void {
    if (!this.owns(record))
      throw new PromptVersionConflictError(record.promptId);
  }
  // A workspace move must preserve both this session's order and the workspace queue's order.
  private nextAdmission(
    db: DatabaseConnection,
    scopeKey: string,
    sessionId: string,
  ): { acceptedAt: number; order: number } {
    const row = db
      .prepare<{ latest: number; highest: number }>(
        `SELECT COALESCE(MAX(accepted_at), 0) AS latest, COALESCE(MAX(admission_order), 0) AS highest
       FROM ${this.tableName} WHERE scope_key = ? OR session_id = ?`,
      )
      .get(scopeKey, sessionId);
    return {
      acceptedAt: Math.max(this.now(), row?.latest ?? 0),
      order: (row?.highest ?? 0) + 1,
    };
  }

  private row(promptId: string): PromptSubmissionRecord | undefined {
    return this.rowFrom(this.db, promptId);
  }

  private rowFrom(
    db: DatabaseConnection,
    promptId: string,
  ): PromptSubmissionRecord | undefined {
    const row = db
      .prepare<PromptSubmissionRow>(
        `SELECT * FROM ${this.tableName} WHERE prompt_id = ?`,
      )
      .get(promptId);
    return row ? promptSubmissionRowToRecord(row) : undefined;
  }

  private rowByClientRequestFrom(
    db: DatabaseConnection,
    scopeKey: string,
    clientRequestId: string,
  ): PromptSubmissionRecord | undefined {
    const row = db
      .prepare<PromptSubmissionRow>(
        `SELECT * FROM ${this.tableName}
         WHERE scope_key = ? AND client_request_id = ?`,
      )
      .get(scopeKey, clientRequestId);
    return row ? promptSubmissionRowToRecord(row) : undefined;
  }

  private requireFrom(
    db: DatabaseConnection,
    promptId: string,
  ): PromptSubmissionRecord {
    const record = this.rowFrom(db, promptId);
    if (!record) {
      throw new PromptSubmissionNotFoundError(promptId);
    }
    return record;
  }

  private assertQueued(record: PromptSubmissionRecord): void {
    assertSessionWriter(
      this.db,
      record.sessionId,
      this.ownerPid,
      this.isOwnerAlive,
    );
    if (record.status !== "queued" && record.status !== "retained") {
      throw new PromptNotQueuedError(record.promptId);
    }
  }

  private assertLease(
    record: PromptSubmissionRecord,
    editLeaseId: string,
    ownerClientId?: string,
  ): void {
    this.assertQueued(record);
    if (
      record.editLeaseId !== editLeaseId ||
      (ownerClientId !== undefined &&
        record.editLeaseOwnerId !== ownerClientId) ||
      (record.editLeaseExpiresAt ?? 0) <= this.now()
    ) {
      throw new PromptEditLeaseLostError(record.promptId);
    }
  }

  private updateWithLease(
    promptId: string,
    editLeaseId: string,
    ownerClientId: string | undefined,
    update: (db: DatabaseConnection, current: PromptSubmissionRecord) => void,
  ): Promise<PromptSubmissionRecord> {
    return this.transaction((db) => {
      const current = this.requireFrom(db, promptId);
      this.assertLease(current, editLeaseId, ownerClientId);
      update(db, current);
      return this.requireFrom(db, promptId);
    });
  }

  private nextTime(record: PromptSubmissionRecord): number {
    return Math.max(this.now(), record.updatedAt + 1);
  }

  private transaction<T>(
    operation: (db: DatabaseConnection) => T,
    afterCommit?: (result: T) => void,
  ): Promise<T> {
    return runWriteTransaction(this.db, operation, afterCommit);
  }
}

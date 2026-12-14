import { readUndo, saveUndo } from "../../services/session/rewind-undo.js";
import { assistantUsageHistory } from "./usage-history.js";
import { applyMessagePatch } from "./message-patch.js";
import {
  decodeMessagePage,
  makeMessagePage,
  validateMessageIds,
} from "./pagination.js";
import { prepareModelStep } from "./store.js";
import {
  getDatabase,
  runWriteTransaction,
  schema,
  type DatabaseConnection,
} from "../../services/database/index.js";
import type {
  MessagePageOptions,
  MessagePage,
  ReasoningPart,
  CreatePartInput,
  StoreModelStepInput,
  CommitModelStepResult,
  CommitCompactionResult,
  Message,
  MessageStore,
  MessageWithParts,
  MessageScopeFilter,
  Part,
  TextPart,
  UpdateMessagePatch,
  UpdatePartPatch,
  UpdatePartCondition,
  StoreCompactionInput,
} from "./types.js";
import { isModelContextPart, MODEL_CONTEXT_RUNTIME_KIND } from "./origin.js";

interface MessageRow {
  readonly rewound_at: string | null;
  readonly id: string;
  readonly session_id: string;
  readonly context_scope_id: string | null;
  readonly role: Message["role"];
  readonly agent: string | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly data: string;
}

interface PartRow {
  readonly id: string;
  readonly message_id: string;
  readonly session_id: string;
  readonly type: Part["type"];
  readonly order_index: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly data: string;
}

interface DatabaseMessageStoreOptions {
  readonly db?: DatabaseConnection;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function messageTimestamps(message: Message): {
  readonly createdAt: number;
  readonly updatedAt: number;
} {
  return {
    createdAt: message.time.created,
    updatedAt: message.time.updated ?? message.time.created,
  };
}

function messageToRowData(message: Message): string {
  return JSON.stringify(message);
}

function partToRowData(part: Part): string {
  return JSON.stringify(part);
}

function rowToMessage(row: Pick<MessageRow, "data">): Message {
  return JSON.parse(row.data) as Message;
}

function rowToPart(row: PartRow): Part {
  return JSON.parse(row.data) as Part;
}

function messageAgent(message: Message): string | null {
  return "agent" in message ? (message.agent ?? null) : null;
}

function messageContextScope(message: Message): string | null {
  return message.contextScopeId ?? null;
}

/** Allocate after the visible history of this scope, inside its write transaction. */
export function nextHistoryCreatedAt(
  db: DatabaseConnection,
  sessionId: string,
  scope: string | undefined,
  now: number,
): number {
  const last = db
    .prepare<{
      created_at: number;
    }>(
      "SELECT created_at FROM message WHERE session_id = ? AND context_scope_id IS ? AND rewound_at IS NULL ORDER BY created_at DESC LIMIT 1",
    )
    .get(sessionId, scope ?? null);
  return last ? Math.max(now, last.created_at + 1) : now;
}

/** Append within the caller's write transaction, including compound history operations. */
export function insertMessageRow(
  db: DatabaseConnection,
  message: Message,
): void {
  const { createdAt, updatedAt } = messageTimestamps(message);
  db.prepare(
    `INSERT INTO ${schema.message.tableName}
     (id, session_id, context_scope_id, role, agent, created_at, updated_at, data)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    message.id,
    message.sessionId,
    messageContextScope(message),
    message.role,
    messageAgent(message),
    createdAt,
    updatedAt,
    messageToRowData(message),
  );
}

export function insertPartRow(
  db: DatabaseConnection,
  part: Part,
  at: number,
): void {
  db.prepare(
    `INSERT INTO ${schema.part.tableName}
     (id, message_id, session_id, type, order_index, created_at, updated_at, data)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    part.id,
    part.messageId,
    part.sessionId,
    part.type,
    part.orderIndex,
    at,
    at,
    partToRowData(part),
  );
}

/** Ordered message reads can also participate in a caller's synchronous transaction. */
export function* readSessionMessages(
  db: DatabaseConnection,
  sessionId: string,
  scope?: MessageScopeFilter,
  role?: Message["role"],
  ids?: readonly string[],
): Generator<MessageWithParts> {
  const clauses = ["session_id = ?", "rewound_at IS NULL"];
  const params = [sessionId];
  if (ids) {
    clauses.push("id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(ids));
  }
  if (scope !== undefined) {
    if (scope.contextScopeId === undefined) {
      clauses.push("context_scope_id IS NULL");
    } else {
      clauses.push("context_scope_id = ?");
      params.push(scope.contextScopeId);
    }
  }
  if (role !== undefined) {
    clauses.push("role = ?");
    params.push(role);
  }
  const rows = db
    .prepare<MessageRow>(
      `SELECT * FROM ${schema.message.tableName} WHERE ${clauses.join(" AND ")}
     ORDER BY created_at, rowid`,
    )
    .all(...params);
  const parts = db.prepare<PartRow>(
    `SELECT * FROM ${schema.part.tableName} WHERE message_id = ? ORDER BY order_index`,
  );
  for (const row of rows) {
    yield { info: rowToMessage(row), parts: parts.all(row.id).map(rowToPart) };
  }
}

/** Mark only the still-visible main history; rowid breaks timestamp ties just as model history does. */
export function markMessagesRewound(
  tx: DatabaseConnection,
  sessionId: string,
  fromMessageId: string,
  rewoundAt: string,
): string[] {
  return tx
    .prepare<{ id: string; created_at: number; position: number }>(
      `UPDATE message SET rewound_at = ?
     WHERE session_id = ? AND context_scope_id IS NULL AND rewound_at IS NULL
       AND (created_at, rowid) >= (
         SELECT created_at, rowid FROM message
         WHERE session_id = ? AND id = ? AND context_scope_id IS NULL AND rewound_at IS NULL)
     RETURNING id, created_at, rowid AS position`,
    )
    .all(rewoundAt, sessionId, sessionId, fromMessageId)
    .sort((a, b) => a.created_at - b.created_at || a.position - b.position)
    .map((row) => row.id);
}

export function createDatabaseMessageStore(
  options: DatabaseMessageStoreOptions = {},
): MessageStore {
  const db = options.db ?? getDatabase();

  async function withAsyncBoundary<T>(operation: () => T): Promise<T> {
    await Promise.resolve();
    return operation();
  }

  function withImmediateTransaction<T>(operation: () => T): Promise<T> {
    return runWriteTransaction(db, operation);
  }

  function touchMessage(messageId: string, updatedAt: number): void {
    const existing = getMessageRow(messageId);
    if (!existing) {
      return;
    }
    const message = rowToMessage(existing);
    const updated = {
      ...message,
      time: {
        ...message.time,
        updated: updatedAt,
      },
    } as Message;
    updateMessageRow(updated);
  }

  function updateMessageRow(message: Message): void {
    const timestamps = messageTimestamps(message);
    db.prepare(
      `UPDATE ${schema.message.tableName}
       SET context_scope_id = ?, role = ?, agent = ?, created_at = ?, updated_at = ?, data = ?
       WHERE id = ?`,
    ).run(
      messageContextScope(message),
      message.role,
      messageAgent(message),
      timestamps.createdAt,
      timestamps.updatedAt,
      messageToRowData(message),
      message.id,
    );
  }

  function getMessageRow(messageId: string): MessageRow | undefined {
    return db
      .prepare<MessageRow>(
        `SELECT * FROM ${schema.message.tableName} WHERE id = ?`,
      )
      .get(messageId);
  }

  function nextOrderIndex(messageId: string): number {
    const row = db
      .prepare<{ next_index: number | null }>(
        `SELECT COALESCE(MAX(order_index) + 1, 0) AS next_index
         FROM ${schema.part.tableName}
         WHERE message_id = ?`,
      )
      .get(messageId);
    return row?.next_index ?? 0;
  }

  function hydrateRows(rows: MessageRow[]): MessageWithParts[] {
    if (rows.length === 0) return [];
    const allParts = db
      .prepare<PartRow>(
        `SELECT * FROM ${schema.part.tableName} WHERE message_id IN (${rows.map(() => "?").join(",")}) ORDER BY order_index ASC`,
      )
      .all(...rows.map((row) => row.id));
    const grouped = new Map<string, Part[]>();
    for (const row of allParts) {
      const entries = grouped.get(row.message_id) ?? [];
      entries.push(rowToPart(row));
      grouped.set(row.message_id, entries);
    }
    return rows.map((row) => ({
      info: rowToMessage(row),
      parts: grouped.get(row.id) ?? [],
    }));
  }

  function listPage(
    sessionId: string,
    options: MessagePageOptions = {},
    runId?: string,
  ): Promise<MessagePage> {
    return withAsyncBoundary(() => {
      const { limit, cursor, direction } = decodeMessagePage(
        sessionId,
        options,
        runId,
      );
      const clauses = ["session_id = ?", "rewound_at IS NULL"];
      const params: (string | number)[] = [sessionId];
      if (options.positionedForTranscript) {
        // An explicit empty request list belongs to a new step awaiting admission.
        // Historical assistant messages can have no request metadata at all.
        clauses.push(`NOT (role = 'assistant'
          AND COALESCE(json_array_length(data, '$.modelRequests'), -1) = 0
          AND json_extract(data, '$.error') IS NULL
          AND json_extract(data, '$.time.completed') IS NULL)`);
        clauses.push(`NOT EXISTS (
          SELECT 1 FROM current_run_input AS i JOIN run_ledger AS r ON r.run_id = i.run_id
          WHERE i.message_id = message.id AND json_extract(i.data, '$.firstAttemptRequestId') IS NULL
            AND (i.source <> 'user-steer' OR
              (json_extract(i.data, '$.closedAt') IS NULL AND r.inputs_closed_at IS NULL
                AND r.status IN ('pending','running')))
        )`);
      }
      if (options.scope !== undefined) {
        if (options.scope.contextScopeId === undefined)
          clauses.push("context_scope_id IS NULL");
        else {
          clauses.push("context_scope_id = ?");
          params.push(options.scope.contextScopeId);
        }
      }
      if (runId !== undefined) {
        params.push(runId);
        const window = options.includeRunSummaries;
        if (window === undefined) {
          clauses.push("json_extract(data, '$.runId') = ?");
        } else {
          // Request start belongs to the execution even when the summary commit
          // and the following execution start share a millisecond.
          const at = `COALESCE((SELECT json_extract(request.value, '$.startedAt')
            FROM json_each(${schema.message.tableName}.data, '$.modelRequests') AS request
            WHERE json_extract(request.value, '$.purpose') = 'context-summary' LIMIT 1), created_at)`;
          const bounds = [`${at} >= ?`];
          params.push(window.startedAt);
          if (window.completedAt !== undefined) {
            bounds.push(`${at} <= ?`);
            params.push(window.completedAt);
          }
          if (window.nextStartedAt !== undefined) {
            bounds.push(`${at} < ?`);
            params.push(window.nextStartedAt);
          }
          clauses.push(`(json_extract(data, '$.runId') = ? OR
            (json_extract(data, '$.runId') IS NULL AND ${bounds.join(" AND ")}
             AND EXISTS (SELECT 1 FROM ${schema.part.tableName} AS summary
               WHERE summary.message_id = ${schema.message.tableName}.id
               AND summary.type = 'text'
               AND json_extract(summary.data, '$.metadata.kind') = 'context-summary')))`);
        }
      }
      if (cursor !== undefined) {
        clauses.push(
          `(created_at, id) ${direction === "before" ? "<" : ">"} (?, ?)`,
        );
        params.push(cursor.createdAt, cursor.id);
      }
      const rows = db
        .prepare<MessageRow>(
          `SELECT * FROM ${schema.message.tableName} WHERE ${clauses.join(" AND ")} ORDER BY created_at ${direction === "before" ? "DESC" : "ASC"}, id ${direction === "before" ? "DESC" : "ASC"} LIMIT ?`,
        )
        .all(...params, limit + 1);
      const hydrated = hydrateRows(rows.slice(0, limit));
      // The extra row proves hasMore; its potentially large parts are not returned.
      const sentinel = rows.at(limit);
      if (sentinel) hydrated.push({ info: rowToMessage(sentinel), parts: [] });
      return makeMessagePage(sessionId, options, hydrated, limit, runId);
    });
  }

  return {
    markRewound(sessionId, fromMessageId, rewoundAt): Promise<string[]> {
      return runWriteTransaction(db, (tx) =>
        markMessagesRewound(tx, sessionId, fromMessageId, rewoundAt),
      );
    },
    listPageBySession: listPage,
    listPageByRun(sessionId, runId, options): Promise<MessagePage> {
      return listPage(sessionId, options, runId);
    },
    listByIds(sessionId, messageIds): Promise<MessageWithParts[]> {
      return withAsyncBoundary(() => {
        validateMessageIds(messageIds);
        if (messageIds.length === 0) return [];
        return hydrateRows(
          db
            .prepare<MessageRow>(
              `SELECT * FROM ${schema.message.tableName} WHERE session_id = ? AND rewound_at IS NULL AND id IN (${messageIds.map(() => "?").join(",")}) ORDER BY created_at ASC, id ASC`,
            )
            .all(sessionId, ...messageIds),
        );
      });
    },
    getPart(partId): Promise<Part | undefined> {
      return withAsyncBoundary(() => {
        const row = db
          .prepare<PartRow>(
            `SELECT * FROM ${schema.part.tableName} WHERE id = ?`,
          )
          .get(partId);
        return row === undefined ? undefined : rowToPart(row);
      });
    },
    saveReasoningPart(input): Promise<ReasoningPart | undefined> {
      return withImmediateTransaction(() => {
        const row = getMessageRow(input.messageId);
        if (row === undefined)
          throw new Error(`Message not found: ${input.messageId}`);
        const message = rowToMessage(row);
        if (
          input.sessionId !== undefined &&
          input.sessionId !== message.sessionId
        )
          throw new Error("Reasoning identity belongs to another session");
        const existingRow = db
          .prepare<PartRow>(
            `SELECT * FROM ${schema.part.tableName} WHERE id = ?`,
          )
          .get(input.partId);
        const existing =
          existingRow === undefined ? undefined : rowToPart(existingRow);
        if (
          existing !== undefined &&
          (existing.messageId !== input.messageId ||
            existing.type !== "reasoning")
        )
          throw new Error("Reasoning identity belongs to another part");
        if (input.text === "") return existing;
        const part: ReasoningPart = {
          ...existing,
          id: input.partId,
          messageId: message.id,
          sessionId: message.sessionId,
          contextScopeId: message.contextScopeId,
          orderIndex: existing?.orderIndex ?? nextOrderIndex(message.id),
          type: "reasoning",
          text: input.text,
          ...(input.endReason === undefined
            ? {}
            : { endReason: input.endReason }),
          metadata: {
            ...existing?.metadata,
            ...input.metadata,
            ...(input.runId === undefined ? {} : { runId: input.runId }),
          },
        };
        db.prepare(
          `INSERT INTO ${schema.part.tableName} (id, message_id, session_id, type, order_index, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data`,
        ).run(
          part.id,
          part.messageId,
          part.sessionId,
          part.type,
          part.orderIndex,
          input.updatedAt,
          input.updatedAt,
          partToRowData(part),
        );
        return clone(part);
      });
    },
    commitModelStep(
      input: StoreModelStepInput,
    ): Promise<CommitModelStepResult> {
      return withImmediateTransaction(() => {
        const row = getMessageRow(input.assistantMessageId);
        const existingParts = db
          .prepare<PartRow>(
            `SELECT * FROM ${schema.part.tableName} WHERE message_id = ? ORDER BY order_index ASC`,
          )
          .all(input.assistantMessageId)
          .map(rowToPart);
        const prepared = prepareModelStep(
          row === undefined ? undefined : rowToMessage(row),
          existingParts,
          input,
        );
        for (const part of prepared.updatedParts) {
          db.prepare(
            `UPDATE ${schema.part.tableName} SET data = ?, updated_at = ? WHERE id = ?`,
          ).run(partToRowData(part), input.completedAt, part.id);
        }
        for (const part of prepared.insertedParts) {
          insertPartRow(db, part, input.completedAt);
        }
        updateMessageRow(prepared.result.message);
        return clone(prepared.result);
      });
    },
    insertMessage(message, appendToHistory): Promise<Message> {
      return withImmediateTransaction(() => {
        const saved = appendToHistory
          ? {
              ...message,
              time: {
                ...message.time,
                created: nextHistoryCreatedAt(
                  db,
                  message.sessionId,
                  message.contextScopeId,
                  message.time.created,
                ),
              },
            }
          : message;
        insertMessageRow(db, saved);
        return saved;
      });
    },

    getMessage(messageId: string): Promise<Message | undefined> {
      return withAsyncBoundary(() => {
        const row = getMessageRow(messageId);
        return row ? clone(rowToMessage(row)) : undefined;
      });
    },

    updateMessage(
      messageId: string,
      patch: UpdateMessagePatch,
    ): Promise<Message> {
      return withImmediateTransaction(() => {
        const row = getMessageRow(messageId);
        if (!row) {
          throw new Error(`Message not found: ${messageId}`);
        }
        const updated = applyMessagePatch(rowToMessage(row), patch);
        updateMessageRow(updated);
        return clone(updated);
      });
    },

    appendPart(input: {
      readonly message: Message;
      readonly partId: string;
      readonly data: CreatePartInput;
      readonly updatedAt: number;
    }): Promise<Part> {
      return withImmediateTransaction(() => {
        const row = getMessageRow(input.message.id);
        if (!row) {
          throw new Error(`Message not found: ${input.message.id}`);
        }
        const part = {
          contextScopeId: input.message.contextScopeId,
          id: input.partId,
          messageId: input.message.id,
          sessionId: input.message.sessionId,
          orderIndex: nextOrderIndex(input.message.id),
          ...input.data,
        } as Part;
        insertPartRow(db, part, input.updatedAt);
        touchMessage(input.message.id, input.updatedAt);
        return clone(part);
      });
    },

    appendModelContextPart(input: {
      readonly messageId: string;
      readonly partId: string;
      readonly text: string;
      readonly updatedAt: number;
    }): Promise<{ readonly inserted: boolean; readonly part: TextPart }> {
      return withImmediateTransaction(() => {
        const messageRow = getMessageRow(input.messageId);
        if (!messageRow) {
          throw new Error(`Message not found: ${input.messageId}`);
        }
        const message = rowToMessage(messageRow);
        const existing = db
          .prepare<PartRow>(
            `SELECT * FROM ${schema.part.tableName}
               WHERE message_id = ? ORDER BY order_index ASC`,
          )
          .all(input.messageId)
          .map(rowToPart)
          .find(isModelContextPart);
        if (existing?.type === "text") {
          return { inserted: false, part: clone(existing) };
        }
        const part: TextPart = {
          contextScopeId: message.contextScopeId,
          id: input.partId,
          messageId: input.messageId,
          metadata: { kind: MODEL_CONTEXT_RUNTIME_KIND },
          orderIndex: nextOrderIndex(input.messageId),
          sessionId: message.sessionId,
          synthetic: true,
          text: input.text,
          type: "text",
        };
        insertPartRow(db, part, input.updatedAt);
        touchMessage(input.messageId, input.updatedAt);
        return { inserted: true, part: clone(part) };
      });
    },

    updatePart(
      partId: string,
      patch: Omit<UpdatePartPatch, "delta">,
      updatedAt: number,
      condition?: UpdatePartCondition,
    ): Promise<Part> {
      return withImmediateTransaction(() => {
        const row = db
          .prepare<PartRow>(
            `SELECT * FROM ${schema.part.tableName} WHERE id = ?`,
          )
          .get(partId);
        if (!row) {
          throw new Error(`Part not found: ${partId}`);
        }
        const existing = rowToPart(row);
        if (
          condition?.ifToolUnfinished &&
          (existing.type !== "tool" ||
            (existing.state.status !== "pending" &&
              existing.state.status !== "running"))
        )
          return clone(existing);
        const updated = { ...existing, ...patch } as Part;
        db.prepare(
          `UPDATE ${schema.part.tableName}
           SET type = ?, order_index = ?, updated_at = ?, data = ?
           WHERE id = ?`,
        ).run(
          updated.type,
          updated.orderIndex,
          updatedAt,
          partToRowData(updated),
          partId,
        );
        touchMessage(updated.messageId, updatedAt);
        return clone(updated);
      });
    },

    commitCompaction(
      input: StoreCompactionInput,
    ): Promise<CommitCompactionResult | undefined> {
      return withImmediateTransaction(() => {
        input.signal?.throwIfAborted();
        const expectedPartIds = new Set(
          input.expectedParts.map((part) => part.id),
        );
        if (expectedPartIds.size !== input.expectedParts.length) {
          throw new Error("Compaction expected parts contain duplicate ids");
        }
        for (const expected of input.expectedMessages ?? []) {
          if (
            expected.info.sessionId !== input.sessionId ||
            expected.info.contextScopeId !== input.contextScopeId
          ) {
            throw new Error(
              `Compaction message belongs to another scope: ${expected.info.id}`,
            );
          }
          const row = getMessageRow(expected.info.id);
          if (
            row?.rewound_at !== null ||
            row.data !== messageToRowData(expected.info)
          ) {
            return undefined;
          }
          const currentParts = db
            .prepare<PartRow>(
              `SELECT * FROM ${schema.part.tableName} WHERE message_id = ? ORDER BY order_index`,
            )
            .all(expected.info.id);
          if (
            currentParts.length !== expected.parts.length ||
            currentParts.some(
              (part, index) =>
                part.data !== partToRowData(expected.parts[index]),
            )
          ) {
            return undefined;
          }
        }
        const targets: Part[] = [];
        for (const expectedPart of input.expectedParts) {
          if (
            expectedPart.sessionId !== input.sessionId ||
            expectedPart.contextScopeId !== input.contextScopeId
          ) {
            throw new Error(
              `Compaction part belongs to another scope: ${expectedPart.id}`,
            );
          }
          const row = db
            .prepare<PartRow>(
              `SELECT p.* FROM ${schema.part.tableName} p JOIN ${schema.message.tableName} m ON m.id=p.message_id
               WHERE p.id=? AND m.rewound_at IS NULL`,
            )
            .get(expectedPart.id);
          if (!row) {
            return undefined;
          }
          const part = rowToPart(row);
          if (
            part.sessionId !== input.sessionId ||
            part.contextScopeId !== input.contextScopeId
          ) {
            throw new Error(
              `Compaction part belongs to another scope: ${expectedPart.id}`,
            );
          }
          if (
            part.time?.compacted !== undefined ||
            partToRowData(part) !== partToRowData(expectedPart)
          ) {
            return undefined;
          }
          targets.push(part);
        }

        let summaryPart: TextPart | undefined;
        if (input.summary !== undefined) {
          insertMessageRow(db, input.summary.message);
          summaryPart = {
            contextScopeId: input.summary.message.contextScopeId,
            id: input.summary.partId,
            messageId: input.summary.message.id,
            orderIndex: 0,
            sessionId: input.summary.message.sessionId,
            ...input.summary.data,
          };
          insertPartRow(db, summaryPart, input.updatedAt);
        }

        const updatedParts = targets.map((part) => {
          const updated = {
            ...part,
            time: { ...part.time, compacted: input.compactedAt },
          } as Part;
          db.prepare(
            `UPDATE ${schema.part.tableName}
               SET type = ?, order_index = ?, updated_at = ?, data = ?
               WHERE id = ?`,
          ).run(
            updated.type,
            updated.orderIndex,
            input.updatedAt,
            partToRowData(updated),
            updated.id,
          );
          touchMessage(updated.messageId, input.updatedAt);
          return clone(updated);
        });

        if (!input.contextScopeId) {
          const undo = readUndo(db, input.sessionId);
          if (undo) {
            if (input.summary) undo.summaryIds.push(input.summary.message.id);
            for (const part of updatedParts) undo.partIds.push(part.id);
            saveUndo(db, input.sessionId, undo);
          }
        }
        return {
          ...(input.summary === undefined || summaryPart?.type !== "text"
            ? {}
            : {
                summary: {
                  message: clone(input.summary.message),
                  part: clone(summaryPart),
                },
              }),
          updatedParts,
        };
      });
    },

    listModelUsage(sessionId, scope) {
      return withAsyncBoundary(() => {
        // Keep transcripts (and large tool outputs) out of this status query.
        const messages = db
          .prepare<Pick<MessageRow, "data">>(
            `SELECT data FROM ${schema.message.tableName}
           WHERE session_id = ? AND context_scope_id IS ? AND role = 'assistant'
             AND rewound_at IS NULL ORDER BY created_at, rowid`,
          )
          .all(sessionId, scope.contextScopeId ?? null);
        const legacyParts = db.prepare<{
          summary: number;
          usage: string | null;
        }>(
          `SELECT type = 'text' AND json_extract(data, '$.metadata.kind') = 'context-summary' AS summary,
             data -> '$.metadata.tokenUsage' AS usage
           FROM ${schema.part.tableName} WHERE message_id = ? ORDER BY order_index`,
        );
        return messages.flatMap((row) => {
          const info = rowToMessage(row);
          if (info.role !== "assistant") return [];
          return assistantUsageHistory(info, () =>
            legacyParts.all(info.id).map((part) => ({
              isSummary: part.summary === 1,
              metadata:
                part.usage === null
                  ? undefined
                  : { tokenUsage: JSON.parse(part.usage) as unknown },
            })),
          );
        });
      });
    },

    listBySession(
      sessionId: string,
      options?: MessageScopeFilter,
    ): Promise<MessageWithParts[]> {
      return withAsyncBoundary(() => [
        ...readSessionMessages(db, sessionId, options),
      ]);
    },

    deleteMessage(messageId: string): Promise<void> {
      return withImmediateTransaction(() => {
        db.prepare(`DELETE FROM ${schema.message.tableName} WHERE id = ?`).run(
          messageId,
        );
      });
    },

    deleteBySession(sessionId: string): Promise<void> {
      return withImmediateTransaction(() => {
        db.prepare(
          `DELETE FROM ${schema.message.tableName} WHERE session_id = ?`,
        ).run(sessionId);
      });
    },
  };
}

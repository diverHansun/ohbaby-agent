import {
  runWriteTransaction,
  type DatabaseConnection,
} from "../database/index.js";
import { latestActiveCompactionId } from "./compaction-id.js";
import type { ReminderContext } from "./index.js";

type SampleKey = readonly [
  string,
  string | null,
  string,
  "scratch-manifest" | "active-work",
];
interface EmptySample {
  readonly anchorAssistantId: string;
  readonly sampledAt: number;
}
export interface ReminderEmptySampleStore {
  get(key: SampleKey): EmptySample | undefined;
  record(
    key: SampleKey,
    sample: EmptySample,
    signal?: AbortSignal,
  ): Promise<void>;
  deleteBySessions(sessionIds: readonly string[]): void;
}

export class InMemoryReminderEmptySampleStore implements ReminderEmptySampleStore {
  private readonly samples = new Map<string, EmptySample>();
  get(key: SampleKey): EmptySample | undefined {
    return this.samples.get(JSON.stringify(key));
  }
  record(
    key: SampleKey,
    sample: EmptySample,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!signal?.aborted) this.samples.set(JSON.stringify(key), sample);
    return Promise.resolve();
  }
  deleteBySessions(sessionIds: readonly string[]): void {
    const ids = new Set(sessionIds);
    for (const key of this.samples.keys())
      if (ids.has((JSON.parse(key) as SampleKey)[0])) this.samples.delete(key);
  }
}

export class DatabaseReminderEmptySampleStore implements ReminderEmptySampleStore {
  constructor(private readonly db: DatabaseConnection) {}
  get(key: SampleKey): EmptySample | undefined {
    const row = this.db
      .prepare<{
        value: string;
      }>(
        "SELECT value FROM app_state WHERE scope='reminder-empty-sample' AND key=?",
      )
      .get(JSON.stringify(key));
    return row && (JSON.parse(row.value) as EmptySample);
  }
  record(
    key: SampleKey,
    sample: EmptySample,
    signal?: AbortSignal,
  ): Promise<void> {
    return runWriteTransaction(this.db, (tx) => {
      if (!signal?.aborted)
        tx.prepare(
          "INSERT OR REPLACE INTO app_state(scope,key,value,updated_at) VALUES('reminder-empty-sample',?,?,?)",
        ).run(JSON.stringify(key), JSON.stringify(sample), sample.sampledAt);
    });
  }
  deleteBySessions(sessionIds: readonly string[]): void {
    this.db
      .prepare(
        "DELETE FROM app_state WHERE scope='reminder-empty-sample' AND json_extract(key,'$[0]') IN (SELECT value FROM json_each(?))",
      )
      .run(JSON.stringify(sessionIds));
  }
}

/** Visible nonempty reminders carry their own generation key. Empty samples use a projected assistant as receipt. */
export function pendingSample(
  context: ReminderContext,
  type: SampleKey[3],
  previousKey: string | undefined,
  store: ReminderEmptySampleStore,
): SampleKey | undefined {
  if (context.signal?.aborted) return;
  const generation = latestActiveCompactionId(context.history);
  if (!generation) return;
  const key: SampleKey = [
    context.sessionId,
    context.contextScopeId ?? null,
    generation,
    type,
  ];
  if (previousKey === JSON.stringify(key)) return;
  const receipt = store.get(key);
  if (
    receipt &&
    context.history.some(
      (m) =>
        m.info.role === "assistant" && m.info.id === receipt.anchorAssistantId,
    )
  )
    return;
  return key;
}

export async function recordEmptySample(
  store: ReminderEmptySampleStore,
  key: SampleKey,
  context: ReminderContext,
): Promise<void> {
  if (context.reminderAnchorId && !context.signal?.aborted)
    await store.record(
      key,
      { anchorAssistantId: context.reminderAnchorId, sampledAt: Date.now() },
      context.signal,
    );
}

import { ExecError } from "../execution/remote/protocol.js";
import { WriteVerificationError } from "../execution/remote/diagnostics.js";
import { createHash, randomUUID } from "node:crypto";
import type { ToolExecutionContext } from "../core/tool-scheduler/types.js";
import type {
  AtomicWrite,
  ToolExecutionEnvironment,
  WriteResult,
} from "../execution/types.js";
import {
  getDatabase,
  DatabaseNotInitializedError,
  runWriteTransaction,
  type DatabaseConnection,
} from "./database/index.js";

export function remoteWriteSummary(
  db: DatabaseConnection,
  sessionId: string,
  runIds?: ReadonlySet<string>,
): { retained: number; pending: number } | undefined {
  const rows = db
    .prepare<{
      run_id: string;
      status: string;
      amount: number;
    }>(
      "SELECT run_id,status,count(*) AS amount FROM remote_write WHERE session_id=? GROUP BY run_id,status",
    )
    .all(sessionId);
  let retained = 0,
    pending = 0;
  for (const row of rows) {
    if (runIds && !runIds.has(row.run_id)) continue;
    if (row.status === "pending") pending += row.amount;
    else retained += row.amount;
  }
  return retained || pending ? { retained, pending } : undefined;
}

// A child and its parent have separate histories and run IDs. Only the
// submitting call knows when the transport and journal have both settled.
const inFlight = new Set<string>();

interface PendingRemoteWrite {
  id: string;
  callId: string;
  runId: string;
  fsId: string;
  workspace: string;
  path: string;
}

export function pendingRemoteWrites(
  sessionId: string,
  options?: { excludeInFlight: boolean },
): readonly PendingRemoteWrite[] {
  let db: DatabaseConnection;
  try {
    db = getDatabase();
  } catch (error) {
    if (error instanceof DatabaseNotInitializedError) return [];
    throw error;
  }
  return db
    .prepare<PendingRemoteWrite>(
      "SELECT id,call_id AS callId,run_id AS runId,workspace,fs_id AS fsId,path FROM remote_write WHERE session_id=? AND status='pending' ORDER BY rowid DESC LIMIT 20",
    )
    .all(sessionId)
    .filter((row) => !options?.excludeInFlight || !inFlight.has(row.id));
}

function session(context: ToolExecutionContext): string {
  return context.owner?.rootSessionId ?? context.sessionId;
}

/** This journal is independent of file history and message deletion. Never persist bodies. */
export async function submitRemoteWrite(
  context: ToolExecutionContext,
  env: ToolExecutionEnvironment,
  input: AtomicWrite,
): Promise<WriteResult> {
  const id = randomUUID();
  inFlight.add(id);
  try {
    return await recordAndSubmit(id, context, env, input);
  } finally {
    inFlight.delete(id);
  }
}

async function recordAndSubmit(
  id: string,
  context: ToolExecutionContext,
  env: ToolExecutionEnvironment,
  input: AtomicWrite,
): Promise<WriteResult> {
  if (!env.workspace || env.fs.id === "local")
    throw new Error("Missing remote workspace identity");
  const db = getDatabase();
  const progress = env.approvedWrite?.progress;
  if (progress) progress.id = id;
  const bytes =
    typeof input.content === "string"
      ? Buffer.from(input.content)
      : input.content;
  const hash = createHash("sha256").update(bytes).digest("hex");
  const workspace = env.workspace;
  const runId = context.owner?.rootRunId ?? context.runId ?? "";
  await runWriteTransaction(db, (tx) =>
    tx
      .prepare(
        `INSERT INTO remote_write (id,session_id,run_id,call_id,workspace,fs_id,path,previous,size_bytes,sha256,status) VALUES (?,?,?,?,?,?,?,?,?,?,'pending')`,
      )
      .run(
        id,
        session(context),
        runId,
        context.callId,
        workspace,
        env.fs.id,
        input.filePath,
        input.previous ? JSON.stringify(input.previous) : null,
        bytes.length,
        hash,
      ),
  );
  let attempted = false;
  let written: WriteResult;
  try {
    context.signal.throwIfAborted();
    env.assertCurrent?.();
    attempted = true;
    written = await env.fs.writeAtomic({ ...input, progress });
  } catch (error) {
    // The adapter tags only a missing acknowledgement for an inline or final frame
    // as uncertain. An authorization error before dispatch cannot have committed.
    if (
      !attempted ||
      !(error instanceof ExecError && error.sent && error.outcomeUnknown)
    ) {
      await runWriteTransaction(db, (tx) =>
        tx.prepare("DELETE FROM remote_write WHERE id=?").run(id),
      );
      throw error;
    }
    // Delivery and cancellation read the same per-call facts; never manufacture
    // a public error here or project a raw executor frame into tool metadata.
    if (progress) progress.status ??= "submitted";
    throw error;
  }
  try {
    await runWriteTransaction(db, (tx) =>
      tx
        .prepare("UPDATE remote_write SET status='committed' WHERE id=?")
        .run(id),
    );
  } catch {
    const metadataWarning = [
      written.metadataWarning,
      "File committed, but the host could not update its verification record.",
    ]
      .filter(Boolean)
      .join(" ");
    if (progress) progress.metadataWarning = metadataWarning;
    return { ...written, metadataWarning };
  }
  return written;
}

/** An explicit Read must authorize the same target again, even after a restart. */
export async function verifyRemoteWrite(
  context: ToolExecutionContext,
  env: ToolExecutionEnvironment,
  filePath: string,
  id: string,
): Promise<string> {
  if (!env.workspace || !env.fs.digest)
    throw new Error("Select the original remote workspace to verify a write");
  const db = getDatabase();
  const row = db
    .prepare<{
      status: "pending" | "verified" | "committed";
      size_bytes: number;
      sha256: string;
    }>(
      `SELECT status,size_bytes,sha256 FROM remote_write WHERE id=? AND session_id=? AND workspace=? AND fs_id=? AND path=?`,
    )
    .get(id, session(context), env.workspace, env.fs.id, filePath);
  if (!row)
    throw new Error(
      "Cannot verify this write for the selected workspace and path. Check the original file. Do not replay the write.",
    );
  if (inFlight.has(id))
    throw new Error(
      "This write is still in progress. Do not replay the write.",
    );
  context.signal.throwIfAborted();
  env.assertCurrent?.();
  const original =
    row.status === "committed"
      ? "The original write was confirmed committed."
      : row.status === "verified"
        ? "The contents were previously verified to match. The original write outcome remains unknown."
        : "The original write outcome remains unknown.";
  function verificationFailed(error: unknown): never {
    if (!(error instanceof ExecError)) throw error;
    context.signal.throwIfAborted();
    env.assertCurrent?.();
    throw new WriteVerificationError(error, original);
  }
  const stat = await env.fs
    .stat(filePath, { noFollow: true })
    .catch((error: unknown) => {
      if (error instanceof ExecError && error.code === "ENOENT")
        return undefined;
      return verificationFailed(error);
    });
  context.signal.throwIfAborted();
  env.assertCurrent?.();
  if (!stat || row.status !== "pending") {
    const current = stat
      ? "Current contents were not checked."
      : "The original path does not exist now. Current contents cannot be verified.";
    return original + " " + current + " Do not replay the write.";
  }
  const approved = env.approvedRead;
  if (
    !stat.isFile() ||
    approved?.kind !== "file" ||
    approved.path !== filePath ||
    approved.identity.dev !== stat.version[0] ||
    approved.identity.ino !== stat.version[1]
  )
    throw new WriteVerificationError(
      new ExecError("VERSION_CONFLICT", "Approved read target changed"),
      original,
    );
  const matches =
    stat.size === row.size_bytes &&
    (await env.fs
      .digest(filePath, stat.version, context.signal)
      .catch(verificationFailed)) === row.sha256;
  context.signal.throwIfAborted();
  env.assertCurrent?.();
  if (!matches)
    return "Current contents differ. Original write outcome remains unknown. Do not replay the write.";
  await runWriteTransaction(db, (tx) => {
    context.signal.throwIfAborted();
    env.assertCurrent?.();
    tx.prepare(
      "UPDATE remote_write SET status='verified', verified_version=? WHERE id=? AND status='pending'",
    ).run(JSON.stringify(stat.version), id);
  });
  return "Verified current contents match exactly. Original write outcome remains unknown. Do not replay the write.";
}

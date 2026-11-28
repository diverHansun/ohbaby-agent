import path from "node:path";
import type { Session } from "../services/session/types.js";
import { isDefaultDirectory } from "./default-directory.js";
import {
  ensureSessionStorage,
  resolveSessionStorageDir,
  SCRATCH_DIR,
} from "./session-storage.js";

type OwnerRecord = Pick<Session, "id" | "sideChat" | "parentId" | "isSubagent">;

export async function resolveSessionOwnerId(
  session: OwnerRecord,
  lookup: (id: string) => Promise<OwnerRecord | undefined | null>,
): Promise<string> {
  let current = session;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(current.id)) throw new Error("Session owner cycle");
    seen.add(current.id);
    const parent = current.sideChat?.mainSessionId ?? current.parentId;
    if (!parent) {
      if (current.isSubagent) throw new Error("Subagent has no parent");
      return current.id;
    }
    const record = await lookup(parent);
    if (record?.id !== parent) throw new Error("Session owner not found");
    current = record;
  }
}

export interface SessionExecutionTarget {
  readonly ownerId: string;
  readonly routeDirectory: string;
  readonly useScratch: boolean;
}

export function sessionExecutionTarget(
  ownerId: string,
  routeDirectory: string,
  workspaceDirectory?: string | null,
): SessionExecutionTarget {
  return {
    ownerId,
    routeDirectory,
    useScratch: !workspaceDirectory && isDefaultDirectory(routeDirectory),
  };
}

/** Queries can compute the execution path without creating any directories. */
export function resolveExecutionDirectory(
  target: SessionExecutionTarget,
): string {
  return target.useScratch
    ? path.join(resolveSessionStorageDir(target.ownerId), SCRATCH_DIR)
    : target.routeDirectory;
}

export async function prepareExecutionDirectory(
  target: SessionExecutionTarget,
): Promise<string> {
  return target.useScratch
    ? path.join(await ensureSessionStorage(target.ownerId), SCRATCH_DIR)
    : target.routeDirectory;
}

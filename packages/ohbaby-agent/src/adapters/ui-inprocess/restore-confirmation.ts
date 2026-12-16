import { createHash, randomUUID } from "node:crypto";
import { REWIND_CONFIRMATION_REQUIRED_ERROR_CODE } from "ohbaby-sdk";
import type {
  UiRewindConfirmation,
  UiRewindPlanScope,
  UiPreviewRewindResult,
} from "ohbaby-sdk";
import {
  classifyDenylistedPath,
  classifySensitivePath,
} from "../../sandbox/denylist.js";
import {
  rewindConflict,
  type FilePlan,
} from "../../services/file-history/restore.js";

export interface RestorePlan {
  sessionId: string;
  direction: "rewind" | "undo";
  revision: number;
  history: unknown;
  items: FilePlan["items"];
  preview?: UiPreviewRewindResult;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Bind the displayed operations to history and file identities. Never include
// current bytes or the digest of a sensitive file read during verification.
function describe(
  plan: RestorePlan,
): UiPreviewRewindResult & UiRewindPlanScope {
  const { sessionId, direction, revision, items, history, preview } = plan;
  const sensitiveAccess: UiRewindPlanScope["sensitiveAccess"][number][] = [];
  const directDeletes: UiRewindPlanScope["directDeletes"][number][] = [];
  const conditionalDeletes: UiRewindPlanScope["conditionalDeletes"][number][] =
    [];
  const targets = items.map(
    ({ path, version, target, expected, unavailable, conflict, mode }) => {
      if (unavailable) return { path, unavailable };
      const sensitive = Boolean(
        classifySensitivePath(path) ?? classifyDenylistedPath(path),
      );
      const operation =
        target === null ? "delete" : version ? "overwrite" : "create";
      if (sensitive)
        sensitiveAccess.push({
          path,
          operations: version ? ["read", operation] : [operation],
        });
      if (operation === "delete") directDeletes.push({ path, sensitive });
      if (operation === "create")
        conditionalDeletes.push({
          path,
          sensitive,
          condition: "restore_failed",
        });
      return { path, version, operation, mode, conflict, target, expected };
    },
  );
  const scope = {
    direction,
    revision,
    sensitiveAccess,
    directDeletes,
    conditionalDeletes,
  };
  return {
    ...scope,
    changedFileCount: items.length,
    conflicts: preview?.conflicts ?? [],
    unavailable: preview?.unavailable ?? [],
    planHash: digest({ sessionId, history, targets, scope }),
  };
}

function requiresConfirmation(plan: UiRewindPlanScope): boolean {
  return Boolean(
    plan.sensitiveAccess.length ||
    plan.directDeletes.length ||
    plan.conditionalDeletes.length,
  );
}

export class RestoreConfirmations {
  private readonly pending = new Map<
    string,
    { fingerprint: string; planHash: string }
  >();

  clear(sessionId: string): void {
    this.pending.delete(sessionId);
  }

  preview(plan: RestorePlan): UiPreviewRewindResult {
    const result = describe(plan);
    this.clear(plan.sessionId);
    if (!requiresConfirmation(result))
      return { ...result, planHash: plan.preview?.planHash ?? result.planHash };
    const planHash = digest([result.planHash, randomUUID()]);
    this.pending.set(plan.sessionId, {
      fingerprint: result.planHash,
      planHash,
    });
    return { ...result, planHash };
  }

  consume(plan: RestorePlan, input: UiRewindConfirmation): void {
    const current = describe(plan);
    if (!requiresConfirmation(current)) {
      if (
        input.confirmed ||
        (plan.preview && plan.preview.planHash !== input.planHash)
      )
        throw rewindConflict();
      return;
    }
    if (input.confirmed !== true || !input.planHash) {
      throw Object.assign(
        new Error(
          "Review and confirm sensitive file access and deletions before restoring files.",
        ),
        { code: REWIND_CONFIRMATION_REQUIRED_ERROR_CODE },
      );
    }
    const pending = this.pending.get(plan.sessionId);
    if (
      input.planHash !== pending?.planHash ||
      current.planHash !== pending.fingerprint
    )
      throw rewindConflict();
    this.clear(plan.sessionId);
  }
}

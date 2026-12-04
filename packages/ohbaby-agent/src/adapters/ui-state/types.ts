import type {
  UiPermissionRequest,
  UiRun,
  UiRunStatus,
  UiSession,
  UiSnapshot,
} from "ohbaby-sdk";
import type { RunLedger } from "../../runtime/run-ledger/index.js";

export interface UiStateStore {
  /** Ledger backing this projection; the runtime owns its lifecycle writes. */
  readonly runLedger?: RunLedger;
  readonly requiresServiceManagersForWrites?: boolean;
  hasRun?(runId: string): Promise<boolean>;
  getActiveSessionId(): Promise<string | null>;
  getSessionIndex(): Promise<readonly Omit<UiSession, "messages">[]>;
  readSnapshot(): Promise<UiSnapshot>;
  readSessionSettings?(
    sessionId: string,
  ): Pick<UiSession, "executionMode" | "permissionLevel"> | undefined;
  updateSessionSettings?(
    sessionId: string,
    patch: Pick<UiSession, "executionMode" | "permissionLevel">,
  ): UiSession;
  getSession(sessionId: string): Promise<UiSession | undefined>;
  upsertSession(session: UiSession): Promise<void>;
  removeSession?(sessionId: string): Promise<void>;
  setActiveSessionId(sessionId: string | null): Promise<void>;
  addRun(run: UiRun): Promise<void>;
  updateRun(run: UiRun): Promise<void>;
  upsertPermission(request: UiPermissionRequest): Promise<void>;
  removePermission(requestId: string): Promise<void>;
  setStatus(status: UiRunStatus): Promise<void>;
  updateStatusForActiveSession(
    sessionId: string | null,
    updater: (status: UiRunStatus) => UiRunStatus | undefined,
  ): UiRunStatus | undefined;
}

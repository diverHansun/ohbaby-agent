import { DatabaseReminderEmptySampleStore } from "../services/reminder/empty-sample-store.js";
import {
  isOwnerProcessAlive,
  isValidOwnerPid,
} from "../utils/process-owner.js";
import { ShellJobRecoveryNotFoundError } from "../shell-jobs/recovery.js";
import { ShellJobRecovery } from "../shell-jobs/recovery.js";
import { readProcessIdentity } from "../shell/process-identity.js";
import { DatabaseShellJobStore } from "../shell-jobs/store.js";
import {
  isLocalPrimarySession,
  isUserFacingSession,
} from "../services/session/types.js";
import type {
  InstanceSettingsReader,
  InstanceSettingsControl,
} from "../services/settings/reader.js";
import {
  collectCleanup,
  createShutdownOptions,
  type ShutdownOptions,
  type CleanupResult,
} from "../runtime/shutdown.js";
import { createSessionExecutionRecovery } from "../runtime/execution-recovery/session.js";
import { deleteOrphanSideChats } from "../services/session/orphan-side-chats.js";
import { sessionFilesCleanupFailed } from "../observability/index.js";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type {
  UiBackendClient,
  UiMarkSessionSeenInput,
  UiRewindClient,
  UiSubagentInstanceSnapshot,
  UiSubagentStopResult,
} from "ohbaby-sdk";
import { createBus, type BusInstance } from "../bus/index.js";
import {
  DatabaseSubagentExecutionStore,
  DatabaseSubagentInstanceStore,
} from "../agents/index.js";
import {
  createDatabaseMessageStore,
  createMessageManager,
} from "../core/message/index.js";
import { canonicalDirectory } from "../paths/default-directory.js";
import { Project } from "../project/index.js";
import { resolveDefaultDirectory, resolveOhbabyHome } from "../paths/index.js";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
  type DatabaseConnection,
} from "../services/database/index.js";
import {
  clearDefaultDirectoryWorkspaceBindings,
  createDatabaseSessionStore,
  createSessionManager,
  applySessionWorkspaceMove,
  markSessionSeen,
  type SessionWorkspaceMovePlan,
} from "../services/session/index.js";
import { createSqliteGoalPersistence } from "../goals/index.js";
import { createDatabaseRunLedger } from "../runtime/run-ledger/index.js";
import {
  DatabaseCurrentRunInputStore,
  DatabasePromptSubmissionStore,
} from "../runtime/prompt-scheduler/index.js";
import type { HookExecutor } from "../runtime/run-manager/index.js";
import {
  createSnapshotHookExecutor,
  GitSnapshotEngine,
  SnapshotHookExecutionError,
  SnapshotService,
  SnapshotStore,
} from "../snapshot/index.js";
import type { SnapshotHookExecutorOptions } from "../snapshot/index.js";
import { isSearchableMessage } from "../services/session/search-visibility.js";
import { createInProcessUiBackendClient } from "./ui-inprocess.js";
import type {
  InProcessUiBackendClient,
  InProcessUiBackendOptions,
  UiPromptQueueExecutionPort,
} from "./ui-inprocess.js";
import type { ReadExitItems } from "./ui-inprocess/exit-items.js";
import { createPersistentUiStateStore } from "./ui-state/index.js";
import {
  resolveStartupSession,
  type StartupSessionMode,
} from "./ui-startup-session.js";

export interface PersistentUiBackendOptions extends Omit<
  InProcessUiBackendOptions,
  | "afterPromptSubmitSettled"
  | "bus"
  | "beforePromptSubmit"
  | "goalPersistence"
  | "reminderEmptySampleStore"
  | "hookExecutor"
  | "messageManager"
  | "runLedger"
  | "sessionManager"
  | "stateStore"
> {
  readonly bus?: BusInstance;
  readonly dbPath?: string;
  readonly enableSnapshots?: boolean;
  readonly hookExecutor?: HookExecutor;
  readonly snapshotService?: SnapshotService;
  readonly storageRoot?: string;
  readonly resumeSessionId?: string;
  readonly startupSessionMode?: StartupSessionMode;
}

export interface PersistentUiBackendClient
  extends
    Omit<UiBackendClient, keyof UiRewindClient>,
    UiRewindClient,
    UiPromptQueueExecutionPort,
    InstanceSettingsReader,
    InstanceSettingsControl {
  listSubagentExecutions: NonNullable<
    UiBackendClient["listSubagentExecutions"]
  >;
  markSessionSeen: NonNullable<UiBackendClient["markSessionSeen"]>;
  listShellJobs: NonNullable<UiBackendClient["listShellJobs"]>;
  getShellJobOutput: NonNullable<UiBackendClient["getShellJobOutput"]>;
  readShellJobLog: NonNullable<UiBackendClient["readShellJobLog"]>;
  stopShellJob: NonNullable<UiBackendClient["stopShellJob"]>;
  abandonShellJob: NonNullable<UiBackendClient["abandonShellJob"]>;
  listSubagentInstances: NonNullable<UiBackendClient["listSubagentInstances"]>;
  stopSubagent: NonNullable<UiBackendClient["stopSubagent"]>;
  getSubagentExecutionView: NonNullable<
    UiBackendClient["getSubagentExecutionView"]
  >;
  getSubagentConversationView: NonNullable<
    UiBackendClient["getSubagentConversationView"]
  >;
  retainSubagentConversation: NonNullable<
    UiBackendClient["retainSubagentConversation"]
  >;
  releaseSubagentConversation: NonNullable<
    UiBackendClient["releaseSubagentConversation"]
  >;
  reserveSessionDeletion: InProcessUiBackendClient["reserveSessionDeletion"];
  preflightSideChatShell(sessionId: string): Promise<void>;
  releaseSideChatShell(sessionId: string): void;
  initialize(): Promise<void>;
  initializeSession(sessionId: string): Promise<void>;
  /**
   * Commits a project change whose queued prompts this workspace takes over:
   * the binding and the queue move in one write, then the queue is re-read.
   */
  adoptSessionWorkspaceMove(plan: SessionWorkspaceMovePlan): Promise<void>;
  notifyRemoteWorkspaceChanged: InProcessUiBackendClient["notifyRemoteWorkspaceChanged"];
  getLocalActiveRunId(sessionId: string): Promise<string | undefined>;
  getActivityReasons(): Promise<readonly string[]>;
  /**
   * Resolves to a synchronous reader of the work that exiting affects. Call it
   * in the same tick that closes admission, after every workspace is prepared.
   * An empty list is verified idle; undefined means it could not be verified.
   */
  prepareExitItems(): Promise<ReadExitItems>;
  getSharedActivityReasons(): Promise<readonly string[]>;
  closeAdmission(): void;
  dispose(options?: ShutdownOptions): Promise<CleanupResult>;
}

/** Stored roots may use either the resolved or the real path of the default workspace. */
function defaultDirectoryForms(): readonly string[] {
  const directory = resolveDefaultDirectory();
  try {
    return [directory, realpathSync.native(directory)];
  } catch {
    return [directory];
  }
}

function numericNow(now?: () => Date): () => number {
  return () => (now?.() ?? new Date()).getTime();
}

function createBackendOwnerId(): string {
  return `backend_${String(process.pid)}_${randomUUID()}`;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function composeHookExecutors(
  executors: readonly (HookExecutor | undefined)[],
): HookExecutor | undefined {
  const active = executors.filter(
    (executor): executor is HookExecutor => executor !== undefined,
  );
  if (active.length === 0) {
    return undefined;
  }
  if (active.length === 1) {
    return active[0];
  }

  return {
    async execute(point, context): Promise<void> {
      let firstError: Error | undefined;
      let snapshotError: SnapshotHookExecutionError | undefined;
      for (const executor of active) {
        try {
          await executor.execute(point, context);
        } catch (error) {
          const normalized = toError(error);
          firstError ??= normalized;
          if (
            snapshotError === undefined &&
            normalized instanceof SnapshotHookExecutionError
          ) {
            snapshotError = normalized;
          }
        }
      }
      if (snapshotError !== undefined) {
        throw snapshotError;
      }
      if (firstError !== undefined) {
        throw firstError;
      }
    },
  };
}

function resolveSnapshotRoot(
  storageRoot: string | undefined,
): string | undefined {
  return storageRoot === undefined
    ? undefined
    : path.dirname(path.resolve(storageRoot));
}

function createDefaultSnapshotService(input: {
  readonly db: DatabaseConnection;
  readonly runLedger: ReturnType<typeof createDatabaseRunLedger>;
  readonly storageRoot?: string;
  readonly now: () => number;
}): SnapshotService {
  return new SnapshotService({
    activeWriterChecker: async ({ checkpoint }) =>
      (await input.runLedger.getActiveRuns(checkpoint.sessionId)).some(
        (run) => run.runId !== checkpoint.runId,
      ),
    diffEngine: new GitSnapshotEngine({
      snapshotRoot: resolveSnapshotRoot(input.storageRoot),
    }),
    now: input.now,
    store: new SnapshotStore({ db: input.db }),
  });
}

function createSnapshotExecutor(input: {
  readonly db: DatabaseConnection;
  readonly enabled: boolean;
  readonly now: () => number;
  readonly runLedger: ReturnType<typeof createDatabaseRunLedger>;
  readonly service?: SnapshotService;
  readonly storageRoot?: string;
}): HookExecutor | undefined {
  if (!input.enabled) {
    return undefined;
  }

  const service =
    input.service ??
    createDefaultSnapshotService({
      db: input.db,
      now: input.now,
      runLedger: input.runLedger,
      storageRoot: input.storageRoot,
    });
  const options: SnapshotHookExecutorOptions = {
    service,
    workspaceSource: "sandbox",
  };
  return createSnapshotHookExecutor(options);
}

function withStartupRecovery(
  client: InProcessUiBackendClient,
  recovery: Promise<unknown>,
  releaseGoalOwner: () => Promise<void>,
): Omit<
  PersistentUiBackendClient,
  | "adoptSessionWorkspaceMove"
  | "getActivityReasons"
  | "getSharedActivityReasons"
  | "markSessionSeen"
> {
  let recovered = false;
  let startupFailureReported = false;
  const startup = recovery.then(() => {
    recovered = true;
  });
  // Eager startup may fail before the first API call; keep its rejection for
  // ready()/dispose() while observing it immediately to avoid an orphan promise.
  void startup.catch(() => undefined);
  async function ready(): Promise<void> {
    try {
      await startup;
    } catch (error) {
      startupFailureReported = true;
      throw error;
    }
  }

  return {
    notifyRemoteWorkspaceChanged(session): void {
      client.notifyRemoteWorkspaceChanged(session);
    },
    reserveSessionDeletion: (roots) => client.reserveSessionDeletion(roots),
    getLocalActiveRunId: (id) => client.getLocalActiveRunId(id),
    async preflightSideChatShell(sessionId): Promise<void> {
      await ready();
      await client.preflightSideChatShell(sessionId);
    },
    releaseSideChatShell: (sessionId): void => {
      client.releaseSideChatShell(sessionId);
    },
    notifySettingsChanged: (domains) => client.notifySettingsChanged(domains),
    reconnectSettingsMcp: () => client.reconnectSettingsMcp(),
    getSettingsMcpStatus: () => client.getSettingsMcpStatus(),
    getSettingsSkills: () => client.getSettingsSkills(),
    getSettingsAgents: () => client.getSettingsAgents(),
    async listShellJobs(
      input,
    ): ReturnType<InProcessUiBackendClient["listShellJobs"]> {
      await ready();
      return client.listShellJobs(input);
    },
    async getShellJobOutput(
      input,
    ): ReturnType<InProcessUiBackendClient["getShellJobOutput"]> {
      await ready();
      return client.getShellJobOutput(input);
    },
    async readShellJobLog(
      input,
    ): ReturnType<InProcessUiBackendClient["readShellJobLog"]> {
      await ready();
      return client.readShellJobLog(input);
    },
    async stopShellJob(
      input,
      beforeAccept?: () => void,
    ): ReturnType<InProcessUiBackendClient["stopShellJob"]> {
      await ready();
      return client.stopShellJob(input, beforeAccept);
    },
    async abandonShellJob(
      input,
      beforeAccept?: () => void,
    ): ReturnType<InProcessUiBackendClient["abandonShellJob"]> {
      await ready();
      return client.abandonShellJob(input, beforeAccept);
    },
    async listSubagentInstances(input): Promise<UiSubagentInstanceSnapshot> {
      await ready();
      return client.listSubagentInstances(input);
    },
    async stopSubagent(input): Promise<UiSubagentStopResult> {
      await ready();
      return client.stopSubagent(input);
    },
    async listSubagentExecutions(
      input,
    ): ReturnType<InProcessUiBackendClient["listSubagentExecutions"]> {
      await ready();
      return client.listSubagentExecutions(input);
    },
    async getSubagentExecutionView(
      input,
    ): ReturnType<InProcessUiBackendClient["getSubagentExecutionView"]> {
      await ready();
      return client.getSubagentExecutionView(input);
    },
    async getSubagentConversationView(
      input,
    ): ReturnType<InProcessUiBackendClient["getSubagentConversationView"]> {
      await ready();
      return client.getSubagentConversationView(input);
    },
    async retainSubagentConversation(
      input,
    ): ReturnType<InProcessUiBackendClient["retainSubagentConversation"]> {
      await ready();
      return client.retainSubagentConversation(input);
    },
    async releaseSubagentConversation(
      input,
    ): ReturnType<InProcessUiBackendClient["releaseSubagentConversation"]> {
      await ready();
      return client.releaseSubagentConversation(input);
    },
    async getSessionView(
      input,
    ): ReturnType<InProcessUiBackendClient["getSessionView"]> {
      await ready();
      return client.getSessionView(input);
    },
    async getSessionHistory(
      input,
    ): ReturnType<InProcessUiBackendClient["getSessionHistory"]> {
      await ready();
      return client.getSessionHistory(input);
    },
    async getSessionControl(
      input,
    ): ReturnType<InProcessUiBackendClient["getSessionControl"]> {
      await ready();
      return client.getSessionControl(input);
    },
    async getPromptReceipt(
      input,
    ): ReturnType<InProcessUiBackendClient["getPromptReceipt"]> {
      await ready();
      return client.getPromptReceipt(input);
    },
    async assertSessionRoutable(sessionId): Promise<void> {
      await ready();
      await client.assertSessionRoutable(sessionId);
    },
    async initializeSession(sessionId): Promise<void> {
      await ready();
      await client.initializeSession(sessionId);
    },
    async initialize(): Promise<void> {
      await ready();
      await client.initialize();
    },
    async prepareExitItems(): Promise<ReadExitItems> {
      try {
        // Not ready(): this check must not mark a startup failure as reported.
        await startup;
        return await client.prepareExitItems();
      } catch {
        return () => undefined;
      }
    },
    closeAdmission: (): void => {
      client.closeAdmission();
    },
    dispose(
      shutdown: ShutdownOptions = createShutdownOptions(),
    ): Promise<CleanupResult> {
      client.closeAdmission();
      return collectCleanup(shutdown, {
        startup: async () => {
          try {
            await startup;
          } catch (error) {
            if (!startupFailureReported) throw error;
          }
        },
        backend: async () => {
          const result = await client.dispose(shutdown);
          if (result.status === "confirmed") await releaseGoalOwner();
          return result;
        },
      });
    },
    async getSessionIndex(): ReturnType<UiBackendClient["getSessionIndex"]> {
      await ready();
      return client.getSessionIndex();
    },
    async getSelectedSessionId(): ReturnType<
      UiBackendClient["getSelectedSessionId"]
    > {
      await ready();
      return client.getSelectedSessionId();
    },
    async createSession(input): ReturnType<UiBackendClient["createSession"]> {
      await ready();
      return client.createSession(input);
    },
    async selectSession(
      sessionId,
    ): ReturnType<UiBackendClient["selectSession"]> {
      await ready();
      return client.selectSession(sessionId);
    },
    async getPermissionSnapshot(
      input,
    ): ReturnType<UiBackendClient["getPermissionSnapshot"]> {
      await ready();
      return client.getPermissionSnapshot(input);
    },
    subscribePermissionEvents(
      handler,
      onError,
    ): ReturnType<UiBackendClient["subscribePermissionEvents"]> {
      return client.subscribePermissionEvents(handler, onError);
    },
    async getSnapshot(): ReturnType<UiBackendClient["getSnapshot"]> {
      await ready();
      return client.getSnapshot();
    },
    async getContextWindowUsage(
      input,
    ): ReturnType<UiBackendClient["getContextWindowUsage"]> {
      await ready();
      return client.getContextWindowUsage(input);
    },
    subscribeEvents(handler): ReturnType<UiBackendClient["subscribeEvents"]> {
      return client.subscribeEvents(handler);
    },
    async listCommands(query): ReturnType<UiBackendClient["listCommands"]> {
      await ready();
      return client.listCommands(query);
    },
    async readPromptImage(
      sessionId,
      messageId,
      imageId,
    ): ReturnType<NonNullable<UiBackendClient["readPromptImage"]>> {
      await ready();
      return client.readPromptImage(sessionId, messageId, imageId);
    },
    async submitPromptAccepted(
      text,
      submitOptions,
    ): ReturnType<UiBackendClient["submitPromptAccepted"]> {
      await ready();
      return client.submitPromptAccepted(text, submitOptions);
    },
    async submitPromptAndWait(
      text,
      submitOptions,
    ): ReturnType<UiBackendClient["submitPromptAndWait"]> {
      await ready();
      return client.submitPromptAndWait(text, submitOptions);
    },
    async resendSteerInput(
      input,
    ): ReturnType<UiBackendClient["resendSteerInput"]> {
      await ready();
      return client.resendSteerInput(input);
    },
    async resendSteerInputForOwner(
      input,
      trustedOwnerClientId,
      expectedSessionId,
    ): ReturnType<UiPromptQueueExecutionPort["resendSteerInputForOwner"]> {
      await ready();
      return client.resendSteerInputForOwner(
        input,
        trustedOwnerClientId,
        expectedSessionId,
      );
    },
    async resubmitRetainedPrompt(
      input,
    ): ReturnType<InProcessUiBackendClient["resubmitRetainedPrompt"]> {
      await ready();
      return client.resubmitRetainedPrompt(input);
    },
    async resubmitRetainedPromptForOwner(
      input,
      trustedOwnerClientId,
    ): ReturnType<InProcessUiBackendClient["resubmitRetainedPromptForOwner"]> {
      await ready();
      return client.resubmitRetainedPromptForOwner(input, trustedOwnerClientId);
    },
    async editQueuedPrompt(
      input,
    ): ReturnType<UiBackendClient["editQueuedPrompt"]> {
      await ready();
      return client.editQueuedPrompt(input);
    },
    async editQueuedPromptForOwner(
      input,
      trustedOwnerClientId,
    ): ReturnType<UiPromptQueueExecutionPort["editQueuedPromptForOwner"]> {
      await ready();
      return client.editQueuedPromptForOwner(input, trustedOwnerClientId);
    },
    async steerQueuedPrompt(
      input,
    ): ReturnType<UiBackendClient["steerQueuedPrompt"]> {
      await ready();
      return client.steerQueuedPrompt(input);
    },
    async steerQueuedPromptForOwner(
      input,
      trustedOwnerClientId,
    ): ReturnType<UiPromptQueueExecutionPort["steerQueuedPromptForOwner"]> {
      await ready();
      return client.steerQueuedPromptForOwner(input, trustedOwnerClientId);
    },
    async cancelQueuedPrompt(
      input,
    ): ReturnType<UiBackendClient["cancelQueuedPrompt"]> {
      await ready();
      return client.cancelQueuedPrompt(input);
    },
    async cancelQueuedPromptForOwner(
      input,
      trustedOwnerClientId,
    ): ReturnType<UiPromptQueueExecutionPort["cancelQueuedPromptForOwner"]> {
      await ready();
      return client.cancelQueuedPromptForOwner(input, trustedOwnerClientId);
    },
    async acquirePromptEditLease(
      input,
    ): ReturnType<UiBackendClient["acquirePromptEditLease"]> {
      await ready();
      return client.acquirePromptEditLease(input);
    },
    async acquirePromptEditLeaseForOwner(
      input,
      trustedOwnerClientId,
    ): ReturnType<
      UiPromptQueueExecutionPort["acquirePromptEditLeaseForOwner"]
    > {
      await ready();
      return client.acquirePromptEditLeaseForOwner(input, trustedOwnerClientId);
    },
    async renewPromptEditLease(
      input,
    ): ReturnType<UiBackendClient["renewPromptEditLease"]> {
      await ready();
      return client.renewPromptEditLease(input);
    },
    async renewPromptEditLeaseForOwner(
      input,
      trustedOwnerClientId,
    ): ReturnType<UiPromptQueueExecutionPort["renewPromptEditLeaseForOwner"]> {
      await ready();
      return client.renewPromptEditLeaseForOwner(input, trustedOwnerClientId);
    },
    async releasePromptEditLease(
      input,
    ): ReturnType<UiBackendClient["releasePromptEditLease"]> {
      await ready();
      return client.releasePromptEditLease(input);
    },
    async releasePromptEditLeaseForOwner(
      input,
      trustedOwnerClientId,
    ): ReturnType<
      UiPromptQueueExecutionPort["releasePromptEditLeaseForOwner"]
    > {
      await ready();
      return client.releasePromptEditLeaseForOwner(input, trustedOwnerClientId);
    },
    async waitForPrompt(
      promptId,
      waitOptions,
    ): ReturnType<UiBackendClient["waitForPrompt"]> {
      await ready();
      return client.waitForPrompt(promptId, waitOptions);
    },
    async compactSession(
      compactOptions,
    ): ReturnType<UiBackendClient["compactSession"]> {
      await ready();
      return client.compactSession(compactOptions);
    },
    async updateSessionReasoning(
      input,
    ): ReturnType<UiBackendClient["updateSessionReasoning"]> {
      await ready();
      return client.updateSessionReasoning(input);
    },
    async renameSession(input): ReturnType<UiBackendClient["renameSession"]> {
      await ready();
      return client.renameSession(input);
    },
    async updateSessionModel(
      input,
    ): ReturnType<UiBackendClient["updateSessionModel"]> {
      await ready();
      return client.updateSessionModel(input);
    },
    async selectDefaultModel(
      entryId,
    ): ReturnType<UiBackendClient["selectDefaultModel"]> {
      await ready();
      return client.selectDefaultModel(entryId);
    },
    async selectSubagentModel(
      input,
    ): ReturnType<UiBackendClient["selectSubagentModel"]> {
      await ready();
      return client.selectSubagentModel(input);
    },
    async forkSession(input): ReturnType<UiBackendClient["forkSession"]> {
      await ready();
      return client.forkSession(input);
    },

    async previewRewind(
      input,
    ): ReturnType<InProcessUiBackendClient["previewRewind"]> {
      await ready();
      return client.previewRewind(input);
    },
    async checkUndoRewind(
      input,
    ): ReturnType<InProcessUiBackendClient["checkUndoRewind"]> {
      await ready();
      return client.checkUndoRewind(input);
    },
    async undoRewind(
      input,
    ): ReturnType<InProcessUiBackendClient["undoRewind"]> {
      await ready();
      return client.undoRewind(input);
    },
    async rewindSession(input): ReturnType<UiBackendClient["rewindSession"]> {
      await ready();
      return client.rewindSession(input);
    },
    async rewindSessionForOwner(
      input,
      trustedOwnerClientId,
    ): ReturnType<UiPromptQueueExecutionPort["rewindSessionForOwner"]> {
      await ready();
      return client.rewindSessionForOwner(input, trustedOwnerClientId);
    },
    async openSideChat(input): ReturnType<UiBackendClient["openSideChat"]> {
      await ready();
      return client.openSideChat(input);
    },
    async listSideChats(input): ReturnType<UiBackendClient["listSideChats"]> {
      await ready();
      return client.listSideChats(input);
    },
    async closeSideChat(input): ReturnType<UiBackendClient["closeSideChat"]> {
      await ready();
      return client.closeSideChat(input);
    },
    async archiveSession(input): ReturnType<UiBackendClient["archiveSession"]> {
      await ready();
      return client.archiveSession(input);
    },
    async exportSession(input): ReturnType<UiBackendClient["exportSession"]> {
      await ready();
      return client.exportSession(input);
    },
    async probeModelContextWindow(
      input,
    ): ReturnType<UiBackendClient["probeModelContextWindow"]> {
      await ready();
      return client.probeModelContextWindow(input);
    },
    async connectModel(input): ReturnType<UiBackendClient["connectModel"]> {
      await ready();
      return client.connectModel(input);
    },
    async setSearchApiKey(
      input,
    ): ReturnType<UiBackendClient["setSearchApiKey"]> {
      await ready();
      return client.setSearchApiKey(input);
    },
    async setPermission(input): ReturnType<UiBackendClient["setPermission"]> {
      await ready();
      return client.setPermission(input);
    },
    async getCurrentModel(
      input,
    ): ReturnType<UiBackendClient["getCurrentModel"]> {
      await ready();
      return client.getCurrentModel(input);
    },
    async executeCommand(
      invocation,
      execution,
    ): ReturnType<UiBackendClient["executeCommand"]> {
      await ready();
      return execution === undefined
        ? client.executeCommand(invocation)
        : client.executeCommand(invocation, execution);
    },
    respondPermission(
      requestId,
      response,
      context,
    ): ReturnType<UiBackendClient["respondPermission"]> {
      return recovered
        ? client.respondPermission(requestId, response, context)
        : ready().then(() =>
            client.respondPermission(requestId, response, context),
          );
    },
    async respondInteraction(
      interactionId,
      response,
    ): ReturnType<UiBackendClient["respondInteraction"]> {
      await ready();
      return client.respondInteraction(interactionId, response);
    },
    async abortRun(runId): ReturnType<UiBackendClient["abortRun"]> {
      await ready();
      return client.abortRun(runId);
    },
  };
}

async function resolvePersistentStartupSession(input: {
  readonly mode: StartupSessionMode;
  readonly projectRoot: string;
  readonly stateStore: ReturnType<typeof createPersistentUiStateStore>;
  readonly sessionManager: ReturnType<typeof createSessionManager>;
}): Promise<void> {
  if (input.mode.type === "fresh") {
    return;
  }
  const candidates = (
    await input.sessionManager.listByWorkingDirectory(input.projectRoot, {
      status: "active",
    })
  ).map((session) => ({
    id: session.id,
    kind: isUserFacingSession(session)
      ? ("primary" as const)
      : ("temporary" as const),
    updatedAt: session.updatedAt,
  }));
  const sessionId = resolveStartupSession(input.mode, candidates);
  if (sessionId === null) {
    return;
  }
  const session = (await input.stateStore.getSessionIndex()).find(
    (item) => item.id === sessionId,
  );
  if (!session) {
    throw new Error(`Session not found: ${sessionId} in current project`);
  }
  await input.stateStore.setActiveSessionId(sessionId);
}

function resolveStartupSessionMode(
  options: PersistentUiBackendOptions,
): StartupSessionMode {
  if (options.startupSessionMode !== undefined) {
    return options.startupSessionMode;
  }
  if (options.resumeSessionId !== undefined) {
    return { type: "resume", sessionId: options.resumeSessionId };
  }
  return { type: "fresh" };
}

/** Only other daemon processes can block this process's offline upgrade. */
function knownDaemonWriterPids(): number[] {
  try {
    const raw = readFileSync(
      path.join(resolveOhbabyHome(), "server", "daemon.pid"),
      "utf8",
    );
    const record: unknown = JSON.parse(raw);
    const pid =
      typeof record === "object" && record !== null && "pid" in record
        ? record.pid
        : undefined;
    return typeof pid === "number" &&
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      pid !== process.pid
      ? [pid]
      : [];
  } catch {
    return [];
  }
}

export function createPersistentUiBackendClient(
  options: PersistentUiBackendOptions = {},
): PersistentUiBackendClient {
  const now = numericNow(options.now);
  initDatabase({
    dbPath: options.dbPath,
    now,
    knownWriterPids: knownDaemonWriterPids(),
  });
  const db = getDatabase();
  clearDefaultDirectoryWorkspaceBindings(db, defaultDirectoryForms());
  const bus = options.bus ?? createBus();
  const messageManager = createMessageManager({
    bus,
    now,
    store: createDatabaseMessageStore({ db }),
  });
  const sessionManager = createSessionManager({
    bus,
    messageCleaner: {
      removeMessages(sessionId: string): Promise<void> {
        return messageManager.removeMessages(sessionId);
      },
    },
    now,
    projectResolver: Project,
    store: createDatabaseSessionStore({ db }),
  });
  const backendOwnerId = createBackendOwnerId();
  const runLedger = createDatabaseRunLedger({
    db,
    now,
    ownerId: backendOwnerId,
    ownerPid: process.pid,
  });
  const subagentInstanceStore = new DatabaseSubagentInstanceStore({ db });
  const subagentExecutionStore = new DatabaseSubagentExecutionStore({ db });
  const startupSessionMode = resolveStartupSessionMode(options);
  const projectRoot = canonicalDirectory(
    options.workdir ?? options.projectDirectory ?? process.cwd(),
  );
  const shellJobStore = new DatabaseShellJobStore({ db });
  const stateStore = createPersistentUiStateStore({
    shellJobStore,
    initialActiveSessionId: null,
    messageManager,
    projectRoot: () => Promise.resolve(projectRoot),
    runLedger,
    sessionManager,
  });
  const hookExecutor = composeHookExecutors([
    options.hookExecutor,
    createSnapshotExecutor({
      db,
      enabled: options.enableSnapshots === true,
      now,
      runLedger,
      service: options.snapshotService,
      storageRoot: options.storageRoot,
    }),
  ]);
  const promptScopeKey = projectRoot;
  const currentRunInputStore = new DatabaseCurrentRunInputStore({ db, now });
  const promptSubmissionStore = new DatabasePromptSubmissionStore({
    logger: options.logger,
    db,
    now,
    ownerId: backendOwnerId,
    ownerPid: process.pid,
  });
  const recoverSessionExecution = createSessionExecutionRecovery({
    runs: runLedger,
    prompts: promptSubmissionStore,
    inputs: currentRunInputStore,
    executions: subagentExecutionStore,
    instances: subagentInstanceStore,
    messages: messageManager,
    scopeKey: promptScopeKey,
    ownerId: backendOwnerId,
    now,
  });
  // These are startup/retry outcomes, not input-delivery state. Reads never retry recovery.
  const recoveryFailures = new Map<string, unknown>();
  async function recoverExecutionSession(sessionId: string): Promise<boolean> {
    try {
      const changed = await recoverSessionExecution(sessionId);
      recoveryFailures.delete(sessionId);
      return changed;
    } catch (error) {
      recoveryFailures.set(sessionId, error);
      throw error;
    }
  }
  const deletedSessionFiles = {
    snapshotRoot: resolveSnapshotRoot(options.storageRoot),
    log: (error: unknown): void =>
      options.logger?.emit(sessionFilesCleanupFailed, { error }),
  };
  const startupReady = Promise.resolve().then(async () => {
    const identity = await readProcessIdentity(process.pid);
    const recovery = new ShellJobRecovery({
      trackSourceCleanup: true,
      store: shellJobStore,
      backend: {
        ownerId: backendOwnerId,
        pid: process.pid,
        startToken: identity.state === "present" ? identity.startToken : null,
      },
    });
    for (const row of shellJobStore.listUnsettled()) {
      try {
        await recovery.recover(row.jobId);
      } catch (error) {
        if (
          !(error instanceof ShellJobRecoveryNotFoundError) ||
          shellJobStore.get(row.jobId)
        )
          throw error;
      }
    }
    await deleteOrphanSideChats(db, undefined, deletedSessionFiles);
    const sessions = await sessionManager.listByWorkingDirectory(projectRoot, {
      status: "active",
    });
    // Recover roots independently. Explicit entry retries failed scopes; reads stay pure.
    await Promise.allSettled(
      sessions
        .filter(isLocalPrimarySession)
        .map((session) => recoverExecutionSession(session.id)),
    );
    await resolvePersistentStartupSession({
      mode: startupSessionMode,
      projectRoot,
      sessionManager,
      stateStore,
    });
  });

  const goalPersistence = createSqliteGoalPersistence(db, now, backendOwnerId);
  const inProcessClient = createInProcessUiBackendClient({
    isSearchableMessage: (sessionId, messageId) =>
      isSearchableMessage(sessionId, messageId, db),
    sideChatStorage: { db, deletedSessionFiles },
    closeSideChatInWorkspace: options.closeSideChatInWorkspace,
    preflightSideChatInWorkspace: options.preflightSideChatInWorkspace,
    releaseSideChatShellInWorkspace: options.releaseSideChatShellInWorkspace,
    agentManager: options.agentManager,
    bus,
    ...(options.createSubagentId
      ? { createSubagentId: options.createSubagentId }
      : {}),
    createLLMClient: options.createLLMClient,
    createRunId: options.createRunId,
    createPromptUserMessageId: () => `message_${randomUUID()}`,
    goalPersistence,
    hookExecutor,
    initialSnapshot: options.initialSnapshot,
    startupPermission: options.startupPermission,
    startupReady,
    llmClient: options.llmClient,
    silentModelMetadataRefresh: options.silentModelMetadataRefresh,
    logger: options.logger,
    diagnosticsFilePath: options.diagnosticsFilePath,
    messageManager,
    now: options.now,
    projectDirectory: options.projectDirectory,
    promptScopeKey,
    recoverExecutionSession,
    assertExecutionRecoveryReady(sessionId): void {
      if (recoveryFailures.has(sessionId))
        throw recoveryFailures.get(sessionId);
    },
    promptQueueOwnerClientId: backendOwnerId,
    currentRunInputStore,
    promptSubmissionStore,
    runLedger,
    sessionManager,
    stateStore,
    streamBridge: options.streamBridge,
    subagentInstanceStore,
    reminderEmptySampleStore: new DatabaseReminderEmptySampleStore(db),
    subagentExecutionStore,
    shellJobStore,
    daemonJobOwners: options.daemonJobOwners,
    subagentOwnerId: backendOwnerId,
    subagentOwnerPid: process.pid,
    workdir: projectRoot,
  });
  const client = withStartupRecovery(inProcessClient, startupReady, () =>
    goalPersistence.releaseOwner(),
  );
  return Object.assign(client, {
    async markSessionSeen({
      sessionId,
      endedAt,
    }: UiMarkSessionSeenInput): Promise<void> {
      await startupReady;
      await markSessionSeen(sessionId, Date.parse(endedAt), db);
    },
    async getActivityReasons(): Promise<readonly string[]> {
      await startupReady;
      const prompts = promptSubmissionStore.listOwnedUnfinished(promptScopeKey);
      // Steer leaves the durable queue before the current run consumes it.
      // Include its identity so a manual stop cannot reuse an earlier consent.
      const pending = await Promise.all(
        prompts.flatMap(({ runId }) =>
          runId ? [currentRunInputStore.listPending(runId)] : [],
        ),
      );
      return [
        ...inProcessClient.getActivityReasons(),
        ...prompts.map(
          ({ promptId, sessionId, status }) =>
            `${status} prompt ${promptId} (session ${sessionId})`,
        ),
        ...pending.flatMap((inputs) =>
          inputs
            .filter(({ source }) => source === "user-steer")
            .map(({ sourceId }) => `Pending Steer ${sourceId}`),
        ),
      ];
    },
    async getSharedActivityReasons(): Promise<readonly string[]> {
      const runs = await runLedger.getActiveRuns();
      // A standalone TUI can be between runs when a desktop update checks
      // the database. Only maintenance cares about work outside this daemon.
      const pending = db
        .prepare<{
          prompt_id: string;
          owner_pid: number;
        }>(
          "SELECT prompt_id, owner_pid FROM prompt_submission WHERE owner_pid <> ? AND status IN ('queued', 'starting', 'running')",
        )
        .all(process.pid);
      return [
        ...runs
          .filter(
            ({ ownerPid }) =>
              isValidOwnerPid(ownerPid) && isOwnerProcessAlive(ownerPid),
          )
          .map(
            ({ runId, sessionId }) =>
              `Active run ${runId} (session ${sessionId})`,
          ),
        ...pending
          .filter(
            (row) =>
              isValidOwnerPid(row.owner_pid) &&
              isOwnerProcessAlive(row.owner_pid),
          )
          .map((row) => `Pending prompt ${row.prompt_id}`),
      ];
    },
    async adoptSessionWorkspaceMove(
      plan: SessionWorkspaceMovePlan,
    ): Promise<void> {
      // Startup recovery owns this scope's queue until it has finished.
      await startupReady;
      await promptSubmissionStore.adoptQueuedSession({
        sessionId: plan.sessionId,
        scopeKey: promptScopeKey,
        beforeAdopt: () => {
          applySessionWorkspaceMove(db, plan, now(), promptScopeKey);
        },
      });
      inProcessClient.wakePromptQueue();
    },
  });
}

export { closeDatabase as closePersistentUiBackendDatabase };

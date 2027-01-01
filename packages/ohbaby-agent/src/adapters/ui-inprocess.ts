import { remoteWorkspaceSummary } from "../services/session/remote-binding.js";
import { connections as sshConnections } from "../execution/ssh/index.js";
import {
  verifiedSshSelection,
  initialWorkspaceAdmission,
} from "../host/ssh-workspaces.js";
import { canWakeShellJob } from "../shell-jobs/store.js";
import { approveRestorePlan } from "./ui-inprocess/restore-plan.js";
import { parsePromptImages, isUiPermissionLevel } from "ohbaby-sdk";
import {
  attachPromptImages,
  discardPromptImages,
  promptImageDigest,
  savePromptImages,
  uiPromptImageParts,
  type PromptImageRef,
} from "../services/prompt-images.js";
import { readSessionMedia } from "../services/session-media.js";
import { readLinkedImage } from "../services/session-storage.js";
import { overlayShellJobFacts } from "./ui-state/persistent-store.js";
import { ShellJobProjection } from "./ui-inprocess/shell-jobs.js";
import { ShellJobReader } from "../shell-jobs/reader.js";
import { InMemoryShellJobStore } from "../shell-jobs/store.js";
import { createBackgroundTaskWakeup } from "./ui-inprocess/background-task-wakeup.js";
import { processOwnerId } from "../utils/process-owner.js";
import {
  effectiveSessionSettings,
  isUserFacingSession,
} from "../services/session/types.js";
import { createSessionSubagentSupervisor } from "../agents/subagents/session-supervisor.js";
import { listSessionExecutions } from "../agents/subagents/continuation-coordinator.js";
import { createSubagentWakeup } from "./ui-inprocess/subagent-wakeup.js";
import { createSubagentDelivery } from "../agents/subagents/delivery.js";
import { SubagentInstanceProjection } from "./ui-inprocess/subagent-instances.js";
import type {
  SubagentStatusResult,
  SubagentStopResult,
} from "../agents/subagents/types.js";
import { AgentRegistry } from "../agents/registry.js";
import { loadAgentConfigWithOrigins } from "../config/agents/loaders.js";
import {
  readSettingsMcpStatus,
  readSettingsSkills,
  readSettingsAgents,
  type InstanceSettingsReader,
  type InstanceSettingsControl,
} from "../services/settings/reader.js";
import {
  promptInputText,
  slashSkillUsage,
  slashSubmission,
  legacySlashBody,
  publicNamingSource,
} from "../skill/usage.js";
import { expandSlashSkill } from "../skill/slash-expansion.js";
import {
  collectCleanup,
  createShutdownOptions,
  type ShutdownOptions,
  type CleanupResult,
} from "../runtime/shutdown.js";
import {
  withRewindWriter,
  captureRewindPeerGuard,
  readRewindCut,
  fullyRewoundRuns,
  commitRewind,
  type RewindChange,
  rewindQueue,
  stopForRewind,
} from "./ui-inprocess/session-rewind.js";
import { readUndoCut, commitUndo } from "./ui-inprocess/session-undo.js";
import { rewindMetadata } from "./ui-state/rewind.js";
import {
  applyFilePlan,
  cleanupFileHistory,
  planRewindFiles,
  planUndoFiles,
  rewindConflict,
  type RewindAccess,
  type RewindFile,
} from "../services/file-history/index.js";
import { remoteWriteSummary } from "../services/remote-writes.js";
import { assertRewindShellOwners } from "../services/session/rewind-shell.js";
import { forkSession } from "./ui-inprocess/session-fork.js";
import { KeyLockManager } from "../services/storage/lock-manager.js";
import { SessionExecutionGate } from "./session-execution.js";
import {
  openSideChat,
  listSideChats,
  sideChatsForMain,
  stopSideChatWork,
  SIDE_CHAT_ID_PREFIX,
} from "./ui-inprocess/side-chat.js";

import {
  archiveIdleRoot,
  SessionArchiveError,
  deleteSideChatSession,
} from "../services/session/archive.js";
import { cleanupDeletedSessionFiles } from "../services/session/archive-files.js";
import {
  readActiveMainSession,
  readSessionRow,
} from "../services/session/database-store.js";
import type { DatabaseConnection } from "../services/database/index.js";
import { SideChatUnsupportedError } from "../services/session/errors.js";
import { exportSession } from "../services/session-export/index.js";
import { getAgentPackageVersion } from "../package-version.js";
import { projectUnconsumedSteers } from "./ui-inprocess/steer-recovery.js";
import {
  RunFinalizationError,
  ConcurrencyRejectedError,
} from "../runtime/run-manager/errors.js";
import { SubagentConversationProjection } from "./ui-inprocess/subagent-conversation.js";
import { InMemorySubagentExecutionStore } from "../agents/subagents/execution-store.js";
import { createSubagentViewReader } from "./ui-inprocess/subagent-views.js";
import {
  InMemoryCurrentRunInputStore,
  type CurrentRunInputStore,
} from "../runtime/prompt-scheduler/current-run-inputs.js";
import { createCoordinatedRunLedger } from "./ui-state/coordinated-run-ledger.js";
import { createInMemoryRunLedger } from "../runtime/run-ledger/index.js";
import {
  compareRunsNewestFirst,
  SourceSessionProjection,
} from "./ui-state/source-session-projection.js";
import { runToUiRun, messageToUiMessage } from "./ui-state/persistent-store.js";
import {
  compareUiMessages,
  normalizeSessionTitle,
  projectModelActivity,
  SESSION_TITLE_MAX_LENGTH,
} from "ohbaby-sdk";
import type {
  UiSessionRecoveryClient,
  UiSessionScope,
  UiSessionView,
  UiSessionHistory,
  UiSessionControl,
  UiPromptReceiptResult,
} from "ohbaby-sdk";
import type { ResolveRequestReasoningOptions } from "ohbaby-llm";
import { validateReasoningConfig, modelProfileRouteKey } from "ohbaby-llm";
import type { ReasoningConfig } from "ohbaby-llm";
import { resolveRequestReasoning } from "ohbaby-llm";
import { normalizeSessionReasoning } from "../services/session/session-reasoning.js";
import { reasoningCapabilityView } from "../services/llm-model/reasoning-view.js";
import {
  currentDiscoveryState,
  modelEntryDiscoveryState,
} from "../config/llm/apply-active-model-config.js";
import {
  coordinateModelConfig,
  settingsConfigVersion,
  type SettingsConfigVersions,
} from "../config/llm/config-coordination.js";
import {
  createModelClientPool,
  type ResolvedModelClient,
} from "./ui-inprocess/model-client-pool.js";
import {
  MODEL_METADATA_WAIT_MS,
  refreshModelEntryMetadataIfStale,
  type SilentModelMetadataRefreshOptions,
} from "../config/llm/metadata-refresh.js";
import { createSubagentModelResolver } from "./ui-inprocess/subagent-model.js";
import { createRunModel } from "./ui-runtime/run-model.js";
import type { RunModel } from "../core/run-model.js";
import {
  readModelDocument,
  hasCurrentDetection,
  configurationComplete,
  ModelSettingsError,
  modelEntryNumericView,
  subagentModelSummary,
} from "../config/llm/model-document.js";
import { selectModelEntry, selectSubagentModel } from "../config/llm/writer.js";
import { createPermissionProjection } from "./app-events/permission-projection.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  parseForkSessionInput,
  parseRewindSessionInput,
  parsePreviewRewindInput,
  parseUndoRewindInput,
  type UiUndoRewindInput,
  type UiRewindSkippedFile,
  type UiRewindClient,
  parseSlashCommandInput,
  resolveSlashCommand,
  REWIND_SKILL_UNAVAILABLE_ERROR_CODE,
  REWIND_TARGET_INVALID_ERROR_CODE,
  REWIND_UNDO_EXPIRED_ERROR_CODE,
  submitPromptAndWait as composeSubmitPromptAndWait,
} from "ohbaby-sdk";
import type {
  SubmitPromptOptions,
  UiSubmitPromptAndWaitOptions,
  UiWaitForPromptOptions,
  UiBackendClient,
  UiAcquirePromptEditLeaseInput,
  UiSteerQueuedPromptInput,
  UiSteerQueuedPromptResult,
  UiResendSteerInput,
  UiCancelQueuedPromptInput,
  UiEditQueuedPromptInput,
  UiResubmitRetainedPromptInput,
  UiPromptResubmissionReceipt,
  UiPromptCompletion,
  UiPromptCacheUsage,
  UiPromptEditLease,
  UiPromptReceipt,
  UiPromptSubmission,
  UiRenewPromptEditLeaseInput,
  UiReleasePromptEditLeaseInput,
  UiArchiveSessionInput,
  UiRenameSessionInput,
  UiCommandCatalog,
  UiCommandInvocation,
  UiCompactSessionOptions,
  UiCompactSessionResult,
  UiConnectModelInput,
  UiConnectModelResult,
  UiContextWindowUsage,
  UiCurrentModelConfig,
  UiEvent,
  UiEventHandler,
  UiGoal,
  UiInteractionResponse,
  UiMessage,
  UiNotice,
  UiPermissionResponse,
  UiSessionIndexEntry,
  UiSessionCreationResult,
  UiPermissionUpdate,
  UiRun,
  UiRunStatus,
  UiSetSearchApiKeyInput,
  UiSetSearchApiKeyResult,
  UiSessionGoal,
  UiSessionTodoList,
  UiSnapshot,
  UiSession,
} from "ohbaby-sdk";
import type { BusInstance } from "../bus/index.js";
import type { LLMConfig } from "ohbaby-llm";
import type { LLMClientInstance } from "ohbaby-llm";
import { createBus } from "../bus/index.js";
import type {
  CommandGoalBackend,
  CommandModelList,
  CommandModelSummary,
  CommandSessionSummary,
} from "../commands/index.js";
import { readActiveGoalId } from "../goals/persistence.js";
import { GoalService, InMemoryGoalPersistence } from "../goals/index.js";
import { executeGoalExecutionInterrupt } from "./goal-execution-control.js";
import type {
  GoalPersistencePort,
  GoalExecutionInterruptInput,
  GoalSnapshot,
  GoalTurnOutcome,
  GoalTurnTicket,
} from "../goals/index.js";
import { createCommandService } from "../commands/index.js";
import { createInteractionBroker } from "../runtime/interaction-broker/index.js";
import {
  createContextWindowUsageTracker,
  type ContextWindowUsageTracker,
} from "../core/context/index.js";
import {
  createInMemoryMessageStore,
  createMessageManager,
} from "../core/message/index.js";
import type {
  MessageManager,
  MessageWithParts,
} from "../core/message/index.js";
import type { Session as CoreSession } from "../services/session/index.js";
import {
  findSessionOwner,
  sessionExecutionTarget,
  prepareExecutionDirectory,
  resolveExecutionDirectory,
  resolveSessionOwnerId,
} from "../paths/execution-directory.js";
import { readModelUsage } from "../core/message/usage-history.js";
import { projectPromptCacheUsage } from "./ui-inprocess/prompt-cache-usage.js";
import {
  promptRecordToCompletion,
  promptRecordToUi,
  runCompletionToPromptExecutionResult,
} from "./ui-inprocess/prompt-mapper.js";
import {
  createTemporarySessionTitle,
  sessionTitleIntent,
  generateSessionTitle,
  isDefaultSessionTitle,
  isSessionInWorkingDirectory,
  resolveSessionDisplayTitle,
  sameSessionDirectory,
  SessionEvent,
  SessionMovedError,
  sessionTargetWorkingDirectory,
} from "../services/session/index.js";
import {
  createPermissionManager,
  createPermissionState,
  InvalidPermissionChoiceError,
  PermissionUnavailableError,
} from "../permission/index.js";
import type { PermissionResponse as CorePermissionResponse } from "../permission/index.js";
import {
  matchesInitialWorkspaces,
  samePrimary,
  normalizeWorkspaceSelection,
} from "../services/session/workspace-selection.js";
import { resolveWorkspaceScope } from "../services/session/workspace-directory.js";
import {
  isDefaultDirectory,
  canonicalDirectory,
} from "../paths/default-directory.js";
import { Project } from "../project/index.js";
import { IrisError } from "../utils/index.js";
import { AgentManager } from "../agents/index.js";
import {
  InMemorySubagentInstanceStore,
  type SubagentInstanceStore,
} from "../agents/index.js";
import {
  goalTodoWorkScopeId,
  recoverTodosFromMessages,
  type TodoService,
  type TodoWorkScopeId,
  type TodoWorkScopeLease,
  type TodoWriteEvent,
} from "../tools/todo.js";
import {
  SkillLoader,
  SkillRegistry,
  type SkillLogger,
} from "../skill/index.js";
import type {
  HookExecutor,
  RunCompletion,
} from "../runtime/run-manager/index.js";
import {
  SessionRunBusyError,
  type RunLedger,
} from "../runtime/run-ledger/index.js";
import type { StreamBridge } from "../runtime/stream-bridge/index.js";
import {
  InMemoryPromptSubmissionStore,
  WorkspacePromptScheduler,
  PromptSubmissionRejectedError,
  type PromptExecutionResult,
  type PromptSubmissionRecord,
  type PromptSubmissionStore,
} from "../runtime/prompt-scheduler/index.js";
import {
  cloneMessage,
  cloneRun,
  cloneSession,
  createInMemoryUiStateStore,
} from "./ui-state/index.js";
import type { UiStateStore } from "./ui-state/index.js";
import {
  configScopeForWorkspace,
  resolveInstanceConfigProjectDirectory,
  resolveSessionConfigScope,
  type SessionConfigScope,
} from "../config/session-scope.js";
import {
  createUiRuntimeComposition,
  loadConfiguredSkillDirectories,
} from "./ui-runtime/composition.js";
import { McpManager } from "../mcp/index.js";
import type { HostLocalSandboxManager } from "./ui-runtime/host-local-environment.js";
import type { UiRuntimeComposition } from "./ui-runtime/types.js";
import {
  startPermissionEventProjection,
  subscribeAppEventProjectors,
} from "./app-events/index.js";
import {
  applyActiveModelConfig,
  probeActiveModelContextWindow,
} from "../config/llm/apply-active-model-config.js";
import { ConfigError } from "ohbaby-llm";
import {
  reloadSearchConfig,
  SearchConfigError,
  setSearchApiKey as writeSearchApiKey,
} from "../config/tools/search/index.js";
import { InProcessEventRouter } from "./ui-inprocess/event-router.js";
import {
  prepareExitItems,
  type ReadExitItems,
} from "./ui-inprocess/exit-items.js";
import {
  InProcessRuntimeController,
  RuntimeSwitchPendingError,
  type RunStreamProjection,
} from "./ui-inprocess/runtime-controller.js";
import {
  isPrimarySession,
  parseUiTimestamp,
  resolveSessionForNewPrompt,
  sessionMetadataToUiSession,
  sortCoreSessionsByUpdatedAtDesc,
  sortUiSessionsByUpdatedAtDesc,
  type InProcessSessionManager,
} from "./ui-inprocess/session-controller.js";
import type { NoticeDraft } from "./ui-inprocess/types.js";
import { NOOP_LOGGER, type Logger } from "../observability/index.js";

const EMPTY_SNAPSHOT: UiSnapshot = {
  sessions: [],
  activeSessionId: null,
  runs: [],
  permissions: [],
  permission: {
    level: "default",
    mode: "auto",
    sessionRules: [],
  },
  status: {
    kind: "idle",
  },
};

type UiPermissionState = NonNullable<UiSnapshot["permission"]>;

type PromptOwner = "user" | "goal" | "subagent" | "background-task";

type InternalSubmitPromptOptions = SubmitPromptOptions & {
  readonly imageRefs?: readonly PromptImageRef[];
  readonly expectedTemporaryTitle?: string;
  readonly hasModelSnapshot?: boolean;
  readonly signal?: AbortSignal;
  readonly owner?: PromptOwner;
  readonly runtimeInput?: {
    readonly kind: "subagent-status" | "background-task-result";
    readonly sourceId: string;
    readonly body: string;
    readonly goalReminder?: string;
  };
  readonly goalId?: string;
  readonly goalTicket?: GoalTurnTicket;
  /** Display value from the same admission snapshot as goalTicket. */
  readonly displayText?: string;
  readonly reservedUserMessageId?: string;
  readonly reservedRunId?: string;
  readonly onRunStarted?: (runId: string) => Promise<void>;
};

interface ActivePromptState {
  readonly preparation: AbortController;
  stopPersistence?: Promise<void>;
  readonly owner: PromptOwner;
  readonly sessionId: string;
  readonly goalId?: string;
  readonly todoWorkScopeId?: TodoWorkScopeId;
  runId?: string;
  runReady: boolean;
}

export interface InProcessUiBackendOptions {
  /** Archive uses the owning workspace's scheduler and permission state. */
  readonly releaseSideChatShellInWorkspace?: (
    directory: string,
    sideChatId: string,
  ) => Promise<void>;
  readonly preflightSideChatInWorkspace?: (
    directory: string,
    sideChatId: string,
  ) => Promise<void>;
  readonly closeSideChatInWorkspace?: (
    directory: string,
    sideChatId: string,
  ) => Promise<void>;
  readonly sideChatStorage?: {
    readonly db: DatabaseConnection;
    readonly deletedSessionFiles: Parameters<
      typeof cleanupDeletedSessionFiles
    >[1];
  };
  readonly afterPromptSubmitSettled?: () => Promise<void> | void;
  readonly agentManager?: AgentManager;
  readonly beforePromptSubmit?: () => Promise<void> | void;
  readonly bus?: BusInstance;
  readonly createSubagentId?: () => string;
  readonly createRunId?: () => string;
  readonly createPromptUserMessageId?: () => string;
  readonly goalPersistence?: GoalPersistencePort;
  readonly hookExecutor?: HookExecutor;
  readonly initialSnapshot?: UiSnapshot;
  readonly startupPermission?: SubmitPromptOptions["initialPermission"];
  readonly startupReady?: Promise<unknown>;
  readonly recoverExecutionSession?: (
    sessionId: string,
  ) => Promise<boolean> | Promise<void>;
  readonly llmClient?: LLMClientInstance;
  readonly silentModelMetadataRefresh?: SilentModelMetadataRefreshOptions;
  readonly logger?: Logger;
  readonly diagnosticsFilePath?: string;
  readonly createLLMClient?: (config: LLMConfig) => Promise<LLMClientInstance>;
  readonly messageManager?: MessageManager;
  readonly isSearchableMessage?: (
    sessionId: string,
    messageId: string,
  ) => boolean;
  readonly sessionManager?: InProcessSessionManager;
  readonly stateStore?: UiStateStore;
  readonly projectDirectory?: string;
  readonly promptScopeKey?: string;
  readonly promptSubmissionStore?: PromptSubmissionStore;
  readonly currentRunInputStore?: CurrentRunInputStore;
  /** Startup recovery failures stay visible until explicit session entry succeeds. */
  readonly assertExecutionRecoveryReady?: (sessionId: string) => void;
  readonly promptQueueOwnerClientId?: string;
  readonly now?: () => Date;
  readonly runLedger?: RunLedger;
  readonly sandboxManager?: HostLocalSandboxManager;
  readonly streamBridge?: StreamBridge;
  readonly subagentInstanceStore?: SubagentInstanceStore;
  readonly reminderEmptySampleStore?: import("../services/reminder/empty-sample-store.js").ReminderEmptySampleStore;
  readonly subagentExecutionStore?: import("../agents/index.js").SubagentExecutionStore;
  readonly shellJobStore?: import("../shell-jobs/store.js").ShellJobStore;
  readonly daemonJobOwners?: Map<
    string,
    import("../shell-jobs/registry.js").ShellJobRegistry
  >;
  readonly subagentOwnerId?: string;
  readonly subagentOwnerPid?: number;
  readonly workdir?: string;
}

export interface UiPromptQueueExecutionPort {
  rewindSessionForOwner(
    input: Parameters<UiBackendClient["rewindSession"]>[0],
    trustedOwnerClientId: string,
  ): ReturnType<UiBackendClient["rewindSession"]>;
  resubmitRetainedPromptForOwner(
    input: UiResubmitRetainedPromptInput,
    trustedOwnerClientId: string,
  ): Promise<UiPromptResubmissionReceipt>;
  steerQueuedPromptForOwner(
    input: UiSteerQueuedPromptInput,
    trustedOwnerClientId: string,
  ): Promise<UiSteerQueuedPromptResult>;
  resendSteerInputForOwner(
    input: UiResendSteerInput,
    trustedOwnerClientId: string,
    expectedSessionId?: string,
  ): Promise<UiPromptReceipt>;
  editQueuedPromptForOwner(
    input: UiEditQueuedPromptInput,
    trustedOwnerClientId: string,
  ): Promise<UiPromptSubmission>;
  cancelQueuedPromptForOwner(
    input: UiCancelQueuedPromptInput,
    trustedOwnerClientId: string,
  ): Promise<UiPromptSubmission>;
  acquirePromptEditLeaseForOwner(
    input: UiAcquirePromptEditLeaseInput,
    trustedOwnerClientId: string,
  ): Promise<UiPromptEditLease>;
  renewPromptEditLeaseForOwner(
    input: UiRenewPromptEditLeaseInput,
    trustedOwnerClientId: string,
  ): Promise<UiPromptEditLease>;
  releasePromptEditLeaseForOwner(
    input: UiReleasePromptEditLeaseInput,
    trustedOwnerClientId: string,
  ): Promise<UiPromptSubmission>;
}

export interface InProcessUiBackendClient
  extends
    Omit<UiBackendClient, keyof UiSessionRecoveryClient | keyof UiRewindClient>,
    UiRewindClient,
    UiPromptQueueExecutionPort,
    UiSessionRecoveryClient,
    InstanceSettingsReader,
    InstanceSettingsControl {
  readPromptImage: NonNullable<UiBackendClient["readPromptImage"]>;
  listShellJobs: NonNullable<UiBackendClient["listShellJobs"]>;
  getShellJobOutput: NonNullable<UiBackendClient["getShellJobOutput"]>;
  readShellJobLog: NonNullable<UiBackendClient["readShellJobLog"]>;
  /** Local server guard; it is never part of the serialized SDK request. */
  stopShellJob: (
    input: Parameters<NonNullable<UiBackendClient["stopShellJob"]>>[0],
    beforeAccept?: () => void,
  ) => ReturnType<NonNullable<UiBackendClient["stopShellJob"]>>;
  /** Local server guard; it is never part of the serialized SDK request. */
  abandonShellJob: (
    input: Parameters<NonNullable<UiBackendClient["abandonShellJob"]>>[0],
    beforeAccept?: () => void,
  ) => ReturnType<NonNullable<UiBackendClient["abandonShellJob"]>>;
  listSubagentInstances: NonNullable<UiBackendClient["listSubagentInstances"]>;
  stopSubagent: NonNullable<UiBackendClient["stopSubagent"]>;
  listSubagentExecutions: NonNullable<
    UiBackendClient["listSubagentExecutions"]
  >;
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
  reserveSessionDeletion(
    roots: readonly string[],
  ): Promise<(deletedIds?: readonly string[]) => Promise<void>>;
  preflightSideChatShell(sessionId: string): Promise<void>;
  releaseSideChatShell(sessionId: string): void;
  initialize(): Promise<void>;
  initializeSession(sessionId: string): Promise<void>;
  /** Re-reads the durable prompt queue after another workspace handed prompts over. */
  wakePromptQueue(): void;
  /** Local host notification after a durable SSH workspace edit. */
  notifyRemoteWorkspaceChanged(session: CoreSession): void;
  assertSessionRoutable(sessionId: string): Promise<void>;
  /** Read inside the session owner boundary; does not steer or reserve execution. */
  getActiveGoalRunForSteer(
    sessionId: string,
  ): { runId: string; goalId: string } | undefined;
  getLocalActiveRunId(sessionId: string): Promise<string | undefined>;
  getActivityReasons(): readonly string[];
  /** Resolves to a synchronous reader of the work that stopping affects. */
  prepareExitItems(): Promise<ReadExitItems>;
  closeAdmission(): void;
  dispose(options?: ShutdownOptions): Promise<CleanupResult>;
}

function isSnapshot(
  value: UiSnapshot | InProcessUiBackendOptions,
): value is UiSnapshot {
  return "sessions" in value && "runs" in value && "status" in value;
}

function createId(prefix: string, value: number): string {
  return `${prefix}_${String(value)}`;
}

function getNumericSuffix(prefix: string, id: string): number | undefined {
  const prefixWithSeparator = `${prefix}_`;
  if (!id.startsWith(prefixWithSeparator)) {
    return undefined;
  }

  const value = Number(id.slice(prefixWithSeparator.length));
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

interface IdFactory {
  next(): string;
  reserve(id: string): void;
}

function createIdFactory(
  prefix: string,
  existingIds: Iterable<string>,
): IdFactory {
  const usedIds = new Set(existingIds);
  const numericSuffixes = Array.from(usedIds)
    .map((id) => getNumericSuffix(prefix, id))
    .filter((value): value is number => value !== undefined);
  let nextValue =
    numericSuffixes.length === 0 ? 1 : Math.max(...numericSuffixes) + 1;

  function reserve(id: string): void {
    usedIds.add(id);
    const numericSuffix = getNumericSuffix(prefix, id);
    if (numericSuffix !== undefined && numericSuffix >= nextValue) {
      nextValue = numericSuffix + 1;
    }
  }

  return {
    next(): string {
      let id = createId(prefix, nextValue);
      while (usedIds.has(id)) {
        nextValue += 1;
        id = createId(prefix, nextValue);
      }
      reserve(id);
      return id;
    },
    reserve,
  };
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function createTextMessage(input: {
  id: string;
  role: UiMessage["role"];
  text: string;
  createdAt: string;
}): UiMessage {
  return {
    id: input.id,
    role: input.role,
    createdAt: input.createdAt,
    parts: input.text === "" ? [] : [{ type: "text", text: input.text }],
  };
}

function maxMessageTimestamp(
  messages: readonly MessageWithParts[],
): number | undefined {
  let latest: number | undefined;
  for (const message of messages) {
    const candidates = [
      message.info.time.created,
      message.info.time.updated,
      message.info.time.completed,
    ].filter((value): value is number => value !== undefined);
    for (const value of candidates) {
      latest = latest === undefined ? value : Math.max(latest, value);
    }
  }
  return latest;
}

function toCorePermissionResponse(
  response: UiPermissionResponse,
): CorePermissionResponse {
  if (response.choiceId === "allow_once") {
    return response.remember === true ? { type: "always" } : { type: "once" };
  }
  if (response.choiceId === "allow_always" && response.remember !== false)
    return { type: "always" };
  if (response.choiceId === "reject" && response.remember !== true)
    return { type: "reject" };
  throw new InvalidPermissionChoiceError();
}

function sessionSettingsPatch(
  input?: SubmitPromptOptions["initialPermission"],
): Pick<UiSession, "executionMode" | "permissionLevel"> {
  if (input?.level !== undefined && !isUiPermissionLevel(input.level))
    throw new Error("Unknown permission level");
  return {
    ...(input?.mode !== undefined ? { executionMode: input.mode } : {}),
    ...(input?.level !== undefined ? { permissionLevel: input.level } : {}),
  };
}

export function createInProcessUiBackendClient(
  optionsOrSnapshot: UiSnapshot | InProcessUiBackendOptions = EMPTY_SNAPSHOT,
): InProcessUiBackendClient {
  const options = isSnapshot(optionsOrSnapshot)
    ? { initialSnapshot: optionsOrSnapshot }
    : optionsOrSnapshot;
  let draftStartupPermission = options.startupPermission;
  const initialSnapshot = options.initialSnapshot ?? EMPTY_SNAPSHOT;
  const stateStore =
    options.stateStore ?? createInMemoryUiStateStore(initialSnapshot);
  if (
    options.runLedger !== undefined &&
    stateStore.runLedger !== undefined &&
    options.runLedger !== stateStore.runLedger
  ) {
    throw new Error(
      "Injected runLedger must match the UI state store runLedger",
    );
  }
  const bus = options.bus ?? createBus();
  // Runtime-only children have their own core session but no primary-chat UI row.
  const memoryChildSessions = new Set<string>();
  function readSessionSettings(
    id: string,
  ): ReturnType<typeof effectiveSessionSettings> {
    if (options.sessionManager?.readSettings)
      return options.sessionManager.readSettings(id);
    const session =
      stateStore.readSessionSettings && !memoryChildSessions.has(id)
        ? stateStore.readSessionSettings(id)
        : sessionMetadataById.get(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    return effectiveSessionSettings(session);
  }
  const permissionState = createPermissionState({ bus, readSessionSettings });
  for (const rules of initialSnapshot.permission?.sessionRules ?? []) {
    for (const rule of rules.rules) {
      permissionState.addSessionRule(rules.sessionId, rule);
    }
  }
  const permissionProjection = createPermissionProjection();
  const permission = createPermissionManager({
    bus,
    state: permissionState,
    criticalCommit: permissionProjection.criticalCommit,
    onCommitted: permissionProjection.notifyCommitted,
    onUnavailable: permissionProjection.markUnavailable,
  });
  const messageManager =
    options.messageManager ??
    createMessageManager({
      bus,
      store: createInMemoryMessageStore(),
    });
  const goalPersistence: GoalPersistencePort =
    options.goalPersistence ?? new InMemoryGoalPersistence();
  const shellJobStore = options.shellJobStore ?? new InMemoryShellJobStore();
  const interactionBroker = createInteractionBroker({ bus });
  const contextWindowUsage: ContextWindowUsageTracker =
    createContextWindowUsageTracker({ now: timestamp });
  // A running turn can outlive a Move. Its measurements belong to the old binding.
  const usageBindings = new Map<string, string>();
  function observeUsageBinding(sessionId: string, binding: string): void {
    if (usageBindings.get(sessionId) !== binding) {
      contextWindowUsage.clearSession(sessionId);
      usageBindings.set(sessionId, binding);
    }
  }
  function usageBinding(
    routeDirectory: string,
    session?: CoreSession | null,
  ): string {
    return JSON.stringify([
      routeDirectory,
      session?.workspaceDirectory,
      session?.remoteWorkspace?.accessVersion,
      session?.remoteWorkspace?.directories.map((directory) => directory.id),
    ]);
  }
  const uiGoalsBySession = new Map<string, UiGoal>();
  const goalSnapshotsBySession = new Map<string, GoalSnapshot>();
  for (const goal of initialSnapshot.goals ?? []) {
    uiGoalsBySession.set(goal.sessionId, { ...goal.goal });
  }
  const uiTodosBySession = new Map<string, UiSessionTodoList>();
  const todoProjectionScopesBySession = new Map<
    string,
    TodoWorkScopeId | undefined
  >();
  for (const todoList of initialSnapshot.todos ?? []) {
    uiTodosBySession.set(todoList.sessionId, cloneTodoList(todoList));
  }
  const sessionIds = createIdFactory(
    "session",
    initialSnapshot.sessions.map((session) => session.id),
  );
  const messageIds = createIdFactory(
    "message",
    initialSnapshot.sessions.flatMap((session) =>
      session.messages.map((message) => message.id),
    ),
  );
  const runIds = createIdFactory(
    "run",
    initialSnapshot.runs.map((run) => run.id),
  );
  const noticeIds = createIdFactory("notice", []);
  const eventRouter = new InProcessEventRouter({
    createNotice: (notice): UiNotice => ({
      ...notice,
      createdAt: notice.createdAt ?? timestamp(),
      id: noticeIds.next(),
    }),
    nowMs: (): number => Date.now(),
  });
  const promptQueueOwnerClientId =
    options.promptQueueOwnerClientId ?? `inprocess_${randomUUID()}`;
  const sessionExecution = new SessionExecutionGate();
  const activePromptsBySession = new Map<string, ActivePromptState>();
  const rewindingSessions = new Set<string>();
  const promptAdmissions = new KeyLockManager();
  const compactingSessions = new Set<string>();
  const pendingRuntimePromptsBySession = new Map<string, number>();
  const acceptedNewSessionIds = new Set<string>();
  // Multiple submits may admit together, while New takes a short exclusive
  // window through its authoritative empty check and candidate decision.
  let admissionReaders = 0;
  let admissionWriter = false;
  const admissionQueue: {
    readonly kind: "read" | "write";
    readonly grant: (release: () => void) => void;
  }[] = [];
  function drainAdmissionQueue(): void {
    if (admissionWriter) return;
    if (admissionQueue[0]?.kind === "write") {
      if (admissionReaders > 0) return;
      const next = admissionQueue.shift();
      if (!next) return;
      admissionWriter = true;
      next.grant(() => {
        admissionWriter = false;
        drainAdmissionQueue();
      });
      return;
    }
    const firstWriter = admissionQueue.findIndex(
      (item) => item.kind === "write",
    );
    const readCount = firstWriter === -1 ? admissionQueue.length : firstWriter;
    for (const next of admissionQueue.splice(0, readCount)) {
      admissionReaders += 1;
      next.grant(() => {
        admissionReaders -= 1;
        drainAdmissionQueue();
      });
    }
  }
  function withSessionAdmission<T>(
    kind: "read" | "write",
    operation: () => Promise<T>,
  ): Promise<T> {
    // Enqueue synchronously, before either operation reaches its first await.
    const admission = new Promise<() => void>((grant) => {
      admissionQueue.push({ kind, grant });
      drainAdmissionQueue();
    });
    return admission.then(async (release) => {
      try {
        return await operation();
      } finally {
        release();
      }
    });
  }
  let implicitAdmissionSessionId: string | undefined;
  const promptIdleWaiters = new Map<string, Set<() => void>>();
  const promptRunReadyWaiters = new Map<string, Set<() => void>>();
  let configSaveQueue: Promise<void> = Promise.resolve();
  let skillRegistryPromise: Promise<SkillRegistry> | undefined;
  let globalSkillRegistryPromise: Promise<SkillRegistry> | undefined;

  const sessionMetadataById = new Map(
    initialSnapshot.sessions.map((session) => [session.id, session]),
  );
  eventRouter.addSubscriptions(
    bus.subscribe(SessionEvent.Created, ({ session }) => {
      if (!options.sessionManager?.readSettings && session.isSubagent)
        memoryChildSessions.add(session.id);
      sessionMetadataById.set(session.id, sessionMetadataToUiSession(session));
    }),
    bus.subscribe(SessionEvent.Updated, ({ session }) => {
      sessionMetadataById.set(session.id, sessionMetadataToUiSession(session));
    }),
  );
  const sessionSubviewFailures = new Map<
    string,
    { goal?: string; todo?: string; steerRecovery?: string }
  >();
  const subagentInstanceStore =
    options.subagentInstanceStore ?? new InMemorySubagentInstanceStore();
  const subagentExecutionStore =
    options.subagentExecutionStore ?? new InMemorySubagentExecutionStore();
  const sourceLedger =
    options.runLedger ?? stateStore.runLedger ?? createInMemoryRunLedger();
  async function unconsumedSteers(
    sessionId: string,
  ): Promise<readonly import("ohbaby-sdk").UiUnconsumedSteer[] | undefined> {
    try {
      const inputs = currentRunInputStore
        ? await projectUnconsumedSteers({
            sessionId,
            scopeKey: promptScopeKey,
            inputs: currentRunInputStore,
            prompts: promptSubmissionStore,
            runs: sourceLedger,
            messages: messageManager,
            assertRecoveryReady: () =>
              options.assertExecutionRecoveryReady?.(sessionId),
          })
        : [];
      const failures = sessionSubviewFailures.get(sessionId);
      if (failures) delete failures.steerRecovery;
      return inputs;
    } catch (error) {
      // A failed recovery field must not hide readable history or other sessions.
      sessionSubviewFailures.set(sessionId, {
        ...sessionSubviewFailures.get(sessionId),
        steerRecovery: getErrorMessage(error),
      });
      return undefined;
    }
  }
  function executionRecoveryFor(
    sessionId: string,
    state = promptScheduler.getRecoveryState(sessionId),
  ): NonNullable<UiSessionView["executionRecovery"]> {
    const failure = sessionSubviewFailures.get(sessionId)?.steerRecovery;
    return state.status === "ready" && failure !== undefined
      ? { status: "blocked", message: failure }
      : state;
  }
  const sourceProjection: SourceSessionProjection = new SourceSessionProjection(
    {
      runtimeEpoch: permissionProjection.permissionEpoch,
      messageManager,
      inputs: () => currentRunInputStore,
      isSearchableMessage: options.isSearchableMessage,
      metadata: async (sessionId): Promise<Omit<UiSession, "messages">> => {
        const core = await options.sessionManager?.get(sessionId);
        const session = core
          ? sessionMetadataToUiSession(core)
          : (sessionMetadataById.get(sessionId) ??
            (await stateStore.getSessionIndex()).find(
              (session) => session.id === sessionId,
            ));
        if (!session)
          throw new Error(`Session metadata unavailable: ${sessionId}`);
        return {
          ...session,
          ...rewindMetadata(options.sideChatStorage?.db, sessionId),
          unconsumedSteers: await unconsumedSteers(sessionId),
        };
      },
      currentRuns: async (sessionId): Promise<readonly UiRun[]> => {
        const active = (await sourceLedger.getActiveRuns(sessionId)).filter(
          (run) => run.contextScopeId === undefined,
        );
        if (active.length) return active.map(runToUiRun);
        const latest = await sourceLedger.listBySession(sessionId, {
          mainOnly: true,
          limit: 1,
        });
        if (latest.length) return latest.map(runToUiRun);
        // A session known only from the startup snapshot has no ledger rows.
        return initialSnapshot.runs
          .filter((run) => run.sessionId === sessionId)
          .sort(compareRunsNewestFirst);
      },
      runsByIds: async (sessionId, runIds): Promise<readonly UiRun[]> => {
        const runs = (
          await sourceLedger.listBySession(sessionId, {
            mainOnly: true,
            runIds,
          })
        ).map(runToUiRun);
        const found = new Set(runs.map((run) => run.id));
        const wanted = new Set(runIds);
        return [
          ...runs,
          ...initialSnapshot.runs.filter(
            (run) =>
              run.sessionId === sessionId &&
              wanted.has(run.id) &&
              !found.has(run.id),
          ),
        ];
      },
      prompts: async (
        sessionId,
        messages,
        runs,
      ): Promise<readonly UiPromptSubmission[]> =>
        (
          await promptScheduler.listForSession(sessionId, {
            messageIds: messages.map((message) => message.id),
            runIds: [
              ...new Set([
                ...runs.map((run) => run.id),
                ...messages.flatMap((message) =>
                  message.runId ? [message.runId] : [],
                ),
              ]),
            ],
          })
        ).map(promptRecordToUi),
      publish: (event): void => {
        eventRouter.publishRecovery(event);
      },
      subviews: (
        sessionId,
      ): Partial<
        Pick<UiSessionView, "goal" | "todo" | "context" | "executionRecovery">
      > => {
        const goal = sharedGoalService.peekSnapshot(sessionId);
        const todo = uiTodosBySession.get(sessionId);
        const context = contextWindowUsage.get(sessionId);
        const failures = sessionSubviewFailures.get(sessionId);
        return {
          executionRecovery: executionRecoveryFor(sessionId),
          ...(goal === undefined
            ? {}
            : {
                goal: {
                  status: "ready" as const,
                  value: goal === null ? null : goalSnapshotToUiGoal(goal),
                },
              }),
          ...(todo === undefined
            ? {}
            : {
                todo: { status: "ready" as const, value: cloneTodoList(todo) },
              }),
          ...(context === null
            ? {}
            : { context: { status: "ready" as const, value: context } }),
          ...(failures?.goal === undefined
            ? {}
            : {
                goal: { status: "unavailable" as const, reason: failures.goal },
              }),
          ...(failures?.todo === undefined
            ? {}
            : {
                todo: { status: "unavailable" as const, reason: failures.todo },
              }),
        };
      },
    },
  );
  const subagentConversations = new SubagentConversationProjection({
    shellJobStore,
    runtimeEpoch: permissionProjection.permissionEpoch,
    source: sourceProjection,
    messages: messageManager,
    executions: subagentExecutionStore,
    instances: subagentInstanceStore,
    validateRoot: async (id): Promise<void> => {
      await validatePermissionRoot(id);
    },
    runs: async (sessionId, scopeId): Promise<readonly UiRun[]> =>
      (await sourceLedger.listBySession(sessionId, { limit: 50 }))
        .filter(
          (run) => scopeId !== undefined && run.contextScopeId === scopeId,
        )
        .map(runToUiRun),
    publish: (event): void => {
      eventRouter.publishRecovery(event);
    },
  });
  const coordinatedRunLedger = createCoordinatedRunLedger({
    ledger: sourceLedger,
    coordinator: {
      run: (sessionId, operation) =>
        sourceProjection.owner.run(sessionId, operation),
      onCommitted: (record) => {
        const run = runToUiRun(record);
        if (record.contextScopeId !== undefined) {
          sourceProjection.commitScopeRun(run);
          return;
        }
        void sourceProjection.commitEvent({ type: "run.updated", run });
        refreshSteerRecovery(record.sessionId);
      },
      onProjectionError: (sessionId, error): void => {
        sourceProjection.owner.markUnavailable(sessionId, error);
      },
    },
  });
  const sessionInitializationById = new Map<string, Promise<void>>();
  const sessionEntries = new Map<string, Promise<void>>();
  const readRewindRevision = options.sideChatStorage?.db.prepare<{
    rewind_revision: number;
  }>("SELECT rewind_revision FROM session WHERE id = ?");
  const lastRootWriter = options.sideChatStorage?.db.prepare<{
    owner_pid: number | null;
    run_id: string;
  }>(
    "SELECT owner_pid, run_id FROM run_ledger WHERE session_id = ? AND context_scope_id IS NULL ORDER BY rowid DESC LIMIT 1",
  );

  // A standalone TUI and a daemon can have warm views of the same session.
  // Rebuild once on re-entry or before execution, without polling for changes.
  function needsHistoryRefresh(
    sessionId: string,
    runs: readonly UiRun[],
  ): boolean {
    const latest = lastRootWriter?.get(sessionId);
    return (
      latest?.owner_pid !== undefined &&
      latest.owner_pid !== null &&
      latest.owner_pid !== process.pid &&
      !runs.some((run) => run.id === latest.run_id && run.outcome !== undefined)
    );
  }

  const appliedRewinds = new Map<
    string,
    { revision: number; ready: Promise<void> }
  >();

  function clearRewoundSessionCaches(
    sessionId: string,
    runtime?: UiRuntimeComposition,
  ): void {
    runtime?.resetRewoundSessionState(sessionId);
    contextWindowUsage.clearSession(sessionId);
    subagentInstances.invalidate(sessionId);
  }

  function queueRewindRefresh(
    sessionId: string,
    revision: number,
    refresh: () => Promise<void>,
  ): Promise<void> {
    const previous = appliedRewinds.get(sessionId);
    const ready = (previous?.ready ?? Promise.resolve())
      .catch(() => undefined)
      .then(refresh)
      .catch((error: unknown) => {
        if (appliedRewinds.get(sessionId)?.ready === ready)
          appliedRewinds.delete(sessionId);
        throw error;
      });
    appliedRewinds.set(sessionId, {
      revision: Math.max(previous?.revision ?? 0, revision),
      ready,
    });
    return ready;
  }

  // Check the durable cut only on demand. Concurrent reads and execution share
  // a rebuild; a newer cut queues behind it. Never join the owner from inside its queue.
  function refreshRewoundSessionIfNeeded(
    sessionId: string,
  ): Promise<void> | undefined {
    const revision = readRewindRevision?.get(sessionId)?.rewind_revision ?? 0;
    if (revision === 0) return;
    const previous = appliedRewinds.get(sessionId);
    if (previous && previous.revision >= revision) return previous.ready;
    return queueRewindRefresh(sessionId, revision, async () => {
      const runtime = await runtimeController.getRuntimeIfStarted();
      clearRewoundSessionCaches(sessionId, runtime);
      await sharedGoalService.refreshAfterRewind(sessionId);
      const goal = sharedGoalService.peekSnapshot(sessionId);
      if (goal !== undefined) setGoalProjection(sessionId, goal);
      if (sourceProjection.owner.hasViewOrPendingSeed(sessionId)) {
        await syncTodoProjectionsFromSource([{ id: sessionId }]);
        await sourceProjection.owner.rebuild(sessionId);
      }
    });
  }
  const sharedGoalService: GoalService = new GoalService({
    persistence: goalPersistence,
    now: (): number => now().getTime(),
    executionControl: { interruptGoalExecution },
    withSessionMutation: (sessionId, operation) =>
      sourceProjection.owner.runControl(sessionId, operation),
    resolveMutationContext(
      sessionId,
      runId,
    ): import("../goals/types.js").GoalMutationContext {
      const active = activePromptsBySession.get(sessionId);
      if (active?.runId !== runId) return { kind: "invalid" };
      if (active.owner === "user") return { kind: "user" };
      const ticket = sharedGoalService.getTicketForRun(sessionId, runId);
      return ticket ? { kind: "goal", ticket } : { kind: "invalid" };
    },
    onChange(event): void {
      publishGoalUpdated(event.sessionId, event.snapshot);
      sessionExecution.notify(event.sessionId);
      if (event.change.kind === "progress") return;
      const status = event.snapshot?.status;
      publishNotice({
        level: "info",
        source: "goals",
        title: "Goal",
        message:
          event.change.kind === "completion"
            ? "Goal completed."
            : event.snapshot === null
              ? "Goal cleared."
              : `Goal ${status ?? "updated"}${event.snapshot.pauseReason ? `: ${event.snapshot.pauseReason}` : ""}`,
      });
    },
    onError({ error, sessionId }): void {
      publishNotice({
        key: `goal:execution:${sessionId}:${getErrorMessage(error)}`,
        level: "error",
        message: getErrorMessage(error),
        source: "goals",
        title: "Goal execution control failed",
      });
    },
  });

  function initializeSessionView(
    sessionId: string,
    metadata?: UiSession,
  ): Promise<void> {
    if (metadata) sessionMetadataById.set(sessionId, metadata);
    const existing = sessionInitializationById.get(sessionId);
    if (existing) return existing;
    const initialization = (async (): Promise<void> => {
      await sourceProjection.owner.initialize(sessionId);
      let goal: import("ohbaby-sdk").UiSessionView["goal"];
      let goalFailure: unknown;
      let goalFailed = false;
      try {
        await sharedGoalService.initSession(sessionId);
        setGoalProjection(
          sessionId,
          sharedGoalService.peekSnapshot(sessionId) ?? null,
        );
        goal = {
          status: "ready",
          value: uiGoalsBySession.get(sessionId) ?? null,
        };
      } catch (error) {
        goalFailed = true;
        goalFailure = error;
        goal = { status: "unavailable", reason: getErrorMessage(error) };
        sessionSubviewFailures.set(sessionId, {
          ...sessionSubviewFailures.get(sessionId),
          goal: goal.reason,
        });
      }
      let todo: import("ohbaby-sdk").UiSessionView["todo"];
      try {
        await syncTodoProjectionsFromSource([{ id: sessionId }]);
        todo = {
          status: "ready",
          value: uiTodosBySession.get(sessionId) ?? null,
        };
      } catch (error) {
        todo = { status: "unavailable", reason: getErrorMessage(error) };
        sessionSubviewFailures.set(sessionId, {
          ...sessionSubviewFailures.get(sessionId),
          todo: todo.reason,
        });
      }
      await sourceProjection.owner.run(sessionId, () => {
        try {
          sourceProjection.owner.commit(sessionId, { goal, todo });
        } catch (error) {
          // Execution startup depends on seed and goal recovery, not chat health.
          sourceProjection.owner.markUnavailable(sessionId, error);
        }
        return Promise.resolve();
      });
      // Goal recovery controls execution safety; only display subviews are independent.
      if (goalFailed)
        throw goalFailure instanceof Error
          ? goalFailure
          : new Error(getErrorMessage(goalFailure));
      const steerFailure = sessionSubviewFailures.get(sessionId)?.steerRecovery;
      if (steerFailure !== undefined) throw new Error(steerFailure);
    })().catch((error: unknown) => {
      sessionInitializationById.delete(sessionId);
      throw error;
    });
    sessionInitializationById.set(sessionId, initialization);
    return initialization;
  }

  // Entry joins live recovery and seeding outside the owner queue: recovery
  // callbacks themselves need that queue to commit their result.
  function enterSession(
    sessionId: string,
    waitForStartup = false,
  ): Promise<void> {
    const existing = sessionEntries.get(sessionId);
    if (existing) return existing;
    const entry = Promise.resolve()
      .then(async () => {
        if (waitForStartup) {
          await ready;
          await validatePermissionRoot(sessionId);
        }
        try {
          await promptScheduler.recoverSession(sessionId);
          await initializeSessionView(sessionId);
          observeSubagentSession(sessionId);
        } catch (error) {
          // Execution can be blocked while history remains readable. A read-only
          // seed must not retry durable recovery or replace its original error.
          await sourceProjection.owner
            .initialize(sessionId)
            .catch(() => undefined);
          throw error;
        } finally {
          // A retry may reuse a seeded view. Wait for queued recovery events
          // before callers read either the ready or blocked state.
          await sourceProjection.owner.runControl(sessionId, () =>
            Promise.resolve(),
          );
        }
      })
      .finally(() => {
        if (sessionEntries.get(sessionId) === entry)
          sessionEntries.delete(sessionId);
      });
    sessionEntries.set(sessionId, entry);
    return entry;
  }

  let skillDirectoriesSignature: string | undefined;
  let globalSkillDirectoriesSignature: string | undefined;

  const runtimeController = new InProcessRuntimeController({
    clearPendingPermissionsForRun,
    getConfigVersion: async (): Promise<SettingsConfigVersions> =>
      settingsConfigVersion(await resolveConfigProjectDirectory()),
    coordinateAdmission: <T>(work: () => Promise<T>): Promise<T> =>
      coordinateModelConfig(undefined, work),
    onRuntimeReplaced: (): void => {
      contextWindowUsage.clear();
    },
    onAdmissionReleased: (): void => {
      // An in-flight claim may have temporarily removed the gate subscription.
      // Preserve this real release even while its rollback suppresses self-events.
      for (const id of backgroundDeferring) backgroundRerun.add(id);
      for (const id of backgroundGateSubscriptions.keys()) {
        if (backgroundDeferring.has(id)) backgroundRerun.add(id);
        else scheduleBackgroundWake(id);
      }
    },
    prepareRuntime: async (changedDomains): Promise<void> => {
      if (
        changedDomains === undefined ||
        changedDomains.some((domain) => domain === "search" || domain === "env")
      ) {
        try {
          await reloadSearchConfig();
        } catch (error) {
          // Search remains optional; a missing key must not prevent chat admission.
          if (
            !(error instanceof SearchConfigError) ||
            !["MISSING_API_KEY", "EMPTY_API_KEY"].includes(error.code)
          )
            throw error;
        }
      }
    },
    createRuntime: async (changedDomains): Promise<UiRuntimeComposition> => {
      const baseProjectRoot = await resolveProjectRoot();
      const configProjectDirectory = await resolveConfigProjectDirectory();
      const globalMcpManager = McpManager.getGlobalInstance();
      const projectMcpManager =
        configProjectDirectory === null
          ? undefined
          : McpManager.getInstance(configProjectDirectory);
      await Promise.all([
        globalMcpManager.applySettingsVersion(() => mcpSettingsVersion(null)),
        projectMcpManager?.applySettingsVersion(() =>
          mcpSettingsVersion(configProjectDirectory),
        ),
      ]);
      const skillRegistryWasLoaded = skillRegistryPromise !== undefined;
      const globalSkillRegistryWasLoaded =
        globalSkillRegistryPromise !== undefined;
      const skillRegistry = await getSkillRegistry();
      const globalSkillRegistry =
        configProjectDirectory === null
          ? skillRegistry
          : await getGlobalSkillRegistry();
      if (
        changedDomains?.includes("skills") ||
        (changedDomains === undefined && skillRegistryWasLoaded)
      ) {
        const directories = await loadConfiguredSkillDirectories({
          projectDirectory: configProjectDirectory,
          onNotice: publishNotice,
        });
        await skillRegistry.reload(directories);
        skillDirectoriesSignature = JSON.stringify(directories);
        if (configProjectDirectory === null) {
          globalSkillDirectoriesSignature = skillDirectoriesSignature;
        }
      }
      if (
        configProjectDirectory !== null &&
        (changedDomains?.includes("skills") ||
          (changedDomains === undefined && globalSkillRegistryWasLoaded))
      ) {
        const directories = await loadConfiguredSkillDirectories({
          projectDirectory: null,
          onNotice: publishNotice,
        });
        await globalSkillRegistry.reload(directories);
        globalSkillDirectoriesSignature = JSON.stringify(directories);
      }
      const runtimeRunIdFactory =
        options.createRunId ??
        (usesPersistentStateStore() ? undefined : (): string => runIds.next());

      const runtime: UiRuntimeComposition = await createUiRuntimeComposition({
        sessionDb: options.sideChatStorage?.db,
        logger: options.logger,
        agentManager: options.agentManager,
        configProjectDirectory,
        bus,
        ...(options.createSubagentId
          ? { createSubagentId: options.createSubagentId }
          : {}),
        ...(runtimeRunIdFactory === undefined
          ? {}
          : { createRunId: runtimeRunIdFactory }),
        goalPersistence,
        goalService: sharedGoalService,
        displayReasoning: sourceProjection.reasoning,
        goalExecutionControl: { interruptGoalExecution },
        resolveRunModel,
        resolveReviewClient: async (root) => {
          const model = await resolveSessionModel(root);
          if (model.removedEntryId)
            throw new Error("Selected review model unavailable");
          // The projected config fills unknown windows with the runtime default.
          // Only use a configured or current detected window for review.
          const { client, entry } = model;
          const contextWindowTokens = options.llmClient
            ? client.config.contextWindowTokens
            : (entry.contextWindowTokens ??
              (hasCurrentDetection(entry)
                ? entry.detectedContextWindowTokens
                : undefined));
          return { client, contextWindowTokens };
        },
        resolveSubagentSetting: createSubagentModelResolver(
          (directory) => modelClients.resolveSubagent(directory),
          configProjectDirectory,
          publishNotice,
          options.llmClient ? undefined : options.silentModelMetadataRefresh,
        ),
        messageManager,
        hookExecutor: options.hookExecutor,
        now: () => now().getTime(),
        onGoalChange: (event) => {
          publishGoalUpdated(event.sessionId, event.snapshot);
        },
        onTodoWrite: publishTodoWrite,
        onNotice: publishNotice,
        permissionManager: permission,
        permissionState,
        currentRunInputStore,
        runLedger: coordinatedRunLedger,
        sandboxManager: options.sandboxManager,
        sessionManager: options.sessionManager,
        skillRegistry,
        globalSkillRegistry,
        mcpManager: projectMcpManager ?? globalMcpManager,
        globalMcpManager,
        lazyMcpLoading: true,
        streamBridge: options.streamBridge,
        subagentInstanceStore,
        subagentExecutionStore,
        reminderEmptySampleStore: options.reminderEmptySampleStore,
        shellJobStore,
        daemonJobOwners: options.daemonJobOwners,
        shellAdmission: (owner) =>
          !shellAdmissionFences.has(owner.sessionId) &&
          !shellAdmissionFences.has(owner.rootSessionId ?? owner.sessionId) &&
          !closingSideChats.has(owner.sessionId) &&
          !closingSideChats.has(owner.rootSessionId ?? owner.sessionId) &&
          !rewindingSessions.has(owner.sessionId) &&
          !rewindingSessions.has(owner.rootSessionId ?? owner.sessionId) &&
          !archivingSessions.has(owner.sessionId) &&
          !archivingSessions.has(owner.rootSessionId ?? owner.sessionId),
        onSubagentStateChanged: (rootSessionId): void => {
          subagentInstances.invalidate(rootSessionId);
        },
        subagentOwnerId: options.subagentOwnerId,
        subagentOwnerPid: options.subagentOwnerPid,
        workdir: baseProjectRoot,
      });
      runtime.goals.attachTurnRunner({
        runTurn: runGoalTurn,
        finishTurn: finishGoalTurn,
        shouldWaitForSubagents: goalHasRunningSubagents,
      });
      return runtime;
    },
    publishNotice,
    updateStatus,
  });
  const promptSubmissionStore =
    options.promptSubmissionStore ?? new InMemoryPromptSubmissionStore();
  const currentRunInputStore =
    options.currentRunInputStore ??
    (promptSubmissionStore instanceof InMemoryPromptSubmissionStore &&
    sourceLedger.runtimeInputMemory &&
    messageManager.runtimeInputMemory
      ? new InMemoryCurrentRunInputStore({
          runLedger: sourceLedger,
          promptStore: promptSubmissionStore,
          messageManager,
          now: (): number => now().getTime(),
        })
      : undefined);
  currentRunInputStore?.setMessageCommitObserver((message): void => {
    // Queue after any scheduler owner lane; never await that lane recursively.
    void sourceProjection.owner
      .run(message.info.sessionId, () =>
        sourceProjection.acceptRuntimeInput(message),
      )
      .catch((error: unknown) => {
        sourceProjection.owner.markUnavailable(message.info.sessionId, error);
      });
  });
  currentRunInputStore?.setRequestCommitObserver((messages): void => {
    if (!messages.length) return;
    const sessionId = messages[0].info.sessionId;
    void sourceProjection.owner
      .run(sessionId, () => sourceProjection.commitRequestMessages(messages))
      .catch((error: unknown) => {
        sourceProjection.owner.markUnavailable(sessionId, error);
      });
  });
  // Refresh after the committing owner entry; rebuild itself joins that queue.
  const steerRecoveryRefreshes = new Map<string, Promise<void>>();
  function refreshSteerRecovery(sessionId: string): void {
    if (disposed || !sourceProjection.owner.hasViewOrPendingSeed(sessionId))
      return;
    const previous = steerRecoveryRefreshes.get(sessionId) ?? Promise.resolve();
    const refresh = previous
      .catch(() => undefined)
      .then(async () => {
        const changed = await sourceProjection.owner.runControl(
          sessionId,
          async () => {
            const next = await unconsumedSteers(sessionId);
            const current = sourceProjection.owner.read(sessionId);
            return (
              JSON.stringify(current.session.unconsumedSteers) !==
                JSON.stringify(next) ||
              JSON.stringify(current.executionRecovery) !==
                JSON.stringify(executionRecoveryFor(sessionId))
            );
          },
        );
        if (!changed || disposed) return;
        await sourceProjection.owner.rebuild(sessionId);
        publish({
          type: "session.updated",
          session: cloneSession(sourceProjection.owner.read(sessionId).session),
        });
      })
      .catch((error: unknown) => {
        if (!disposed) sourceProjection.owner.markUnavailable(sessionId, error);
      })
      .finally(() => {
        if (steerRecoveryRefreshes.get(sessionId) === refresh)
          steerRecoveryRefreshes.delete(sessionId);
      });
    steerRecoveryRefreshes.set(sessionId, refresh);
  }
  currentRunInputStore?.setStateChangeObserver((sessionId): void => {
    refreshSteerRecovery(sessionId);
    subagentInstances.invalidateSession(sessionId);
  });
  // An embedded host may supply its own (including virtual) directory identity.
  const explicitRoot = options.workdir ?? options.projectDirectory;
  const instanceRoot = explicitRoot
    ? path.resolve(explicitRoot)
    : canonicalDirectory(process.cwd());
  const promptScopeKey = options.promptScopeKey ?? instanceRoot;
  function getActiveGoalRunForSteer(
    sessionId: string,
  ): { runId: string; goalId: string } | undefined {
    const active = activePromptsBySession.get(sessionId);
    if (disposed || active?.owner !== "goal" || active.runId === undefined)
      return undefined;
    const ticket = sharedGoalService.getTicketForRun(sessionId, active.runId);
    if (
      !ticket ||
      !sharedGoalService.isExecutionCurrent(
        sessionId,
        ticket.goalId,
        ticket.executionEpoch,
      ) ||
      !currentRunInputStore?.isAcceptingSteer(active.runId)
    )
      return undefined;
    return { runId: active.runId, goalId: ticket.goalId };
  }
  const promptScheduler: WorkspacePromptScheduler =
    new WorkspacePromptScheduler({
      executionGate: sessionExecution,
      isClaimPaused: (id) => rewindingSessions.has(id),
      currentRunInputs: currentRunInputStore,
      expandUserParts: (record) =>
        expandSlashSkill(record, () =>
          getSkillRegistryForSession(record.sessionId),
        ),
      resolveSteerTarget: getActiveGoalRunForSteer,
      now: () => now().getTime(),
      isExecutionPersistenceError: (error) =>
        error instanceof RunFinalizationError,
      async withFinalizationWriteBudget<T>(
        runId: string,
        operation: () => Promise<T>,
      ): Promise<T> {
        const runtime = await (runtimeController.getRuntimeIfStarted() ??
          closingRuntime);
        return runtime
          ? runtime.runManager.withFinalizationWriteBudget(runId, operation)
          : operation();
      },
      async recoverExecution(
        _prompt,
        error,
        runId,
      ): Promise<PromptExecutionResult> {
        const targetRunId =
          error instanceof RunFinalizationError ? error.runId : runId;
        if (!targetRunId) throw error;
        const runtime = await (runtimeController.getRuntimeIfStarted() ??
          closingRuntime);
        if (!runtime) throw error;
        const completion =
          await runtime.runManager.retryFinalization(targetRunId);
        await reconcileRuntimeStatus();
        return {
          ...runCompletionToPromptExecutionResult(completion),
          endedAt: runtime.runManager.get(targetRunId)?.endedAt,
        };
      },
      onRecoveryChanged(sessionId, state): void {
        const recovery = executionRecoveryFor(sessionId, state);
        sessionExecution.notify(sessionId);
        if (sourceProjection.owner.hasViewOrPendingSeed(sessionId))
          void sourceProjection.owner
            .runControl(sessionId, async () => {
              await sourceProjection.owner.ready(sessionId);
              const previous =
                sourceProjection.owner.read(sessionId).executionRecovery;
              if (JSON.stringify(previous) !== JSON.stringify(recovery))
                sourceProjection.owner.commit(sessionId, {
                  executionRecovery: recovery,
                });
            })
            .catch(() => undefined);
        if (state.status === "blocked")
          publishNotice({
            key: `execution:recovery:${sessionId}`,
            level: "error",
            title: "Execution record could not be saved",
            message: state.message,
          });
      },
      async beforeExecution(sessionId): Promise<void> {
        await refreshRewoundSessionIfNeeded(sessionId);
        const changed = await options.recoverExecutionSession?.(sessionId);
        if (sourceProjection.owner.hasViewOrPendingSeed(sessionId)) {
          await sourceProjection.owner.ready(sessionId).catch(() => undefined);
          let rebuild =
            changed === true ||
            sessionSubviewFailures.get(sessionId)?.steerRecovery !== undefined;
          try {
            const view = sourceProjection.owner.read(sessionId);
            rebuild ||= needsHistoryRefresh(sessionId, view.runs);
          } catch {
            rebuild = true;
          }
          if (rebuild) await sourceProjection.owner.rebuild(sessionId);
        }
        const steerFailure =
          sessionSubviewFailures.get(sessionId)?.steerRecovery;
        if (steerFailure !== undefined) throw new Error(steerFailure);
      },
      beforeSessionWrite: initializeSessionView,
      commitCoordinator: {
        runControl: (sessionId, operation) =>
          sourceProjection.owner.runControl(sessionId, operation),
        run: (sessionId, operation) =>
          sourceProjection.owner.run(sessionId, operation),
      },
      onProjectionError: (error, prompt): void => {
        sourceProjection.owner.markUnavailable(prompt.sessionId, error);
      },
      scopeKey: promptScopeKey,
      store: promptSubmissionStore,
      isBusyError: (error): boolean =>
        error instanceof SessionRunBusyError ||
        error instanceof RuntimeSwitchPendingError,
      onSubmitted(prompt): void {
        if (prompt.initialWorkspaceKey && options.sideChatStorage) {
          const session = readSessionRow(
            options.sideChatStorage.db,
            prompt.sessionId,
          );
          if (session?.remoteWorkspace) notifyRemoteWorkspaceChanged(session);
        }
        syncRewindMetadata(prompt.sessionId);
        sessionExecution.notify(prompt.sessionId);
        if (prompt.resendOfPromptId) refreshSteerRecovery(prompt.sessionId);
        publish({
          type: "prompt.submitted",
          prompt: promptRecordToUi(prompt),
          timestamp: Date.now(),
        });
      },
      onUpdated(prompt): void {
        syncRewindMetadata(prompt.sessionId);
        sessionExecution.notify(prompt.sessionId);
        if (prompt.resendOfPromptId) refreshSteerRecovery(prompt.sessionId);
        publish({
          type: "prompt.updated",
          prompt: promptRecordToUi(prompt),
          timestamp: Date.now(),
        });
      },
      async execute(prompt, controls): Promise<PromptExecutionResult> {
        let executedRunId: string | undefined;
        const completion = await submitPromptInternal(prompt.text, {
          imageRefs: prompt.images,
          owner: "user",
          signal: controls.signal,
          sessionId: prompt.sessionId,
          reservedUserMessageId: prompt.userMessageId,
          reasoning: prompt.reasoning,
          modelEntryId: prompt.modelEntryId,
          hasModelSnapshot: true,
          namingSource: prompt.namingSource,
          expectedTemporaryTitle: prompt.titleExpected,
          onRunStarted: (runId) => {
            executedRunId = runId;
            return controls.markRunning(runId);
          },
        });
        const run = executedRunId
          ? await sourceLedger.get(executedRunId)
          : undefined;
        return {
          ...runCompletionToPromptExecutionResult(completion),
          endedAt: run?.endedAt,
        };
      },
    });

  const subagentSessionGateSubscriptions = new Map<string, () => void>();
  const subagentIdlePending = new Set<string>();
  function isMainSessionIdle(sessionId: string): boolean {
    return (
      !disposed &&
      !activePromptsBySession.has(sessionId) &&
      !pendingRuntimePromptsBySession.has(sessionId) &&
      !sessionExecution.isHeld(sessionId) &&
      !compactingSessions.has(sessionId)
    );
  }
  const subagentDelivery = currentRunInputStore
    ? createSubagentDelivery({
        executions: subagentExecutionStore,
        inputs: currentRunInputStore,
        runs: sourceLedger,
        goalHistory: goalPersistence,
        now: () => now().getTime(),
      })
    : undefined;
  const prepareAutomaticSession = async (
    sessionId: string,
  ): Promise<
    { modelEntryId?: string; reasoning?: ReasoningConfig } | undefined
  > => {
    if (
      disposed ||
      archivingSessions.has(sessionId) ||
      closingSideChats.has(sessionId) ||
      !currentRunInputStore ||
      rewindingSessions.has(sessionId) ||
      !isMainSessionIdle(sessionId) ||
      promptScheduler.getRecoveryState(sessionId).status !== "ready" ||
      (await movedSessionTarget(sessionId)) !== undefined
    )
      return undefined;
    try {
      await assertCanUseAsPrimarySession(sessionId);
    } catch (error) {
      if (
        error instanceof SessionRunBusyError ||
        error instanceof SessionArchiveError ||
        error instanceof SessionMovedError
      )
        return undefined;
      throw error;
    }
    const session = await stateStore.getSession(sessionId);
    if (
      !session ||
      (await options.sessionManager?.get(sessionId))?.status === "archived"
    )
      return undefined;
    if (
      (await promptSubmissionStore.listQueued(promptScopeKey)).some(
        (prompt) => prompt.sessionId === sessionId,
      )
    )
      return undefined;
    return {
      modelEntryId: session.modelEntryId,
      reasoning: session.reasoning,
    };
  };
  const wakeFromSubagent = subagentDelivery
    ? createSubagentWakeup({
        executions: subagentExecutionStore,
        delivery: subagentDelivery,
        runs: sourceLedger,
        reserveRunId: nextRunId,
        gate: sessionExecution,
        now: () => now().getTime(),
        withSessionControl: (id, operation) =>
          sourceProjection.owner.runControl(id, operation),
        goals: sharedGoalService,
        submit: submitPromptInternal,
        runGoalTurn: executeAdmittedGoalTurn,
        finishGoalTurn,
        goalHasRunningSubagents,
        onReleased(sessionId): void {
          promptScheduler.wake();
          settleSubagentIdle(sessionId);
        },
        onError(sourceId, title, error): void {
          publishNotice({
            key: `subagent:wakeup:${sourceId}:${title}`,
            level: "error",
            title,
            message: getErrorMessage(error),
          });
        },
        prepareSession: prepareAutomaticSession,
      })
    : (): Promise<boolean> => Promise.resolve(false);
  const backgroundGateSubscriptions = new Map<string, () => void>();
  const backgroundQueued = new Set<string>();
  const backgroundRunning = new Set<string>();
  const backgroundRerun = new Set<string>();
  const backgroundDeferring = new Set<string>();
  const subagentWaking = new Set<string>();
  let unsubscribeBackgroundStore: (() => void) | undefined;
  const wakeFromBackground = currentRunInputStore
    ? createBackgroundTaskWakeup({
        store: shellJobStore,
        isClosed: () => disposed,
        inputs: currentRunInputStore,
        runs: sourceLedger,
        gate: sessionExecution,
        goals: sharedGoalService,
        reserveRunId: nextRunId,
        withSessionControl: (id, operation) =>
          sourceProjection.owner.runControl(id, operation),
        prepareSession: prepareAutomaticSession,
        async hasUnknownActiveGoal(id): Promise<boolean> {
          if (goalPersistence.activeOwner?.(id)) return true;
          const records = await goalPersistence.list(id);
          const lastCreate = records.findLastIndex(
            (record) => record.type === "create",
          );
          return (
            lastCreate >= 0 &&
            !records.slice(lastCreate).some((record) => record.type === "clear")
          );
        },
        isGoalOwnedHere(id, goalId): Promise<boolean> {
          const owner = goalPersistence.activeOwner?.(id);
          if (owner && (!owner.local || owner.goalId !== goalId))
            return Promise.resolve(false);
          return Promise.resolve(
            !options.sideChatStorage ||
              readActiveGoalId(options.sideChatStorage.db, id) === goalId,
          );
        },
        submit: submitPromptInternal,
        runGoalTurn: executeAdmittedGoalTurn,
        finishGoalTurn,
        goalHasRunningSubagents,
        onDeferred: (id) => {
          backgroundDeferring.add(id);
          backgroundRerun.delete(id);
        },
        onReleased: (id, deferred) => {
          promptScheduler.wake();
          if (deferred) {
            backgroundDeferring.delete(id);
            if (backgroundRerun.delete(id)) scheduleBackgroundWake(id);
          } else scheduleBackgroundWake(id);
        },
        onError: (id, error) => {
          publishNotice({
            key: `background:wakeup:${id}:${getErrorMessage(error)}`,
            level: "error",
            title: "Background result processing failed",
            message: getErrorMessage(error),
          });
        },
      })
    : undefined;
  function scheduleBackgroundWake(sessionId: string): void {
    if (disposed || !wakeFromBackground) return;
    if (!backgroundGateSubscriptions.has(sessionId))
      backgroundGateSubscriptions.set(
        sessionId,
        sessionExecution.subscribe(sessionId, () => {
          scheduleBackgroundWake(sessionId);
        }),
      );
    if (backgroundDeferring.has(sessionId) || backgroundQueued.has(sessionId))
      return;
    backgroundQueued.add(sessionId);
    queueMicrotask(() => {
      backgroundQueued.delete(sessionId);
      if (disposed || backgroundDeferring.has(sessionId)) return;
      if (backgroundRunning.has(sessionId)) {
        backgroundRerun.add(sessionId);
        return;
      }
      backgroundRunning.add(sessionId);
      void wakeFromBackground(sessionId)
        .finally(() => {
          backgroundRunning.delete(sessionId);
          if (disposed) return;
          if (
            !backgroundDeferring.has(sessionId) &&
            backgroundRerun.delete(sessionId)
          )
            scheduleBackgroundWake(sessionId);
          try {
            const pending = shellJobStore
              .listByOwner(sessionId, null)
              .some(
                (row) =>
                  row.noticeState === "pending" &&
                  row.noticeWakeRunId === null &&
                  canWakeShellJob(row) &&
                  row.status !== "running" &&
                  row.status !== null &&
                  row.resultReadyAt !== null,
              );
            if (pending) return;
          } catch (error) {
            backgroundGateSubscriptions.get(sessionId)?.();
            backgroundGateSubscriptions.delete(sessionId);
            throw error;
          }
          backgroundGateSubscriptions.get(sessionId)?.();
          backgroundGateSubscriptions.delete(sessionId);
        })
        .catch((error: unknown) => {
          if (disposed) return;
          publishNotice({
            key: `background:wakeup:${sessionId}:${getErrorMessage(error)}`,
            level: "error",
            title: "Background result processing failed",
            message: getErrorMessage(error),
          });
        });
    });
  }

  const subagentSupervisor = createSessionSubagentSupervisor({
    executions: subagentExecutionStore,
    isIdle: isMainSessionIdle,
    now: () => now().getTime(),
    async wake(sessionId, snapshot): Promise<boolean> {
      subagentWaking.add(sessionId);
      try {
        return await wakeFromSubagent(sessionId, snapshot);
      } finally {
        subagentWaking.delete(sessionId);
      }
    },
    checkWakeup: subagentDelivery
      ? (record): ReturnType<typeof subagentDelivery.checkWakeup> =>
          subagentDelivery.checkWakeup(record)
      : undefined,
    onError(error): void {
      publishNotice({
        key: `subagent:supervision:${getErrorMessage(error)}`,
        level: "error",
        title: "Subagent result check failed",
        message: getErrorMessage(error),
      });
    },
  });
  function settleSubagentIdle(sessionId: string): void {
    if (!isMainSessionIdle(sessionId)) return;
    if (subagentIdlePending.delete(sessionId))
      subagentSupervisor.idle(sessionId);
    else subagentSupervisor.notify(sessionId);
  }
  function observeSubagentSession(sessionId: string): void {
    if (!subagentSessionGateSubscriptions.has(sessionId)) {
      subagentSessionGateSubscriptions.set(
        sessionId,
        sessionExecution.subscribe(sessionId, () => {
          settleSubagentIdle(sessionId);
        }),
      );
      subagentSupervisor.observe(sessionId);
    }
  }
  function removeSubagentSession(sessionId: string): void {
    backgroundGateSubscriptions.get(sessionId)?.();
    backgroundGateSubscriptions.delete(sessionId);
    backgroundQueued.delete(sessionId);
    backgroundRerun.delete(sessionId);
    subagentInstances.remove(sessionId);
    subagentSupervisor.remove(sessionId);
    subagentSessionGateSubscriptions.get(sessionId)?.();
    subagentSessionGateSubscriptions.delete(sessionId);
    subagentIdlePending.delete(sessionId);
  }
  const unsubscribeSubagentSessionRemoved = bus.subscribe(
    SessionEvent.Removed,
    ({ sessionId }) => {
      memoryChildSessions.delete(sessionId);
      sessionMetadataById.delete(sessionId);
      permission.clearSession(sessionId);
      removeSubagentSession(sessionId);
    },
  );
  async function goalHasRunningSubagents(
    sessionId: string,
    goalId: string,
  ): Promise<boolean> {
    return (
      await listSessionExecutions(subagentExecutionStore, sessionId)
    ).some(
      (execution) =>
        execution.goalId === goalId &&
        execution.mode === "background" &&
        (execution.status === "queued" || execution.status === "running"),
    );
  }

  async function runGoalTurn(
    sessionId: string,
    goalId: string,
    epoch: number,
  ): Promise<GoalTurnOutcome> {
    // A moved session continues in its target workspace. Ending this
    // generation keeps the persisted goal; the target resumes it.
    if ((await movedSessionTarget(sessionId)) !== undefined)
      return { status: "not_admitted" };
    await sharedGoalService.initSession(sessionId);
    let ticket: GoalTurnTicket | null = null;
    for (;;) {
      let wake!: () => void;
      const changed = new Promise<void>((resolve) => {
        wake = resolve;
      });
      const unsubscribe = sessionExecution.subscribe(sessionId, wake);
      try {
        ticket = await sourceProjection.owner.runControl(
          sessionId,
          async () => {
            if (
              disposed ||
              !sharedGoalService.isExecutionCurrent(sessionId, goalId, epoch)
            )
              return null;
            const queued =
              await promptSubmissionStore.listQueued(promptScopeKey);
            const available =
              !rewindingSessions.has(sessionId) &&
              !sessionExecution.isHeld(sessionId) &&
              promptScheduler.getRecoveryState(sessionId).status === "ready" &&
              !queued.some((prompt) => prompt.sessionId === sessionId);
            const admitted = await sharedGoalService.admitTurnInBoundary(
              sessionId,
              goalId,
              epoch,
              available,
            );
            if (
              admitted &&
              !sessionExecution.reserve(sessionId, admitted.token)
            )
              throw new Error(
                "Goal execution reservation changed inside admission",
              );
            return admitted;
          },
        );
        if (ticket) break;
        if (
          disposed ||
          !sharedGoalService.isExecutionCurrent(sessionId, goalId, epoch)
        )
          return { status: "not_admitted" };
        await changed;
      } finally {
        unsubscribe();
      }
    }
    return executeAdmittedGoalTurn(sessionId, ticket);
  }

  async function executeAdmittedGoalTurn(
    sessionId: string,
    admitted: GoalTurnTicket,
    wakeOptions?: InternalSubmitPromptOptions,
  ): Promise<GoalTurnOutcome> {
    const release = (): void => {
      sessionExecution.release(admitted.token);
    };
    try {
      const completion = await submitPromptInternal(
        wakeOptions?.runtimeInput?.body ?? admitted.modelText,
        {
          ...wakeOptions,
          goalId: admitted.goalId,
          goalTicket: admitted,
          ...(wakeOptions?.runtimeInput
            ? {}
            : { displayText: admitted.displayText }),
          signal: admitted.controller.signal,
          owner: "goal",
          sessionId,
        },
      );
      return {
        ...goalOutcomeFromRunCompletion(completion),
        ...(admitted.stopIntent?.includePrimary &&
        completion?.status !== "succeeded"
          ? { status: "cancelled" as const }
          : {}),
        ticket: admitted,
        release,
      };
    } catch (error) {
      if (
        wakeOptions?.runtimeInput?.kind === "background-task-result" &&
        (error instanceof ConcurrencyRejectedError ||
          error instanceof SessionRunBusyError ||
          error instanceof RuntimeSwitchPendingError)
      )
        throw error;
      if (error instanceof RunFinalizationError) {
        // One recovery slot owns runtime finalization, usage and complete clear.
        // Keep the final completion after the first stage succeeds.
        let recovered: GoalTurnOutcome | undefined;
        admitted.recoveryPending = true;
        promptScheduler.blockExecutionFinalization(
          sessionId,
          error,
          async () => {
            if (!recovered) {
              const runtime = await (runtimeController.getRuntimeIfStarted() ??
                closingRuntime);
              if (!runtime) throw error;
              recovered = goalOutcomeFromRunCompletion(
                await runtime.runManager.retryFinalization(error.runId),
              );
              await reconcileRuntimeStatus();
            }
            await sharedGoalService.settleTurn(sessionId, admitted, recovered);
          },
        );
        release();
        throw error;
      }
      return {
        status: admitted.controller.signal.aborted ? "cancelled" : "failed",
        error: getErrorMessage(error),
        ticket: admitted,
        release,
      };
    }
  }

  async function finishGoalTurn(
    sessionId: string,
    ticket: GoalTurnTicket,
    outcome: GoalTurnOutcome,
  ): Promise<void> {
    if (ticket.recoveryPending) return;
    try {
      await sharedGoalService.settleTurn(sessionId, ticket, outcome);
    } catch (error) {
      ticket.recoveryPending = true;
      promptScheduler.blockExecutionFinalization(
        sessionId,
        error instanceof Error ? error : new Error(String(error)),
        () => sharedGoalService.settleTurn(sessionId, ticket, outcome),
      );
      throw error;
    }
  }

  function usesPersistentStateStore(): boolean {
    return stateStore.requiresServiceManagersForWrites === true;
  }

  function createDefaultRunId(): string {
    return usesPersistentStateStore() ? `run_${randomUUID()}` : runIds.next();
  }

  function assertStateStoreWritable(): void {
    if (
      stateStore.requiresServiceManagersForWrites === true &&
      (!options.sessionManager || !options.messageManager)
    ) {
      throw new Error(
        "Persistent UI state store requires injected sessionManager and messageManager for prompt submission",
      );
    }
  }

  async function reserveIdsFromState(): Promise<void> {
    const snapshot = await stateStore.readSnapshot();
    for (const session of snapshot.sessions) {
      sessionIds.reserve(session.id);
      for (const message of session.messages) {
        messageIds.reserve(message.id);
      }
    }
    for (const run of snapshot.runs) {
      runIds.reserve(run.id);
    }
  }

  async function nextRunId(): Promise<string> {
    let runId = options.createRunId?.() ?? createDefaultRunId();
    while ((await stateStore.hasRun?.(runId)) === true) {
      runId = options.createRunId?.() ?? createDefaultRunId();
    }
    runIds.reserve(runId);
    return runId;
  }

  function now(): Date {
    return options.now?.() ?? new Date();
  }

  function timestamp(): string {
    return now().toISOString();
  }

  async function initialDirectories(
    request: SubmitPromptOptions | undefined,
    root: string,
  ): Promise<readonly string[] | undefined> {
    if (!request?.initialWorkspaces) return undefined;
    if (request.initialWorkspaces.ssh) {
      const selection = verifiedSshSelection(request.initialWorkspaces);
      if (!selection)
        throw new PromptSubmissionRejectedError(
          new Error("SSH directory selection required"),
        );
      selection.check();
      if (!options.sessionManager || !isDefaultDirectory(root))
        throw new PromptSubmissionRejectedError(
          new Error("SSH drafts require the default host instance"),
        );
      return [];
    }
    if (
      request.sessionId &&
      (options.sessionManager
        ? await options.sessionManager.get(request.sessionId)
        : await stateStore.getSession(request.sessionId))
    )
      return undefined;
    try {
      const selection = await normalizeWorkspaceSelection(
        request.initialWorkspaces,
        resolveWorkspaceScope,
        isDefaultDirectory,
      );
      const expected = resolveInstanceConfigProjectDirectory(root);
      if (!samePrimary(selection.workspaceDirectory, expected)) {
        throw new Error(
          `The selected workspace (${selection.workspaceDirectory ?? "No workspace"}) does not match the connected directory (${root}).`,
        );
      }
      return selection.additionalWorkspaceDirectories;
    } catch (error) {
      throw new PromptSubmissionRejectedError(error);
    }
  }

  async function resolveSubmissionSession(
    text: string,
    submitOptions?: SubmitPromptOptions,
  ): Promise<string> {
    assertStateStoreWritable();
    if (draftStartupPermission) {
      const initialPermission = {
        ...draftStartupPermission,
        ...submitOptions?.initialPermission,
      };
      // A second concurrent admission may create a different session.
      draftStartupPermission = undefined;
      submitOptions = { ...submitOptions, initialPermission };
    }
    if (submitOptions?.modelEntryId)
      await assertModelEntrySelectable(submitOptions.modelEntryId);
    await assertCanUseAsPrimarySession(submitOptions?.sessionId);
    await reserveIdsFromState();
    const createdAt = timestamp();
    const baseProjectRoot = await resolveProjectRoot();
    const temporaryTitle = createTemporarySessionTitle(
      sessionTitleIntent(
        text,
        submitOptions?.namingSource,
        submitOptions?.images?.[0]?.name,
      ),
    );
    const snapshot = await stateStore.readSnapshot();
    const agentName = options.agentManager?.getDefault() ?? "build";
    const additionalWorkspaceDirectories = await initialDirectories(
      submitOptions,
      baseProjectRoot,
    );
    const initialRemote = verifiedSshSelection(
      submitOptions?.initialWorkspaces,
    );
    const resolved = await resolveSessionForNewPrompt({
      additionalWorkspaceDirectories,
      createSession: async (id) => {
        if (options.sessionManager) {
          initialRemote?.check();
          const created = await options.sessionManager.create(baseProjectRoot, {
            additionalWorkspaceDirectories,
            ...sessionSettingsPatch(submitOptions?.initialPermission),
            agentName,
            id,
            title: temporaryTitle,
          });
          return sessionMetadataToUiSession(created);
        }
        return {
          id: id ?? sessionIds.next(),
          ...sessionSettingsPatch(submitOptions?.initialPermission),
          title: temporaryTitle,
          additionalWorkspaceDirectories,
          messages: [],
          workingDirectory: baseProjectRoot,
          workspaceDirectory:
            resolveInstanceConfigProjectDirectory(baseProjectRoot),
          createdAt,
          updatedAt: createdAt,
        };
      },
      reuseInactiveEmptySessions:
        initialRemote || submitOptions?.initialPermission ? false : undefined,
      isAuthoritativelyEmpty: (id) =>
        isSessionIdAuthoritativelyEmpty(
          id,
          baseProjectRoot,
          additionalWorkspaceDirectories,
        ),
      explicitSessionId: submitOptions?.sessionId,
      getUiSession: (id) => stateStore.getSession(id),
      projectRoot: baseProjectRoot,
      sessionManager: options.sessionManager,
      snapshot,
    });
    if (initialRemote && !resolved.isNewSession) {
      throw new PromptSubmissionRejectedError(
        new Error("An existing chat cannot change its working device"),
      );
    }
    const submittedReasoning = normalizeSessionReasoning(
      submitOptions?.reasoning,
    );
    const modelEntryId = submitOptions?.modelEntryId;
    if (resolved.coreSession?.sideChat && (modelEntryId || submittedReasoning))
      throw new SideChatUnsupportedError();
    await initializeSessionView(resolved.session.id, resolved.session);
    const isFirstPrompt =
      resolved.isNewSession ||
      ((submittedReasoning !== undefined || modelEntryId !== undefined) &&
        resolved.session.messages.length === 0 &&
        !(await promptSubmissionStore.hasForSession(
          promptScopeKey,
          resolved.session.id,
        )) &&
        (resolved.coreSession?.stats.messageCount ?? 0) === 0 &&
        (await messageManager.listBySession(resolved.session.id)).length === 0);
    if (
      resolved.isNewSession ||
      (isFirstPrompt && (submittedReasoning || modelEntryId))
    ) {
      let session = resolved.session;
      if (submittedReasoning || modelEntryId) {
        const reasoning =
          resolved.isNewSession ||
          normalizeSessionReasoning(
            resolved.coreSession?.reasoning ?? resolved.session.reasoning,
          ) === undefined
            ? submittedReasoning
            : undefined;
        if (modelEntryId) await assertModelEntrySelectable(modelEntryId);
        const updated = await options.sessionManager?.update(session.id, {
          ...(reasoning ? { reasoning } : {}),
          ...(modelEntryId ? { modelEntryId } : {}),
        });
        session = updated
          ? sessionMetadataToUiSession(updated)
          : {
              ...session,
              ...(reasoning ? { reasoning } : {}),
              ...(modelEntryId ? { modelEntryId } : {}),
            };
      }
      if (resolved.isNewSession) {
        sessionIds.reserve(session.id);
        acceptedNewSessionIds.add(session.id);
      }
      await upsertSession(session);
      // The empty SSH draft has no device until prompt admission commits.
      if (!initialRemote)
        publish({
          type: "session.updated",
          session: cloneSession(session),
        });
    }
    if (!resolved.coreSession?.sideChat)
      await stateStore.setActiveSessionId(resolved.session.id);
    return resolved.session.id;
  }

  function withPromptAdmission<T>(
    sessionId: string | undefined,
    submit: () => Promise<T>,
  ): Promise<T> {
    const admit = (): Promise<T> => withSessionAdmission("read", submit);
    // A submit waiting for a rewind must not hold the workspace reader needed by New.
    return sessionId ? promptAdmissions.exclusive(sessionId, admit) : admit();
  }

  function submitPromptAcceptedInternal(
    text: string,
    submitOptions?: SubmitPromptOptions,
  ): Promise<UiPromptReceipt> {
    const sessionId = submitOptions?.sessionId ?? implicitAdmissionSessionId;
    // Capture the destination of an implicit follow-up before rewind can empty its session.
    const pending =
      !submitOptions?.sessionId && sessionId && rewindingSessions.has(sessionId)
        ? promptScheduler.hasPendingSession(sessionId)
        : undefined;
    // Observe lookup failures while waiting for admission; the caller receives the original error below.
    void pending?.catch(() => undefined);
    return withPromptAdmission(sessionId, async () => {
      const options =
        pending && (await pending)
          ? { ...submitOptions, sessionId }
          : submitOptions;
      return submitPromptAcceptedWork(text, options, {
        admittedSessionId: sessionId,
      });
    });
  }

  async function promptImageOwner(sessionId: string): Promise<string> {
    const session = await options.sessionManager?.get(sessionId);
    return session
      ? resolveSessionOwnerId(session, async (id) =>
          options.sessionManager?.get(id),
        )
      : sessionId;
  }

  async function submitPromptAcceptedWork(
    text: string,
    submitOptions?: SubmitPromptOptions,
    admission: {
      imageRefs?: readonly PromptImageRef[];
      admittedSessionId?: string;
      resendOfPromptId?: string;
      /** Settings checked before stopping the old run and rewinding history. */
      rewindSettings?: Pick<UiSession, "modelEntryId" | "reasoning">;
    } = {},
  ): Promise<UiPromptReceipt> {
    await ready;
    if (
      !submitOptions?.sessionId &&
      implicitAdmissionSessionId &&
      !(await promptScheduler.hasPendingSession(implicitAdmissionSessionId))
    ) {
      implicitAdmissionSessionId = undefined;
    }
    try {
      validateReasoningConfig(submitOptions?.reasoning);
    } catch (error) {
      throw new PromptSubmissionRejectedError(error);
    }
    let submissionSession: Promise<UiSession> | undefined;
    const snapshotSession = async (
      sessionId: string,
    ): Promise<Pick<UiSession, "modelEntryId" | "reasoning">> =>
      admission.rewindSettings ??
      (await (submissionSession ??= requireOwnedSession(sessionId)));
    const images = parsePromptImages(submitOptions?.images);
    const reused = admission.imageRefs;
    const remote = verifiedSshSelection(submitOptions?.initialWorkspaces);
    const admissionHooks = initialWorkspaceAdmission(
      submitOptions?.initialWorkspaces,
    );
    const { record: accepted, steer } = await promptScheduler.accept(
      {
        initialWorkspaces: submitOptions?.initialWorkspaces,
        initialRemoteWorkspace: remote?.workspace,
        checkInitialWorkspace: admissionHooks?.check,
        commitInitialWorkspace: admissionHooks?.commit,
        imageDigests:
          reused?.map((ref) => ref.sourceDigest) ??
          images?.map(promptImageDigest),
        imageRefs: reused,
        prepareImages: images
          ? async (
              sessionId,
              modelEntryId,
            ): Promise<{
              refs: readonly PromptImageRef[];
              discard: () => Promise<void>;
            }> => {
              const { config } = await modelClients.read(
                await modelConfigDirectory(sessionId),
                modelEntryId,
              );
              const refs = await savePromptImages(
                await promptImageOwner(sessionId),
                images,
                config.interfaceProvider,
              ).catch((error: unknown) => {
                // The durable admission has not started, including on a coded filesystem error.
                throw new PromptSubmissionRejectedError(error);
              });
              return { refs, discard: () => discardPromptImages(refs) };
            }
          : undefined,
        resendOfPromptId: admission.resendOfPromptId,
        reasoning:
          normalizeSessionReasoning(submitOptions?.reasoning) ??
          (async (
            sessionId,
          ): Promise<import("ohbaby-llm").ReasoningConfig | undefined> => {
            const session = await snapshotSession(sessionId);
            const preference = normalizeSessionReasoning(session.reasoning);
            if (!preference) return undefined;
            const selected =
              submitOptions?.modelEntryId ?? session.modelEntryId;
            const { config } = await modelClients.read(
              await modelConfigDirectory(sessionId),
              selected,
            );
            return filterReasoningPreference(sessionId, preference, config);
          }),
        modelEntryId:
          submitOptions?.modelEntryId ??
          (async (sessionId): Promise<string | undefined> =>
            (await snapshotSession(sessionId)).modelEntryId),
        namingSource: submitOptions?.namingSource,
        titleExpected: (sessionId): string | undefined =>
          acceptedNewSessionIds.has(sessionId)
            ? createTemporarySessionTitle(
                sessionTitleIntent(
                  text,
                  submitOptions?.namingSource,
                  images?.[0]?.name,
                ),
              )
            : undefined,
        clientRequestId: submitOptions?.clientRequestId,
        expectedSessionId: submitOptions?.sessionId,
        sessionId:
          submitOptions?.sessionId !== undefined || remote
            ? async (): Promise<string> =>
                resolveSubmissionSession(text, submitOptions)
            : (implicitAdmissionSessionId ??
              (async (): Promise<string> => {
                const sessionId = await resolveSubmissionSession(
                  text,
                  submitOptions,
                );
                implicitAdmissionSessionId = sessionId;
                return sessionId;
              })),
        text,
        userMessageId:
          options.createPromptUserMessageId?.() ?? messageIds.next(),
      },
      submitOptions?.sessionId
        ? undefined
        : (sessionId, persist): ReturnType<typeof persist> =>
            sessionId === admission.admittedSessionId
              ? persist()
              : promptAdmissions.exclusive(sessionId, persist),
    );
    acceptedNewSessionIds.delete(accepted.sessionId);
    return {
      promptId: accepted.promptId,
      clientRequestId: accepted.clientRequestId,
      userMessageId: accepted.userMessageId,
      sessionId: accepted.sessionId,
      status: accepted.status,
      createdAt: new Date(accepted.createdAt).toISOString(),
      steer:
        steer.status === "error"
          ? { ...steer, error: { ...steer.error, source: "scheduler" } }
          : steer,
    };
  }

  async function waitForPromptInternal(
    promptId: string,
    waitOptions?: UiWaitForPromptOptions,
  ): Promise<UiPromptCompletion> {
    return {
      prompt: promptRecordToCompletion(
        await promptScheduler.waitForCompletion(promptId, waitOptions),
      ),
    };
  }

  function submitPromptAndWaitInternal(
    text: string,
    submitOptions?: UiSubmitPromptAndWaitOptions,
  ): Promise<UiPromptCompletion> {
    return composeSubmitPromptAndWait(
      {
        submitPromptAccepted: submitPromptAcceptedInternal,
        waitForPrompt: waitForPromptInternal,
      },
      text,
      submitOptions,
    );
  }

  function notifyRemoteWorkspaceChanged(session: CoreSession): void {
    if (disposed || !session.remoteWorkspace) return;
    const metadata = sessionMetadataToUiSession(session);
    const existing = sessionMetadataById.get(session.id);
    publish({
      type: "session.updated",
      session: { ...metadata, messages: existing?.messages ?? [] },
    });
    void publishSessionIndexInvalidation().catch(() => undefined);
  }

  function syncRewindMetadata(sessionId: string): void {
    const state = rewindMetadata(options.sideChatStorage?.db, sessionId);
    if (!state.rewindRevision) return;
    let session: UiSession;
    try {
      session = sourceProjection.owner.read(sessionId).session;
    } catch {
      return;
    }
    if (
      session.undoRewindRevision !== state.undoRewindRevision ||
      session.undoRewindRunId !== state.undoRewindRunId
    )
      publish({ type: "session.updated", session: cloneSession(session) });
  }

  function publish(event: UiEvent): void {
    void publishAndProject(event);
  }

  function publishAndProject(event: UiEvent): void | Promise<void> {
    if (event.type === "session.updated") {
      const { mode, level } = readSessionSettings(event.session.id);
      // A running turn may publish metadata captured before a directory edit.
      const remote =
        options.sideChatStorage &&
        (event.session.remoteWorkspace ||
          sessionMetadataById.get(event.session.id)?.remoteWorkspace)
          ? readSessionRow(options.sideChatStorage.db, event.session.id)
              ?.remoteWorkspace
          : undefined;
      event = {
        ...event,
        session: {
          ...event.session,
          ...(remote && { remoteWorkspace: remoteWorkspaceSummary(remote) }),
          ...rewindMetadata(options.sideChatStorage?.db, event.session.id),
          executionMode: mode,
          permissionLevel: level,
        },
      };
      // Metadata-only producers preserve the durable recovery projection.
      if (event.session.unconsumedSteers === undefined) {
        try {
          event = {
            ...event,
            session: {
              ...event.session,
              unconsumedSteers: sourceProjection.owner.read(event.session.id)
                .session.unconsumedSteers,
            },
          };
        } catch {
          /* An unseeded session has no recovery projection yet. */
        }
      }
      sessionMetadataById.set(event.session.id, event.session);
    }
    let projected: ReturnType<typeof sourceProjection.commitEvent> = undefined;
    try {
      if (event.type !== "run.updated")
        projected = sourceProjection.commitEvent(event);
    } catch (error) {
      const sessionId =
        "sessionId" in event
          ? event.sessionId
          : event.type === "run.updated"
            ? event.run.sessionId
            : event.type === "prompt.submitted" ||
                event.type === "prompt.updated"
              ? event.prompt.sessionId
              : undefined;
      if (typeof sessionId === "string")
        sourceProjection.owner.markUnavailable(sessionId, error);
    }
    eventRouter.publish(event);
    return projected;
  }

  function publishNotice(notice: NoticeDraft): void {
    eventRouter.publishNotice(notice);
  }

  function goalSnapshotToUiGoal(snapshot: GoalSnapshot): UiGoal | null {
    if (snapshot.status === "complete") {
      return null;
    }
    return {
      objective: snapshot.objective,
      ...(snapshot.pauseReason === undefined
        ? {}
        : { pauseReason: snapshot.pauseReason }),
      status: snapshot.status,
      turnsUsed: snapshot.turnsUsed,
      wallClockMs: snapshot.wallClockMs,
      ...(snapshot.budget.turnBudget === null
        ? {}
        : { turnBudget: snapshot.budget.turnBudget }),
    };
  }

  function setGoalProjection(
    sessionId: string,
    snapshot: GoalSnapshot | null,
  ): UiGoal | null {
    const failures = sessionSubviewFailures.get(sessionId);
    if (failures) delete failures.goal;
    if (snapshot === null || snapshot.status === "complete") {
      goalSnapshotsBySession.delete(sessionId);
    } else {
      goalSnapshotsBySession.set(sessionId, snapshot);
    }
    const goal = snapshot === null ? null : goalSnapshotToUiGoal(snapshot);
    if (goal === null) {
      uiGoalsBySession.delete(sessionId);
    } else {
      uiGoalsBySession.set(sessionId, goal);
    }
    return goal;
  }

  function publishGoalUpdated(
    sessionId: string,
    snapshot: GoalSnapshot | null,
  ): void {
    const goal = setGoalProjection(sessionId, snapshot);
    publish({
      goal,
      sessionId,
      timestamp: now().getTime(),
      type: "goal.updated",
    });
    // A Goal that stopped after its run ended leaves nothing in progress; an
    // active prompt hides the list itself when its run settles.
    if (
      snapshot?.status !== "active" &&
      !activePromptsBySession.has(sessionId)
    ) {
      hideTodoAfterRun(sessionId);
    }
  }

  function snapshotGoalsFor(
    sessions: readonly UiSession[],
  ): readonly UiSessionGoal[] {
    const sessionIds = new Set(sessions.map((session) => session.id));
    return Array.from(uiGoalsBySession.entries())
      .filter(([sessionId]) => sessionIds.has(sessionId))
      .map((entry) => ({
        goal: { ...entry[1] },
        sessionId: entry[0],
      }));
  }

  function cloneTodoList(todoList: UiSessionTodoList): UiSessionTodoList {
    return {
      ...todoList,
      todos: todoList.todos.map((todo) => ({ ...todo })),
    };
  }

  function todoListsEqual(
    left: UiSessionTodoList,
    right: UiSessionTodoList,
  ): boolean {
    return (
      left.sessionId === right.sessionId &&
      left.visible === right.visible &&
      left.todos.length === right.todos.length &&
      left.todos.every(
        (todo, index) =>
          todo.content === right.todos[index]?.content &&
          todo.status === right.todos[index]?.status,
      )
    );
  }

  function setTodoProjection(
    todoList: UiSessionTodoList,
    workScopeId?: TodoWorkScopeId,
  ): {
    readonly changed: boolean;
    readonly todoList: UiSessionTodoList;
  } {
    const failures = sessionSubviewFailures.get(todoList.sessionId);
    if (failures) delete failures.todo;
    const next = cloneTodoList(todoList);
    const previous = uiTodosBySession.get(next.sessionId);
    const changed = previous === undefined || !todoListsEqual(previous, next);
    uiTodosBySession.set(next.sessionId, next);
    todoProjectionScopesBySession.set(next.sessionId, workScopeId);
    return { changed, todoList: cloneTodoList(next) };
  }

  function publishTodoProjection(
    todoList: UiSessionTodoList,
    workScopeId?: TodoWorkScopeId,
  ): void {
    const result = setTodoProjection(todoList, workScopeId);
    if (!result.changed) {
      return;
    }
    publish({
      sessionId: result.todoList.sessionId,
      timestamp: now().getTime(),
      todos: result.todoList.todos,
      type: "todo.updated",
      visible: result.todoList.visible,
    });
  }

  function publishTodoWrite(event: TodoWriteEvent): void {
    if (event.contextScopeId !== undefined) {
      return;
    }
    const activePrompt = activePromptsBySession.get(event.sessionId);
    if (
      activePrompt === undefined ||
      activePrompt.todoWorkScopeId !== event.workScopeId
    ) {
      return;
    }
    if (activePrompt.owner === "goal") {
      const goal = goalSnapshotsBySession.get(event.sessionId);
      if (goal?.status !== "active" || goal.goalId !== activePrompt.goalId) {
        return;
      }
    }
    publishTodoProjection(
      {
        sessionId: event.sessionId,
        todos: event.todos,
        visible: event.todos.length > 0,
      },
      event.workScopeId,
    );
  }

  function snapshotTodosFor(
    sessions: readonly UiSession[],
  ): readonly UiSessionTodoList[] {
    const sessionIds = new Set(sessions.map((session) => session.id));
    return Array.from(uiTodosBySession.values())
      .filter((todoList) => sessionIds.has(todoList.sessionId))
      .map(cloneTodoList);
  }

  async function syncTodoProjectionsFromSource(
    sessions: readonly Pick<UiSession, "id">[],
  ): Promise<void> {
    const runtime = await runtimeController
      .getRuntimeIfStarted()
      ?.catch(() => undefined);
    await Promise.all(
      sessions.map(async (session) => {
        const activePrompt = activePromptsBySession.get(session.id);
        const goal = goalSnapshotsBySession.get(session.id);
        const workScopeId =
          activePrompt !== undefined
            ? activePrompt.todoWorkScopeId
            : goal?.status === "active"
              ? goalTodoWorkScopeId(goal.goalId)
              : undefined;
        let todos: UiSessionTodoList["todos"];
        if (runtime !== undefined) {
          todos = await runtime.todos.read(session.id, undefined, workScopeId);
        } else {
          try {
            todos = recoverTodosFromMessages(
              (
                await messageManager.listPageBySession(session.id, {
                  limit: 50,
                  scope: { contextScopeId: undefined },
                })
              ).messages,
              (message, error) => {
                publishNotice({
                  key: `todo:recovery:${session.id}:${message}`,
                  level: "warning",
                  message:
                    error instanceof Error
                      ? `${message}: ${error.message}`
                      : message,
                  source: "todo",
                  title: "Todo recovery warning",
                });
              },
              workScopeId,
            );
          } catch (error) {
            publishNotice({
              key: `todo:recovery:${session.id}:${getErrorMessage(error)}`,
              level: "warning",
              message: `Todo history could not be loaded: ${getErrorMessage(error)}`,
              source: "todo",
              title: "Todo recovery warning",
            });
            todos = [];
          }
        }
        const current = uiTodosBySession.get(session.id);
        const currentScope = todoProjectionScopesBySession.get(session.id);
        const visible =
          activePrompt !== undefined &&
          current !== undefined &&
          currentScope === workScopeId
            ? current.visible
            : activePrompt !== undefined
              ? workScopeId === undefined
                ? todos.some((todo) => todo.status !== "completed")
                : todos.length > 0
              : workScopeId !== undefined && todos.length > 0;
        setTodoProjection(
          {
            sessionId: session.id,
            todos,
            visible,
          },
          workScopeId,
        );
      }),
    );
  }

  async function showTodoForRun(
    sessionId: string,
    todoService: TodoService,
    workScopeId?: TodoWorkScopeId,
  ): Promise<void> {
    const todos = await todoService.read(sessionId, undefined, workScopeId);
    const visible =
      workScopeId === undefined
        ? todos.some((todo) => todo.status !== "completed")
        : todos.length > 0;
    const previous = uiTodosBySession.get(sessionId);
    if (!visible && previous === undefined && todos.length === 0) {
      setTodoProjection({ sessionId, todos, visible: false }, workScopeId);
      return;
    }
    publishTodoProjection({ sessionId, todos, visible }, workScopeId);
  }

  function hideTodoAfterRun(sessionId: string): void {
    const current = uiTodosBySession.get(sessionId);
    if (!current?.visible) {
      return;
    }
    publishTodoProjection(
      { ...current, visible: false },
      todoProjectionScopesBySession.get(sessionId),
    );
  }

  function shouldKeepTodoVisibleAfterRun(
    activePrompt: ActivePromptState,
  ): boolean {
    if (activePrompt.owner !== "goal" || activePrompt.goalId === undefined) {
      return false;
    }
    const goal = goalSnapshotsBySession.get(activePrompt.sessionId);
    return goal?.status === "active" && goal.goalId === activePrompt.goalId;
  }

  async function refreshTodoProjectionAfterRun(
    sessionId: string,
    runtime: UiRuntimeComposition,
  ): Promise<void> {
    const goal = await runtime.goals.getSnapshot(sessionId);
    setGoalProjection(sessionId, goal);
    const workScopeId =
      goal?.status === "active" ? goalTodoWorkScopeId(goal.goalId) : undefined;
    const todos = await runtime.todos.read(sessionId, undefined, workScopeId);
    publishTodoProjection(
      {
        sessionId,
        todos,
        visible: workScopeId !== undefined && todos.length > 0,
      },
      workScopeId,
    );
  }

  function syncGoalProjectionsFromSource(sessions: readonly UiSession[]): void {
    for (const session of sessions) {
      const snapshot = sharedGoalService.peekSnapshot(session.id);
      if (snapshot !== undefined) setGoalProjection(session.id, snapshot);
    }
  }

  async function publishSessionIndexInvalidation(): Promise<void> {
    const selectedSessionId = await stateStore.getActiveSessionId();
    publish({ type: "session.index.invalidated", selectedSessionId });
  }
  async function publishModelInvalidation(): Promise<void> {
    const affected = contextWindowUsage.list().map((usage) => usage.sessionId);
    publish({ type: "model.invalidated" });
    await Promise.all(
      affected.map(async (sessionId) => {
        try {
          await getContextWindowUsageInternal({ sessionId });
        } catch {
          contextWindowUsage.clearSession(sessionId);
        }
      }),
    );
  }

  function formatSkillWarning(
    message: string,
    context?: Record<string, unknown>,
  ): string {
    const error = context?.error;
    return error === undefined
      ? message
      : `${message}: ${getErrorMessage(error)}`;
  }

  function createSkillLogger(): SkillLogger {
    return {
      warn(message, context): void {
        if (context?.kind === "skill-override") {
          return;
        }

        const detail = formatSkillWarning(message, context);
        publishNotice({
          key: `skill:warning:${detail}`,
          level: "warning",
          message: detail,
          title: "Skill warning",
        });
      },
    };
  }

  function upsertSession(session: UiSession): Promise<void> {
    return stateStore.upsertSession(session);
  }

  function updateRun(run: UiRun): Promise<void> {
    return stateStore.updateRun(run);
  }

  async function updateStatus(status: UiRunStatus): Promise<void> {
    await stateStore.setStatus(status);
    publish({ type: "runtime.updated", status, timestamp: Date.now() });
  }

  async function updateActiveRunStatus(
    status: UiRunStatus,
    runId?: string,
  ): Promise<void> {
    runId ??= runtimeController.getActiveRunId();
    if (!runId) {
      return;
    }
    const snapshot = await stateStore.readSnapshot();
    const run = snapshot.runs.find((candidate) => candidate.id === runId);
    if (!run) {
      return;
    }
    const updatedRun = {
      ...run,
      status,
      updatedAt: timestamp(),
    };
    await updateRun(updatedRun);
    publish({ type: "run.updated", run: cloneRun(updatedRun) });
  }

  async function reconcileRuntimeStatus(
    expectedSessionId?: string | null,
  ): Promise<UiRunStatus> {
    const snapshot = await stateStore.readSnapshot();
    const selectedSessionId =
      expectedSessionId === undefined
        ? snapshot.activeSessionId
        : expectedSessionId;
    const activeRunId =
      selectedSessionId === null
        ? undefined
        : runtimeController.getActiveRunId(selectedSessionId);
    const selectedPermission = permissionProjection
      .listRequests()
      .find((request) => request.rootSessionId === selectedSessionId);
    let status: UiRunStatus;
    if (selectedPermission) {
      status = {
        kind: "waiting-for-permission",
        requestId: selectedPermission.id,
      };
    } else if (activeRunId) {
      status = {
        kind: "running",
        runId: activeRunId,
      };
    } else {
      status = { kind: "idle" };
    }

    if (
      activeRunId &&
      (!selectedPermission || selectedPermission.runId === activeRunId)
    ) {
      await updateActiveRunStatus(status, activeRunId);
    }
    const updated = stateStore.updateStatusForActiveSession(
      selectedSessionId,
      () => status,
    );
    if (updated) {
      publish({
        type: "runtime.updated",
        sessionId: selectedSessionId,
        status: updated,
        timestamp: Date.now(),
      });
      return updated;
    }
    return (await stateStore.readSnapshot()).status;
  }

  async function setActiveSessionAndReconcileStatus(
    sessionId: string | null,
  ): Promise<void> {
    await stateStore.setActiveSessionId(sessionId);
    await reconcileRuntimeStatus(sessionId);
  }

  function clearPendingPermissionsForRun(runId: string): Promise<void> {
    permission.revokeByRun(runId, "Run ended");
    return Promise.resolve();
  }

  function currentPermissionState(sessionId?: string): UiPermissionState {
    return sessionId
      ? permissionState.toSnapshot(sessionId)
      : {
          mode: "auto",
          level: "default",
          ...draftStartupPermission,
          sessionRules: [],
        };
  }

  async function updateSessionPermission(
    input: UiPermissionUpdate,
  ): Promise<UiPermissionState> {
    await ready;
    const id = input.sessionId;
    if (!id) throw new Error("Select a session to change its settings");
    await validatePermissionRoot(id);
    const patch = sessionSettingsPatch(input);
    let session: UiSession;
    if (options.sessionManager) {
      session = sessionMetadataToUiSession(
        await options.sessionManager.update(id, patch),
      );
    } else {
      if (!stateStore.updateSessionSettings)
        throw new Error("This session store cannot save settings");
      session = stateStore.updateSessionSettings(id, patch);
    }
    // A concurrent settings change may be queued behind a projection yield.
    await publishAndProject({ type: "session.updated", session });
    return currentPermissionState(id);
  }

  async function readSnapshotWithPermission(): Promise<UiSnapshot> {
    await ready;
    const snapshot = await stateStore.readSnapshot();
    if (snapshot.activeSessionId) {
      await sessionEntries
        .get(snapshot.activeSessionId)
        ?.catch(() => undefined);
      await sessionInitializationById.get(snapshot.activeSessionId);
    }
    const prompts = (await promptScheduler.listVisible()).map(promptRecordToUi);
    // Explicit legacy reads retain their full-history shape; recovery clients use the bounded view.
    const sessions = await Promise.all(
      snapshot.sessions.map(async (session) => {
        await refreshRewoundSessionIfNeeded(session.id);
        const messages = new Map(
          session.messages.map((message) => [message.id, message]),
        );
        const deliveryRows = new Set<string>();
        for (const record of await messageManager.listBySession(session.id)) {
          if (record.info.contextScopeId !== undefined) continue;
          const managed =
            record.info.runtimeInput !== undefined ||
            (record.info.role === "assistant" &&
              record.info.modelRequests?.length === 0);
          if (managed) deliveryRows.add(record.info.id);
          const projected = managed
            ? sourceProjection.project(record)
            : messageToUiMessage(record);
          if (projected) messages.set(projected.id, projected);
          else if (managed) messages.delete(record.info.id);
        }
        try {
          for (const message of sourceProjection.owner.read(session.id).session
            .messages) {
            // Admission or closure may already have moved an input in the ledger.
            if (!deliveryRows.has(message.id))
              messages.set(message.id, message);
          }
        } catch {
          /* Legacy reads do not initialize or rebuild. */
        }
        const recovery = await unconsumedSteers(session.id);
        if (recovery === undefined) {
          // Keep an already-open view honest without running execution recovery.
          refreshSteerRecovery(session.id);
          await steerRecoveryRefreshes.get(session.id);
        }
        return {
          ...session,
          ...rewindMetadata(options.sideChatStorage?.db, session.id),
          unconsumedSteers: recovery,
          messages: [...messages.values()]
            .map((message) =>
              overlayShellJobFacts(message, session.id, shellJobStore),
            )
            .sort(compareUiMessages),
        };
      }),
    );
    const contextWindowUsages = contextWindowUsage.list();
    syncGoalProjectionsFromSource(snapshot.sessions);
    const goals = snapshotGoalsFor(snapshot.sessions);
    const todos = snapshotTodosFor(snapshot.sessions);
    const hiddenRuns = options.sideChatStorage
      ? fullyRewoundRuns(
          options.sideChatStorage.db,
          sessions.map((s) => s.id),
        )
      : new Set<string>();
    const selected = sessions.find(
      (session) => session.id === snapshot.activeSessionId,
    );
    const selectedRules = selected
      ? permissionState.getSessionRules(selected.id)
      : [];
    return {
      ...snapshot,
      sessions,
      runs: await Promise.all(
        snapshot.runs
          .filter((run) => !hiddenRuns.has(run.id))
          .map(async (run) => {
            const record = await sourceLedger.get(run.id);
            const projected = record ? { ...run, ...runToUiRun(record) } : run;
            return {
              ...projected,
              modelActivity: projectModelActivity(
                projected,
                sessions.find((session) => session.id === run.sessionId)
                  ?.messages ?? [],
              ),
            };
          }),
      ),
      ...(contextWindowUsages.length > 0 ? { contextWindowUsages } : {}),
      ...(goals.length > 0 || snapshot.goals !== undefined ? { goals } : {}),
      ...(prompts.length > 0 || snapshot.prompts !== undefined
        ? { prompts }
        : {}),
      ...(todos.length > 0 || snapshot.todos !== undefined ? { todos } : {}),
      permission: selected
        ? {
            ...effectiveSessionSettings(selected),
            sessionRules: selectedRules.length
              ? [{ sessionId: selected.id, rules: selectedRules }]
              : [],
          }
        : currentPermissionState(),
      permissions: permissionProjection.listRequests(),
    };
  }

  function permissionError(
    code: string,
    message: string,
  ): Error & { code: string } {
    return Object.assign(new Error(message), { code });
  }

  async function getSessionIndex(): Promise<readonly UiSessionIndexEntry[]> {
    return stateStore.getSessionIndex();
  }

  async function validatePermissionRoot(
    sessionId: string,
  ): Promise<UiSessionIndexEntry> {
    const core = await options.sessionManager?.get(sessionId);
    if (core && !isPrimarySession(core))
      throw permissionError(
        "PERMISSION_SCOPE_CHANGED",
        "Select a primary session to manage permissions",
      );
    const session = (await getSessionIndex()).find(
      (item) => item.id === sessionId,
    );
    const projectRoot = await resolveProjectRoot();
    // Permissions follow membership, like viewing: a moving session's
    // current turn and its target workspace may both ask.
    if (
      !session ||
      (core
        ? !isSessionInWorkingDirectory(core, projectRoot)
        : session.workingDirectory !== undefined &&
          !sameSessionDirectory(session.workingDirectory, projectRoot))
    )
      throw permissionError(
        "PERMISSION_SCOPE_CHANGED",
        "Permission session is unavailable",
      );
    return session;
  }

  let selectionGeneration = 0;
  async function selectSessionMetadata(sessionId: string): Promise<void> {
    const generation = ++selectionGeneration;
    await ready;
    await validatePermissionRoot(sessionId);
    void enterSession(sessionId).catch((error: unknown) => {
      publishNotice({
        key: `session:initialize:${sessionId}`,
        level: "error",
        title: "Session unavailable",
        message: getErrorMessage(error),
      });
    });
    if (generation !== selectionGeneration)
      throw permissionError(
        "PERMISSION_SCOPE_CHANGED",
        "Session selection has changed",
      );
    draftStartupPermission = undefined;
    await stateStore.setActiveSessionId(sessionId);
    void publishSessionIndexInvalidation().catch(() => {
      /* History is independent of selection. */
    });
  }

  // The hot UI page can be empty even when storage contains messages.
  // Require authoritative metadata and all message/run/prompt owners to agree.
  async function isAuthoritativelyEmptySession(
    candidate: CoreSession | UiSession | null | undefined,
    projectRoot: string,
    additional?: readonly string[],
  ): Promise<boolean> {
    if (
      !candidate ||
      candidate.executionMode === "plan" ||
      (candidate.permissionLevel ?? "default") !== "default" ||
      permissionState.getSessionRules(candidate.id).length > 0 ||
      !matchesInitialWorkspaces(candidate, projectRoot, additional)
    )
      return false;
    if ("stats" in candidate) {
      if (
        !isUserFacingSession(candidate) ||
        candidate.status !== "active" ||
        candidate.stats.messageCount !== 0
      )
        return false;
    } else if (candidate.messages.length !== 0) {
      return false;
    }
    const hotView = await stateStore.getSession(candidate.id);
    if (hotView?.messages.length) return false;
    if ((pendingRuntimePromptsBySession.get(candidate.id) ?? 0) > 0)
      return false;
    const [page, runs, hasPrompt] = await Promise.all([
      messageManager.listPageBySession(candidate.id, { limit: 1 }),
      sourceLedger.listBySession(candidate.id, { limit: 1 }),
      promptSubmissionStore.hasForSession(promptScopeKey, candidate.id),
    ]);
    return !page.messages.length && !page.hasMore && !runs.length && !hasPrompt;
  }

  async function isSessionIdAuthoritativelyEmpty(
    sessionId: string,
    projectRoot: string,
    additional?: readonly string[],
  ): Promise<boolean> {
    const candidate = options.sessionManager
      ? await options.sessionManager.get(sessionId)
      : await stateStore.getSession(sessionId);
    return isAuthoritativelyEmptySession(candidate, projectRoot, additional);
  }

  async function findReusableEmptySession(
    input: Parameters<UiBackendClient["createSession"]>[0],
    projectRoot: string,
  ): Promise<CoreSession | UiSession | null> {
    const sessionManager = options.sessionManager;
    const reuseSessionId = input?.reuseSessionId;
    if (reuseSessionId) {
      const candidate = sessionManager
        ? await sessionManager.get(reuseSessionId)
        : await stateStore.getSession(reuseSessionId);
      if (
        candidate &&
        (await isAuthoritativelyEmptySession(candidate, projectRoot))
      )
        return candidate;
    }
    const inactive = input?.reuseInactiveEmpty;
    if (!inactive) return null;
    const excluded = new Set(inactive.excludeSessionIds);
    if (reuseSessionId) excluded.add(reuseSessionId);
    const candidates = sessionManager
      ? await sessionManager.listByWorkingDirectory(projectRoot, {
          status: "active",
        })
      : (await stateStore.readSnapshot()).sessions;
    for (const candidate of candidates) {
      if (
        excluded.has(candidate.id) ||
        ("stats" in candidate &&
          (!isUserFacingSession(candidate) ||
            candidate.stats.messageCount !== 0))
      )
        continue;
      if (await isAuthoritativelyEmptySession(candidate, projectRoot))
        return candidate;
    }
    return null;
  }

  function createSessionMetadata(
    input?: Parameters<UiBackendClient["createSession"]>[0],
  ): Promise<UiSessionCreationResult> {
    return withSessionAdmission("write", () =>
      createSessionMetadataWork(input),
    );
  }

  async function createSessionMetadataWork(
    input?: Parameters<UiBackendClient["createSession"]>[0],
  ): Promise<UiSessionCreationResult> {
    await ready;
    const index = await getSessionIndex();
    for (const entry of index) sessionIds.reserve(entry.id);
    const projectRoot = await resolveProjectRoot();
    const reusable = await findReusableEmptySession(input, projectRoot);
    if (reusable) {
      if (reusable.id !== input?.reuseSessionId)
        await initializeSessionView(reusable.id);
      return {
        created: false,
        id: reusable.id,
        title: reusable.title,
        workingDirectory: reusable.workingDirectory,
        createdAt:
          "stats" in reusable
            ? new Date(reusable.createdAt).toISOString()
            : reusable.createdAt,
        updatedAt:
          "stats" in reusable
            ? new Date(reusable.updatedAt).toISOString()
            : reusable.updatedAt,
      };
    }
    const createdAt = timestamp();
    const core = await options.sessionManager?.create(projectRoot, {
      agentName: options.agentManager?.getDefault() ?? "default",
      title: "New session",
    });
    const session: UiSession = core
      ? sessionMetadataToUiSession(core)
      : {
          id: sessionIds.next(),
          title: "New session",
          workingDirectory: projectRoot,
          workspaceDirectory:
            resolveInstanceConfigProjectDirectory(projectRoot),
          createdAt,
          updatedAt: createdAt,
          messages: [],
        };
    await initializeSessionView(session.id, session);
    await upsertSession(session);
    publish({ type: "session.updated", session });
    return {
      created: true,
      id: session.id,
      title: session.title,
      workingDirectory: session.workingDirectory,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }

  function resolveProjectRoot(): Promise<string> {
    return Promise.resolve(
      explicitRoot ? instanceRoot : canonicalDirectory(process.cwd()),
    );
  }

  async function mcpSettingsVersion(directory: string | null): Promise<string> {
    return (await settingsConfigVersion(directory)).mcp;
  }

  // Project settings may live above the selected directory. They never widen the session scope.
  let configRoot: { directory: string; root: Promise<string> } | undefined;
  async function resolveConfigProjectDirectory(): Promise<string | null> {
    const directory = resolveInstanceConfigProjectDirectory(
      await resolveProjectRoot(),
    );
    if (!directory) return null;
    if (configRoot?.directory === directory) return configRoot.root;
    const root = Project.getProjectRoot(directory)
      .then((found) => found ?? directory)
      .catch((error: unknown) => {
        if (configRoot?.root === root) configRoot = undefined;
        throw error;
      });
    configRoot = { directory, root };
    return root;
  }

  async function resolveSessionScope(
    sessionId?: string,
  ): Promise<SessionConfigScope> {
    const sessions = options.sessionManager;
    const projectDirectory = resolveInstanceConfigProjectDirectory(
      await resolveProjectRoot(),
    );
    if (!sessions && sessionId) {
      const session = await stateStore.getSession(sessionId);
      if (session?.workspaceDirectory !== undefined)
        return configScopeForWorkspace(
          projectDirectory,
          session.workspaceDirectory,
        );
    }
    return resolveSessionConfigScope({
      instanceProjectDirectory: projectDirectory,
      sessionId,
      lookupSession: sessions
        ? (id): ReturnType<typeof sessions.get> => sessions.get(id)
        : undefined,
    });
  }

  function getGlobalSkillRegistry(): Promise<SkillRegistry> {
    globalSkillRegistryPromise ??= (async (): Promise<SkillRegistry> => {
      const directories = await loadConfiguredSkillDirectories({
        projectDirectory: null,
        onNotice: publishNotice,
      });
      globalSkillDirectoriesSignature = JSON.stringify(directories);
      return new SkillRegistry({
        loader: new SkillLoader({
          directories,
          logger: createSkillLogger(),
          projectDirectory: null,
        }),
      });
    })().catch((error: unknown) => {
      globalSkillRegistryPromise = undefined;
      throw error;
    });
    return globalSkillRegistryPromise;
  }

  function getSkillRegistry(): Promise<SkillRegistry> {
    skillRegistryPromise ??= (async (): Promise<SkillRegistry> => {
      const configProjectDirectory = await resolveConfigProjectDirectory();
      if (configProjectDirectory === null) {
        const globalRegistry = await getGlobalSkillRegistry();
        skillDirectoriesSignature = globalSkillDirectoriesSignature;
        return globalRegistry;
      }
      const directories = await loadConfiguredSkillDirectories({
        projectDirectory: configProjectDirectory,
        onNotice: publishNotice,
      });
      skillDirectoriesSignature = JSON.stringify(directories);
      return new SkillRegistry({
        loader: new SkillLoader({
          directories,
          logger: createSkillLogger(),
          projectDirectory: configProjectDirectory,
        }),
      });
    })().catch((error: unknown) => {
      skillRegistryPromise = undefined;
      throw error;
    });
    return skillRegistryPromise;
  }

  async function getSkillRegistryForSession(
    sessionId?: string,
  ): Promise<SkillRegistry> {
    const scope = await resolveSessionScope(sessionId);
    return scope === "global" ? getGlobalSkillRegistry() : getSkillRegistry();
  }

  const modelClients = createModelClientPool(options);
  const sessionModels = new Map<
    string,
    { entryId: string; client: LLMClientInstance }
  >();

  function matchesSelectedModel(
    sessionId: string,
    runModel: RunModel,
  ): boolean {
    const selected = sessionModels.get(sessionId);
    return (
      selected?.entryId === runModel.entryId &&
      selected.client === runModel.client
    );
  }

  function observeSessionModel(
    sessionId: string,
    entryId: string,
    client: LLMClientInstance,
  ): void {
    const previous = sessionModels.get(sessionId);
    if (
      previous &&
      (previous.entryId !== entryId || previous.client !== client)
    ) {
      contextWindowUsage.clearSession(sessionId);
    }
    sessionModels.set(sessionId, { entryId, client });
  }

  async function sessionModelEntryId(
    sessionId: string,
  ): Promise<string | undefined> {
    const core = await options.sessionManager?.get(sessionId);
    return core
      ? core.modelEntryId
      : (await stateStore.getSession(sessionId))?.modelEntryId;
  }

  async function modelConfigDirectory(
    sessionId?: string,
    scope?: SessionConfigScope,
  ): Promise<string | null> {
    if (scope === "global") return null;
    const directory = await resolveConfigProjectDirectory();
    if (scope === "project") return directory;
    return (await resolveSessionScope(sessionId)) === "global"
      ? null
      : directory;
  }

  async function resolveSessionModel(
    sessionId?: string,
    modelEntryId?: string,
  ): Promise<ResolvedModelClient> {
    if (sessionId) await requireOwnedSession(sessionId);
    return modelClients.resolve(
      await modelConfigDirectory(sessionId),
      modelEntryId ??
        (sessionId ? await sessionModelEntryId(sessionId) : undefined),
    );
  }

  async function resolveRunModel(input: {
    sessionId: string;
    modelEntryId?: string;
    hasModelSnapshot?: boolean;
    configScope?: SessionConfigScope;
  }): Promise<RunModel> {
    const selected = input.hasModelSnapshot
      ? input.modelEntryId
      : (input.modelEntryId ?? (await sessionModelEntryId(input.sessionId)));
    const resolved = await modelClients.resolve(
      await modelConfigDirectory(input.sessionId, input.configScope),
      selected,
    );
    if (resolved.removedEntryId) {
      const session = await stateStore.getSession(input.sessionId);
      const core = await options.sessionManager?.get(input.sessionId);
      if ((core ?? session)?.modelEntryId === resolved.removedEntryId) {
        const updatedCore = await options.sessionManager?.update(
          input.sessionId,
          { modelEntryId: undefined },
          { expectedModelEntryId: resolved.removedEntryId },
        );
        if (session) {
          const updated = updatedCore
            ? {
                ...session,
                ...sessionMetadataToUiSession(updatedCore),
                messages: session.messages,
              }
            : { ...session, modelEntryId: undefined };
          await upsertSession(updated);
          publish({ type: "session.updated", session: cloneSession(updated) });
        }
      }
      publishNotice({
        key: `model:entry-removed:${input.sessionId}`,
        level: "warning",
        title: "Model removed",
        message: `The selected model was removed. Using default ${resolved.entry.provider}/${resolved.entry.model}.`,
      });
    }
    // A queued execution may deliberately use an older selection. Its usage
    // must not replace the model currently displayed by this session.
    try {
      const current = await resolveSessionModel(input.sessionId);
      observeSessionModel(input.sessionId, current.entry.id, current.client);
    } catch {
      sessionModels.delete(input.sessionId);
      contextWindowUsage.clearSession(input.sessionId);
    }
    return createRunModel(
      resolved.entry.id,
      resolved.client,
      resolved.entry.autoCompactWindowTokens,
    );
  }

  async function currentModelFromOptions(
    sessionId?: string,
  ): Promise<CommandModelSummary | null> {
    const exists = sessionId
      ? ((await options.sessionManager?.get(sessionId)) ??
        (await stateStore.getSession(sessionId)))
      : undefined;
    const current = await currentConnectModelFromOptions(
      exists ? sessionId : undefined,
    );
    return current ? { ...current, active: true, label: current.model } : null;
  }

  async function currentConnectModelFromOptions(
    sessionId?: string,
    draftEntryId?: string,
  ): Promise<UiCurrentModelConfig | null> {
    try {
      if (sessionId) await requireOwnedSession(sessionId);
      const selected = sessionId
        ? await sessionModelEntryId(sessionId)
        : draftEntryId;
      const { config, entry, source } = await modelClients.read(
        await modelConfigDirectory(sessionId),
        selected,
      );
      const reasoning = reasoningCapabilityView(
        config,
        await currentDiscoveryState(undefined, undefined, entry.id),
      );
      return {
        id: entry.id,
        source,
        apiKeyEnv: config.apiKeyEnv,
        baseUrl: config.baseUrl,
        ...modelEntryNumericView(
          entry,
          undefined,
          modelEntryDiscoveryState(
            entry.id,
            {},
            modelProfileRouteKey(entry, entry.provider),
          )?.context,
        ),
        interfaceProvider: config.interfaceProvider,

        model: config.model,
        provider: config.provider,
        // This query describes the next turn's configuration. Settings keeps
        // the capability default separate from the entry's saved preference.
        reasoning:
          reasoning.status === "identified" && config.reasoning
            ? {
                ...reasoning,
                default: { ...reasoning.default, ...config.reasoning },
              }
            : reasoning,
      };
    } catch (error) {
      if (error instanceof ConfigError && error.code === "FILE_NOT_FOUND")
        return null;
      throw error;
    }
  }

  async function sessionReasoningPreference(
    sessionId: string,
    modelEntryId?: string,
  ): Promise<ReasoningConfig | undefined> {
    const core = await options.sessionManager?.get(sessionId);
    const session = core ?? (await stateStore.getSession(sessionId));
    const preference = normalizeSessionReasoning(session?.reasoning);
    if (!preference) return undefined;
    const { client } = await resolveSessionModel(sessionId, modelEntryId);
    return filterReasoningPreference(sessionId, preference, client.config);
  }

  function filterReasoningPreference(
    sessionId: string,
    preference: ReasoningConfig,
    config: ResolveRequestReasoningOptions,
  ): ReasoningConfig | undefined {
    if (compatibleReasoning(preference, config)) return { ...preference };
    publishNotice({
      key: `model:reasoning-fallback:${sessionId}`,
      level: "warning",
      title: "Reasoning preference reset",
      message:
        "This model does not support the selected reasoning preference. Using its default.",
    });
    return undefined;
  }

  function compatibleReasoning(
    preference: ReasoningConfig,
    config: ResolveRequestReasoningOptions,
  ): boolean {
    const view = reasoningCapabilityView(config);
    if (view.status !== "identified") return true;
    try {
      validateSessionEffort(preference, config);
      return true;
    } catch {
      return false;
    }
  }

  function validateSessionEffort(
    preference: ReasoningConfig,
    config: ResolveRequestReasoningOptions,
  ): void {
    // Resolve the effort as if thinking were on, without testing whether the
    // model's temperature would also be allowed in that configuration.
    resolveRequestReasoning({
      ...config,
      reasoning: preference,
      temperature: undefined,
    });
  }

  async function requireOwnedSession(sessionId: string): Promise<UiSession> {
    const core = await options.sessionManager?.get(sessionId);
    const stored = await stateStore.getSession(sessionId);
    const session = core
      ? {
          ...stored,
          ...sessionMetadataToUiSession(core),
          messages: stored?.messages ?? [],
        }
      : stored;
    if (!session) throw new Error(`Session ${sessionId} not found`);
    const projectRoot = await resolveProjectRoot();
    if (
      session.workingDirectory &&
      !(core
        ? isSessionInWorkingDirectory(core, projectRoot)
        : sameSessionDirectory(session.workingDirectory, projectRoot))
    )
      throw new Error("Session belongs to another workspace");
    return session;
  }

  async function assertModelEntrySelectable(
    modelEntryId: string,
  ): Promise<void> {
    const document = await readModelDocument();
    if (
      options.llmClient &&
      document.models.length === 0 &&
      modelEntryId === "injected"
    )
      return;
    const entry = document.models.find((entry) => entry.id === modelEntryId);
    if (!entry) throw new ModelSettingsError("MODEL_NOT_FOUND");
    if (!configurationComplete(entry))
      throw new ModelSettingsError("MODEL_CONFIG_INCOMPLETE");
  }

  async function updateSessionReasoningInternal(
    input: Parameters<UiBackendClient["updateSessionReasoning"]>[0],
  ): ReturnType<UiBackendClient["updateSessionReasoning"]> {
    const session = await requireOwnedSession(input.sessionId);
    if (session.isSideChat) throw new SideChatUnsupportedError();
    validateReasoningConfig(input.reasoning ?? undefined);
    const preference = normalizeSessionReasoning(input.reasoning);
    if (preference)
      validateSessionEffort(
        preference,
        (await resolveSessionModel(input.sessionId)).client.config,
      );
    await options.sessionManager?.update(input.sessionId, {
      reasoning: preference,
    });
    const updated = {
      ...session,
      reasoning: preference,
      updatedAt: timestamp(),
    };
    await upsertSession(updated);
    publish({ type: "session.updated", session: cloneSession(updated) });
    return updated;
  }

  async function renameSessionInternal(
    input: UiRenameSessionInput,
  ): Promise<UiSession> {
    const session = await requireOwnedSession(input.sessionId);
    if (session.isSideChat) throw new SideChatUnsupportedError();
    const core = await options.sessionManager?.get(input.sessionId);
    if (core && !isPrimarySession(core))
      throw new Error(`Cannot rename subagent session: ${input.sessionId}`);
    if (core?.status === "archived")
      throw new SessionArchiveError("SESSION_ARCHIVED", input.sessionId);
    const title = normalizeSessionTitle(input.title);
    if (title === "") throw new Error("Title is required");
    if (title.length > SESSION_TITLE_MAX_LENGTH)
      throw new Error(
        `Title is longer than ${String(SESSION_TITLE_MAX_LENGTH)} characters`,
      );
    if (title === session.title) return session;
    if (!options.sessionManager?.rename)
      throw new Error("Session rename is not available in this backend");
    // Built from the renamed record, not the session read above, so a
    // concurrent change is not published back as stale metadata.
    const updated: UiSession = {
      ...session,
      ...sessionMetadataToUiSession(
        await options.sessionManager.rename(input.sessionId, title),
      ),
      messages: session.messages,
    };
    await upsertSession(updated);
    publish({ type: "session.updated", session: cloneSession(updated) });
    await publishSessionIndexInvalidation();
    return updated;
  }

  async function updateSessionModelInternal(
    input: Parameters<UiBackendClient["updateSessionModel"]>[0],
  ): ReturnType<UiBackendClient["updateSessionModel"]> {
    const session = await requireOwnedSession(input.sessionId);
    if (session.isSideChat) throw new SideChatUnsupportedError();
    if (input.modelEntryId !== null)
      await assertModelEntrySelectable(input.modelEntryId);
    let reasoning = normalizeSessionReasoning(session.reasoning);
    if (reasoning) {
      try {
        const resolved = await modelClients.resolve(
          await modelConfigDirectory(input.sessionId),
          input.modelEntryId ?? undefined,
        );
        if (!compatibleReasoning(reasoning, resolved.client.config))
          reasoning = undefined;
      } catch (error) {
        if (
          !(
            error instanceof ConfigError &&
            error.code === "FILE_NOT_FOUND" &&
            input.modelEntryId === null
          )
        )
          throw error;
      }
    }
    const patch = { modelEntryId: input.modelEntryId ?? undefined, reasoning };
    const core = await options.sessionManager?.update(input.sessionId, patch);
    const updated = core
      ? {
          ...session,
          ...sessionMetadataToUiSession(core),
          messages: session.messages,
        }
      : { ...session, ...patch, updatedAt: timestamp() };
    await upsertSession(updated);
    publish({ type: "session.updated", session: cloneSession(updated) });

    contextWindowUsage.clearSession(input.sessionId);
    await getContextWindowUsageInternal({ sessionId: input.sessionId }).catch(
      () => null,
    );
    return updated;
  }

  /** One list snapshot drives both the row markers and the selected subagent. */
  async function listModelsFromOptions(
    sessionId?: string,
  ): Promise<CommandModelList> {
    const current = await currentModelFromOptions(sessionId);
    const document = await readModelDocument();
    const complete = document.models.filter(configurationComplete);
    const subagent = subagentModelSummary(document);
    // An injected client has no entries on disk; show what runs.
    if (complete.length === 0)
      return {
        models: current ? [{ ...current, default: true, subagent: false }] : [],
        subagent,
      };
    const defaultId = sessionId
      ? (await currentConnectModelFromOptions())?.id
      : current?.id;
    const models = complete.map((entry) => ({
      id: entry.id,
      label: entry.label ?? entry.model,
      provider: entry.provider,
      model: entry.model,
      interfaceProvider: entry.interfaceProvider,
      baseUrl: entry.baseUrl,
      ...(entry.apiKeyEnv === undefined ? {} : { apiKeyEnv: entry.apiKeyEnv }),
      active: entry.id === current?.id,
      default: entry.id === defaultId,
      subagent: entry.id === subagent?.id,
    }));
    return { models, subagent };
  }

  async function resolveCoreSessionDisplayTitle(
    session: CoreSession,
  ): Promise<string> {
    if (!isDefaultSessionTitle(session.title)) {
      return session.title;
    }

    try {
      const messages = await messageManager.listBySession(session.id);
      return resolveSessionDisplayTitle({
        messages,
        title: session.title,
      });
    } catch {
      return session.title;
    }
  }

  function resolveUiSessionDisplayTitle(session: UiSession): string {
    if (!isDefaultSessionTitle(session.title)) {
      return session.title;
    }

    for (const message of session.messages) {
      if (message.role !== "user") {
        continue;
      }
      const text = message.parts
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join(" ")
        .trim();
      if (text !== "") {
        return createTemporarySessionTitle(text);
      }
    }

    return session.title;
  }

  async function listSessionsFromState(): Promise<
    readonly CommandSessionSummary[]
  > {
    const projectRoot = await resolveProjectRoot();
    if (options.sessionManager) {
      const sessions = await options.sessionManager.listByWorkingDirectory(
        projectRoot,
        {
          status: "active",
        },
      );
      return Promise.all(
        sessions
          .filter(
            (session) =>
              isUserFacingSession(session) &&
              isSessionInWorkingDirectory(session, projectRoot),
          )
          .sort(sortCoreSessionsByUpdatedAtDesc)
          .map(async (session) => ({
            createdAt: session.createdAt,
            id: session.id,
            title: await resolveCoreSessionDisplayTitle(session),
            updatedAt: session.updatedAt,
          })),
      );
    }
    const snapshot = await stateStore.readSnapshot();
    return snapshot.sessions
      .filter((session) => !session.isSideChat)
      .filter(
        (session) =>
          session.workingDirectory === undefined ||
          sameSessionDirectory(session.workingDirectory, projectRoot),
      )
      .sort(sortUiSessionsByUpdatedAtDesc)
      .map((session) => ({
        createdAt: parseUiTimestamp(session.createdAt),
        id: session.id,
        title: resolveUiSessionDisplayTitle(session),
        updatedAt: parseUiTimestamp(session.updatedAt),
      }));
  }

  async function resolveNewSessionProjectRoot(
    snapshot: UiSnapshot,
  ): Promise<string> {
    const activeSession = snapshot.sessions.find(
      (session) => session.id === snapshot.activeSessionId,
    );
    if (
      activeSession?.workingDirectory &&
      activeSession.workingDirectory !== ""
    ) {
      return activeSession.workingDirectory;
    }
    return resolveProjectRoot();
  }

  /**
   * Reuse an existing empty session for `/new`. The session is treated as if
   * it had just been created: its `updatedAt` is bumped (core metadata and UI
   * state) so recency-sorted session lists move it to the top, and a
   * `session.updated` event is always published so connected clients reorder.
   */

  async function activateSessionForNewCommand(input: {
    readonly coreSession?: CoreSession;
    readonly session: UiSession;
  }): Promise<CommandSessionSummary> {
    await initializeSessionView(input.session.id, input.session);
    sessionIds.reserve(input.session.id);

    let updatedAt = timestamp();
    if (options.sessionManager && input.coreSession) {
      const touched = await options.sessionManager.update(
        input.coreSession.id,
        {},
      );
      updatedAt = new Date(touched.updatedAt).toISOString();
    }

    const session: UiSession = { ...input.session, updatedAt };
    await upsertSession(session);
    await setActiveSessionAndReconcileStatus(session.id);
    publish({ type: "session.updated", session: cloneSession(session) });
    await publishSessionIndexInvalidation();

    return {
      created: false,
      id: session.id,
      title: session.title,
    };
  }

  function createSessionFromCommand(input?: {
    readonly reuseInactiveEmptySessions?: boolean;
  }): Promise<CommandSessionSummary> {
    draftStartupPermission = undefined;
    return withSessionAdmission("write", () =>
      createSessionFromCommandWork(input),
    );
  }

  async function createSessionFromCommandWork(input?: {
    readonly reuseInactiveEmptySessions?: boolean;
  }): Promise<CommandSessionSummary> {
    await ready;
    await reserveIdsFromState();
    const snapshot = await stateStore.readSnapshot();
    const createdAt = timestamp();
    const projectRoot = await resolveNewSessionProjectRoot(snapshot);
    const title = "New session";
    const agentName = options.agentManager?.getDefault() ?? "default";
    const resolved = await resolveSessionForNewPrompt({
      createSession: async () => {
        if (options.sessionManager) {
          const created = await options.sessionManager.create(projectRoot, {
            agentName,
            title,
          });
          return sessionMetadataToUiSession(created);
        }
        return {
          id: sessionIds.next(),
          title,
          messages: [],
          workingDirectory: projectRoot,
          workspaceDirectory:
            resolveInstanceConfigProjectDirectory(projectRoot),
          createdAt,
          updatedAt: createdAt,
        };
      },
      getUiSession: (id) => stateStore.getSession(id),
      isAuthoritativelyEmpty: (id) =>
        isSessionIdAuthoritativelyEmpty(id, projectRoot),
      projectRoot,
      reuseInactiveEmptySessions: input?.reuseInactiveEmptySessions ?? true,
      sessionManager: options.sessionManager,
      snapshot,
    });
    const session = resolved.session;
    await initializeSessionView(session.id, session);

    if (!resolved.isNewSession) {
      return activateSessionForNewCommand({
        ...(resolved.coreSession ? { coreSession: resolved.coreSession } : {}),
        session,
      });
    }

    sessionIds.reserve(session.id);
    await upsertSession(session);
    await setActiveSessionAndReconcileStatus(session.id);
    publish({ type: "session.updated", session: cloneSession(session) });
    await publishSessionIndexInvalidation();

    return { created: true, id: session.id, title: session.title };
  }

  function sideChatStorage(): NonNullable<
    InProcessUiBackendOptions["sideChatStorage"]
  > {
    if (!options.sideChatStorage)
      throw new SideChatUnsupportedError(
        "Side chat requires persistent session storage",
      );
    return options.sideChatStorage;
  }

  async function forgetSessionState(sessionId: string): Promise<void> {
    sessionMetadataById.delete(sessionId);
    permission.clearSession(sessionId);
    usageBindings.delete(sessionId);
    await stateStore.removeSession?.(sessionId);
    appliedRewinds.delete(sessionId);
    goalSnapshotsBySession.delete(sessionId);
    uiGoalsBySession.delete(sessionId);
    uiTodosBySession.delete(sessionId);
    todoProjectionScopesBySession.delete(sessionId);
  }

  async function shellSessionTree(
    rootIds: readonly string[],
  ): Promise<string[]> {
    const seen = new Set<string>();
    const pending = [...rootIds];
    while (pending.length) {
      const id = pending.pop();
      if (id === undefined) break;
      if (seen.has(id)) continue;
      seen.add(id);
      const children = (await options.sessionManager?.listChildren(id)) ?? [];
      pending.push(...children.map((child) => child.id));
    }
    return [...seen];
  }

  const shellAdmissionFences = new Set<string>();
  const closingSideChats = new Map<string, Promise<void>>();
  function closeSideChatInternal(sessionId: string): Promise<void> {
    const existing = closingSideChats.get(sessionId);
    if (existing) return existing;
    const closing = close().finally(() => closingSideChats.delete(sessionId));
    closingSideChats.set(sessionId, closing);
    return closing;

    async function close(): Promise<void> {
      const storage = sideChatStorage();
      // Drain submissions admitted before close. Other sessions may submit during shutdown.
      await withSessionAdmission("write", () => Promise.resolve());
      const session = readSessionRow(storage.db, sessionId);
      if (!session) return;
      if (!session.sideChat)
        throw new SideChatUnsupportedError("Only a side chat can be closed");
      if (session.sideChat.ownerId !== processOwnerId)
        throw new SessionRunBusyError(sessionId, []);
      const shellIds = await shellSessionTree([sessionId]);
      const shellRuntime = await runtimeController.getRuntime();
      await shellRuntime.preflightShellSessions?.(shellIds);
      await shellRuntime.stopShellSessions?.(shellIds);
      await stopSideChatWork(storage.db, sessionId, {
        abort: abortPromptRun,
        cancel: (promptId, leaseId) =>
          promptScheduler.cancelQueued(promptId, leaseId),
        hasLocalWork: () =>
          activePromptsBySession.has(sessionId) ||
          pendingRuntimePromptsBySession.has(sessionId),
      });
      const deleted = await deleteSideChatSession(storage.db, sessionId);
      await forgetDeletedSession(sessionId);
      await cleanupDeletedSessionFiles(deleted, storage.deletedSessionFiles);
      await publishSessionIndexInvalidation();
    }
  }

  async function forgetDeletedSession(sessionId: string): Promise<void> {
    await sessionInitializationById.get(sessionId)?.catch(() => undefined);
    await forgetSessionState(sessionId);
    sourceProjection.removeSession(sessionId);
    sessionSubviewFailures.delete(sessionId);
    contextWindowUsage.clearSession(sessionId);
    bus.publish(SessionEvent.Removed, { sessionId });
  }

  // Archive and permanent deletion share the same admission guard.
  const archivingSessions = new Set<string>();
  async function archiveSessionInternal(
    input: UiArchiveSessionInput,
  ): Promise<void> {
    const sessionId = input.sessionId.trim();
    if (sessionId.length === 0) {
      throw new Error("sessionId is required");
    }
    if (!options.sessionManager) {
      throw new Error("Session archive is not available in this backend");
    }
    const snapshot = await stateStore.readSnapshot();
    const session = await options.sessionManager.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (session.sideChat) throw new SideChatUnsupportedError();
    if (!isPrimarySession(session)) {
      throw new Error(`Cannot archive subagent session: ${sessionId}`);
    }

    const seen = new Set<string>();
    const pending = [sessionId];
    while (pending.length > 0) {
      const id = pending.pop();
      if (id === undefined) break;
      if (seen.has(id)) continue;
      seen.add(id);
      const runs = await sourceLedger.getActiveRuns(id);
      if (
        activePromptsBySession.has(id) ||
        runs.length > 0 ||
        (await promptSubmissionStore.hasUnfinishedForSession(id))
      ) {
        throw new SessionRunBusyError(
          sessionId,
          runs.map((run) => run.runId),
        );
      }
      const children = await options.sessionManager.listChildren(id);
      pending.push(...children.map((child) => child.id));
    }

    if (options.sideChatStorage) {
      const children = sideChatsForMain(options.sideChatStorage.db, sessionId);
      const localChildren = children.filter((child) =>
        sameSessionDirectory(child.workingDirectory, promptScopeKey),
      );
      const remoteChildren = children.filter(
        (child) =>
          !sameSessionDirectory(child.workingDirectory, promptScopeKey),
      );
      if (children.some((child) => child.ownerId !== processOwnerId))
        throw new SessionRunBusyError(sessionId, []);
      if (
        remoteChildren.length &&
        (!options.closeSideChatInWorkspace ||
          !options.releaseSideChatShellInWorkspace ||
          !options.preflightSideChatInWorkspace)
      ) {
        const child = remoteChildren[0];
        throw new SessionMovedError(child.sideChatId, child.workingDirectory);
      }
      const shellIds = await shellSessionTree([
        sessionId,
        ...localChildren.map((child) => child.sideChatId),
      ]);
      const shellRuntime = await runtimeController.getRuntime();
      if (
        localChildren.some(
          (child) =>
            shellAdmissionFences.has(child.sideChatId) ||
            closingSideChats.has(child.sideChatId),
        )
      )
        throw new SessionRunBusyError(sessionId, []);
      for (const child of localChildren)
        shellAdmissionFences.add(child.sideChatId);
      const reserved: typeof remoteChildren = [];
      try {
        await shellRuntime.preflightShellSessions?.(shellIds);
        for (const child of remoteChildren) {
          if (!options.preflightSideChatInWorkspace)
            throw new SessionMovedError(
              child.sideChatId,
              child.workingDirectory,
            );
          await options.preflightSideChatInWorkspace(
            child.workingDirectory,
            child.sideChatId,
          );
          reserved.push(child);
        }
        await shellRuntime.stopShellSessions?.(shellIds);
        for (const child of children) {
          if (sameSessionDirectory(child.workingDirectory, promptScopeKey))
            await closeSideChatInternal(child.sideChatId);
          else if (options.closeSideChatInWorkspace)
            await options.closeSideChatInWorkspace(
              child.workingDirectory,
              child.sideChatId,
            );
          else
            throw new SessionMovedError(
              child.sideChatId,
              child.workingDirectory,
            );
        }
        const archived = await archiveIdleRoot(
          options.sideChatStorage.db,
          sessionId,
          now().getTime(),
        );
        bus.publish(SessionEvent.Updated, { session: archived });
      } finally {
        for (const child of localChildren)
          shellAdmissionFences.delete(child.sideChatId);
        const releaseRemote = options.releaseSideChatShellInWorkspace;
        if (releaseRemote)
          await Promise.allSettled(
            reserved.map((child) =>
              releaseRemote(child.workingDirectory, child.sideChatId),
            ),
          );
      }
    } else {
      await options.sessionManager.update(sessionId, { status: "archived" });
    }
    removeSubagentSession(sessionId);
    await forgetSessionState(sessionId);

    if (snapshot.activeSessionId === sessionId) {
      const remainingSessions = (
        await options.sessionManager.listByWorkingDirectory(
          session.workingDirectory,
          {
            status: "active",
          },
        )
      )
        .filter(isUserFacingSession)
        .filter((candidate) =>
          sameSessionDirectory(
            candidate.workingDirectory,
            session.workingDirectory,
          ),
        )
        .sort(sortCoreSessionsByUpdatedAtDesc);
      await setActiveSessionAndReconcileStatus(
        remainingSessions[0]?.id ?? null,
      );
    }

    await publishSessionIndexInvalidation();
  }

  /** The database decides where a session's next turn runs; a pending project change wins. */
  async function movedSessionTarget(
    sessionId: string,
  ): Promise<string | undefined> {
    const session = await options.sessionManager?.get(sessionId);
    if (!session) return undefined;
    const target = sessionTargetWorkingDirectory(session);
    return sameSessionDirectory(target, await resolveProjectRoot())
      ? undefined
      : target;
  }

  async function assertSessionRoutable(sessionId: string): Promise<void> {
    const target = await movedSessionTarget(sessionId);
    if (target !== undefined) throw new SessionMovedError(sessionId, target);
  }

  /**
   * Viewing needs only membership: while a moved session finishes its turn
   * here, both this and the target workspace show it. Starting a turn
   * (prompt, compact) must happen in the target directory.
   */
  async function assertCanUseAsPrimarySession(
    sessionId: string | undefined,
    operation: "compact" | "prompt" | "view" = "prompt",
  ): Promise<void> {
    if (!sessionId || !options.sessionManager) {
      return;
    }
    const session = await options.sessionManager.get(sessionId);
    if (session?.sideChat && session.sideChat.ownerId !== processOwnerId)
      throw new SessionArchiveError("SESSION_NOT_FOUND", sessionId);
    if (operation !== "view" && archivingSessions.has(sessionId))
      throw new SessionRunBusyError(sessionId, []);
    if (!session && sessionId.startsWith(SIDE_CHAT_ID_PREFIX))
      throw new SessionArchiveError("SESSION_NOT_FOUND", sessionId);
    if (operation !== "view" && closingSideChats.has(sessionId))
      throw new SessionRunBusyError(sessionId, []);
    if (operation !== "view") {
      await assertSessionRoutable(sessionId);
    } else if (
      session &&
      !isSessionInWorkingDirectory(session, await resolveProjectRoot())
    ) {
      throw new SessionMovedError(
        sessionId,
        sessionTargetWorkingDirectory(session),
      );
    }
    if (session?.isSubagent === true || session?.parentId !== undefined) {
      const action =
        operation === "compact"
          ? "manually compact context for"
          : "submit a primary prompt to";
      throw new Error(`Cannot ${action} subagent session: ${sessionId}`);
    }
  }

  async function syncSessionStatsBestEffort(sessionId: string): Promise<void> {
    if (!options.sessionManager?.incrementStats) {
      return;
    }

    try {
      const [session, messages] = await Promise.all([
        options.sessionManager.get(sessionId),
        messageManager.listBySession(sessionId),
      ]);
      if (!session) {
        return;
      }
      const messageCountDelta = messages.length - session.stats.messageCount;
      const lastMessageAt = maxMessageTimestamp(messages);
      if (
        messageCountDelta === 0 &&
        lastMessageAt === session.stats.lastMessageAt
      ) {
        return;
      }
      await options.sessionManager.incrementStats(sessionId, {
        lastMessageAt: lastMessageAt ?? null,
        messageCountDelta,
      });
    } catch (error) {
      const message = getErrorMessage(error);
      publishNotice({
        key: `session:stats:${sessionId}:${message}`,
        level: "warning",
        message: `Session metadata could not be updated: ${message}`,
        title: "Session warning",
      });
    }
  }

  async function isFirstUserMessageForTitle(input: {
    readonly coreSession?: CoreSession;
    readonly expectedTemporaryTitle?: string;
    readonly hasModelSnapshot?: boolean;
    readonly uiSession: UiSession;
  }): Promise<boolean> {
    if (
      input.coreSession?.isSubagent === true ||
      input.uiSession.messages.length > 0 ||
      (input.coreSession?.stats.messageCount ?? 0) > 0
    ) {
      return false;
    }
    if (await promptSubmissionStore.hasRewoundForSession(input.uiSession.id)) {
      return false;
    }
    const expectedTitle =
      input.expectedTemporaryTitle ??
      (await promptSubmissionStore
        .getSessionTitleExpected(promptScopeKey, input.uiSession.id)
        .catch(() => undefined));
    if (
      (!isDefaultSessionTitle(input.uiSession.title) &&
        input.uiSession.title !== expectedTitle) ||
      (input.coreSession &&
        !isDefaultSessionTitle(input.coreSession.title) &&
        input.coreSession.title !== expectedTitle)
    )
      return false;

    try {
      const messages = await messageManager.listBySession(input.uiSession.id);
      return messages.length === 0;
    } catch {
      return true;
    }
  }

  async function applyTemporarySessionTitle(input: {
    readonly session: UiSession;
    readonly title: string;
  }): Promise<UiSession> {
    if (input.session.title === input.title) {
      return input.session;
    }

    let updatedSession: UiSession;
    if (options.sessionManager?.update) {
      const updatedCoreSession = await options.sessionManager.update(
        input.session.id,
        { title: input.title },
        { expectedTitle: input.session.title },
      );
      updatedSession = {
        ...sessionMetadataToUiSession(updatedCoreSession),
        messages: input.session.messages,
      };
    } else {
      updatedSession = {
        ...input.session,
        title: input.title,
        updatedAt: timestamp(),
      };
    }

    await upsertSession(updatedSession);
    updatedSession =
      (await stateStore.getSession(updatedSession.id)) ?? updatedSession;
    publish({
      type: "session.updated",
      session: cloneSession(updatedSession),
    });
    if (updatedSession.title !== input.session.title)
      await publishSessionIndexInvalidation();
    return updatedSession;
  }

  const titleGeneration = new AbortController();
  const pendingTitles = new Set<Promise<void>>();

  function scheduleSessionTitleGeneration(input: {
    readonly runModel: RunModel;
    readonly expectedTitle: string;
    readonly firstUserMessage: string;
    readonly namingSource?: import("ohbaby-sdk").UiPromptNamingSource;
    readonly sessionId: string;
  }): void {
    if (disposed) return;
    const task = (async (): Promise<void> => {
      const llmClient = input.runModel.client;
      const generatedTitle = await generateSessionTitle({
        firstUserMessage: input.firstUserMessage,
        namingSource: input.namingSource,
        llmClient,
        logger: options.logger ?? NOOP_LOGGER,
        sessionId: input.sessionId,
        signal: titleGeneration.signal,
      });
      if (!generatedTitle || generatedTitle === input.expectedTitle) {
        return;
      }
      await applyGeneratedSessionTitleIfUnchanged({
        expectedTitle: input.expectedTitle,
        sessionId: input.sessionId,
        title: generatedTitle,
      });
    })().catch(() => undefined);
    pendingTitles.add(task);
    void task.then(() => pendingTitles.delete(task));
  }

  async function applyGeneratedSessionTitleIfUnchanged(input: {
    readonly expectedTitle: string;
    readonly sessionId: string;
    readonly title: string;
  }): Promise<void> {
    if (disposed) return;
    if (options.sessionManager?.update) {
      const coreSession = await options.sessionManager.get(input.sessionId);
      titleGeneration.signal.throwIfAborted();
      if (coreSession?.title !== input.expectedTitle) {
        return;
      }
      const updatedCoreSession = await options.sessionManager.update(
        input.sessionId,
        { title: input.title },
        { expectedTitle: input.expectedTitle },
      );
      titleGeneration.signal.throwIfAborted();
      if (
        updatedCoreSession.title !== input.title ||
        updatedCoreSession.status !== "active"
      )
        return;
      const uiSession = await stateStore.getSession(input.sessionId);
      titleGeneration.signal.throwIfAborted();
      if (
        uiSession &&
        (uiSession.title === input.expectedTitle ||
          uiSession.title === input.title)
      ) {
        const updatedUiSession = {
          ...sessionMetadataToUiSession(updatedCoreSession),
          messages: uiSession.messages,
        };
        if (uiSession.title === input.expectedTitle)
          await upsertSession(updatedUiSession);
        titleGeneration.signal.throwIfAborted();
        publish({
          type: "session.updated",
          session: cloneSession(updatedUiSession),
        });
      }
      await publishSessionIndexInvalidation();
      return;
    }

    const uiSession = await stateStore.getSession(input.sessionId);
    titleGeneration.signal.throwIfAborted();
    if (uiSession?.title !== input.expectedTitle) {
      return;
    }
    const updatedUiSession = {
      ...uiSession,
      title: input.title,
      updatedAt: timestamp(),
    };
    await upsertSession(updatedUiSession);
    titleGeneration.signal.throwIfAborted();
    publish({
      type: "session.updated",
      session: cloneSession(updatedUiSession),
    });
    await publishSessionIndexInvalidation();
  }

  async function executionTarget(
    sessionId: string,
    record: CoreSession | null | undefined,
    routeDirectory: string,
  ): Promise<ReturnType<typeof sessionExecutionTarget>> {
    const ownerId = record
      ? await resolveSessionOwnerId(record, async (id) =>
          options.sessionManager?.get(id),
        )
      : sessionId;
    return sessionExecutionTarget(
      ownerId,
      routeDirectory,
      record?.workspaceDirectory,
    );
  }

  async function resolveCompactTarget(
    compactOptions: UiCompactSessionOptions = {},
  ): Promise<{
    readonly projectRoot: string;
    readonly target: ReturnType<typeof sessionExecutionTarget>;
    readonly binding: string;
    readonly sessionId: string;
  }> {
    const snapshot = await stateStore.readSnapshot();
    const sessionId = compactOptions.sessionId ?? snapshot.activeSessionId;
    if (!sessionId) {
      throw new Error("No active session to compact");
    }

    await assertCanUseAsPrimarySession(sessionId, "compact");
    const [uiSession, coreSession] = await Promise.all([
      stateStore.getSession(sessionId),
      options.sessionManager?.get(sessionId),
    ]);
    if (coreSession?.sideChat) throw new SideChatUnsupportedError();
    if (!uiSession && !coreSession) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const projectRoot = coreSession
      ? sessionTargetWorkingDirectory(coreSession)
      : (uiSession?.workingDirectory ?? (await resolveProjectRoot()));
    return {
      projectRoot,
      sessionId,
      binding: usageBinding(projectRoot, coreSession),
      target: await executionTarget(sessionId, coreSession, projectRoot),
    };
  }

  async function editedSubmission(
    prompt: PromptSubmissionRecord,
    text: string,
    rewind = false,
  ): Promise<{
    text: string;
    namingSource?: PromptSubmissionRecord["namingSource"];
  }> {
    if (!text.trim() && !prompt.images?.length) {
      const message = "Enter a message or attach an image.";
      if (rewind)
        throw permissionError(REWIND_TARGET_INVALID_ERROR_CODE, message);
      throw new PromptSubmissionRejectedError(message);
    }
    const plain = { text, namingSource: undefined };
    const parsed = parseSlashCommandInput(text);
    if (!parsed) {
      // Older clients can resubmit the original, already-expanded queue record.
      return !rewind && text === prompt.text && legacySlashBody(prompt)
        ? { text, namingSource: prompt.namingSource }
        : plain;
    }
    if ((await options.sessionManager?.get(prompt.sessionId))?.sideChat)
      return plain;
    const catalog = await commandService.listCommands({
      surface: "tui",
      sessionId: prompt.sessionId,
    });
    const resolved = resolveSlashCommand(catalog, parsed);
    if (resolved.ok && resolved.command.source === "skill")
      return slashSubmission(
        resolved.command.path[0],
        resolved.rawArgs,
        resolved.body,
      );
    const original = slashSkillUsage(prompt.namingSource);
    if (!rewind || !original) return plain;
    if (parsed.segments[0]?.toLowerCase() === original.name)
      throw permissionError(
        REWIND_SKILL_UNAVAILABLE_ERROR_CODE,
        `Skill "${original.name}" is not available`,
      );
    return plain;
  }

  function rewindDatabase(): DatabaseConnection {
    const db = options.sideChatStorage?.db;
    if (!db) throw new Error("Rewind requires persistent session storage");
    return db;
  }
  function rewindScope(
    cut: ReturnType<typeof readRewindCut>,
  ): Parameters<typeof planRewindFiles>[1] {
    return {
      sessionId: cut.target.sessionId,
      promptId: cut.target.promptId,
      revision: cut.revision,
      promptIds: cut.prompts.map((p) => p.promptId),
      runIds: cut.runIds,
    };
  }
  async function rewindAccess(
    runtime: UiRuntimeComposition,
    sessionId: string,
  ): Promise<RewindAccess> {
    const session = readActiveMainSession(rewindDatabase(), sessionId);
    const workdir = resolveExecutionDirectory(
      await executionTarget(
        sessionId,
        session,
        sessionTargetWorkingDirectory(session),
      ),
    );
    return (file) => runtime.rewindFileAccess(sessionId, workdir, file);
  }
  async function withRewindSession<T>(
    sessionId: string,
    work: (db: DatabaseConnection, guard: () => void) => Promise<T>,
  ): Promise<T> {
    if (rewindingSessions.has(sessionId))
      throw new SessionRunBusyError(sessionId, []);
    const db = rewindDatabase();
    // Capture the peer boundary before waiting behind any in-flight local admission.
    const assertNoPeerWork = captureRewindPeerGuard(
      db,
      sessionId,
      options.subagentOwnerId,
    );
    rewindingSessions.add(sessionId);
    try {
      // Keep ordinary submissions outside the queue until the cut and its replacement are durable.
      return await promptAdmissions.exclusive(sessionId, async () => {
        await ready;
        return work(db, assertNoPeerWork);
      });
    } finally {
      rewindingSessions.delete(sessionId);
      sessionExecution.notify(sessionId);
    }
  }
  function canUndo(sessionId: string): boolean {
    return (
      isMainSessionIdle(sessionId) &&
      !archivingSessions.has(sessionId) &&
      executionRecoveryFor(sessionId).status === "ready"
    );
  }
  async function undoRewindInternal(
    input: UiUndoRewindInput,
    db: DatabaseConnection,
    guard: () => void,
  ): ReturnType<UiRewindClient["undoRewind"]> {
    const { sessionId, revision } = input;
    const token = Symbol("undoRewind");
    guard();
    readUndoCut(db, input, promptScopeKey);
    await initializeSessionView(sessionId);
    const reserved = await sourceProjection.owner.runControl(sessionId, () =>
      Promise.resolve(
        canUndo(sessionId) && sessionExecution.reserve(sessionId, token),
      ),
    );
    if (!reserved) throw new SessionRunBusyError(sessionId, []);
    try {
      const admission = await runtimeController.acquireRuntime();
      try {
        const access = await rewindAccess(admission.runtime, sessionId);
        const changed = await withRewindWriter(
          db,
          sessionId,
          revision,
          "undo",
          async () => {
            guard();
            const cut = readUndoCut(db, input, promptScopeKey, true);
            const items = await planUndoFiles(
              sessionId,
              cut.undo.files,
              cut.rows,
              access,
              false,
            );
            guard();
            return applyFilePlan(
              sessionId,
              items,
              access,
              () =>
                commitUndo(db, input, promptScopeKey, cut, timestamp(), guard),
              options.logger,
              approveRestorePlan(items),
            );
          },
          options.logger,
        );
        await refreshAfterRewind(db, sessionId, changed, admission.runtime);
        return { sessionId, revision: changed.revision };
      } finally {
        admission.release();
      }
    } finally {
      sessionExecution.release(token);
    }
  }
  async function refreshAfterRewind(
    db: DatabaseConnection,
    sessionId: string,
    changed: RewindChange,
    runtime: UiRuntimeComposition,
  ): Promise<void> {
    void cleanupFileHistory(db, sessionId, options.logger);
    // The rewind is durable from here. A failed refresh must not turn it into
    // an error: the cleared revision entry makes the next read rebuild again.
    await queueRewindRefresh(sessionId, changed.revision, async () => {
      await messageManager.notifyRewound(sessionId, changed.messageIds);
      for (const prompt of changed.removedPrompts)
        publish({
          type: "prompt.updated",
          prompt: promptRecordToUi(prompt),
          timestamp: Date.now(),
        });
      clearRewoundSessionCaches(sessionId, runtime);
      await refreshTodoProjectionAfterRun(sessionId, runtime);
      await syncSessionStatsBestEffort(sessionId);
      await sourceProjection.owner.rebuild(sessionId);
      publish({
        type: "session.updated",
        session: cloneSession(sourceProjection.owner.read(sessionId).session),
      });
    }).catch((error: unknown) => {
      const message = getErrorMessage(error);
      publishNotice({
        key: `session:rewind-refresh:${sessionId}:${message}`,
        level: "warning",
        message: `The conversation was rewound, but this view could not refresh: ${message}`,
        title: "Session warning",
      });
    });
  }

  async function rewindSessionInternal(
    input: Parameters<UiBackendClient["rewindSession"]>[0],
    clientId: string,
    db: DatabaseConnection,
    assertNoPeerWork: () => void,
  ): ReturnType<UiBackendClient["rewindSession"]> {
    const { sessionId, text } = input;
    const busy = (): SessionRunBusyError =>
      new SessionRunBusyError(sessionId, []);
    const queue = (): ReturnType<typeof rewindQueue> =>
      rewindQueue(
        db,
        sessionId,
        options.subagentOwnerId,
        clientId,
        now().getTime(),
      );
    const assertReady = (): void => {
      assertNoPeerWork();
      try {
        options.assertExecutionRecoveryReady?.(sessionId);
      } catch {
        throw busy();
      }
      const durableGoal = readActiveGoalId(db, sessionId);
      if (
        durableGoal &&
        !sharedGoalService.ownsActiveGoal(sessionId, durableGoal)
      )
        throw busy();
      if (
        disposed ||
        compactingSessions.has(sessionId) ||
        archivingSessions.has(sessionId) ||
        executionRecoveryFor(sessionId).status !== "ready"
      )
        throw busy();
    };
    const token = Symbol("rewind");
    try {
      const before = readRewindCut(db, input, promptScopeKey);
      let restoredImages: ReturnType<typeof parsePromptImages>;
      if (input.files && text === undefined && before.target.images?.length) {
        try {
          const owner = await promptImageOwner(sessionId);
          restoredImages = parsePromptImages(
            await Promise.all(
              before.target.images.map(async (ref) => ({
                name: ref.name,
                mimeType: ref.mimeType,
                data: (await readSessionMedia(ref, owner)).toString("base64"),
              })),
            ),
          );
        } catch {
          throw permissionError(
            REWIND_TARGET_INVALID_ERROR_CODE,
            "Unable to restore the original message images.",
          );
        }
      }
      const replacementClientRequestId =
        input.files && text !== undefined
          ? "rewind_" + randomUUID()
          : undefined;
      let undoRewindRevision: number | undefined;
      let skipped: readonly UiRewindSkippedFile[] = [];
      assertReady();
      assertRewindShellOwners(
        db,
        sessionId,
        [...before.runIds],
        options.subagentOwnerId,
      );
      const rewindRuntime = await runtimeController.getRuntime();
      const affectedShellRuns = (await rewindRuntime.preflightShellRuns?.([
        ...before.runIds,
      ])) ?? [...before.runIds];
      queue();
      const replacement =
        text === undefined
          ? undefined
          : await editedSubmission(before.target, text, true);
      // Use normal session resolution, including the default shown for a
      // deleted entry. Reject unusable settings before stopping or rewinding.
      if (replacement)
        await modelClients.read(
          await modelConfigDirectory(sessionId),
          before.session.modelEntryId,
        );
      await initializeSessionView(sessionId);
      rewindRuntime.markRewoundShellRuns?.(affectedShellRuns);
      await stopForRewind({
        sessionId,
        token,
        clientId,
        queue,
        assertReady,
        gate: sessionExecution,
        goals: sharedGoalService,
        scheduler: promptScheduler,
        control: sourceProjection.owner,
        runtime: runtimeController,
        waitForRun: async () => {
          await waitForPromptRunReadyOrIdle(sessionId);
          return activePromptsBySession.get(sessionId)?.runId;
        },
        idle: () => isMainSessionIdle(sessionId),
      });
      assertNoPeerWork();
      const cut = readRewindCut(db, input, promptScopeKey, true);
      let remoteWrites: RewindChange["remoteWrites"];
      assertRewindShellOwners(
        db,
        sessionId,
        [...cut.runIds],
        options.subagentOwnerId,
      );
      const admission = await runtimeController.acquireRuntime();
      try {
        const runtime = admission.runtime;
        // Work that cannot be confirmed stopped keeps the history visible:
        // report it as busy so the caller retries instead of seeing a 500.
        try {
          for (const runId of cut.runIds)
            await runtime.stopRewoundRunWork(runId);
        } catch (error) {
          if (
            error instanceof SessionRunBusyError ||
            (typeof error === "object" &&
              error !== null &&
              "code" in error &&
              (error.code === "SHELL_JOB_OTHER_BACKEND" ||
                error.code === "SHELL_JOB_CLEANUP_UNCONFIRMED" ||
                error.code === "SHELL_JOB_CLEANUP_BUSY"))
          )
            throw error;
          throw Object.assign(busy(), { cause: error });
        }
        const commit = (
          files?: RewindFile[],
        ): ReturnType<typeof commitRewind> =>
          commitRewind(
            db,
            input,
            promptScopeKey,
            cut.runIds,
            new Set(cut.prompts.map((p) => p.promptId)),
            options.subagentOwnerId,
            timestamp(),
            assertNoPeerWork,
            files
              ? {
                  revision: cut.revision,
                  files,
                  skipped,
                  replacementClientRequestId,
                }
              : undefined,
          );
        const changed = input.files
          ? await withRewindWriter(
              db,
              sessionId,
              cut.revision,
              "rewind",
              async () => {
                const access = await rewindAccess(runtime, sessionId);
                const { preview, items } = await planRewindFiles(
                  db,
                  rewindScope(cut),
                  access,
                  false,
                );
                if (
                  preview.planHash !== input.planHash ||
                  (input.files === "restore" &&
                    (preview.conflicts.length || preview.unavailable.length))
                )
                  throw rewindConflict();
                skipped = preview.unavailable;
                assertNoPeerWork();
                return applyFilePlan(
                  sessionId,
                  items,
                  access,
                  commit,
                  options.logger,
                  approveRestorePlan(items),
                );
              },
              options.logger,
            )
          : await commit();
        remoteWrites = changed.remoteWrites;
        if (input.files) undoRewindRevision = changed.revision;
        await refreshAfterRewind(db, sessionId, changed, runtime);
      } finally {
        admission.release();
      }
      const result = {
        sessionId,
        restoredText: promptInputText(cut.target),
        ...(remoteWrites ? { remoteWrites } : {}),
        ...(undoRewindRevision ? { undoRewindRevision } : {}),
        ...(restoredImages ? { restoredImages } : {}),
        ...(skipped.length ? { files: { skipped } } : {}),
      };
      if (!replacement) return result;
      try {
        const prompt = await submitPromptAcceptedWork(
          replacement.text,
          {
            sessionId,
            clientRequestId: replacementClientRequestId,
            namingSource: replacement.namingSource,
          },
          { rewindSettings: before.session, imageRefs: cut.target.images },
        );
        return { ...result, prompt };
      } catch (error) {
        return {
          ...result,
          sendError: {
            code:
              error instanceof Error &&
              "code" in error &&
              typeof error.code === "string"
                ? error.code
                : "PROMPT_SUBMISSION_REJECTED",
            message: getErrorMessage(error),
          },
        };
      }
    } finally {
      sessionExecution.release(token);
    }
  }

  async function compactSessionInternal(
    compactOptions: UiCompactSessionOptions = {},
  ): Promise<UiCompactSessionResult> {
    const target = await resolveCompactTarget(compactOptions);
    observeUsageBinding(target.sessionId, target.binding);
    compactOptions.signal?.throwIfAborted();
    const token = Symbol("manual compact");
    await sourceProjection.owner.runControl(target.sessionId, async () => {
      const queued = await promptSubmissionStore.listQueued(promptScopeKey);
      if (
        rewindingSessions.has(target.sessionId) ||
        sessionExecution.isHeld(target.sessionId) ||
        promptScheduler.getRecoveryState(target.sessionId).status !== "ready" ||
        queued.some((prompt) => prompt.sessionId === target.sessionId) ||
        activePromptsBySession.has(target.sessionId) ||
        pendingRuntimePromptsBySession.has(target.sessionId)
      ) {
        throw new SessionRunBusyError(target.sessionId, []);
      }
      compactingSessions.add(target.sessionId);
      sessionExecution.reserve(target.sessionId, token);
    });
    let admission:
      | Awaited<ReturnType<typeof runtimeController.acquireRuntime>>
      | undefined;
    try {
      // Another runtime's rewind is caught when the summary commits: the
      // compaction transaction rejects source messages that changed meanwhile.
      await refreshRewoundSessionIfNeeded(target.sessionId);
      admission = await runtimeController.acquireRuntime();
      const runtime = admission.runtime;
      compactOptions.signal?.throwIfAborted();
      const workdir = await prepareExecutionDirectory(target.target);
      await runtime.setSessionWorkdir(target.sessionId, workdir);
      const reasoning = await sessionReasoningPreference(target.sessionId);
      const result = await runtime.compactSession({
        workdir,
        signal: compactOptions.signal,
        force: compactOptions.force ?? true,
        instructions: compactOptions.instructions,
        reasoning,
        projectRoot: target.projectRoot,
        sessionId: target.sessionId,
      });
      // Compaction has already finished; a failed refresh only degrades this estimate.
      const measured = await runtime
        .getContextUsage({
          reasoning,
          workdir,
          projectRoot: target.projectRoot,
          sessionId: target.sessionId,
        })
        .catch(() => undefined);
      const usage =
        (await usageBindingStillCurrent(target.sessionId, target.binding)) &&
        contextWindowUsage.updateFromContextUsage(
          target.sessionId,
          measured ?? result.usageAfter,
          measured?.composition,
        );
      if (usage) {
        const event: UiEvent = { type: "context.window.updated", usage };
        // A completed compact command includes its source context projection.
        // The owner handles projection failure; do not publish the fact twice.
        await sourceProjection.commitEvent(event);
        eventRouter.publish(event);
      }

      return {
        ...result,
        sessionId: target.sessionId,
      };
    } finally {
      compactingSessions.delete(target.sessionId);
      sessionExecution.release(token);
      admission?.release();
    }
  }

  async function usageBindingStillCurrent(
    sessionId: string,
    binding: string,
  ): Promise<boolean> {
    const current = await options.sessionManager?.get(sessionId);
    if (current)
      observeUsageBinding(
        sessionId,
        usageBinding(sessionTargetWorkingDirectory(current), current),
      );
    return usageBindings.get(sessionId) === binding;
  }

  async function getContextWindowUsageInternal(
    input: {
      readonly sessionId: string;
    },
    completed?: { runId: string; binding: string; runModel: RunModel },
  ): Promise<UiContextWindowUsage | null> {
    await refreshRewoundSessionIfNeeded(input.sessionId);
    const measuredRevision = appliedRewinds.get(input.sessionId);
    const [coreSession, uiSession] = await Promise.all([
      options.sessionManager?.get(input.sessionId),
      stateStore
        .getSessionIndex()
        .then((sessions) =>
          sessions.find((session) => session.id === input.sessionId),
        ),
    ]);
    if (coreSession?.isSubagent === true) {
      return null;
    }

    let runModel: RunModel | undefined;
    if (coreSession || uiSession) {
      const selected = await resolveSessionModel(input.sessionId);
      observeSessionModel(input.sessionId, selected.entry.id, selected.client);
      // A compact-window edit changes the next run, not the completed run's usage.
      runModel =
        completed && matchesSelectedModel(input.sessionId, completed.runModel)
          ? completed.runModel
          : createRunModel(
              selected.entry.id,
              selected.client,
              selected.entry.autoCompactWindowTokens,
            );
    }
    const projectRoot = coreSession
      ? sessionTargetWorkingDirectory(coreSession)
      : (uiSession?.workingDirectory ?? (await resolveProjectRoot()));
    const binding = usageBinding(projectRoot, coreSession);
    observeUsageBinding(input.sessionId, binding);
    const cached = contextWindowUsage.get(input.sessionId);
    if (completed) {
      if (
        completed.binding !== binding ||
        completed.runModel !== runModel ||
        activePromptsBySession.get(input.sessionId)?.runId !== completed.runId
      )
        return cached;
    } else if (cached) return cached;

    if (!runModel) {
      return null;
    }
    const workdir = resolveExecutionDirectory(
      await executionTarget(input.sessionId, coreSession, projectRoot),
    );

    const runtime = await runtimeController.getRuntime();
    const preference = normalizeSessionReasoning(
      (coreSession ?? uiSession)?.reasoning,
    );
    const reasoning =
      preference && compatibleReasoning(preference, runModel.client.config)
        ? preference
        : undefined;
    const usage = await runtime.getContextUsage({
      workdir,
      runModel,
      ...(reasoning ? { reasoning } : {}),
      projectRoot,
      sessionId: input.sessionId,
    });
    // A live preparation, rewind, move or model change wins over this static read.
    if (
      !(await usageBindingStillCurrent(input.sessionId, binding)) ||
      appliedRewinds.get(input.sessionId) !== measuredRevision ||
      !matchesSelectedModel(input.sessionId, runModel) ||
      (completed &&
        activePromptsBySession.get(input.sessionId)?.runId !==
          completed.runId) ||
      contextWindowUsage.get(input.sessionId) !== cached
    )
      return contextWindowUsage.get(input.sessionId);
    const result = contextWindowUsage.updateFromContextUsage(
      input.sessionId,
      usage,
      usage.composition,
    );
    if (result) {
      const event: UiEvent = { type: "context.window.updated", usage: result };
      await sourceProjection.commitEvent(event);
      eventRouter.publish(event);
    }
    return result;
  }

  async function getPromptCacheUsageInternal(input: {
    readonly sessionId: string;
  }): Promise<UiPromptCacheUsage | null> {
    await refreshRewoundSessionIfNeeded(input.sessionId);
    const [coreSession, uiSession] = await Promise.all([
      options.sessionManager?.get(input.sessionId),
      stateStore
        .getSessionIndex()
        .then((sessions) =>
          sessions.find((session) => session.id === input.sessionId),
        ),
    ]);
    if (coreSession?.isSubagent === true || (!coreSession && !uiSession)) {
      return null;
    }

    return projectPromptCacheUsage(
      input.sessionId,
      coreSession?.status === "archived"
        ? []
        : await readModelUsage(messageManager, input.sessionId, {
            contextScopeId: undefined,
          }),
    );
  }

  function submitPromptInternal(
    text: string,
    submitOptions?: InternalSubmitPromptOptions,
  ): Promise<RunCompletion | undefined> {
    const sessionId = submitOptions?.sessionId;
    if (sessionId && compactingSessions.has(sessionId)) {
      return Promise.reject(new SessionRunBusyError(sessionId, []));
    }
    if (sessionId) {
      pendingRuntimePromptsBySession.set(
        sessionId,
        (pendingRuntimePromptsBySession.get(sessionId) ?? 0) + 1,
      );
    }
    return submitPromptWork(text, submitOptions).finally(() => {
      if (!sessionId) return;
      const remaining =
        (pendingRuntimePromptsBySession.get(sessionId) ?? 1) - 1;
      if (remaining > 0)
        pendingRuntimePromptsBySession.set(sessionId, remaining);
      else pendingRuntimePromptsBySession.delete(sessionId);
      subagentIdlePending.add(sessionId);
      settleSubagentIdle(sessionId);
    });
  }

  async function submitPromptWork(
    text: string,
    submitOptions?: InternalSubmitPromptOptions,
  ): Promise<RunCompletion | undefined> {
    const owner = submitOptions?.owner ?? "user";
    let todoWorkScopeId: TodoWorkScopeId | undefined;
    if (owner === "goal") {
      if (submitOptions?.goalId === undefined) {
        const message = "Goal-owned prompt is missing its goalId.";
        publishNotice({
          key: "goal:missing-run-identity",
          level: "error",
          message,
          source: "goals",
          title: "Goal execution invariant failed",
        });
        throw new Error(message);
      }
      todoWorkScopeId = goalTodoWorkScopeId(submitOptions.goalId);
    }
    let promptSessionId = submitOptions?.sessionId ?? `pending_${randomUUID()}`;
    await waitForPromptSlot(owner, promptSessionId);
    assertStateStoreWritable();
    await ready;
    if (submitOptions?.sessionId) {
      const recovery = promptScheduler.getRecoveryState(
        submitOptions.sessionId,
      );
      if (submitOptions.reservedUserMessageId && recovery.status === "blocked")
        throw new Error(recovery.message);
      await enterSession(submitOptions.sessionId);
    }
    submitOptions?.signal?.throwIfAborted();
    await options.beforePromptSubmit?.();
    let activePrompt: ActivePromptState = {
      preparation: new AbortController(),
      owner,
      sessionId: promptSessionId,
      ...(submitOptions?.goalId === undefined
        ? {}
        : { goalId: submitOptions.goalId }),
      ...(todoWorkScopeId === undefined ? {} : { todoWorkScopeId }),
      runReady: false,
    };
    submitOptions?.signal?.throwIfAborted();
    const admission = await runtimeController.acquireRuntime();
    if (submitOptions?.signal?.aborted) {
      admission.release();
      submitOptions.signal.throwIfAborted();
    }
    activePromptsBySession.set(promptSessionId, activePrompt);
    const createdAt = timestamp();
    let projection: RunStreamProjection | undefined;
    let promptRuntime: UiRuntimeComposition | undefined;
    let submittedSessionId: string | undefined;
    let submittedRunId: string | undefined;
    let todoWorkScopeLease: TodoWorkScopeLease | undefined;

    try {
      submitOptions?.signal?.throwIfAborted();
      await assertCanUseAsPrimarySession(submitOptions?.sessionId);
      await reserveIdsFromState();
      const runtime = admission.runtime;
      promptRuntime = runtime;
      const agentName = runtime.agentManager.getDefault();
      const baseProjectRoot = await resolveProjectRoot();
      const temporaryTitle = createTemporarySessionTitle(
        sessionTitleIntent(
          text,
          submitOptions?.namingSource,
          submitOptions?.imageRefs?.[0]?.name,
        ),
      );
      const snapshot = await stateStore.readSnapshot();
      let createdCoreSession: CoreSession | undefined;
      const additionalWorkspaceDirectories = await initialDirectories(
        submitOptions,
        baseProjectRoot,
      );
      const resolvedSession = await resolveSessionForNewPrompt({
        additionalWorkspaceDirectories,
        createSession: async (id) => {
          if (options.sessionManager) {
            const created = await options.sessionManager.create(
              baseProjectRoot,
              {
                additionalWorkspaceDirectories,
                ...sessionSettingsPatch(submitOptions?.initialPermission),
                agentName,
                id,
                title: temporaryTitle,
              },
            );
            createdCoreSession = created;
            return sessionMetadataToUiSession(created);
          }
          return {
            id: id ?? sessionIds.next(),
            ...sessionSettingsPatch(submitOptions?.initialPermission),
            title: temporaryTitle,
            additionalWorkspaceDirectories,
            messages: [],
            workingDirectory: baseProjectRoot,
            workspaceDirectory:
              resolveInstanceConfigProjectDirectory(baseProjectRoot),
            createdAt,
            updatedAt: createdAt,
          };
        },
        reuseInactiveEmptySessions: submitOptions?.initialPermission
          ? false
          : undefined,
        isAuthoritativelyEmpty: (id) =>
          isSessionIdAuthoritativelyEmpty(
            id,
            baseProjectRoot,
            additionalWorkspaceDirectories,
          ),
        explicitSessionId: submitOptions?.sessionId,
        getUiSession: (id) => stateStore.getSession(id),
        projectRoot: baseProjectRoot,
        sessionManager: options.sessionManager,
        snapshot,
      });
      await initializeSessionView(
        resolvedSession.session.id,
        resolvedSession.session,
      );
      let session = resolvedSession.session;
      const existingCoreSession =
        resolvedSession.coreSession ?? createdCoreSession;
      const ownerSession =
        existingCoreSession &&
        (await findSessionOwner(existingCoreSession, async (id) =>
          options.sessionManager?.get(id),
        ));
      if (existingCoreSession && !ownerSession)
        throw new Error("Session owner not found");
      const instanceDirectory =
        resolveInstanceConfigProjectDirectory(baseProjectRoot);
      const workspaceDirectory = ownerSession
        ? ownerSession.workspaceDirectory
        : session.workspaceDirectory === undefined
          ? instanceDirectory
          : session.workspaceDirectory;
      const sessionConfigScope = configScopeForWorkspace(
        instanceDirectory,
        workspaceDirectory,
      );
      let shouldGenerateSessionTitle = false;
      const isNewSession = resolvedSession.isNewSession;
      if (isNewSession) {
        shouldGenerateSessionTitle = true;
        sessionIds.reserve(session.id);
      } else if (
        await isFirstUserMessageForTitle({
          coreSession: existingCoreSession ?? undefined,
          expectedTemporaryTitle: submitOptions?.expectedTemporaryTitle,
          uiSession: session,
        })
      ) {
        shouldGenerateSessionTitle = true;
        session = await applyTemporarySessionTitle({
          session,
          title: temporaryTitle,
        });
        shouldGenerateSessionTitle = session.title === temporaryTitle;
      }
      const resolvedProjectRoot = ownerSession
        ? sessionTargetWorkingDirectory(ownerSession)
        : (session.workingDirectory ?? baseProjectRoot);
      const moved =
        existingCoreSession &&
        !sameSessionDirectory(
          existingCoreSession.workingDirectory,
          resolvedProjectRoot,
        );
      if (moved) {
        // The session arrives from another directory. Its last turn there must
        // finish first; this view may have been seeded while it was running.
        const active = await sourceLedger.getActiveRuns(session.id);
        if (active.length > 0)
          throw new SessionRunBusyError(
            session.id,
            active.map((run) => run.runId),
          );
      }
      // The durable prompt claim now excludes other writers. A standalone TUI
      // may have completed a turn since this process seeded its bounded view.
      if (
        sourceProjection.owner.hasViewOrPendingSeed(session.id) &&
        (moved ||
          (lastRootWriter &&
            needsHistoryRefresh(
              session.id,
              sourceProjection.owner.read(session.id).runs,
            )))
      ) {
        await sourceProjection.owner.rebuild(session.id);
        publish({
          type: "session.updated",
          session: cloneSession(
            sourceProjection.owner.read(session.id).session,
          ),
        });
      }
      submittedSessionId = session.id;
      if (promptSessionId !== session.id) {
        activePromptsBySession.delete(promptSessionId);
        promptSessionId = session.id;
        await waitForPromptSlot(owner, promptSessionId);
        activePrompt = {
          ...activePrompt,
          sessionId: promptSessionId,
        };
        activePromptsBySession.set(promptSessionId, activePrompt);
      }

      // Let the pool check the bundled version even when a previous handshake
      // is visible. A healthy connection is reused without another login.
      // Tool admission still checks authority and reports any login error.
      const workspace = ownerSession?.remoteWorkspace;
      if (workspace && !workspace.disconnected) {
        const signal = submitOptions?.signal
          ? AbortSignal.any([
              submitOptions.signal,
              activePrompt.preparation.signal,
            ])
          : activePrompt.preparation.signal;
        void sshConnections
          .acquire(workspace.target, signal, () => {
            signal.throwIfAborted();
          })
          .then(
            (lease) => {
              lease.release();
            },
            () => undefined,
          );
      }
      observeSubagentSession(session.id);
      subagentSupervisor.active(session.id);
      const runId = submitOptions?.reservedRunId ?? (await nextRunId());
      submittedRunId = runId;
      if (submitOptions?.reservedUserMessageId) {
        messageIds.reserve(submitOptions.reservedUserMessageId);
      }
      const initialUserParts = attachPromptImages(
        text,
        await expandSlashSkill(
          { text, namingSource: submitOptions?.namingSource },
          () =>
            sessionConfigScope === "global"
              ? getGlobalSkillRegistry()
              : getSkillRegistry(),
        ),
        submitOptions?.imageRefs,
      );
      const userMessage: UiMessage = {
        ...createTextMessage({
          id: submitOptions?.runtimeInput
            ? `runtime:${submitOptions.runtimeInput.sourceId}:${runId}`
            : (submitOptions?.reservedUserMessageId ?? messageIds.next()),
          role: "user",
          text: submitOptions?.displayText ?? text,
          createdAt,
        }),
        ...(initialUserParts && {
          parts: initialUserParts
            .filter((part) => !part.synthetic)
            .flatMap((part) => [
              {
                type: "text" as const,
                text:
                  typeof part.metadata?.displayText === "string"
                    ? part.metadata.displayText
                    : part.text,
                metadata: part.metadata,
              },
              ...uiPromptImageParts(part.media),
            ]),
        }),
        ...(submitOptions?.runtimeInput
          ? { runtimeInputKind: submitOptions.runtimeInput.kind }
          : {}),
      };
      submitOptions?.signal?.throwIfAborted();
      if (submitOptions?.goalTicket)
        sharedGoalService.bindTicketRun(submitOptions.goalTicket, runId);

      if (options.silentModelMetadataRefresh && !options.llmClient) {
        const selected = submitOptions?.hasModelSnapshot
          ? submitOptions.modelEntryId
          : (submitOptions?.modelEntryId ??
            (await sessionModelEntryId(session.id)));
        await refreshModelEntryMetadataIfStale(selected, {
          ...options.silentModelMetadataRefresh,
          selection: "run",
          waitBudgetMs: MODEL_METADATA_WAIT_MS,
          waitSignal: submitOptions?.signal,
        });
        submitOptions?.signal?.throwIfAborted();
      }

      let runModel: RunModel;
      try {
        runModel = await resolveRunModel({
          sessionId: session.id,
          modelEntryId: submitOptions?.modelEntryId,
          hasModelSnapshot: submitOptions?.hasModelSnapshot,
          configScope: sessionConfigScope,
        });
      } catch (error) {
        publishNotice({
          key: `runtime:model:${session.id}`,
          level: "error",
          title: "Runtime error",
          message: getErrorMessage(error),
        });
        throw error;
      }
      let reasoning = normalizeSessionReasoning(
        submitOptions?.reasoning ??
          (submitOptions?.hasModelSnapshot ? undefined : session.reasoning),
      );
      if (
        reasoning &&
        !compatibleReasoning(reasoning, runModel.client.config)
      ) {
        reasoning = undefined;
        publishNotice({
          key: `model:reasoning-fallback:${session.id}`,
          level: "warning",
          title: "Reasoning preference reset",
          message:
            "This model does not support the selected reasoning preference. Using its default.",
        });
      }
      session = (await stateStore.getSession(session.id)) ?? session;

      runtimeController.setActiveRunId(runId, session.id);
      activePrompt.runId = runId;
      todoWorkScopeLease = runtime.todoWorkScopes.acquire(
        session.id,
        todoWorkScopeId,
      );
      await showTodoForRun(session.id, runtime.todos, todoWorkScopeId);
      const binding = usageBinding(resolvedProjectRoot, existingCoreSession);
      observeUsageBinding(session.id, binding);
      projection = runtimeController.startRunStreamProjection({
        projectMessages: false,
        autoStart: false,
        contextWindowUsage: {
          ...contextWindowUsage,
          updateFromContextUsage: (id, usage, composition) =>
            usageBindings.get(id) === binding &&
            matchesSelectedModel(id, runModel)
              ? contextWindowUsage.updateFromContextUsage(
                  id,
                  usage,
                  composition,
                )
              : null,
        },
        nextMessageId: () => messageIds.next(),
        onNotice: publishNotice,
        onBeforeTerminalRun: () => {
          if (!shouldKeepTodoVisibleAfterRun(activePrompt)) {
            hideTodoAfterRun(session.id);
          }
        },
        publish,
        runId,
        sessionId: session.id,
        stateStore,
        streamBridge: runtime.streamBridge,
        timestamp,
      });

      const turnAgentName =
        runtime.getAgentManager?.(sessionConfigScope).getDefault() ?? agentName;
      let startedRuntimeRunId: string | undefined;
      try {
        submitOptions?.signal?.throwIfAborted();
        const target = sessionExecutionTarget(
          ownerSession?.id ?? session.id,
          resolvedProjectRoot,
          workspaceDirectory,
        );
        const workdir = await prepareExecutionDirectory(target);
        const result = await runtime.startSession({
          workdir,
          scratchIsWorkingDirectory: target.useScratch,
          configScope: sessionConfigScope,
          triggerSource:
            submitOptions?.runtimeInput?.kind === "subagent-status"
              ? "subagent"
              : submitOptions?.runtimeInput?.kind === "background-task-result"
                ? "background-task"
                : owner,
          preparationSignal: AbortSignal.any([
            activePrompt.preparation.signal,
            ...(submitOptions?.goalTicket
              ? [submitOptions.goalTicket.controller.signal]
              : []),
            ...(submitOptions?.signal ? [submitOptions.signal] : []),
          ]),
          agentName: turnAgentName,
          reasoning,
          runModel,
          initialUserMessageId: userMessage.id,
          initialUserParts,
          ...(submitOptions?.displayText === undefined
            ? {}
            : { displayUserText: submitOptions.displayText }),
          prompt: text,
          runtimeInput: submitOptions?.runtimeInput,
          projectRoot: resolvedProjectRoot,
          runId,
          sessionId: session.id,
          title: session.title,
        });
        startedRuntimeRunId = result.runId;
        if (submitOptions?.goalTicket) {
          const stop = submitOptions.goalTicket.stopIntent;
          if (stop?.includePrimary)
            await runtime.interruptRunTree(result.runId, stop.reason);
          else if (stop)
            await runtime.interruptSubagentsByRootRun(
              result.runId,
              stop.reason,
            );
        }
        if (result.runId !== runId) {
          throw new Error(
            `Agent service created unexpected run id: ${result.runId}`,
          );
        }
        // The run ledger has admitted this turn; only now does a pending
        // project change become the session's execution directory.
        if (
          existingCoreSession &&
          !sameSessionDirectory(
            existingCoreSession.workingDirectory,
            resolvedProjectRoot,
          )
        ) {
          await options.sessionManager?.recordWorkingDirectory?.(
            session.id,
            resolvedProjectRoot,
          );
        }
        await submitOptions?.onRunStarted?.(runId);
      } catch (error) {
        try {
          if (startedRuntimeRunId !== undefined) {
            await Promise.allSettled([
              runtime.interruptRunTree(
                startedRuntimeRunId,
                "prompt start handshake failed",
              ),
              runtime.runManager.waitForCompletion(startedRuntimeRunId),
            ]);
          }
        } finally {
          await projection.stop();
        }
        if (
          activePrompt.preparation.signal.aborted &&
          startedRuntimeRunId === undefined
        )
          return { status: "cancelled" };
        throw error;
      }

      if (isNewSession) {
        await upsertSession(session);
        publish({ type: "session.updated", session: cloneSession(session) });
      }

      if (!submitOptions?.runtimeInput && !existingCoreSession?.sideChat)
        await stateStore.setActiveSessionId(session.id);

      if (!submitOptions?.runtimeInput) {
        session = {
          ...session,
          messages: [...session.messages, userMessage],
          updatedAt: createdAt,
        };
        await upsertSession(session);
        publish({
          type: "message.appended",
          sessionId: session.id,
          message: cloneMessage(userMessage),
        });
      }

      if (shouldGenerateSessionTitle && text.trim()) {
        scheduleSessionTitleGeneration({
          runModel,
          expectedTitle: temporaryTitle,
          firstUserMessage: text,
          namingSource: submitOptions?.namingSource,
          sessionId: session.id,
        });
      }

      projection.start();
      activePrompt.runReady = true;
      notifyPromptRunReady(session.id);

      try {
        const completion = await runtime.runManager.waitForCompletion(runId);
        await projection.done;
        if (
          completion.status === "failed" ||
          completion.status === "interrupted"
        ) {
          if (submittedRunId) {
            runtimeController.clearActiveRunId(submittedRunId);
            submittedRunId = undefined;
          }
          await reconcileRuntimeStatus();
        }
        return completion;
      } catch (error) {
        if (error instanceof RunFinalizationError) await projection.stop();
        else await projection.done.catch(() => undefined);
        const errorStatus = {
          ...(IrisError.isInstance(error) ? { code: error.code } : {}),
          kind: "error" as const,
          message: getErrorMessage(error),
          recoverable: true,
        };
        if (submittedRunId) {
          await updateActiveRunStatus(errorStatus, submittedRunId);
          runtimeController.clearActiveRunId(submittedRunId);
          submittedRunId = undefined;
        }
        await reconcileRuntimeStatus();
        throw error;
      } finally {
        // The final assistant turn is now durable. Do not leave the ring showing
        // the estimate from before the last request, or replace a run outcome.
        if (
          matchesSelectedModel(session.id, runModel) &&
          usageBindings.get(session.id) === binding
        ) {
          const cached = contextWindowUsage.get(session.id);
          const revision = appliedRewinds.get(session.id);
          try {
            await getContextWindowUsageInternal(
              { sessionId: session.id },
              { runId, binding, runModel },
            );
          } catch {
            // A failed static read must not leave the last pre-send estimate on screen.
            if (
              activePromptsBySession.get(session.id)?.runId === runId &&
              matchesSelectedModel(session.id, runModel) &&
              usageBindings.get(session.id) === binding &&
              appliedRewinds.get(session.id) === revision &&
              contextWindowUsage.get(session.id) === cached
            ) {
              contextWindowUsage.clearSession(session.id);
              sourceProjection.owner.commit(session.id, {
                context: {
                  status: "unavailable",
                  reason: "Context statistics could not be refreshed",
                },
              });
            }
          }
        }
      }
    } finally {
      todoWorkScopeLease?.release();
      if (submittedSessionId && promptRuntime) {
        const projectionSessionId = submittedSessionId;
        await refreshTodoProjectionAfterRun(
          projectionSessionId,
          promptRuntime,
        ).catch((error: unknown) => {
          hideTodoAfterRun(projectionSessionId);
          publishNotice({
            key: `todo:projection:${projectionSessionId}:${getErrorMessage(error)}`,
            level: "warning",
            message: `Todo projection could not be refreshed: ${getErrorMessage(error)}`,
            source: "todo",
            title: "Todo projection warning",
          });
        });
      }
      if (submittedSessionId) {
        await syncSessionStatsBestEffort(submittedSessionId);
        if (stateStore.requiresServiceManagersForWrites) {
          try {
            const settledSession =
              await stateStore.getSession(submittedSessionId);
            if (settledSession) {
              // A model save can replace the UI snapshot while this run is
              // active. The live projection and stored transcript have
              // different message ids; restore the stored transcript once
              // the projection has finished, before the next prompt starts.
              publish({
                type: "session.updated",
                session: cloneSession(settledSession),
              });
            }
          } catch (error) {
            publishNotice({
              key: `session:projection:${submittedSessionId}:${getErrorMessage(error)}`,
              level: "warning",
              message: `Session view could not be refreshed: ${getErrorMessage(error)}`,
              source: "session",
              title: "Session view warning",
            });
          }
        }
      }
      try {
        await activePrompt.stopPersistence;
      } finally {
        if (activePromptsBySession.get(promptSessionId) === activePrompt)
          activePromptsBySession.delete(promptSessionId);
        if (submittedRunId) runtimeController.clearActiveRunId(submittedRunId);
        try {
          await options.afterPromptSubmitSettled?.();
        } finally {
          notifyPromptIdle(promptSessionId);
          admission.release();
        }
      }
    }
  }

  function notifyPromptIdle(sessionId: string): void {
    const waiters = [...(promptIdleWaiters.get(sessionId) ?? [])];
    promptIdleWaiters.delete(sessionId);
    for (const resolve of waiters) {
      resolve();
    }
  }

  async function abortPromptRun(
    runId: string,
    reason = "user-stop",
  ): Promise<boolean> {
    const active = [...activePromptsBySession.values()].find(
      (prompt) => prompt.runId === runId,
    );
    if (active) {
      if (reason === "user-stop")
        active.stopPersistence ??= subagentExecutionStore.stopWakeups(
          active.sessionId,
          runId,
          now().getTime(),
        );
      active.preparation.abort(reason);
      // The reserved ID already owns the triggering batch, even before run creation.
      subagentSupervisor.idle(active.sessionId);
    }
    const [, cancelled] = await Promise.all([
      active?.stopPersistence,
      runtimeController.abortPromptRun(runId, reason),
    ]);
    return active !== undefined || cancelled;
  }

  function notifyPromptRunReady(sessionId: string): void {
    const waiters = [...(promptRunReadyWaiters.get(sessionId) ?? [])];
    promptRunReadyWaiters.delete(sessionId);
    for (const resolve of waiters) {
      resolve();
    }
  }

  async function waitForPromptSlot(
    owner: PromptOwner,
    sessionId: string,
  ): Promise<void> {
    for (;;) {
      const active = activePromptsBySession.get(sessionId);
      if (!active) {
        return;
      }
      if (owner !== active.owner) {
        await waitForPromptIdle(sessionId);
        continue;
      }
      throw new Error(`A prompt is already running for session ${sessionId}`);
    }
  }

  async function interruptGoalExecution(
    input: GoalExecutionInterruptInput,
  ): Promise<void> {
    const runtime = await runtimeController.getRuntimeForPrompt();
    const sessionId = input.sessionId;
    if (input.preserveBackground) subagentSupervisor.idle(sessionId);
    await executeGoalExecutionInterrupt(input, {
      abortPromptRun: (runId) => abortPromptRun(runId, input.reason),
      activeRunId: () => runtimeController.getActiveRunId(sessionId),
      interruptSubagentsByRootRun: (runId, reason) =>
        runtime.interruptSubagentsByRootRun(runId, reason),
      promptOwner: () => activePromptsBySession.get(sessionId)?.owner,
      promptSessionId: () => activePromptsBySession.get(sessionId)?.sessionId,
      waitForPromptRunReadyOrIdle: () => waitForPromptRunReadyOrIdle(sessionId),
    });
  }

  async function waitForPromptIdle(sessionId: string): Promise<void> {
    if (!activePromptsBySession.has(sessionId)) {
      return;
    }
    await new Promise<void>((resolve) => {
      const waiters = promptIdleWaiters.get(sessionId) ?? new Set();
      waiters.add(resolve);
      promptIdleWaiters.set(sessionId, waiters);
    });
  }

  async function waitForPromptRunReadyOrIdle(sessionId: string): Promise<void> {
    const active = activePromptsBySession.get(sessionId);
    if (!active || active.runReady) {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const resolveOnce = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        promptRunReadyWaiters.get(sessionId)?.delete(resolveOnce);
        promptIdleWaiters.get(sessionId)?.delete(resolveOnce);
        resolve();
      };
      const readyWaiters = promptRunReadyWaiters.get(sessionId) ?? new Set();
      readyWaiters.add(resolveOnce);
      promptRunReadyWaiters.set(sessionId, readyWaiters);
      const idleWaiters = promptIdleWaiters.get(sessionId) ?? new Set();
      idleWaiters.add(resolveOnce);
      promptIdleWaiters.set(sessionId, idleWaiters);
    });
  }

  const pendingModelSaves = new Map<string, Promise<UiConnectModelResult>>();
  function connectModelInternal(
    input: UiConnectModelInput,
  ): Promise<UiConnectModelResult> {
    const key = JSON.stringify(input);
    const pending = pendingModelSaves.get(key);
    if (pending) return pending;
    const save = saveModelConfig(input).finally(() =>
      pendingModelSaves.delete(key),
    );
    pendingModelSaves.set(key, save);
    return save;
  }

  async function saveModelConfig(
    input: UiConnectModelInput,
  ): Promise<UiConnectModelResult> {
    if (options.llmClient) {
      throw new Error("Connect model is unavailable for injected LLM clients");
    }

    const previousSave = configSaveQueue;
    let releaseSave!: () => void;
    const currentSave = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    configSaveQueue = previousSave.then(
      () => currentSave,
      () => currentSave,
    );

    await previousSave.catch(() => undefined);

    try {
      const projectRoot = await resolveProjectRoot();
      const result = await applyActiveModelConfig({
        ...input,
        projectRoot,
        onDiscovery: publishModelInvalidation,
      });
      let warning = result.warning;
      try {
        await publishModelInvalidation();
      } catch {
        warning = [
          warning,
          "Configuration saved, but the current view could not reload; new runs may be temporarily unavailable.",
        ]
          .filter(Boolean)
          .join(" ");
      }
      return {
        ...result,
        ...(warning === undefined ? {} : { warning }),
        interfaceProvider: input.interfaceProvider,
      };
    } finally {
      releaseSave();
    }
  }

  async function probeModelContextWindowInternal(
    input: Parameters<UiBackendClient["probeModelContextWindow"]>[0],
  ): ReturnType<UiBackendClient["probeModelContextWindow"]> {
    return probeActiveModelContextWindow({
      ...input,
      projectRoot: await resolveProjectRoot(),
      onDiscovery: publishModelInvalidation,
    });
  }

  async function setSearchApiKeyInternal(
    input: UiSetSearchApiKeyInput,
  ): Promise<UiSetSearchApiKeyResult> {
    const isPromptRunning = (): boolean => activePromptsBySession.size > 0;
    if (isPromptRunning()) {
      throw new Error("Cannot save while running");
    }

    const previousSave = configSaveQueue;
    let releaseSave!: () => void;
    const currentSave = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    configSaveQueue = previousSave.then(
      () => currentSave,
      () => currentSave,
    );

    await previousSave.catch(() => undefined);
    if (isPromptRunning()) {
      releaseSave();
      throw new Error("Cannot save while running");
    }

    try {
      const result = await writeSearchApiKey(input);
      await reloadSearchConfig();
      return result;
    } finally {
      releaseSave();
    }
  }

  function goalOutcomeFromRunCompletion(
    completion: RunCompletion | undefined,
  ): GoalTurnOutcome {
    const usage = completion?.usage;
    const stopped =
      completion?.status === "cancelled" ||
      (completion?.status === "interrupted" &&
        completion.error === "user-stop");
    const cachedInputTokens = usage?.inputBreakdown?.observed.cacheRead
      ? usage.inputBreakdown.cacheRead
      : usage?.cachedInputTokens;
    return {
      status: stopped
        ? "cancelled"
        : completion?.status === "succeeded"
          ? "succeeded"
          : "failed",
      ...(completion?.status === "succeeded" || stopped
        ? {}
        : {
            error: completion?.error ?? `Run ${completion?.status ?? "failed"}`,
          }),
      usage: {
        // An incomplete zero aggregate has no observed subtotal; do not turn
        // missing provider usage into a persisted zero.
        ...(usage && (usage.usageComplete || usage.totalTokens > 0)
          ? { totalTokens: usage.totalTokens }
          : {}),
        ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
        usageComplete:
          usage?.usageComplete === true &&
          usage.inputBreakdown?.observed.cacheRead === true,
      },
    };
  }

  async function resolveGoalSessionId(
    explicit?: string,
  ): Promise<string | undefined> {
    await ready;
    const requested = explicit?.trim();
    const selection = requested === "" ? undefined : requested;
    const sessionId =
      selection ?? (await stateStore.readSnapshot()).activeSessionId;
    if (!sessionId) return undefined;
    await assertCanUseAsPrimarySession(sessionId);
    if ((await options.sessionManager?.get(sessionId))?.sideChat)
      throw new SideChatUnsupportedError();
    await initializeSessionView(sessionId);
    return sessionId;
  }

  async function goalService(): Promise<UiRuntimeComposition["goals"]> {
    const runtime = await runtimeController.getRuntimeForPrompt();
    return runtime.goals;
  }

  const goalCommandBackend: CommandGoalBackend = {
    async cancel(sessionId) {
      await (await goalService()).cancelGoal(sessionId);
    },
    async create(sessionId, input) {
      return (await goalService()).createGoal(sessionId, {
        actor: "user",
        objective: input.objective,
      });
    },
    async pause(sessionId) {
      return (await goalService()).pauseGoal(sessionId);
    },
    async replace(sessionId, objective) {
      return (await goalService()).replaceGoal(sessionId, objective);
    },
    resolveSessionId: resolveGoalSessionId,
    async resume(sessionId, limits) {
      return (await goalService()).resumeGoal(sessionId, limits);
    },
    status(sessionId): Promise<GoalSnapshot | null> {
      const snapshot = sharedGoalService.peekSnapshot(sessionId) ?? null;
      publishGoalUpdated(sessionId, snapshot);
      return Promise.resolve(snapshot);
    },
  };

  const diagnosticsFilePath = options.diagnosticsFilePath;
  const commandService = createCommandService({
    bus,
    goals: goalCommandBackend,
    interactionBroker,
    tools: {
      async listTools(sessionId) {
        const runtime = await runtimeController.getRuntime();
        const effectiveSessionId =
          sessionId ??
          (await stateStore.readSnapshot()).activeSessionId ??
          undefined;
        const scope = await resolveSessionScope(effectiveSessionId);
        return runtime.listToolSummaries({
          agentName:
            runtime.getAgentManager?.(scope).getDefault() ??
            runtime.agentManager.getDefault(),
          sessionId: effectiveSessionId,
          configScope: scope,
        });
      },
    },
    models: {
      currentModel: currentModelFromOptions,
      listModels: async (sessionId): Promise<readonly CommandModelSummary[]> =>
        (await listModelsFromOptions(sessionId)).models,
      listModelsWithSubagent: listModelsFromOptions,
    },
    sessions: {
      createSession: createSessionFromCommand,
      listSessions: listSessionsFromState,
      async selectSession(sessionId: string): Promise<void> {
        await ready;
        await assertCanUseAsPrimarySession(sessionId, "view");
        await initializeSessionView(sessionId);
        const session = await stateStore.getSession(sessionId);
        if (!session) {
          throw new Error(`Session not found: ${sessionId}`);
        }
        await setActiveSessionAndReconcileStatus(sessionId);
        await publishSessionIndexInvalidation();
      },
    },
    compact: {
      compactSession: compactSessionInternal,
    },
    skills: {
      async listUserInvocable(sessionId) {
        const target =
          sessionId === undefined
            ? (await stateStore.readSnapshot()).activeSessionId
            : sessionId;
        const registry = await getSkillRegistryForSession(target ?? undefined);
        await registry.refresh();
        return registry.listUserInvocable();
      },
      async validateUserInvocable(name: string, sessionId): Promise<void> {
        const effectiveSessionId =
          sessionId ??
          (await stateStore.readSnapshot()).activeSessionId ??
          undefined;
        const registry = await getSkillRegistryForSession(effectiveSessionId);
        if (!(await registry.get(name))?.userInvocable)
          throw new Error(`Skill "${name}" is not available`);
      },
    },
    mcps: {
      async listServers(sessionId) {
        const runtime = await runtimeController.getRuntime();
        const effectiveSessionId =
          sessionId ??
          (await stateStore.readSnapshot()).activeSessionId ??
          undefined;
        const scope = await resolveSessionScope(effectiveSessionId);
        return runtime.listMcpServerSummaries({ configScope: scope });
      },
    },
    submitPromptAccepted: submitPromptAcceptedInternal,
    connectModel: connectModelInternal,
    setSearchApiKey: setSearchApiKeyInternal,
    permission: {
      getState: currentPermissionState,
      async toggleMode(sessionId) {
        if (!sessionId) throw new Error("Select a session to change mode");
        const mode =
          permissionState.getMode(sessionId) === "auto" ? "plan" : "auto";
        return (await updateSessionPermission({ sessionId, mode })).mode;
      },
      async setLevel(level, sessionId) {
        if (!sessionId)
          throw new Error("Select a session to change permissions");
        await updateSessionPermission({ sessionId, level });
      },
    },
    getStatus(): string {
      return activePromptsBySession.size > 0 ? "running" : "idle";
    },
    getContextWindowUsage(input) {
      return getContextWindowUsageInternal(input);
    },
    getPromptCacheUsage(input) {
      return getPromptCacheUsageInternal(input);
    },
    getProjectRoot: resolveProjectRoot,
    ...(diagnosticsFilePath === undefined
      ? {}
      : { getDiagnosticsFilePath: (): string => diagnosticsFilePath }),
  });

  eventRouter.addSubscriptions(
    subscribeAppEventProjectors({
      bus,
      target(projected) {
        publish(projected.uiEvent);
      },
    }),
    startPermissionEventProjection({ bus, currentPermissionState, publish }),
    permissionProjection.subscribe((event) => {
      publish(event);
      if (event.rootSessionId)
        subagentInstances.invalidate(event.rootSessionId);
      void reconcileRuntimeStatus().catch(() => {
        /* Chat status does not control approvals. */
      });
    }),
  );
  async function validateSessionRead(
    input: UiSessionScope,
  ): Promise<UiSessionIndexEntry> {
    await ready;
    input.signal?.throwIfAborted();
    if (
      input.runtimeEpoch &&
      input.runtimeEpoch !== permissionProjection.permissionEpoch
    )
      throw permissionError("SESSION_SCOPE_CHANGED", "Backend runtime changed");
    const session = await validatePermissionRoot(input.sessionId);
    await refreshRewoundSessionIfNeeded(input.sessionId);
    input.signal?.throwIfAborted();
    return session;
  }
  async function getLocalActiveRunId(
    sessionId: string,
  ): Promise<string | undefined> {
    const id = runtimeController.getActiveRunId(sessionId);
    if (!id) return undefined;
    const runtime = await runtimeController.getRuntimeIfStarted();
    const run = runtime?.runManager.get(id);
    return run?.status === "pending" || run?.status === "running"
      ? id
      : undefined;
  }
  async function subagentViews(): Promise<
    ReturnType<typeof createSubagentViewReader>
  > {
    const runtime = await runtimeController.getRuntimeIfStarted();
    return createSubagentViewReader({
      executions: subagentExecutionStore,
      source: sourceProjection,
      rootExists: async (id): Promise<boolean> => {
        await validatePermissionRoot(id);
        return true;
      },
      activeRootRun: (id): Promise<string | undefined> =>
        Promise.resolve(runtimeController.getActiveRunId(id)),
      budget: (id) => runtime?.getSubagentExecutionBudget(id),
    });
  }
  let shellRuntime: UiRuntimeComposition | undefined;
  const shellReader = new ShellJobReader({
    store: shellJobStore,
    ownerName: async (row): Promise<string> => {
      if (row.contextScopeId === null) return "Main agent";
      const instance = (
        await subagentInstanceStore.listByParent(row.rootSessionId)
      ).find((item) => item.contextScopeId === row.contextScopeId);
      return instance?.name ?? `Subagent ${row.contextScopeId}`;
    },
    refreshRoot: async (root): Promise<void> => {
      await shellRuntime?.refreshShellRoot?.(root);
    },
    readCurrent: (
      row,
    ): ReturnType<NonNullable<UiRuntimeComposition["shellJobCurrent"]>> =>
      shellRuntime?.shellJobCurrent?.(row) ?? {
        record: row,
        source: "saved",
        sampledAt: Date.now(),
      },
    management: async (
      row,
    ): Promise<
      Awaited<
        ReturnType<NonNullable<UiRuntimeComposition["shellJobManagement"]>>
      >
    > =>
      shellRuntime?.shellJobManagement?.(row) ?? {
        managedByCurrentBackend: false,
        canStop: false,
      },
  });
  const shellJobs = new ShellJobProjection({
    runtimeEpoch: permissionProjection.permissionEpoch,
    store: shellJobStore,
    reader: shellReader,
    validateRoot: async (input): Promise<void> => {
      await validateSessionRead({ ...input, sessionId: input.rootSessionId });
      shellRuntime = await runtimeController.getRuntime();
    },
    readCurrent: (row): typeof row =>
      shellRuntime?.shellJobCurrent?.(row).record ?? row,
    stop: async (
      root,
      id,
      beforeAccept,
    ): ReturnType<NonNullable<UiRuntimeComposition["stopShellJob"]>> => {
      if (!shellRuntime?.stopShellJob)
        throw new Error("Shell task controls unavailable");
      return shellRuntime.stopShellJob(root, id, beforeAccept);
    },
    abandon: async (
      root,
      id,
      confirm,
      beforeAccept,
    ): ReturnType<NonNullable<UiRuntimeComposition["abandonShellJob"]>> => {
      if (!shellRuntime?.abandonShellJob)
        throw new Error("Shell task controls unavailable");
      return shellRuntime.abandonShellJob(root, id, confirm, beforeAccept);
    },
    publish,
  });
  const subagentInstances = new SubagentInstanceProjection({
    runtimeEpoch: permissionProjection.permissionEpoch,
    instances: subagentInstanceStore,
    executions: subagentExecutionStore,
    validateRoot: async (input): Promise<void> => {
      await validateSessionRead({ ...input, sessionId: input.rootSessionId });
    },
    runtime: async (rootSessionId): Promise<SubagentStatusResult | undefined> =>
      (await runtimeController.getRuntimeIfStarted())?.listSubagentState(
        rootSessionId,
      ),
    stop: async (input): Promise<SubagentStopResult> =>
      (await runtimeController.getRuntime()).stopSubagent({
        parentSessionId: input.rootSessionId,
        subagentId: input.subagentId,
        expectedExecutionId: input.expectedExecutionId,
      }),
    unprocessedCount: async (execution): Promise<number> => {
      if (!currentRunInputStore || !execution.childRunId) return 0;
      return (
        await currentRunInputStore.listByRun(execution.childRunId)
      ).filter(
        (item) =>
          item.source === "subagent-message" &&
          item.closedAt !== undefined &&
          !item.processedRequestId,
      ).length;
    },
    publish,
  });
  let closingRuntime: Promise<UiRuntimeComposition> | undefined;
  let disposed = false;
  let disposal: Promise<CleanupResult> | undefined;
  function closeAdmission(): void {
    if (disposed) return;
    disposed = true;
    titleGeneration.abort();
    shellJobs.dispose();
    subagentInstances.dispose();
    subagentSupervisor.dispose();
    unsubscribeBackgroundStore?.();
    for (const unsubscribe of backgroundGateSubscriptions.values())
      unsubscribe();
    backgroundGateSubscriptions.clear();
    backgroundQueued.clear();
    backgroundRerun.clear();
    backgroundDeferring.clear();
    unsubscribeSubagentSessionRemoved();
    for (const unsubscribe of subagentSessionGateSubscriptions.values())
      unsubscribe();
    subagentSessionGateSubscriptions.clear();
    subagentIdlePending.clear();
    sharedGoalService.dispose();
    closingRuntime = runtimeController.getRuntimeIfStarted();
    runtimeController.close();
    promptScheduler.close();
    sessionExecution.close();
    interactionBroker.abortAll("service-shutdown");
  }
  const ready = Promise.resolve(options.startupReady).then(async () => {
    if (disposed) return;
    const selected = await stateStore.getActiveSessionId();
    if (selected && draftStartupPermission && options.sessionManager) {
      await options.sessionManager.update(
        selected,
        sessionSettingsPatch(draftStartupPermission),
      );
      draftStartupPermission = undefined;
    }
    if (selected)
      void enterSession(selected).catch((error: unknown) => {
        publishNotice({
          key: `session:initialize:${selected}`,
          level: "error",
          title: "Session unavailable",
          message: getErrorMessage(error),
        });
      });
    await promptScheduler.init();
  });
  // The eager startup promise remains observable through initialize and writes.
  void ready.catch(() => undefined);
  void ready
    .then(() => {
      if (disposed || !wakeFromBackground) return;
      unsubscribeBackgroundStore = shellJobStore.subscribe((row) => {
        if (
          row.contextScopeId === null &&
          row.noticeState === "pending" &&
          row.noticeWakeRunId === null &&
          row.resultReadyAt !== null &&
          row.status !== null &&
          row.status !== "running" &&
          canWakeShellJob(row)
        )
          scheduleBackgroundWake(row.sessionId);
      });
      let cursor: string | undefined;
      for (;;) {
        const sessions = shellJobStore.listWakeableNoticeSessions(cursor, 100);
        for (const id of sessions) scheduleBackgroundWake(id);
        if (sessions.length < 100) break;
        cursor = sessions.at(-1);
      }
    })
    .catch((error: unknown) => {
      publishNotice({
        key: `background:startup:${getErrorMessage(error)}`,
        level: "error",
        title: "Background result startup failed",
        message: getErrorMessage(error),
      });
    });
  return {
    reserveSessionDeletion(
      roots,
    ): ReturnType<InProcessUiBackendClient["reserveSessionDeletion"]> {
      return withSessionAdmission("write", () => {
        for (const id of roots) {
          if (
            !isMainSessionIdle(id) ||
            archivingSessions.has(id) ||
            rewindingSessions.has(id) ||
            closingSideChats.has(id) ||
            shellAdmissionFences.has(id)
          )
            throw new SessionRunBusyError(id, []);
        }
        for (const id of roots) archivingSessions.add(id);
        return Promise.resolve(
          async (deletedIds?: readonly string[]): Promise<void> => {
            try {
              if (!deletedIds) return;
              for (const id of deletedIds) await forgetDeletedSession(id);
              await reconcileRuntimeStatus();
              await publishSessionIndexInvalidation();
            } finally {
              for (const id of roots) archivingSessions.delete(id);
            }
          },
        );
      });
    },
    async preflightSideChatShell(sessionId): Promise<void> {
      const session = readSessionRow(sideChatStorage().db, sessionId);
      if (session?.sideChat?.ownerId !== processOwnerId)
        throw new SessionRunBusyError(sessionId, []);
      if (
        shellAdmissionFences.has(sessionId) ||
        closingSideChats.has(sessionId)
      )
        throw new SessionRunBusyError(sessionId, []);
      shellAdmissionFences.add(sessionId);
      try {
        const runtime = await runtimeController.getRuntime();
        await runtime.preflightShellSessions?.(
          await shellSessionTree([sessionId]),
        );
      } catch (error) {
        shellAdmissionFences.delete(sessionId);
        throw error;
      }
    },
    releaseSideChatShell(sessionId): void {
      shellAdmissionFences.delete(sessionId);
    },
    async notifySettingsChanged(domains): Promise<void> {
      publish({ type: "settings.changed", domains });
      if (domains.includes("model")) await publishModelInvalidation();
    },
    async reconnectSettingsMcp(): ReturnType<
      InstanceSettingsReader["getSettingsMcpStatus"]
    > {
      const configProjectDirectory = await resolveConfigProjectDirectory();
      const globalManager = McpManager.getGlobalInstance();
      const manager =
        configProjectDirectory === null
          ? globalManager
          : McpManager.getInstance(configProjectDirectory);
      let status: Awaited<
        ReturnType<InstanceSettingsReader["getSettingsMcpStatus"]>
      > = [];
      await runtimeController.reconnectMcp(async () => {
        const [version] = await Promise.all([
          manager.applySettingsVersion(
            () => mcpSettingsVersion(configProjectDirectory),
            "reconnect",
          ),
          manager !== globalManager &&
            globalManager.applySettingsVersion(() => mcpSettingsVersion(null)),
        ]);
        status = await readSettingsMcpStatus(manager);
        return version;
      });
      return status;
    },
    async getSettingsMcpStatus(): ReturnType<
      InstanceSettingsReader["getSettingsMcpStatus"]
    > {
      const configProjectDirectory = await resolveConfigProjectDirectory();
      const globalManager = McpManager.getGlobalInstance();
      const manager =
        configProjectDirectory === null
          ? globalManager
          : McpManager.getInstance(configProjectDirectory);
      await manager.applySettingsVersion(
        () => mcpSettingsVersion(configProjectDirectory),
        "status",
      );
      return readSettingsMcpStatus(manager);
    },
    getSettingsSkills(): ReturnType<
      InstanceSettingsReader["getSettingsSkills"]
    > {
      return coordinateModelConfig(undefined, async () => {
        const configProjectDirectory = await resolveConfigProjectDirectory();
        const registry = await getSkillRegistry();
        const directories = await loadConfiguredSkillDirectories({
          projectDirectory: configProjectDirectory,
          onNotice: publishNotice,
        });
        const signature = JSON.stringify(directories);
        if (signature !== skillDirectoriesSignature) {
          await registry.reload(directories);
          skillDirectoriesSignature = signature;
          if (configProjectDirectory === null) {
            globalSkillDirectoriesSignature = signature;
          }
        }
        if (
          configProjectDirectory !== null &&
          globalSkillRegistryPromise !== undefined
        ) {
          const globalRegistry = await getGlobalSkillRegistry();
          const globalDirectories = await loadConfiguredSkillDirectories({
            projectDirectory: null,
            onNotice: publishNotice,
          });
          const globalSignature = JSON.stringify(globalDirectories);
          if (globalSignature !== globalSkillDirectoriesSignature) {
            await globalRegistry.reload(globalDirectories);
            globalSkillDirectoriesSignature = globalSignature;
          }
        }
        return readSettingsSkills(registry);
      });
    },
    getSettingsAgents(): ReturnType<
      InstanceSettingsReader["getSettingsAgents"]
    > {
      return coordinateModelConfig(undefined, async () => {
        const configProjectDirectory = await resolveConfigProjectDirectory();
        const manager =
          options.agentManager ??
          new AgentManager({
            registry: new AgentRegistry({
              configLoader: (): ReturnType<typeof loadAgentConfigWithOrigins> =>
                loadAgentConfigWithOrigins({
                  projectDirectory: configProjectDirectory,
                }),
            }),
          });
        if (!options.agentManager || !runtimeController.getRuntimeIfStarted())
          await manager.initialize((message) => {
            publishNotice({
              key: `agent:config:${message}`,
              level: "warning",
              title: "Agent config warning",
              message,
            });
          });
        return readSettingsAgents(manager);
      });
    },
    initialize: () => ready,
    initializeSession: (sessionId) => enterSession(sessionId, true),
    listShellJobs: (input) => shellJobs.list(input),
    getShellJobOutput: (input) => shellJobs.output(input),
    readShellJobLog: (input) => shellJobs.log(input),
    stopShellJob: (input, beforeAccept?: () => void) =>
      shellJobs.stop(input, beforeAccept),
    abandonShellJob: (input, beforeAccept?: () => void) =>
      shellJobs.abandon(input, beforeAccept),
    listSubagentInstances: (input) => subagentInstances.list(input),
    stopSubagent: (input) => subagentInstances.stop(input),
    getSubagentConversationView: (input) => subagentConversations.read(input),
    retainSubagentConversation: (input) => subagentConversations.retain(input),
    releaseSubagentConversation: (input) =>
      subagentConversations.release(input),
    async listSubagentExecutions(
      input,
    ): ReturnType<NonNullable<UiBackendClient["listSubagentExecutions"]>> {
      return (await subagentViews()).list(input);
    },
    async getSubagentExecutionView(
      input,
    ): ReturnType<NonNullable<UiBackendClient["getSubagentExecutionView"]>> {
      return (await subagentViews()).view(input);
    },
    async getSessionView(input): Promise<UiSessionView> {
      const { remoteWorkspace } = await validateSessionRead(input);
      const read = (): UiSessionView => {
        const view = sourceProjection.owner.read(input.sessionId);
        return {
          ...view,
          session: {
            ...view.session,
            // SSH edits can commit while this projection is idle.
            ...(remoteWorkspace && { remoteWorkspace }),
            ...rewindMetadata(options.sideChatStorage?.db, input.sessionId),
            messages: view.session.messages.map((message) =>
              overlayShellJobFacts(message, input.sessionId, shellJobStore),
            ),
          },
          serverNow: Date.now(),
        };
      };
      const entry = sessionEntries.get(input.sessionId);
      if (entry) {
        try {
          await entry;
        } catch (error) {
          try {
            return read();
          } catch {
            throw error;
          }
        }
      }
      try {
        await sourceProjection.owner.ready(input.sessionId);
        return read();
      } catch (error) {
        if (!sourceProjection.owner.hasViewOrPendingSeed(input.sessionId))
          throw error;
        await sourceProjection.owner.rebuild(input.sessionId);
        return read();
      }
    },
    async getSessionHistory(input): Promise<UiSessionHistory> {
      await validateSessionRead(input);
      await sessionEntries.get(input.sessionId)?.catch(() => undefined);
      await sourceProjection.owner.ready(input.sessionId);
      const history = await sourceProjection.history(
        input.sessionId,
        input.before,
        input.limit,
        input.anchorMessageId,
      );
      return {
        ...history,
        messages: history.messages.map((message) =>
          overlayShellJobFacts(message, input.sessionId, shellJobStore),
        ),
      };
    },
    async getSessionControl(input): Promise<UiSessionControl> {
      await validateSessionRead(input);
      await sessionEntries.get(input.sessionId)?.catch(() => undefined);
      const executionRecovery = executionRecoveryFor(input.sessionId);
      if (
        sharedGoalService.peekSnapshot(input.sessionId) === undefined &&
        executionRecovery.status !== "blocked"
      )
        throw permissionError(
          "SESSION_CONTROL_UNAVAILABLE",
          "Session execution control has not initialized",
        );
      const active = activePromptsBySession.get(input.sessionId);
      const activeRunId = await getLocalActiveRunId(input.sessionId);
      return {
        runtimeEpoch: permissionProjection.permissionEpoch,
        sessionId: input.sessionId,
        rootSessionId: input.sessionId,
        executionRecovery,
        runId: activeRunId ?? null,
        driver: activeRunId ? (active?.owner ?? null) : null,
      };
    },
    async getPromptReceipt(input): Promise<UiPromptReceiptResult> {
      await ready;
      input.signal?.throwIfAborted();
      if (
        input.runtimeEpoch &&
        input.runtimeEpoch !== permissionProjection.permissionEpoch
      )
        throw permissionError(
          "SESSION_SCOPE_CHANGED",
          "Backend runtime changed",
        );
      const prompt = await promptScheduler.getByClientRequestId(
        input.clientRequestId,
      );
      if (prompt) {
        await validatePermissionRoot(prompt.sessionId);
        if (input.sessionId && input.sessionId !== prompt.sessionId)
          throw permissionError(
            "SESSION_SCOPE_CHANGED",
            "Prompt scope changed",
          );
      }
      return {
        runtimeEpoch: permissionProjection.permissionEpoch,
        clientRequestId: input.clientRequestId,
        receipt: prompt
          ? {
              promptId: prompt.promptId,
              clientRequestId: prompt.clientRequestId,
              userMessageId: prompt.userMessageId,
              sessionId: prompt.sessionId,
              status: prompt.status,
              createdAt: new Date(prompt.createdAt).toISOString(),
              steer:
                prompt.status === "steered" && prompt.steerReceipt
                  ? { status: "steered", receipt: prompt.steerReceipt }
                  : { status: "existing", promptId: prompt.promptId },
            }
          : null,
      };
    },
    getActiveGoalRunForSteer,
    notifyRemoteWorkspaceChanged,
    wakePromptQueue(): void {
      promptScheduler.wake();
    },
    assertSessionRoutable,
    getLocalActiveRunId,
    prepareExitItems: () =>
      prepareExitItems({
        activeRunId: (sessionId) =>
          activePromptsBySession.get(sessionId)?.runId,
        approvals: () => permission.listPending(),
        claimedPrompts: () => promptScheduler.claimedPrompts(),
        gate: sessionExecution,
        goals: sharedGoalService,
        wakingSessions: () => [
          ...backgroundQueued,
          ...backgroundRunning,
          ...backgroundDeferring,
          ...subagentWaking,
        ],
        listQueued: () => promptSubmissionStore.listQueued(promptScopeKey),
        listRunInputs: async (runId) =>
          (await currentRunInputStore?.listByRun(runId)) ?? [],
        runtimeWork: () => runtimeController.getExitWork(),
      }),
    getActivityReasons(): readonly string[] {
      return [
        ...runtimeController.getActivityReasons(),
        ...promptScheduler.getActivityReasons(),
        ...sharedGoalService.getActivityReasons(),
        ...permission.listPending().map(({ id }) => `Pending approval ${id}`),
        ...(backgroundQueued.size || backgroundDeferring.size
          ? ["Background work being scheduled"]
          : []),
      ];
    },
    closeAdmission,
    dispose(
      shutdown: ShutdownOptions = createShutdownOptions(),
    ): Promise<CleanupResult> {
      closeAdmission();
      if (disposal) return disposal;
      permission.dispose();
      disposal = collectCleanup(shutdown, {
        titles: async () => {
          await Promise.all(pendingTitles);
        },
        runtime: () => runtimeController.resetRuntime(shutdown),
        prompts: async () => {
          // Goal settlement can register recovery after the runtime has finished.
          await sharedGoalService.whenIdle();
          await promptScheduler.settleShutdown();
        },
      }).then((result) => {
        eventRouter.dispose();
        subagentConversations.dispose();
        sourceProjection.reasoning.dispose();
        sourceProjection.owner.dispose();
        return result;
      });
      return disposal;
    },

    getSessionIndex,
    getSelectedSessionId: () => stateStore.getActiveSessionId(),
    createSession: createSessionMetadata,
    selectSession: selectSessionMetadata,
    subscribePermissionEvents: permissionProjection.subscribe,
    async getPermissionSnapshot(
      input,
    ): ReturnType<UiBackendClient["getPermissionSnapshot"]> {
      input.signal?.throwIfAborted();
      if (
        input.permissionEpoch &&
        input.permissionEpoch !== permissionProjection.permissionEpoch
      )
        throw permissionError(
          "PERMISSION_SCOPE_CHANGED",
          "Permission runtime changed",
        );
      if (input.rootSessionId !== null) {
        await validatePermissionRoot(input.rootSessionId);
        if (!permission.isHealthy(input.rootSessionId))
          throw new PermissionUnavailableError(input.rootSessionId);
      }
      input.signal?.throwIfAborted();
      return permissionProjection.getSnapshot(input.rootSessionId);
    },
    async getSnapshot(): Promise<UiSnapshot> {
      return { ...(await readSnapshotWithPermission()), serverNow: Date.now() };
    },

    getContextWindowUsage(input): Promise<UiContextWindowUsage | null> {
      return getContextWindowUsageInternal(input);
    },

    subscribeEvents(handler: UiEventHandler): () => void {
      return eventRouter.subscribeEvents(handler);
    },

    listCommands(query): Promise<UiCommandCatalog> {
      return commandService.listCommands(query);
    },

    submitPromptAndWait(
      text: string,
      submitOptions?: UiSubmitPromptAndWaitOptions,
    ): Promise<UiPromptCompletion> {
      return submitPromptAndWaitInternal(text, {
        ...submitOptions,
        namingSource: publicNamingSource(submitOptions?.namingSource),
      });
    },

    async readPromptImage(
      sessionId,
      messageId,
      imageId,
    ): ReturnType<NonNullable<UiBackendClient["readPromptImage"]>> {
      if (options.sessionManager)
        await assertCanUseAsPrimarySession(sessionId, "view");
      else await requireOwnedSession(sessionId);
      const message = (
        await messageManager.listByIds(sessionId, [messageId])
      ).at(0);
      if (
        message?.info.role !== "user" ||
        message.info.contextScopeId !== undefined
      )
        return undefined;
      const ref = message.parts
        .flatMap((part) => (part.type === "text" ? (part.media ?? []) : []))
        .find(
          (ref) =>
            ref.name &&
            ref.mimeType.startsWith("image/") &&
            path.basename(ref.path) === imageId,
        );
      if (!ref) return undefined;
      return {
        mimeType: ref.mimeType,
        bytes: await readSessionMedia(ref, await promptImageOwner(sessionId)),
      };
    },
    submitPromptAccepted(
      text: string,
      submitOptions?: SubmitPromptOptions,
    ): Promise<UiPromptReceipt> {
      // Public naming hints are not evidence that the backend loaded a skill.
      return submitPromptAcceptedInternal(text, {
        ...submitOptions,
        namingSource: publicNamingSource(submitOptions?.namingSource),
      });
    },

    async steerQueuedPrompt(
      input: UiSteerQueuedPromptInput,
    ): Promise<UiSteerQueuedPromptResult> {
      return this.steerQueuedPromptForOwner(input, promptQueueOwnerClientId);
    },
    async steerQueuedPromptForOwner(
      input: UiSteerQueuedPromptInput,
      _trustedOwnerClientId: string,
    ): Promise<UiSteerQueuedPromptResult> {
      await ready;
      const prompt = await promptScheduler.get(input.promptId);
      if (!prompt)
        throw Object.assign(new Error("Prompt not found"), {
          code: "PROMPT_NOT_FOUND",
        });
      await validatePermissionRoot(prompt.sessionId);
      const result = await promptScheduler.steerQueued({
        promptId: input.promptId,
        expectedRunId: input.expectedRunId,
        clientRequestId: input.clientRequestId,
        sessionId: prompt.sessionId,
        scopeKey: promptScopeKey,
      });
      return result.status === "steered"
        ? { status: "steered", receipt: result.receipt }
        : { status: "not-steered", reason: result.reason };
    },

    resendSteerInput(input): Promise<UiPromptReceipt> {
      return this.resendSteerInputForOwner(input, promptQueueOwnerClientId);
    },
    async resendSteerInputForOwner(
      input,
      _trustedOwnerClientId,
      expectedSessionId,
    ): Promise<UiPromptReceipt> {
      await ready;
      if (!input.operationId.trim())
        throw permissionError(
          "INVALID_OPERATION_ID",
          "Resend operationId must not be empty",
        );
      const source = await currentRunInputStore?.getInput(input.inputId);
      if (
        source?.source !== "user-steer" ||
        source.contextScopeId !== undefined
      )
        throw permissionError(
          "STEER_INPUT_NOT_FOUND",
          "Steered input not found",
        );
      return withPromptAdmission(source.sessionId, async () => {
        await validatePermissionRoot(source.sessionId);
        if (
          expectedSessionId !== undefined &&
          source.sessionId !== expectedSessionId
        )
          throw permissionError(
            "SESSION_SCOPE_CHANGED",
            "Steered input belongs to another session",
          );
        await enterSession(source.sessionId);
        const original = await promptScheduler.get(source.sourceId);
        if (
          original?.scopeKey !== promptScopeKey ||
          original.rewoundAt !== undefined ||
          original.sessionId !== source.sessionId
        )
          throw permissionError(
            "STEER_INPUT_NOT_FOUND",
            "Original prompt not found",
          );
        const clientRequestId = `resend:${input.operationId}`;
        const existing =
          await promptScheduler.getByClientRequestId(clientRequestId);
        const current = await currentRunInputStore?.getInput(input.inputId);
        const run = await sourceLedger.get(source.runId);
        if (
          !existing &&
          (!current ||
            current.processedRequestId !== undefined ||
            (current.closedAt === undefined &&
              (!run || run.status === "pending" || run.status === "running")))
        )
          throw permissionError(
            "STEER_INPUT_NOT_RECOVERABLE",
            "Input has not closed or already has a successful processing record",
          );
        const message = (
          await messageManager.listByIds(source.sessionId, [source.messageId])
        ).at(0);
        if (
          message?.info.role !== "user" ||
          message.info.contextScopeId !== undefined
        )
          throw permissionError(
            "STEER_INPUT_NOT_FOUND",
            "Original input message unavailable",
          );
        return submitPromptAcceptedWork(
          original.text,
          {
            sessionId: source.sessionId,
            clientRequestId,
            namingSource: original.namingSource,
          },
          { resendOfPromptId: source.sourceId, imageRefs: original.images },
        );
      });
    },

    resubmitRetainedPrompt(input): Promise<UiPromptResubmissionReceipt> {
      return this.resubmitRetainedPromptForOwner(
        input,
        promptQueueOwnerClientId,
      );
    },
    async resubmitRetainedPromptForOwner(
      input,
      trustedOwnerClientId,
    ): Promise<UiPromptResubmissionReceipt> {
      await ready;
      const prompt = await promptScheduler.get(input.promptId);
      if (!prompt)
        throw Object.assign(new Error("Prompt not found"), {
          code: "PROMPT_NOT_FOUND",
        });
      await validatePermissionRoot(prompt.sessionId);
      const edit = await editedSubmission(prompt, input.text);
      return promptAdmissions.exclusive(prompt.sessionId, () =>
        promptScheduler.resubmitRetained({
          ...input,
          text: edit.text,
          namingSource: edit.namingSource ?? null,
          ownerClientId: trustedOwnerClientId,
        }),
      );
    },

    async editQueuedPrompt(
      input: UiEditQueuedPromptInput,
    ): Promise<UiPromptSubmission> {
      return this.editQueuedPromptForOwner(input, promptQueueOwnerClientId);
    },

    async editQueuedPromptForOwner(
      input: UiEditQueuedPromptInput,
      trustedOwnerClientId: string,
    ): Promise<UiPromptSubmission> {
      const prompt = await promptScheduler.get(input.promptId);
      if (!prompt)
        throw permissionError("PROMPT_NOT_FOUND", "Prompt not found");
      const edit = await editedSubmission(prompt, input.text);
      return promptRecordToUi(
        await promptScheduler.commitEdit(
          input.promptId,
          input.editLeaseId,
          edit.text,
          trustedOwnerClientId,
          edit.namingSource ?? null,
        ),
      );
    },

    async cancelQueuedPrompt(
      input: UiCancelQueuedPromptInput,
    ): Promise<UiPromptSubmission> {
      return this.cancelQueuedPromptForOwner(input, promptQueueOwnerClientId);
    },

    async cancelQueuedPromptForOwner(
      input: UiCancelQueuedPromptInput,
      trustedOwnerClientId: string,
    ): Promise<UiPromptSubmission> {
      return promptRecordToUi(
        await promptScheduler.cancelQueued(
          input.promptId,
          input.editLeaseId,
          trustedOwnerClientId,
        ),
      );
    },

    async acquirePromptEditLease(input): Promise<UiPromptEditLease> {
      return this.acquirePromptEditLeaseForOwner(
        input,
        promptQueueOwnerClientId,
      );
    },

    async acquirePromptEditLeaseForOwner(
      input,
      trustedOwnerClientId,
    ): Promise<UiPromptEditLease> {
      const lease = await promptScheduler.acquireEditLease(
        input.promptId,
        trustedOwnerClientId,
      );
      return {
        editLeaseId: lease.editLeaseId,
        ownerClientId: lease.ownerClientId,
        expiresAt: new Date(lease.expiresAt).toISOString(),
        prompt: promptRecordToUi(lease.prompt),
      };
    },

    async renewPromptEditLease(input): Promise<UiPromptEditLease> {
      return this.renewPromptEditLeaseForOwner(input, promptQueueOwnerClientId);
    },

    async renewPromptEditLeaseForOwner(
      input,
      trustedOwnerClientId,
    ): Promise<UiPromptEditLease> {
      const lease = await promptScheduler.renewEditLease(
        input.promptId,
        input.editLeaseId,
        trustedOwnerClientId,
      );
      return {
        editLeaseId: lease.editLeaseId,
        ownerClientId: lease.ownerClientId,
        expiresAt: new Date(lease.expiresAt).toISOString(),
        prompt: promptRecordToUi(lease.prompt),
      };
    },

    async releasePromptEditLease(input): Promise<UiPromptSubmission> {
      return this.releasePromptEditLeaseForOwner(
        input,
        promptQueueOwnerClientId,
      );
    },

    async releasePromptEditLeaseForOwner(
      input,
      trustedOwnerClientId,
    ): Promise<UiPromptSubmission> {
      return promptRecordToUi(
        await promptScheduler.releaseEditLease(
          input.promptId,
          input.editLeaseId,
          trustedOwnerClientId,
        ),
      );
    },

    waitForPrompt(
      promptId: string,
      waitOptions?: UiWaitForPromptOptions,
    ): Promise<UiPromptCompletion> {
      return waitForPromptInternal(promptId, waitOptions);
    },

    compactSession(
      compactOptions?: UiCompactSessionOptions,
    ): Promise<UiCompactSessionResult> {
      return compactSessionInternal(compactOptions);
    },

    updateSessionReasoning: updateSessionReasoningInternal,
    renameSession: renameSessionInternal,
    updateSessionModel: updateSessionModelInternal,
    async selectDefaultModel(
      entryId,
    ): ReturnType<UiBackendClient["selectDefaultModel"]> {
      const result = await selectModelEntry(entryId, {
        onDiscovery: publishModelInvalidation,
      });
      await publishModelInvalidation();
      return { ...result, ok: true };
    },
    async selectSubagentModel({
      entryId,
      reasoning,
    }): ReturnType<UiBackendClient["selectSubagentModel"]> {
      const result = await selectSubagentModel(entryId, reasoning, {
        onDiscovery: publishModelInvalidation,
      });
      await publishModelInvalidation();
      return { ...result, ok: true };
    },

    async previewRewind(raw): ReturnType<UiRewindClient["previewRewind"]> {
      const input = parsePreviewRewindInput(raw);
      await ready;
      const db = rewindDatabase();
      const cut = readRewindCut(db, input, promptScopeKey);
      const runtime = await runtimeController.getRuntime();
      const { preview } = await planRewindFiles(
        db,
        rewindScope(cut),
        await rewindAccess(runtime, input.sessionId),
        false,
      );
      const remoteWrites = remoteWriteSummary(db, input.sessionId, cut.runIds);
      return remoteWrites ? { ...preview, remoteWrites } : preview;
    },
    async checkUndoRewind(raw): ReturnType<UiRewindClient["checkUndoRewind"]> {
      const input = parseUndoRewindInput(raw);
      await ready;
      const { sessionId } = input;
      if (rewindingSessions.has(sessionId) || !canUndo(sessionId))
        return { available: false };
      try {
        const cut = readUndoCut(rewindDatabase(), input, promptScopeKey);
        const runtime = await runtimeController.getRuntime();
        await planUndoFiles(
          sessionId,
          cut.undo.files,
          cut.rows,
          await rewindAccess(runtime, sessionId),
          false,
        );
        return { available: true };
      } catch (error) {
        if (
          error instanceof SessionRunBusyError ||
          (error instanceof Error &&
            "code" in error &&
            error.code === REWIND_UNDO_EXPIRED_ERROR_CODE)
        )
          return { available: false };
        throw error;
      }
    },
    async undoRewind(raw): ReturnType<UiRewindClient["undoRewind"]> {
      const input = parseUndoRewindInput(raw);
      return withRewindSession(input.sessionId, (db, guard) =>
        undoRewindInternal(input, db, guard),
      );
    },
    rewindSession(input): ReturnType<UiBackendClient["rewindSession"]> {
      return this.rewindSessionForOwner(input, promptQueueOwnerClientId);
    },
    async rewindSessionForOwner(
      raw,
      clientId,
    ): ReturnType<UiBackendClient["rewindSession"]> {
      const input = parseRewindSessionInput(raw);
      return withRewindSession(input.sessionId, (db, guard) =>
        rewindSessionInternal(input, clientId, db, guard),
      );
    },
    async forkSession(input): ReturnType<UiBackendClient["forkSession"]> {
      await ready;
      const parsed = parseForkSessionInput(input);
      const db = options.sideChatStorage?.db;
      if (!db) throw new Error("Fork requires persistent session storage");
      const session = await forkSession(db, parsed, promptScopeKey);
      bus.publish(SessionEvent.Created, { session });
      await publishSessionIndexInvalidation();
      return { sessionId: session.id, title: session.title };
    },
    async openSideChat({
      mainSessionId,
    }): ReturnType<UiBackendClient["openSideChat"]> {
      await ready;
      if (archivingSessions.has(mainSessionId))
        throw new SessionRunBusyError(mainSessionId, []);
      await assertSessionRoutable(mainSessionId);
      const session = await openSideChat(
        sideChatStorage().db,
        mainSessionId,
        promptScopeKey,
        () => now().getTime(),
      );
      for (const rule of permissionState.getSessionRules(mainSessionId))
        if (rule.decision === "deny")
          permissionState.addSessionRule(session.id, rule);
      bus.publish(SessionEvent.Created, { session });
      await publishSessionIndexInvalidation();
      return {
        sideChatId: session.id,
        title: session.title,
        boundaryMessageId: session.sideChat.boundaryMessageId,
      };
    },
    async listSideChats({
      mainSessionId,
    }): ReturnType<UiBackendClient["listSideChats"]> {
      await ready;
      await assertSessionRoutable(mainSessionId);
      return listSideChats(sideChatStorage().db, mainSessionId);
    },
    async closeSideChat({
      sideChatId,
    }): ReturnType<UiBackendClient["closeSideChat"]> {
      await ready;
      await assertSessionRoutable(sideChatId);
      return closeSideChatInternal(sideChatId);
    },

    archiveSession(input: UiArchiveSessionInput): Promise<void> {
      const sessionId = input.sessionId.trim();
      if (archivingSessions.has(sessionId) || rewindingSessions.has(sessionId))
        return Promise.reject(new SessionRunBusyError(sessionId, []));
      archivingSessions.add(sessionId);
      return withSessionAdmission("write", () => Promise.resolve())
        .then(() => archiveSessionInternal(input))
        .finally(() => archivingSessions.delete(sessionId));
    },

    async exportSession(input): ReturnType<UiBackendClient["exportSession"]> {
      if (!options.sessionManager) {
        throw new Error("Session storage is not available");
      }
      return exportSession(
        {
          sessionManager: options.sessionManager,
          messageManager,
          appVersion: getAgentPackageVersion(),
          now: options.now,
          isPositioned: sourceProjection.positionedForTranscript,
          readImage: async (ref) =>
            readSessionMedia(ref, await promptImageOwner(input.sessionId)),
          readLinkedImage: async (href) => {
            const session = await options.sessionManager?.get(input.sessionId);
            const { workspaceDirectory, additionalWorkspaceDirectories = [] } =
              // The paths of a remote workspace are not on this machine.
              session?.remoteWorkspace ? {} : (session ?? {});
            return readLinkedImage(
              href,
              input.sessionId,
              workspaceDirectory
                ? [workspaceDirectory, ...additionalWorkspaceDirectories]
                : [],
            );
          },
        },
        input,
      );
    },

    probeModelContextWindow(
      input: Parameters<UiBackendClient["probeModelContextWindow"]>[0],
    ): ReturnType<UiBackendClient["probeModelContextWindow"]> {
      return probeModelContextWindowInternal(input);
    },

    connectModel(input: UiConnectModelInput): Promise<UiConnectModelResult> {
      return connectModelInternal(input);
    },

    setSearchApiKey(
      input: UiSetSearchApiKeyInput,
    ): Promise<UiSetSearchApiKeyResult> {
      return setSearchApiKeyInternal(input);
    },

    setPermission: updateSessionPermission,

    getCurrentModel(input): Promise<UiCurrentModelConfig | null> {
      return currentConnectModelFromOptions(
        input?.sessionId,
        input?.modelEntryId,
      );
    },

    async executeCommand(
      invocation: UiCommandInvocation,
      execution?: { readonly signal?: AbortSignal },
    ): ReturnType<UiBackendClient["executeCommand"]> {
      if (
        invocation.sessionId &&
        (await options.sessionManager?.get(invocation.sessionId))?.sideChat
      )
        throw new SideChatUnsupportedError();
      return commandService.executeCommand(invocation, execution);
    },

    respondPermission(
      requestId: string,
      response: UiPermissionResponse,
      context?: {
        readonly rootSessionId: string | null;
        readonly permissionEpoch: string;
        readonly bindingGeneration?: number;
      },
    ): Promise<void> {
      try {
        const choice = toCorePermissionResponse(response);
        const identity =
          permission.getPending(requestId) ?? permission.getTerminal(requestId);
        if (!identity)
          throw permissionError(
            "PERMISSION_NOT_PENDING",
            "Permission is no longer pending",
          );
        if (
          context &&
          (context.permissionEpoch !== permissionProjection.permissionEpoch ||
            context.rootSessionId !== identity.rootSessionId)
        ) {
          throw permissionError(
            "PERMISSION_SCOPE_CHANGED",
            "Permission scope changed",
          );
        }
        if (!permission.isHealthy(identity.rootSessionId))
          throw new PermissionUnavailableError(identity.rootSessionId);
        const result = permission.respond(
          identity.sessionId,
          requestId,
          choice,
        );
        if (result === "revoked" || result === "not-pending")
          throw permissionError(
            "PERMISSION_NOT_PENDING",
            "Permission is no longer pending",
          );
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    },

    respondInteraction(
      interactionId: string,
      response: UiInteractionResponse,
    ): Promise<void> {
      return interactionBroker.respond(interactionId, response);
    },

    async abortRun(runId: string): Promise<void> {
      if (!(await abortPromptRun(runId)))
        throw Object.assign(new Error("The requested run has already ended"), {
          code: "SESSION_SCOPE_CHANGED",
        });
    },
  };
}

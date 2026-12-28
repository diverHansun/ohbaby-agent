import { trustLoadedSkills } from "../../skill/history-trust.js";
import { acceptRuntimeOpening } from "./runtime-opening.js";
import { subscribeRunSteer } from "../../runtime/prompt-scheduler/steer-subscription.js";
import { InMemoryShellJobStore } from "../../shell-jobs/store.js";
import { isShellJobUnsettled } from "../../shell-jobs/query.js";
import { createRunInputCoordinator } from "../../runtime/prompt-scheduler/run-input-coordinator.js";
import { createBackgroundTaskInputSource } from "./background-task-inputs.js";
import { loadShellConfig } from "../../config/tools/shell/index.js";
import { loadHistoryConfig } from "../../config/tools/history/index.js";
import {
  ShellJobRecovery,
  syncUnconfirmedSourceCleanup,
} from "../../shell-jobs/recovery.js";
import { readProcessIdentity } from "../../shell/process-identity.js";
import fs from "node:fs/promises";
import {
  reviewAction,
  loadReviewMessages,
  reviewTokenBudget,
} from "../../permission/auto-review.js";
import path from "node:path";
import {
  createSessionWorkspaces,
  invalidateSessionTargets,
} from "./session-workspaces.js";
import { readSessionRow } from "../../services/session/database-store.js";
import { resolveSessionOwnerId } from "../../paths/execution-directory.js";
import {
  ensureSessionStorage,
  resolveSessionStorageRoot,
  SCRATCH_DIR,
} from "../../paths/session-storage.js";
import { sessionStoragePreparationFailed } from "../../observability/events.js";
import type { RunModel } from "../../core/run-model.js";
import { loadAgentConfigWithOrigins } from "../../config/agents/loaders.js";
import { createSkillUsageReminderProvider } from "../../services/reminder/skill-usage.js";
import type { Logger } from "../../observability/logger.js";
import {
  collectCleanup,
  createShutdownOptions,
  type ShutdownOptions,
  type CleanupResult,
} from "../../runtime/shutdown.js";
import { repairInterruptedRunHistory } from "../../runtime/execution-recovery/history.js";
import { subscribeApprovalExecutionChanges } from "../../agents/subagents/approval-blocking.js";
import type { CurrentRunInputStore } from "../../runtime/prompt-scheduler/current-run-inputs.js";
import { createSubagentResultArtifacts } from "../../agents/subagents/result-artifacts.js";
import { createSubagentContinuationCoordinator } from "../../agents/subagents/continuation-coordinator.js";
import { createSubagentDelivery } from "../../agents/subagents/delivery.js";
import { createExecutionMessageChannel } from "../../agents/subagents/execution-message-channel.js";
import { createSubagentMonitor } from "../../agents/subagents/monitor.js";
import { collectExecutionFacts } from "../../agents/subagents/execution-facts.js";
import { createStorage } from "../../services/storage/index.js";
import type { DatabaseConnection } from "../../services/database/index.js";
import {
  cleanupFileHistory,
  createFileHistoryRecorder,
} from "../../services/file-history/index.js";
import { createInstructionsReminderProvider } from "../../services/instructions/index.js";
import { createScratchManifestReminderProvider } from "../../services/reminder/scratch-manifest.js";
import { createActiveWorkReminderProvider } from "../../services/reminder/active-work.js";
import {
  InMemoryReminderEmptySampleStore,
  type ReminderEmptySampleStore,
} from "../../services/reminder/empty-sample-store.js";
import { createEnvironmentReminderProvider } from "../../services/reminder/environment.js";
import { createGoalReminderProvider } from "../../services/reminder/goal.js";
import { createMcpCatalogReminderProvider } from "../../services/reminder/mcp-catalog.js";
import { createRewindReminderProvider } from "../../services/reminder/rewind.js";
import { createReminderCollector } from "../../services/reminder/index.js";
import { createModeReminderProvider } from "../../services/reminder/mode.js";
import { createRepeatToolReminderProvider } from "../../services/reminder/repeat-tool.js";
import { createTodoReminderProvider } from "../../services/reminder/todo.js";
import { randomUUID } from "node:crypto";
import { mergeReasoningIntent, type ReasoningIntent } from "ohbaby-llm";
import type { UiNotice } from "ohbaby-sdk";
import type { BusInstance } from "../../bus/index.js";
import type {
  CommandMcpServerSummary,
  CommandToolSummary,
} from "../../commands/index.js";
import {
  createAgentInstanceFactory,
  toModelTools,
} from "../../core/agents/index.js";
import {
  createContextManager,
  ContextEvent,
  type CompactResult,
  type ContextManager,
  type ContextUsage,
  type ContextOccupancyComposition,
} from "../../core/context/index.js";
import { createMediaRejectionStore } from "../../core/context/media-rejections.js";
import {
  Lifecycle,
  type DisplayReasoningOwner,
} from "../../core/lifecycle/index.js";
import type { ResolvedStepTools } from "../../core/lifecycle/index.js";
import {
  resolvePreparedRequestSettings,
  resolveReviewRequestSettings,
} from "ohbaby-llm";
import type { MessageManager } from "../../core/message/index.js";
import {
  createToolScheduler,
  type PermissionPort,
  type Tool,
  type ToolDefinition,
  type ToolResolutionScope,
} from "../../core/tool-scheduler/index.js";
import { localPathQueries } from "../../utils/path-canonicalize.js";
import { containsOrEqualPath } from "../../sandbox/boundary.js";
import { verifyWorkdir } from "../../execution/workdir.js";
import { restoreAccess } from "../../permission/evaluator.js";
import type {
  PermissionManager,
  PermissionStateStore,
} from "../../permission/index.js";
import {
  createInMemorySessionManager,
  SessionEvent,
  type SessionManager,
} from "../../services/session/index.js";
import {
  AgentManager,
  AgentRegistry,
  type AgentSessionStartResult,
  AgentService,
  DEFAULT_SUBAGENT_ROLE,
  InMemorySubagentInstanceStore,
  InMemorySubagentExecutionStore,
  type SubagentExecutionStore,
  SessionSubagentHost,
  type SessionSubagentHostOptions,
  type StartSessionParams,
  SUBAGENT_ROLES,
  type SubagentInstanceStore,
} from "../../agents/index.js";
import { FileVersions } from "../../tools/utils/file-versions.js";
import { createBuiltinTools } from "../../tools/index.js";
import { ShellJobRegistry } from "../../shell-jobs/registry.js";
import {
  waitForCleanup,
  type RunCleanupSnapshot,
} from "../../core/tool-scheduler/run-cleanup.js";
import {
  TodoService,
  TodoWorkScopeRegistry,
  type TodoWriteEvent,
} from "../../tools/todo.js";
import {
  GOAL_TOOL_NAMES,
  GoalService,
  InMemoryGoalPersistence,
  type GoalExecutionControlPort,
  type GoalServiceDeps,
  type GoalPersistencePort,
} from "../../goals/index.js";
import {
  getDefaultSkillDirectories,
  getSearchConfig,
  loadSkillConfigLenient,
  resolveInstanceConfigProjectDirectory,
  resolveSessionConfigScope,
  toSearchProviderConfig,
  type SessionConfigScope,
} from "../../config/index.js";
import {
  createInMemoryRunLedger,
  type RunLedger,
} from "../../runtime/run-ledger/index.js";
import { createSystemPromptProvider } from "../../core/system-prompt/index.js";
import {
  SkillLoader,
  SkillRegistry,
  createSkillResourceTool,
  createSkillTool,
  createFindSkillsTool,
  type SkillLogger,
  type SkillRegistryPort,
  type SkillSearchDirectory,
} from "../../skill/index.js";
import {
  admitMcpTools,
  createSelectToolsTool,
  McpManager,
  McpToolMenu,
  type McpClientStatus,
} from "../../mcp/index.js";
import type { McpServerConfig } from "../../config/mcp/types.js";
import { redactSettingsError } from "../../config/secrets/redaction.js";
import {
  createMcpPromptTool,
  createMcpResourceTool,
  type McpPromptReader,
  type McpResourceReader,
} from "../../mcp/integration/resource-prompt-tools.js";
import {
  RunManager,
  RunManagerNotFoundError,
  type HookExecutor,
  type RunStepUsageObserver,
  DEFAULT_RUN_POLICY,
} from "../../runtime/run-manager/index.js";
import {
  createInMemoryStreamBridge,
  type StreamBridge,
} from "../../runtime/stream-bridge/index.js";
import {
  createHostLocalEnvironment,
  createHostLocalSandboxManager,
  type HostLocalSandboxManager,
} from "./host-local-environment.js";
import {
  noticeFromCompactResult,
  noticeFromInstructionWarning,
  noticeFromPromptSecurityFinding,
} from "./prompt-context.js";
import { formatUnknown } from "./runtime-format.js";
import { createStreamBridgeRunEventSource } from "./stream-bridge-run-event-source.js";
import type { RuntimeExitWork } from "../ui-inprocess/exit-items.js";
import type { UiRuntimeComposition } from "./types.js";

import { createPermissionSourcePort } from "./permission-source.js";

export interface UiRuntimeCompositionOptions {
  readonly sessionDb?: DatabaseConnection;
  readonly onSubagentStateChanged?: (parentSessionId: string) => void;
  readonly logger?: Logger;
  readonly agentManager?: AgentManager;
  readonly globalAgentManager?: AgentManager;
  readonly configProjectDirectory?: string | null;
  readonly createSubagentId?: () => string;
  readonly bus: BusInstance;
  readonly contextManager?: ContextManager;
  readonly createRunId?: () => string;
  readonly resolveReviewClient?: (
    sessionId: string,
  ) => Promise<{ client: RunModel["client"]; contextWindowTokens?: number }>;
  readonly resolveRunModel: (input: {
    sessionId: string;
    modelEntryId?: string;
  }) => Promise<RunModel>;
  readonly resolveSubagentSetting?: SessionSubagentHostOptions["resolveSubagentSetting"];
  readonly messageManager: MessageManager;
  readonly now?: () => number;
  readonly onNotice?: (
    notice: Omit<UiNotice, "id" | "createdAt"> & {
      readonly createdAt?: string;
    },
  ) => void;
  readonly hookExecutor?: HookExecutor;
  readonly onStepUsage?: RunStepUsageObserver;
  readonly mcpManager?: McpManagerPort;
  readonly globalMcpManager?: McpManagerPort;
  readonly lazyMcpLoading?: boolean;
  readonly permission?: PermissionPort;
  readonly permissionManager?: PermissionManager;
  readonly permissionState: PermissionStateStore;
  readonly runLedger?: RunLedger;
  readonly sandboxManager?: HostLocalSandboxManager;
  readonly sessionManager?: Pick<SessionManager, "create" | "get"> &
    Partial<Pick<SessionManager, "ensureRoot">>;
  readonly skillRegistry?: SkillRegistryPort;
  readonly globalSkillRegistry?: SkillRegistryPort;
  readonly streamBridge?: StreamBridge;
  readonly workdir?: string;
  /** goal 记录的持久化；缺省用内存实现（与 messageManager 的缺省姿态一致）。 */
  readonly goalPersistence?: GoalPersistencePort;
  readonly goalService?: GoalService;
  readonly displayReasoning?: DisplayReasoningOwner;
  readonly goalExecutionControl: GoalExecutionControlPort;
  readonly onGoalChange?: GoalServiceDeps["onChange"];
  readonly onTodoWrite?: (event: TodoWriteEvent) => void;
  readonly subagentInstanceStore?: SubagentInstanceStore;
  readonly reminderEmptySampleStore?: ReminderEmptySampleStore;
  readonly subagentExecutionStore?: SubagentExecutionStore;
  readonly shellAdmission?: (
    owner: import("../../core/tool-scheduler/types.js").ToolExecutionOwner,
  ) => boolean;
  readonly shellJobStore?: import("../../shell-jobs/store.js").ShellJobStore;
  readonly daemonJobOwners?: Map<string, ShellJobRegistry>;
  readonly currentRunInputStore?: CurrentRunInputStore;
  readonly subagentOwnerId?: string;
  readonly subagentOwnerPid?: number;
}

export interface McpManagerPort {
  getAllTools(): Promise<readonly Tool[]>;
  getPrompt?: McpPromptReader["getPrompt"];
  getStatus?(): Promise<Record<string, McpClientStatus>>;
  getServerDetails?(): Promise<
    readonly { readonly name: string; readonly config: McpServerConfig }[]
  >;
  hasStarted?(): boolean;
  onChange?(listener: () => void | Promise<void>): () => void;
  readResource?: McpResourceReader["readResource"];
}

function supportsMcpResourceAndPromptTools(
  manager: McpManagerPort,
): manager is McpManagerPort & McpPromptReader & McpResourceReader {
  return (
    typeof manager.getPrompt === "function" &&
    typeof manager.readResource === "function"
  );
}

function combineCleanup(
  results: readonly RunCleanupSnapshot[],
): RunCleanupSnapshot {
  const pending = results.filter((result) => !result.confirmed);
  if (pending.length === 0) return { confirmed: true };
  if (pending.some((result) => !result.settled)) return { confirmed: false };
  return {
    confirmed: false,
    settled: Promise.all(
      pending.flatMap((result) => (result.settled ? [result.settled] : [])),
    ).then(() => undefined),
  };
}

function formatSkillWarning(
  message: string,
  context?: Record<string, unknown>,
): string {
  const error = context?.error;
  return error === undefined ? message : `${message}: ${formatUnknown(error)}`;
}

function createSkillLogger(
  onNotice: UiRuntimeCompositionOptions["onNotice"],
): SkillLogger | undefined {
  if (!onNotice) {
    return undefined;
  }
  return {
    warn(message, context): void {
      if (context?.kind === "skill-override") {
        return;
      }

      const detail = formatSkillWarning(message, context);
      onNotice({
        key: `skill:warning:${detail}`,
        level: "warning",
        message: detail,
        title: "Skill warning",
      });
    },
  };
}

function mcpStatusToSummary(
  name: string,
  status: McpClientStatus,
  configs: readonly McpServerConfig[],
): CommandMcpServerSummary {
  // Same redaction as the settings page: errors reach TUI, Web and command records.
  return status.status === "failed"
    ? { name, ...status, error: redactSettingsError(status.error, configs) }
    : { name, ...status };
}

export async function loadConfiguredSkillDirectories(input: {
  readonly onNotice?: UiRuntimeCompositionOptions["onNotice"];
  readonly projectDirectory?: string | null;
}): Promise<readonly SkillSearchDirectory[]> {
  const defaultDirectories = getDefaultSkillDirectories({
    projectDirectory: input.projectDirectory,
  });
  const config = await loadSkillConfigLenient({
    onWarning(error) {
      const detail = formatUnknown(error);
      input.onNotice?.({
        key: `skill:config:${detail}`,
        level: "warning",
        message: detail,
        title: "Skill config warning",
      });
    },
    projectDirectory: input.projectDirectory,
  });
  return [...defaultDirectories, ...config.directories];
}

interface ScopedSkillTools {
  readonly findSkills: Tool;
  readonly skill: Tool;
  readonly skillResource: Tool;
}

interface ScopedMcpView {
  readonly manager: McpManagerPort;
  readonly menu: McpToolMenu;
  readonly toolsByName: Map<string, Tool>;
  readonly resourceTool?: Tool;
  readonly promptTool?: Tool;
  loaded: boolean;
  refresh(): Promise<void>;
  ensureLoaded(): Promise<void>;
  unsubscribe?: () => void;
}

export async function createUiRuntimeComposition(
  options: UiRuntimeCompositionOptions,
): Promise<UiRuntimeComposition> {
  const configProjectDirectory =
    options.configProjectDirectory !== undefined
      ? resolveInstanceConfigProjectDirectory(options.configProjectDirectory)
      : options.workdir !== undefined
        ? resolveInstanceConfigProjectDirectory(options.workdir)
        : resolveInstanceConfigProjectDirectory(process.cwd());
  const defaultViewScope: SessionConfigScope =
    configProjectDirectory === null ? "global" : "project";

  const globalAgentManager =
    options.globalAgentManager ??
    (configProjectDirectory === null && options.agentManager
      ? options.agentManager
      : new AgentManager({
          registry: new AgentRegistry({
            configLoader: (): ReturnType<typeof loadAgentConfigWithOrigins> =>
              loadAgentConfigWithOrigins({ projectDirectory: null }),
          }),
        }));
  const projectAgentManager =
    configProjectDirectory === null
      ? globalAgentManager
      : (options.agentManager ??
        new AgentManager({
          registry: new AgentRegistry({
            configLoader: (): ReturnType<typeof loadAgentConfigWithOrigins> =>
              loadAgentConfigWithOrigins({
                projectDirectory: configProjectDirectory,
              }),
          }),
        }));
  const agentWarnings = new Set<string>();
  const warnAgent = (message: string): void => {
    if (agentWarnings.has(message)) return;
    agentWarnings.add(message);
    options.onNotice?.({
      key: `agent:config:${message}`,
      level: "warning",
      title: "Agent config warning",
      message,
    });
  };
  if (projectAgentManager === globalAgentManager) {
    await projectAgentManager.initialize(warnAgent);
  } else {
    await Promise.all([
      globalAgentManager.initialize(warnAgent),
      projectAgentManager.initialize(warnAgent),
    ]);
  }
  const agentManager = projectAgentManager;
  const agentManagerFor = (scope?: SessionConfigScope): AgentManager =>
    scope === "global" || configProjectDirectory === null
      ? globalAgentManager
      : projectAgentManager;

  const runLedger =
    options.runLedger ??
    createInMemoryRunLedger({
      now: options.now,
    });
  const streamBridge =
    options.streamBridge ??
    createInMemoryStreamBridge({ heartbeatIntervalMs: 0 });
  const createMcpMenu = (): McpToolMenu =>
    new McpToolMenu({
      history: options.messageManager,
      onError(error): void {
        const detail =
          error instanceof Error
            ? `Loaded MCP tools could not be read from history: ${error.message}`
            : "Loaded MCP tools could not be read from history";
        options.onNotice?.({
          key: `mcp:loaded-tools:${detail}`,
          level: "warning",
          message: detail,
          source: "mcp",
          title: "MCP tool recovery warning",
        });
      },
    });
  const createMcpView = (manager: McpManagerPort): ScopedMcpView => {
    const menu = createMcpMenu();
    const toolsByName = new Map<string, Tool>();
    let refreshRevision = 0;
    let refreshRunner: Promise<void> | undefined;
    const clearTools = (): void => {
      toolsByName.clear();
      menu.setAvailable([]);
    };
    const commitTools = (discoveredTools: readonly Tool[]): void => {
      const admission = admitMcpTools(discoveredTools);
      const nextToolNames = new Set(
        admission.accepted.map((tool) => tool.name),
      );
      toolsByName.clear();
      for (const tool of admission.accepted) {
        toolsByName.set(tool.name, tool);
      }
      menu.setAvailable(
        [...nextToolNames],
        discoveredTools
          .filter((tool) => nextToolNames.has(tool.name))
          .map((tool) => {
            const mcpFields = tool as Tool & {
              readonly mcpServer?: unknown;
              readonly mcpToolName?: unknown;
            };
            return {
              description: tool.description,
              localName: tool.name,
              mcpServer:
                typeof mcpFields.mcpServer === "string"
                  ? mcpFields.mcpServer
                  : "",
              mcpToolName:
                typeof mcpFields.mcpToolName === "string"
                  ? mcpFields.mcpToolName
                  : "",
            };
          }),
      );
      for (const rejected of admission.rejected) {
        options.onNotice?.({
          key: `mcp:tool-rejected:${rejected.name}:${rejected.reason}`,
          level: "warning",
          message:
            "An MCP tool was not loaded because its metadata failed safety checks.",
          source: "mcp",
          title: "MCP tool blocked",
        });
      }
    };
    const view: ScopedMcpView = {
      manager,
      menu,
      toolsByName,
      ...(supportsMcpResourceAndPromptTools(manager)
        ? {
            resourceTool: createMcpResourceTool(manager),
            promptTool: createMcpPromptTool(manager),
          }
        : {}),
      loaded: false,
      refresh(): Promise<void> {
        refreshRevision += 1;
        if (refreshRunner !== undefined) {
          return refreshRunner;
        }
        refreshRunner = (async (): Promise<void> => {
          let completedRevision = 0;
          while (completedRevision < refreshRevision) {
            const revision = refreshRevision;
            let discoveredTools: readonly Tool[];
            try {
              discoveredTools = await manager.getAllTools();
            } catch (error) {
              if (revision !== refreshRevision) {
                completedRevision = revision;
                continue;
              }
              clearTools();
              throw error;
            }
            if (revision === refreshRevision) {
              commitTools(discoveredTools);
              view.loaded = true;
            }
            completedRevision = revision;
          }
        })().finally(() => {
          refreshRunner = undefined;
        });
        return refreshRunner;
      },
      async ensureLoaded(): Promise<void> {
        if (view.loaded) return;
        await view.refresh().catch((error: unknown) => {
          options.onNotice?.({
            key: `mcp:tool-refresh:${formatUnknown(error)}`,
            level: "warning",
            message: formatUnknown(error),
            title: "MCP tool refresh failed",
          });
        });
      },
    };
    return view;
  };
  const globalMcpManager: McpManagerPort =
    options.globalMcpManager ??
    (configProjectDirectory === null && options.mcpManager
      ? options.mcpManager
      : McpManager.getGlobalInstance());
  const projectMcpManager: McpManagerPort =
    configProjectDirectory === null
      ? globalMcpManager
      : (options.mcpManager ?? McpManager.getInstance(configProjectDirectory));
  const globalMcpView = createMcpView(globalMcpManager);
  const projectMcpView =
    projectMcpManager === globalMcpManager
      ? globalMcpView
      : createMcpView(projectMcpManager);
  const mcpViewFor = (scope?: SessionConfigScope): ScopedMcpView =>
    scope === "global" || configProjectDirectory === null
      ? globalMcpView
      : projectMcpView;
  const skillToolsByView: Partial<
    Record<SessionConfigScope, ScopedSkillTools>
  > = {};
  const pinnedScope = (
    scope?: ToolResolutionScope,
  ): SessionConfigScope | undefined => {
    if (configProjectDirectory === null) return "global";
    if (scope?.configScope) return scope.configScope;
    if (scope?.runId) {
      const runScope = runManager.getRunConfigScope(scope.runId);
      if (runScope) return runScope;
    }
    if (scope?.sessionId) {
      const activeScope = runManager.getActiveConfigScope(
        scope.sessionId,
        scope.contextScopeId,
      );
      if (activeScope) return activeScope;
    }
    return undefined;
  };
  const resolveViewScopeSync = (
    scope?: ToolResolutionScope,
  ): SessionConfigScope => pinnedScope(scope) ?? defaultViewScope;
  const sessionManager =
    options.sessionManager ??
    createInMemorySessionManager({
      bus: options.bus,
      messageCleaner: options.messageManager,
      now: options.now,
    });
  const subagentExecutionStore =
    options.subagentExecutionStore ?? new InMemorySubagentExecutionStore();
  const messageChannel = options.currentRunInputStore
    ? createExecutionMessageChannel({
        inputs: options.currentRunInputStore,
        executions: subagentExecutionStore,
        messages: options.messageManager,
        runLedger,
        now: options.now,
      })
    : undefined;
  const resultArtifacts = createSubagentResultArtifacts({
    async readDeliveryContext(execution) {
      const instance = await subagentInstanceStore.get(execution);
      const unprocessed = await messageChannel?.readExecutionInputs({
        execution,
      });
      return {
        name: instance?.name,
        unprocessedMessageCount: unprocessed?.length,
        isInstanceOpen: instance !== null && instance.closedAt === undefined,
      };
    },
    store: subagentExecutionStore,
    storage: createStorage({ rootDir: resolveSessionStorageRoot() }),
    rootDir: resolveSessionStorageRoot(),
    sessionExists: async (sessionId) =>
      Boolean(await sessionManager.get(sessionId)),
    now: options.now,
  });
  const factsFor = (
    execution: Parameters<typeof collectExecutionFacts>[0]["execution"],
  ): ReturnType<typeof collectExecutionFacts> =>
    collectExecutionFacts({
      execution,
      messages: options.messageManager,
      permissions: options.permissionManager,
      now: options.now,
    });
  const goalPersistence =
    options.goalPersistence ?? new InMemoryGoalPersistence();
  const delivery = options.currentRunInputStore
    ? createSubagentDelivery({
        executions: subagentExecutionStore,
        inputs: options.currentRunInputStore,
        runs: runLedger,
        goalHistory: goalPersistence,
        receivingGoal(sessionId, runId) {
          return goalService.activeGoalForRun(sessionId, runId)?.goalId;
        },
        now: options.now,
      })
    : undefined;
  const inputStore = options.currentRunInputStore;
  const continuation =
    options.currentRunInputStore && delivery
      ? createSubagentContinuationCoordinator({
          inputs: options.currentRunInputStore,
          executions: subagentExecutionStore,
          delivery,
          prepareResult: (execution, signal) =>
            resultArtifacts.prepare(execution, { signal }),
          now: options.now,
        })
      : undefined;
  const subagentInstanceStore =
    options.subagentInstanceStore ?? new InMemorySubagentInstanceStore();
  const runtimeGeneration = randomUUID();
  const permissionSource = createPermissionSourcePort({
    manager: options.permissionManager,
    bus: options.bus,
    projectRoot: options.workdir ?? process.cwd(),
    getActiveRunLocation: (scope) => runManager.getActiveRunLocation(scope),
    getSession: (sessionId) => sessionManager.get(sessionId),
    getSubagentRecord: async (session, contextScopeId) => {
      if (!session.parentId) return null;
      return (
        (await subagentInstanceStore.listByParent(session.parentId)).find(
          (record) =>
            record.sessionId === session.id &&
            (contextScopeId === undefined ||
              record.contextScopeId === contextScopeId),
        ) ?? null
      );
    },
  });
  const goalTools = new Set<string>(Object.values(GOAL_TOOL_NAMES));
  const { sessionDb } = options;
  const workspaces = sessionDb
    ? createSessionWorkspaces((id) => readSessionRow(sessionDb, id))
    : undefined;
  const toolScheduler = createToolScheduler({
    async review(input) {
      const { call, rootSessionId, signal } = input;
      const runId = call.runId;
      const resolveClient = options.resolveReviewClient;
      if (!runId || !resolveClient) throw new Error("Auto-review unavailable");
      const result = await permissionSource.withReviewSource(
        { ...call, signal },
        async (source) => {
          if (source.rootSessionId !== rootSessionId)
            throw new Error("Review owner changed");
          const controller = new AbortController();
          const release = options.permissionManager?.trackReview?.(
            { sessionId: call.sessionId, runId, source },
            controller,
          );
          try {
            const { client, contextWindowTokens } =
              await resolveClient(rootSessionId);
            const preparedSettings = resolveReviewRequestSettings(client);
            const messages = await loadReviewMessages(
              input,
              options.messageManager,
              subagentExecutionStore,
              reviewTokenBudget(
                contextWindowTokens,
                preparedSettings.maxTokens,
              ),
            );
            return await reviewAction(
              client,
              messages,
              AbortSignal.any([signal, controller.signal]),
              rootSessionId,
              { preparedSettings },
            );
          } finally {
            release?.();
          }
        },
      );
      if (result === undefined) throw new Error("Review owner expired");
      return result;
    },
    fileHistory: sessionDb
      ? createFileHistoryRecorder({
          db: sessionDb,
          sessionManager,
          logger: options.logger,
          now: options.now,
        })
      : undefined,
    refreshSourceCleanup: (owner) => {
      syncUnconfirmedSourceCleanup(
        shellJobStore,
        owner.rootSessionId ?? owner.sessionId,
      );
    },
    subscribeRunSteer: inputStore
      ? (runId, wake, signal) =>
          subscribeRunSteer(inputStore, runId, wake, signal)
      : undefined,
    async accessGuard({ request, tool }) {
      if (
        (tool.name === "agent" || goalTools.has(tool.name)) &&
        (await sessionManager.get(request.sessionId))?.sideChat
      ) {
        return tool.name === "agent"
          ? "Subagents are not available in side chat."
          : "Goals are not available in side chat.";
      }
      const viewScope = resolveViewScopeSync({
        runId: request.runId,
        sessionId: request.sessionId,
        contextScopeId: request.contextScopeId,
        configScope: request.configScope,
      });
      const mcpView = mcpViewFor(viewScope);
      if (tool.source !== "mcp" || !mcpView.toolsByName.has(tool.name)) {
        return undefined;
      }
      const scope = {
        contextScopeId: request.contextScopeId,
        sessionId: request.sessionId,
      };
      await mcpView.menu.ensureLoaded(scope);
      const loaded = mcpView.menu.loadedNames(scope);
      return loaded.has(tool.name)
        ? undefined
        : "MCP tool is not loaded. Use select_tools to search or load it first.";
    },
    agentTools: {
      getAgentConfig: (agentName, scope) =>
        agentManagerFor(resolveViewScopeSync(scope)).getAgentConfig(agentName),
    },
    resolveScopedTool(toolName, scope) {
      const viewScope = resolveViewScopeSync(scope);
      const skillTools = skillToolsByView[viewScope];
      if (toolName === "find_skills") return skillTools?.findSkills;
      if (toolName === "skill") return skillTools?.skill;
      if (toolName === "skill_resource") return skillTools?.skillResource;
      const mcpView = mcpViewFor(viewScope);
      if (toolName === "mcp_resource") return mcpView.resourceTool;
      if (toolName === "mcp_prompt") return mcpView.promptTool;
      return mcpView.toolsByName.get(toolName);
    },
    listScopedTools(scope) {
      const viewScope = resolveViewScopeSync(scope);
      const skillTools = skillToolsByView[viewScope];
      const mcpView = mcpViewFor(viewScope);
      const result: Tool[] = [];
      if (skillTools) {
        result.push(
          skillTools.skill,
          skillTools.skillResource,
          skillTools.findSkills,
        );
      }
      if (mcpView.resourceTool) result.push(mcpView.resourceTool);
      if (mcpView.promptTool) result.push(mcpView.promptTool);
      for (const tool of mcpView.toolsByName.values()) {
        result.push(tool);
      }
      return result;
    },
    bus: options.bus,
    permission: options.permissionManager
      ? permissionSource
      : options.permission,
    async resolveOwner(request) {
      const source = await permissionSource.resolveSource(request);
      if (!source) throw new Error("Tool owner resolution was cancelled");
      const rootRunId = request.runId;
      let executionId: string | undefined;
      let goalId =
        goalService.activeGoalForRun(request.sessionId, request.runId)
          ?.goalId ?? null;
      if (
        request.contextScopeId !== undefined ||
        source.rootSessionId !== request.sessionId
      ) {
        if (!request.runId || !request.contextScopeId)
          throw new Error("Subagent tool execution ownership is missing");
        const execution = await subagentExecutionStore.getByChildRun({
          sessionId: request.sessionId,
          contextScopeId: request.contextScopeId,
          runId: request.runId,
        });
        if (execution?.rootSessionId !== source.rootSessionId)
          throw new Error(
            "Subagent tool execution ownership does not match its root session",
          );
        // Shell ownership follows the actual execution; rootRunId on the
        // execution record is provenance, not a cancellation boundary.
        executionId = execution.executionId;
        goalId = execution.goalId ?? null;
      }
      return {
        sessionId: request.sessionId,
        runId: request.runId,
        rootRunId,
        executionId,
        goalId,
        messageId: request.messageId,
        callId: request.callId,
        contextScopeId: request.contextScopeId,
        scopeKey: request.environment?.scopeKey,
        workspaceKey: permissionSource.workspaceKey,
        rootSessionId: source.rootSessionId,
        runtimeGeneration,
      };
    },
    permissionState: options.permissionState,
  });
  const sandboxManager =
    options.sandboxManager ??
    createHostLocalSandboxManager(options.workdir, {
      initialTrustedRoots: async (scope) => {
        const session = await sessionManager.get(scope.sessionId);
        if (!session) throw new Error("Session owner not found");
        const ownerId = await resolveSessionOwnerId(session, (id) =>
          sessionManager.get(id),
        );
        const directory = await ensureSessionStorage(ownerId);
        const scratch = await fs.realpath(path.join(directory, SCRATCH_DIR));
        return [
          { kind: "sessions", path: path.dirname(directory) },
          { kind: "session-storage", path: directory, source: ownerId },
          { kind: "session-scratch", path: scratch, source: ownerId },
        ];
      },
      onInitialTrustedRootsError: (error, scope) => {
        options.logger?.emit(sessionStoragePreparationFailed, { error });
        options.onNotice?.({
          key: `session-scratch:unavailable:${scope.sessionId}`,
          sessionId: scope.sessionId,
          title: "Session scratch unavailable",
          level: "warning",
          message:
            "The agent could not prepare the scratch directory for this session.",
        });
      },
    });

  const fileVersions = new FileVersions();
  const todoService = new TodoService({
    history: options.messageManager,
    onWarning(message, error): void {
      const detail =
        error instanceof Error ? `${message}: ${error.message}` : message;
      options.onNotice?.({
        key: `todo:recovery:${detail}`,
        level: "warning",
        message: detail,
        source: "todo",
        title: "Todo recovery warning",
      });
    },
    onWrite: options.onTodoWrite,
  });
  const todoWorkScopes = new TodoWorkScopeRegistry();
  const shellJobStore = options.shellJobStore ?? new InMemoryShellJobStore();
  const [shellConfig, historyEnabled] = await Promise.all([
    loadShellConfig(),
    loadHistoryConfig(options.logger),
  ]);
  const shellIdentity = await readProcessIdentity(process.pid);
  const shellRecovery = options.subagentOwnerId
    ? new ShellJobRecovery({
        trackSourceCleanup: true,
        hasLocalHandle: (jobId) => shellJobRegistry.hasLocalHandle(jobId),
        store: shellJobStore,
        backend: {
          ownerId: options.subagentOwnerId,
          pid: process.pid,
          startToken:
            shellIdentity.state === "present" ? shellIdentity.startToken : null,
        },
      })
    : undefined;
  const shellJobRegistry: ShellJobRegistry = new ShellJobRegistry({
    recovery: shellRecovery,
    daemonJobOwners: options.daemonJobOwners,
    admitsOwner: (owner) =>
      runManager.admitsTool(owner) && (options.shellAdmission?.(owner) ?? true),
    backgroundLimit: (owner) =>
      Promise.resolve(
        owner?.executionId
          ? shellConfig.maxRunningSubagentBackgroundJobs
          : shellConfig.maxRunningBackgroundJobs,
      ),
    refreshOwner: async (sessionId, scopeId) => {
      for (const row of shellJobStore.listByOwner(sessionId, scopeId))
        if (
          row.trackingReleasedAt === null &&
          (row.cleanup === "unconfirmed" ||
            row.status === "running" ||
            row.status === null)
        )
          await shellRecovery?.refresh(row.jobId);
    },
    store: shellJobStore,
    ownerId: options.subagentOwnerId,
    readProcessIdentity,
    terminationManagesObservation: true,
  });

  async function ensureRootSession(input: {
    readonly agentName: string;
    readonly id: string;
    readonly projectRoot: string;
    readonly title?: string;
  }): Promise<void> {
    if (sessionManager.ensureRoot) {
      await sessionManager.ensureRoot({
        agentName: input.agentName,
        id: input.id,
        workingDirectory: input.projectRoot,
        title: input.title,
      });
      return;
    }
    if (await sessionManager.get(input.id)) {
      return;
    }
    await sessionManager.create(input.projectRoot, {
      agentName: input.agentName,
      id: input.id,
      title: input.title,
    });
  }
  const reservedRunIds: string[] = [];
  const nextRunId =
    options.createRunId ??
    ((): string =>
      `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`);

  function reserveRunId(runId = nextRunId()): string {
    reservedRunIds.push(runId);
    return runId;
  }

  function takeRunId(runId: string | undefined): string {
    return runId ?? reservedRunIds.shift() ?? nextRunId();
  }

  function resolveConfigScopeForSession(
    sessionId: string,
  ): Promise<SessionConfigScope> {
    return resolveSessionConfigScope({
      instanceProjectDirectory:
        configProjectDirectory === null
          ? null
          : (options.workdir ?? configProjectDirectory),
      sessionId,
      lookupSession: (id) => sessionManager.get(id),
    });
  }

  async function resolvePromptViewScope(input: {
    readonly configScope?: SessionConfigScope;
    readonly runId?: string;
    readonly sessionId: string;
    readonly contextScopeId?: string;
  }): Promise<SessionConfigScope> {
    return pinnedScope(input) ?? resolveConfigScopeForSession(input.sessionId);
  }

  async function resolvePromptAgentName(input: {
    readonly agentName?: string;
    readonly configScope?: SessionConfigScope;
    readonly isSubagent: boolean;
    readonly sessionId: string;
  }): Promise<string> {
    if (input.agentName) {
      return input.agentName;
    }
    const manager = agentManagerFor(input.configScope);
    const sessionAgentName = (await sessionManager.get(input.sessionId))
      ?.agentName;
    if (
      sessionAgentName &&
      (input.isSubagent || manager.get(sessionAgentName))
    ) {
      return sessionAgentName;
    }
    return input.isSubagent ? "subagent" : manager.getDefault();
  }

  async function resolvePromptTools(input: {
    readonly hasExecutionTargets?: boolean;
    readonly agentName?: string;
    readonly configScope?: SessionConfigScope;
    readonly runId?: string;
    readonly contextScopeId?: string;
    readonly isSubagent: boolean;
    readonly sessionId: string;
  }): Promise<readonly ToolDefinition[]> {
    const viewScope = await resolvePromptViewScope(input);
    const mcpView = mcpViewFor(viewScope);
    await mcpView.ensureLoaded();
    const agentName = await resolvePromptAgentName({
      ...input,
      configScope: viewScope,
    });
    const tools = await toolScheduler.getAvailableTools({
      agentName,
      hasExecutionTargets: input.hasExecutionTargets,
      isSubagent: input.isSubagent,
      runId: input.runId,
      sessionId: input.sessionId,
      contextScopeId: input.contextScopeId,
      configScope: viewScope,
    });
    const scope = {
      contextScopeId: input.contextScopeId,
      sessionId: input.sessionId,
    };
    await mcpView.menu.ensureLoaded(scope);
    const loadedMcpTools = mcpView.menu.loadedNames(scope, tools);
    // Order is computed, never remembered: fixed tools in registration order
    // (mcp_resource / mcp_prompt are fixed even though their source is "mcp"),
    // then loaded MCP tools in first-loaded order from history.
    const staticTools = tools.filter(
      (tool) => !mcpView.toolsByName.has(tool.name),
    );
    const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
    const loadedDefinitions = [...loadedMcpTools].flatMap((toolName) => {
      const tool = toolsByName.get(toolName);
      return tool === undefined ? [] : [tool];
    });
    return [...staticTools, ...loadedDefinitions];
  }

  async function resolvePrimaryContextTools(input: {
    readonly operation: "inspect context usage" | "manually compact context";
    readonly sessionId: string;
    readonly configScope?: SessionConfigScope;
  }): Promise<{
    readonly agentName: string;
    readonly configScope: SessionConfigScope;
    readonly toolNames: readonly string[];
    readonly tools: ReturnType<typeof toModelTools>;
    readonly toolDefinitions: readonly ToolDefinition[];
  }> {
    const session = await sessionManager.get(input.sessionId);
    if (session?.isSubagent === true) {
      throw new Error(
        `Cannot ${input.operation} for subagent session: ${input.sessionId}`,
      );
    }
    const viewScope =
      input.configScope ??
      (await resolveConfigScopeForSession(input.sessionId));
    const manager = agentManagerFor(viewScope);
    const agentName =
      session?.agentName && manager.get(session.agentName)
        ? session.agentName
        : manager.getDefault();
    const definitions = await resolvePromptTools({
      hasExecutionTargets: session
        ? Boolean(await workspaces?.bindTargets(input.sessionId))
        : false,
      agentName,
      configScope: viewScope,
      isSubagent: false,
      sessionId: input.sessionId,
    });
    return {
      agentName,
      configScope: viewScope,
      toolNames: definitions.map((tool) => tool.name),
      tools: toModelTools(definitions),
      toolDefinitions: definitions,
    };
  }

  async function resolveMcpToolNames(input: {
    readonly agentName?: string;
    readonly configScope?: SessionConfigScope;
    readonly contextScopeId?: string;
    readonly isSubagent: boolean;
    readonly sessionId: string;
  }): Promise<readonly string[]> {
    const viewScope = await resolvePromptViewScope(input);
    const mcpView = mcpViewFor(viewScope);
    await mcpView.ensureLoaded();
    const agentName = await resolvePromptAgentName({
      ...input,
      configScope: viewScope,
    });
    const tools = await toolScheduler.getAvailableTools({
      agentName,
      isSubagent: input.isSubagent,
      sessionId: input.sessionId,
      contextScopeId: input.contextScopeId,
      configScope: viewScope,
    });
    const scope = {
      contextScopeId: input.contextScopeId,
      sessionId: input.sessionId,
    };
    await mcpView.menu.ensureLoaded(scope);
    const loadedMcpTools = mcpView.menu.loadedNames(scope, tools);
    return mcpView.menu
      .selectableNames(tools)
      .filter((toolName) => !loadedMcpTools.has(toolName));
  }

  function resolveSubagentTaskKind(
    agentName: string,
  ): "explore" | "research" | "generic" {
    return agentName === "explore" || agentName === "research"
      ? agentName
      : "generic";
  }

  const systemPromptProvider = createSystemPromptProvider({
    agentNameResolver(input) {
      return resolvePromptAgentName(input);
    },
    agentPromptResolver(agentName, input) {
      return agentManagerFor(input.configScope).get(agentName)?.prompt;
    },
    availableSubagentRolesProvider(input) {
      const manager = agentManagerFor(input.configScope);
      return SUBAGENT_ROLES.map((role) => {
        const agent = manager.get(role);
        return {
          default: role === DEFAULT_SUBAGENT_ROLE,
          description: agent?.description ?? `${role} subagent`,
          role,
        };
      });
    },
    taskKindResolver(input, agentName) {
      if (!input.isSubagent) {
        return "agent";
      }
      return resolveSubagentTaskKind(agentName);
    },
  });
  const emptySamples =
    options.reminderEmptySampleStore ?? new InMemoryReminderEmptySampleStore();
  const mediaRejections = createMediaRejectionStore();
  const contextManager =
    options.contextManager ??
    createContextManager({
      mediaRejections,
      resolveStorageOwnerId: async (id) => {
        const session = await sessionManager.get(id);
        return session
          ? resolveSessionOwnerId(session, (parent) =>
              sessionManager.get(parent),
            )
          : id;
      },
      collectReminders: createReminderCollector([
        createInstructionsReminderProvider({
          onSecurityFinding: (finding) =>
            options.onNotice?.(noticeFromPromptSecurityFinding(finding)),
          onWarning: (warning) =>
            options.onNotice?.(noticeFromInstructionWarning(warning)),
        }),
        createEnvironmentReminderProvider(workspaces?.forReminder),
        createModeReminderProvider(options.permissionState),
        createMcpCatalogReminderProvider(resolveMcpToolNames),
        createGoalReminderProvider((sessionId, runId) =>
          goalService.activeGoalForRun(sessionId, runId),
        ),
        createTodoReminderProvider(todoWorkScopes),
        createScratchManifestReminderProvider(emptySamples),
        createActiveWorkReminderProvider(
          emptySamples,
          subagentExecutionStore,
          shellJobRegistry,
        ),
        createSkillUsageReminderProvider({
          getSkill: (name, configScope) =>
            skillRegistryFor(configScope).get(name),
          canInvokeSkill: async (context) =>
            (await resolvePromptTools(context)).some(
              (tool) => tool.name === "skill" && tool.source === "skill",
            ),
        }),
        createRepeatToolReminderProvider(),
        ...(sessionDb ? [createRewindReminderProvider(sessionDb)] : []),
      ]),
      filterModelHistory: options.currentRunInputStore?.filterModelHistory.bind(
        options.currentRunInputStore,
      ),
      bus: options.bus,
      logger: options.logger,
      messageManager: options.messageManager,
      now: options.now,
      onWarning(message, error) {
        const detail =
          error instanceof Error ? `${message}: ${error.message}` : message;
        options.onNotice?.({
          key: `context:warning:${detail}`,
          level: "warning",
          message: detail,
          title: "Context warning",
        });
      },
      systemPromptProvider,
    });
  const lifecycle = new Lifecycle({
    mediaRejections,
    logger: options.logger,
    displayReasoning: options.displayReasoning,
    contextManager,
    messageManager: options.messageManager,
    resolveTools: async (input): Promise<ResolvedStepTools> => {
      const definitions = await resolvePromptTools({
        hasExecutionTargets: input.hasExecutionTargets,
        runId: input.runId,
        configScope: input.configScope,
        agentName: input.agentName,
        contextScopeId: input.contextScopeId,
        isSubagent: input.isSubagent ?? false,
        sessionId: input.sessionId,
      });
      return {
        definitions,
        requestTools: toModelTools(definitions),
      };
    },
    toolScheduler,
  });

  const runManager: RunManager = new RunManager({
    bindWorkspaces: workspaces?.bind,
    bindTargets: workspaces?.bindTargets,
    async restoreSkillTrust(environment, configScope) {
      const history = await options.messageManager.listBySession(
        environment.sessionId,
        { contextScopeId: environment.contextScopeId },
      );
      const viewScope =
        configScope ??
        (await resolveConfigScopeForSession(environment.sessionId));
      await trustLoadedSkills(
        inputStore
          ? await inputStore.filterModelHistory(history)
          : history.filter((message) => !message.info.runtimeInput),
        skillRegistryFor(viewScope),
        environment,
      );
    },
    async beforeFinalize(runId, outcome): Promise<void> {
      const run = await runLedger.get(runId);
      if (!run) throw new Error(`Missing execution record for ${runId}`);
      // Agents always run in the background (D54): a primary never waits for them.
      if (outcome.status !== "succeeded") {
        await repairInterruptedRunHistory(options.messageManager, {
          sessionId: run.sessionId,
          contextScopeId: run.contextScopeId,
          runId,
          reason: run.inputsCloseReason ?? outcome.error ?? outcome.status,
          now: options.now,
        });
      }
    },
    currentRunInputs: {
      async close(runId, reason): Promise<void> {
        shellJobRegistry.stopForeground(
          runId,
          reason === "user-stop" ? "user" : "owner-ended",
        );
        // Observe both operations immediately: lookup/cancellation can fail while
        // the already sealed input store is still persisting its closure.
        const results = await Promise.allSettled([
          (async (): Promise<void> => {
            await options.currentRunInputStore?.close(runId, reason);
          })(),
          (async (): Promise<void> => {
            const run = await runLedger.get(runId);
            if (run && (reason === "user-stop" || reason === "cancelled"))
              await subagentExecutionStore.stopWakeups(
                run.sessionId,
                runId,
                options.now?.() ?? Date.now(),
              );
          })(),
        ]);
        const errors = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason as unknown] : [],
        );
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1)
          throw new AggregateError(errors, "Run input closure failed");
      },
    },
    createCurrentRunInputPort: inputStore
      ? (identity) =>
          createRunInputCoordinator({
            runId: identity.runId,
            inputs: inputStore,
            sources: [
              {
                reconcile: () => Promise.resolve(),
                async confirmRequestSuccess(records) {
                  const ids = records
                    .filter((record) => record.source === "user-steer")
                    .map((record) => record.messageId);
                  if (ids.length)
                    await trustLoadedSkills(
                      await options.messageManager.listByIds(
                        identity.sessionId,
                        ids,
                      ),
                      skillRegistryFor(identity.configScope),
                      identity.environment,
                    );
                },
              },
              ...(continuation ? [continuation.createSource(identity)] : []),
              createBackgroundTaskInputSource({
                store: shellJobStore,
                inputs: inputStore,
                deliverySelection: async () => {
                  if (
                    identity.contextScopeId ||
                    (await runLedger.get(identity.runId))?.triggerSource ===
                      "user"
                  )
                    return {};
                  const snapshot = goalService.activeGoalForRun(
                    identity.sessionId,
                    identity.runId,
                  );
                  return {
                    deliveryGoalId: snapshot?.goalId ?? null,
                    includeLost: false,
                  };
                },
                identity: {
                  sessionId: identity.sessionId,
                  contextScopeId: identity.contextScopeId ?? null,
                  runId: identity.runId,
                },
              }),
            ],
          })
      : undefined,
    revokePermissionsForRun: (runId, reason): void => {
      options.permissionManager?.revokeByRun(runId, reason);
    },
    createRunId(): string {
      return reservedRunIds.shift() ?? nextRunId();
    },
    lifecycle,
    hookExecutor: options.hookExecutor,
    now: options.now,
    ...(options.onStepUsage === undefined
      ? {}
      : { onStepUsage: options.onStepUsage }),
    policy: DEFAULT_RUN_POLICY,
    runLedger,
    sandboxManager,
    streamBridge,
  });

  const runEventSource = createStreamBridgeRunEventSource(streamBridge);

  const agentInstanceFactory = createAgentInstanceFactory({
    deps: {
      messageManager: options.messageManager,
      runCoordinator: runManager,
      runEventSource,
      toolScheduler,
    },
  });
  const agentService = new AgentService({
    agentManager,
    getAgentManager: agentManagerFor,
    resolveConfigScope: resolveConfigScopeForSession,
    instanceFactory: agentInstanceFactory,
    sessionManager,
  });
  const pendingLifecycleCleanups = new Set<Promise<void>>();

  const trackLifecycleCleanup = (operation: Promise<void>): void => {
    const tracked = operation.catch((error: unknown) => {
      const message =
        error instanceof Error
          ? error.message
          : "Unknown session cleanup error";
      options.onNotice?.({
        key: `session:cleanup:${message}`,
        level: "warning",
        message: `Session cleanup failed: ${message}`,
        title: "Session cleanup warning",
      });
    });
    pendingLifecycleCleanups.add(tracked);
    void tracked.finally(() => {
      pendingLifecycleCleanups.delete(tracked);
    });
  };

  const cleanupClosedSubagentScope = async (input: {
    readonly contextScopeId: string;
    readonly runId?: string;
    readonly sessionId: string;
  }): Promise<import("../../shell-jobs/registry.js").ShellCleanupResult> => {
    if (input.runId !== undefined) {
      try {
        await runManager.waitForCompletion(input.runId);
      } catch (error) {
        if (!(error instanceof RunManagerNotFoundError)) {
          throw error;
        }
      }
    }
    const shellCleanup = await shellJobRegistry.cleanupScope(
      input.sessionId,
      input.contextScopeId,
    );
    const cleanup = combineCleanup([
      shellCleanup,
      input.runId
        ? toolScheduler.getRunCleanup(input.runId)
        : { confirmed: true },
    ]);
    const releaseScope = async (): Promise<void> => {
      await sandboxManager.destroyContext({
        contextScopeId: input.contextScopeId,
        sessionId: input.sessionId,
      });
      contextManager.disposeScope(input.sessionId, input.contextScopeId);
      globalMcpView.menu.disposeScope(input.sessionId, input.contextScopeId);
      if (projectMcpView !== globalMcpView) {
        projectMcpView.menu.disposeScope(input.sessionId, input.contextScopeId);
      }
      fileVersions.releaseScope(input);
      todoService.releaseScope(input.sessionId, input.contextScopeId);
    };
    if (!cleanup.confirmed)
      return { confirmed: false, settled: cleanup.settled?.then(releaseScope) };
    await releaseScope();
    return { confirmed: true };
  };

  const subagentHost: SessionSubagentHost = new SessionSubagentHost({
    onStateChanged: options.onSubagentStateChanged,
    ...messageChannel,
    readHistory: createSubagentMonitor({
      instances: subagentInstanceStore,
      executions: subagentExecutionStore,
      messages: options.messageManager,
      readExecutionInputs: messageChannel?.readExecutionInputs,
    }),
    async cleanupExecution({ execution }): Promise<RunCleanupSnapshot> {
      if (!execution.childRunId) return { confirmed: true };
      const shell =
        execution.childSessionId && execution.childScopeId
          ? await shellJobRegistry.cleanupScope(
              execution.childSessionId,
              execution.childScopeId,
            )
          : { confirmed: true };
      return combineCleanup([
        shell,
        toolScheduler.getRunCleanup(execution.childRunId),
      ]);
    },
    collectExecutionFacts: factsFor,
    isApprovalBlocked: async (
      executionId,
      parentSessionId,
    ): Promise<boolean> => {
      const execution = await subagentExecutionStore.get({
        executionId,
        parentSessionId,
      });
      return execution ? (await factsFor(execution)).approval.blocked : false;
    },
    subscribeExecution: (sessionId, runId, wake) =>
      subscribeApprovalExecutionChanges(options.bus, sessionId, runId, wake),
    executionStore: subagentExecutionStore,
    async resolveRequester(input) {
      const run = await runLedger.get(input.requesterRunId);
      const session = await sessionManager.get(input.parentSessionId);
      const directories = runManager.getActiveRunLocation({
        runId: input.requesterRunId,
        sessionId: input.parentSessionId,
        contextScopeId: input.parentContextScopeId,
      });
      if (
        !directories ||
        run?.sessionId !== input.parentSessionId ||
        run.contextScopeId !== input.parentContextScopeId ||
        !["pending", "running"].includes(run.status) ||
        !session ||
        session.isSubagent ||
        session.parentId !== undefined
      ) {
        throw new Error("Invalid or inactive primary subagent requester run");
      }
      return {
        directories,
        configScope:
          runManager.getRunConfigScope(input.requesterRunId) ??
          (await resolveConfigScopeForSession(run.sessionId)),
        rootRunId: run.runId,
        rootSessionId: run.sessionId,
        goalId:
          goalService.getTicketForRun(run.sessionId, run.runId)?.goalId ?? null,
      };
    },
    onFatal(error, rootRunId): void {
      runManager.fail(rootRunId, error);
      options.onNotice?.({
        key: `subagent:fatal:${rootRunId}`,
        level: "error",
        message: error.message,
        title: "Subagent result persistence failed",
      });
    },
    getParentReasoning: (
      sessionId,
      contextScopeId,
    ): ReasoningIntent | undefined =>
      runManager.getActiveReasoning(sessionId, contextScopeId),
    getParentRunModel: (
      sessionId,
      contextScopeId,
    ): RunModel | Promise<RunModel> =>
      runManager.getActiveRunModel(sessionId, contextScopeId) ??
      options.resolveRunModel({ sessionId }),
    resolveSubagentSetting: options.resolveSubagentSetting,
    agentManager,
    getAgentManager: agentManagerFor,
    createSubagentId: options.createSubagentId,
    createRunId: options.createRunId,
    instanceFactory: agentInstanceFactory,
    ownerId: options.subagentOwnerId,
    ownerPid: options.subagentOwnerPid,
    onClosed: cleanupClosedSubagentScope,
    sessionManager,
    store: subagentInstanceStore,
    now: options.now,
  });
  // Persistent recovery is gated per root session before execution admission.

  function resetRewoundSessionState(sessionId: string): void {
    contextManager.disposeSession(sessionId);
    globalMcpView.menu.disposeSession(sessionId);
    if (projectMcpView !== globalMcpView) {
      projectMcpView.menu.disposeSession(sessionId);
    }
    fileVersions.releaseSession(sessionId);
    todoService.release(sessionId);
    todoWorkScopes.release(sessionId);
  }

  const interruptRunTree = async (
    runId: string,
    reason?: string,
  ): Promise<void> =>
    runManager.withFinalizationWriteBudget(runId, async () => {
      // UI Stop is already bound to a concrete root identity. Seal its local
      // execution before any storage read can wait behind a busy database.
      shellJobRegistry.stopForeground(
        runId,
        reason === "user-stop" ? "user" : "owner-ended",
      );
      if (runManager.get(runId))
        runManager.cancel(runId, reason ?? "user-stop");
      const run = await runLedger.get(runId);
      if (run?.contextScopeId) {
        const execution = await subagentExecutionStore.getByChildRun({
          sessionId: run.sessionId,
          contextScopeId: run.contextScopeId,
          runId,
        });
        if (execution)
          await subagentHost.stop({
            parentSessionId: execution.parentSessionId,
            subagentId: execution.subagentId,
            expectedExecutionId: execution.executionId,
          });
      }
    });

  const unsubscribeCompaction =
    sessionDb &&
    options.bus.subscribe(
      ContextEvent.CompactionFinished,
      ({ sessionId, contextScopeId, status }) => {
        if (!contextScopeId && status === "compacted")
          trackLifecycleCleanup(
            cleanupFileHistory(sessionDb, sessionId, options.logger),
          );
      },
    );

  const unsubscribeSessionRemoved = options.bus.subscribe(
    SessionEvent.Removed,
    (payload) => {
      invalidateSessionTargets(payload.sessionId);
      trackLifecycleCleanup(resultArtifacts.deleteSession(payload.sessionId));
      resetRewoundSessionState(payload.sessionId);
      trackLifecycleCleanup(
        (async (): Promise<void> => {
          const activeRuns = runManager.list(payload.sessionId);
          for (const run of activeRuns) {
            runManager.cancel(run.runId, "session removed");
          }
          await Promise.all([
            subagentHost.interruptByParent(
              payload.sessionId,
              "parent session removed",
              { closeAdmission: true },
            ),
            ...activeRuns.map((run) => runManager.waitForCompletion(run.runId)),
          ]);
          const subagentRecords = await subagentInstanceStore.listByParent(
            payload.sessionId,
          );
          await Promise.all([
            shellJobRegistry.disposeSession(payload.sessionId),
            ...subagentRecords.map((record) =>
              shellJobRegistry.disposeScope(
                record.sessionId,
                record.contextScopeId,
              ),
            ),
          ]);
          fileVersions.releaseSession(payload.sessionId);
          for (const record of subagentRecords)
            fileVersions.releaseScope(record);
          await sandboxManager.destroySessionContexts(payload.sessionId);
        })(),
      );
    },
  );

  const goalService =
    options.goalService ??
    new GoalService({
      executionControl: options.goalExecutionControl,
      onChange: (event): void => {
        options.onGoalChange?.(event);
        if (event.change.kind === "progress") return;
        const status = event.snapshot?.status;
        options.onNotice?.({
          level: "info",
          message:
            event.change.kind === "completion"
              ? "Goal completed."
              : event.snapshot === null
                ? "Goal cleared."
                : `Goal ${status ?? "updated"}${event.snapshot.pauseReason ? `: ${event.snapshot.pauseReason}` : ""}`,
          source: "goals",
          title: "Goal",
        });
      },
      onError: ({ error, sessionId }): void => {
        options.onNotice?.({
          key: `goal:execution:${sessionId}:${formatUnknown(error)}`,
          level: "error",
          message: formatUnknown(error),
          source: "goals",
          title: "Goal execution control failed",
        });
      },
      persistence: goalPersistence,
    });

  for (const tool of createBuiltinTools({
    fileVersions,
    history: historyEnabled,
    autoBackground: shellConfig.autoBackground,
    defaultForegroundWaitMs: shellConfig.defaultForegroundWaitMs,
    goalBackend: goalService,
    searchProvider: {
      async loadConfig() {
        return toSearchProviderConfig(await getSearchConfig());
      },
    },
    subagentHost,
    shellJobRegistry,
    todoStore: todoService,
    todoToolOptions: {
      resolveWorkScopeId: (context) =>
        todoWorkScopes.resolve(context.sessionId),
    },
  })) {
    toolScheduler.register(tool);
  }
  toolScheduler.register(
    createSelectToolsTool(async (context) => {
      const viewScope = resolveViewScopeSync({
        runId: context.runId,
        sessionId: context.sessionId,
        contextScopeId: context.contextScopeId,
        configScope: context.configScope,
      });
      const mcpView = mcpViewFor(viewScope);
      await mcpView.ensureLoaded();
      return mcpView.menu;
    }),
  );
  const skillLogger = createSkillLogger(options.onNotice);
  const globalSkillRegistry: SkillRegistryPort =
    options.globalSkillRegistry ??
    (configProjectDirectory === null && options.skillRegistry
      ? options.skillRegistry
      : new SkillRegistry({
          loader: new SkillLoader({
            directories: await loadConfiguredSkillDirectories({
              onNotice: options.onNotice,
              projectDirectory: null,
            }),
            ...(skillLogger ? { logger: skillLogger } : {}),
          }),
        }));
  const projectSkillRegistry: SkillRegistryPort =
    configProjectDirectory === null
      ? globalSkillRegistry
      : (options.skillRegistry ??
        new SkillRegistry({
          loader: new SkillLoader({
            directories: await loadConfiguredSkillDirectories({
              onNotice: options.onNotice,
              projectDirectory: configProjectDirectory,
            }),
            ...(skillLogger ? { logger: skillLogger } : {}),
          }),
        }));
  const skillRegistryFor = (scope?: SessionConfigScope): SkillRegistryPort =>
    scope === "global" || configProjectDirectory === null
      ? globalSkillRegistry
      : projectSkillRegistry;
  const skillScopes: SessionConfigScope[] =
    globalSkillRegistry === projectSkillRegistry
      ? ["global"]
      : ["global", "project"];
  for (const scope of skillScopes) {
    const registry = skillRegistryFor(scope);
    const tools = {
      skill: await createSkillTool(registry),
      skillResource: createSkillResourceTool(registry),
      findSkills: createFindSkillsTool(registry, options.permissionState),
    };
    skillToolsByView[scope] = tools;
    if (globalSkillRegistry === projectSkillRegistry)
      skillToolsByView.project = tools;
  }

  const mcpViews =
    projectMcpView === globalMcpView
      ? [globalMcpView]
      : [globalMcpView, projectMcpView];
  if (!options.lazyMcpLoading) {
    await projectMcpView.refresh().catch((error: unknown) => {
      options.onNotice?.({
        key: `mcp:tool-refresh:${formatUnknown(error)}`,
        level: "warning",
        message: formatUnknown(error),
        title: "MCP tool refresh failed",
      });
    });
  }
  for (const view of mcpViews) {
    view.unsubscribe = view.manager.onChange?.(() => {
      return view.refresh().catch((error: unknown) => {
        options.onNotice?.({
          key: `mcp:tool-refresh:${formatUnknown(error)}`,
          level: "warning",
          message: formatUnknown(error),
          title: "MCP tool refresh failed",
        });
        throw error;
      });
    });
  }

  let admissionClosed = false;
  let disposal: Promise<CleanupResult> | undefined;
  const closeAdmission = (): void => {
    if (admissionClosed) return;
    admissionClosed = true;
    shellJobRegistry.closeAdmission();
    subagentHost.closeAdmission();
    toolScheduler.cancelAll();
  };

  return {
    listSubagentState: (parentSessionId) =>
      subagentHost.list({ parentSessionId }),
    stopSubagent: (input) => subagentHost.stop(input),
    getSubagentExecutionBudget: (executionId) =>
      subagentHost.getExecutionBudget(executionId),
    agentManager,
    getAgentManager: agentManagerFor,
    goals: goalService,
    todos: todoService,
    runLedger,
    runManager,
    streamBridge,
    toolScheduler,
    todoWorkScopes,

    reserveRunId,

    startSession(input: StartSessionParams): Promise<AgentSessionStartResult> {
      if (admissionClosed)
        return Promise.reject(new Error("Runtime is shutting down"));
      const runId = takeRunId(input.runId);
      const runtimeInput = input.runtimeInput;
      const inputStore = options.currentRunInputStore;
      if (runtimeInput && !inputStore)
        return Promise.reject(
          new Error("Runtime wake-up input store is unavailable"),
        );
      return agentService.startSession({
        ...input,
        ...(runtimeInput && inputStore
          ? {
              prompt: "",
              onInputReady: async (): Promise<void> => {
                await acceptRuntimeOpening({
                  store: inputStore,
                  runId,
                  sessionId: input.sessionId,
                  agentName: input.agentName,
                  opening: runtimeInput,
                  now: options.now?.() ?? Date.now(),
                });
                await input.onInputReady?.();
              },
            }
          : {}),
        environment:
          input.environment ??
          createHostLocalEnvironment(input.workdir ?? input.projectRoot),
        runId,
      });
    },

    async rewindFileAccess(
      sessionId,
      workdir,
      file,
    ): Promise<"inside" | "outside" | "denied"> {
      const roots = workspaces
        ? await workspaces.forRewind(sessionId)
        : [await verifyWorkdir(workdir, localPathQueries)];
      const outside = !roots.some((root) => containsOrEqualPath(root, file));
      return restoreAccess(options.permissionState, sessionId, file, outside, {
        ...createHostLocalEnvironment(workdir),
        // Match RunManager's scratch grant without reauthorizing a removed root.
        workspaces: outside
          ? await workspaces?.bind(
              sessionId,
              roots.includes(workdir) ? workdir : undefined,
            )
          : undefined,
      });
    },
    setSessionWorkdir(sessionId, workdir): Promise<void> {
      return sandboxManager.setSessionWorkdir(sessionId, workdir);
    },

    async ensureSessionRecord(input): Promise<void> {
      await ensureRootSession({
        agentName: input.agentName,
        id: input.id,
        projectRoot: input.projectRoot,
        title: input.title,
      });
    },

    async compactSession(input): Promise<CompactResult> {
      return runManager.withIdleSession(input, async () => {
        input.signal?.throwIfAborted();
        const runModel = await options.resolveRunModel({
          sessionId: input.sessionId,
        });
        const reasoning =
          runManager.getActiveReasoning(input.sessionId) ??
          mergeReasoningIntent(
            runModel.client.config.reasoning,
            input.reasoning,
          );
        const resolved = await resolvePrimaryContextTools({
          operation: "manually compact context",
          sessionId: input.sessionId,
        });
        const result = await contextManager.compact(input.sessionId, {
          runModel,
          signal: input.signal,
          requestSettings: resolvePreparedRequestSettings(runModel.client, {
            reasoning,
          }),
          modelOrigin: {
            provider: runModel.client.config.provider,
            model: runModel.client.config.model,
            protocol: runModel.client.config.interfaceProvider,
            endpoint: runModel.client.config.baseUrl,
          },
          reasoning,
          agentName: resolved.agentName,
          directory: input.workdir ?? input.projectRoot,
          projectRoot: input.projectRoot,
          configScope: resolved.configScope,
          force: input.force ?? true,
          instructions: input.instructions,
          isSubagent: false,
          modelId: runModel.client.config.model,
          toolNames: resolved.toolNames,
          tools: resolved.tools,
        });
        const notice = noticeFromCompactResult(input.sessionId, result);
        if (notice) {
          options.onNotice?.(notice);
        }
        return result;
      });
    },

    async getContextUsage(
      input,
    ): Promise<
      ContextUsage & { readonly composition?: ContextOccupancyComposition }
    > {
      const runModel =
        input.runModel ??
        (await options.resolveRunModel({
          sessionId: input.sessionId,
        }));
      const resolved = await resolvePrimaryContextTools({
        operation: "inspect context usage",
        sessionId: input.sessionId,
      });
      const assembled = await contextManager.assemble(
        input.sessionId,
        input.workdir ?? input.projectRoot,
        {
          projectRoot: input.projectRoot,
          configScope: resolved.configScope,
          runModel,
          modelOrigin: {
            provider: runModel.client.config.provider,
            model: runModel.client.config.model,
            protocol: runModel.client.config.interfaceProvider,
            endpoint: runModel.client.config.baseUrl,
          },
          agentName: resolved.agentName,
          isSubagent: false,
          toolNames: resolved.toolNames,
        },
      );
      return contextManager.getUsage({
        requestSettings: resolvePreparedRequestSettings(runModel.client, {
          reasoning: input.reasoning,
        }),
        runModel,
        context: assembled,
        modelId: runModel.client.config.model,
        tools: resolved.tools,
        toolDefinitions: resolved.toolDefinitions,
      });
    },

    async listMcpServerSummaries(
      input = {},
    ): Promise<readonly CommandMcpServerSummary[]> {
      const mcpView = mcpViewFor(input.configScope ?? defaultViewScope);
      const statuses = await mcpView.manager.getStatus?.();
      if (!statuses) {
        return [];
      }
      const configs = (await mcpView.manager.getServerDetails?.())?.map(
        (server) => server.config,
      );
      return Object.entries(statuses)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, status]) =>
          mcpStatusToSummary(name, status, configs ?? []),
        );
    },

    async listToolSummaries(
      input = {},
    ): Promise<readonly CommandToolSummary[]> {
      const viewScope =
        input.configScope ??
        (input.sessionId
          ? await resolveConfigScopeForSession(input.sessionId)
          : defaultViewScope);
      await mcpViewFor(viewScope).ensureLoaded();
      return (
        await toolScheduler.getAvailableTools({
          agentName: input.agentName,
          sessionId: input.sessionId,
          configScope: viewScope,
        })
      ).map((tool) => ({
        category: tool.category,
        description: tool.description,
        name: tool.name,
        source: tool.source,
      }));
    },

    interruptRunTree,

    async interruptSubagentsByRootRun(rootRunId, reason): Promise<void> {
      await subagentHost.interruptByRootRun(rootRunId, reason);
    },

    resetRewoundSessionState,

    async preflightShellRuns(runIds): Promise<readonly string[]> {
      const ids = new Set(runIds);
      for (const rootRunId of runIds)
        for (const execution of await subagentExecutionStore.listByRootRun(
          rootRunId,
        ))
          if (execution.childRunId) ids.add(execution.childRunId);
      const rows = [...ids].flatMap((id) => shellJobStore.listByRootRun(id));
      for (const row of rows)
        if (isShellJobUnsettled(row))
          await shellRecovery?.assertCanManage(row.jobId);
      return [...ids];
    },
    markRewoundShellRuns(runIds): void {
      for (const id of runIds)
        shellJobRegistry.markRootRunStopped(id, "rewound");
    },

    async stopRewoundRunWork(rootRunId): Promise<void> {
      const executions = await subagentExecutionStore.listByRootRun(rootRunId);
      const ids = [
        rootRunId,
        ...executions.flatMap((execution) =>
          execution.childRunId ? [execution.childRunId] : [],
        ),
      ];
      const rows = ids
        .flatMap((id) => shellJobStore.listByRootRun(id))
        .filter(
          (row) => row.trackingReleasedAt === null && row.settledAt === null,
        );
      for (const row of rows) await shellRecovery?.assertCanManage(row.jobId);
      for (const id of ids) {
        const cleanup = await shellJobRegistry.stopByRootRun(id, "rewound");
        if (
          !cleanup.confirmed &&
          (!cleanup.settled ||
            !(await waitForCleanup(
              cleanup.settled,
              undefined,
              cleanup.cancelWait,
            )))
        )
          throw Object.assign(new Error("Shell cleanup is unconfirmed"), {
            code: "SHELL_JOB_CLEANUP_UNCONFIRMED",
          });
      }
      for (const row of rows) await shellRecovery?.recover(row.jobId);
      if (
        rows.some((row) => {
          const current = shellJobStore.get(row.jobId);
          return (
            current?.trackingReleasedAt === null && current.settledAt === null
          );
        })
      )
        throw Object.assign(new Error("Shell cleanup is unconfirmed"), {
          code: "SHELL_JOB_CLEANUP_UNCONFIRMED",
        });
      await subagentHost.stopRewoundRoot(rootRunId);
    },

    shellJobCurrent: (row) =>
      shellJobRegistry.getCurrentRecord(
        row.jobId,
        row.sessionId,
        row.contextScopeId ?? undefined,
      ),
    refreshShellRoot: (rootSessionId) =>
      shellJobRegistry.refreshRoot(rootSessionId),
    async shellJobManagement(row) {
      const peer = shellJobRegistry.livePeer(row);
      let manageable = !!peer;
      try {
        if (!peer && shellRecovery) {
          await shellRecovery.assertCanManage(row.jobId);
          manageable = true;
        }
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            "code" in error &&
            error.code === "SHELL_JOB_OTHER_BACKEND"
          )
        )
          throw error;
        // Foreign or unverifiable owner remains read-only.
      }
      return {
        managedByCurrentBackend:
          !!peer || row.ownerId === options.subagentOwnerId,
        canStop:
          manageable &&
          row.cleanup !== "confirmed" &&
          row.trackingReleasedAt === null,
      };
    },
    async stopShellJob(rootSessionId, jobId, beforeAccept) {
      const row = shellJobStore.get(jobId);
      if (row?.rootSessionId !== rootSessionId)
        throw Object.assign(new Error("Shell job not found in session tree"), {
          code: "SHELL_JOB_NOT_FOUND",
        });
      return shellJobRegistry.stopForUser(
        jobId,
        row.sessionId,
        row.contextScopeId ?? undefined,
        beforeAccept,
      );
    },
    async abandonShellJob(rootSessionId, jobId, confirm, beforeAccept) {
      const row = shellJobStore.get(jobId);
      if (row?.rootSessionId !== rootSessionId || !shellRecovery)
        throw Object.assign(new Error("Shell job not found in session tree"), {
          code: "SHELL_JOB_NOT_FOUND",
        });
      return shellRecovery.abandon(jobId, confirm, beforeAccept);
    },

    async preflightShellSessions(sessionIds): Promise<void> {
      const ids = new Set(sessionIds);
      for (const row of shellJobStore.listUnsettled()) {
        if (ids.has(row.sessionId))
          await shellRecovery?.assertCanManage(row.jobId);
      }
    },
    async stopShellSessions(sessionIds): Promise<void> {
      const ids = new Set(sessionIds);
      const rows = shellJobStore
        .listUnsettled()
        .filter((row) => ids.has(row.sessionId));
      for (const row of rows) await shellRecovery?.assertCanManage(row.jobId);
      for (const row of rows) await shellRecovery?.recover(row.jobId);
      for (const id of sessionIds) {
        const cleanup = await shellJobRegistry.cleanupSession(id);
        if (
          !cleanup.confirmed &&
          (!cleanup.settled ||
            !(await waitForCleanup(
              cleanup.settled,
              undefined,
              cleanup.cancelWait,
            )))
        )
          throw Object.assign(
            new Error("Shell resource cleanup is unconfirmed"),
            { code: "SHELL_JOB_CLEANUP_UNCONFIRMED" },
          );
      }
      if (shellJobStore.listUnsettled().some((row) => ids.has(row.sessionId)))
        throw Object.assign(
          new Error("Shell resource cleanup is unconfirmed"),
          { code: "SHELL_JOB_CLEANUP_UNCONFIRMED" },
        );
    },

    getExitWork(): RuntimeExitWork {
      const { strayCleanup, subagents } = subagentHost.getExitWork();
      return {
        runs: runManager.unsettledRuns(
          (runId) => toolScheduler.getRunCleanup(runId).cleaning === true,
        ),
        shellJobs: shellJobRegistry.getExitJobs(),
        subagents,
        strayCleanup: strayCleanup || pendingLifecycleCleanups.size > 0,
      };
    },
    getActivityReasons(): readonly string[] {
      return [
        ...(runManager.hasPendingCleanup()
          ? ["run cleanup"]
          : runManager.hasActiveWork()
            ? ["active runs"]
            : []),
        ...(subagentHost.hasPendingCleanup()
          ? ["subagent cleanup"]
          : subagentHost.hasActiveWork()
            ? ["background subagents"]
            : []),
        ...(toolScheduler.getPendingCalls().length > 0 ? ["active tools"] : []),
        ...(toolScheduler.getRunCleanup().cleaning ? ["tool cleanup"] : []),
        ...(shellJobRegistry.hasPendingCleanup() ? ["shell cleanup"] : []),
        ...(pendingLifecycleCleanups.size ? ["session cleanup"] : []),
        ...(shellJobRegistry.hasBackgroundWork()
          ? ["background shell jobs"]
          : []),
      ];
    },
    closeAdmission,
    dispose(
      shutdown: ShutdownOptions = createShutdownOptions(),
    ): Promise<CleanupResult> {
      closeAdmission();
      if (disposal) return disposal;
      unsubscribeSessionRemoved();
      unsubscribeCompaction?.();
      for (const view of mcpViews) {
        view.unsubscribe?.();
      }
      permissionSource.dispose();
      todoService.dispose();
      todoWorkScopes.dispose();
      disposal = collectCleanup(shutdown, {
        shell: () => shellJobRegistry.dispose(),
        subagents: () => subagentHost.dispose(),
        runs: () => runManager.cancelAll("service-shutdown"),
        tools: async () => {
          await toolScheduler.getRunCleanup().settled;
        },
        lifecycle: async () => {
          while (pendingLifecycleCleanups.size > 0)
            await Promise.all([...pendingLifecycleCleanups]);
        },
        sandbox: () => sandboxManager.dispose(),
      });
      return disposal;
    },
  };
}

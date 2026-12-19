import type {
  UiCommandCompletion,
  UiPromptReceipt,
  UiCommandAction,
  UiCommandCatalog,
  UiCommandError,
  UiCommandInvocation,
  UiCommandOutput,
  UiCommandSpec,
  UiCommandSurface,
  UiCompactSessionResult,
  UiConnectModelInput,
  UiConnectModelResult,
  UiContextWindowUsage,
  UiInteractionResponse,
  UiPromptCacheUsage,
  UiSetSearchApiKeyInput,
  UiSetSearchApiKeyResult,
  UiSnapshot,
  UiSettingsSubagentModel,
} from "ohbaby-sdk";
import type { BusInstance } from "../bus/index.js";
import type { GoalBudgetLimits, GoalSnapshot } from "../goals/index.js";
import type {
  InteractionBroker,
  InteractionRequestContext,
  InteractionRequestInput,
} from "../runtime/interaction-broker/index.js";
import type { InterfaceProviderKind } from "ohbaby-llm";

export interface CommandToolSummary {
  readonly name: string;
  readonly description: string;
  readonly category?: string;
  readonly source?: string;
}

export type CommandSkillScope = "user" | "project";

export interface CommandSkillSummary {
  readonly name: string;
  readonly description: string;
  readonly scope: CommandSkillScope;
  readonly source?: string;
}

export type CommandMcpServerStatus =
  | "connected"
  | "failed"
  | "disconnected"
  | "disabled";

export interface CommandMcpServerSummary {
  readonly name: string;
  readonly status: CommandMcpServerStatus;
  readonly error?: string;
  readonly toolCount?: number;
}

export interface CommandModelSummary {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly model?: string;
  readonly interfaceProvider?: InterfaceProviderKind;
  readonly baseUrl?: string;
  readonly apiKeyEnv?: string;
  /** The entry this session's next turn uses. */
  readonly active?: boolean;
  /** The entry new chats, and chats that never picked one, use. */
  readonly default?: boolean;
  readonly subagent?: boolean;
}

export interface CommandSessionSummary {
  readonly id: string;
  readonly title: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly created?: boolean;
}

export interface CommandToolProvider {
  listTools(
    sessionId?: string,
  ): Promise<readonly CommandToolSummary[]> | readonly CommandToolSummary[];
}

export interface CommandMcpProvider {
  listServers(
    sessionId?: string,
  ):
    | Promise<readonly CommandMcpServerSummary[]>
    | readonly CommandMcpServerSummary[];
}

export interface CommandModelList {
  /** Selectable entries only. The selected subagent entry can need setup. */
  readonly models: readonly CommandModelSummary[];
  readonly subagent: UiSettingsSubagentModel | null;
}

export interface CommandModelProvider {
  listModels(
    sessionId?: string,
  ): Promise<readonly CommandModelSummary[]> | readonly CommandModelSummary[];
  listModelsWithSubagent?(
    sessionId?: string,
  ): Promise<CommandModelList> | CommandModelList;
  currentModel(
    sessionId?: string,
  ): Promise<CommandModelSummary | null> | CommandModelSummary | null;
}

export interface CommandSessionProvider {
  listSessions():
    | Promise<readonly CommandSessionSummary[]>
    | readonly CommandSessionSummary[];
  createSession?(options?: {
    readonly reuseInactiveEmptySessions?: boolean;
  }): Promise<CommandSessionSummary> | CommandSessionSummary;
  selectSession?(sessionId: string): Promise<void> | void;
}

export interface CommandCompactProvider {
  compactSession(input: {
    readonly instructions?: string;
    readonly sessionId?: string;
    readonly force?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<UiCompactSessionResult> | UiCompactSessionResult;
}

export interface CommandSkillProvider {
  listUserInvocable(
    sessionId?: string | null,
  ): Promise<readonly CommandSkillSummary[]> | readonly CommandSkillSummary[];
  validateUserInvocable(name: string, sessionId?: string): Promise<void> | void;
}

export type CommandPermissionState = NonNullable<UiSnapshot["permission"]>;

export interface CommandPermissionProvider {
  getState(sessionId?: string): CommandPermissionState;
  toggleMode(
    sessionId?: string,
  ): Promise<CommandPermissionState["mode"]> | CommandPermissionState["mode"];
  setLevel(
    level: CommandPermissionState["level"],
    sessionId?: string,
  ): Promise<void> | void;
}

export interface CommandRunContext {
  readonly commandRunId: string;
  readonly clientInvocationId: string;
  readonly sessionId?: string;
  readonly surface: UiCommandSurface;
  readonly signal?: AbortSignal;
  emitOutput(output: UiCommandOutput): void;
  emitAction(action: UiCommandAction): void;
  fail(error: UiCommandError): void;
  requestInteraction(
    request: InteractionRequestInput,
  ): Promise<UiInteractionResponse>;
}

export interface CommandHandler {
  readonly id: string;
  execute(
    invocation: UiCommandInvocation,
    context: CommandRunContext,
  ): Promise<void> | void;
}

/** `/goal` 命令的后端：由适配层桥接到 GoalService。 */
export interface CommandGoalBackend {
  readonly create: (
    sessionId: string,
    input: {
      readonly objective: string;
    },
  ) => Promise<GoalSnapshot>;
  readonly status: (sessionId: string) => Promise<GoalSnapshot | null>;
  readonly pause: (sessionId: string) => Promise<GoalSnapshot>;
  readonly resume: (
    sessionId: string,
    limits?: GoalBudgetLimits,
  ) => Promise<GoalSnapshot>;
  readonly cancel: (sessionId: string) => Promise<void>;
  readonly replace: (
    sessionId: string,
    objective: string,
  ) => Promise<GoalSnapshot>;
  readonly resolveSessionId: (explicit?: string) => Promise<string | undefined>;
}

export interface CommandServiceOptions {
  readonly bus: BusInstance;
  readonly interactionBroker?: Pick<InteractionBroker, "request"> &
    Partial<Pick<InteractionBroker, "abortByCommandRun">>;
  readonly tools?: CommandToolProvider;
  readonly models?: CommandModelProvider;
  readonly sessions?: CommandSessionProvider;
  readonly compact?: CommandCompactProvider;
  readonly skills?: CommandSkillProvider;
  readonly mcps?: CommandMcpProvider;
  readonly permission?: CommandPermissionProvider;
  readonly submitPromptAccepted?: (
    text: string,
    options?: {
      readonly sessionId?: string;
      readonly initialWorkspaces?: import("ohbaby-sdk").UiWorkspaceSelection;
      readonly initialPermission?: import("ohbaby-sdk").SubmitPromptOptions["initialPermission"];
      readonly namingSource?: import("ohbaby-sdk").UiPromptNamingSource;
      readonly clientRequestId?: string;
    },
  ) => Promise<UiPromptReceipt> | UiPromptReceipt;
  readonly connectModel?: (
    input: UiConnectModelInput,
  ) => Promise<UiConnectModelResult> | UiConnectModelResult;
  readonly setSearchApiKey?: (
    input: UiSetSearchApiKeyInput,
  ) => Promise<UiSetSearchApiKeyResult> | UiSetSearchApiKeyResult;
  readonly exit?: () => Promise<void> | void;
  readonly getStatus?: () => string;
  readonly getContextWindowUsage?: (input: {
    readonly sessionId: string;
  }) => Promise<UiContextWindowUsage | null> | UiContextWindowUsage | null;
  readonly getPromptCacheUsage?: (input: {
    readonly sessionId: string;
  }) => Promise<UiPromptCacheUsage | null> | UiPromptCacheUsage | null;
  readonly getProjectRoot?: () => Promise<string> | string;
  readonly getDiagnosticsFilePath?: () => string;
  readonly createCommandRunId?: () => string;
  readonly now?: () => number;
  readonly extraCommands?: readonly UiCommandSpec[];
  readonly extraHandlers?: readonly CommandHandler[];
  readonly goals?: CommandGoalBackend;
}

export interface CommandService {
  listCommands(query: {
    readonly sessionId?: string | null;
    readonly surface?: UiCommandSurface;
  }): Promise<UiCommandCatalog>;
  executeCommand(
    invocation: UiCommandInvocation,
    options?: { readonly signal?: AbortSignal },
  ): Promise<UiCommandCompletion>;
  abortCommandRun(commandRunId: string, reason?: string): number;
}

export type CommandInteractionRequest = InteractionRequestInput;
export type CommandInteractionContext = InteractionRequestContext;

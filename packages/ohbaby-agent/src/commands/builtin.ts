import type {
  UiCommandAction,
  UiCommandCatalog,
  UiCommandError,
  UiCommandInvocation,
  UiCommandOutput,
  UiCommandSpec,
  UiCommandSurface,
  UiContextWindowUsage,
  UiPromptCacheUsage,
} from "ohbaby-sdk";
import type {
  CommandHandler,
  CommandMcpServerSummary,
  CommandModelList,
  CommandModelSummary,
  CommandPermissionState,
  CommandRunContext,
  CommandServiceOptions,
  CommandSessionSummary,
  CommandSkillSummary,
} from "./types.js";
import {
  sanitizeCommandMcpServerSummary,
  sanitizeCommandSkillSummary,
} from "./normalize.js";
import { handleConnect } from "./connect.js";
import { handleConnectSearch } from "./connect-search.js";
import { createGoalCommandHandler } from "./goal.js";

interface BuiltinHandlerHelpers {
  listCommands?(query: {
    readonly surface?: UiCommandSurface;
    readonly sessionId?: string;
  }): Promise<UiCommandCatalog> | UiCommandCatalog;
  listSlashInvocableSkills?(
    sessionId?: string,
  ): Promise<readonly CommandSkillSummary[]> | readonly CommandSkillSummary[];
}

const HELP_COMMAND_ORDER = [
  "status",
  "models",
  "connect",
  "effort",
  "connect-search",
  "sessions",
  "new",
  "compact",
  "export",
  "btw",
  "fork",
  "rewind",
  "bg",
  "goal",
  "permission",
  "mcps",
  "skills",
  "help",
  "exit",
] as const;

async function listModels(
  options: CommandServiceOptions,
  sessionId?: string,
): Promise<CommandModelList> {
  const result = await options.models?.listModelsWithSubagent?.(sessionId);
  const models =
    result?.models ?? (await options.models?.listModels(sessionId)) ?? [];
  const subagent = result?.subagent;
  const reasoning = subagent?.reasoning;
  return {
    models: models
      .map(sanitizeModelSummary)
      .filter((model): model is CommandModelSummary => model !== null),
    subagent: subagent
      ? {
          id: subagent.id,
          provider: subagent.provider,
          model: subagent.model,
          ...(subagent.label === undefined ? {} : { label: subagent.label }),
          configurationComplete: subagent.configurationComplete,
          ...(reasoning === undefined
            ? {}
            : {
                reasoning: {
                  ...(reasoning.enabled === undefined
                    ? {}
                    : { enabled: reasoning.enabled }),
                  ...(reasoning.effort === undefined
                    ? {}
                    : { effort: reasoning.effort }),
                },
              }),
        }
      : null,
  };
}

async function currentModel(
  options: CommandServiceOptions,
  sessionId?: string,
): Promise<CommandModelSummary | null> {
  return sanitizeModelSummary(
    (await options.models?.currentModel(sessionId)) ?? null,
  );
}

async function listSessions(
  options: CommandServiceOptions,
): Promise<readonly CommandSessionSummary[]> {
  return options.sessions?.listSessions() ?? [];
}

async function listMcpServers(
  options: CommandServiceOptions,
  sessionId?: string,
): Promise<readonly CommandMcpServerSummary[]> {
  try {
    const servers = await (options.mcps?.listServers(sessionId) ?? []);
    return servers
      .map(sanitizeCommandMcpServerSummary)
      .filter((server): server is CommandMcpServerSummary => server !== null);
  } catch {
    return [];
  }
}

async function listSkills(
  options: CommandServiceOptions,
  sessionId?: string,
): Promise<readonly CommandSkillSummary[]> {
  try {
    const skills = await (options.skills?.listUserInvocable(sessionId) ?? []);
    return skills
      .map(sanitizeCommandSkillSummary)
      .filter((skill): skill is CommandSkillSummary => skill !== null);
  } catch {
    return [];
  }
}

const DEFAULT_PERMISSION_STATE: CommandPermissionState = {
  level: "default",
  mode: "auto",
  sessionRules: [],
};

function dataOutput(
  subject: string,
  data: Record<string, unknown>,
): UiCommandOutput {
  return { kind: "data", subject, data };
}

function action(kind: string, data?: Record<string, unknown>): UiCommandAction {
  return data ? { kind, data } : { kind };
}

function sanitizeModelSummary(
  model: CommandModelSummary | null,
): CommandModelSummary | null {
  if (!model) {
    return null;
  }

  return {
    id: model.id,
    label: model.label,
    provider: model.provider,
    ...(model.model === undefined ? {} : { model: model.model }),
    ...(model.interfaceProvider === undefined
      ? {}
      : { interfaceProvider: model.interfaceProvider }),
    ...(model.baseUrl === undefined ? {} : { baseUrl: model.baseUrl }),
    ...(model.apiKeyEnv === undefined ? {} : { apiKeyEnv: model.apiKeyEnv }),
    ...(model.active === undefined ? {} : { active: model.active }),
    ...(model.default === undefined ? {} : { default: model.default }),
    ...(model.subagent === undefined ? {} : { subagent: model.subagent }),
  };
}

function countTools(tools: readonly { readonly source?: string }[]): {
  readonly builtin: number;
  readonly module: number;
  readonly skill: number;
  readonly mcp: number;
} {
  const counts = {
    builtin: 0,
    mcp: 0,
    module: 0,
    skill: 0,
  };
  for (const tool of tools) {
    switch (tool.source) {
      case "builtin":
        counts.builtin += 1;
        break;
      case "module":
        counts.module += 1;
        break;
      case "skill":
        counts.skill += 1;
        break;
      case "mcp":
        counts.mcp += 1;
        break;
    }
  }
  return counts;
}

function selectHelpCommands(
  commands: readonly UiCommandSpec[],
): readonly UiCommandSpec[] {
  const byId = new Map(commands.map((command) => [command.id, command]));
  return HELP_COMMAND_ORDER.map((id) => byId.get(id)).filter(
    (command): command is UiCommandSpec => command !== undefined,
  );
}

function summarizeMcpServers(servers: readonly CommandMcpServerSummary[]): {
  readonly total: number;
  readonly connected: number;
  readonly failed: number;
  readonly disabled: number;
  readonly disconnected: number;
} {
  const summary = {
    connected: 0,
    disabled: 0,
    disconnected: 0,
    failed: 0,
    total: servers.length,
  };
  for (const server of servers) {
    summary[server.status] += 1;
  }
  return summary;
}

function currentPermissionState(
  options: CommandServiceOptions,
  sessionId?: string,
): CommandPermissionState {
  return options.permission?.getState(sessionId) ?? DEFAULT_PERMISSION_STATE;
}

async function getStatusContextWindowUsage(
  options: CommandServiceOptions,
  sessionId: string | undefined,
): Promise<UiContextWindowUsage | null> {
  if (!sessionId || !options.getContextWindowUsage) {
    return null;
  }
  try {
    return await options.getContextWindowUsage({ sessionId });
  } catch {
    return null;
  }
}

async function getStatusPromptCacheUsage(
  options: CommandServiceOptions,
  sessionId: string | undefined,
): Promise<UiPromptCacheUsage | null> {
  if (!sessionId || !options.getPromptCacheUsage) {
    return null;
  }
  try {
    return await options.getPromptCacheUsage({ sessionId });
  } catch {
    return null;
  }
}

async function handleStatus(
  options: CommandServiceOptions,
  invocation: UiCommandInvocation,
  context: CommandRunContext,
): Promise<void> {
  const permission = invocation.sessionId
    ? currentPermissionState(options, invocation.sessionId)
    : { ...currentPermissionState(options), ...invocation.initialPermission };
  const [
    models,
    model,
    tools,
    skills,
    mcpServers,
    contextWindow,
    promptCacheUsage,
    projectRoot,
  ] = await Promise.all([
    listModels(options, invocation.sessionId),
    currentModel(options, invocation.sessionId),
    options.tools?.listTools(invocation.sessionId) ?? [],
    listSkills(options, invocation.sessionId),
    listMcpServers(options, invocation.sessionId),
    getStatusContextWindowUsage(options, invocation.sessionId),
    getStatusPromptCacheUsage(options, invocation.sessionId),
    options.getProjectRoot?.() ?? null,
  ]);
  context.emitOutput(
    dataOutput("status", {
      contextWindow,
      diagnosticsFilePath: options.getDiagnosticsFilePath?.() ?? null,
      mcps: summarizeMcpServers(mcpServers),
      model,
      models: models.models,
      executionMode: permission.mode,
      permissionLevel: permission.level,
      promptCacheUsage,
      projectRoot,
      sessionId: invocation.sessionId ?? null,
      skillsCount: skills.length,
      status: options.getStatus?.() ?? "idle",
      tools: countTools(tools),
    }),
  );
}

async function handleHelp(
  helpers: BuiltinHandlerHelpers,
  context: CommandRunContext,
): Promise<void> {
  const catalog = await helpers.listCommands?.({
    surface: context.surface,
    sessionId: context.sessionId,
  });
  const commands = selectHelpCommands(catalog?.commands ?? []);
  context.emitOutput(
    dataOutput("help", {
      commands,
    }),
  );
}

async function handleMcps(
  options: CommandServiceOptions,
  context: CommandRunContext,
  sessionId?: string,
): Promise<void> {
  context.emitOutput(
    dataOutput("mcps", {
      servers: await listMcpServers(options, sessionId),
    }),
  );
}

async function handleSkills(
  helpers: BuiltinHandlerHelpers,
  context: CommandRunContext,
  sessionId?: string,
): Promise<void> {
  const skills = await (helpers.listSlashInvocableSkills?.(sessionId) ?? []);
  context.emitOutput(
    dataOutput("skills", {
      skills: skills.map((skill) => ({
        commandId: `skill.${skill.name}`,
        description: skill.description,
        name: skill.name,
        path: [skill.name],
        scope: skill.scope,
        ...(skill.source === undefined ? {} : { source: skill.source }),
      })),
    }),
  );
}

async function handleModels(
  options: CommandServiceOptions,
  context: CommandRunContext,
  sessionId?: string,
): Promise<void> {
  context.emitOutput(
    dataOutput("models.current", {
      current: await currentModel(options, sessionId),
      ...(await listModels(options, sessionId)),
    }),
  );
}

async function handleSessionParent(
  options: CommandServiceOptions,
  context: CommandRunContext,
): Promise<void> {
  const sessions = await listSessions(options);
  if (context.surface !== "tui") {
    context.emitOutput(dataOutput("session.list", { sessions }));
    return;
  }

  const response = await context.requestInteraction({
    kind: "select-one",
    options: sessions.map((session) => ({
      id: session.id,
      label: session.title,
      metadata: {
        ...(session.createdAt === undefined
          ? {}
          : { createdAt: session.createdAt }),
        ...(session.updatedAt === undefined
          ? {}
          : { updatedAt: session.updatedAt }),
      },
    })),
    prompt: "Select session",
    subject: "session",
  });
  if (response.kind === "cancelled") {
    return;
  }
  if (!response.choiceId) {
    context.fail({
      code: "INVALID_INTERACTION_RESPONSE",
      message: "Session selection did not include a choice",
      recoverable: true,
    });
    return;
  }
  if (!sessions.some((session) => session.id === response.choiceId)) {
    context.fail({
      code: "INVALID_INTERACTION_RESPONSE",
      message: `Unknown session selection: ${response.choiceId}`,
      recoverable: true,
    });
    return;
  }

  await options.sessions?.selectSession?.(response.choiceId);
  context.emitAction(
    action("session.selected", { choiceId: response.choiceId }),
  );
}

function parseSessionIdArg(argv: readonly string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--session_id" || arg === "--session-id") {
      return parseSessionIdValue(argv[index + 1]);
    }
    if (arg.startsWith("--session_id=")) {
      return parseSessionIdValue(arg.slice("--session_id=".length));
    }
    if (arg.startsWith("--session-id=")) {
      return parseSessionIdValue(arg.slice("--session-id=".length));
    }
    if (!arg.startsWith("-")) {
      return arg;
    }
  }

  return undefined;
}

function parseSessionIdValue(value: string | undefined): string | undefined {
  if (!value || value.startsWith("-")) {
    return undefined;
  }
  return value;
}

async function handleSessionResume(
  options: CommandServiceOptions,
  invocation: Parameters<CommandHandler["execute"]>[0],
  context: CommandRunContext,
): Promise<void> {
  const sessionId = parseSessionIdArg(invocation.argv);
  if (!sessionId) {
    context.fail({
      code: "SESSION_ID_REQUIRED",
      message: "Use /resume --session_id <id> to resume a session",
      recoverable: true,
    });
    return;
  }

  if (!options.sessions?.selectSession) {
    context.fail({
      code: "SESSION_RESUME_UNAVAILABLE",
      message: "Session resume is not available in this backend",
      recoverable: true,
    });
    return;
  }

  await options.sessions.selectSession(sessionId);
  context.emitOutput(dataOutput("session.current", { sessionId }));
  context.emitAction(action("session.selected", { choiceId: sessionId }));
}

const NO_REUSE_EMPTY_SESSION_ARG = "--no-reuse-empty-session";

export function parseNewSessionCommandArgs(
  argv: readonly string[],
): { reuseInactiveEmptySessions: boolean } | UiCommandError {
  if (argv.some((arg) => arg !== NO_REUSE_EMPTY_SESSION_ARG)) {
    return {
      code: "INVALID_ARGS",
      message: "Use /new [--no-reuse-empty-session]",
      recoverable: true,
    };
  }
  return { reuseInactiveEmptySessions: argv.length === 0 };
}

async function handleSessionNew(
  options: CommandServiceOptions,
  invocation: UiCommandInvocation,
  context: CommandRunContext,
): Promise<void> {
  const parsed = parseNewSessionCommandArgs(invocation.argv);
  if ("code" in parsed) {
    context.fail(parsed);
    return;
  }

  if (!options.sessions?.createSession) {
    context.fail({
      code: "SESSION_CREATE_UNAVAILABLE",
      message: "Session creation is not available in this backend",
      recoverable: true,
    });
    return;
  }

  const session = await options.sessions.createSession(parsed);
  const reused = session.created === false;
  context.emitOutput(
    dataOutput(reused ? "session.current" : "session.created", {
      session,
      ...(reused ? { sessionId: session.id } : {}),
    }),
  );
  context.emitAction(
    action("session.selected", { choiceId: session.id, source: "new" }),
  );
}

async function handleSessionCompact(
  options: CommandServiceOptions,
  invocation: Parameters<CommandHandler["execute"]>[0],
  context: CommandRunContext,
): Promise<void> {
  if (!options.compact) {
    context.fail({
      code: "SESSION_COMPACT_UNAVAILABLE",
      message: "Session compact is not available in this backend",
      recoverable: true,
    });
    return;
  }

  const instructions = [invocation.rawArgs.trim(), invocation.body?.trim()]
    .filter(Boolean)
    .join("\n");
  const result = await options.compact.compactSession({
    force: true,
    sessionId: invocation.sessionId,
    ...(instructions ? { instructions } : {}),
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  });
  context.emitOutput(dataOutput("session.compact", { result }));
  context.emitAction(
    action("session.compact.completed", {
      sessionId: result.sessionId,
      status: result.status,
    }),
  );
}

async function handleModeToggle(
  options: CommandServiceOptions,
  context: CommandRunContext,
): Promise<void> {
  if (context.surface !== "tui") {
    context.fail({
      code: "PERMISSION_MODE_TOGGLE_UNAVAILABLE",
      message: "Mode can only be changed from the interactive TUI",
      recoverable: true,
    });
    return;
  }
  const executionMode = await options.permission?.toggleMode(context.sessionId);
  context.emitOutput(dataOutput("mode", { executionMode }));
  context.emitAction(action("mode.updated", { executionMode }));
}

async function handlePermissionLevelSelection(
  options: CommandServiceOptions,
  context: CommandRunContext,
): Promise<void> {
  if (context.surface !== "tui") {
    const permissionLevel = currentPermissionState(
      options,
      context.sessionId,
    ).level;
    context.emitOutput(dataOutput("permission.level", { permissionLevel }));
    return;
  }

  const response = await context.requestInteraction({
    kind: "select-one",
    options: [
      {
        id: "default",
        label: "Ask for approval",
      },
      { id: "auto-review", label: "Auto-review" },
      {
        id: "full-access",
        label: "Full access",
      },
    ],
    prompt: "Permission level",
    subject: "permission",
  });
  if (response.kind === "cancelled") {
    context.fail({
      code: "INTERACTION_CANCELLED",
      message: `Permission selection cancelled: ${response.reason}`,
      recoverable: true,
    });
    return;
  }
  if (
    response.choiceId !== "default" &&
    response.choiceId !== "auto-review" &&
    response.choiceId !== "full-access"
  ) {
    context.fail({
      code: "INVALID_INTERACTION_RESPONSE",
      message: "Permission selection did not include a valid level",
      recoverable: true,
    });
    return;
  }

  const permissionLevel = response.choiceId;
  if (permissionLevel === "full-access") {
    const confirmation = await context.requestInteraction({
      kind: "select-one",
      subject: "permission",
      prompt:
        "Enable full access for this chat? Commands and scripts can run without approval and change files outside workspaces. System permissions and Shell restrictions still apply.",
      options: [
        { id: "cancel", label: "Not now" },
        { id: "full-access", label: "Use full access" },
      ],
    });
    if (
      confirmation.kind !== "accepted" ||
      confirmation.choiceId !== "full-access"
    )
      return;
  }
  await options.permission?.setLevel(permissionLevel, context.sessionId);
  context.emitOutput(dataOutput("permission.level", { permissionLevel }));
  context.emitAction(action("permission.level.updated", { permissionLevel }));
}

export function createBuiltinHandlers(
  options: CommandServiceOptions,
  helpers: BuiltinHandlerHelpers = {},
): Map<string, CommandHandler> {
  const handlers: CommandHandler[] = [
    {
      id: "status",
      execute(invocation, context): Promise<void> {
        return handleStatus(options, invocation, context);
      },
    },
    {
      id: "help",
      async execute(_invocation, context): Promise<void> {
        return handleHelp(helpers, context);
      },
    },
    {
      id: "exit",
      async execute(_invocation, context): Promise<void> {
        await options.exit?.();
        context.emitAction(action("app.exit"));
      },
    },
    {
      id: "connect",
      execute(invocation, context): Promise<void> {
        return handleConnect(options, invocation.argv, context);
      },
    },
    {
      id: "effort",
      execute(_invocation, context): Promise<void> {
        context.fail({
          code: "INTERACTION_REQUIRED",
          message: "Use /effort in the TUI to select reasoning effort",
          recoverable: true,
        });
        return Promise.resolve();
      },
    },
    {
      id: "connect-search",
      execute(invocation, context): Promise<void> {
        return handleConnectSearch(options, invocation.argv, context);
      },
    },
    createGoalCommandHandler(options),
    {
      id: "models",
      execute(invocation, context): Promise<void> {
        return handleModels(options, context, invocation.sessionId);
      },
    },
    {
      id: "sessions",
      execute(_invocation, context): Promise<void> {
        return handleSessionParent(options, context);
      },
    },
    {
      id: "new",
      execute(invocation, context): Promise<void> {
        return handleSessionNew(options, invocation, context);
      },
    },
    {
      id: "compact",
      execute(invocation, context): Promise<void> {
        return handleSessionCompact(options, invocation, context);
      },
    },
    {
      id: "export",
      execute(_invocation, context): Promise<void> {
        context.fail({
          code: "INTERACTION_REQUIRED",
          message: "Use /export in the TUI to save the session to Downloads",
          recoverable: true,
        });
        return Promise.resolve();
      },
    },
    ...(["btw", "fork", "rewind", "bg"] as const).map(
      (id): CommandHandler => ({
        id,
        execute(_invocation, context): Promise<void> {
          context.fail({
            code: "INTERACTION_REQUIRED",
            message: `Use /${id} in the TUI`,
            recoverable: true,
          });
          return Promise.resolve();
        },
      }),
    ),
    {
      id: "resume",
      execute(invocation, context): Promise<void> {
        return handleSessionResume(options, invocation, context);
      },
    },
    {
      id: "permission",
      execute(_invocation, context): Promise<void> {
        return handlePermissionLevelSelection(options, context);
      },
    },
    {
      id: "mcps",
      execute(invocation, context): Promise<void> {
        return handleMcps(options, context, invocation.sessionId);
      },
    },
    {
      id: "skills",
      execute(invocation, context): Promise<void> {
        return handleSkills(helpers, context, invocation.sessionId);
      },
    },
    {
      id: "mode.toggle",
      execute(_invocation, context): Promise<void> {
        return handleModeToggle(options, context);
      },
    },
  ];

  return new Map(handlers.map((handler) => [handler.id, handler]));
}

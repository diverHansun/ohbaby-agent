import { SUBAGENT_DISABLED_TOOLS } from "../core/tool-scheduler/index.js";
import type { AgentToolConfigProvider } from "../core/tool-scheduler/index.js";
import { AgentRegistry } from "./registry.js";
import { formatSubagentRoles } from "./roles.js";
import type {
  AgentConfig,
  AgentMode,
  RuntimeAgent,
  ToolsConfig,
} from "./types.js";

export interface AgentManagerOptions {
  readonly registry?: AgentRegistry;
}

export function toolsConfigToRecord(
  tools: ToolsConfig | undefined,
): Record<string, boolean> | undefined {
  if (!tools) {
    return undefined;
  }
  const result: Record<string, boolean> = {};
  if (tools.include) {
    result["*"] = false;
    for (const toolName of tools.include) {
      result[toolName] = true;
    }
  }
  for (const toolName of tools.exclude ?? []) {
    result[toolName] = false;
  }
  return result;
}

function isConfiguredSubagent(agent: AgentConfig): boolean {
  return agent.mode === "subagent";
}

function assertCurrentTaskTools(agent: AgentConfig): void {
  const legacyNames = new Set(["task_output", "task_kill", "task_list"]);
  const references = (["include", "exclude"] as const).flatMap((field) =>
    (agent.tools?.[field] ?? [])
      .filter((name) => legacyNames.has(name))
      .map((name) => `tools.${field}: ${name}`),
  );
  if (references.length > 0) {
    throw new Error(
      `Agent ${agent.name} uses removed task tools (${references.join(", ")}). ` +
        "Update its tools.include/tools.exclude configuration to use task. " +
        "The task tool includes list, output, and stop; review access before replacing these entries.",
    );
  }
}

function modeErrorMessage(agent: AgentConfig, isSubagent: boolean): string {
  if (isSubagent) {
    return [
      `Agent ${agent.name} is a primary agent and cannot be used as a subagent.`,
      `Allowed subagent roles are: ${formatSubagentRoles()}.`,
      "Omit role to use generic.",
    ].join(" ");
  }
  return `Agent ${agent.name} is a subagent and cannot be used as a primary agent.`;
}

function assertRuntimeMode(agent: AgentConfig, isSubagent: boolean): void {
  if (agent.mode === "all") {
    return;
  }
  if (isSubagent && agent.mode === "primary") {
    throw new Error(modeErrorMessage(agent, isSubagent));
  }
  if (!isSubagent && agent.mode === "subagent") {
    throw new Error(modeErrorMessage(agent, isSubagent));
  }
}

function withSubagentDisabledTools(
  tools: Record<string, boolean> | undefined,
  isSubagent: boolean,
): Record<string, boolean> | undefined {
  if (!isSubagent) {
    return tools;
  }
  const result = { ...(tools ?? {}) };
  for (const toolName of SUBAGENT_DISABLED_TOOLS) {
    result[toolName] = false;
  }
  return result;
}

export class AgentManager implements AgentToolConfigProvider {
  private readonly registry: AgentRegistry;

  constructor(options: AgentManagerOptions = {}) {
    this.registry = options.registry ?? new AgentRegistry();
  }

  async initialize(onWarning?: (message: string) => void): Promise<void> {
    await this.registry.initialize();
    for (const agent of this.registry.listWithOrigins()) {
      if (agent.origin !== "builtin" && agent.permission !== undefined)
        onWarning?.(
          `Agent ${agent.name} (${agent.origin}) configuration "permission" is deprecated and ignored. Use session permissions instead.`,
        );
    }
  }

  get(name: string): AgentConfig | undefined {
    return this.registry.get(name);
  }

  list(filter: { readonly mode?: AgentMode } = {}): AgentConfig[] {
    return this.registry.list(filter);
  }

  listWithOrigins(): ReturnType<AgentRegistry["listWithOrigins"]> {
    return this.registry.listWithOrigins();
  }

  getDefault(): string {
    const primaryAgents = this.registry.list({ mode: "primary" });
    const explicitDefault = primaryAgents.find(
      (agent) => agent.default === true,
    );
    if (explicitDefault) {
      return explicitDefault.name;
    }
    if (this.registry.get("build")) {
      return "build";
    }
    return primaryAgents[0]?.name ?? "build";
  }

  getAgentToolsConfig(
    agentName?: string,
    options: { readonly isSubagent?: boolean } = {},
  ): Record<string, boolean> | undefined {
    const name = agentName ?? this.getDefault();
    const agent = this.registry.get(name);
    if (!agent) {
      return undefined;
    }
    assertCurrentTaskTools(agent);
    return withSubagentDisabledTools(
      toolsConfigToRecord(agent.tools),
      options.isSubagent ?? isConfiguredSubagent(agent),
    );
  }

  getAgentConfig(agentName?: string): {
    readonly tools?: Record<string, boolean>;
  } {
    return { tools: this.getAgentToolsConfig(agentName) };
  }

  getRuntimeAgent(
    agentName?: string,
    options: { readonly isSubagent?: boolean } = {},
  ): Promise<RuntimeAgent> {
    return Promise.resolve().then(() => {
      const name = agentName ?? this.getDefault();
      const agent = this.registry.get(name);
      if (!agent) {
        throw new Error(`Agent not found: ${name}`);
      }
      const isSubagentAgent = options.isSubagent ?? isConfiguredSubagent(agent);
      assertRuntimeMode(agent, isSubagentAgent);
      return {
        config: agent,
        isSubagent: isSubagentAgent,
        tools:
          this.getAgentToolsConfig(name, { isSubagent: isSubagentAgent }) ?? {},
      };
    });
  }
}

import type { SettingsDomain } from "../../config/llm/config-coordination.js";
import type {
  UiSettingsAgent,
  UiSettingsMcpServer,
  UiSettingsSkill,
} from "ohbaby-sdk";
import type { AgentManager } from "../../agents/manager.js";
import { redactSettingsError } from "../../config/secrets/redaction.js";
export { redactSettingsError } from "../../config/secrets/redaction.js";
import {
  placeholderMcpToolDescription,
  type McpManager,
} from "../../mcp/index.js";
import type { SkillRegistry } from "../../skill/registry.js";

/** Internal backend capability; HTTP only, outside the UI/JSON-RPC client contract. */
export interface InstanceSettingsReader {
  getSettingsMcpStatus(): Promise<readonly UiSettingsMcpServer[]>;
  getSettingsSkills(): Promise<readonly UiSettingsSkill[]>;
  getSettingsAgents(): Promise<readonly UiSettingsAgent[]>;
}

export async function readSettingsMcpStatus(
  manager: McpManager,
): Promise<readonly UiSettingsMcpServer[]> {
  const tools = await manager.getAllTools();
  const statuses = await manager.getStatus();
  const servers = await manager.getServerDetails();
  const unsupported = await manager.getUnsupportedServerDetails();
  const knownConfigs = servers.map((server) => server.config);
  const current = servers.map(({ name, config, origin }) => {
    const status = statuses[name] ?? { status: "disconnected" as const };
    const serverTools = tools
      .filter((tool) => tool.mcpServer === name)
      .map((tool) => ({
        name: tool.name,
        // The page shows nothing rather than the placeholder the model gets.
        description:
          tool.description ===
          placeholderMcpToolDescription(name, tool.mcpToolName)
            ? ""
            : tool.description,
        mcpToolName: tool.mcpToolName,
      }));
    return {
      name,
      origin,
      enabled: config.enabled,
      status: status.status,
      ...(status.status === "failed"
        ? {
            error: redactSettingsError(status.error, knownConfigs),
          }
        : {}),
      toolCount: serverTools.length,
      tools: serverTools,
    };
  });
  return [
    ...current,
    ...unsupported.map(({ name, origin, status }): UiSettingsMcpServer => {
      return {
        name,
        origin,
        enabled: status.status !== "disabled",
        status: status.status,
        unsupportedTransport: true,
        ...(status.status === "failed"
          ? { error: redactSettingsError(status.error, knownConfigs) }
          : {}),
        toolCount: 0,
        tools: [],
      };
    }),
  ];
}

export async function readSettingsSkills(
  registry: SkillRegistry,
): Promise<readonly UiSettingsSkill[]> {
  await registry.refresh();
  return (await registry.all()).map((skill) => ({
    name: skill.name,
    description: skill.description,
    source: skill.source,
    scope: skill.scope,
    location: skill.location,
    userInvocable: skill.userInvocable,
    modelInvocable: !skill.disableModelInvocation,
  }));
}

export function readSettingsAgents(
  manager: AgentManager,
): readonly UiSettingsAgent[] {
  return manager.listWithOrigins().map((agent) => ({
    name: agent.name,
    description: agent.description ?? "",
    mode: agent.mode,
    hidden: agent.hidden ?? false,
    origin: agent.origin,
  }));
}

/** Internal HTTP/event capabilities, deliberately absent from JSON-RPC. */
export interface InstanceSettingsControl {
  notifySettingsChanged(domains: readonly SettingsDomain[]): Promise<void>;
  reconnectSettingsMcp(): Promise<readonly UiSettingsMcpServer[]>;
}

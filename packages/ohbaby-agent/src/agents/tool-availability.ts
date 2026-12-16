import type { Tool } from "../core/tool-scheduler/types.js";
export const SUBAGENT_DISABLED_TOOLS = new Set(["agent", "history"]);
function isEnabledByAgentConfig(
  toolName: string,
  tools: Record<string, boolean> | undefined,
): boolean {
  if (!tools) {
    return true;
  }
  if (Object.prototype.hasOwnProperty.call(tools, toolName)) {
    return tools[toolName];
  }
  if (Object.prototype.hasOwnProperty.call(tools, "*")) {
    return tools["*"];
  }

  return true;
}

export function isToolAvailableToAgent(
  tool: Pick<Tool, "name" | "source">,
  tools: Record<string, boolean> | undefined,
  isSubagent: boolean | undefined,
): boolean {
  if (isSubagent === true && SUBAGENT_DISABLED_TOOLS.has(tool.name))
    return false;
  if (tool.source === "skill" && tool.name === "find_skills") {
    return (
      isEnabledByAgentConfig("skill", tools) && tools?.find_skills !== false
    );
  }
  return (
    isEnabledByAgentConfig(tool.name, tools) ||
    (tool.source === "mcp" && tools?.select_tools === true)
  );
}

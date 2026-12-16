import { BUILTIN_TOOL_CATEGORIES } from "./constants.js";
import type {
  Tool,
  ToolCategory,
  ToolDefinition,
  ToolRegistry,
} from "./types.js";

export function inferToolCategory(tool: Tool): ToolCategory {
  if (tool.category) {
    return tool.category;
  }
  if (tool.source === "skill") {
    return "skill";
  }
  if (tool.source === "mcp") {
    return tool.isTrusted === true && tool.annotations?.readOnlyHint === true
      ? "readonly"
      : "write";
  }

  return BUILTIN_TOOL_CATEGORIES[tool.name] ?? "write";
}

import { isToolAvailableToAgent } from "../../agents/tool-availability.js";
export { isToolAvailableToAgent };
export function createToolRegistry(): ToolRegistry {
  const tools = new Map<string, Tool>();
  const categories = new Map<string, ToolCategory>();

  function toDefinition(tool: Tool): ToolDefinition {
    const category = categories.get(tool.name) ?? inferToolCategory(tool);
    return {
      name: tool.name,
      description: tool.description,
      parameters: tool.parametersJsonSchema,
      category,
      source: tool.source,
    };
  }

  return {
    register(tool: Tool): void {
      tools.set(tool.name, tool);
      categories.set(tool.name, inferToolCategory(tool));
    },

    unregister(toolName: string): void {
      tools.delete(toolName);
      categories.delete(toolName);
    },

    registerCategory(toolName: string, category: ToolCategory): void {
      categories.set(toolName, category);
    },

    get(toolName: string): Tool | undefined {
      return tools.get(toolName);
    },

    getCategory(toolName: string): ToolCategory | undefined {
      return categories.get(toolName) ?? BUILTIN_TOOL_CATEGORIES[toolName];
    },

    getAvailableTools(input): ToolDefinition[] {
      return Array.from(tools.values())
        .filter((tool) =>
          isToolAvailableToAgent(tool, input.tools, input.isSubagent),
        )
        .map(toDefinition);
    },

    list(): ToolDefinition[] {
      return Array.from(tools.values()).map(toDefinition);
    },
  };
}

import type {
  Tool,
  ToolExecutionContext,
  ToolExecutionResult,
} from "../../core/tool-scheduler/index.js";
import {
  displayResourceUri,
  McpContentRenderer,
  joinedMcpContent,
  persistMcpBinaries,
} from "./content-renderer.js";
import type { McpGetPromptResult, McpReadResourceResult } from "../types.js";

export interface McpResourceReader {
  readResource(serverName: string, uri: string): Promise<McpReadResourceResult>;
}

export interface McpPromptReader {
  getPrompt(
    serverName: string,
    name: string,
    args?: Record<string, string>,
  ): Promise<McpGetPromptResult>;
}

function requiredString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`MCP ${key} must be a non-empty string`);
  }
  return value;
}

function optionalStringRecord(
  value: unknown,
): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("MCP prompt args must be an object of strings");
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      throw new Error("MCP prompt args must be an object of strings");
    }
    result[key] = entry;
  }
  return result;
}

export function createMcpResourceTool(manager: McpResourceReader): Tool {
  return {
    category: "readonly",
    description: "Read a resource exposed by a connected MCP server.",
    name: "mcp_resource",
    parametersJsonSchema: {
      additionalProperties: false,
      properties: {
        server: { type: "string" },
        uri: { type: "string" },
      },
      required: ["server", "uri"],
      type: "object",
    },
    requireExplicitApproval: true,
    source: "mcp",
    async execute(
      params: Record<string, unknown>,
      context: ToolExecutionContext,
    ): Promise<ToolExecutionResult> {
      const serverName = requiredString(params, "server");
      const uri = requiredString(params, "uri");
      const result = await manager.readResource(serverName, uri);
      const renderer = new McpContentRenderer(Boolean(context.environment));
      const rendered = await persistMcpBinaries(
        result.contents.map((resource) => renderer.resource(resource)),
        context,
      );
      return {
        metadata: {
          contentCount: result.contents.length,
          server: serverName,
          source: "mcp",
          uri: displayResourceUri(uri),
        },
        ...joinedMcpContent(rendered, true),
      };
    },
  };
}

export function createMcpPromptTool(manager: McpPromptReader): Tool {
  return {
    category: "readonly",
    description: "Get a prompt exposed by a connected MCP server.",
    name: "mcp_prompt",
    parametersJsonSchema: {
      additionalProperties: false,
      properties: {
        args: {
          additionalProperties: { type: "string" },
          type: "object",
        },
        name: { type: "string" },
        server: { type: "string" },
      },
      required: ["server", "name"],
      type: "object",
    },
    requireExplicitApproval: true,
    source: "mcp",
    async execute(
      params: Record<string, unknown>,
      context: ToolExecutionContext,
    ): Promise<ToolExecutionResult> {
      const serverName = requiredString(params, "server");
      const name = requiredString(params, "name");
      const args = optionalStringRecord(params.args);
      const result = await manager.getPrompt(serverName, name, args);
      const renderer = new McpContentRenderer(Boolean(context.environment));
      const rendered = await persistMcpBinaries(
        result.messages.map((message) => renderer.block(message.content)),
        context,
      );
      return {
        metadata: {
          messageCount: result.messages.length,
          name,
          server: serverName,
          source: "mcp",
        },
        // Prompt entries retain their original roles and list each snapshot in order.
        ...(rendered.some((block) => block.media) && {
          media: rendered.flatMap((block) => block.media ?? []),
        }),
        output: JSON.stringify(
          result.messages.map((message, i) => ({
            content: { text: rendered[i].text, type: "text" },
            role: message.role,
          })),
          null,
          2,
        ),
      };
    },
  };
}

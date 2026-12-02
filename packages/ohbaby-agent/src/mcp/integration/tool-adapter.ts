import { shortenMcpToolName } from "ohbaby-llm";
import type {
  ToolCategory,
  ToolExecutionResult,
} from "../../core/tool-scheduler/index.js";
import { withToolAdmission } from "../../core/tool-scheduler/tool-admission.js";
import { isStructuredContentText } from "../../utils/structured-content.js";
import {
  McpContentRenderer,
  persistMcpBinaries,
  type RenderedMcpBlock,
} from "./content-renderer.js";
import { McpToolExecutionError } from "../errors.js";
import type {
  McpCallToolResult,
  McpClientLike,
  McpContentBlock,
  McpTool,
  McpToolDefinition,
} from "../types.js";

function sanitizeToolNamePart(value: string): string {
  let encoded = "";
  for (const character of value) {
    if (/^[a-zA-Z0-9-]$/u.test(character)) {
      encoded += character;
    } else if (character === "_") {
      encoded += "__";
    } else {
      encoded += `_x${character.codePointAt(0)?.toString(16) ?? "0"}_`;
    }
  }
  return encoded;
}

function localToolName(serverName: string, toolName: string): string {
  const serverPart = sanitizeToolNamePart(serverName);
  const toolPart = sanitizeToolNamePart(toolName);
  const serverLength = String(serverPart.length);
  const toolLength = String(toolPart.length);
  return shortenMcpToolName(
    `mcp_s${serverLength}_${serverPart}_t${toolLength}_${toolPart}`,
  );
}

function inferCategory(
  tool: McpToolDefinition,
  trusted: boolean,
): ToolCategory {
  return trusted && tool.annotations?.readOnlyHint === true
    ? "readonly"
    : "write";
}

function contentBlocks(result: McpCallToolResult): readonly McpContentBlock[] {
  if (result.content) {
    return result.content;
  }
  if ("toolResult" in result) {
    return [
      {
        text: JSON.stringify(result.toolResult),
        type: "text",
      },
    ];
  }
  return [];
}

interface ResultContext {
  readonly serverName: string;
  readonly toolName: string;
}

export function transformMcpResult(
  result: McpCallToolResult,
  context: ResultContext,
): ToolExecutionResult {
  const blocks = contentBlocks(result);
  const renderer = new McpContentRenderer();
  return finishResult(
    result,
    context,
    blocks,
    blocks.map((block) => renderer.block(block)),
  );
}

function finishResult(
  result: McpCallToolResult,
  context: ResultContext,
  blocks: readonly McpContentBlock[],
  rendered: readonly RenderedMcpBlock[],
): ToolExecutionResult {
  const contentTypes = blocks.map((block) => block.type);
  const output = rendered.map((block) => block.text).filter(Boolean);
  const metadata: Record<string, unknown> = {
    contentTypes,
    server: context.serverName,
    source: "mcp",
    tool: context.toolName,
  };

  if (blocks.some((block) => block.type === "image")) {
    metadata.hasImage = true;
  }
  if (result.structuredContent !== undefined) {
    metadata.hasStructuredContent = true;
    try {
      const serialized = JSON.stringify(result.structuredContent);
      const texts = rendered.flatMap(({ contentText }) =>
        contentText === undefined ? [] : [contentText],
      );
      if (!isStructuredContentText(texts, serialized)) {
        const safeJson = serialized.replace(
          /[\uFFF9-\uFFFB]/gu,
          (character) => `\\u${character.charCodeAt(0).toString(16)}`,
        );
        output.push(`Structured content:\n${safeJson}`);
      }
    } catch {
      output.push("[Structured content could not be serialized.]");
    }
  }
  if (result.isError) {
    metadata.isError = true;
  }

  return { metadata, output: output.join("\n") };
}

export function adaptMcpTool(
  mcpTool: McpToolDefinition,
  client: McpClientLike,
): McpTool {
  const name = localToolName(client.name, mcpTool.name);
  const category = inferCategory(mcpTool, client.config.trust);

  const tool: McpTool = {
    annotations: {
      readOnlyHint: mcpTool.annotations?.readOnlyHint,
    },
    category,
    description:
      mcpTool.description ?? `MCP tool ${client.name}.${mcpTool.name}`,
    isTrusted: client.config.trust,
    mcpAnnotations: mcpTool.annotations,
    mcpServer: client.name,
    mcpToolName: mcpTool.name,
    name,
    parametersJsonSchema: mcpTool.inputSchema,
    requireExplicitApproval: !client.config.trust,
    source: "mcp",
    async execute(params, context): Promise<ToolExecutionResult> {
      const result = await client.callTool(
        {
          arguments: params,
          name: mcpTool.name,
        },
        {
          signal: context.signal,
          timeout: client.config.timeout,
        },
      );
      const blocks = contentBlocks(result);
      const renderer = new McpContentRenderer();
      const rendered = await persistMcpBinaries(
        blocks.map((block) => renderer.block(block)),
        context.environment,
      );
      const output = finishResult(
        result,
        { serverName: client.name, toolName: mcpTool.name },
        blocks,
        rendered,
      );
      if (result.isError) {
        throw new McpToolExecutionError(
          client.name,
          mcpTool.name,
          new Error(
            output.output?.trim() ? output.output : "MCP tool execution failed",
          ),
          output.metadata,
        );
      }
      return output;
    },
  };
  withToolAdmission(tool, { settlementConfirmsCleanup: false });
  return tool;
}

import { localToolName } from "../tool-name.js";
import type {
  ToolCategory,
  ToolExecutionResult,
} from "../../core/tool-scheduler/index.js";
import { withToolAdmission } from "../../core/tool-scheduler/tool-admission.js";
import { isStructuredContentText } from "../../utils/structured-content.js";
import {
  McpContentRenderer,
  joinedMcpContent,
  persistMcpBinaries,
  type RenderedMcpBlock,
} from "./content-renderer.js";
import {
  mediaMirrors,
  replaceMediaValue,
  replaceMediaInText,
} from "./media-mirrors.js";
import { McpToolExecutionError } from "../errors.js";
import type {
  McpCallToolResult,
  McpClientLike,
  McpContentBlock,
  McpTool,
  McpToolDefinition,
} from "../types.js";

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
  const mirrors =
    result.structuredContent !== undefined ||
    rendered.some(
      (block) => block.contentText && /^\s*[[{"]/u.test(block.contentText),
    )
      ? mediaMirrors(blocks, rendered)
      : new Map<string, string>();
  const blocksWithStructuredText = rendered.map((block) => {
    if (!block.contentText) return block;
    const text =
      block.contentText === result.structuredContent
        ? replaceMediaValue(block.contentText, mirrors)
        : replaceMediaInText(block.contentText, mirrors);
    if (text === block.contentText) return block;
    // Embedded text resources may have a resource heading before their content.
    return {
      ...block,
      text:
        block.text.slice(0, block.text.length - block.contentText.length) +
        text,
      contentText: text,
    };
  });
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
      const serialized = JSON.stringify(
        result.structuredContent,
        mirrors.size
          ? (_key: string, value: unknown): unknown =>
              typeof value === "string"
                ? replaceMediaValue(value, mirrors)
                : value
          : undefined,
      );
      const texts = blocksWithStructuredText.flatMap(({ contentText }) =>
        contentText === undefined ? [] : [contentText],
      );
      if (!isStructuredContentText(texts, serialized)) {
        const safeJson = serialized.replace(
          /[\uFFF9-\uFFFB]/gu,
          (character) => `\\u${character.charCodeAt(0).toString(16)}`,
        );
        blocksWithStructuredText.push({
          text: `Structured content:\n${safeJson}`,
        });
      }
    } catch {
      blocksWithStructuredText.push({
        text: "[Structured content could not be serialized.]",
      });
    }
  }
  if (result.isError) {
    metadata.isError = true;
  }

  return { metadata, ...joinedMcpContent(blocksWithStructuredText) };
}

/** What a tool without its own description tells the model. */
export function placeholderMcpToolDescription(
  serverName: string,
  toolName: string,
): string {
  return `MCP tool ${serverName}.${toolName}`;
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
      mcpTool.description ??
      placeholderMcpToolDescription(client.name, mcpTool.name),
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
      const renderer = new McpContentRenderer(Boolean(context.environment));
      const rendered = await persistMcpBinaries(
        blocks.map((block) => renderer.block(block)),
        context,
      );
      const output = finishResult(
        result,
        { serverName: client.name, toolName: mcpTool.name },
        blocks,
        rendered,
      );
      if (result.isError) {
        const reason = output.output?.trim()
          ? output.output
          : "MCP tool execution failed";
        const error = new McpToolExecutionError(
          client.name,
          mcpTool.name,
          new Error(reason),
          output.metadata,
        );
        if (output.media) {
          const prefix = error.message.length - reason.length;
          // Execution details may be serialized for diagnostics. Only the scheduler
          // consumes these references, with offsets in the prefixed error message.
          Object.defineProperty(error, "media", {
            value: output.media.map((ref) =>
              ref.afterText === undefined
                ? ref
                : { ...ref, afterText: ref.afterText + prefix },
            ),
          });
        }
        throw error;
      }
      return output;
    },
  };
  withToolAdmission(tool, { settlementConfirmsCleanup: false });
  return tool;
}

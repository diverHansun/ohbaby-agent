import { describe, expect, it, vi } from "vitest";
import type { ToolExecutionContext } from "../../core/tool-scheduler/index.js";
import {
  createMcpPromptTool,
  createMcpResourceTool,
} from "../integration/resource-prompt-tools.js";
import type {
  McpContentBlock,
  McpGetPromptResult,
  McpReadResourceResult,
} from "../types.js";

function executionContext(): ToolExecutionContext {
  return {
    callId: "call-1",
    messageId: "message-1",
    sessionId: "session-1",
    signal: new AbortController().signal,
  };
}

describe("MCP resource and prompt tools", () => {
  it("reads an MCP resource through an untrusted MCP tool", async () => {
    const readResource = vi.fn(
      (_serverName: string, uri: string): Promise<McpReadResourceResult> =>
        Promise.resolve({
          contents: [{ text: `content from ${uri}`, type: "text", uri }],
        }),
    );
    const tool = createMcpResourceTool({ readResource });

    await expect(
      tool.execute(
        { server: "fs", uri: "file:///README.md" },
        executionContext(),
      ),
    ).resolves.toEqual({
      metadata: {
        contentCount: 1,
        server: "fs",
        source: "mcp",
        uri: "file:///README.md",
      },
      output: "content from file:///README.md",
    });
    expect(tool.category).toBe("readonly");
    expect(tool.requireExplicitApproval).toBe(true);
    expect(tool.source).toBe("mcp");
  });

  it("gets an MCP prompt through an untrusted MCP tool", async () => {
    const getPrompt = vi.fn(
      (
        _serverName: string,
        name: string,
        _args?: Record<string, string>,
      ): Promise<McpGetPromptResult> =>
        Promise.resolve({
          messages: [
            {
              content: { text: `prompt ${name}`, type: "text" },
              role: "user",
            },
          ],
        }),
    );
    const tool = createMcpPromptTool({ getPrompt });

    await expect(
      tool.execute(
        { args: { topic: "runtime" }, name: "summarize", server: "docs" },
        executionContext(),
      ),
    ).resolves.toEqual({
      metadata: {
        messageCount: 1,
        name: "summarize",
        server: "docs",
        source: "mcp",
      },
      output: JSON.stringify(
        [
          {
            content: { text: "prompt summarize", type: "text" },
            role: "user",
          },
        ],
        null,
        2,
      ),
    });
    expect(getPrompt).toHaveBeenCalledWith("docs", "summarize", {
      topic: "runtime",
    });
    expect(tool.category).toBe("readonly");
    expect(tool.requireExplicitApproval).toBe(true);
    expect(tool.source).toBe("mcp");
  });
  it("keeps MIME-tagged resource text and skips image and audio blobs before reading their originals", async () => {
    const tool = createMcpResourceTool({
      readResource: () =>
        Promise.resolve({
          contents: [
            { uri: "memo://svg", mimeType: "image/svg+xml", text: "<svg/>" },
            {
              uri: "memo://transcript",
              mimeType: "audio/wav",
              text: "transcript",
            },
            { uri: "memo://empty", mimeType: "image/png", text: "" },
            {
              uri: "memo://audio",
              mimeType: "audio/wav",
              get blob(): string {
                throw Error("audio original accessed");
              },
            },
            {
              uri: "memo://picture",
              mimeType: "IMAGE/SVG+XML; charset=utf-8",
              get blob(): string {
                throw Error("image original accessed");
              },
            },
            { uri: "memo://broken", mimeType: "text/plain", blob: "a=?" },
            { uri: "memo://text", mimeType: "application/json", blob: " YQ\n" },
          ],
        }),
    });
    const result = await tool.execute(
      { server: "docs", uri: "memo://items" },
      executionContext(),
    );
    expect(result.output?.split("\n")).toEqual([
      "<svg/>",
      "transcript",
      "",
      "[Audio omitted: this agent cannot play audio.]",
      "[Image omitted: this agent cannot view images.]",
      "[Resource omitted: invalid base64.]",
      "a",
    ]);
  });

  it("charges a prompt's text and binary blobs against one response allowance across messages", async () => {
    const mib = 1024 * 1024;
    const binary = (size: number): McpContentBlock => ({
      type: "resource",
      resource: {
        uri: "memo://bytes",
        blob: Buffer.alloc(size).toString("base64"),
      },
    });
    const ten = binary(10 * mib);
    const blocks: McpContentBlock[] = [
      {
        type: "audio",
        mimeType: "audio/wav",
        get data(): string {
          throw Error("audio original accessed");
        },
      },
      binary(10 * mib + 1),
      ten,
      ten,
      ten,
      binary(3 * mib),
      binary(2 * mib),
      {
        type: "resource",
        resource: { uri: "memo://text", blob: "YQ==", mimeType: "text/plain" },
      },
      { type: "text", text: "last" },
    ];
    const messages = blocks.map((content, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content,
    }));
    const tool = createMcpPromptTool({
      getPrompt: () => Promise.resolve({ messages }),
    });
    const { output } = await tool.execute(
      { server: "docs", name: "mixed" },
      executionContext(),
    );
    const rendered = JSON.parse(output ?? "") as {
      role: string;
      content: { text: string };
    }[];
    expect(rendered.map((message) => message.role)).toEqual(
      messages.map((message) => message.role),
    );
    expect(rendered.map((message) => message.content.text)).toEqual([
      "[Audio omitted: this agent cannot play audio.]",
      "[Resource omitted: exceeds 10 MiB block limit.]",
      "[Binary resource could not be saved.]",
      "[Binary resource could not be saved.]",
      "[Binary resource could not be saved.]",
      "[Resource omitted: exceeds 32 MiB response limit.]",
      "[Binary resource could not be saved.]",
      "[Resource omitted: exceeds 32 MiB response limit.]",
      "last",
    ]);
  });
});

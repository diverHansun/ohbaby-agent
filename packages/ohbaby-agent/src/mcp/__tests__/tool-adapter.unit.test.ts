import { createTestEnvironment } from "../../execution/testing.js";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  McpContentRenderer,
  persistMcpBinaries,
} from "../integration/content-renderer.js";
import type {
  McpCallToolResult,
  McpClientLike,
  McpToolDefinition,
} from "../types.js";
import {
  adaptMcpTool,
  transformMcpResult,
} from "../integration/tool-adapter.js";

interface MockClientFixture {
  readonly callTool: ReturnType<typeof vi.fn>;
  readonly client: McpClientLike;
}

function createMockClient(
  name = "server-name",
  trust = true,
): MockClientFixture {
  const callResult: McpCallToolResult = {
    content: [{ text: "tool result", type: "text" }],
  };
  const callTool = vi.fn(() => Promise.resolve(callResult));
  const client: McpClientLike = {
    name,
    config: {
      args: [],
      command: "mock",
      enabled: true,
      timeout: 5000,
      trust,
      type: "stdio",
    },
    callTool,
    connect: vi.fn(),
    disconnect: vi.fn(),
    getStatus: vi.fn(() => ({ status: "connected" as const, toolCount: 1 })),
    listTools: vi.fn(),
  };
  return { callTool, client };
}

describe("adaptMcpTool", () => {
  it("saves undecodable MCP images as binary files with the reason and no model media ref", async () => {
    const root = await mkdtemp(
      join(await realpath(tmpdir()), "mcp-invalid-image-"),
    );
    try {
      const bytes = Buffer.from("not a valid image");
      const [saved] = await persistMcpBinaries(
        [{ text: "An image resource", binary: { bytes, mime: "image/png" } }],
        {
          callId: "call",
          messageId: "message",
          sessionId: "session",
          signal: new AbortController().signal,
          environment: createTestEnvironment({
            workdir: root,
            resolvePath: vi.fn(),
            resolvePathForExisting: vi.fn(),
            resolvePathForWrite: vi.fn(),
            resolveCommandContext: vi.fn(),
            trustedRoots: () => [{ kind: "session-storage", path: root }],
          }),
        },
      );
      expect(saved.media).toBeUndefined();
      expect(saved.text).toContain("An image resource");
      expect(saved.text).toContain(
        "[Image not sent: Input buffer contains unsupported image format]",
      );
      const path = /\[Binary resource saved: ([^\n]+)\]/u.exec(saved.text)?.[1];
      expect(path).toMatch(/\.bin$/u);
      if (!path) throw new Error("Expected a fallback file");
      expect(await readFile(path)).toEqual(bytes);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("shares the decoded byte budget across inline image/audio and embedded video", () => {
    const renderer = new McpContentRenderer(true);
    const mib = 1024 * 1024;
    const ten = Buffer.alloc(10 * mib).toString("base64");
    expect(
      renderer.block({ type: "audio", mimeType: "audio/wav", data: "===" })
        .text,
    ).toContain("invalid base64");
    expect(
      renderer.block({ type: "image", mimeType: "audio/wav", data: "AA==" })
        .text,
    ).toContain("MIME type");
    expect(
      renderer.block({
        type: "image",
        mimeType: "image/png",
        data: ten + "AAAA",
      }).text,
    ).toContain("base64");
    expect(
      renderer.block({
        type: "audio",
        mimeType: "audio/wav",
        data: Buffer.alloc(10 * mib + 1).toString("base64"),
      }).text,
    ).toContain("10 MiB");
    expect(
      renderer.block({ type: "image", mimeType: "image/png", data: ten }).binary
        ?.bytes.length,
    ).toBe(10 * mib);
    expect(
      renderer.block({ type: "audio", mimeType: "audio/wav", data: ten }).binary
        ?.bytes.length,
    ).toBe(10 * mib);
    expect(
      renderer.resource({
        uri: "memo://video",
        mimeType: "video/mp4",
        blob: ten,
      }).binary?.bytes.length,
    ).toBe(10 * mib);
    expect(
      renderer.block({ type: "audio", mimeType: "audio/wav", data: ten }).text,
    ).toContain("32 MiB");
    expect(renderer.block({ type: "text", text: "still available" }).text).toBe(
      "still available",
    );
  });

  it.each([0, false, "", null, ["x"], { value: 1 }])(
    "retains a structured MCP result of %j",
    (structuredContent) => {
      const result = transformMcpResult(
        { content: [], structuredContent },
        { serverName: "fixture", toolName: "measure" },
      );
      expect(result.output).toBe(
        `Structured content:\n${JSON.stringify(structuredContent)}`,
      );
      expect(result.metadata).toHaveProperty("hasStructuredContent", true);
      expect(result.metadata).not.toHaveProperty("structuredContent");
    },
  );

  it("adapts MCP tool definitions to scheduler tools with metadata", () => {
    const { client } = createMockClient();
    const mcpTool: McpToolDefinition = {
      annotations: { readOnlyHint: true },
      description: "Read data",
      inputSchema: {
        properties: { path: { type: "string" } },
        required: ["path"],
        type: "object",
      },
      name: "read.file",
    };

    const tool = adaptMcpTool(mcpTool, client);

    expect(tool).toMatchObject({
      annotations: { readOnlyHint: true },
      category: "readonly",
      description: "Read data",
      isTrusted: true,
      mcpServer: "server-name",
      mcpToolName: "read.file",
      name: "mcp_s11_server-name_t13_read_x2e_file",
      parametersJsonSchema: mcpTool.inputSchema,
      requireExplicitApproval: false,
      source: "mcp",
    });
  });

  it("maps untrusted MCP servers to generic explicit approval", () => {
    const { client } = createMockClient("untrusted-server", false);
    const tool = adaptMcpTool(
      {
        inputSchema: { type: "object" },
        name: "read",
      },
      client,
    );

    expect((tool as { readonly isTrusted: boolean }).isTrusted).toBe(false);
    expect(tool.requireExplicitApproval).toBe(true);
    expect(tool.category).toBe("write");
  });

  it("defaults MCP tools without readOnlyHint to write category", () => {
    const tool = adaptMcpTool(
      {
        inputSchema: { type: "object" },
        name: "mutate",
      },
      createMockClient().client,
    );

    expect(tool.category).toBe("write");
  });

  it("uses collision-resistant local names for MCP names with punctuation", () => {
    const { client } = createMockClient();
    const dotted = adaptMcpTool(
      { inputSchema: { type: "object" }, name: "read.file" },
      client,
    );
    const underscored = adaptMcpTool(
      { inputSchema: { type: "object" }, name: "read_file" },
      client,
    );

    expect(dotted.name).toBe("mcp_s11_server-name_t13_read_x2e_file");
    expect(underscored.name).toBe("mcp_s11_server-name_t10_read__file");
    expect(dotted.name).not.toBe(underscored.name);
  });

  it("gives long tools with a shared prefix distinct stable public names and dispatches their original name", async () => {
    const { client, callTool } = createMockClient("server");
    const prefix = "x".repeat(69);
    const result = [prefix + "a", prefix + "b"].map((name) =>
      adaptMcpTool({ inputSchema: { type: "object" }, name }, client),
    );
    expect(result[0].name).toMatch(/^mcp_s6_server_t70_x{33}_[0-9a-f]{12}$/u);
    expect(result[0].name).not.toBe(result[1].name);
    await result[0].execute(
      { key: "v" },
      {
        sessionId: "s",
        messageId: "m",
        callId: "c",
        signal: new AbortController().signal,
      },
    );
    expect(callTool).toHaveBeenCalledWith(
      { name: prefix + "a", arguments: { key: "v" } },
      expect.anything(),
    );
  });

  it("uses collision-resistant local names across server and tool boundaries", () => {
    const serverWithUnderscore = adaptMcpTool(
      { inputSchema: { type: "object" }, name: "b" },
      createMockClient("a_").client,
    );
    const toolWithUnderscore = adaptMcpTool(
      { inputSchema: { type: "object" }, name: "_b" },
      createMockClient("a").client,
    );

    expect(serverWithUnderscore.name).toBe("mcp_s3_a___t1_b");
    expect(toolWithUnderscore.name).toBe("mcp_s1_a_t3___b");
    expect(serverWithUnderscore.name).not.toBe(toolWithUnderscore.name);
  });

  it("preserves whitespace and empty names in collision-resistant local names", () => {
    const plain = adaptMcpTool(
      { inputSchema: { type: "object" }, name: "read" },
      createMockClient("server").client,
    );
    const padded = adaptMcpTool(
      { inputSchema: { type: "object" }, name: " read " },
      createMockClient("server").client,
    );
    const empty = adaptMcpTool(
      { inputSchema: { type: "object" }, name: "" },
      createMockClient("server").client,
    );
    const unnamed = adaptMcpTool(
      { inputSchema: { type: "object" }, name: "unnamed" },
      createMockClient("server").client,
    );

    expect(plain.name).toBe("mcp_s6_server_t4_read");
    expect(padded.name).toBe("mcp_s6_server_t14__x20_read_x20_");
    expect(empty.name).toBe("mcp_s6_server_t0_");
    expect(unnamed.name).toBe("mcp_s6_server_t7_unnamed");
    expect(
      new Set([plain.name, padded.name, empty.name, unnamed.name]).size,
    ).toBe(4);
  });

  it("preserves error metadata without duplicating it in serialized error details", async () => {
    const { callTool, client } = createMockClient();
    callTool.mockResolvedValue({
      isError: true,
      content: [{ type: "text", text: "Record not found" }],
      structuredContent: { reason: "missing", recordId: "record-42" },
    });
    const tool = adaptMcpTool(
      { inputSchema: { type: "object" }, name: "lookup" },
      client,
    );
    const error: unknown = await tool
      .execute(
        {},
        {
          callId: "call-error",
          messageId: "message",
          sessionId: "session",
          signal: new AbortController().signal,
        },
      )
      .catch((error: unknown) => error);
    expect(error).toMatchObject({
      name: "McpToolExecutionError",
      metadata: {
        isError: true,
        source: "mcp",
        server: "server-name",
        tool: "lookup",
        contentTypes: ["text"],
      },
    });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("Record not found");
    expect((error as Error).message).toContain("record-42");
    expect(error).not.toHaveProperty("metadata.structuredContent");
    expect(JSON.stringify(error)).not.toContain("metadata");
    expect(JSON.stringify(error)).not.toContain("record-42");
  });

  it("returns a diagnostic for an MCP error with no usable content", async () => {
    const { callTool, client } = createMockClient();
    callTool.mockResolvedValue({
      isError: true,
      content: [{ type: "text", text: "  " }],
    });
    const tool = adaptMcpTool(
      { inputSchema: { type: "object" }, name: "read" },
      client,
    );
    await expect(
      tool.execute(
        {},
        {
          callId: "call",
          messageId: "msg",
          sessionId: "session",
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow("MCP tool execution failed");
  });

  it("forwards execution to the original MCP tool name", async () => {
    const { callTool, client } = createMockClient();
    const tool = adaptMcpTool(
      {
        inputSchema: { type: "object" },
        name: "search",
      },
      client,
    );
    const signal = new AbortController().signal;

    const result = await tool.execute(
      { query: "ohbaby" },
      {
        callId: "call-1",
        messageId: "message-1",
        sessionId: "session-1",
        signal,
      },
    );

    expect(callTool).toHaveBeenCalledWith(
      { arguments: { query: "ohbaby" }, name: "search" },
      { signal, timeout: 5000 },
    );
    expect(result).toMatchObject({
      metadata: {
        contentTypes: ["text"],
        server: "server-name",
        source: "mcp",
        tool: "search",
      },
      output: "tool result",
    });
  });
});

describe("transformMcpResult", () => {
  it("omits original media and retains link details and surrounding text", () => {
    const output = transformMcpResult(
      {
        content: [
          { text: "Line 1", type: "text" },
          { data: "abc123", mimeType: "image/png", type: "image" },
          { data: "audio123", mimeType: "audio/wav", type: "audio" },
          {
            type: "resource_link",
            uri: "mcp://records/42",
            name: "record",
            description: "recent",
            mimeType: "application/json",
          },
          {
            type: "resource_link",
            uri: "data:image/png;base64,hidden-inline-bytes",
            name: "thumbnail",
          },
          {
            resource: {
              text: "File text",
              uri: "file:///tmp/example.txt",
            },
            type: "resource",
          },
        ],
      },
      { serverName: "server", toolName: "mixed" },
    );

    expect(output.output).toContain("Line 1");
    expect(output.output).toContain("cannot view images");
    expect(output.output).not.toContain("abc123");
    expect(output.output).toContain("[Resource: file:///tmp/example.txt]");
    expect(output.output).toContain("File text");
    expect(output.output).toContain("cannot play audio");
    expect(output.output).not.toContain("audio123");
    expect(output.output).toContain(
      "[Resource: mcp://records/42]\nrecord\nrecent\napplication/json",
    );
    expect(output.output).toContain("[Resource: inline resource]\nthumbnail");
    expect(output.output).not.toContain("hidden-inline-bytes");
    expect(output.metadata).toMatchObject({
      contentTypes: [
        "text",
        "image",
        "audio",
        "resource_link",
        "resource_link",
        "resource",
      ],
      hasImage: true,
      server: "server",
      source: "mcp",
      tool: "mixed",
    });
  });

  it.each([3, 640 * 1024, 10 * 1024 * 1024 + 1])(
    "omits a %i-byte media mirror without losing neighbouring JSON or ordinary prose",
    (size) => {
      const encoded = Buffer.alloc(size, 250).toString("base64");
      const structured = {
        preview: `data:video/mp4;base64,${encoded}`,
        data: encoded,
        label: "clip",
        nested: [null, false, 7],
      };
      const text = JSON.stringify(structured, null, 2);
      const prose = "An unrelated data URL: data:video/mp4;base64,AAAA";
      const output =
        transformMcpResult(
          {
            content: [
              {
                type: "resource",
                resource: {
                  uri: "memo://clip",
                  mimeType: "video/mp4",
                  blob: encoded,
                },
              },
              { type: "text", text },
              { type: "text", text: prose },
            ],
            structuredContent: structured,
          },
          { serverName: "fixture", toolName: "media" },
        ).output ?? "";
      expect(output.includes(encoded)).toBe(false);
      expect(output).toContain('"label": "clip"');
      expect(output).toContain(prose);
      expect(output).not.toContain("Structured content:");
      expect(output.length).toBeLessThan(1000);
    },
  );

  it("recognizes a scalar media mirror and preserves normal prose containing the same letters", () => {
    const encoded = "AQI=";
    const result = transformMcpResult(
      {
        structuredContent: encoded,
        content: [
          { type: "audio", mimeType: "audio/wav", data: encoded },
          { type: "text", text: encoded },
          { type: "text", text: "Literal example AQI= is prose." },
        ],
      },
      { serverName: "s", toolName: "audio" },
    );
    expect(result.output?.split("\n")).not.toContain(encoded);
    expect(result.output).toContain("Literal example AQI= is prose.");
  });
  it("marks MCP error results in metadata for callers that inspect raw transforms", () => {
    expect(
      transformMcpResult(
        {
          content: [{ text: "MCP failed", type: "text" }],
          isError: true,
        },
        { serverName: "server", toolName: "bad" },
      ),
    ).toMatchObject({
      metadata: { isError: true, source: "mcp" },
      output: "MCP failed",
    });
  });

  it("appends distinct structured content once in the tool output", () => {
    const output = transformMcpResult(
      {
        content: [{ text: "structured result", type: "text" }],
        structuredContent: { count: 1, ids: ["result_1"] },
      },
      { serverName: "server", toolName: "search" },
    );

    expect(output).toMatchObject({
      metadata: {
        contentTypes: ["text"],
        server: "server",
        source: "mcp",
        tool: "search",
      },
      output:
        'structured result\nStructured content:\n{"count":1,"ids":["result_1"]}',
    });
  });
  it("deduplicates only equivalent complete JSON blocks within the comparison allowance", () => {
    const output = (text: string, structuredContent: unknown): string =>
      transformMcpResult(
        {
          content: [
            { type: "text", text: "summary" },
            { type: "text", text },
          ],
          structuredContent,
        },
        { serverName: "fixture", toolName: "read" },
      ).output ?? "";
    expect(
      output(' { "b": 2, "a": "hello  there" } ', { a: "hello  there", b: 2 }),
    ).not.toContain("Structured content:");
    expect(output('{"value":"a  b"}', { value: "a b" })).toContain(
      "Structured content:",
    );
    expect(output("[1,2]", [2, 1])).toContain("Structured content:");
    expect(output('{"n":9007199254740993}', { n: 9007199254740992 })).toContain(
      "Structured content:",
    );
    expect(output('{"n":0.10000000000000001}', { n: 0.1 })).toContain(
      "Structured content:",
    );
    expect(output('{"n":2,"n":1}', { n: 1 })).toContain("Structured content:");
    const annotation = { value: "a\uFFF9b" };
    const visible = output("summary", annotation).split(
      "Structured content:\n",
    )[1];
    expect(visible).not.toContain("\uFFF9");
    expect(JSON.parse(visible)).toEqual(annotation);
    const large = { a: "字".repeat(180_000), b: 1 };
    expect(output(JSON.stringify(large), large)).not.toContain(
      "Structured content:",
    );
    expect(output(JSON.stringify({ b: 1, a: large.a }), large)).toContain(
      "Structured content:",
    );
  });
});

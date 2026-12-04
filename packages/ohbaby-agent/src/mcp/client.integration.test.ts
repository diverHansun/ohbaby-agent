import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHostLocalEnvironment } from "../adapters/ui-runtime/host-local-environment.js";
import type { ToolExecutionContext } from "../core/tool-scheduler/types.js";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import {
  InMemoryTransport,
  SdkErrorCode,
  SdkHttpError,
} from "@modelcontextprotocol/client";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  fromJsonSchema,
  McpServer,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { McpServerConfig } from "../config/index.js";
import {
  McpClient,
  adaptMcpTool,
  createMcpResourceTool,
  McpConnectionError,
  type McpTransport,
  transformMcpResult,
} from "./index.js";

const identity = { name: "test-server", version: "1.0.0" };
const stdio = {
  command: "unused",
  args: [],
  enabled: true,
  timeout: 5_000,
  trust: true,
  type: "stdio",
} satisfies McpServerConfig;

async function startHttp(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("HTTP fixture needs a port");
  onTestFinished(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return `http://127.0.0.1:${String(address.port)}/mcp`;
}

describe("McpClient SDK integration", () => {
  it.each([
    { era: "modern", version: "2026-07-28", structuredContent: false },
    { era: "legacy", version: "2025-11-25", structuredContent: { ok: true } },
  ])(
    "discovers, calls and refreshes $era tools over the real SDK",
    async ({ era, version, structuredContent }) => {
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const server = new McpServer(identity);
      server.registerTool(
        "echo",
        {
          annotations: { readOnlyHint: true },
          description: "Echo input text",
          inputSchema: fromJsonSchema<{ text: string }>({
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          }),
        },
        ({ text }) => ({
          content: [{ text: `echo:${text}`, type: "text" }],
          structuredContent,
        }),
      );
      server.registerResource("memo", "memo://text", {}, () => ({
        contents: [{ uri: "memo://text", text: "memo body" }],
      }));
      server.registerPrompt("intro", {}, () => ({
        messages: [{ role: "user", content: { type: "text", text: "Hello" } }],
      }));
      const serving =
        era === "modern"
          ? serveStdio(() => server, {
              transport: serverTransport,
              legacy: "reject",
            })
          : (await server.connect(serverTransport), server);
      const client = new McpClient(
        "memory",
        { ...stdio, args: [] },
        {
          createTransport: () => clientTransport,
        },
      );
      onTestFinished(async () => {
        await client.disconnect();
        await serving.close();
      });

      const changed = vi.fn();
      client.onToolsChanged(changed);
      await client.connect();
      expect(client.getServerMetadata()).toMatchObject({
        protocolEra: era,
        protocolVersion: version,
      });
      expect(await client.listTools()).toMatchObject([
        {
          annotations: { readOnlyHint: true },
          description: "Echo input text",
          name: "echo",
        },
      ]);
      const result = await client.callTool({
        arguments: { text: "hello" },
        name: "echo",
      });
      expect(result).toMatchObject({
        content: [{ text: "echo:hello", type: "text" }],
        structuredContent,
      });
      const transformed = transformMcpResult(result, {
        serverName: "memory",
        toolName: "echo",
      });
      expect(transformed.output).toContain(
        `Structured content:\n${JSON.stringify(structuredContent)}`,
      );
      expect(transformed.metadata).not.toHaveProperty("structuredContent");
      await expect(client.listResources()).resolves.toMatchObject([
        { name: "memo", uri: "memo://text" },
      ]);
      await expect(client.readResource("memo://text")).resolves.toMatchObject({
        contents: [{ uri: "memo://text", text: "memo body" }],
      });
      await expect(client.listPrompts()).resolves.toMatchObject([
        { name: "intro" },
      ]);
      await expect(client.getPrompt("intro")).resolves.toMatchObject({
        messages: [{ role: "user", content: { type: "text", text: "Hello" } }],
      });

      server.registerTool("added", {}, () => ({ content: [] }));
      await vi.waitFor(() => {
        expect(changed).toHaveBeenCalledWith("memory");
      });
      expect((await client.listTools()).map(({ name }) => name)).toEqual([
        "echo",
        "added",
      ]);
    },
  );

  it.each(["modern", "legacy"] as const)(
    "preserves embedded media, source order and explicit resource reads on %s",
    async (era) => {
      const dir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-mcp-media-")),
      );
      const context: ToolExecutionContext = {
        sessionId: "test",
        messageId: "msg",
        callId: "call",
        signal: new AbortController().signal,
        environment: {
          ...createHostLocalEnvironment(dir),
          trustedRoots: () => [{ kind: "session-storage", path: dir }],
        },
      };
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
      const uri = "memo://movie";
      const contents = [{ uri, mimeType: "video/mp4", blob: "Ag==" }];
      const read = vi.fn(() => ({ contents }));
      const server = new McpServer(identity);
      server.registerResource("movie", uri, {}, read);
      server.registerTool(
        "media",
        {},
        (): CallToolResult => ({
          structuredContent: {
            thumb: `data:image/png;base64,${png}`,
            digest: "example",
            audio: { data: "AQ==" },
            video: { blob: "Ag==" },
          },
          content: [
            { type: "text", text: "picture" },
            { type: "image", mimeType: "image/png", data: png },
            { type: "text", text: "sound" },
            { type: "audio", mimeType: "audio/wav", data: "AQ==" },
            { type: "resource", resource: contents[0] },
            {
              type: "resource_link",
              uri,
              name: "movie",
              mimeType: "video/mp4",
            },
          ],
        }),
      );
      server.registerTool(
        "failed_media",
        {},
        (): CallToolResult => ({
          isError: true,
          content: [
            { type: "text", text: "failure detail" },
            { type: "audio", mimeType: "audio/wav", data: "AQ==" },
          ],
        }),
      );
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const serving =
        era === "modern"
          ? serveStdio(() => server, {
              transport: serverTransport,
              legacy: "reject",
            })
          : (await server.connect(serverTransport), server);
      const client = new McpClient("media", stdio, {
        createTransport: (): McpTransport => clientTransport,
      });
      onTestFinished(async () => {
        await client.disconnect();
        await serving.close();
        await fs.rm(dir, { recursive: true, force: true });
      });
      await client.connect();
      const definitions = await client.listTools();
      const named = (name: string): ReturnType<typeof adaptMcpTool> => {
        const definition = definitions.find((tool) => tool.name === name);
        if (!definition) throw new Error(name);
        return adaptMcpTool(definition, client);
      };
      const tool = named("media");
      const output = await tool.execute({}, context);
      expect(output.media?.map((ref) => ref.mimeType)).toEqual([
        "image/png",
        "audio/wav",
        "video/mp4",
      ]);
      if (!output.media) throw new Error("Expected media from the tool");
      const [image, audio, video] = output.media;
      const structured = output.output?.split("Structured content:\n")[1] ?? "";
      expect(JSON.parse(structured)).toEqual({
        thumb: image.path,
        digest: "example",
        audio: { data: audio.path },
        video: { blob: video.path },
      });
      expect(output.output).not.toContain(png);

      expect((output.output ?? "").slice(0, image.afterText)).toContain(
        "picture",
      );
      expect(
        (output.output ?? "").slice(image.afterText, audio.afterText),
      ).toContain("sound");
      expect(
        (output.output ?? "").slice(audio.afterText, video.afterText),
      ).toContain(uri);
      expect((output.output ?? "").slice(video.afterText)).toContain(uri);
      expect(await fs.readFile(image.path)).toEqual(Buffer.from(png, "base64"));
      expect(await fs.readFile(audio.path)).toEqual(Buffer.from([1]));
      expect(await fs.readFile(video.path)).toEqual(Buffer.from([2]));
      expect(read).not.toHaveBeenCalled();
      const failure: unknown = await named("failed_media")
        .execute({}, context)
        .catch((error: unknown) => error);
      if (!(failure instanceof Error))
        throw new Error("Expected an MCP tool error");
      expect(failure.message).toContain("failure detail");
      expect(failure).toHaveProperty("media.0.mimeType", "audio/wav");
      expect(failure).toHaveProperty(
        "media.0.afterText",
        failure.message.length,
      );
      expect(Object.keys(failure)).not.toContain("media");
      const resource = createMcpResourceTool({
        readResource: (_server, requested) => client.readResource(requested),
      });
      const selected = await resource.execute(
        { server: "media", uri },
        context,
      );
      expect(read).toHaveBeenCalledTimes(1);
      if (!selected.media)
        throw new Error("Expected media from the explicit resource read");
      expect(await fs.readFile(selected.media[0].path)).toEqual(
        Buffer.from([2]),
      );
    },
  );

  it.each(["2026-07-28", "legacy"] as const)(
    "honors pinned protocol %s against a legacy server",
    async (protocol) => {
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const server = new McpServer(identity);
      server.registerTool("echo", {}, (): CallToolResult => ({ content: [] }));
      await server.connect(serverTransport);
      const send = vi.spyOn(clientTransport, "send");
      const client = new McpClient(
        "legacy",
        { ...stdio, protocol },
        {
          createTransport: (): McpTransport => clientTransport,
        },
      );
      onTestFinished(async () => {
        await client.disconnect();
        await server.close();
      });

      if (protocol === "legacy") {
        await client.connect();
        expect(client.getServerMetadata()).toMatchObject({
          protocolEra: "legacy",
        });
      } else {
        const connection = client.connect();
        await expect(connection).rejects.toBeInstanceOf(McpConnectionError);
        await expect(connection).rejects.toMatchObject({
          cause: { code: SdkErrorCode.EraNegotiationFailed },
        });
      }
      const methods = send.mock.calls.flatMap(([message]) =>
        "method" in message ? [message.method] : [],
      );
      expect(methods).toEqual(
        protocol === "legacy"
          ? ["initialize", "notifications/initialized", "tools/list"]
          : ["server/discover"],
      );
    },
  );

  it("does not retry a discover probe rejected with HTTP 401", async () => {
    const methods: (string | string[] | undefined)[] = [];
    const url = await startHttp((request, response) => {
      methods.push(request.headers["mcp-method"]);
      request.resume();
      response.writeHead(401).end();
    });
    const client = new McpClient("http", {
      url,
      type: "http",
      enabled: true,
      trust: false,
      timeout: 5_000,
    });
    onTestFinished(() => client.disconnect());

    const connection = client.connect();
    await expect(connection).rejects.toBeInstanceOf(McpConnectionError);
    await expect(connection).rejects.toMatchObject({
      cause: expect.any(SdkHttpError) as unknown,
    });
    await expect(connection).rejects.toMatchObject({ cause: { status: 401 } });
    expect(methods).toEqual(["server/discover"]);
  });

  it("cancels an in-flight tool call on both ends of the SDK connection", async () => {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const started = vi.fn();
    const cancelled = vi.fn();
    const server = new McpServer(identity);
    server.registerTool(
      "pending",
      {},
      ({ mcpReq: { signal } }) =>
        new Promise<CallToolResult>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              cancelled();
              resolve({ content: [] });
            },
            { once: true },
          );
          started();
        }),
    );
    const serving = serveStdio(() => server, {
      transport: serverTransport,
      legacy: "reject",
    });
    const client = new McpClient("cancellation", stdio, {
      createTransport: (): McpTransport => clientTransport,
    });
    onTestFinished(async () => {
      await client.disconnect();
      await serving.close();
    });

    await client.connect();
    const controller = new AbortController();
    const result = client.callTool(
      { name: "pending" },
      {
        signal: controller.signal,
      },
    );
    void result.catch(() => undefined);
    await vi.waitFor(() => {
      expect(started).toHaveBeenCalledOnce();
    });
    controller.abort(new Error("test cancelled the call"));
    await expect(result).rejects.toThrow("test cancelled the call");
    await vi.waitFor(() => {
      expect(cancelled).toHaveBeenCalledOnce();
    });
  });

  it.each(["paged", "looping", "invalid-schema"])(
    "handles %s tool discovery using the installed SDK",
    async (mode) => {
      const looping = mode === "looping";
      const inputSchema: Tool["inputSchema"] = {
        type: "object",
        oneOf: [{ required: ["path"] }, { required: ["id"] }],
      };
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const server = new McpServer(identity, { capabilities: { tools: {} } });
      const cursors: (string | undefined)[] = [];
      server.server.setRequestHandler("tools/list", (request) => {
        const cursor = request.params?.cursor;
        cursors.push(cursor);
        const page = cursor === "page2" ? 2 : cursor === "page3" ? 3 : 1;
        return {
          tools: [
            {
              name: `page${String(page)}`,
              inputSchema:
                mode === "invalid-schema"
                  ? ({} as Tool["inputSchema"])
                  : page === 2
                    ? inputSchema
                    : { type: "object" },
            },
          ],
          ...(page < 3 || looping
            ? { nextCursor: page === 2 ? "page3" : "page2" }
            : {}),
        };
      });
      const serving = serveStdio(() => server, {
        transport: serverTransport,
        legacy: "reject",
      });
      const client = new McpClient(
        "paged",
        { ...stdio, args: [] },
        {
          createTransport: () => clientTransport,
        },
      );
      onTestFinished(async () => {
        await client.disconnect();
        await serving.close();
      });
      if (mode === "invalid-schema") {
        await expect(client.connect()).rejects.toBeInstanceOf(
          McpConnectionError,
        );
        expect(client.getStatus()).toMatchObject({ status: "failed" });
      } else if (looping) {
        const error: unknown = await client
          .connect()
          .catch((failure: unknown) => failure);
        expect(client.getStatus()).toMatchObject({ status: "failed" });
        expect(error).toMatchObject({
          cause: {
            cause: { code: SdkErrorCode.ListPaginationExceeded },
          },
        });
        expect(cursors).toHaveLength(64);
      } else {
        await client.connect();
        expect((await client.listTools()).map(({ name }) => name)).toEqual([
          "page1",
          "page2",
          "page3",
        ]);
        expect((await client.listTools())[1].inputSchema).toEqual(inputSchema);
        expect(cursors).toEqual([undefined, "page2", "page3"]);
      }
    },
  );

  it("keeps SDK output validation after a tool list refresh", async () => {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const server = new McpServer(identity, {
      capabilities: { tools: { listChanged: true } },
    });
    let tools: Tool[] = [{ name: "initial", inputSchema: { type: "object" } }];
    server.server.setRequestHandler("tools/list", () => ({ tools }));
    server.server.setRequestHandler("tools/call", () => ({
      content: [],
      structuredContent: { amount: "wrong" },
    }));
    const serving = serveStdio(() => server, {
      transport: serverTransport,
      legacy: "reject",
    });
    const client = new McpClient(
      "validation",
      { ...stdio, args: [] },
      {
        createTransport: () => clientTransport,
      },
    );
    onTestFinished(async () => {
      await client.disconnect();
      await serving.close();
    });
    await client.connect();
    const changed = vi.fn();
    client.onToolsChanged(changed);
    tools = [
      {
        name: "checked",
        inputSchema: { type: "object" },
        outputSchema: {
          type: "object",
          properties: { amount: { type: "number" } },
          required: ["amount"],
        },
      },
    ];
    await server.server.sendToolListChanged();
    await vi.waitFor(() => {
      expect(changed).toHaveBeenCalled();
    });
    expect((await client.listTools()).map(({ name }) => name)).toEqual([
      "checked",
    ]);
    await expect(client.callTool({ name: "checked" })).rejects.toThrow(
      /structured content does not match/i,
    );
  });

  it("sends modern HTTP routing headers and receives a tool change over the actual HTTP transport", async () => {
    let added = false;
    const mirroredText = { type: "string" as const, "x-mcp-header": "Text" };
    const handler = createMcpHandler(
      () => {
        const server = new McpServer(identity, {
          capabilities: { tools: { listChanged: true } },
        });
        server.registerTool(
          "echo",
          {
            inputSchema: fromJsonSchema<{ text: string }>({
              type: "object",
              properties: { text: mirroredText },
              required: ["text"],
            }),
          },
          ({ text }) => ({ content: [{ text, type: "text" }] }),
        );
        if (added) server.registerTool("added", {}, () => ({ content: [] }));
        return server;
      },
      { legacy: "reject" },
    );
    const requests: Record<string, string | string[] | undefined>[] = [];
    const handle = toNodeHandler(handler);
    const url = await startHttp((request, response) => {
      requests.push(request.headers);
      void handle(request, response);
    });
    const client = new McpClient("http", {
      url,
      type: "http",
      enabled: true,
      trust: false,
      timeout: 5_000,
      headers: { "X-Mcp-Fixture": "custom" },
    });
    onTestFinished(async () => {
      await client.disconnect();
      await handler.close();
    });

    const changed = vi.fn();
    client.onToolsChanged(changed);
    await client.connect();
    expect(client.getServerMetadata()).toMatchObject({
      protocolEra: "modern",
      protocolVersion: "2026-07-28",
    });
    expect((await client.listTools()).map(({ name }) => name)).toEqual([
      "echo",
    ]);
    await expect(
      client.callTool({ name: "echo", arguments: { text: "mirrored" } }),
    ).resolves.toMatchObject({
      content: [{ type: "text", text: "mirrored" }],
    });
    expect(requests).toContainEqual(
      expect.objectContaining({
        "x-mcp-fixture": "custom",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "echo",
        "mcp-param-text": "mirrored",
      }),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({ "mcp-method": "subscriptions/listen" }),
    );
    added = true;
    handler.notify.toolsChanged();
    await vi.waitFor(() => {
      expect(changed).toHaveBeenCalledWith("http");
    });
    expect((await client.listTools()).map(({ name }) => name)).toContain(
      "added",
    );
  });

  it("retries a silent HTTP discover probe using the remaining deadline", async () => {
    const handler = createMcpHandler(() => {
      const server = new McpServer(identity);
      server.registerTool("legacy", {}, () => ({ content: [] }));
      return server;
    });
    const handle = toNodeHandler(handler);
    const probeClosed = vi.fn();
    const url = await startHttp((request, response) => {
      if (request.headers["mcp-method"] === "server/discover") {
        request.resume();
        response.once("close", probeClosed);
        return;
      }
      void handle(request, response);
    });
    const client = new McpClient("http", {
      url,
      type: "http",
      enabled: true,
      trust: false,
      timeout: 1_400,
    });
    onTestFinished(async () => {
      await client.disconnect();
      await handler.close();
    });
    await client.connect();
    expect(client.getServerMetadata()).toMatchObject({
      protocolEra: "legacy",
      protocolVersion: "2025-11-25",
    });
    expect((await client.listTools()).map(({ name }) => name)).toEqual([
      "legacy",
    ]);
    await vi.waitFor(() => {
      expect(probeClosed).toHaveBeenCalledTimes(1);
    });
  });

  it("connects to a legacy stdio server that exits on a discover probe", async () => {
    const script = `
      const readline = require("node:readline");
      const send = (id, result) => console.log(JSON.stringify({ jsonrpc:"2.0", id, result }));
      readline.createInterface({ input:process.stdin }).on("line", (line) => {
        const request = JSON.parse(line);
        if (request.method === "server/discover") process.exit(0);
        if (request.method === "initialize") send(request.id, {
          protocolVersion:"2025-11-25", capabilities:{ tools:{} }, serverInfo:{ name:"legacy",version:"1" }
        });
        if (request.method === "tools/list") send(request.id, {
          tools:[{ name:"old_tool",inputSchema:{ type:"object" } }]
        });
      });
    `;
    const client = new McpClient("legacy", {
      ...stdio,
      command: process.execPath,
      args: ["-e", script],
    });
    onTestFinished(() => client.disconnect());
    await client.connect();
    expect(client.getServerMetadata()).toMatchObject({ protocolEra: "legacy" });
    expect((await client.listTools()).map(({ name }) => name)).toEqual([
      "old_tool",
    ]);
  });
});

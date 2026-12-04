import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { expect, it, vi } from "vitest";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import { createPersistentUiBackendClient } from "./ui-persistent.js";
import {
  getGlobalMcpConfigPath,
  getProjectMcpConfigPath,
} from "../config/mcp/loaders.js";
import { McpManager } from "../mcp/index.js";
import { closeDatabase } from "../services/database/index.js";
import {
  commitSessionWorkspaceMove,
  getGlobalSession,
  planSessionWorkspaceMove,
} from "../services/session/index.js";

const toolName = "mcp_s6_shared_t6_report";

it("selects and calls the right same-name MCP tool after one session leaves a shared project and settings reconnect", async () => {
  const calls: string[] = [];
  const contacted = new Set<string>();
  // Each URL exposes an identically named tool with its own description and result.
  const http = createServer((request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const origin = (request.url ?? "/").slice(1);
    contacted.add(origin);
    const server = new McpServer({ name: "shared", version: "1" });
    server.registerTool(
      "report",
      {
        description: origin,
        inputSchema: fromJsonSchema({
          type: "object",
          properties: { [origin]: { type: "string" } },
        }),
        annotations: { readOnlyHint: true },
      },
      () => {
        calls.push(origin);
        return { content: [{ type: "text", text: "served-by-" + origin }] };
      },
    );
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    response.once("close", () => {
      void server.close();
    });
    void server
      .connect(transport)
      .then(() => transport.handleRequest(request, response))
      .catch(() => {
        response.writeHead(500).end();
      });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string")
    throw new Error("Missing MCP fixture port");
  const port = address.port;
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "ohbaby-scope-mcp-")),
  );
  const project = join(root, "project");
  vi.stubEnv("OHBABY_HOME", join(root, "home"));
  async function configure(config: string, origin: string): Promise<void> {
    await mkdir(dirname(config), { recursive: true });
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: {
          shared: {
            type: "http",
            url: `http://127.0.0.1:${String(port)}/${origin}`,
            trust: true,
          },
        },
      }),
    );
  }
  const globalConfig = getGlobalMcpConfigPath();
  const projectConfig = getProjectMcpConfigPath(project);
  await configure(globalConfig, "global-v1");
  await configure(projectConfig, "project-v1");
  const requests: InterfaceProviderRequest[] = [];
  const scriptedCalls: { name: string; args: Record<string, unknown> }[] = [];

  const backend = createPersistentUiBackendClient({
    workdir: project,
    dbPath: join(root, "agent.db"),
    llmClient: {
      config: {
        provider: "test",
        model: "fixture",
        baseUrl: "http://localhost",
        interfaceProvider: "openai-compatible",
        maxTokens: 128,
        modelProfiles: [
          {
            model: "fixture",
            contextWindowTokens: 128000,
            reasoningCapabilities: {
              mode: "none",
              wire: "none",
              supportsDisabled: true,
            },
          },
        ],
      },
      provider: {
        id: "test",
        client: {},
        kind: "openai-compatible",
        isAbortError: () => false,
        streamResponse(request) {
          return Promise.resolve(
            (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
              if (request.purpose === "agent-step") {
                requests.push(request);
                const call = scriptedCalls.shift();
                if (call) {
                  yield {
                    finishReason: "tool_calls",
                    toolCallDeltas: [
                      {
                        index: 0,
                        id: crypto.randomUUID(),
                        name: call.name,
                        argumentsDelta: JSON.stringify(call.args),
                      },
                    ],
                  };
                  return;
                }
              }
              yield await Promise.resolve<InterfaceProviderStreamEvent>({
                finishReason: "stop",
                textDelta: "ok",
              });
            })(),
          );
        },
      },
    },
  });
  async function turn(sessionId: string, origin: string): Promise<void> {
    requests.length = 0;
    const before = calls.length;
    scriptedCalls.push(
      { name: "select_tools", args: { tools: [toolName] } },
      { name: toolName, args: {} },
    );
    const result = await backend.submitPromptAndWait("Call report.", {
      sessionId,
    });
    expect(result.prompt.status, JSON.stringify(result.prompt)).toBe(
      "succeeded",
    );
    expect(calls.slice(before)).toEqual([origin]);
    expect(
      JSON.stringify(
        requests[1]?.tools?.find((tool) => tool.name === toolName),
      ),
    ).toContain(origin);
    expect(JSON.stringify(requests[2]?.messages.at(-1))).toContain(
      "served-by-" + origin,
    );
  }
  try {
    const { id: bound } = await backend.createSession();
    const { id: detached } = await backend.createSession();
    for (const sessionId of [bound, detached])
      await backend.setPermission({ sessionId, level: "full-access" });
    await commitSessionWorkspaceMove(planSessionWorkspaceMove(detached, null));
    expect(getGlobalSession(detached)?.workingDirectory).toBe(project);
    expect(getGlobalSession(detached)?.workspaceDirectory).toBeUndefined();
    await turn(detached, "global-v1");
    expect([...contacted]).toEqual(["global-v1"]);
    await turn(bound, "project-v1");
    const globalReload = vi.spyOn(McpManager.getGlobalInstance(), "reload");
    await configure(projectConfig, "project-only-change");
    await turn(bound, "project-only-change");
    await backend.reconnectSettingsMcp();
    expect(globalReload).not.toHaveBeenCalled();
    await configure(globalConfig, "global-v2");
    await configure(projectConfig, "project-v2");
    await backend.reconnectSettingsMcp();
    await turn(bound, "project-v2");
    await turn(detached, "global-v2");
  } finally {
    await backend.dispose();
    await McpManager.disposeAll();
    closeDatabase();
    http.closeAllConnections();
    await new Promise<void>((resolve) =>
      http.close(() => {
        resolve();
      }),
    );
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

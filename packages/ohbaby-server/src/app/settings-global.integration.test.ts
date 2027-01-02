import { createServer } from "node:http";
import { createWebTools } from "../../../ohbaby-agent/src/tools/web.js";
import {
  getSearchConfig,
  toSearchProviderConfig,
  _SearchConfigManager,
} from "../../../ohbaby-agent/src/config/tools/search/index.js";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInProcessUiBackendClient,
  ensureDefaultDirectory,
} from "ohbaby-agent";
import { McpManager } from "../../../ohbaby-agent/src/mcp/index.js";
import { createDaemonHttpServer } from "../runtime/daemon/server.js";
import { createRemoteUiBackendClient } from "../protocols/jsonrpc/client.js";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
  LLMClientInstance,
} from "ohbaby-llm";
import type {
  UiEvent,
  UiSettingsErrorResponse,
  UiSettingsMcpServerUpdate,
  UiSettingsMcpStatusResponse,
} from "ohbaby-sdk";

let root: string;
let home: string;
const backends = new Map<
  string,
  ReturnType<typeof createInProcessUiBackendClient>
>();
const requests = new Map<string, InterfaceProviderRequest[]>();
const runGates = new Map<string, { entered(): void; wait: Promise<void> }>();
const streams: { abort: AbortController; done: Promise<void> }[] = [];
let server: ReturnType<typeof createDaemonHttpServer> | undefined;
function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null)
    throw new Error("Missing test fixture");
  return value;
}
async function json(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}
function backend(
  workdir: string,
): ReturnType<typeof createInProcessUiBackendClient> {
  const captured: InterfaceProviderRequest[] = [];
  requests.set(workdir, captured);
  const llmClient: LLMClientInstance = {
    config: {
      provider: "local",
      model: "fixed",
      baseUrl: "http://localhost.invalid/v1",
      interfaceProvider: "openai-compatible",
      maxTokens: 128,
      temperature: 0,
      modelProfiles: [
        {
          model: "fixed",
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
      id: "local",
      kind: "openai-compatible",
      client: {},
      isAbortError: () => false,
      streamResponse(
        request,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        const title = JSON.stringify(request).includes(
          "Write a short conversation title",
        );
        if (!title) captured.push(request);
        return Promise.resolve(
          (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
            const gate = runGates.get(workdir);
            if (!title && gate) {
              gate.entered();
              await gate.wait;
            }
            yield { textDelta: "Done", finishReason: "stop" as const };
          })(),
        );
      },
    },
  };
  const result = createInProcessUiBackendClient({ workdir, llmClient });
  backends.set(workdir, result);
  return result;
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "settings-global-")));
  home = join(root, "global");
  vi.stubEnv("OHBABY_HOME", home);
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("USERPROFILE", join(root, "home"));
  vi.stubEnv("CODEX_HOME", join(root, "codex"));
  vi.stubEnv("TAVILY_API_KEY", undefined);
  await mkdir(join(root, "a"));
  server = createDaemonHttpServer({
    backend: backend(join(root, "a")),
    createWorkspaceBackend: backend,
    scopeRoot: join(root, "a"),
    port: 0,
    authToken: "test-token",
    packageVersion: "test-version",
    diagnosticsFile: join(root, "logs/daemon/log.jsonl"),
  });
  await server.start();
});
afterEach(async () => {
  for (const stream of streams.splice(0)) {
    stream.abort.abort();
    await stream.done;
  }
  runGates.clear();
  _SearchConfigManager.resetInstance();
  await server?.stop();
  server = undefined;
  await Promise.all([...backends.values()].map((b) => b.dispose()));
  backends.clear();
  requests.clear();
  await McpManager.disposeAll();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});
function request(
  route: string,
  method = "GET",
  body?: unknown,
  directory?: string,
): Promise<Response> {
  return fetch(`${required(server).url}/v1/settings/${route}`, {
    method,
    headers: {
      authorization: "Bearer test-token",
      ...(directory ? { "x-ohbaby-directory": directory } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
it("T11 reads and atomically sets global history, broadcasting only successful writes", async () => {
  const directory = join(root, "a");
  const events: UiEvent[] = [];
  required(backends.get(directory)).subscribeEvents((event) => {
    if (event.type === "settings.changed") events.push(event);
  });
  const file = join(home, "tools", "history.json");
  const get = async (enabled: boolean): Promise<void> => {
    const response = await request("history");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, enabled });
  };
  await get(false);
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  const result = await request("history", "PUT", { enabled: true });
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ ok: true, enabled: true });
  await get(true);
  const saved = await readFile(file, "utf8");
  expect(JSON.parse(saved)).toEqual({ enabled: true });
  for (const invalid of [
    {},
    "true",
    { enabled: "true" },
    { enabled: true, extra: true },
  ]) {
    expect((await request("history", "PUT", invalid)).status).toBe(400);
    expect(await readFile(file, "utf8")).toBe(saved);
  }
  expect(events).toEqual([{ type: "settings.changed", domains: ["history"] }]);
  await writeFile(file, "{");
  const corrupt = await request("history");
  expect(corrupt.status).toBe(500);
  expect(await corrupt.json()).toMatchObject({
    error: { code: "SETTINGS_ACCESS_FAILED" },
  });
  const repaired = await request("history", "PUT", { enabled: false });
  expect(repaired.status).toBe(200);
  expect(await repaired.json()).toEqual({ ok: true, enabled: false });
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ enabled: false });
  expect(events).toEqual(
    Array.from({ length: 2 }, () => ({
      type: "settings.changed",
      domains: ["history"],
    })),
  );
  await get(false);
});
async function eventStream(
  directory: string,
  clientId: string,
): Promise<() => string> {
  const headers = {
    authorization: "Bearer test-token",
    "x-ohbaby-directory": directory,
    "content-type": "application/json",
  };
  const registration = await fetch(`${required(server).url}/v1/clients`, {
    method: "POST",
    headers,
    body: JSON.stringify({ clientId }),
  });
  expect(registration.status).toBe(200);
  const abort = new AbortController();
  const response = await fetch(`${required(server).url}/v1/events`, {
    headers: { ...headers, "x-ohbaby-client-id": clientId },
    signal: abort.signal,
  });
  expect(response.status).toBe(200);
  const reader = required(response.body).getReader();
  let text = "";
  const done = (async (): Promise<void> => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += new TextDecoder().decode(chunk.value as Uint8Array);
      }
    } catch {
      /* abort closes the test stream */
    }
  })();
  streams.push({ abort, done });
  return () => text;
}
it("T8 T9 T10 exposes authorized header-free globals, field patches, safe errors and loaded overrides", async () => {
  expect(
    (await fetch(`${required(server).url}/v1/settings/about`)).status,
  ).toBe(401);
  const about = await request("about");
  expect(about.status).toBe(200);
  const aboutBody: unknown = await about.json();
  expect(aboutBody).not.toHaveProperty("defaultWorkspace");
  expect(aboutBody).toMatchObject({
    version: "test-version",
    ohbabyHome: home,
    defaultDirectory: await ensureDefaultDirectory(),
    diagnosticsFile: join(root, "logs/daemon/log.jsonl"),
    logDirectory: join(root, "logs/daemon"),
  });
  expect(backends.size).toBe(1);
  const search = await request("search", "PUT", {
    apiKey: "search-sentinel",
    baseUrl: "http://127.0.0.1:1",
    defaults: { maxResults: 9, topic: "news" },
  });
  expect(search.status).toBe(200);
  expect(await search.text()).not.toContain("search-sentinel");
  await request("search", "PUT", { defaults: { timeout: 15 }, baseUrl: null });
  expect(await (await request("search")).json()).toMatchObject({
    provider: "tavily",
    apiKeyConfigured: true,
    defaults: { maxResults: 9, topic: "news", timeout: 15 },
  });
  await json(join(root, "a/.ohbaby/mcp/settings.json"), {
    mcpServers: { shared: { command: "node", enabled: false } },
  });
  const result = await request("mcp/servers/shared", "PUT", {
    transport: "stdio",
    command: "node",
    enabled: false,
    env: { set: { TOKEN: "env-sentinel" } },
  });
  expect(result.status).toBe(200);
  const responseBody: unknown = await result.json();
  expect(JSON.stringify(responseBody)).not.toContain("env-sentinel");
  expect(responseBody).toMatchObject({
    envKeys: ["TOKEN"],
    overriddenIn: [join(root, "a")],
  });
  const httpSave = await request("mcp/servers/headers", "PUT", {
    transport: "http",
    url: "http://localhost:1",
    enabled: false,
    headers: { set: { Authorization: "header-sentinel" } },
  });
  expect(httpSave.status).toBe(200);
  expect(await httpSave.text()).not.toContain("header-sentinel");
  const listed = await (await request("mcp/servers")).text();
  expect(listed).not.toMatch(/env-sentinel|header-sentinel/);
  expect((await request("mcp/servers/headers", "DELETE")).status).toBe(200);
  const before = await readFile(join(home, "mcp/settings.json"), "utf8");
  const invalid = await request("mcp/servers/shared", "PUT", {
    includeTools: ["secret-sentinel"],
    excludeTools: ["secret-sentinel"],
  });
  expect(invalid.status).toBe(400);
  expect(await invalid.text()).not.toContain("secret-sentinel");
  expect(await readFile(join(home, "mcp/settings.json"), "utf8")).toBe(before);
  expect((await request("mcp/servers/no-such", "DELETE")).status).toBe(404);
  expect((await request("mcp/servers/shared", "DELETE")).status).toBe(200);
  expect(await (await request("mcp/servers")).json()).toEqual({
    ok: true,
    servers: [],
  });
  expect((await request("mcp/status")).status).toBe(400);
  expect(
    (await request("mcp/status", "GET", undefined, join(root, "a"))).status,
  ).toBe(200);
  // First-use reconnect initializes only MCP, without requiring a model runtime.
  expect(
    (await request("mcp/reconnect", "POST", undefined, join(root, "a"))).status,
  ).toBe(200);
  const oversized = await request("search", "PUT", {
    apiKey: "x".repeat(1024 * 1024),
  });
  expect(oversized.status).toBe(413);
});
it("reports old MCP transports and lets settings replace or delete them", async () => {
  const configPath = join(home, "mcp", "settings.json");
  const directory = join(root, "a");
  const old = {
    type: "sse",
    url: "https://mcp.example.test/sse?token=legacy-token",
    headers: { Authorization: "legacy-secret" },
  };
  await json(configPath, {
    mcpServers: {
      activeLegacy: old,
      disabledLegacy: { ...old, enabled: false },
      current: { command: "node", enabled: false },
    },
  });

  const listing = await request("mcp/servers");
  expect(listing.status).toBe(200);
  expect(await listing.json()).toMatchObject({
    ok: true,
    servers: [{ name: "current", transport: "stdio" }],
  });

  const status = await request("mcp/status", "GET", undefined, directory);
  expect(status.status).toBe(200);
  const statusText = await status.text();
  expect(statusText).not.toMatch(/legacy-token|legacy-secret/u);
  const statusBody = JSON.parse(statusText) as UiSettingsMcpStatusResponse;
  const active = statusBody.servers.find(({ name }) => name === "activeLegacy");
  expect(active).toMatchObject({
    status: "failed",
    unsupportedTransport: true,
  });
  expect(active?.error).toContain("Streamable HTTP");
  expect(active?.error).toContain(configPath);
  expect(active?.error).toContain("activeLegacy");
  expect(
    statusBody.servers.find(({ name }) => name === "disabledLegacy"),
  ).toEqual({
    name: "disabledLegacy",
    origin: "global",
    enabled: false,
    status: "disabled",
    unsupportedTransport: true,
    toolCount: 0,
    tools: [],
  });
  expect(
    statusBody.servers.find(({ name }) => name === "current")?.status,
  ).toBe("disabled");

  const originalFile = await readFile(configPath, "utf8");
  const invalid = await request("mcp/servers/current", "PUT", {
    transport: "sse",
    url: "https://mcp.example.test/sse?token=request-secret",
  });
  expect(invalid.status).toBe(400);
  const invalidText = await invalid.text();
  expect(invalidText).not.toContain("request-secret");
  const transportError = JSON.parse(invalidText) as UiSettingsErrorResponse;
  expect(transportError.error.code).toBe("VALIDATION_FAILED");
  expect(transportError.error.fields?.[0]?.path).toEqual(["transport"]);
  expect(transportError.error.fields?.[0]?.message).toContain(
    "Streamable HTTP",
  );
  expect(await readFile(configPath, "utf8")).toBe(originalFile);

  const missingReplacementUrl = await request(
    "mcp/servers/activeLegacy",
    "PUT",
    { transport: "http" },
  );
  expect(missingReplacementUrl.status).toBe(400);
  const urlError =
    (await missingReplacementUrl.json()) as UiSettingsErrorResponse;
  expect(urlError.error.code).toBe("VALIDATION_FAILED");
  expect(urlError.error.fields?.[0]?.path).toEqual(["url"]);
  expect(urlError.error.fields?.[0]?.message).toContain("Streamable HTTP");
  expect(await readFile(configPath, "utf8")).toBe(originalFile);

  const migrated = await request("mcp/servers/activeLegacy", "PUT", {
    transport: "http",
    url: "https://mcp.example.test/mcp",
    enabled: false,
  });
  expect(migrated.status).toBe(200);
  expect(await migrated.json()).toMatchObject({
    name: "activeLegacy",
    transport: "http",
  });
  expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({
    mcpServers: { disabledLegacy: { ...old, enabled: false } },
  });
  expect((await request("mcp/servers/disabledLegacy", "DELETE")).status).toBe(
    200,
  );
  const final = await request("mcp/servers");
  expect(final.status).toBe(200);
  expect(await final.json()).toMatchObject({
    servers: [
      { name: "activeLegacy", transport: "http" },
      { name: "current", transport: "stdio" },
    ],
  });
  expect(JSON.parse(await readFile(configPath, "utf8"))).not.toHaveProperty(
    "mcpServers.disabledLegacy",
  );
});

it("T13 T14 uses real stdio: save notifies A/B without reconnect, next rounds apply, C reads latest, and explicit reconnect waits for tools only in A", async () => {
  const a = join(root, "a");
  const b = join(root, "b");
  const c = join(root, "c");
  await mkdir(b);
  await mkdir(c);
  const fixture = join(root, "mcp.cjs");
  const connections = join(root, "connections");
  const gate = join(root, "release-tools");
  const entered = join(root, "listing");
  await writeFile(
    fixture,
    `const fs=require('node:fs'); const readline=require('node:readline');
const [log,version,gate,entered]=process.argv.slice(2); fs.appendFileSync(log,version+'\\n');
readline.createInterface({input:process.stdin}).on('line', async line=>{
 const request=JSON.parse(line); if(request.id===undefined)return;
 if(request.method==='tools/list' && gate) { fs.writeFileSync(entered,'ready'); while(!fs.existsSync(gate)) await new Promise(r=>setTimeout(r,5)); }
 const result=request.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:request.method==='tools/list'?{tools:[{name:version,description:'Tool '+version,inputSchema:{type:'object'}},{name:'filtered',inputSchema:{type:'object'}}]}:{};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\\n');
});`,
  );
  const patch = (
    version: string,
    paused = false,
  ): UiSettingsMcpServerUpdate => ({
    transport: "stdio",
    protocol: "legacy",
    command: process.execPath,
    args: [fixture, connections, version, ...(paused ? [gate, entered] : [])],
    excludeTools: ["filtered"],
    timeout: 5000,
  });
  expect(
    (await request("mcp/servers/tools", "PUT", patch("first"))).status,
  ).toBe(200);
  const daemon = required(server);
  if (!daemon.loadWorkspaceScopes) throw new Error("Expected workspace store");
  await daemon.loadWorkspaceScopes([b]);
  const streamA = await eventStream(a, "a-observer");
  const streamB = await eventStream(b, "b-observer");
  for (const directory of [a, b])
    expect(
      await (await request("mcp/status", "GET", undefined, directory)).json(),
    ).toMatchObject({
      servers: [{ toolCount: 1, tools: [{ mcpToolName: "first" }] }],
    });
  const eventsA: UiEvent[] = [];
  const eventsB: UiEvent[] = [];
  required(backends.get(a)).subscribeEvents((e) => {
    eventsA.push(e);
  });
  required(backends.get(b)).subscribeEvents((e) => {
    eventsB.push(e);
  });
  const count = async (): Promise<number> =>
    (await readFile(connections, "utf8")).trim().split("\n").length;
  expect(await count()).toBe(2);
  await request("mcp/servers/tools", "PUT", patch("second"));
  for (const events of [eventsA, eventsB])
    expect(events).toContainEqual({
      type: "settings.changed",
      domains: ["mcp"],
    });
  await vi.waitFor(() => {
    for (const text of [streamA(), streamB()]) {
      expect(text).toContain("settings.changed");
      expect(text).toContain('"domains":["mcp"]');
    }
  });
  for (const directory of [a, b])
    expect(
      await (await request("mcp/status", "GET", undefined, directory)).json(),
    ).toMatchObject({ servers: [{ tools: [{ mcpToolName: "first" }] }] });
  expect(await count()).toBe(2);
  for (const directory of [a, b]) {
    expect(
      (
        await required(backends.get(directory)).submitPromptAndWait(
          "List tools",
          {
            sessionId: directory === a ? "a-session" : "b-session",
          },
        )
      ).prompt.status,
    ).toBe("succeeded");
    expect(
      JSON.stringify(required(requests.get(directory)).at(-1)?.tools),
    ).toContain("second");
  }
  expect(await count()).toBe(4);
  expect((await request("mcp/status", "GET", undefined, c)).status).toBe(200);
  expect(await count()).toBe(5);
  await request("search", "PUT", { apiKey: "notified-key" });
  for (const events of [eventsA, eventsB]) {
    expect(events).toContainEqual({
      type: "settings.changed",
      domains: ["search"],
    });
    expect(events.some((e) => e.type === "model.invalidated")).toBe(false);
  }
  await required(backends.get(a)).notifySettingsChanged(["model"]);
  expect(eventsA.some((e) => e.type === "model.invalidated")).toBe(true);
  await vi.waitFor(() => {
    expect(streamA()).toContain("model.invalidated");
  });
  expect(streamB()).not.toContain("model.invalidated");
  await request("mcp/servers/tools", "PUT", patch("third", true));
  let returned = false;
  const reconnect = request("mcp/reconnect", "POST", undefined, a).then(
    (response) => {
      returned = true;
      return response;
    },
  );
  await vi.waitFor(async () => {
    expect(await readFile(entered, "utf8")).toBe("ready");
  });
  expect(returned).toBe(false);
  const beforeRequests = required(requests.get(a)).length;
  const prompt = required(backends.get(a)).submitPromptAndWait(
    "After reconnect",
    { sessionId: "a-session" },
  );
  await new Promise((r) => setTimeout(r, 30));
  expect(required(requests.get(a)).length).toBe(beforeRequests);
  await writeFile(gate, "go");
  const response = await reconnect;
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    servers: [{ toolCount: 1, tools: [{ mcpToolName: "third" }] }],
  });
  expect((await prompt).prompt.status).toBe("succeeded");
  expect(JSON.stringify(required(requests.get(a)).at(-1)?.tools)).toContain(
    "third",
  );
  expect(await count()).toBe(6);
  expect(
    await (await request("mcp/status", "GET", undefined, b)).json(),
  ).toMatchObject({ servers: [{ tools: [{ mcpToolName: "second" }] }] });
  expect(await count()).toBe(6);
}, 20000);
it("T8 next real web_search request uses the newly saved URL, credentials and merged defaults", async () => {
  const observed: {
    url: string | undefined;
    authorization: string | undefined;
    body: unknown;
  }[] = [];
  const upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      observed.push({
        url: req.url,
        authorization: req.headers.authorization,
        body: JSON.parse(body) as unknown,
      });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          query: "test",
          images: [],
          response_time: 0,
          request_id: "local",
          results: [
            {
              title: "Local result",
              url: "http://example.test",
              content: "result",
              score: 1,
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const address = upstream.address();
  if (!address || typeof address === "string")
    throw new Error("Expected local listener");
  const url = `http://127.0.0.1:${String(address.port)}`;
  try {
    const tool = required(
      createWebTools({
        loadConfig: async () => toSearchProviderConfig(await getSearchConfig()),
      }).find((t) => t.name === "web_search"),
    );
    const context = {
      callId: "search",
      messageId: "message",
      sessionId: "session",
      signal: new AbortController().signal,
    };
    expect(
      (
        await request("search", "PUT", {
          apiKey: "old-key",
          baseUrl: `${url}/first`,
          defaults: { maxResults: 3, topic: "news" },
        })
      ).status,
    ).toBe(200);
    await tool.execute({ query: "first" }, context);
    expect(
      (
        await request("search", "PUT", {
          apiKey: "new-key",
          baseUrl: `${url}/second`,
          defaults: { maxResults: 7 },
        })
      ).status,
    ).toBe(200);
    await tool.execute({ query: "second" }, context);
    expect(observed).toMatchObject([
      {
        url: "/first/search",
        authorization: "Bearer old-key",
        body: { query: "first", max_results: 3, topic: "news" },
      },
      {
        url: "/second/search",
        authorization: "Bearer new-key",
        body: { query: "second", max_results: 7, topic: "news" },
      },
    ]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      upstream.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
});
it("T14 HTTP reconnect rejects an active turn with INSTANCE_BUSY then works after release", async () => {
  const a = join(root, "a");
  let enter!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  let release!: () => void;
  const wait = new Promise<void>((r) => {
    release = r;
  });
  runGates.set(a, { entered: enter, wait });
  const running = required(backends.get(a)).submitPromptAndWait(
    "Hold this turn",
    { sessionId: "busy" },
  );
  await entered;
  try {
    const response = await request("mcp/reconnect", "POST", undefined, a);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "INSTANCE_BUSY" },
    });
  } finally {
    release();
    await running;
  }
  expect((await request("mcp/reconnect", "POST", undefined, a)).status).toBe(
    200,
  );
});
it("does not mount global settings without InstanceStore", async () => {
  const single = createDaemonHttpServer({
    backend: required(backends.get(join(root, "a"))),
    port: 0,
    authToken: "test-token",
  });
  await single.start();
  try {
    expect(
      (
        await fetch(`${single.url}/v1/settings/about`, {
          headers: { authorization: "Bearer test-token" },
        })
      ).status,
    ).toBe(404);
  } finally {
    await single.stop();
  }
});
it.each([
  "https://credential-sentinel@example.test/search",
  "https://example.test/search?%74oken=credential%2Dsentinel",
])(
  "does not expose parsed URL credentials in successful search/MCP PUT and GET responses for %s",
  async (url) => {
    const searchSave = await request("search", "PUT", { baseUrl: url });
    const mcpSave = await request("mcp/servers/url", "PUT", {
      transport: "http",
      url,
      enabled: false,
    });
    const searchRead = await request("search");
    const mcpRead = await request("mcp/servers");
    for (const response of [searchSave, mcpSave, searchRead, mcpRead]) {
      expect(response.status).toBe(200);
      expect(await response.text()).not.toMatch(/credential(?:-|%2D)sentinel/i);
    }
    const savedSearch: unknown = JSON.parse(
      await readFile(join(home, "tools/search.json"), "utf8"),
    );
    const savedMcp: unknown = JSON.parse(
      await readFile(join(home, "mcp/settings.json"), "utf8"),
    );
    expect(savedSearch).toMatchObject({ baseUrl: url });
    expect(savedMcp).toMatchObject({ mcpServers: { url: { url } } });
  },
);
it.each([
  "https://example.test/mcp?auth=prefix-header-sentinel-suffix",
  "https://example.test/mcp?auth=prefix-header%2Dsentinel-suffix",
])(
  "masks known header credentials in successful MCP PUT/GET URL responses for %s",
  async (url) => {
    const savedResponse = await request("mcp/servers/known-secret", "PUT", {
      transport: "http",
      url,
      enabled: false,
      headers: { set: { "X-Api-Key": "header-sentinel" } },
    });
    for (const response of [savedResponse, await request("mcp/servers")]) {
      expect(response.status).toBe(200);
      expect(await response.text()).not.toMatch(/header(?:-|%2D)sentinel/i);
    }
    const saved: unknown = JSON.parse(
      await readFile(join(home, "mcp/settings.json"), "utf8"),
    );
    expect(saved).toMatchObject({
      mcpServers: {
        "known-secret": { url, headers: { "X-Api-Key": "header-sentinel" } },
      },
    });
  },
);

it("global model CRUD preserves independent ids and publishes candidate metadata changes to every loaded instance", async () => {
  const aEvents = await eventStream(join(root, "a"), "models-a");
  await mkdir(join(root, "b"));
  const bEvents = await eventStream(join(root, "b"), "models-b");
  const replies: import("node:http").ServerResponse[] = [];
  const upstream = createServer((_req, res) => {
    replies.push(res);
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", resolve),
  );
  const port = (upstream.address() as { port: number }).port;
  const profile = {
    provider: "team/work",
    model: "vendor/model",
    baseUrl: `http://127.0.0.1:${String(port)}/v1`,
    interfaceProvider: "openai-compatible",
    apiKey: "model-secret-sentinel",
  };
  try {
    const created = await request("models/profiles", "POST", profile);
    expect(created.status).toBe(200);
    const first =
      (await created.json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
    expect(first.active?.id).toBe(first.models[0].id);
    expect(first.models).toHaveLength(1);
    expect(JSON.stringify(first)).not.toContain("model-secret-sentinel");
    const second = (await (
      await request("models/profiles", "POST", { ...profile, label: "second" })
    ).json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
    expect(second.models).toHaveLength(2);
    expect(second.models[0].id).not.toBe(second.models[1].id);
    await vi.waitFor(() => {
      expect(replies).toHaveLength(2);
    });
    const beforeA = aEvents().length;
    const beforeB = bEvents().length;
    for (const reply of replies) {
      reply.setHeader("content-type", "application/json");
      reply.end(
        JSON.stringify({
          data: [
            { id: "vendor/model", context_length: 64000, reasoning: false },
          ],
        }),
      );
    }
    await vi.waitFor(() => {
      expect(aEvents().slice(beforeA)).toContain('"domains":["model"]');
      expect(bEvents().slice(beforeB)).toContain('"domains":["model"]');
      expect(aEvents().slice(beforeA)).toContain('"type":"model.invalidated"');
      expect(bEvents().slice(beforeB)).toContain('"type":"model.invalidated"');
    });
    const updated = (await (
      await request(`models/profiles/${first.models[0].id}`, "PATCH", {
        label: "edited",
        interfaceProvider: "openai-responses",
      })
    ).json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
    expect(updated.models[0].id).toBe(first.models[0].id);
    expect(updated.models[1].label).toBe("second");
    const selected = (await (
      await request("models/active", "POST", { id: second.models[1].id })
    ).json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
    expect(selected.active?.id).toBe(second.models[1].id);
    expect((await request("models/profiles/missing", "DELETE")).status).toBe(
      404,
    );
    expect(
      (
        await request("models/profiles", "POST", {
          ...profile,
          apiKeyEnv: "bad-env",
        })
      ).status,
    ).toBe(400);
    const removed = (await (
      await request(
        `models/providers/${encodeURIComponent(profile.provider)}`,
        "DELETE",
      )
    ).json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
    expect(removed.models).toEqual([]);
    expect(removed.active).toBeNull();
    const disk = JSON.parse(
      await readFile(join(home, "model.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(disk.apiConfig).toBeUndefined();
    expect(await readFile(join(home, ".env"), "utf8")).toContain(
      "model-secret-sentinel",
    );
    expect(
      (
        await request(
          `models/providers/${encodeURIComponent(profile.provider)}`,
          "DELETE",
        )
      ).status,
    ).toBe(404);
  } finally {
    for (const reply of replies) reply.end();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) =>
      upstream.close(() => {
        resolve();
      }),
    );
  }
});
it("writes a global subagent model independently of Default and validates its reasoning", async () => {
  const events = await eventStream(join(root, "a"), "subagent-settings");
  const route = {
    provider: "local",
    baseUrl: "http://localhost:1/v1",
    interfaceProvider: "openai-compatible",
  };
  await json(join(home, "model.json"), {
    schemaVersion: 2,
    activeProfileId: "chat",
    models: [
      { ...route, id: "chat", model: "chat-model" },
      {
        ...route,
        id: "fast",
        model: "fast-model",
        label: "Fast",
        reasoningCapabilities: {
          mode: "effort",
          wire: "openai",
          efforts: ["low"],
          supportsDisabled: false,
        },
      },
      { id: "legacy", model: "legacy-model", provider: "local" },
    ],
  });
  expect(await (await request("models")).json()).toMatchObject({
    subagent: null,
  });
  const unsupported = await request("models/subagent", "POST", {
    id: "fast",
    reasoning: { enabled: true, effort: "high" },
  });
  expect(unsupported.status).toBe(400);
  expect(await unsupported.json()).toMatchObject({
    error: {
      code: "VALIDATION_FAILED",
      fields: [{ path: ["reasoning", "effort"] }],
    },
  });
  for (const [input, status, code] of [
    [{}, 400, "VALIDATION_FAILED"],
    [{ id: "fast", reasoning: { enabled: "yes" } }, 400, "VALIDATION_FAILED"],
    [{ id: "missing" }, 404, "MODEL_NOT_FOUND"],
    [{ id: "legacy" }, 400, "MODEL_CONFIG_INCOMPLETE"],
  ] as const) {
    const response = await request("models/subagent", "POST", input);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
  const before = events().length;
  const selected = {
    id: "fast",
    model: "fast-model",
    provider: "local",
    label: "Fast",
    configurationComplete: true,
    reasoning: { enabled: true, effort: "low" },
  };
  const saved = await request("models/subagent", "POST", {
    id: selected.id,
    reasoning: selected.reasoning,
  });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    ok: true,
    active: { id: "chat" },
    subagent: selected,
  });
  expect(await (await request("models")).json()).toMatchObject({
    subagent: selected,
  });
  await vi.waitFor(() => {
    expect(events().slice(before)).toContain('"domains":["model"]');
  });
  const cleared = await request("models/subagent", "POST", {
    id: null,
    reasoning: { enabled: true, effort: "high" },
  });
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toMatchObject({
    active: { id: "chat" },
    subagent: null,
  });
  const remote = createRemoteUiBackendClient({
    authToken: "test-token",
    clientId: "subagent-settings-tui",
    directory: join(root, "a"),
    port: Number(new URL(required(server).url).port),
  });
  try {
    await expect(
      remote.selectSubagentModel({ entryId: "fast" }),
    ).resolves.toMatchObject({
      active: { id: "chat" },
      subagent: { id: "fast" },
    });
    expect(await (await request("models")).json()).toMatchObject({
      active: { id: "chat" },
      subagent: { id: "fast" },
    });
  } finally {
    await remote.dispose();
  }
});

it("returns MODEL_CONFIG_INCOMPLETE for legacy history and redacts successful model URLs", async () => {
  await json(join(home, "model.json"), {
    provider: "legacy",
    defaultModel: "active",
    apiConfig: { baseUrl: "http://localhost:1/v1" },
    llmParams: { maxTokens: 8192 },
    models: [{ id: "old", model: "history", contextWindowTokens: 12000 }],
  });
  const response = await request("models/active", "POST", { id: "old" });
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("MODEL_CONFIG_INCOMPLETE");
  const probe = await request("models/probe", "POST", { id: "old" });
  expect(probe.status).toBe(400);
  expect(await probe.json()).toMatchObject({
    ok: false,
    error: { code: "MODEL_CONFIG_INCOMPLETE" },
  });
  const saved = await request("models/profiles", "POST", {
    provider: "custom",
    model: "m",
    baseUrl: "http://url-secret@localhost:1/v1?%74oken=encoded-secret",
    interfaceProvider: "openai-compatible",
    apiKey: "key-secret",
  });
  expect(saved.status).toBe(200);
  const text = await saved.text();
  expect(text).not.toMatch(/url-secret|encoded-secret|key-secret/);
  const got = await (await request("models")).text();
  expect(got).not.toMatch(/url-secret|encoded-secret|key-secret/);
});

it("global target probes refresh and active selection reuses evidence through HTTP, emitting both model events without a directory header", async () => {
  const events = await eventStream(join(root, "a"), "probe-events");
  let posts = 0;
  let effort = "high";
  const upstream = createServer((req, res) => {
    if (req.method === "GET") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          data: [{ id: "probe-model", context_length: 48000 }],
        }),
      );
      return;
    }
    void (async (): Promise<void> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req)
        chunks.push(Buffer.from(chunk as Uint8Array));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        reasoning_effort?: string;
      };
      posts++;
      res
        .writeHead(
          body.reasoning_effort === effort || body.reasoning_effort === "none"
            ? 200
            : 400,
        )
        .end();
    })();
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", resolve),
  );
  try {
    const created = await request("models/profiles", "POST", {
      provider: "openai",
      model: "probe-model",
      baseUrl: `http://127.0.0.1:${String((upstream.address() as { port: number }).port)}/v1`,
      interfaceProvider: "openai-compatible",
      apiKeyEnv: null,
    });
    const saved =
      (await created.json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
    const id = saved.models[0].id;
    await vi.waitFor(async () => {
      const current = (await (
        await request("models")
      ).json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
      expect(current.models[0].contextWindowTokens).toBeUndefined();
      expect(current.models[0].detectedContextWindowTokens).toBe(48000);
      expect(current.models[0].effectiveContextWindowTokens).toBe(48000);
      expect(current.models[0].reasoning.status).toBe("identified");
    });
    expect(posts).toBe(8);
    const offset = events().length;
    const probed = await request("models/probe", "POST", { id });
    expect(probed.status).toBe(200);
    expect(await probed.json()).toMatchObject({
      ok: true,
      reasoning: {
        status: "identified",
        source: "active-probe",
        efforts: ["high"],
      },
    });
    expect(posts).toBe(16);
    expect(
      (
        (await (
          await request("models")
        ).json()) as import("ohbaby-sdk").UiSettingsModelsResponse
      ).active,
    ).toMatchObject({ id });
    await vi.waitFor(() => {
      expect(events().slice(offset)).toContain('"type":"settings.changed"');
      expect(events().slice(offset)).toContain('"domains":["model"]');
      expect(events().slice(offset)).toContain('"type":"model.invalidated"');
    });
    effort = "low";
    expect((await request("models/active", "POST", { id })).status).toBe(200);
    await vi.waitFor(async () => {
      const current = (await (
        await request("models")
      ).json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
      expect(current.active?.id).toBe(id);
      expect(current.models[0].contextDiscovery.status).toBe("identified");
      expect(current.models[0].reasoning.status).toBe("identified");
      expect(current.models[0].reasoning.efforts).toEqual(["high"]);
    });
    expect(posts).toBe(16);
    const refreshed = await request("models/probe", "POST", { id });
    expect(refreshed.status).toBe(200);
    expect(await refreshed.json()).toMatchObject({
      ok: true,
      reasoning: {
        status: "identified",
        source: "active-probe",
        efforts: ["low"],
      },
    });
    expect(posts).toBe(24);
    expect(
      (await request("models/probe", "POST", { id: "missing" })).status,
    ).toBe(404);
    expect((await request("models/probe", "POST", {})).status).toBe(400);
    expect(
      (
        await fetch(`${required(server).url}/v1/settings/models/probe`, {
          method: "POST",
          body: JSON.stringify({ id }),
        })
      ).status,
    ).toBe(401);
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) =>
      upstream.close(() => {
        resolve();
      }),
    );
  }
});

it("returns stable codes and value-free field errors on every global settings failure", async () => {
  const sentinel = "value-sentinel";
  const model = await request("models/profiles", "POST", {
    provider: "custom",
    model: "",
    baseUrl: `ftp://${sentinel}.example/v1`,
    interfaceProvider: sentinel,
    contextWindowTokens: -3,
  });
  expect(model.status).toBe(400);
  const modelText = await model.text();
  expect(modelText).not.toContain(sentinel);
  const modelBody = JSON.parse(
    modelText,
  ) as import("ohbaby-sdk").UiSettingsErrorResponse;
  expect(modelBody.error.code).toBe("VALIDATION_FAILED");
  expect(modelBody.error.fields).toEqual(
    expect.arrayContaining([
      { path: ["model"], message: "Required" },
      { path: ["baseUrl"], message: "Must be an http or https URL" },
      {
        path: ["interfaceProvider"],
        message:
          "Must be one of: openai-compatible, openai-responses, anthropic",
      },
      { path: ["contextWindowTokens"], message: "Must be greater than 0" },
    ]),
  );

  const search = await request("search", "PUT", {
    defaults: { timeout: 0, maxResults: 50, topic: sentinel },
  });
  expect(search.status).toBe(400);
  const searchText = await search.text();
  expect(searchText).not.toContain(sentinel);
  const searchBody = JSON.parse(
    searchText,
  ) as import("ohbaby-sdk").UiSettingsErrorResponse;
  expect(searchBody.error.code).toBe("VALIDATION_FAILED");
  expect(searchBody.error.fields).toEqual(
    expect.arrayContaining([
      { path: ["defaults", "timeout"], message: "Must be at least 1" },
      { path: ["defaults", "maxResults"], message: "Must be at most 20" },
    ]),
  );

  const patchMissing = await request("models/profiles/missing", "PATCH", {
    label: "x",
  });
  expect(patchMissing.status).toBe(404);
  expect(await patchMissing.json()).toMatchObject({
    error: { code: "MODEL_NOT_FOUND" },
  });
  const mcpMissing = await request("mcp/servers/no-such", "DELETE");
  expect(mcpMissing.status).toBe(404);
  expect(await mcpMissing.json()).toMatchObject({
    error: { code: "MCP_SERVER_NOT_FOUND" },
  });

  const unauthorized = await fetch(
    `${required(server).url}/v1/settings/models`,
  );
  expect(unauthorized.status).toBe(401);
  expect(await unauthorized.json()).toMatchObject({
    ok: false,
    error: { code: "UNAUTHORIZED" },
  });

  const url = `${required(server).url}/v1/settings/search`;
  const headers = {
    authorization: "Bearer test-token",
    "content-type": "application/json",
  };
  const invalidJson = await fetch(url, { method: "PUT", headers, body: "{" });
  expect(invalidJson.status).toBe(400);
  expect(await invalidJson.json()).toMatchObject({
    error: { code: "INVALID_JSON" },
  });
  const tooLarge = await fetch(url, {
    method: "PUT",
    headers,
    body: JSON.stringify({ baseUrl: "x".repeat(1024 * 1024 + 1) }),
  });
  expect(tooLarge.status).toBe(413);
  expect(await tooLarge.json()).toMatchObject({
    error: { code: "REQUEST_TOO_LARGE" },
  });

  await mkdir(join(home, "tools"), { recursive: true });
  await writeFile(join(home, "tools/search.json"), "{");
  const broken = await request("search");
  expect(broken.status).toBe(500);
  expect(await broken.json()).toMatchObject({
    error: { code: "SETTINGS_ACCESS_FAILED" },
  });
});

it("finishes an otherwise complete legacy entry without requiring a key", async () => {
  await json(join(home, "model.json"), {
    provider: "zenmux",
    defaultModel: "missing",
    apiConfig: { baseUrl: "http://localhost:1/v1" },
    llmParams: { maxTokens: 8192 },
    models: [
      {
        id: "legacy",
        provider: "zenmux",
        model: "history",
        baseUrl: "http://localhost:1/v1",
        interfaceProvider: "anthropic",
        contextWindowTokens: 12000,
      },
    ],
  });
  const before = (await (
    await request("models")
  ).json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
  const legacy = before.models.find((model) => model.model === "history");
  expect(legacy?.configurationComplete).toBe(false);
  const id = legacy?.id ?? "";
  // Saving an otherwise complete entry requires no key choice.
  const empty = (await (
    await request(`models/profiles/${id}`, "PATCH", {})
  ).json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
  expect(
    empty.models.find((model) => model.id === id)?.configurationComplete,
  ).toBe(true);
  const done = (await (
    await request(`models/profiles/${id}`, "PATCH", { apiKeyEnv: null })
  ).json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
  const entry = done.models.find((model) => model.id === id);
  expect(entry?.configurationComplete).toBe(true);
  expect(entry?.apiKeyConfigured).toBe(false);
  expect((await request("models/active", "POST", { id })).status).toBe(200);
});

it.each(["contextWindowTokens", "maxOutputTokens", "autoCompactWindowTokens"])(
  "rejects null %s on Create but accepts it as an explicit Patch clear",
  async (field) => {
    const profile = {
      provider: "numeric-contract",
      model: "no-network-model",
      baseUrl: "http://127.0.0.1:1/v1",
      interfaceProvider: "openai-compatible",
      apiKeyEnv: "MISSING_NUMERIC_CONTRACT_KEY",
    };
    vi.stubEnv("MISSING_NUMERIC_CONTRACT_KEY", undefined);
    const invalid = await request("models/profiles", "POST", {
      ...profile,
      [field]: null,
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      ok: false,
      error: { code: "VALIDATION_FAILED", fields: [{ path: [field] }] },
    });
    const created = await request("models/profiles", "POST", {
      ...profile,
      contextWindowTokens: 48000,
      autoCompactWindowTokens: 30000,
      maxOutputTokens: 4096,
    });
    expect(created.status).toBe(200);
    const saved =
      (await created.json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
    const id = required(
      saved.models.find((model) => model.provider === profile.provider),
    ).id;
    const omitted = await request(`models/profiles/${id}`, "PATCH", {
      label: "numeric intent preserved",
    });
    expect(omitted.status).toBe(200);
    const unchanged =
      (await omitted.json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
    expect(unchanged.models.find((model) => model.id === id)).toMatchObject({
      contextWindowTokens: 48000,
      autoCompactWindowTokens: 30000,
      maxOutputTokens: 4096,
    });
    const cleared = await request(`models/profiles/${id}`, "PATCH", {
      [field]: null,
    });
    expect(cleared.status).toBe(200);
    const current = (await (
      await request("models")
    ).json()) as import("ohbaby-sdk").UiSettingsModelsResponse;
    const model = required(current.models.find((entry) => entry.id === id));
    expect(model).not.toHaveProperty(field);
    expect(model).toMatchObject(
      field === "autoCompactWindowTokens"
        ? {
            effectiveContextWindowTokens: 48000,
            effectiveMaxOutputTokens: 4096,
          }
        : field === "contextWindowTokens"
          ? {
              effectiveContextWindowTokens: 1000000,
              maxOutputTokens: 4096,
              effectiveMaxOutputTokens: 4096,
            }
          : {
              contextWindowTokens: 48000,
              effectiveContextWindowTokens: 48000,
              effectiveMaxOutputTokens: 12000,
            },
    );
  },
);

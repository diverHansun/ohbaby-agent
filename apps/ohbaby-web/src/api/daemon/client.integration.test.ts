import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import {
  recoveryBinding,
  sessionViewFromSnapshot,
} from "./session-recovery.test-utils.js";
import { createBrowserDaemonClient } from "./client.js";
import { AUTO_RELOAD_STORAGE_KEY } from "./client-sync.js";
import { createOhbabyWebStore } from "../../store/store.js";
import { createOhbabyWebRuntime } from "../../runtime/index.js";
import type { OhbabyBootstrapConfig, WebSseEvent } from "./wire.js";

const encoder = new TextEncoder();

function sseFrame(event: WebSseEvent, id?: number): Uint8Array {
  return encoder.encode(
    `${id === undefined ? "" : `id: ${String(id)}\n`}event: ${event.type}\ndata: ${JSON.stringify(
      event,
    )}\n\n`,
  );
}

function createSseStream(
  start: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start });
}

function urlFromRequestInput(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  message: string,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 1_000) {
    if (predicate()) {
      return;
    }
    await delay(10);
  }
  throw new Error(message);
}

describe("ohbaby-web daemon client", () => {
  it("connects to the current session view and submits prompts", async () => {
    const requests: {
      readonly body?: string;
      readonly headers: Headers;
      readonly method: string;
      readonly url: string;
    }[] = [];
    let sseController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let commandCatalogVersion: "commands-v1" | "commands-v2" = "commands-v1";

    const fetchImpl: typeof fetch = (input, init = {}) => {
      const url = urlFromRequestInput(input);
      const headers = new Headers(init.headers);
      requests.push({
        body: typeof init.body === "string" ? init.body : undefined,
        headers,
        method: init.method ?? "GET",
        url,
      });

      if (url.endsWith("/v1/sessions/index"))
        return Promise.resolve(Response.json({ ok: true, sessions: [] }));
      if (url.endsWith("/v1/clients")) {
        return Promise.resolve(
          Response.json({ clientId: "client_web", ok: true }),
        );
      }
      if (url.endsWith("/v1/events")) {
        return Promise.resolve(
          new Response(
            createSseStream((controller) => {
              sseController = controller;
              controller.enqueue(
                sseFrame({
                  clientId: "client_web",
                  type: "hello",
                  ...recoveryBinding(),
                }),
              );
              controller.enqueue(
                sseFrame(
                  {
                    event: {
                      session: {
                        createdAt: "2026-06-12T00:00:00.000Z",
                        id: "session_1",
                        messages: [],
                        title: "Session",
                        updatedAt: "2026-06-12T00:00:00.000Z",
                      },
                      type: "session.updated",
                    },
                    type: "ui.event",
                  },
                  2,
                ),
              );
            }),
            {
              headers: { "content-type": "text/event-stream" },
            },
          ),
        );
      }
      if (new URL(url).pathname.endsWith("/view")) {
        return Promise.resolve(
          Response.json({
            ok: true,
            seqNum: 1,
            view: sessionViewFromSnapshot({
              activeSessionId: "session_1",
              permission: {
                level: "default",
                mode: "auto",
                sessionRules: [],
              },
              permissions: [],
              runs: [],
              sessions: [
                {
                  id: "session_1",
                  title: "Session",
                  createdAt: "2026",
                  updatedAt: "2026",
                  messages: [],
                  executionMode: "auto",
                  permissionLevel: "default",
                },
              ],
              status: { kind: "idle" },
            }),
          }),
        );
      }
      if (url.endsWith("/v1/prompts") || url.endsWith("/v1/prompts/images")) {
        return Promise.resolve(
          Response.json(
            {
              clientRequestId: "request_1",
              createdAt: "2026-06-12T00:00:00.000Z",
              ok: true,
              promptId: "prompt_1",
              sessionId: "session_1",
              status: "queued",
              userMessageId: "message_1",
            },
            { status: 202 },
          ),
        );
      }
      if (url.endsWith("/v1/prompts/prompt_1/completion")) {
        return Promise.resolve(
          Response.json({
            completion: {
              prompt: {
                clientRequestId: "request_1",
                createdAt: "2026-06-12T00:00:00.000Z",
                endedAt: "2026-06-12T00:00:01.000Z",
                promptId: "prompt_1",
                scopeKey: "/repo",
                sessionId: "session_1",
                status: "succeeded",
                text: "hi",
                updatedAt: "2026-06-12T00:00:01.000Z",
                userMessageId: "message_1",
              },
            },
            ok: true,
          }),
        );
      }
      if (url.endsWith("/v1/interactions/interaction_1/respond")) {
        return Promise.resolve(Response.json({ ok: true }));
      }
      if (url.endsWith("/v1/commands?surface=web")) {
        const commands =
          commandCatalogVersion === "commands-v1"
            ? [
                {
                  action: "executeCommand",
                  argumentMode: "argv",
                  category: "system",
                  description: "Show backend status",
                  executionKind: "passthrough",
                  id: "status",
                  path: ["status"],
                  source: "builtin",
                  surfaces: ["tui"],
                },
              ]
            : [
                {
                  action: "executeCommand",
                  argumentMode: "argv",
                  category: "system",
                  description: "Show backend status",
                  executionKind: "passthrough",
                  id: "status",
                  path: ["status"],
                  source: "builtin",
                  surfaces: ["tui"],
                },
                {
                  action: "executeCommand",
                  aliases: [["skill"]],
                  argumentMode: "argv",
                  category: "system",
                  description: "List skills",
                  executionKind: "passthrough",
                  id: "skills",
                  path: ["skills"],
                  source: "builtin",
                  surfaces: ["tui"],
                },
                {
                  acceptsArguments: true,
                  action: "executeCommand",
                  argumentMode: "raw",
                  category: "skill",
                  description: "Use Hansun knowledge base",
                  executionKind: "skill",
                  id: "skill.hansun-db",
                  path: ["hansun-db"],
                  source: "skill",
                  surfaces: ["tui"],
                },
              ];
        return Promise.resolve(
          Response.json({
            catalog: {
              commands,
              version: commandCatalogVersion,
            },
            ok: true,
          }),
        );
      }
      if (url.endsWith("/v1/commands")) {
        const invocation = JSON.parse(
          typeof init.body === "string" ? init.body : "{}",
        ) as {
          clientInvocationId: string;
          clientRequestId?: string;
          commandId: string;
        };
        return Promise.resolve(
          Response.json({
            ok: true,
            status: "completed",
            commandRunId: "command_1",
            clientInvocationId: invocation.clientInvocationId,
            outputCount: 0,
            eventCount: 0,
            ...(invocation.commandId.startsWith("skill.")
              ? {
                  promptReceipt: {
                    clientRequestId: invocation.clientRequestId,
                    promptId: "skill_prompt",
                    userMessageId: "skill_message",
                    sessionId: "session_1",
                    status: "queued",
                    createdAt: "2026-06-12T00:00:00.000Z",
                  },
                }
              : {}),
          }),
        );
      }
      if (url.endsWith("/v1/permission")) {
        return Promise.resolve(
          Response.json({
            ok: true,
            permission: {
              level: "full-access",
              mode: "plan",
              sessionRules: [],
            },
          }),
        );
      }
      if (url.endsWith("/v1/model") && (init.method ?? "GET") === "GET") {
        return Promise.resolve(
          Response.json({
            model: {
              baseUrl: "https://open.bigmodel.cn/api/paas/v4",
              interfaceProvider: "openai-compatible",
              model: "glm-4.7",
              provider: "zhipu",
            },
            ok: true,
          }),
        );
      }
      if (url.endsWith("/v1/sessions/session_1/context-window")) {
        return Promise.resolve(
          Response.json({
            ok: true,
            usage: {
              contextWindowRatio: 0.01,
              contextWindowTokens: 128_000,
              currentTokens: 1_000,
              estimatedAt: "2026-06-12T00:00:00.000Z",
              modelId: "glm-4.7",
              sessionId: "session_1",
            },
          }),
        );
      }
      if (url.endsWith("/v1/sessions/session_1/compact")) {
        return Promise.resolve(
          Response.json({
            compact: {
              sessionId: "session_1",
              status: "not-needed",
              usageAfter: {
                contextLimit: 128_000,
                currentTokens: 1_000,
                modelId: "glm-4.7",
                remainingTokens: 127_000,
                usageRatio: 0.01,
              },
              usageBefore: {
                contextLimit: 128_000,
                currentTokens: 1_000,
                modelId: "glm-4.7",
                remainingTokens: 127_000,
                usageRatio: 0.01,
              },
            },
            ok: true,
          }),
        );
      }
      if (url.endsWith("/v1/sessions/session_1/archive")) {
        return Promise.resolve(Response.json({ ok: true }));
      }
      return Promise.resolve(
        Response.json({ error: { message: "not found" } }, { status: 404 }),
      );
    };

    const config: OhbabyBootstrapConfig = {
      baseUrl: "http://127.0.0.1:4096",
      clientId: "client_web",
      directory: "/repo",
      startupIntent: { startupSessionMode: { type: "fresh" } },
      token: "token_1",
    };
    const runtime = createOhbabyWebRuntime(config, { fetch: fetchImpl });
    await runtime.ready;
    const client = runtime.client;
    if (!client) throw new Error("Expected an active browser client");

    expect(runtime.store.getSnapshot()).toMatchObject({
      connectionState: "live",
      currentModel: { model: "glm-4.7", provider: "zhipu" },
      view: {
        lastAppliedSeqNum: 0,
        snapshot: {
          sessions: [{ id: "session_1" }],
        },
      },
    });

    const receipt = await client.submitPromptAccepted("hi", {
      clientRequestId: "request_1",
      sessionId: "session_1",
    });
    expect(receipt).toEqual({
      clientRequestId: "request_1",
      createdAt: "2026-06-12T00:00:00.000Z",
      promptId: "prompt_1",
      sessionId: "session_1",
      status: "queued",
      userMessageId: "message_1",
    });
    expect(requests.at(-1)).toMatchObject({
      body: JSON.stringify({
        clientRequestId: "request_1",
        sessionId: "session_1",
        text: "hi",
      }),
      method: "POST",
      url: "http://127.0.0.1:4096/v1/prompts",
    });
    expect(requests.at(-1)?.headers.get("authorization")).toBe(
      "Bearer token_1",
    );
    // Browser-read images travel inline as raw base64; no client path.
    await client.submitPromptAccepted("", {
      clientRequestId: "request_1",
      sessionId: "session_1",
      images: [{ name: "a.png", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    });
    expect(new URL(String(requests.at(-1)?.url)).pathname).toBe(
      "/v1/prompts/images",
    );
    expect(JSON.parse(String(requests.at(-1)?.body))).toEqual({
      clientRequestId: "request_1",
      sessionId: "session_1",
      text: "",
      images: [{ name: "a.png", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    });
    await expect(client.waitForPrompt(receipt.promptId)).resolves.toMatchObject(
      { prompt: { status: "succeeded" } },
    );
    await client.respondInteraction("interaction_1", {
      choiceId: "choice_1",
      kind: "accepted",
    });
    expect(requests.at(-1)).toMatchObject({
      body: JSON.stringify({
        response: { choiceId: "choice_1", kind: "accepted" },
      }),
      method: "POST",
      url: "http://127.0.0.1:4096/v1/interactions/interaction_1/respond",
    });
    await expect(
      client.getSessionView?.({
        sessionId: "session_1",
        runtimeEpoch: "epoch",
        bindingGeneration: 1,
      }),
    ).resolves.toMatchObject({
      session: { id: "session_1" },
    });

    await client.setPermission({
      sessionId: "session_1",
      level: "full-access",
      mode: "plan",
    });
    const patch = requests.find(
      (request) =>
        request.method === "PATCH" && request.url.endsWith("/v1/permission"),
    );
    expect(JSON.parse(patch?.body ?? "null")).toEqual({
      sessionId: "session_1",
      level: "full-access",
      mode: "plan",
      context: {
        permissionEpoch: "epoch",
        rootSessionId: "session_1",
        bindingGeneration: 1,
      },
    });

    const catalog = await runtime.listWebCommands();
    expect(catalog.commands.map((command) => command.id)).toEqual(["status"]);

    await runtime.executeSlashCommand({
      sessionId: "session_1",
      text: "/status",
    });
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: "GET",
        url: "http://127.0.0.1:4096/v1/commands?surface=web",
      }),
    );
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      url: "http://127.0.0.1:4096/v1/commands",
    });
    const commandBody = JSON.parse(requests.at(-1)?.body ?? "{}") as Record<
      string,
      unknown
    >;
    expect(commandBody).toMatchObject({
      argv: [],
      commandId: "status",
      path: ["status"],
      raw: "/status",
      rawArgs: "",
      sessionId: "session_1",
      surface: "tui",
    });
    expect(commandBody.clientInvocationId).toEqual(expect.any(String));
    const beforeUnsupported = requests.length;
    await expect(
      runtime.executeSlashCommand({
        sessionId: "session_1",
        text: "/sessions",
      }),
    ).rejects.toThrow('Unknown command "/sessions"');
    expect(requests).toHaveLength(beforeUnsupported);
    commandCatalogVersion = "commands-v2";
    expect(sseController).toBeDefined();
    const delivered: string[] = [];
    const observationDiagnostic = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    runtime.store.setError("transport error must survive");
    client.subscribeEvents(() => {
      throw new Error("observer failed");
    });
    client.subscribeEvents((event) => {
      expect(runtime.store.getSnapshot().view.lastAppliedSeqNum).toBe(3);
      delivered.push(event.type);
    });
    expect(
      requests.filter((request) => request.url.endsWith("/v1/events")),
    ).toHaveLength(1);
    sseController?.enqueue(
      sseFrame(
        {
          event: {
            reason: "test",
            timestamp: Date.parse("2026-06-12T00:00:01.000Z"),
            type: "command.catalog.updated",
            version: "commands-v2",
          },
          type: "ui.event",
        },
        3,
      ),
    );
    try {
      await waitFor(
        () => runtime.store.getSnapshot().view.lastAppliedSeqNum === 3,
        "timed out waiting for catalog update event",
      );
      expect(delivered).toEqual(["command.catalog.updated"]);
      expect(runtime.store.getSnapshot().error).toBe(
        "transport error must survive",
      );
      expect(observationDiagnostic).toHaveBeenCalledWith(
        '{"stage":"event-subscriber","type":"ui.observation.failure"}',
      );
    } finally {
      observationDiagnostic.mockRestore();
    }
    await client.listCommands({ surface: "web" });
    const catalogRequestsAfterCommittedRefresh = requests.filter((request) =>
      request.url.endsWith("/v1/commands?surface=web"),
    ).length;
    sseController?.enqueue(
      sseFrame(
        {
          event: {
            reason: "duplicate",
            timestamp: Date.parse("2026-06-12T00:00:02.000Z"),
            type: "command.catalog.updated",
            version: "commands-v2",
          },
          type: "ui.event",
        },
        3,
      ),
    );
    await delay(20);
    expect(delivered).toEqual(["command.catalog.updated"]);
    await client.listCommands({ surface: "web" });
    expect(
      requests.filter((request) =>
        request.url.endsWith("/v1/commands?surface=web"),
      ),
    ).toHaveLength(catalogRequestsAfterCommittedRefresh);
    await runtime.executeSlashCommand({
      sessionId: "session_1",
      text: "/skills",
    });
    expect(
      requests.filter((request) =>
        request.url.endsWith("/v1/commands?surface=web"),
      ),
    ).toHaveLength(catalogRequestsAfterCommittedRefresh);
    const skillsBody = JSON.parse(requests.at(-1)?.body ?? "{}") as Record<
      string,
      unknown
    >;
    expect(skillsBody).toMatchObject({
      commandId: "skills",
      path: ["skills"],
      raw: "/skills",
      sessionId: "session_1",
    });
    await runtime.executeSlashCommand({
      sessionId: "session_1",
      text: "/skill",
    });
    const skillAliasBody = JSON.parse(requests.at(-1)?.body ?? "{}") as Record<
      string,
      unknown
    >;
    expect(skillAliasBody).toMatchObject({
      commandId: "skills",
      path: ["skills"],
      raw: "/skill",
      sessionId: "session_1",
    });
    await runtime.executeSlashCommand({
      sessionId: "session_1",
      text: "/hansun-db 查 X",
    });
    const skillBody = JSON.parse(requests.at(-1)?.body ?? "{}") as Record<
      string,
      unknown
    >;
    expect(skillBody).toMatchObject({
      argumentMode: "raw",
      argv: ["查", "X"],
      commandId: "skill.hansun-db",
      path: ["hansun-db"],
      raw: "/hansun-db 查 X",
      rawArgs: "查 X",
      sessionId: "session_1",
      surface: "tui",
    });

    await expect(client.getCurrentModel()).resolves.toMatchObject({
      model: "glm-4.7",
      provider: "zhipu",
    });
    // Model and search setup moved to the settings dialog (D18).
    await expect(
      client.connectModel({
        baseUrl: "https://open.bigmodel.cn/api/paas/v4",
        interfaceProvider: "openai-compatible",
        model: "glm-4.7",
        provider: "zhipu",
      }),
    ).rejects.toThrow("Settings");
    await expect(
      client.setSearchApiKey({ provider: "tavily" }),
    ).rejects.toThrow("Settings");
    expect(
      requests.some(
        (request) =>
          request.url.endsWith("/v1/settings/search-api-key") ||
          request.url.endsWith("/v1/model/context-window-probe") ||
          (request.method === "POST" && request.url.endsWith("/v1/model")),
      ),
    ).toBe(false);
    await expect(
      client.getContextWindowUsage({ sessionId: "session_1" }),
    ).resolves.toMatchObject({ sessionId: "session_1" });
    await expect(
      client.compactSession({
        force: true,
        sessionId: "session_1",
        instructions: "Keep the release number",
      }),
    ).resolves.toMatchObject({ sessionId: "session_1" });
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({
      force: true,
      instructions: "Keep the release number",
    });
    await expect(
      client.archiveSession({ sessionId: "session_1" }),
    ).resolves.toBeUndefined();
    expect(
      requests.some(
        (request) =>
          request.method === "PATCH" &&
          request.url.endsWith("/v1/sessions/session_1/archive"),
      ),
    ).toBe(true);
    expect(
      requests.some((request) => request.url.includes("/v1/snapshot")),
    ).toBe(false);
    sseController?.close();
    await runtime.dispose();
  });

  it("binds the native browser fetch implementation when no custom fetch is provided", async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    const nativeLikeFetch = function (
      this: typeof globalThis,
      input: RequestInfo | URL,
    ): Promise<Response> {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      const url = urlFromRequestInput(input);
      calls.push(url);
      if (url.endsWith("/v1/sessions/index"))
        return Promise.resolve(Response.json({ ok: true, sessions: [] }));
      if (url.endsWith("/v1/clients")) {
        return Promise.resolve(
          Response.json({ clientId: "client_web", ok: true }),
        );
      }
      if (url.endsWith("/v1/events")) {
        return Promise.resolve(
          new Response(
            createSseStream((controller) => {
              controller.enqueue(
                sseFrame({
                  clientId: "client_web",
                  type: "hello",
                  ...recoveryBinding(),
                }),
              );
              controller.close();
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
        );
      }
      if (new URL(url).pathname.endsWith("/view")) {
        return Promise.resolve(
          Response.json({
            ok: true,
            seqNum: 0,
            view: sessionViewFromSnapshot({
              activeSessionId: null,
              permission: {
                level: "default",
                mode: "auto",
                sessionRules: [],
              },
              permissions: [],
              runs: [],
              sessions: [],
              status: { kind: "idle" },
            }),
          }),
        );
      }
      if (url.endsWith("/v1/model")) {
        return Promise.resolve(Response.json({ model: null, ok: true }));
      }
      return Promise.resolve(
        Response.json({ error: { message: "not found" } }, { status: 404 }),
      );
    };

    try {
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        value: nativeLikeFetch,
      });

      const runtime = createOhbabyWebRuntime({
        baseUrl: "http://127.0.0.1:4096",
        clientId: "client_web",
        directory: "/repo",
        token: "token_1",
      });
      await runtime.ready;
      await runtime.dispose();

      expect(calls).toContain("http://127.0.0.1:4096/v1/clients");
      expect(calls).toContain("http://127.0.0.1:4096/v1/events");
      expect(calls.some((url) => new URL(url).pathname.endsWith("/view"))).toBe(
        true,
      );
    } finally {
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        value: originalFetch,
      });
    }
  });

  it("clears transient stream errors after the SSE connection returns live", async () => {
    const fetchImpl: typeof fetch = (input, init = {}) => {
      const url = urlFromRequestInput(input);
      if (url.endsWith("/v1/sessions/index"))
        return Promise.resolve(Response.json({ ok: true, sessions: [] }));
      if (url.endsWith("/v1/clients")) {
        return Promise.resolve(
          Response.json({ clientId: "client_web", ok: true }),
        );
      }
      if (url.endsWith("/v1/events")) {
        return Promise.resolve(
          new Response(
            createSseStream((controller) => {
              controller.enqueue(
                sseFrame({ message: "temporary warning", type: "error" }),
              );
              controller.enqueue(
                sseFrame({
                  clientId: "client_web",
                  type: "hello",
                  ...recoveryBinding(),
                }),
              );
              init.signal?.addEventListener(
                "abort",
                () => {
                  controller.close();
                },
                { once: true },
              );
            }),
            {
              headers: { "content-type": "text/event-stream" },
            },
          ),
        );
      }
      if (new URL(url).pathname.endsWith("/view")) {
        return Promise.resolve(
          Response.json({
            ok: true,
            seqNum: 0,
            view: sessionViewFromSnapshot({
              activeSessionId: null,
              permission: {
                level: "default",
                mode: "auto",
                sessionRules: [],
              },
              permissions: [],
              runs: [],
              sessions: [],
              status: { kind: "idle" },
            }),
          }),
        );
      }
      if (url.endsWith("/v1/model")) {
        return Promise.resolve(Response.json({ model: null, ok: true }));
      }
      return Promise.resolve(
        Response.json({ error: { message: "not found" } }, { status: 404 }),
      );
    };

    const runtime = createOhbabyWebRuntime(
      {
        baseUrl: "http://127.0.0.1:4096",
        clientId: "client_web",
        directory: "/repo",
        token: "token_1",
      },
      { fetch: fetchImpl },
    );
    await runtime.ready;

    expect(runtime.store.getSnapshot()).toMatchObject({
      connectionState: "live",
      error: null,
    });
    await runtime.dispose();
  });

  it("keeps transport controls and invalid sequences out of UiEvent subscribers", async () => {
    let sseController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let snapshotRequests = 0;
    const snapshot = {
      activeSessionId: null,
      permission: {
        level: "default",
        mode: "auto",
        sessionRules: [],
      },
      permissions: [],
      runs: [],
      sessions: [],
      status: { kind: "idle" },
    } as const;
    const fetchImpl: typeof fetch = (input) => {
      const url = urlFromRequestInput(input);
      if (url.endsWith("/v1/sessions/index"))
        return Promise.resolve(Response.json({ ok: true, sessions: [] }));
      if (url.endsWith("/v1/clients")) {
        return Promise.resolve(
          Response.json({ clientId: "client_web", ok: true }),
        );
      }
      if (url.endsWith("/v1/events")) {
        return Promise.resolve(
          new Response(
            createSseStream((controller) => {
              sseController = controller;
              controller.enqueue(
                sseFrame({
                  clientId: "client_web",
                  type: "hello",
                  ...recoveryBinding(),
                }),
              );
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
        );
      }
      if (new URL(url).pathname.endsWith("/view")) {
        snapshotRequests += 1;
        return Promise.resolve(
          Response.json({ ok: true, view: sessionViewFromSnapshot(snapshot) }),
        );
      }
      if (url.endsWith("/v1/model")) {
        return Promise.resolve(Response.json({ model: null, ok: true }));
      }
      return Promise.resolve(
        Response.json({ error: { message: "not found" } }, { status: 404 }),
      );
    };
    const runtime = createOhbabyWebRuntime(
      {
        baseUrl: "http://127.0.0.1:4096",
        clientId: "client_web",
        directory: "/repo",
        startupIntent: { startupSessionMode: { type: "fresh" } },
        token: "token_1",
      },
      { fetch: fetchImpl },
    );
    await runtime.ready;
    const client = runtime.client;
    if (!client) throw new Error("Expected an active browser client");
    const delivered: string[] = [];
    client.subscribeEvents((event) => {
      delivered.push(event.type);
    });

    sseController?.enqueue(
      sseFrame({
        clientId: "client_web",
        type: "hello",
        ...recoveryBinding(),
      }),
    );
    sseController?.enqueue(
      sseFrame({ message: "transport warning", type: "error" }),
    );
    sseController?.enqueue(
      sseFrame({
        event: { status: { kind: "idle" }, type: "runtime.updated" },
        type: "ui.event",
      }),
    );
    sseController?.enqueue(
      sseFrame(
        {
          event: { status: { kind: "idle" }, type: "runtime.updated" },
          type: "ui.event",
        },
        -1,
      ),
    );
    await waitFor(
      () =>
        runtime.store.getSnapshot().error ===
        "Daemon event is missing a valid sequence id",
      "timed out waiting for invalid sequence diagnostic",
    );

    // A new hello exposes the scoped recovery signal, never raw transport frames.
    expect(delivered).toEqual(["session.resync-required"]);
    expect(runtime.store.getSnapshot().view.lastAppliedSeqNum).toBe(0);

    sseController?.enqueue(
      sseFrame({ maxSeqNum: 0, minSeqNum: 0, type: "resync-required" }),
    );
    await waitFor(
      () => snapshotRequests >= 2,
      "timed out waiting for the local resync barrier",
    );
    expect(delivered).toEqual([
      "session.resync-required",
      "session.resync-required",
    ]);
    expect(runtime.store.getSnapshot().view.lastAppliedSeqNum).toBe(0);

    sseController?.close();
    await runtime.dispose();
  });
});

it("releases locally rejected skill registration with an accurate entry error", async () => {
  const store = createOhbabyWebStore();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createBrowserDaemonClient({
    config: { baseUrl: "http://localhost", clientId: "owner", token: "test" },
    store,
    fetch,
  });
  const invocation = {
    clientInvocationId: "local-rejection",
    clientRequestId: "stable",
    commandId: "skill.review",
    path: ["review"],
    raw: "/review",
    rawArgs: "",
    argv: [],
    surface: "tui",
  };
  store.beginCommand(invocation);
  await expect(client.executeCommand(invocation)).rejects.toMatchObject({
    message: "Session is not synchronized",
    commandFeedback: true,
  });
  expect(store.getSnapshot().view.commandNotices).toMatchObject([
    { kind: "error", text: "Session is not synchronized" },
  ]);
  expect(fetch).not.toHaveBeenCalled();
  expect(() => {
    store.beginCommand(invocation);
  }).not.toThrow();
  await client.close();
});

it.each(["success", "failure"])(
  "honors caller cancellation while retaining a late command %s",
  async (outcome) => {
    vi.useFakeTimers();
    const store = createOhbabyWebStore();
    const invocation = {
      clientInvocationId: "compact-stop",
      commandId: "compact",
      path: ["compact"],
      raw: "/compact",
      rawArgs: "",
      argv: [],
      surface: "tui",
    };
    let requestSignal: AbortSignal | null | undefined;
    let rejectRequest!: (error: Error) => void;
    const client = createBrowserDaemonClient({
      config: { baseUrl: "http://localhost", clientId: "owner", token: "test" },
      store,
      fetch: (_input, init) => {
        requestSignal = init?.signal;
        return new Promise<Response>((_, reject) => {
          rejectRequest = reject;
        });
      },
    });
    try {
      store.beginCommand(invocation);
      const controller = new AbortController();
      const pending = client
        .executeCommand(invocation, { signal: controller.signal })
        .catch((error: unknown) => error);
      controller.abort();
      expect(requestSignal?.aborted).toBe(true);
      rejectRequest(new DOMException("Aborted", "AbortError"));
      expect(await pending).toMatchObject({ name: "AbortError" });
      expect(
        store
          .getSnapshot()
          .view.commandNotices.some((notice) => notice.kind === "error"),
      ).toBe(false);
      store.applyEvent(
        outcome === "success"
          ? {
              type: "command.result.delivered",
              clientInvocationId: invocation.clientInvocationId,
              commandRunId: "compact-command",
              timestamp: 1,
              output: {
                kind: "data",
                subject: "session.compact",
                data: { result: { status: "compacted" } },
              },
            }
          : {
              type: "command.failed",
              clientInvocationId: invocation.clientInvocationId,
              commandRunId: "compact-command",
              timestamp: 1,
              error: { code: "FAILED", message: "summary failed" },
            },
        1,
      );
      const notices = store.getSnapshot().view.commandNotices;
      expect(notices).toHaveLength(1);
      expect(notices[0]?.kind).toBe(
        outcome === "success" ? "success" : "error",
      );
      expect(
        store.getCommandFeedback(invocation.clientInvocationId),
      ).toBeDefined();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(store.getSnapshot().view.commandNotices).toEqual(notices);
      expect(
        store.getCommandFeedback(invocation.clientInvocationId),
      ).toBeUndefined();
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  },
);

it("refreshes usage independently after aborting an in-flight HTTP body and retains the durable summary event", async () => {
  const store = createOhbabyWebStore();
  const session = {
    id: "s",
    title: "session",
    createdAt: "0",
    updatedAt: "0",
    messages: [],
  };
  store.replaceSnapshot(
    {
      activeSessionId: "s",
      permission: { level: "default", mode: "auto", sessionRules: [] },
      permissions: [],
      runs: [],
      sessions: [session],
      status: { kind: "idle" },
    },
    0,
  );
  const summary = {
    id: "summary",
    createdAt: "1",
    role: "system" as const,
    parts: [
      {
        type: "text" as const,
        text: "Compacted (estimated): 92 -> 12 tokens",
        metadata: { kind: "context-compaction" },
      },
    ],
  };
  const usage = {
    sessionId: "s",
    modelId: "fake",
    currentTokens: 12,
    contextWindowTokens: 100,
    contextWindowRatio: 0.12,
    estimatedAt: "1",
  };
  let responseStarted!: () => void;
  const ready = new Promise<void>((resolve) => {
    responseStarted = resolve;
  });
  const server = createServer((request, response) => {
    if (request.url?.endsWith("/compact")) {
      // Model a durable event received before the HTTP result body finishes.
      store.applyEvent(
        { type: "message.updated", sessionId: "s", message: summary },
        1,
      );
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"ok":true,"compact":');
      responseStarted();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, usage }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing HTTP port");
  const client = createBrowserDaemonClient({
    config: {
      baseUrl: `http://127.0.0.1:${String(address.port)}`,
      clientId: "owner",
      token: "test",
    },
    store,
  });
  try {
    const controller = new AbortController();
    const pending = client
      .compactSession({ sessionId: "s", signal: controller.signal })
      .catch((error: unknown) => error);
    await ready;
    controller.abort();
    expect(await pending).toMatchObject({ name: "AbortError" });
    expect(await client.getContextWindowUsage({ sessionId: "s" })).toEqual(
      usage,
    );
    expect(store.getSnapshot().view.snapshot?.sessions[0]?.messages).toEqual([
      summary,
    ]);
  } finally {
    await client.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
});

it.each(["response loss", "timeout"])(
  "preserves the first overlay business failure with unconfirmed completion on %s",
  async (mode) => {
    vi.useFakeTimers();
    const store = createOhbabyWebStore();
    const invocation = {
      clientInvocationId: "overlay-failure",
      commandId: "goal",
      path: ["goal"],
      raw: "/goal budget 100",
      rawArgs: "budget 100",
      argv: ["budget", "100"],
      surface: "tui",
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      store.applyEvent(
        {
          type: "command.failed",
          clientInvocationId: invocation.clientInvocationId,
          commandRunId: "r",
          timestamp: 1,
          error: {
            code: "UNAVAILABLE",
            message: "budget subcommand unavailable.",
          },
        },
        1,
      );
      store.applyEvent(
        {
          type: "command.failed",
          clientInvocationId: invocation.clientInvocationId,
          commandRunId: "r",
          timestamp: 2,
          error: { code: "LATER", message: "later error" },
        },
        2,
      );
      if (mode === "timeout")
        await new Promise<void>((_resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error("timeout"));
          }, 60_000);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("timeout"));
            },
            { once: true },
          );
        });
      throw new Error("response lost");
    });
    const client = createBrowserDaemonClient({
      config: { baseUrl: "http://localhost", clientId: "owner", token: "test" },
      store,
      fetch,
    });
    try {
      store.beginCommand(invocation, true);
      const rejected = client
        .executeCommand(invocation)
        .catch((error: unknown) => error);
      if (mode === "timeout") await vi.advanceTimersByTimeAsync(60_000);
      const error: unknown = await rejected;
      if (!(error instanceof Error))
        throw new Error("Expected command rejection");
      expect(error.message).toMatch(
        /budget subcommand unavailable.*unconfirmed/s,
      );
      expect(error.message).not.toContain("..");
      expect(store.getSnapshot().view.commandNotices).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(() => {
        store.beginCommand(invocation, true);
      }).not.toThrow();
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  },
);

describe("daemon restart auto-reload (I9)", () => {
  function memoryStorage(): Pick<Storage, "getItem" | "setItem"> & {
    readonly entries: Map<string, string>;
  } {
    const entries = new Map<string, string>();
    return {
      entries,
      getItem: (key): string | null => entries.get(key) ?? null,
      setItem: (key, value): void => {
        entries.set(key, value);
      },
    };
  }

  function createRestartFetch(
    eventsBehavior: () => {
      readonly onEvents: (
        url: string,
        clientId: string | null,
      ) => Response | Promise<Response>;
    },
  ): typeof fetch {
    const { onEvents } = eventsBehavior();
    return (input, init = {}): Promise<Response> => {
      const url = urlFromRequestInput(input);
      const headers = new Headers(init.headers);
      if (url.endsWith("/v1/scopes")) {
        return Promise.resolve(
          Response.json({
            defaultDirectory: {
              available: true,
              directory: "/repo",
              lastOpenedAt: 1,
              loaded: true,
              position: 0,
            },
            ok: true,
            scopes: [
              {
                available: true,
                directory: "/repo",
                lastOpenedAt: 1,
                loaded: true,
                position: 0,
              },
            ],
          }),
        );
      }
      if (url.endsWith("/v1/sessions/index"))
        return Promise.resolve(Response.json({ ok: true, sessions: [] }));
      if (url.includes("/v1/global/sessions"))
        return Promise.resolve(Response.json({ ok: true, sessions: [] }));
      if (url.endsWith("/v1/clients")) {
        return Promise.resolve(
          Response.json({
            clientId: headers.get("x-ohbaby-client-id") ?? "client_web",
            ok: true,
            ...recoveryBinding(),
          }),
        );
      }
      if (url.endsWith("/v1/events")) {
        return Promise.resolve(
          onEvents(url, headers.get("x-ohbaby-client-id")),
        );
      }
      if (new URL(url).pathname.endsWith("/view")) {
        return Promise.resolve(
          Response.json({
            ok: true,
            seqNum: 0,
            view: sessionViewFromSnapshot({
              activeSessionId: null,
              permission: { level: "default", mode: "auto", sessionRules: [] },
              permissions: [],
              runs: [],
              sessions: [],
              status: { kind: "idle" },
            }),
          }),
        );
      }
      if (url.endsWith("/v1/model"))
        return Promise.resolve(Response.json({ model: null, ok: true }));
      return Promise.resolve(
        Response.json({ error: { message: "not found" } }, { status: 404 }),
      );
    };
  }

  it("auto-reloads primary managed runtime on SSE 401 after restart and skips transient reconnects", async () => {
    let attempts = 0;
    const storage = memoryStorage();
    storage.setItem(
      "ohbaby:composer:session_1",
      JSON.stringify({ text: "unsent draft" }),
    );
    const reload = vi.fn();

    const fetchImpl = createRestartFetch(() => ({
      onEvents: (_url, _clientId): Response => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(
            createSseStream((controller) => {
              controller.enqueue(
                sseFrame({
                  clientId: "client_web",
                  type: "hello",
                  ...recoveryBinding(),
                }),
              );
              controller.close();
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (attempts === 2) {
          // Transient drop: must not reload.
          return new Response("{}", { status: 503 });
        }
        // Daemon restarted with a new auth token.
        return new Response("{}", { status: 401 });
      },
    }));

    const runtime = createOhbabyWebRuntime(
      {
        baseUrl: "http://127.0.0.1:4096",
        clientId: "client_web",
        directory: "/repo",
        token: "token_1",
      },
      {
        fetch: fetchImpl,
        autoReloadOnRestart: {
          now: () => 50_000,
          reload,
          storage,
        },
      },
    );
    try {
      await runtime.ready;
      await waitFor(
        () => runtime.store.getSnapshot().connectionNotice === "restarted",
        "runtime should detect daemon restart on 401",
      );
      expect(attempts).toBe(3);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(storage.entries.get(AUTO_RELOAD_STORAGE_KEY)).toBe("50000");
      expect(storage.entries.get("ohbaby:composer:session_1")).toBe(
        JSON.stringify({ text: "unsent draft" }),
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("does not auto-reload when a side chat rejects with 401 or holds an unsent draft", async () => {
    let mainAttempts = 0;
    let sideAttempts = 0;
    let releaseMainDrop: (() => void) | undefined;
    const storage = memoryStorage();
    const reload = vi.fn();

    const fetchImpl = createRestartFetch(() => ({
      onEvents: (_url, clientId): Response => {
        const isMain = clientId === "client_web";
        if (isMain) {
          mainAttempts += 1;
          if (mainAttempts === 1) {
            return new Response(
              createSseStream((controller) => {
                controller.enqueue(
                  sseFrame({
                    clientId: "client_web",
                    type: "hello",
                    ...recoveryBinding(),
                  }),
                );
                releaseMainDrop = (): void => {
                  controller.close();
                };
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          return new Response("{}", { status: 401 });
        }
        sideAttempts += 1;
        if (sideAttempts === 1) {
          return new Response(
            createSseStream((controller) => {
              controller.enqueue(
                sseFrame({
                  clientId: clientId ?? "side",
                  type: "hello",
                  ...recoveryBinding(),
                }),
              );
              controller.close();
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response("{}", { status: 401 });
      },
    }));

    const runtime = createOhbabyWebRuntime(
      {
        baseUrl: "http://127.0.0.1:4096",
        clientId: "client_web",
        directory: "/repo",
        token: "token_1",
      },
      {
        fetch: fetchImpl,
        autoReloadOnRestart: {
          now: () => 60_000,
          reload,
          storage,
        },
      },
    );
    const side = runtime.connectSideChat({
      sideChatId: "side_1",
      title: "Side",
      boundaryMessageId: "m1",
      workingDirectory: "/repo",
    });
    try {
      await runtime.ready;
      side.draft.set("unsent side-chat question");
      await waitFor(
        () => side.store.getSnapshot().connectionNotice === "restarted",
        "side chat should observe restart without triggering page reload",
      );
      expect(reload).not.toHaveBeenCalled();

      // Now main also sees 401, but unsent side-chat draft guards against losing it.
      releaseMainDrop?.();
      await waitFor(
        () => runtime.store.getSnapshot().connectionNotice === "restarted",
        "main client should observe restart",
      );
      expect(reload).not.toHaveBeenCalled();
      expect(storage.entries.has(AUTO_RELOAD_STORAGE_KEY)).toBe(false);
    } finally {
      await side.close();
      await runtime.dispose();
    }
  });

  it("still auto-reloads on main restart when an open side chat has no unsent draft", async () => {
    let mainAttempts = 0;
    const storage = memoryStorage();
    const reload = vi.fn();

    const fetchImpl = createRestartFetch(() => ({
      onEvents: (_url, clientId): Response => {
        if (clientId === "client_web") {
          mainAttempts += 1;
          if (mainAttempts === 1) {
            return new Response(
              createSseStream((controller) => {
                controller.enqueue(
                  sseFrame({
                    clientId: "client_web",
                    type: "hello",
                    ...recoveryBinding(),
                  }),
                );
                controller.close();
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          return new Response("{}", { status: 401 });
        }
        return new Response(
          createSseStream((controller) => {
            controller.enqueue(
              sseFrame({
                clientId: clientId ?? "side",
                type: "hello",
                ...recoveryBinding(),
              }),
            );
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    }));

    const runtime = createOhbabyWebRuntime(
      {
        baseUrl: "http://127.0.0.1:4096",
        clientId: "client_web",
        directory: "/repo",
        token: "token_1",
      },
      {
        fetch: fetchImpl,
        autoReloadOnRestart: {
          now: () => 70_000,
          reload,
          storage,
        },
      },
    );
    const side = runtime.connectSideChat({
      sideChatId: "side_2",
      title: "Empty side",
      boundaryMessageId: "m1",
      workingDirectory: "/repo",
    });
    try {
      await runtime.ready;
      side.draft.set("   ");
      await waitFor(
        () => runtime.store.getSnapshot().connectionNotice === "restarted",
        "main client should observe restart",
      );
      expect(reload).toHaveBeenCalledTimes(1);
      expect(storage.entries.get(AUTO_RELOAD_STORAGE_KEY)).toBe("70000");
    } finally {
      await side.close();
      await runtime.dispose();
    }
  });
});

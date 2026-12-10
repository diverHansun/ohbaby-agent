import { describe, expect, it, vi } from "vitest";
import { createRPC, type CoreAPI } from "ohbaby-sdk";
import type {
  SubmitPromptOptions,
  UiBackendClient,
  UiCompactSessionResult,
  UiCompactSessionUsage,
  UiConnectModelResult,
  UiEvent,
  UiEventHandler,
  UiPermissionState,
  UiPromptSubmission,
  UiSetSearchApiKeyResult,
  UiSnapshot,
  UiUnsubscribe,
} from "ohbaby-sdk";
import {
  createRemoteUiBackendClient,
  type RemoteDaemonClientOptions,
} from "../../protocols/jsonrpc/client.js";
import {
  createDaemonHttpServer,
  type DaemonHttpServerOptions,
} from "./server.js";

const timestamp = "2026-06-12T00:00:00.000Z";
const authToken = "token_1";

function emptySnapshot(): UiSnapshot {
  return {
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
  };
}

function defaultPermissionState(): UiPermissionState {
  return {
    level: "default",
    mode: "auto",
    sessionRules: [],
  };
}

function compactUsage(): UiCompactSessionUsage {
  return {
    contextLimit: 100,
    currentTokens: 1,
    modelId: "fake-model",
    remainingTokens: 99,
    usageRatio: 0.01,
  };
}

function compactResult(): UiCompactSessionResult {
  const usage = compactUsage();
  return {
    sessionId: "session_1",
    status: "not-needed",
    usageAfter: usage,
    usageBefore: usage,
  };
}

function connectModelResult(): UiConnectModelResult {
  return {
    apiKeyEnv: "FAKE_API_KEY",
    baseUrl: "https://example.invalid/v1",
    contextWindowSource: "default",
    contextWindowTokens: 100,
    envPath: ".env",
    interfaceProvider: "openai-compatible",
    model: "fake-model",
    modelJsonPath: "model.json",
    provider: "fake",
    saved: true,
  };
}

function setSearchApiKeyResult(): UiSetSearchApiKeyResult {
  return {
    apiKeyEnv: "TAVILY_API_KEY",
    envPath: ".env",
    provider: "tavily",
    searchJsonPath: "search.json",
  };
}

function sessionUpdated(
  id = "session_1",
): Extract<UiEvent, { type: "session.updated" }> {
  return {
    session: {
      createdAt: timestamp,
      id,
      executionMode: "auto",
      permissionLevel: "default",
      messages: [],
      title: "Session",
      updatedAt: timestamp,
    },
    type: "session.updated",
  };
}

function noticeEmitted(id = "notice_1"): UiEvent {
  return {
    notice: {
      createdAt: timestamp,
      id,
      level: "info",
      message: "Notice",
      title: "Notice",
    },
    type: "notice.emitted",
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function eventuallyEmit(
  backend: FakeBackend,
  event: UiEvent,
  until: Promise<unknown>,
): Promise<void> {
  const timer = setInterval(() => {
    backend.emit(event);
  }, 10);
  try {
    await until;
  } finally {
    clearInterval(timer);
  }
}

class FakeBackend implements UiBackendClient {
  exportSession(): ReturnType<UiBackendClient["exportSession"]> {
    return Promise.reject(new Error("Not implemented"));
  }

  private readonly createdSessions: Awaited<
    ReturnType<UiBackendClient["getSessionIndex"]>
  >[number][] = [];
  getSessionIndex(): ReturnType<UiBackendClient["getSessionIndex"]> {
    return Promise.resolve([
      ...this.snapshot.sessions,
      ...this.createdSessions,
      ...["session_1", "session_2", "session_selected", "session_target"]
        .filter((id) => !this.snapshot.sessions.some((s) => s.id === id))
        .map((id) => ({
          id,
          title: id,
          createdAt: timestamp,
          updatedAt: timestamp,
        })),
    ]);
  }
  getSelectedSessionId(): Promise<string | null> {
    return Promise.resolve(this.snapshot.activeSessionId);
  }
  createSession(): ReturnType<UiBackendClient["createSession"]> {
    const session = {
      id: "session_new",
      title: "New session",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.createdSessions.push(session);
    return Promise.resolve(session);
  }
  selectSession(_sessionId: string): Promise<void> {
    return Promise.resolve();
  }
  getPermissionSnapshot(
    input: Parameters<UiBackendClient["getPermissionSnapshot"]>[0],
  ): ReturnType<UiBackendClient["getPermissionSnapshot"]> {
    return Promise.resolve({
      permissionEpoch: "test-epoch",
      rootSessionId: input.rootSessionId,
      permissionRevision: 0,
      requests: this.snapshot.permissions.filter(
        (request) => request.rootSessionId === input.rootSessionId,
      ),
    });
  }
  subscribePermissionEvents(
    handler: Parameters<UiBackendClient["subscribePermissionEvents"]>[0],
  ): () => void {
    return this.subscribeEvents((event) => {
      if (
        event.type === "permission.requested" ||
        event.type === "permission.resolved" ||
        event.type === "permission.unavailable"
      )
        handler(event);
    });
  }

  private nextPromptId = 0;
  private readonly promptCompletions = new Map<
    string,
    ReturnType<UiBackendClient["waitForPrompt"]>
  >();
  readonly calls: {
    readonly method: string;
    readonly args: readonly unknown[];
  }[] = [];
  readonly handlers = new Set<UiEventHandler>();
  readonly submitted: {
    readonly text: string;
    readonly options?: SubmitPromptOptions;
  }[] = [];
  permissionState: UiPermissionState;
  submitError: Error | undefined;

  constructor(private snapshot: UiSnapshot = emptySnapshot()) {
    this.permissionState = snapshot.permission ?? defaultPermissionState();
  }

  emit(event: UiEvent): void {
    for (const handler of this.handlers) {
      handler(event);
    }
  }

  getSnapshot(): Promise<UiSnapshot> {
    this.calls.push({ args: [], method: "getSnapshot" });
    return Promise.resolve(this.snapshot);
  }

  getContextWindowUsage(
    input: Parameters<UiBackendClient["getContextWindowUsage"]>[0],
  ): ReturnType<UiBackendClient["getContextWindowUsage"]> {
    this.calls.push({ args: [input], method: "getContextWindowUsage" });
    return Promise.resolve(null);
  }

  subscribeEvents(handler: UiEventHandler): UiUnsubscribe {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  listCommands(
    query: Parameters<UiBackendClient["listCommands"]>[0],
  ): ReturnType<UiBackendClient["listCommands"]> {
    this.calls.push({ args: [query], method: "listCommands" });
    return Promise.resolve({ commands: [], version: "v1" });
  }

  performPrompt(text: string, options?: SubmitPromptOptions): Promise<void> {
    if (this.submitError) {
      return Promise.reject(this.submitError);
    }
    this.calls.push({ args: [text, options], method: "submitPromptAccepted" });
    this.submitted.push({ text, ...(options ? { options } : {}) });
    return Promise.resolve();
  }

  submitPromptAccepted(
    text: string,
    options?: SubmitPromptOptions,
  ): ReturnType<UiBackendClient["submitPromptAccepted"]> {
    const promptId = `prompt_fake_${String(++this.nextPromptId)}`;
    const sessionId = options?.sessionId ?? "session_fake";
    const queued: UiPromptSubmission = {
      clientRequestId: options?.clientRequestId ?? `request_${promptId}`,
      createdAt: timestamp,
      promptId,
      scopeKey: "/workspace",
      sessionId,
      status: "queued",
      text,
      updatedAt: timestamp,
      userMessageId: `message_${promptId}`,
    };
    this.snapshot = {
      ...this.snapshot,
      prompts: [...(this.snapshot.prompts ?? []), queued],
    };
    const completion = this.performPrompt(text, options).then(() => {
      const completed = {
        clientRequestId: options?.clientRequestId ?? `request_${promptId}`,
        createdAt: timestamp,
        endedAt: timestamp,
        promptId,
        scopeKey: "/workspace",
        sessionId,
        status: "succeeded" as const,
        text,
        updatedAt: timestamp,
        userMessageId: `message_${promptId}`,
      };
      this.snapshot = {
        ...this.snapshot,
        prompts: (this.snapshot.prompts ?? []).map((prompt) =>
          prompt.promptId === promptId ? completed : prompt,
        ),
      };
      return { prompt: completed };
    });
    this.promptCompletions.set(promptId, completion);
    return Promise.resolve({
      clientRequestId: options?.clientRequestId ?? `request_${promptId}`,
      createdAt: timestamp,
      promptId,
      sessionId,
      status: "queued",
      userMessageId: `message_${promptId}`,
    });
  }

  async submitPromptAndWait(
    text: string,
    options?: Parameters<UiBackendClient["submitPromptAndWait"]>[1],
  ): ReturnType<UiBackendClient["submitPromptAndWait"]> {
    const receipt = await this.submitPromptAccepted(text, options);
    return this.waitForPrompt(receipt.promptId);
  }

  waitForPrompt(
    promptId: string,
  ): ReturnType<UiBackendClient["waitForPrompt"]> {
    return (
      this.promptCompletions.get(promptId) ??
      Promise.reject(new Error(`Unknown prompt: ${promptId}`))
    );
  }

  resubmitRetainedPrompt(): ReturnType<
    UiBackendClient["resubmitRetainedPrompt"]
  > {
    return Promise.reject(new Error("Unused retained resubmission stub"));
  }
  resubmitRetainedPromptForOwner(
    _input: Parameters<UiBackendClient["resubmitRetainedPrompt"]>[0],
    _owner: string,
  ): ReturnType<UiBackendClient["resubmitRetainedPrompt"]> {
    return this.resubmitRetainedPrompt();
  }

  editQueuedPrompt(): ReturnType<UiBackendClient["editQueuedPrompt"]> {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  resendSteerInput(
    _input: Parameters<UiBackendClient["resendSteerInput"]>[0],
  ): ReturnType<UiBackendClient["resendSteerInput"]> {
    return Promise.reject(new Error("unused"));
  }
  resendSteerInputForOwner(
    input: Parameters<UiBackendClient["resendSteerInput"]>[0],
    _owner: string,
    _sessionId?: string,
  ): ReturnType<UiBackendClient["resendSteerInput"]> {
    return this.resendSteerInput(input);
  }
  steerQueuedPrompt(
    _input: Parameters<UiBackendClient["steerQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["steerQueuedPrompt"]> {
    return Promise.reject(new Error("unused"));
  }
  steerQueuedPromptForOwner(
    input: Parameters<UiBackendClient["steerQueuedPrompt"]>[0],
    _owner?: string,
  ): ReturnType<UiBackendClient["steerQueuedPrompt"]> {
    return this.steerQueuedPrompt(input);
  }

  cancelQueuedPrompt(): ReturnType<UiBackendClient["cancelQueuedPrompt"]> {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  acquirePromptEditLease(): ReturnType<
    UiBackendClient["acquirePromptEditLease"]
  > {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  renewPromptEditLease(): ReturnType<UiBackendClient["renewPromptEditLease"]> {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  releasePromptEditLease(): ReturnType<
    UiBackendClient["releasePromptEditLease"]
  > {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  editQueuedPromptForOwner(): ReturnType<UiBackendClient["editQueuedPrompt"]> {
    return this.editQueuedPrompt();
  }

  cancelQueuedPromptForOwner(): ReturnType<
    UiBackendClient["cancelQueuedPrompt"]
  > {
    return this.cancelQueuedPrompt();
  }

  acquirePromptEditLeaseForOwner(): ReturnType<
    UiBackendClient["acquirePromptEditLease"]
  > {
    return this.acquirePromptEditLease();
  }

  renewPromptEditLeaseForOwner(): ReturnType<
    UiBackendClient["renewPromptEditLease"]
  > {
    return this.renewPromptEditLease();
  }

  releasePromptEditLeaseForOwner(): ReturnType<
    UiBackendClient["releasePromptEditLease"]
  > {
    return this.releasePromptEditLease();
  }

  compactSession(
    options?: Parameters<UiBackendClient["compactSession"]>[0],
  ): ReturnType<UiBackendClient["compactSession"]> {
    this.calls.push({ args: [options], method: "compactSession" });
    return Promise.resolve(compactResult());
  }

  updateSessionModel(
    input: Parameters<UiBackendClient["updateSessionModel"]>[0],
  ): ReturnType<UiBackendClient["updateSessionModel"]> {
    return Promise.resolve({
      id: input.sessionId,
      modelEntryId: input.modelEntryId ?? undefined,
      title: "test",
      messages: [],
      createdAt: "now",
      updatedAt: "now",
    });
  }
  selectDefaultModel(): ReturnType<UiBackendClient["selectDefaultModel"]> {
    return Promise.resolve({
      ok: true,
      active: null,
      subagent: null,
      models: [],
    });
  }

  selectSubagentModel(
    input: Parameters<UiBackendClient["selectSubagentModel"]>[0],
  ): ReturnType<UiBackendClient["selectSubagentModel"]> {
    this.calls.push({ args: [input], method: "selectSubagentModel" });
    return Promise.resolve({
      ok: true,
      active: null,
      subagent: null,
      models: [],
    });
  }

  updateSessionReasoning(
    input: Parameters<UiBackendClient["updateSessionReasoning"]>[0],
  ): ReturnType<UiBackendClient["updateSessionReasoning"]> {
    return Promise.resolve({
      id: input.sessionId,
      reasoning: input.reasoning ?? undefined,
      title: "Test",
      messages: [],
      createdAt: "2026-09-17T00:00:00Z",
      updatedAt: "2026-09-17T00:00:00Z",
    });
  }

  renameSession(
    input: Parameters<UiBackendClient["renameSession"]>[0],
  ): ReturnType<UiBackendClient["renameSession"]> {
    return Promise.resolve({
      id: input.sessionId,
      title: input.title,
      messages: [],
      createdAt: "2026-09-17T00:00:00Z",
      updatedAt: "2026-09-17T00:00:00Z",
    });
  }

  forkSession(): Promise<never> {
    throw new Error("unused");
  }
  rewindSessionForOwner(): Promise<never> {
    throw new Error("unused");
  }
  rewindSession(): Promise<never> {
    throw new Error("unused");
  }
  openSideChat(): Promise<never> {
    throw new Error("unused");
  }
  listSideChats(): Promise<never> {
    throw new Error("unused");
  }
  closeSideChat(): Promise<never> {
    throw new Error("unused");
  }

  archiveSession(
    input: Parameters<UiBackendClient["archiveSession"]>[0],
  ): ReturnType<UiBackendClient["archiveSession"]> {
    this.calls.push({ args: [input], method: "archiveSession" });
    return Promise.resolve();
  }

  getCurrentModel(
    input?: Parameters<UiBackendClient["getCurrentModel"]>[0],
  ): ReturnType<UiBackendClient["getCurrentModel"]> {
    this.calls.push({
      args: input === undefined ? [] : [input],
      method: "getCurrentModel",
    });
    return Promise.resolve(null);
  }

  probeModelContextWindow(
    input: Parameters<UiBackendClient["probeModelContextWindow"]>[0],
  ): ReturnType<UiBackendClient["probeModelContextWindow"]> {
    this.calls.push({ args: [input], method: "probeModelContextWindow" });
    return Promise.resolve({
      contextWindowSource: "default",
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
    });
  }

  connectModel(
    input: Parameters<UiBackendClient["connectModel"]>[0],
  ): ReturnType<UiBackendClient["connectModel"]> {
    this.calls.push({ args: [input], method: "connectModel" });
    return Promise.resolve(connectModelResult());
  }

  setSearchApiKey(
    input: Parameters<UiBackendClient["setSearchApiKey"]>[0],
  ): ReturnType<UiBackendClient["setSearchApiKey"]> {
    this.calls.push({ args: [input], method: "setSearchApiKey" });
    return Promise.resolve(setSearchApiKeyResult());
  }

  setPermission(
    input: Parameters<UiBackendClient["setPermission"]>[0],
  ): ReturnType<UiBackendClient["setPermission"]> {
    this.permissionState = {
      ...this.permissionState,
      ...input,
    };
    this.calls.push({ args: [input], method: "setPermission" });
    this.emit({ permission: this.permissionState, type: "permission.updated" });
    return Promise.resolve(this.permissionState);
  }

  onCommand?: () => void;

  executeCommand(
    invocation: Parameters<UiBackendClient["executeCommand"]>[0],
  ): ReturnType<UiBackendClient["executeCommand"]> {
    this.calls.push({ args: [invocation], method: "executeCommand" });
    this.onCommand?.();
    return Promise.resolve({
      ...{
        status: "completed" as const,
        commandRunId: "command_1",
        clientInvocationId: "invoke_1",
        outputCount: 0,
        eventCount: 0,
      },
      clientInvocationId: invocation.clientInvocationId,
      sessionId: invocation.sessionId,
    });
  }

  respondPermission(
    requestId: string,
    response: Parameters<UiBackendClient["respondPermission"]>[1],
  ): Promise<void> {
    this.calls.push({
      args: [requestId, response],
      method: "respondPermission",
    });
    return Promise.resolve();
  }

  respondInteraction(
    interactionId: string,
    response: Parameters<UiBackendClient["respondInteraction"]>[1],
  ): Promise<void> {
    this.calls.push({
      args: [interactionId, response],
      method: "respondInteraction",
    });
    return Promise.resolve();
  }

  abortRun(runId: string): Promise<void> {
    this.calls.push({ args: [runId], method: "abortRun" });
    return Promise.resolve();
  }
}

async function withRemoteClient<T>(
  backend: FakeBackend,
  callback: (
    client: ReturnType<typeof createRemoteUiBackendClient>,
    port: number,
  ) => Promise<T>,
  options: {
    readonly client?: Partial<Omit<RemoteDaemonClientOptions, "port">>;
    readonly server?: Partial<
      Omit<DaemonHttpServerOptions, "backend" | "host" | "port">
    >;
  } = {},
): Promise<T> {
  const server = createDaemonHttpServer({
    authToken,
    backend,
    host: "127.0.0.1",
    port: 0,
    ...options.server,
  });
  await server.start();
  const client = createRemoteUiBackendClient({
    authToken,
    clientId: "client_a",
    host: "127.0.0.1",
    port: server.port,
    ...options.client,
  });
  try {
    return await callback(client, server.port);
  } finally {
    await client.dispose();
    await server.stop();
  }
}

describe("createRemoteUiBackendClient", () => {
  it("rejects draft prompt and skill settings before sending them to an older daemon", async () => {
    const calls: string[] = [];
    const client = createRemoteUiBackendClient({
      port: 4096,
      fetch: (_url, init) => {
        if (typeof init?.body !== "string")
          throw new Error("Expected RPC body");
        const { method, id } = JSON.parse(init.body) as {
          method: string;
          id: string;
        };
        calls.push(method);
        return Promise.resolve(
          Response.json({
            ok: true,
            id,
            result: {
              permissionEpoch: "epoch",
              bindingGeneration: 1,
              rootSessionId: null,
            },
          }),
        );
      },
    });
    const initialPermission = { level: "default" as const };
    await expect(
      client.submitPromptAccepted("hello", { initialPermission }),
    ).rejects.toThrow("Update the daemon");
    await expect(
      client.executeCommand({
        clientInvocationId: "skill",
        commandId: "skill.test",
        path: ["test"],
        raw: "/test",
        rawArgs: "",
        argv: [],
        surface: "tui",
        initialPermission,
      }),
    ).rejects.toThrow("Update the daemon");
    expect(calls).toEqual(["initializeClient"]);
    await client.dispose();
  });
  it("returns snapshots through the daemon rpc endpoint", async () => {
    const snapshot = {
      ...emptySnapshot(),
      activeSessionId: "session_1",
      sessions: [sessionUpdated().session],
    } satisfies UiSnapshot;

    await withRemoteClient(
      new FakeBackend(snapshot),
      async (client) => {
        await expect(client.getSnapshot()).resolves.toEqual(snapshot);
      },
      {
        client: { startupIntent: { resumeSessionId: "session_1" } },
      },
    );
  });

  it("routes main and side chat updates and approvals to their own remote clients", async () => {
    const mainId = "session_1";
    const sideId = "session_side_test";
    const backend = new FakeBackend({
      ...emptySnapshot(),
      activeSessionId: mainId,
      sessions: [
        sessionUpdated(mainId).session,
        { ...sessionUpdated(sideId).session, isSideChat: true },
      ],
    });
    await withRemoteClient(
      backend,
      async (main, port) => {
        const side = createRemoteUiBackendClient({
          authToken,
          clientId: "panel",
          host: "127.0.0.1",
          port,
          startupIntent: { resumeSessionId: sideId },
        });
        try {
          const observe = (
            client: typeof main,
          ): {
            received: UiEvent[];
            approvals: string[];
            ready: Promise<void>;
          } => {
            const received: UiEvent[] = [];
            const approvals: string[] = [];
            client.subscribeEvents((event) => received.push(event));
            const ready = new Promise<void>((resolve) =>
              client.subscribePermissionEvents((event) => {
                if (event.type === "permission.resync-required") resolve();
                if (event.type === "permission.requested")
                  approvals.push(event.rootSessionId);
              }),
            );
            return { received, approvals, ready };
          };
          const observers = [observe(main), observe(side)];
          await Promise.all(observers.map((observer) => observer.ready));
          const receipt = await side.submitPromptAccepted("panel question");
          expect(receipt.sessionId).toBe(sideId);
          expect(await main.getSelectedSessionId()).toBe(mainId);
          const roots = [mainId, sideId];
          const batches = roots.map((sessionId) => {
            const events: UiEvent[] = [
              {
                type: "message.appended",
                sessionId,
                message: {
                  id: sessionId,
                  role: "assistant",
                  createdAt: timestamp,
                  parts: [],
                },
              },
              { type: "todo.updated", sessionId, todos: [], visible: false },
              { type: "goal.updated", sessionId, goal: null },
              {
                type: "runtime.updated",
                sessionId,
                status: {
                  kind: "waiting-for-permission",
                  requestId: sessionId,
                },
              },
              {
                type: "notice.emitted",
                notice: {
                  id: sessionId,
                  sessionId,
                  createdAt: timestamp,
                  level: "info",
                  title: "Tool",
                  message: sessionId,
                },
              },
            ];
            for (const event of events) backend.emit(event);
            backend.emit({
              type: "permission.requested",
              rootSessionId: sessionId,
              permissionEpoch: "test-epoch",
              permissionRevision: 1,
              request: {
                id: sessionId,
                rootSessionId: sessionId,
                sessionId,
                title: "Approval",
                description: "",
                choices: [],
                createdAt: 1,
                callId: "call",
                messageId: "msg",
                runId: "run",
              },
            });
            return events;
          });
          const end = noticeEmitted("finished");
          backend.emit(end);
          await vi.waitFor(() => {
            for (const { received } of observers)
              expect(received).toContainEqual(end);
          });
          for (const [i, observer] of observers.entries()) {
            const updates = observer.received.filter((event) =>
              batches[i].some((expected) => expected.type === event.type),
            );
            expect(updates).toEqual([...batches[i], end]);
            expect(observer.approvals).toEqual([roots[i]]);
          }
        } finally {
          await side.dispose();
        }
      },
      { client: { startupIntent: { resumeSessionId: mainId } } },
    );
  });

  it("initializes default remote clients as fresh views", async () => {
    const snapshot = {
      ...emptySnapshot(),
      activeSessionId: "session_1",
      sessions: [sessionUpdated().session],
    } satisfies UiSnapshot;

    await withRemoteClient(new FakeBackend(snapshot), async (client) => {
      await expect(client.getSnapshot()).resolves.toMatchObject({
        activeSessionId: null,
      });
    });
  });

  it("submits prompts with options through the daemon rpc endpoint", async () => {
    const backend = new FakeBackend();

    await withRemoteClient(backend, async (client) => {
      await client.submitPromptAndWait("hello daemon", {
        sessionId: "session_1",
      });

      expect(backend.submitted).toEqual([
        {
          options: { sessionId: "session_1" },
          text: "hello daemon",
        },
      ]);
    });
  });

  it("initializes startup intent before the first rpc", async () => {
    const snapshot = {
      ...emptySnapshot(),
      sessions: [sessionUpdated("session_1").session],
    } satisfies UiSnapshot;
    const backend = new FakeBackend(snapshot);

    await withRemoteClient(
      backend,
      async (client) => {
        await client.submitPromptAndWait("resume target");

        expect(backend.submitted).toEqual([
          {
            options: { sessionId: "session_1" },
            text: "resume target",
          },
        ]);
      },
      {
        client: { startupIntent: { resumeSessionId: "session_1" } },
      },
    );
  });

  it("initializes startup intent before opening the sse stream", async () => {
    const backend = new FakeBackend();
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes("/api/rpc") && typeof init?.body === "string") {
        const body = JSON.parse(init.body) as { readonly method?: string };
        requests.push(body.method ?? "unknown-rpc");
      }
      if (url.includes("/api/events")) {
        requests.push("events");
      }
      return fetch(input, init);
    };

    await withRemoteClient(
      backend,
      async (client) => {
        const eventPromise = new Promise<UiEvent>((resolve) => {
          client.subscribeEvents((event) => {
            if (event.type !== "session.resync-required") resolve(event);
          });
        });

        await eventuallyEmit(backend, noticeEmitted(), eventPromise);
        await eventPromise;

        expect(requests.slice(0, 2)).toEqual(["initializeClient", "events"]);
      },
      {
        client: {
          fetch: fetchImpl,
          startupIntent: {
            initialPermission: { level: "full-access", mode: "plan" },
          },
        },
      },
    );
  });

  it("sends daemon auth tokens for rpc and sse", async () => {
    const backend = new FakeBackend();

    await withRemoteClient(
      backend,
      async (client) => {
        await client.submitPromptAndWait("authenticated", {
          sessionId: "session_1",
        });
        const eventPromise = new Promise<UiEvent>((resolve) => {
          client.subscribeEvents((event) => {
            if (event.type !== "session.resync-required") resolve(event);
          });
        });
        await eventuallyEmit(backend, sessionUpdated(), eventPromise);

        expect(backend.submitted).toEqual([
          {
            options: { sessionId: "session_1" },
            text: "authenticated",
          },
        ]);
        await expect(eventPromise).resolves.toEqual(sessionUpdated());
      },
      {
        client: { authToken: "token_1" },
        server: { authToken: "token_1" },
      },
    );
  });

  it("surfaces daemon auth failures from rpc responses", async () => {
    await withRemoteClient(
      new FakeBackend(),
      async (client) => {
        await expect(client.getSnapshot()).rejects.toThrow("Unauthorized");
      },
      {
        client: { authToken: "wrong_token" },
        server: { authToken: "token_1" },
      },
    );
  });

  it("forwards every CoreAPI method shape through the daemon", async () => {
    const backend = new FakeBackend();
    const listQuery = { surface: "tui" } as const;
    const contextInput = { sessionId: "session_1" };
    const subagentChoice = {
      entryId: "entry_b",
      reasoning: { enabled: true, effort: "low" },
    };
    const compactOptions = { force: true, sessionId: "session_1" };
    const connectInput = {
      apiKeyEnv: "FAKE_API_KEY",
      baseUrl: "https://example.invalid/v1",
      contextWindowTokens: 100,
      interfaceProvider: "openai-compatible" as const,
      model: "fake-model",
      provider: "fake",
    };
    const searchInput = {
      apiKey: "tvly-test-secret",
      apiKeyEnv: "TAVILY_API_KEY",
      provider: "tavily" as const,
    };
    const probeInput = {
      apiKeyEnv: "ZENMUX_API_KEY",
      baseUrl: "https://api.example.com",
      interfaceProvider: "openai-compatible" as const,
      model: "example-model",
      provider: "example",
    };
    const permissionInput = {
      sessionId: "session_1",
      level: "full-access" as const,
      mode: "plan" as const,
    };
    const invocation = {
      argv: ["now"],
      clientInvocationId: "invoke_1",
      commandId: "time",
      path: ["time"],
      raw: "/time now",
      rawArgs: "now",
      sessionId: "session_1",
      surface: "tui" as const,
    };

    backend.onCommand = (): void => {
      backend.emit({
        command: {
          clientInvocationId: invocation.clientInvocationId,
          commandId: invocation.commandId,
          commandRunId: "command_1",
          path: invocation.path,
          sessionId: invocation.sessionId,
          surface: invocation.surface,
        },
        timestamp: Date.now(),
        type: "command.started",
      });
      backend.emit({
        request: {
          clientInvocationId: invocation.clientInvocationId,
          commandRunId: "command_1",
          interactionId: "interaction_1",
          kind: "select-one",
          subject: "model",
        },
        timestamp: Date.now(),
        type: "interaction.requested",
      });
    };
    await withRemoteClient(backend, async (client) => {
      await client.getSnapshot();
      await client.getContextWindowUsage(contextInput);
      await client.listCommands(listQuery);
      await client.submitPromptAndWait("hello", { sessionId: "session_1" });
      await client.compactSession(compactOptions);
      const tui = createRPC<CoreAPI>();
      tui.connectImpl(client);
      await tui.createProxy(client).getCurrentModel(undefined);
      await expect(
        tui.createProxy(client).selectSubagentModel(subagentChoice),
      ).resolves.toMatchObject({ ok: true, subagent: null });
      await client.getCurrentModel({ modelEntryId: "entry_b" });
      await expect(client.probeModelContextWindow(probeInput)).resolves.toEqual(
        {
          contextWindowSource: "default",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
        },
      );
      await client.connectModel(connectInput);
      await client.setSearchApiKey(searchInput);
      await client.setPermission(permissionInput);
      await client.executeCommand(invocation);
      await client.respondPermission("permission_1", { choiceId: "allow" });
      await client.respondInteraction("interaction_1", {
        choiceId: "choice_1",
        kind: "accepted",
      });
      await expect(client.abortRun("run_1")).rejects.toMatchObject({
        code: "SESSION_RECOVERY_UNSUPPORTED",
      });
    });

    expect(backend.calls).toEqual([
      { args: [], method: "getSnapshot" },
      { args: [contextInput], method: "getContextWindowUsage" },
      { args: [{ ...listQuery, sessionId: null }], method: "listCommands" },
      {
        args: ["hello", { sessionId: "session_1" }],
        method: "submitPromptAccepted",
      },
      { args: [], method: "getSnapshot" },
      {
        args: [
          { ...compactOptions, signal: expect.any(AbortSignal) as AbortSignal },
        ],
        method: "compactSession",
      },
      { args: [], method: "getCurrentModel" },
      { args: [subagentChoice], method: "selectSubagentModel" },
      { args: [{ modelEntryId: "entry_b" }], method: "getCurrentModel" },
      { args: [probeInput], method: "probeModelContextWindow" },
      { args: [connectInput], method: "connectModel" },
      { args: [searchInput], method: "setSearchApiKey" },
      { args: [permissionInput], method: "setPermission" },
      { args: [invocation], method: "executeCommand" },
      {
        args: ["permission_1", { choiceId: "allow" }],
        method: "respondPermission",
      },
      {
        args: ["interaction_1", { choiceId: "choice_1", kind: "accepted" }],
        method: "respondInteraction",
      },
    ]);
  });

  it("receives ui events from the daemon SSE endpoint", async () => {
    const backend = new FakeBackend();

    await withRemoteClient(backend, async (client) => {
      const eventPromise = new Promise<UiEvent>((resolve) => {
        client.subscribeEvents((event) => {
          if (event.type !== "session.resync-required") resolve(event);
        });
      });

      await eventuallyEmit(backend, noticeEmitted(), eventPromise);

      await expect(eventPromise).resolves.toEqual(noticeEmitted());
    });
  });

  it("stops delivering events after the last unsubscribe", async () => {
    const backend = new FakeBackend();

    await withRemoteClient(backend, async (client) => {
      let resolveFirst!: () => void;
      const firstEvent = new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
      const handler = vi.fn(() => {
        resolveFirst();
      });
      const unsubscribe = client.subscribeEvents(handler);

      await eventuallyEmit(backend, noticeEmitted("notice_1"), firstEvent);
      await delay(20);
      unsubscribe();
      const callsAfterUnsubscribe = handler.mock.calls.length;

      backend.emit(noticeEmitted("notice_2"));
      await delay(50);

      expect(handler).toHaveBeenCalledTimes(callsAfterUnsubscribe);
    });
  });

  it("preserves the server error message and structured fork redirection", async () => {
    const backend = new FakeBackend();
    backend.submitError = new Error("backend exploded");
    const moved = { code: "SESSION_MOVED", targetDirectory: "/new-workspace" };
    vi.spyOn(backend, "forkSession").mockRejectedValue(
      Object.assign(new Error("Session moved"), moved),
    );

    await withRemoteClient(backend, async (client) => {
      await expect(client.submitPromptAndWait("boom")).rejects.toThrow(
        "backend exploded",
      );
      await expect(
        client.forkSession({ sessionId: "moved" }),
      ).rejects.toMatchObject(moved);
    });
  });

  it("wraps daemon startup transport failures with method context", async () => {
    const client = createRemoteUiBackendClient({
      fetch: vi.fn<typeof fetch>(() =>
        Promise.reject(new TypeError("fetch failed")),
      ),
      port: 4096,
    });

    await expect(
      client.connectModel({
        apiKeyEnv: "FAKE_API_KEY",
        baseUrl: "https://example.invalid/v1",
        interfaceProvider: "openai-compatible",
        model: "fake-model",
        provider: "fake",
      }),
    ).rejects.toThrow(
      "Daemon connection failed while running initializeClient: fetch failed",
    );
  });

  it("reports non-success daemon startup HTTP responses with non-JSON bodies", async () => {
    const client = createRemoteUiBackendClient({
      fetch: vi.fn<typeof fetch>(() =>
        Promise.resolve(new Response("service unavailable", { status: 503 })),
      ),
      port: 4096,
    });

    await expect(client.getSnapshot()).rejects.toThrow(
      "Daemon request initializeClient failed with HTTP 503",
    );
  });

  it("keeps SSE connection failures contained until reconnect support exists", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response("", { status: 503 })),
    );
    const client = createRemoteUiBackendClient({
      fetch: fetchImpl,
      port: 4096,
    });

    client.subscribeEvents(vi.fn());
    await delay(20);

    await expect(client.dispose()).resolves.toBeUndefined();
  });
});

it.each([
  {
    commandId: "new",
    argv: [],
    sessionId: "session_new",
    subject: "session.created",
  },
  {
    commandId: "new",
    argv: ["--no-reuse-empty-session"],
    sessionId: "session_new",
    subject: "session.created",
  },
  {
    commandId: "resume",
    argv: ["--session_id", "session_2"],
    sessionId: "session_2",
    subject: "session.current",
  },
  {
    commandId: "resume",
    argv: ["--session-id=session_2"],
    sessionId: "session_2",
    subject: "session.current",
  },
  {
    commandId: "resume",
    argv: ["session_2"],
    sessionId: "session_2",
    subject: "session.current",
  },
])(
  "delivers the remote $commandId selection contract using metadata only ($argv)",
  async ({ commandId, argv, sessionId, subject }) => {
    const backend = new FakeBackend();
    const history = vi
      .spyOn(backend, "getSnapshot")
      .mockRejectedValue(new Error("history unavailable"));
    await withRemoteClient(backend, async (client) => {
      const events: UiEvent[] = [];
      let connected = false;
      const stop = client.subscribeEvents((event) => {
        events.push(event);
      });
      const stopPermissions = client.subscribePermissionEvents((event) => {
        if (event.type === "permission.resync-required") connected = true;
      });
      try {
        await vi.waitUntil(() => connected);
        await client.executeCommand({
          commandId,
          path: [commandId],
          argv,
          raw: `/${commandId}`,
          rawArgs: argv.join(" "),
          surface: "tui",
          clientInvocationId: "remote-session-command",
        });
        await vi.waitUntil(
          () =>
            events.some(
              (event) =>
                event.type === "command.result.delivered" &&
                event.action?.kind === "session.selected",
            ),
          { timeout: 300 },
        );
        expect(
          events.find((event) => event.type === "command.started"),
        ).toMatchObject({
          command: { clientInvocationId: "remote-session-command", commandId },
        });
        expect(
          events.find(
            (event) =>
              event.type === "command.result.delivered" &&
              event.output !== undefined,
          ),
        ).toMatchObject({ output: { kind: "data", subject } });
        expect(
          events.find(
            (event) =>
              event.type === "command.result.delivered" &&
              event.action !== undefined,
          ),
        ).toMatchObject({
          action: { kind: "session.selected", data: { choiceId: sessionId } },
        });
        await vi.waitUntil(
          async () => (await client.getSelectedSessionId()) === sessionId,
        );
        expect(history).not.toHaveBeenCalled();
        expect(
          backend.calls.filter((call) => call.method === "executeCommand"),
        ).toEqual([]);
      } finally {
        stop();
        stopPermissions();
      }
    });
  },
);

it.each([
  { argv: [], code: "SESSION_ID_REQUIRED" },
  { argv: ["--session_id", "--other"], code: "SESSION_ID_REQUIRED" },
  { argv: ["--session-id="], code: "SESSION_ID_REQUIRED" },
  { argv: ["missing-session"], code: "EXECUTION_ERROR" },
])(
  "reports invalid remote resume arguments without changing the binding ($argv)",
  async ({ argv, code }) => {
    const backend = new FakeBackend();
    const history = vi
      .spyOn(backend, "getSnapshot")
      .mockRejectedValue(new Error("history unavailable"));
    await withRemoteClient(backend, async (client) => {
      const events: UiEvent[] = [];
      let connected = false;
      const stop = client.subscribeEvents((event) => {
        events.push(event);
      });
      const stopPermissions = client.subscribePermissionEvents((event) => {
        if (event.type === "permission.resync-required") connected = true;
      });
      try {
        await vi.waitUntil(() => connected);
        await client.executeCommand({
          commandId: "resume",
          path: ["resume"],
          argv,
          raw: "/resume",
          rawArgs: argv.join(" "),
          surface: "tui",
          clientInvocationId: "invalid-resume",
        });
        await vi.waitUntil(() =>
          events.some((event) => event.type === "command.failed"),
        );
        expect(
          events.find((event) => event.type === "command.failed"),
        ).toMatchObject({ error: { code } });
        expect(
          events.some((event) => event.type === "command.result.delivered"),
        ).toBe(false);
        expect(await client.getSelectedSessionId()).toBe(null);
        expect(history).not.toHaveBeenCalled();
      } finally {
        stop();
        stopPermissions();
      }
    });
  },
);

it.each([
  ["--no-reuse-empty-sesion"],
  ["unexpected-value"],
  ["--no-reuse-empty-session", "--unknown"],
])(
  "rejects unsupported remote /new arguments without mutating the session (%s)",
  async (...argv) => {
    const backend = new FakeBackend();
    const createSession = vi.spyOn(backend, "createSession");
    await withRemoteClient(backend, async (client) => {
      await client.selectSession("session_1");
      const events: UiEvent[] = [];
      let connected = false;
      const stop = client.subscribeEvents((event) => events.push(event));
      const stopPermissions = client.subscribePermissionEvents((event) => {
        if (event.type === "permission.resync-required") connected = true;
      });
      try {
        await vi.waitUntil(() => connected);
        await client.executeCommand({
          commandId: "new",
          path: ["new"],
          argv,
          raw: "/new",
          rawArgs: argv.join(" "),
          surface: "tui",
          clientInvocationId: "invalid-new",
        });
        await vi.waitUntil(() =>
          events.some((event) => event.type === "command.failed"),
        );
        expect(
          events.find((event) => event.type === "command.failed"),
        ).toMatchObject({
          error: { code: "INVALID_ARGS", recoverable: true },
        });
        expect(createSession).not.toHaveBeenCalled();
        expect(
          events.some((event) => event.type === "command.result.delivered"),
        ).toBe(false);
        expect(await client.getSelectedSessionId()).toBe("session_1");
      } finally {
        stop();
        stopPermissions();
      }
    });
  },
);

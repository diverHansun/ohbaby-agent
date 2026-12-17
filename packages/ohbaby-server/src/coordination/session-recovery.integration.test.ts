/* eslint-disable @typescript-eslint/unbound-method -- assertions inspect fixture spies without invoking them */
import type { UiPromptQueueExecutionPort } from "ohbaby-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  UiBackendClient,
  UiEvent,
  UiSessionView,
  UiSessionRecoveryClient,
  UiSubagentConversationQuery,
  UiSubagentConversationUnwatchQuery,
  UiSubagentStopInput,
} from "ohbaby-sdk";
import { createDaemonHttpServer } from "../runtime/daemon/server.js";
import { createRemoteUiBackendClient } from "../protocols/jsonrpc/client.js";
import { InMemoryPromptSubmissionStore } from "../../../ohbaby-agent/src/runtime/prompt-scheduler/in-memory-store.js";

const epoch = "source-epoch";
const stamp = "2026-09-25T00:00:00Z";
const roots = ["root", "other"].map((id) => ({
  id,
  title: id,
  createdAt: stamp,
  updatedAt: stamp,
}));
function baseline(sessionId = "root"): UiSessionView {
  return {
    version: {
      runtimeEpoch: epoch,
      sessionId,
      viewGeneration: "source-generation",
      sessionRevision: 7,
    },
    session: {
      ...roots[0],
      id: sessionId,
      messages: [
        {
          id: "real-message",
          runId: "real-run",
          role: "assistant",
          createdAt: stamp,
          parts: [{ type: "text", id: "real-part", text: "source" }],
        },
      ],
    },
    runs: [
      {
        id: "real-run",
        sessionId,
        startedAt: stamp,
        endedAt: stamp,
        updatedAt: stamp,
        trigger: "subagent",
        outcome: "cancelled",
        status: { kind: "idle" },
      },
    ],
    prompts: [],
    history: { hasMore: false },
    reasoningMissing: false,
    todo: { status: "ready", value: null },
    goal: { status: "ready", value: null },
    context: { status: "ready", value: null },
  };
}
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
type RecoveryBackend = UiBackendClient &
  UiSessionRecoveryClient &
  UiPromptQueueExecutionPort;
interface SetupResult {
  backend: RecoveryBackend;
  server: ReturnType<typeof createDaemonHttpServer>;
  binding: Record<string, unknown>;
  headers: Record<string, string>;
  request: (path: string, init?: RequestInit) => Promise<Response>;
  emit: (event: UiEvent) => void;
}
async function setup(
  options: { unsupported?: boolean; conversation?: boolean } = {},
): Promise<SetupResult> {
  const listeners = new Set<(event: UiEvent) => void>();
  const source: UiSessionRecoveryClient = {
    getSessionView: (input) => Promise.resolve(baseline(input.sessionId)),
    getSessionHistory: (input) =>
      Promise.resolve({
        version: baseline(input.sessionId).version,
        messages: baseline(input.sessionId).session.messages,
        runs: baseline(input.sessionId).runs,
        prompts: [],
        hasMore: false,
        reasoningMissing: false,
      }),
    getSessionControl: (input) =>
      Promise.resolve({
        runtimeEpoch: epoch,
        sessionId: input.sessionId,
        rootSessionId: input.sessionId,
        runId: "real-run",
        driver: "user",
      }),
    getPromptReceipt: (input) =>
      Promise.resolve({
        runtimeEpoch: epoch,
        clientRequestId: input.clientRequestId,
        receipt: {
          clientRequestId: input.clientRequestId,
          promptId: "original-prompt",
          userMessageId: "user-message",
          sessionId: "root",
          status: "running",
          createdAt: stamp,
        },
      }),
  };
  const backend = {
    ...(options.unsupported ? {} : source),
    ...(options.conversation
      ? {
          getSubagentConversationView: () =>
            Promise.resolve({
              rootSessionId: "root",
              subagentId: "logical-child",
              view: baseline("child"),
              messages: [],
              history: { hasMore: false, hasLater: false },
              executions: [],
              anchorFound: false,
              readOnly: true as const,
            }),
        }
      : {}),
    initializeSession: vi.fn(() =>
      Promise.reject(new Error("chat seed unavailable")),
    ),
    getSessionIndex: () =>
      Promise.resolve([
        ...roots,
        { ...roots[0], id: "child", parentId: "root", isSubagent: true },
      ]),
    getSnapshot: vi.fn(() =>
      Promise.reject(new Error("chat snapshot must not be queried")),
    ),
    getPermissionSnapshot: (input: { rootSessionId: string | null }) =>
      Promise.resolve({
        permissionEpoch: epoch,
        rootSessionId: input.rootSessionId,
        permissionRevision: 0,
        requests: [],
      }),
    subscribePermissionEvents: (): (() => void) => (): void => undefined,
    subscribeEvents: (handler: (event: UiEvent) => void): (() => void) => {
      listeners.add(handler);
      return (): void => {
        listeners.delete(handler);
      };
    },
    abortRun: vi.fn(() => Promise.resolve()),
  } as unknown as UiBackendClient &
    UiSessionRecoveryClient &
    UiPromptQueueExecutionPort;
  const server = createDaemonHttpServer({
    backend,
    authToken: "recovery-token",
    host: "127.0.0.1",
    port: 0,
  });
  await server.start();
  cleanups.push(async () => {
    await server.stop();
  });
  const headers = {
    authorization: "Bearer recovery-token",
    "content-type": "application/json",
    "x-ohbaby-client-id": "client",
  };
  const url = `http://127.0.0.1:${String(server.port)}`;
  const request = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${url}${path}`, { ...init, headers });
  const registration = await request("/v1/clients", {
    method: "POST",
    body: JSON.stringify({
      clientId: "client",
      startupIntent: { resumeSessionId: "root" },
    }),
  });
  const binding = (await registration.json()) as Record<string, unknown>;
  return {
    backend,
    server,
    binding,
    headers,
    request,
    emit: (event: UiEvent): void => {
      for (const listener of listeners) listener(event);
    },
  };
}
const query = `runtimeEpoch=${epoch}&bindingGeneration=1`;

describe("source session recovery HTTP/RPC/SSE", () => {
  it.each(["stop", "abandon"] as const)(
    "rechecks binding at the delayed %s acceptance point",
    async (action) => {
      const { backend, request } = await setup();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let effects = 0;
      const operation = vi.fn(async (_input: unknown, guard?: () => void) => {
        await gate;
        guard?.();
        effects++;
        return {
          rootSessionId: "root",
          runtimeEpoch: epoch,
          revision: 1,
          job: {},
          outcome: "accepted",
          trackingReleasedAt: 1,
        };
      });
      if (action === "stop")
        backend.stopShellJob = operation as unknown as NonNullable<
          typeof backend.stopShellJob
        >;
      else
        backend.abandonShellJob = operation as unknown as NonNullable<
          typeof backend.abandonShellJob
        >;
      const pending = request(`/v1/sessions/root/shell-jobs/job/${action}`, {
        method: "POST",
        body: JSON.stringify({
          runtimeEpoch: epoch,
          bindingGeneration: 1,
          confirm: true,
        }),
      });
      await vi.waitFor(() => {
        expect(operation).toHaveBeenCalledOnce();
      });
      await request("/v1/sessions/other/select", { method: "PATCH" });
      release();
      expect((await pending).status).toBe(409);
      expect(effects).toBe(0);
    },
  );
  it.each(["stop", "abandon"] as const)(
    "rejects malformed, non-object and oversized %s bodies",
    async (action) => {
      const { request } = await setup();
      const endpoint = `/v1/sessions/root/shell-jobs/job/${action}`;
      expect(
        (await request(endpoint, { method: "POST", body: "{" })).status,
      ).toBe(400);
      expect(
        (await request(endpoint, { method: "POST", body: "null" })).status,
      ).toBe(400);
      expect(
        (
          await request(endpoint, {
            method: "POST",
            body: "x".repeat(1_100_000),
          })
        ).status,
      ).toBe(413);
    },
  );

  it("authorizes shell routes and rejects invalid controls before backend effects", async () => {
    const { backend, request, server } = await setup();
    backend.listShellJobs = vi.fn().mockResolvedValue({
      rootSessionId: "root",
      runtimeEpoch: epoch,
      revision: 1,
      rows: [],
      hasMore: false,
      pendingStartCount: 0,
      filteredCount: 0,
      statusCounts: {},
      unconfirmedCount: 0,
    });
    backend.abandonShellJob = vi.fn().mockResolvedValue({
      rootSessionId: "root",
      runtimeEpoch: epoch,
      revision: 2,
      trackingReleasedAt: 1,
      job: {},
    });
    expect(
      (await request(`/v1/sessions/root/shell-jobs?${query}`)).status,
    ).toBe(200);
    // Task panels ask for background jobs only; the route passes the filter on.
    expect(
      (await request(`/v1/sessions/root/shell-jobs?${query}&mode=background`))
        .status,
    ).toBe(200);
    expect(backend.listShellJobs).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "background" }),
      expect.any(Function),
    );
    expect(
      (await request(`/v1/sessions/other/shell-jobs?${query}`)).status,
    ).toBe(409);
    expect(
      (await request(`/v1/sessions/root/shell-jobs?${query}&limit=101`)).status,
    ).toBe(400);
    const invalid = await request("/v1/sessions/root/shell-jobs/job/abandon", {
      method: "POST",
      body: JSON.stringify({
        runtimeEpoch: epoch,
        bindingGeneration: 1,
        confirm: "true",
      }),
    });
    expect(invalid.status).toBe(400);
    expect(backend.abandonShellJob).not.toHaveBeenCalled();
    const remote = createRemoteUiBackendClient({
      authToken: "recovery-token",
      clientId: "remote-shell",
      port: server.port,
      startupIntent: { resumeSessionId: "root" },
    });
    cleanups.push(async () => remote.dispose());
    expect(await remote.listShellJobs({ rootSessionId: "root" })).toMatchObject(
      { rootSessionId: "root", revision: 1 },
    );
    await expect(
      remote.abandonShellJob({
        rootSessionId: "root",
        jobId: "job",
        confirm: "true" as unknown as true,
      }),
    ).rejects.toMatchObject({ code: "SHELL_JOB_INVALID_QUERY" });
    expect(backend.abandonShellJob).not.toHaveBeenCalled();
  });

  it("rejects a shell result when the selected root changes during a read", async () => {
    const { backend, request } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend.listShellJobs = vi.fn(async () => {
      await gate;
      return {
        rootSessionId: "root",
        runtimeEpoch: epoch,
        revision: 1,
        rows: [],
        hasMore: false,
        pendingStartCount: 0,
        filteredCount: 0,
        statusCounts: {
          running: 0,
          completed: 0,
          failed: 0,
          timed_out: 0,
          cancelled: 0,
          lost: 0,
        },
        unconfirmedCount: 0,
      };
    });
    const reading = request(`/v1/sessions/root/shell-jobs?${query}`);
    await vi.waitFor(() => {
      expect(backend.listShellJobs).toHaveBeenCalledOnce();
    });
    await request("/v1/sessions/other/select", { method: "PATCH" });
    release();
    expect((await reading).status).toBe(409);
  });

  it("cancels a manual compact command when its RPC request is stopped", async () => {
    const { backend, server } = await setup();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let stopped!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    backend.executeCommand = async (_invocation, options) => {
      started();
      return new Promise((_, reject) => {
        options?.signal?.addEventListener(
          "abort",
          () => {
            stopped();
            reject(new DOMException("Compaction stopped", "AbortError"));
          },
          { once: true },
        );
      });
    };
    const remote = createRemoteUiBackendClient({
      authToken: "recovery-token",
      clientId: "client",
      port: server.port,
      startupIntent: { resumeSessionId: "root" },
    });
    cleanups.push(async () => remote.dispose());
    const controller = new AbortController();
    const command = remote.executeCommand(
      {
        clientInvocationId: "stop-compact",
        commandId: "compact",
        path: ["compact"],
        argv: [],
        raw: "/compact",
        rawArgs: "",
        surface: "tui",
        sessionId: "root",
      },
      { signal: controller.signal },
    );
    await ready;
    controller.abort();
    await expect(command).rejects.toMatchObject({ name: "AbortError" });
    await cancelled;
    expect(backend.abortRun).not.toHaveBeenCalled();
  });

  it("marks malformed prompt input as definitely rejected before admission", async () => {
    const { request, backend } = await setup();
    backend.submitPromptAccepted = vi.fn(() =>
      Promise.reject(new Error("must not admit")),
    );
    const response = await request("/v1/prompts", {
      method: "POST",
      body: JSON.stringify({ text: "", clientRequestId: "empty" }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "PROMPT_SUBMISSION_REJECTED" },
    });
    expect(backend.submitPromptAccepted).not.toHaveBeenCalled();
  });

  it("returns an unknown admission failure as 500 and preserves the committed receipt", async () => {
    const { request, backend } = await setup();
    const store = new InMemoryPromptSubmissionStore();
    backend.submitPromptAccepted = async (
      text,
      options,
    ): ReturnType<UiBackendClient["submitPromptAccepted"]> => {
      await store.accept({
        scopeKey: "test",
        promptId: "persisted",
        clientRequestId: options?.clientRequestId ?? "missing",
        sessionId: "root",
        text,
        userMessageId: "persisted-user",
        maxQueuedPrompts: 100,
      });
      throw new Error("response lost after durable acceptance");
    };
    backend.getPromptReceipt = async (
      input,
    ): ReturnType<UiSessionRecoveryClient["getPromptReceipt"]> => {
      const record = await store.getByClientRequestId(
        "test",
        input.clientRequestId,
      );
      return {
        runtimeEpoch: epoch,
        clientRequestId: input.clientRequestId,
        receipt: record
          ? {
              promptId: record.promptId,
              clientRequestId: record.clientRequestId,
              sessionId: record.sessionId,
              userMessageId: record.userMessageId,
              status: record.status,
              createdAt: new Date(record.createdAt).toISOString(),
            }
          : null,
      };
    };
    const response = await request("/v1/prompts", {
      method: "POST",
      body: JSON.stringify({
        text: "intent",
        sessionId: "root",
        clientRequestId: "persisted-request",
      }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: { message: "response lost after durable acceptance" },
    });
    const receipt = await request(
      `/v1/prompts/receipt?${query}&sessionId=root&clientRequestId=persisted-request`,
    );
    expect(receipt.status).toBe(200);
    expect(await receipt.json()).toMatchObject({
      result: { receipt: { promptId: "persisted", status: "queued" } },
    });
  });

  it("transports the source version and exact identities through REST and RPC without snapshot reads", async () => {
    const { request, binding, backend } = await setup();
    expect(binding).toMatchObject({
      runtimeEpoch: epoch,
      permissionEpoch: epoch,
      sessionRecoveryVersion: 1,
    });
    const response = await request(`/v1/sessions/root/view?${query}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      view: { ...baseline(), bindingGeneration: 1 },
    });
    for (const [method, path, key] of [
      ["getSessionHistory", "history?limit=1&", "history"],
      ["getSessionControl", "control?", "control"],
    ] as const) {
      const rest = await request(`/v1/sessions/root/${path}${query}`);
      expect(rest.status).toBe(200);
      const rpc = await request("/api/rpc", {
        method: "POST",
        body: JSON.stringify({
          id: method,
          clientId: "client",
          method,
          params: [
            {
              sessionId: "root",
              runtimeEpoch: epoch,
              bindingGeneration: 1,
              ...(method === "getSessionHistory" ? { limit: 1 } : {}),
            },
          ],
        }),
      });
      expect(rpc.status).toBe(200);
      const result = ((await rest.json()) as Record<string, unknown>)[key];
      expect(((await rpc.json()) as { result: unknown }).result).toEqual(
        result,
      );
      if (key === "history")
        expect(result).toMatchObject({ runs: baseline().runs });
    }
    expect(backend.getSnapshot).not.toHaveBeenCalled();
  });

  it("rejects another root, child and changed binding both before and after an asynchronous source read", async () => {
    const { request, backend } = await setup();
    expect((await request(`/v1/sessions/child/view?${query}`)).status).toBe(
      409,
    );
    expect((await request(`/v1/sessions/other/view?${query}`)).status).toBe(
      409,
    );
    let release!: (value: UiSessionView) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    backend.getSessionView = (): Promise<UiSessionView> => {
      entered();
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    const pending = request(`/v1/sessions/root/view?${query}`);
    await started;
    expect(
      (await request("/v1/sessions/other/select", { method: "PATCH" })).status,
    ).toBe(200);
    release(baseline());
    expect((await pending).status).toBe(409);
  });

  it("looks up an unknown-submit receipt in its registered workspace without selecting its old root", async () => {
    const { request } = await setup();
    await request("/v1/sessions/other/select", { method: "PATCH" });
    const response = await request(
      `/v1/prompts/receipt?clientRequestId=original-request&runtimeEpoch=${epoch}&bindingGeneration=2`,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: {
        runtimeEpoch: epoch,
        bindingGeneration: 2,
        receipt: { sessionId: "root", promptId: "original-prompt" },
      },
    });
    const control = await request(
      `/v1/sessions/other/control?runtimeEpoch=${epoch}&bindingGeneration=2`,
    );
    expect(control.status).toBe(200);
  });

  it("rejects Stop when the exact run expires after its control check", async () => {
    const { request, backend } = await setup();
    vi.mocked(backend.abortRun).mockImplementation(
      () => Promise.resolve(false) as unknown as Promise<void>,
    );
    const response = await request("/v1/sessions/root/abort", {
      method: "POST",
      body: JSON.stringify({
        runId: "real-run",
        runtimeEpoch: epoch,
        bindingGeneration: 1,
      }),
    });
    expect(response.status).toBe(409);
  });

  it("uses independent control and requires the exact requested run for Stop", async () => {
    const { request, backend } = await setup();
    const body = {
      runId: "real-run",
      runtimeEpoch: epoch,
      bindingGeneration: 1,
    };
    expect(
      (
        await request("/v1/sessions/root/abort", {
          method: "POST",
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(200);
    expect(backend.abortRun).toHaveBeenCalledWith("real-run");
    expect(
      (
        await request("/v1/sessions/root/abort", {
          method: "POST",
          body: JSON.stringify({ ...body, runId: "stale-run" }),
        })
      ).status,
    ).toBe(409);
    expect(backend.getSnapshot).not.toHaveBeenCalled();
  });

  it("publishes every selected-session revision with the original version and registered binding", async () => {
    const { request, emit } = await setup();
    const response = await request("/v1/events");
    const reader = response.body?.getReader() as
      | ReadableStreamDefaultReader<Uint8Array>
      | undefined;
    if (!reader) throw new Error("missing SSE body");
    try {
      const hello = new TextDecoder().decode((await reader.read()).value);
      expect(hello).toContain('"runtimeEpoch":"source-epoch"');
      expect(hello).toContain('"sessionRecoveryVersion":1');
      emit({
        type: "session.changed",
        version: {
          ...baseline().version,
          sessionId: "other",
          sessionRevision: 8,
        },
      });
      emit({
        type: "session.changed",
        version: { ...baseline().version, sessionRevision: 8 },
      });
      emit({
        type: "session.changed",
        version: { ...baseline().version, sessionRevision: 9 },
        historyInvalidated: true,
      });
      let frames = "";
      while (!frames.includes('"sessionRevision":9'))
        frames += new TextDecoder().decode((await reader.read()).value);
      expect(frames).not.toContain('"sessionId":"other"');
      expect(frames).toContain('"sessionRevision":8');
      expect(frames).toContain('"bindingGeneration":1');
    } finally {
      await reader.cancel();
    }
  });

  it("reports unsupported recovery without a snapshot fallback and keeps permissions usable", async () => {
    const { request, binding, backend, server } = await setup({
      unsupported: true,
    });
    expect(binding).toMatchObject({ sessionRecoveryVersion: 0 });
    expect((await request(`/v1/sessions/root/view?${query}`)).status).toBe(426);
    const permission = await request(
      `/v1/permissions?rootSessionId=root&permissionEpoch=${epoch}&bindingGeneration=1`,
    );
    expect(permission.status).toBe(200);
    const client = createRemoteUiBackendClient({
      port: server.port,
      authToken: "recovery-token",
      startupIntent: { resumeSessionId: "root" },
    });
    cleanups.push(() => client.dispose());
    await expect(
      client.getSessionView({
        sessionId: "root",
        runtimeEpoch: undefined,
        bindingGeneration: undefined,
      }),
    ).rejects.toMatchObject({ code: "SESSION_RECOVERY_UNSUPPORTED" });
    expect(backend.getSnapshot).not.toHaveBeenCalled();
  });

  it("rejects a root removed while the source query is pending", async () => {
    const { request, backend } = await setup();
    let release!: (view: UiSessionView) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    backend.getSessionView = (): Promise<UiSessionView> => {
      entered();
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    const pending = request(`/v1/sessions/root/view?${query}`);
    await started;
    backend.getSessionIndex = (): ReturnType<
      UiBackendClient["getSessionIndex"]
    > => Promise.resolve(roots.filter((root) => root.id !== "root"));
    release(baseline());
    expect((await pending).status).toBe(409);
  });

  it("announces a fresh binding when index invalidation removes the selected root", async () => {
    const { request, backend, emit } = await setup();
    const response = await request("/v1/events");
    const reader = response.body?.getReader() as
      | ReadableStreamDefaultReader<Uint8Array>
      | undefined;
    if (!reader) throw new Error("missing SSE body");
    try {
      await reader.read();
      backend.getSessionIndex = (): ReturnType<
        UiBackendClient["getSessionIndex"]
      > => Promise.resolve(roots.filter((root) => root.id !== "root"));
      emit({ type: "session.index.invalidated", selectedSessionId: "other" });
      let frames = "";
      while (!frames.includes('"bindingGeneration":2'))
        frames += new TextDecoder().decode((await reader.read()).value);
      expect(frames).toContain('"rootSessionId":null');
      expect(frames).toContain('"runtimeEpoch":"source-epoch"');
      expect(backend.initializeSession).toHaveBeenCalledWith("root");
    } finally {
      await reader.cancel();
    }
  });

  it("keeps the current hello binding across replayed index and stale command selection events", async () => {
    const { request, headers, server, emit } = await setup();
    const original = await request("/v1/events");
    const originalReader = original.body?.getReader() as
      | ReadableStreamDefaultReader<Uint8Array>
      | undefined;
    if (!originalReader) throw new Error("missing initial SSE");
    await originalReader.read();
    emit({ type: "session.index.invalidated", selectedSessionId: "root" });
    await request("/api/rpc", {
      method: "POST",
      body: JSON.stringify({
        id: "resume-rpc",
        clientId: "client",
        method: "executeCommand",
        params: [
          {
            commandId: "resume",
            path: ["resume"],
            argv: ["root"],
            clientInvocationId: "resume-root",
            raw: "/resume root",
            rawArgs: "root",
          },
        ],
      }),
    });
    emit({
      type: "permission.updated",
      sessionId: "root",
      permission: {
        mode: "auto",
        level: "default",
        sessionRules: [
          {
            sessionId: "root",
            rules: [
              {
                tool: "bash",
                pattern: "private rule",
                scope: "session",
                decision: "allow",
              },
            ],
          },
        ],
      },
    });
    await originalReader.cancel();
    await request("/v1/sessions/other/select", { method: "PATCH" });
    const late: UiEvent = {
      type: "command.result.delivered",
      clientInvocationId: "resume-root",
      commandRunId: "late-command",
      timestamp: 1,
      action: { kind: "session.selected", data: { choiceId: "root" } },
    };
    emit(late);
    emit({ type: "model.invalidated" });
    const replay = await fetch(
      `http://127.0.0.1:${String(server.port)}/v1/events`,
      { headers: { ...headers, "last-event-id": "0" } },
    );
    const reader = replay.body?.getReader() as
      | ReadableStreamDefaultReader<Uint8Array>
      | undefined;
    if (!reader) throw new Error("missing replay SSE");
    try {
      let frames = "";
      while (!frames.includes('"model.invalidated"'))
        frames += new TextDecoder().decode((await reader.read()).value);
      expect(frames).not.toContain("private rule");
      const events = frames
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map(
          (line) =>
            JSON.parse(line.slice(6)) as {
              type: string;
              rootSessionId?: string;
              event?: UiEvent;
            },
        );
      expect(events[0]).toMatchObject({
        type: "hello",
        rootSessionId: "other",
        bindingGeneration: 3,
      });
      const index = events.flatMap((event) =>
        event.event?.type === "session.index.invalidated" ? [event.event] : [],
      );
      expect(index).toHaveLength(1);
      expect(index[0]?.selectedSessionId).toBe("other");
      expect(
        events.some(
          (event) =>
            event.event?.type === "command.result.delivered" &&
            event.event.action?.kind === "session.selected",
        ),
      ).toBe(false);
      // The same obsolete command arriving on the live connection must also be harmless.
      emit(late);
      emit({ type: "model.invalidated" });
      let live = "";
      while (!live.includes('"model.invalidated"'))
        live += new TextDecoder().decode((await reader.read()).value);
      expect(live).not.toContain('"session.selected"');
    } finally {
      await reader.cancel();
    }
  });

  it("remote hello requests source recovery and never creates snapshot replacement on resync", async () => {
    const { server, emit, backend } = await setup();
    const client = createRemoteUiBackendClient({
      port: server.port,
      authToken: "recovery-token",
      clientId: "remote",
      startupIntent: { resumeSessionId: "root" },
    });
    cleanups.push(() => client.dispose());
    const events: UiEvent[] = [];
    client.subscribeEvents((event) => {
      events.push(event);
    });
    await vi.waitFor(() => {
      expect(
        events.some((event) => event.type === "session.resync-required"),
      ).toBe(true);
    });
    await expect(
      client.getSessionView({
        sessionId: "root",
        runtimeEpoch: undefined,
        bindingGeneration: undefined,
      }),
    ).resolves.toMatchObject({
      version: baseline().version,
      bindingGeneration: 1,
    });
    emit({
      type: "session.changed",
      version: { ...baseline().version, sessionRevision: 8 },
    });
    await vi.waitFor(() => {
      expect(events.some((event) => event.type === "session.changed")).toBe(
        true,
      );
    });
    expect(events.some((event) => event.type === "snapshot.replaced")).toBe(
      false,
    );
    expect(backend.getSnapshot).not.toHaveBeenCalled();
  });
});

describe("readonly execution transports", () => {
  it("routes complete instance snapshots and conditional stop over REST and RPC without aborting the parent", async () => {
    const { request, backend, server } = await setup();
    const item = {
      rootSessionId: "root",
      subagentId: "instance",
      displayName: "Reviewer",
      description: "Review",
      createdAt: 1,
      updatedAt: 2,
      status: "running" as const,
      currentExecutionId: "current",
      latestExecutionId: "current",
      mode: "background" as const,
      approvalBlocked: true,
      settling: false,
      unprocessedMessageCount: 2,
    };
    backend.listSubagentInstances = vi.fn().mockResolvedValue({
      rootSessionId: "root",
      runtimeEpoch: epoch,
      revision: 7,
      complete: true,
      instances: [item],
    });
    backend.stopSubagent = vi.fn((input: UiSubagentStopInput) =>
      Promise.resolve({
        rootSessionId: "root",
        subagentId: "instance",
        expectedExecutionId: input.expectedExecutionId,
        outcome:
          input.expectedExecutionId === "current"
            ? ("accepted" as const)
            : ("execution_changed" as const),
        instance: {
          ...item,
          settling: input.expectedExecutionId === "current",
        },
      }),
    );
    const response = await request(
      `/v1/sessions/root/subagent-instances?${query}`,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: {
        revision: 7,
        complete: true,
        bindingGeneration: 1,
        instances: [item],
      },
    });
    const stopped = await request("/v1/sessions/root/subagents/instance/stop", {
      method: "POST",
      body: JSON.stringify({
        runtimeEpoch: epoch,
        bindingGeneration: 1,
        expectedExecutionId: "current",
      }),
    });
    expect(await stopped.json()).toMatchObject({
      result: { outcome: "accepted", instance: { settling: true } },
    });
    const remote = createRemoteUiBackendClient({
      authToken: "recovery-token",
      clientId: "remote-instances",
      port: server.port,
      startupIntent: { resumeSessionId: "root" },
    });
    cleanups.push(async () => remote.dispose());
    expect(
      (await remote.listSubagentInstances({ rootSessionId: "root" })).instances,
    ).toHaveLength(1);
    expect(
      await remote.stopSubagent({
        rootSessionId: "root",
        subagentId: "instance",
        expectedExecutionId: "old",
      }),
    ).toMatchObject({
      outcome: "execution_changed",
      instance: { currentExecutionId: "current" },
    });
    expect(backend.abortRun).not.toHaveBeenCalled();
    expect(
      (await request(`/v1/sessions/other/subagent-instances?${query}`)).status,
    ).toBe(409);
    expect(
      (
        await request("/v1/sessions/other/subagents/instance/stop", {
          method: "POST",
          body: JSON.stringify({
            runtimeEpoch: epoch,
            bindingGeneration: 1,
            expectedExecutionId: "current",
          }),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request("/v1/sessions/root/subagents/instance/stop", {
          method: "POST",
          body: JSON.stringify({ runtimeEpoch: epoch, bindingGeneration: 1 }),
        })
      ).status,
    ).toBe(400);
    expect(backend.stopSubagent).toHaveBeenCalledTimes(2);
    backend.stopSubagent = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("closed"), { code: "SUBAGENT_CLOSED" }),
      );
    expect(
      (
        await request("/v1/sessions/root/subagents/instance/stop", {
          method: "POST",
          body: JSON.stringify({
            runtimeEpoch: epoch,
            bindingGeneration: 1,
            expectedExecutionId: "current",
          }),
        })
      ).status,
    ).toBe(410);
    await expect(
      remote.stopSubagent({
        rootSessionId: "root",
        subagentId: "instance",
        expectedExecutionId: "current",
      }),
    ).rejects.toMatchObject({ code: "SUBAGENT_CLOSED" });
  });

  it("rejects a late complete snapshot after the client changes roots and refuses partial results", async () => {
    const { request, backend } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend.listSubagentInstances = vi.fn(async () => {
      await gate;
      return {
        rootSessionId: "root",
        runtimeEpoch: epoch,
        revision: 2,
        complete: true as const,
        instances: [],
      };
    });
    const reading = request(`/v1/sessions/root/subagent-instances?${query}`);
    await vi.waitFor(() => {
      expect(backend.listSubagentInstances).toHaveBeenCalledOnce();
    });
    await request("/v1/sessions/other/select", { method: "PATCH" });
    release();
    expect((await reading).status).toBe(409);
    backend.listSubagentInstances = vi.fn().mockResolvedValue({
      rootSessionId: "other",
      runtimeEpoch: epoch,
      revision: 3,
      complete: false,
      instances: [],
    });
    expect(
      (
        await request(
          `/v1/sessions/other/subagent-instances?runtimeEpoch=${epoch}&bindingGeneration=2`,
        )
      ).status,
    ).toBe(409);
  });

  it("shares REST/RPC root-bound reads and rejects another selected root", async () => {
    const { request, backend } = await setup();
    const execution = {
      executionId: "execution",
      subagentId: "agent",
      rootSessionId: "root",
      rootRunId: "run",
      status: "running" as const,
      createdAt: 1,
      updatedAt: 2,
      resultStored: false,
      delivery: "none" as const,
    };
    backend.listSubagentExecutions = vi.fn().mockResolvedValue({
      executions: [execution],
      hasMore: false,
      waiting: true,
      approvalBlocked: false,
      activeCount: 1,
      completedCount: 0,
    });
    backend.getSubagentExecutionView = vi.fn().mockResolvedValue({
      execution,
      messages: [],
      history: { hasMore: false },
      readOnly: true,
      reasoningMissing: false,
    });
    const list = await request(`/v1/sessions/root/subagents?${query}`);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({
      result: { executions: [execution], waiting: true },
    });
    const rest = await request(
      `/v1/sessions/root/subagents/execution?${query}`,
    );
    expect(rest.status).toBe(200);
    const rpc = await request("/api/rpc", {
      method: "POST",
      body: JSON.stringify({
        id: "read",
        clientId: "client",
        method: "getSubagentExecutionView",
        params: [
          {
            rootSessionId: "root",
            executionId: "execution",
            runtimeEpoch: epoch,
            bindingGeneration: 1,
          },
        ],
      }),
    });
    expect(await rpc.json()).toMatchObject({
      ok: true,
      result: { execution, readOnly: true },
    });
    expect(
      (await request(`/v1/sessions/other/subagents?${query}`)).status,
    ).toBe(409);
    expect(
      (await request(`/v1/sessions/root/subagents?${query}&limit=201`)).status,
    ).toBe(400);
  });
  it("authorizes one conversation watch and releases replaced or root-switched watches", async () => {
    const { request, backend, binding } = await setup({ conversation: true });
    expect(binding.subagentConversationVersion).toBe(1);
    const execution = {
      executionId: "execution",
      subagentId: "logical-child",
      rootSessionId: "root",
      rootRunId: "root-run",
      status: "running" as const,
      createdAt: 1,
      updatedAt: 1,
      resultStored: false,
      delivery: "none" as const,
    };
    backend.getSubagentConversationView = vi.fn(() =>
      Promise.resolve({
        rootSessionId: "root",
        subagentId: "logical-child",
        view: baseline("child"),
        messages: [],
        history: { hasMore: false, hasLater: false },
        executions: [execution],
        anchorFound: false,
        readOnly: true as const,
      }),
    );
    backend.retainSubagentConversation = vi.fn(() => Promise.resolve());
    backend.releaseSubagentConversation = vi.fn(() => Promise.resolve());
    const path = "/v1/sessions/root/subagents/logical-child/conversation";
    const read = await request(`${path}?${query}`);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      result: { view: { bindingGeneration: 1 } },
    });
    const watch = async (): Promise<{ watchId: string }> => {
      const response = await request(`${path}/watch`, {
        method: "POST",
        body: JSON.stringify({
          runtimeEpoch: epoch,
          bindingGeneration: 1,
        }),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { result: { watchId: string } })
        .result;
    };
    const first = await watch();
    const second = await watch();
    expect(first.watchId).not.toBe(second.watchId);
    expect(backend.retainSubagentConversation).toHaveBeenCalledTimes(2);
    expect(backend.releaseSubagentConversation).toHaveBeenCalledWith(
      expect.objectContaining({ watchId: first.watchId }),
    );
    const staleClose = await request(
      `${path}/watch?${query}&watchId=${first.watchId}`,
      { method: "DELETE" },
    );
    expect(staleClose.status).toBe(200);
    expect(backend.releaseSubagentConversation).toHaveBeenCalledTimes(1);
    await request("/v1/sessions/other/select", { method: "PATCH" });
    expect(backend.releaseSubagentConversation).toHaveBeenCalledWith(
      expect.objectContaining({ watchId: second.watchId }),
    );
    expect((await request(`${path}?${query}`)).status).toBe(409);
    expect(
      (
        await request(
          `/v1/sessions/other/subagents/logical-child/conversation?runtimeEpoch=${epoch}&bindingGeneration=2`,
        )
      ).status,
    ).toBe(409);
  });

  it("keeps the newer HTTP watch when an older retain finishes late", async () => {
    const { request, backend } = await setup({ conversation: true });
    let enteredA = (): void => undefined;
    let releaseA = (): void => undefined;
    const entered = new Promise<void>((resolve) => {
      enteredA = resolve;
    });
    const held = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const releases: string[] = [];
    backend.getSubagentConversationView = vi.fn(
      (input: UiSubagentConversationQuery) =>
        Promise.resolve({
          rootSessionId: "root",
          subagentId: input.subagentId,
          view: baseline("child"),
          messages: [],
          history: { hasMore: false, hasLater: false },
          executions: [],
          anchorFound: false,
          readOnly: true as const,
        }),
    );
    backend.retainSubagentConversation = vi.fn(
      async (input: UiSubagentConversationQuery & { watchId: string }) => {
        if (input.subagentId === "a") {
          enteredA();
          await held;
        }
      },
    );
    backend.releaseSubagentConversation = vi.fn(
      (input: UiSubagentConversationUnwatchQuery) => {
        releases.push(input.watchId);
        return Promise.resolve();
      },
    );
    const watch = (child: string): Promise<Response> =>
      request(`/v1/sessions/root/subagents/${child}/conversation/watch`, {
        method: "POST",
        body: JSON.stringify({ runtimeEpoch: epoch, bindingGeneration: 1 }),
      });
    const pendingA = watch("a");
    await entered;
    const responseB = await watch("b");
    expect(responseB.status).toBe(200);
    const b = (await responseB.json()) as { result: { watchId: string } };
    releaseA();
    const responseA = await pendingA;
    expect(responseA.status).toBe(409);
    expect(releases).toHaveLength(1);
    expect(releases[0]).not.toBe(b.result.watchId);
    const closeB = await request(
      `/v1/sessions/root/subagents/b/conversation/watch?${query}&watchId=${b.result.watchId}`,
      { method: "DELETE" },
    );
    expect(closeB.status).toBe(200);
    expect(releases).toContain(b.result.watchId);
  });

  it("releases a retained watch when its HTTP request is explicitly cancelled", async () => {
    const { request, backend } = await setup({ conversation: true });
    let entered = (): void => undefined;
    let release = (): void => undefined;
    const retaining = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend.retainSubagentConversation = vi.fn(async () => {
      entered();
      await held;
    });
    backend.releaseSubagentConversation = vi.fn(() => Promise.resolve());
    const watchId = "pending-watch";
    const pending = request(
      "/v1/sessions/root/subagents/logical-child/conversation/watch",
      {
        method: "POST",
        body: JSON.stringify({
          runtimeEpoch: epoch,
          bindingGeneration: 1,
          watchId,
        }),
      },
    );
    await retaining;
    const cancelled = await request(
      `/v1/sessions/root/subagents/logical-child/conversation/watch?${query}&watchId=${watchId}`,
      { method: "DELETE" },
    );
    expect(cancelled.status).toBe(200);
    release();
    expect((await pending).status).toBe(409);
    await vi.waitFor(() => {
      expect(backend.releaseSubagentConversation).toHaveBeenCalledTimes(1);
    });
  });

  it("rejects a watch whose cancellation arrives before admission", async () => {
    const { request, backend } = await setup({ conversation: true });
    const watchId = "cancel-before-post";
    backend.retainSubagentConversation = vi.fn(() => Promise.resolve());
    const cancelled = await request(
      `/v1/sessions/root/subagents/logical-child/conversation/watch?${query}&watchId=${watchId}`,
      { method: "DELETE" },
    );
    expect(cancelled.status).toBe(200);
    const response = await request(
      "/v1/sessions/root/subagents/logical-child/conversation/watch",
      {
        method: "POST",
        body: JSON.stringify({
          runtimeEpoch: epoch,
          bindingGeneration: 1,
          watchId,
        }),
      },
    );
    expect(response.status).toBe(409);
    expect(backend.retainSubagentConversation).not.toHaveBeenCalled();
  });

  it("preserves a newer watch when its POST arrives before an older POST and DELETE", async () => {
    const { request, backend } = await setup({ conversation: true });
    backend.getSubagentConversationView = vi.fn(
      (input: UiSubagentConversationQuery) =>
        Promise.resolve({
          rootSessionId: "root",
          subagentId: input.subagentId,
          view: baseline("child"),
          messages: [],
          history: { hasMore: false, hasLater: false },
          executions: [],
          anchorFound: false,
          readOnly: true as const,
        }),
    );
    backend.retainSubagentConversation = vi.fn(() => Promise.resolve());
    backend.releaseSubagentConversation = vi.fn(() => Promise.resolve());
    const watch = (
      child: string,
      watchId: string,
      watchSequence?: number,
    ): Promise<Response> =>
      request(`/v1/sessions/root/subagents/${child}/conversation/watch`, {
        method: "POST",
        body: JSON.stringify({
          runtimeEpoch: epoch,
          bindingGeneration: 1,
          watchId,
          ...(watchSequence === undefined ? {} : { watchSequence }),
        }),
      });
    const b = await watch("b", "newer", 2);
    expect(b.status).toBe(200);
    expect((await watch("a", "older", 1)).status).toBe(409);
    expect((await watch("a", "legacy-without-sequence")).status).toBe(409);
    expect(backend.retainSubagentConversation).toHaveBeenCalledTimes(1);
    const staleDelete = await request(
      `/v1/sessions/root/subagents/a/conversation/watch?${query}&watchId=older`,
      { method: "DELETE" },
    );
    expect(staleDelete.status).toBe(200);
    expect(backend.releaseSubagentConversation).not.toHaveBeenCalled();
    const closeB = await request(
      `/v1/sessions/root/subagents/b/conversation/watch?${query}&watchId=newer`,
      { method: "DELETE" },
    );
    expect(closeB.status).toBe(200);
    expect(backend.releaseSubagentConversation).toHaveBeenCalledWith(
      expect.objectContaining({ watchId: "newer" }),
    );
  });

  it("drops an execution response when the root binding changes during the read", async () => {
    const { request, backend } = await setup();
    let release: (
      value: import("ohbaby-sdk").UiSubagentExecutionList,
    ) => void = () => undefined;
    let announce: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    backend.listSubagentExecutions = () => {
      announce();
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    const pending = request(`/v1/sessions/root/subagents?${query}`);
    await started;
    expect(
      (await request("/v1/sessions/other/select", { method: "PATCH" })).status,
    ).toBe(200);
    release({
      executions: [],
      hasMore: false,
      waiting: false,
      approvalBlocked: false,
      activeCount: 0,
      completedCount: 0,
    });
    expect((await pending).status).toBe(409);
  });
});

it("blocks stale Web writes and switches events to an upgrade notice when a new RPC client enables Auto-review", async () => {
  const { backend, server, request, binding, emit } = await setup();
  expect(binding).toMatchObject({ autoReview: true, sessionSettings: true });
  let level: import("ohbaby-sdk").UiPermissionLevel = "default";
  backend.getSessionIndex = (): ReturnType<
    UiBackendClient["getSessionIndex"]
  > => Promise.resolve([{ ...roots[0], permissionLevel: level }, roots[1]]);
  backend.setPermission = vi.fn<UiBackendClient["setPermission"]>((update) => {
    level = update.level ?? level;
    emit({
      type: "session.changed",
      version: baseline().version,
      session: { ...roots[0], permissionLevel: level },
    });
    return Promise.resolve({ level, mode: "auto" as const, sessionRules: [] });
  });
  const client = createRemoteUiBackendClient({
    clientId: "new",
    port: server.port,
    authToken: "recovery-token",
    startupIntent: { resumeSessionId: "root" },
  });
  const response = await request("/v1/events");
  const reader = response.body?.getReader() as
    | ReadableStreamDefaultReader<Uint8Array>
    | undefined;
  if (!reader) throw new Error("Missing SSE body");
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      '"autoReview":true',
    );
    await expect(
      client.setPermission({ sessionId: "root", level: "auto-review" }),
    ).resolves.toMatchObject({ level: "auto-review" });
    expect(client.autoReviewSupported).toBe(true);
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(frame).toContain("session.unavailable");
    expect(frame).toContain("Update the client");
    expect(frame).not.toContain('"auto-review"');
    const index = await request("/v1/sessions/index");
    expect(await index.json()).toMatchObject({ sessions: [{ id: "other" }] });
    const stale = await request("/v1/permission", {
      method: "PATCH",
      body: JSON.stringify({
        sessionId: "root",
        level: "full-access",
        context: binding,
      }),
    });
    expect(stale.ok).toBe(false);
    expect(await stale.text()).toMatch(/Update the client/);
    const legacyRpc = await request("/api/rpc", {
      method: "POST",
      body: JSON.stringify({
        id: "overwrite",
        clientId: "client",
        method: "setPermission",
        params: [{ sessionId: "root", level: "default" }, binding],
      }),
    });
    expect(await legacyRpc.json()).toMatchObject({
      ok: false,
      error: { message: "Update the client to use this Auto-review session" },
    });
    const registration = (autoReview: boolean): Promise<Response> =>
      request("/v1/clients", {
        method: "POST",
        body: JSON.stringify({
          clientId: "client",
          autoReview,
          startupIntent: {
            resumeSessionId: "root",
            initialPermission: { level: "default" },
          },
        }),
      });
    expect(await (await registration(false)).text()).toContain(
      "Update the client",
    );
    expect(backend.setPermission).toHaveBeenCalledOnce();
    expect((await registration(true)).ok).toBe(true);
    expect(level).toBe("default");
  } finally {
    await reader.cancel();
    await client.dispose();
  }
});

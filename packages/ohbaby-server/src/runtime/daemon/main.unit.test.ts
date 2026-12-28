import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { readProcessStart } from "../../../../ohbaby-agent/src/shell/process-identity.js";
import { NodeSqliteConnection } from "../../../../ohbaby-agent/src/services/database/connection.js";
import { describe, expect, it, vi } from "vitest";
import type { UiBackendClient } from "ohbaby-sdk";
import type { PersistentUiBackendOptions } from "ohbaby-agent";

/** Marks a fixture record as this test process, which stands in for a service. */
async function ownStartToken(): Promise<string> {
  const start = await readProcessStart(process.pid);
  if (start.state !== "present") throw new Error("Process start unavailable");
  return start.startToken;
}

const noopLogger = { emit: (): void => undefined };

function createFakeBackend(dispose: () => Promise<void>): UiBackendClient & {
  initialize(): Promise<void>;
  dispose(): Promise<void>;
} {
  return {
    initialize: () => Promise.resolve(),
    exportSession: () => Promise.reject(new Error("Not implemented")),
    getSessionIndex: () => Promise.resolve([]),
    getSelectedSessionId: () => Promise.resolve(null),
    createSession: () =>
      Promise.resolve({
        id: "new",
        title: "New",
        createdAt: "2026-09-24",
        updatedAt: "2026-09-24",
      }),
    selectSession: () => Promise.resolve(),
    getPermissionSnapshot: (input) =>
      Promise.resolve({
        permissionEpoch: "test-epoch",
        rootSessionId: input.rootSessionId,
        permissionRevision: 0,
        requests: [],
      }),
    subscribePermissionEvents: () => () => undefined,
    abortRun: vi.fn(() => Promise.resolve()),
    updateSessionModel: vi.fn(() =>
      Promise.resolve({
        id: "s",
        title: "test",
        messages: [],
        createdAt: "now",
        updatedAt: "now",
      }),
    ),
    selectDefaultModel: vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        active: null,
        subagent: null,
        models: [],
      }),
    ),
    selectSubagentModel: vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        active: null,
        subagent: null,
        models: [],
      }),
    ),
    updateSessionReasoning: vi.fn(() =>
      Promise.reject(new Error("Unused reasoning test stub")),
    ),
    renameSession: vi.fn(() =>
      Promise.reject(new Error("Unused rename test stub")),
    ),
    forkSession: vi.fn(() => Promise.reject(new Error("unused"))),
    rewindSession: vi.fn(() => Promise.reject(new Error("unused"))),
    openSideChat: vi.fn(() => Promise.reject(new Error("unused"))),
    listSideChats: vi.fn(() => Promise.resolve({ sideChats: [] })),
    closeSideChat: vi.fn(() => Promise.resolve()),
    archiveSession: vi.fn(() => Promise.resolve()),
    compactSession: vi.fn(() =>
      Promise.resolve({
        sessionId: "session_1",
        status: "not-needed" as const,
        usageAfter: {
          contextLimit: 100,
          currentTokens: 1,
          modelId: "fake-model",
          remainingTokens: 99,
          usageRatio: 0.01,
        },
        usageBefore: {
          contextLimit: 100,
          currentTokens: 1,
          modelId: "fake-model",
          remainingTokens: 99,
          usageRatio: 0.01,
        },
      }),
    ),
    connectModel: vi.fn(() =>
      Promise.resolve({
        apiKeyEnv: "FAKE_API_KEY",
        baseUrl: "https://example.invalid/v1",
        contextWindowSource: "default" as const,
        contextWindowTokens: 100,
        envPath: ".env",
        interfaceProvider: "openai-compatible" as const,
        model: "fake-model",
        modelJsonPath: "model.json",
        provider: "fake",
        saved: true as const,
      }),
    ),
    probeModelContextWindow: vi.fn(() =>
      Promise.resolve({
        contextWindowSource: "default" as const,
        contextWindowTokens: 128_000,
      }),
    ),
    setSearchApiKey: vi.fn(() =>
      Promise.resolve({
        apiKeyEnv: "TAVILY_API_KEY",
        envPath: ".env",
        provider: "tavily" as const,
        searchJsonPath: "search.json",
      }),
    ),
    setPermission: vi.fn(
      (input: Parameters<UiBackendClient["setPermission"]>[0]) =>
        Promise.resolve({
          level: input.level ?? "default",
          mode: input.mode ?? "auto",
          sessionRules: [],
        }),
    ),
    dispose,
    executeCommand: vi.fn(() =>
      Promise.resolve({
        status: "completed" as const,
        commandRunId: "command_1",
        clientInvocationId: "invoke_1",
        outputCount: 0,
        eventCount: 0,
      }),
    ),
    getContextWindowUsage: vi.fn(() => Promise.resolve(null)),
    getCurrentModel: vi.fn(() => Promise.resolve(null)),
    getSnapshot: vi.fn(() =>
      Promise.resolve({
        activeSessionId: null,
        permissions: [],
        runs: [],
        sessions: [],
        status: { kind: "idle" as const },
      }),
    ),
    listCommands: vi.fn(() => Promise.resolve({ commands: [], version: "v1" })),
    respondInteraction: vi.fn(() => Promise.resolve()),
    respondPermission: vi.fn(() => Promise.resolve()),
    submitPromptAccepted: vi.fn(() =>
      Promise.resolve({
        clientRequestId: "request_fake",
        createdAt: "2026-08-14T00:00:00.000Z",
        promptId: "prompt_fake",
        sessionId: "session_fake",
        status: "queued" as const,
        userMessageId: "message_fake",
      }),
    ),
    submitPromptAndWait: vi.fn(() =>
      Promise.resolve({
        prompt: {
          clientRequestId: "request_fake",
          createdAt: "2026-08-14T00:00:00.000Z",
          endedAt: "2026-08-14T00:00:01.000Z",
          promptId: "prompt_fake",
          scopeKey: "/workspace",
          sessionId: "session_fake",
          status: "succeeded" as const,
          text: "",
          updatedAt: "2026-08-14T00:00:01.000Z",
          userMessageId: "message_fake",
        },
      }),
    ),
    waitForPrompt: vi.fn(() =>
      Promise.resolve({
        prompt: {
          clientRequestId: "request_fake",
          createdAt: "2026-08-14T00:00:00.000Z",
          endedAt: "2026-08-14T00:00:01.000Z",
          promptId: "prompt_fake",
          scopeKey: "/workspace",
          sessionId: "session_fake",
          status: "succeeded" as const,
          text: "",
          updatedAt: "2026-08-14T00:00:01.000Z",
          userMessageId: "message_fake",
        },
      }),
    ),
    resubmitRetainedPrompt: () =>
      Promise.reject(new Error("Unused retained resubmission stub")),
    editQueuedPrompt: vi.fn(() =>
      Promise.reject(new Error("No queued prompt in fake backend")),
    ),
    steerQueuedPrompt: vi.fn(() => Promise.reject(new Error("unused"))),
    resendSteerInput: vi.fn(() => Promise.reject(new Error("unused"))),
    cancelQueuedPrompt: vi.fn(() =>
      Promise.reject(new Error("No queued prompt in fake backend")),
    ),
    acquirePromptEditLease: vi.fn(() =>
      Promise.reject(new Error("No queued prompt in fake backend")),
    ),
    renewPromptEditLease: vi.fn(() =>
      Promise.reject(new Error("No queued prompt in fake backend")),
    ),
    releasePromptEditLease: vi.fn(() =>
      Promise.reject(new Error("No queued prompt in fake backend")),
    ),
    subscribeEvents: vi.fn(() => vi.fn()),
  };
}

function createProviderStream(text: string): AsyncGenerator<{
  readonly finishReason: "stop";
  readonly textDelta: string;
}> {
  return (async function* (): AsyncGenerator<{
    readonly finishReason: "stop";
    readonly textDelta: string;
  }> {
    yield await Promise.resolve({ finishReason: "stop", textDelta: text });
  })();
}

function createFakeLLMClient(
  text: string,
): NonNullable<PersistentUiBackendOptions["llmClient"]> {
  return {
    config: {
      apiKeyEnv: "FAKE_API_KEY",
      baseUrl: "https://example.invalid/v1",
      interfaceProvider: "openai-compatible",
      maxTokens: 128,
      model: "fake-model",
      provider: "fake",
      temperature: 0,
    },
    provider: {
      client: { kind: "fake" },
      id: "fake",
      isAbortError(): boolean {
        return false;
      },
      kind: "openai-compatible",
      streamResponse(): Promise<
        AsyncIterable<{
          readonly finishReason: "stop";
          readonly textDelta: string;
        }>
      > {
        return Promise.resolve(createProviderStream(text));
      },
    },
  };
}

describe("startDaemonServer", () => {
  it("preserves the startup failure when diagnostics disposal also rejects", async () => {
    vi.resetModules();
    const startupError = new Error("primary server startup failed");
    const beforeBackendStart = vi.fn(() => Promise.resolve());
    const backendCleanup = vi.fn(() => Promise.resolve());
    const disposeDiagnostics = vi.fn(() =>
      Promise.reject(new Error("diagnostics dispose failed")),
    );
    vi.doMock("ohbaby-agent", async (importOriginal) => {
      const actual = await importOriginal<typeof import("ohbaby-agent")>();
      return {
        ...actual,
        closePersistentUiBackendDatabase: vi.fn(),
        createPersistentUiBackendClient: vi.fn(() =>
          createFakeBackend(vi.fn(() => Promise.resolve())),
        ),
        McpManager: { disposeAll: vi.fn(() => Promise.resolve()) },
      };
    });
    vi.doMock("./server.js", () => ({
      createDaemonHttpServer: vi.fn(() => ({
        host: "127.0.0.1",
        port: 4096,
        start: vi.fn(() => Promise.reject(startupError)),
        stop: vi.fn(() => Promise.resolve()),
        url: "http://127.0.0.1:4096",
      })),
    }));

    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-main-"));
    try {
      const { startDaemonServer } = await import("./main.js");
      await expect(
        startDaemonServer({
          beforeBackendStart,
          backendCleanup,
          diagnosticsFactory: () =>
            Promise.resolve({
              dispose: disposeDiagnostics,
              flush: () => Promise.resolve(),
              logger: noopLogger,
            }),
          pidFilePath: join(tempDir, "daemon.pid"),
          port: 0,
          scopeRoot: tempDir,
          stateFilePath: join(tempDir, "daemon-state.json"),
        }),
      ).rejects.toBe(startupError);
      expect(disposeDiagnostics).toHaveBeenCalledOnce();
      expect(beforeBackendStart).toHaveBeenCalledOnce();
      expect(backendCleanup).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("ohbaby-agent");
      vi.doUnmock("./server.js");
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("uses the agent package version for daemon discovery metadata by default", async () => {
    vi.resetModules();
    let capturedPackageVersion: string | undefined;
    vi.doMock("ohbaby-agent", async (importOriginal) => ({
      ...(await importOriginal<typeof import("ohbaby-agent")>()),
      closePersistentUiBackendDatabase: vi.fn(),
      createSessionIdGenerator: (): (() => string) => () => "session_test",
      createPersistentUiBackendClient: vi.fn(() =>
        createFakeBackend(vi.fn(() => Promise.resolve())),
      ),
      getAgentPackageVersion: (): string => "9.9.9",
      McpManager: { disposeAll: vi.fn(() => Promise.resolve()) },
      NOOP_LOGGER: noopLogger,
    }));
    vi.doMock("./server.js", () => ({
      createDaemonHttpServer: vi.fn(
        (options: { readonly packageVersion?: string }) => {
          capturedPackageVersion = options.packageVersion;
          return {
            host: "127.0.0.1",
            port: 4096,
            start: vi.fn(() => Promise.resolve()),
            stop: vi.fn(() => Promise.resolve()),
            url: "http://127.0.0.1:4096",
          };
        },
      ),
    }));

    try {
      const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-main-"));
      const { startDaemonServer } = await import("./main.js");
      try {
        const daemon = await startDaemonServer({
          pidFilePath: join(tempDir, "daemon.pid"),
          port: 0,
          scopeRoot: tempDir,
          stateFilePath: join(tempDir, "daemon-state.json"),
        });
        await daemon.stop();
      } finally {
        await rm(tempDir, { force: true, recursive: true });
      }

      expect(capturedPackageVersion).toBe("9.9.9");
    } finally {
      vi.doUnmock("ohbaby-agent");
      vi.doUnmock("./server.js");
    }
  });

  it("does not configure idle exit for a foreground daemon server", async () => {
    vi.resetModules();
    let capturedIdleTimeoutMs: number | undefined;
    const closePersistentUiBackendDatabase = vi.fn();
    const createPersistentUiBackendClient = vi.fn(() =>
      createFakeBackend(vi.fn(() => Promise.resolve())),
    );
    vi.doMock("ohbaby-agent", async (importOriginal) => ({
      ...(await importOriginal<typeof import("ohbaby-agent")>()),
      closePersistentUiBackendDatabase,
      createSessionIdGenerator: (): (() => string) => () => "session_test",
      createPersistentUiBackendClient,
      getAgentPackageVersion: (): string => "0.1.0",
      McpManager: { disposeAll: vi.fn(() => Promise.resolve()) },
      NOOP_LOGGER: noopLogger,
    }));
    vi.doMock("./server.js", () => ({
      createDaemonHttpServer: vi.fn(() => ({
        host: "127.0.0.1",
        port: 4096,
        start: vi.fn(() => Promise.resolve()),
        stop: vi.fn(() => Promise.resolve()),
        url: "http://127.0.0.1:4096",
      })),
    }));
    vi.doMock("./supervisor.js", () => ({
      Supervisor: class {
        constructor(
          private readonly options: {
            readonly bootstrap: () => Promise<{
              readonly start: () => Promise<void>;
              readonly stop: () => Promise<void>;
            }>;
            readonly idleTimeoutMs?: number;
          },
        ) {
          capturedIdleTimeoutMs = options.idleTimeoutMs;
        }

        async start(): Promise<void> {
          await (await this.options.bootstrap()).start();
        }

        stop(): Promise<void> {
          return Promise.resolve();
        }
      },
    }));

    try {
      const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-main-"));
      const { startDaemonServer } = await import("./main.js");
      try {
        await startDaemonServer({
          pidFilePath: join(tempDir, "daemon.pid"),
          port: 0,
          scopeRoot: tempDir,
          stateFilePath: join(tempDir, "daemon-state.json"),
        });
      } finally {
        await rm(tempDir, { force: true, recursive: true });
      }

      expect(capturedIdleTimeoutMs).toBeUndefined();
    } finally {
      vi.doUnmock("ohbaby-agent");
      vi.doUnmock("./server.js");
      vi.doUnmock("./supervisor.js");
    }
  });

  it("writes connection metadata to the daemon state file", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-main-"));
    const disposeAll = vi.fn(() => Promise.resolve());
    const closePersistentUiBackendDatabase = vi.fn();
    const createPersistentUiBackendClient = vi.fn(() =>
      createFakeBackend(vi.fn(() => Promise.resolve())),
    );
    vi.doMock("ohbaby-agent", async (importOriginal) => ({
      ...(await importOriginal<typeof import("ohbaby-agent")>()),
      closePersistentUiBackendDatabase,
      createSessionIdGenerator: (): (() => string) => () => "session_test",
      createPersistentUiBackendClient,
      getAgentPackageVersion: (): string => "0.1.0",
      McpManager: { disposeAll },
      NOOP_LOGGER: noopLogger,
    }));

    try {
      const stateFilePath = join(tempDir, "daemon-state.json");
      const { startDaemonServer } = await import("./main.js");
      const daemon = await startDaemonServer({
        authToken: "token_1",
        packageVersion: "0.1.0",
        pidFilePath: join(tempDir, "daemon.pid"),
        port: 0,
        scopeRoot: tempDir,
        stateFilePath,
      });

      const state = JSON.parse(await readFile(stateFilePath, "utf8")) as Record<
        string,
        unknown
      >;
      expect(state).toMatchObject({
        authToken: "token_1",
        host: "127.0.0.1",
        packageVersion: "0.1.0",
        pid: process.pid,
        port: daemon.port,
        scopeRoot: tempDir,
        status: "running",
      });

      await daemon.stop();
    } finally {
      vi.doUnmock("ohbaby-agent");
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("keeps desktop assets private while preserving authenticated daemon APIs", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-desktop-owner-"));
    vi.stubEnv("OHBABY_HOME", tempDir);
    vi.stubEnv("OHBABY_DB_PATH", join(tempDir, "test.db"));
    vi.stubEnv("OHBABY_STORAGE_ROOT", join(tempDir, "storage"));
    const desktopKey = "test-private-launch-key";
    const authToken = "test-daemon-bearer";
    const headers = { "x-ohbaby-desktop-key": desktopKey, accept: "text/html" };
    const webAssetsDir = join(tempDir, "web");
    const options = {
      webAssetsDir,
      workdir: tempDir,
      port: 0,
      authToken,
      llmClient: createFakeLLMClient("unused"),
    };
    try {
      await mkdir(webAssetsDir);
      await writeFile(join(webAssetsDir, "index.html"), "<head></head>");
      await writeFile(join(webAssetsDir, "bundle.js"), "window.test = true");
      const { startDaemonServer, readDaemonStatus } = await import("./main.js");
      const daemon = await startDaemonServer({ ...options, desktopKey });
      try {
        const state = await readDaemonStatus({ workdir: tempDir });
        expect(state?.desktop).toBe(true);
        expect(
          await readFile(join(tempDir, "server", "daemon-state.json"), "utf8"),
        ).not.toContain(desktopKey);
        const healthCheck = vi.fn(() => Promise.resolve(true));
        await expect(
          startDaemonServer({ ...options, healthCheck }),
        ).rejects.toThrow("Close the ohbaby desktop app before starting Web.");
        await expect(
          startDaemonServer({ ...options, desktopKey, healthCheck }),
        ).rejects.toThrow("desktop service is already running");
        expect(healthCheck).not.toHaveBeenCalled();

        const origin = new URL(daemon.url).origin;
        for (const path of ["/", "/index.html", "/bundle.js", "/fallback"]) {
          for (const key of [undefined, "wrong-key"]) {
            const blocked = await fetch(origin + path, {
              headers: key ? { "x-ohbaby-desktop-key": key } : {},
            });
            expect(blocked.status).toBe(403);
            expect(await blocked.text()).toBe(
              "Close the ohbaby desktop app before starting Web.",
            );
          }
          const response = await fetch(origin + path, { headers });
          expect(response.status).toBe(200);
          expect(response.headers.get("cache-control")).toBe("no-store");
          const body = await response.text();
          expect(body).not.toContain(desktopKey);
          expect(body).toContain(
            path === "/bundle.js" ? "window.test" : authToken,
          );
        }
        const health = await fetch(origin + "/api/health", {
          headers: { authorization: `Bearer ${authToken}` },
        });
        expect(await health.json()).toEqual({
          ok: true,
          packageVersion: state?.packageVersion,
        });
      } finally {
        await daemon.stop();
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("reuses a healthy server state for the same scope", async () => {
    const beforeBackendStart = vi.fn(() => Promise.resolve());
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-main-"));
    const stateFilePath = join(tempDir, "daemon-state.json");
    const scopeRoot = join(tempDir, "repo");
    await mkdir(scopeRoot, { recursive: true });
    await writeFile(
      stateFilePath,
      `${JSON.stringify({
        authToken: "token_1",
        host: "127.0.0.1",
        packageVersion: "0.1.0",
        pid: process.pid,
        pidToken: "pid_token",
        startToken: await ownStartToken(),
        port: 4096,
        scopeRoot,
        status: "running",
        updatedAt: Date.now(),
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(tempDir, "daemon.pid"),
      `${JSON.stringify({ pid: process.pid, startedAt: 1, startToken: await ownStartToken(), token: "pid_token" })}\n`,
      "utf8",
    );

    try {
      const { startDaemonServer } = await import("./main.js");
      await expect(
        startDaemonServer({
          desktopKey: "test-private-launch-key",
          beforeBackendStart,
          packageVersion: "0.1.0",
          pidFilePath: join(tempDir, "daemon.pid"),
          scopeRoot,
          stateFilePath,
        }),
      ).rejects.toThrow("Stop ohbaby Web");
      const daemon = await startDaemonServer({
        beforeBackendStart,
        healthCheck: () => Promise.resolve(true),
        packageVersion: "0.1.0",
        pidFilePath: join(tempDir, "daemon.pid"),
        scopeRoot,
        stateFilePath,
      });

      expect(beforeBackendStart).not.toHaveBeenCalled();
      expect(daemon).toMatchObject({
        host: "127.0.0.1",
        port: 4096,
        reused: true,
        scopeRoot,
      });
      expect(new URL(daemon.url).origin).toBe("http://127.0.0.1:4096");
      expect(
        new URLSearchParams(new URL(daemon.url).hash.slice(1)).get("directory"),
      ).toBe(scopeRoot);
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("refuses cross-version reuse without stopping the live server", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-version-"));
    const stateFilePath = join(tempDir, "daemon-state.json");
    const healthCheck = vi.fn(() => Promise.resolve(true));
    await writeFile(
      stateFilePath,
      `${JSON.stringify({
        authToken: "token_1",
        host: "127.0.0.1",
        packageVersion: "0.1.6",
        pid: process.pid,
        pidToken: "pid_token",
        startToken: await ownStartToken(),
        port: 4096,
        status: "running",
        updatedAt: Date.now(),
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(tempDir, "daemon.pid"),
      `${JSON.stringify({ pid: process.pid, startedAt: 1, startToken: await ownStartToken(), token: "pid_token" })}\n`,
      "utf8",
    );

    try {
      const { startDaemonServer } = await import("./main.js");
      await expect(
        startDaemonServer({
          healthCheck,
          packageVersion: "0.1.7",
          pidFilePath: join(tempDir, "daemon.pid"),
          scopeRoot: join(tempDir, "repo"),
          stateFilePath,
        }),
      ).rejects.toThrow(
        /version 0\.1\.6.*CLI is version 0\.1\.7.*not stopped automatically/iu,
      );
      expect(healthCheck).not.toHaveBeenCalled();
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("treats a live server with missing version metadata as incompatible", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-version-"));
    const stateFilePath = join(tempDir, "daemon-state.json");
    await writeFile(
      stateFilePath,
      `${JSON.stringify({
        authToken: "token_1",
        host: "127.0.0.1",
        pid: process.pid,
        pidToken: "pid_token",
        startToken: await ownStartToken(),
        port: 4096,
        status: "running",
        updatedAt: Date.now(),
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(tempDir, "daemon.pid"),
      `${JSON.stringify({ pid: process.pid, startedAt: 1, startToken: await ownStartToken(), token: "pid_token" })}\n`,
      "utf8",
    );

    try {
      const { startDaemonServer } = await import("./main.js");
      await expect(
        startDaemonServer({
          packageVersion: "0.1.7",
          pidFilePath: join(tempDir, "daemon.pid"),
          scopeRoot: join(tempDir, "repo"),
          stateFilePath,
        }),
      ).rejects.toThrow(/server version unknown.*CLI is version 0\.1\.7/iu);
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("waits for a live pid owner to publish ready state", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-readiness-"));
    const pidFilePath = join(tempDir, "daemon.pid");
    const stateFilePath = join(tempDir, "daemon-state.json");
    const scopeRoot = join(tempDir, "repo");
    await mkdir(scopeRoot);
    await writeFile(
      pidFilePath,
      `${JSON.stringify({ pid: process.pid, startedAt: 1, startToken: await ownStartToken(), token: "pid_token" })}\n`,
      "utf8",
    );
    const startToken = await ownStartToken();
    const publishState = setTimeout(() => {
      void writeFile(
        stateFilePath,
        `${JSON.stringify({
          authToken: "token_1",
          host: "127.0.0.1",
          packageVersion: "0.1.7",
          pid: process.pid,
          pidToken: "pid_token",
          startToken,
          port: 4096,
          status: "running",
          updatedAt: Date.now(),
        })}\n`,
        "utf8",
      );
    }, 50);

    try {
      const { startDaemonServer } = await import("./main.js");
      const daemon = await startDaemonServer({
        healthCheck: () => Promise.resolve(true),
        packageVersion: "0.1.7",
        pidFilePath,
        scopeRoot,
        stateFilePath,
      });
      expect(daemon.reused).toBe(true);
    } finally {
      clearTimeout(publishState);
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("rejects changing the explicit port for an already running same-scope server", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-main-"));
    const disposeAll = vi.fn(() => Promise.resolve());
    const closePersistentUiBackendDatabase = vi.fn();
    const createPersistentUiBackendClient = vi.fn(() =>
      createFakeBackend(vi.fn(() => Promise.resolve())),
    );
    vi.doMock("ohbaby-agent", async (importOriginal) => ({
      ...(await importOriginal<typeof import("ohbaby-agent")>()),
      closePersistentUiBackendDatabase,
      createSessionIdGenerator: (): (() => string) => () => "session_test",
      createPersistentUiBackendClient,
      getAgentPackageVersion: (): string => "0.1.0",
      McpManager: { disposeAll },
      NOOP_LOGGER: noopLogger,
    }));

    try {
      const scopeRoot = join(tempDir, "repo");
      const pidFilePath = join(tempDir, "daemon.pid");
      const stateFilePath = join(tempDir, "daemon-state.json");
      const { startDaemonServer } = await import("./main.js");
      const daemon = await startDaemonServer({
        pidFilePath,
        port: 0,
        scopeRoot,
        stateFilePath,
      });
      const requestedPort =
        daemon.port === 65_535 ? daemon.port - 1 : daemon.port + 1;

      await expect(
        startDaemonServer({
          pidFilePath,
          port: requestedPort,
          scopeRoot,
          stateFilePath,
        }),
      ).rejects.toThrow(/already running.*stop.*changing host or port/iu);

      await daemon.stop();
    } finally {
      vi.doUnmock("ohbaby-agent");
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("rejects changing the explicit host for an already running same-scope server", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-main-"));
    const disposeAll = vi.fn(() => Promise.resolve());
    const closePersistentUiBackendDatabase = vi.fn();
    const createPersistentUiBackendClient = vi.fn(() =>
      createFakeBackend(vi.fn(() => Promise.resolve())),
    );
    vi.doMock("ohbaby-agent", async (importOriginal) => ({
      ...(await importOriginal<typeof import("ohbaby-agent")>()),
      closePersistentUiBackendDatabase,
      createSessionIdGenerator: (): (() => string) => () => "session_test",
      createPersistentUiBackendClient,
      getAgentPackageVersion: (): string => "0.1.0",
      McpManager: { disposeAll },
      NOOP_LOGGER: noopLogger,
    }));

    try {
      const scopeRoot = join(tempDir, "repo");
      const pidFilePath = join(tempDir, "daemon.pid");
      const stateFilePath = join(tempDir, "daemon-state.json");
      const { startDaemonServer } = await import("./main.js");
      const daemon = await startDaemonServer({
        pidFilePath,
        port: 0,
        scopeRoot,
        stateFilePath,
      });

      await expect(
        startDaemonServer({
          host: "localhost",
          pidFilePath,
          scopeRoot,
          stateFilePath,
        }),
      ).rejects.toThrow(/already running.*stop.*changing host or port/iu);

      await daemon.stop();
    } finally {
      vi.doUnmock("ohbaby-agent");
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("fails clearly when a same-scope live pid does not answer health checks", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-main-"));
    const stateFilePath = join(tempDir, "daemon-state.json");
    const scopeRoot = join(tempDir, "repo");
    await mkdir(scopeRoot, { recursive: true });
    await writeFile(
      stateFilePath,
      `${JSON.stringify({
        authToken: "token_1",
        host: "127.0.0.1",
        packageVersion: "0.1.0",
        pid: process.pid,
        pidToken: "pid_token",
        startToken: await ownStartToken(),
        port: 4096,
        scopeRoot,
        status: "running",
        updatedAt: Date.now(),
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(tempDir, "daemon.pid"),
      `${JSON.stringify({ pid: process.pid, startedAt: 1, startToken: await ownStartToken(), token: "pid_token" })}\n`,
      "utf8",
    );

    try {
      const { startDaemonServer } = await import("./main.js");
      await expect(
        startDaemonServer({
          healthCheck: () => Promise.resolve(false),
          packageVersion: "0.1.0",
          pidFilePath: join(tempDir, "daemon.pid"),
          scopeRoot,
          stateFilePath,
        }),
      ).rejects.toThrow(/running.*did not answer.*health/iu);
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("reuses the daemon but targets the selected Git subdirectory", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-scope-"));
    const repo = join(tempDir, "repo");
    const child = join(repo, "packages", "app");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(child, { recursive: true });
    const disposeAll = vi.fn(() => Promise.resolve());
    const closePersistentUiBackendDatabase = vi.fn();
    const createPersistentUiBackendClient = vi.fn(() =>
      createFakeBackend(vi.fn(() => Promise.resolve())),
    );
    vi.doMock("ohbaby-agent", async (importOriginal) => {
      const actual = await importOriginal<typeof import("ohbaby-agent")>();
      return {
        ...actual,
        closePersistentUiBackendDatabase,
        createPersistentUiBackendClient,
        getAgentPackageVersion: (): string => "0.1.0",
        McpManager: { disposeAll },
      };
    });

    try {
      const { startDaemonServer } = await import("./main.js");
      const first = await startDaemonServer({
        defaultPort: 0,
        workdir: repo,
      });
      const second = await startDaemonServer({
        defaultPort: 0,
        workdir: child,
      });

      expect(second.reused).toBe(true);
      expect(second.scopeRoot).toBe(await realpath(child));
      expect(
        new URLSearchParams(new URL(second.url).hash.slice(1)).get("directory"),
      ).toBe(second.scopeRoot);
      expect(new URL(second.url).origin).toBe(new URL(first.url).origin);

      await first.stop();
    } finally {
      vi.doUnmock("ohbaby-agent");
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("reuses one user-level server when started from different repositories", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-global-"));
    const repoA = join(tempDir, "repo-a");
    const repoB = join(tempDir, "repo-b");
    await mkdir(join(repoA, ".git"), { recursive: true });
    await mkdir(join(repoB, ".git"), { recursive: true });
    const disposeAll = vi.fn(() => Promise.resolve());
    vi.doMock("ohbaby-agent", async (importOriginal) => {
      const actual = await importOriginal<typeof import("ohbaby-agent")>();
      return {
        ...actual,
        closePersistentUiBackendDatabase: vi.fn(),
        createPersistentUiBackendClient: vi.fn(() =>
          createFakeBackend(vi.fn(() => Promise.resolve())),
        ),
        getAgentPackageVersion: (): string => "0.1.7",
        McpManager: { disposeAll },
      };
    });

    try {
      const { startDaemonServer } = await import("./main.js");
      const first = await startDaemonServer({
        defaultPort: 0,
        homeDirectory: tempDir,
        workdir: repoA,
      });
      const second = await startDaemonServer({
        defaultPort: 0,
        homeDirectory: tempDir,
        workdir: repoB,
      });

      expect(second.reused).toBe(true);
      expect(new URL(second.url).origin).toBe(new URL(first.url).origin);
      expect(
        new URLSearchParams(new URL(second.url).hash.slice(1)).get("directory"),
      ).toBe(await realpath(repoB));
      expect(second.scopeRoot).toBe(await realpath(repoB));

      await first.stop();
    } finally {
      vi.doUnmock("ohbaby-agent");
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("does not mistake the global daemon for legacy state when the scope is home", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-home-scope-"));
    const disposeAll = vi.fn(() => Promise.resolve());
    vi.doMock("ohbaby-agent", async (importOriginal) => {
      const actual = await importOriginal<typeof import("ohbaby-agent")>();
      return {
        ...actual,
        closePersistentUiBackendDatabase: vi.fn(),
        createPersistentUiBackendClient: vi.fn(() =>
          createFakeBackend(vi.fn(() => Promise.resolve())),
        ),
        getAgentPackageVersion: (): string => "0.1.7",
        McpManager: { disposeAll },
      };
    });

    try {
      const { startDaemonServer } = await import("./main.js");
      const first = await startDaemonServer({
        defaultPort: 0,
        homeDirectory: tempDir,
        workdir: tempDir,
      });
      const second = await startDaemonServer({
        defaultPort: 0,
        homeDirectory: tempDir,
        workdir: tempDir,
      });

      expect(second.reused).toBe(true);
      expect(new URL(second.url).origin).toBe(new URL(first.url).origin);
      expect(second.scopeRoot).toBe(await realpath(tempDir));

      await first.stop();
    } finally {
      vi.doUnmock("ohbaby-agent");
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("refuses to start while the current repository has a live legacy daemon", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-legacy-"));
    const repo = join(tempDir, "repo");
    const legacyDir = join(repo, ".ohbaby", "server");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, "daemon-state.json"),
      `${JSON.stringify({
        authToken: "legacy_token",
        host: "127.0.0.1",
        packageVersion: "0.1.6",
        pid: process.pid,
        port: 4101,
        status: "running",
        updatedAt: Date.now(),
      })}\n`,
      "utf8",
    );

    try {
      const { startDaemonServer } = await import("./main.js");
      await expect(
        startDaemonServer({
          defaultPort: 0,
          homeDirectory: tempDir,
          workdir: repo,
        }),
      ).rejects.toThrow(
        /legacy per-project.*stop it explicitly.*not stopped automatically/iu,
      );
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("falls back to an OS-assigned port when the default port is busy and --port was omitted", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-main-"));
    const disposeAll = vi.fn(() => Promise.resolve());
    const closePersistentUiBackendDatabase = vi.fn();
    const createPersistentUiBackendClient = vi.fn(() =>
      createFakeBackend(vi.fn(() => Promise.resolve())),
    );
    vi.doMock("ohbaby-agent", async (importOriginal) => ({
      ...(await importOriginal<typeof import("ohbaby-agent")>()),
      closePersistentUiBackendDatabase,
      createSessionIdGenerator: (): (() => string) => () => "session_test",
      createPersistentUiBackendClient,
      getAgentPackageVersion: (): string => "0.1.0",
      McpManager: { disposeAll },
      NOOP_LOGGER: noopLogger,
    }));

    try {
      const { startDaemonServer } = await import("./main.js");
      const first = await startDaemonServer({
        pidFilePath: join(tempDir, "first.pid"),
        port: 0,
        scopeRoot: join(tempDir, "repo-a"),
        stateFilePath: join(tempDir, "first-state.json"),
      });
      const second = await startDaemonServer({
        defaultPort: first.port,
        pidFilePath: join(tempDir, "second.pid"),
        scopeRoot: join(tempDir, "repo-b"),
        stateFilePath: join(tempDir, "second-state.json"),
      });

      expect(second.port).not.toBe(first.port);

      await second.stop();
      await first.stop();
    } finally {
      vi.doUnmock("ohbaby-agent");
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("throws a helpful error when an explicit port is busy", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-main-"));
    const disposeAll = vi.fn(() => Promise.resolve());
    const closePersistentUiBackendDatabase = vi.fn();
    const createPersistentUiBackendClient = vi.fn(() =>
      createFakeBackend(vi.fn(() => Promise.resolve())),
    );
    vi.doMock("ohbaby-agent", async (importOriginal) => ({
      ...(await importOriginal<typeof import("ohbaby-agent")>()),
      closePersistentUiBackendDatabase,
      createSessionIdGenerator: (): (() => string) => () => "session_test",
      createPersistentUiBackendClient,
      getAgentPackageVersion: (): string => "0.1.0",
      McpManager: { disposeAll },
      NOOP_LOGGER: noopLogger,
    }));

    try {
      const { startDaemonServer } = await import("./main.js");
      const first = await startDaemonServer({
        pidFilePath: join(tempDir, "first.pid"),
        port: 0,
        scopeRoot: join(tempDir, "repo-a"),
        stateFilePath: join(tempDir, "first-state.json"),
      });

      await expect(
        startDaemonServer({
          pidFilePath: join(tempDir, "second.pid"),
          port: first.port,
          scopeRoot: join(tempDir, "repo-b"),
          stateFilePath: join(tempDir, "second-state.json"),
        }),
      ).rejects.toThrow(`Port ${String(first.port)} is already in use`);

      await first.stop();
    } finally {
      vi.doUnmock("ohbaby-agent");
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("falls back to the current project legacy state when global state is absent", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-status-"));
    const repoA = join(tempDir, "repo-a");
    const repoB = join(tempDir, "repo-b");
    await mkdir(join(repoA, ".git"), { recursive: true });
    await mkdir(join(repoB, ".git"), { recursive: true });
    await mkdir(join(repoA, ".ohbaby", "server"), { recursive: true });
    await mkdir(join(repoB, ".ohbaby", "server"), { recursive: true });
    await writeFile(
      join(repoA, ".ohbaby", "server", "daemon-state.json"),
      `${JSON.stringify({
        authToken: "token_a",
        host: "127.0.0.1",
        packageVersion: "0.1.0",
        pid: 11,
        port: 4101,
        scopeRoot: repoA,
        status: "running",
        updatedAt: Date.now(),
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(repoB, ".ohbaby", "server", "daemon-state.json"),
      `${JSON.stringify({
        authToken: "token_b",
        host: "127.0.0.1",
        packageVersion: "0.1.0",
        pid: 22,
        port: 4102,
        scopeRoot: repoB,
        status: "running",
        updatedAt: Date.now(),
      })}\n`,
      "utf8",
    );

    try {
      const { readDaemonStatus } = await import("./main.js");
      await expect(
        readDaemonStatus({ homeDirectory: tempDir, workdir: repoA }),
      ).resolves.toMatchObject({
        port: 4101,
        scopeRoot: repoA,
      });
      await expect(
        readDaemonStatus({ homeDirectory: tempDir, workdir: repoB }),
      ).resolves.toMatchObject({
        port: 4102,
        scopeRoot: repoB,
      });
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("refuses to start a second service if a live daemon lost its lock", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ohbaby-lost-lock-"));
    try {
      const { inspectServeTarget } = await import("./main.js");
      const stateFilePath = join(directory, "daemon-state.json");
      await writeFile(
        stateFilePath,
        JSON.stringify({
          pid: process.pid,
          pidToken: "missing",
          authToken: "test",
          status: "running",
          host: "127.0.0.1",
          port: 4096,
          updatedAt: Date.now(),
        }),
      );
      await expect(
        inspectServeTarget({
          stateFilePath,
          pidFilePath: join(directory, "daemon.pid"),
        }),
      ).rejects.toMatchObject({ startupReason: "identity", pid: process.pid });
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it.each([
    { marker: "missing", conflict: true },
    { marker: "reused", conflict: false },
  ])(
    "never contacts the recorded address when the process marker is $marker",
    async ({ marker, conflict }) => {
      const homeDirectory = await mkdtemp(join(tmpdir(), "ohbaby-reused-pid-"));
      const network = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected request"));
      const signals = vi.spyOn(process, "kill");
      try {
        const {
          inspectServeTarget,
          listDaemonConnections,
          stopDaemonFromState,
        } = await import("./main.js");
        const options = { homeDirectory, workdir: homeDirectory };
        const directory = join(homeDirectory, ".ohbaby", "server");
        await mkdir(directory, { recursive: true });
        // Preserve the platform's token format, including the Linux boot ID.
        const previous = (await ownStartToken()).replace(/\d$/u, (digit) =>
          digit === "1" ? "2" : "1",
        );
        const identity = {
          pid: process.pid,
          ...(marker === "reused" ? { startToken: previous } : {}),
        };
        const lock = JSON.stringify({
          ...identity,
          startedAt: 1,
          token: "previous",
        });
        const state = JSON.stringify({
          ...identity,
          authToken: "fixture-secret",
          host: "127.0.0.1",
          packageVersion: "0.0.1",
          pidToken: "previous",
          port: 4096,
          shared: true,
          status: "running",
          updatedAt: 1,
        });
        await writeFile(join(directory, "daemon.pid"), lock);
        await writeFile(join(directory, "daemon-state.json"), state);

        if (conflict) {
          // The version is not evidence either: no update hint, only a conflict.
          const refused = { startupReason: "identity", pid: process.pid };
          await expect(inspectServeTarget(options)).rejects.toMatchObject(
            refused,
          );
          await expect(listDaemonConnections(options)).rejects.toMatchObject(
            refused,
          );
        } else {
          await expect(inspectServeTarget(options)).resolves.toBeUndefined();
          await expect(listDaemonConnections(options)).resolves.toEqual([]);
          await expect(stopDaemonFromState(options)).resolves.toMatchObject({
            processExit: "not-running",
            cleanup: "unknown",
          });
        }
        expect(network).not.toHaveBeenCalled();
        expect(signals.mock.calls.every(([, signal]) => signal === 0)).toBe(
          true,
        );
        expect(await readFile(join(directory, "daemon.pid"), "utf8")).toBe(
          lock,
        );
        expect(
          await readFile(join(directory, "daemon-state.json"), "utf8"),
        ).toBe(state);
      } finally {
        signals.mockRestore();
        network.mockRestore();
        await rm(homeDirectory, { force: true, recursive: true });
      }
    },
  );

  it("reads the same global state regardless of the current repository", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-status-"));
    const repoA = join(tempDir, "repo-a");
    const repoB = join(tempDir, "repo-b");
    const globalDir = join(tempDir, ".ohbaby", "server");
    await mkdir(join(repoA, ".git"), { recursive: true });
    await mkdir(join(repoB, ".git"), { recursive: true });
    await mkdir(globalDir, { recursive: true });
    await writeFile(
      join(globalDir, "daemon-state.json"),
      `${JSON.stringify({
        authToken: "token_global",
        host: "127.0.0.1",
        packageVersion: "0.1.7",
        pid: 11,
        port: 4101,
        status: "running",
        updatedAt: Date.now(),
      })}\n`,
      "utf8",
    );

    try {
      const { readDaemonStatus } = await import("./main.js");
      const first = await readDaemonStatus({
        homeDirectory: tempDir,
        workdir: repoA,
      });
      const second = await readDaemonStatus({
        homeDirectory: tempDir,
        workdir: repoB,
      });
      expect(first).toEqual(second);
      expect(first).toMatchObject({ packageVersion: "0.1.7", port: 4101 });
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("stops only the current scope when state owns the pid lock", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-stop-"));
    const repoA = join(tempDir, "repo-a");
    const repoB = join(tempDir, "repo-b");
    await mkdir(join(repoA, ".git"), { recursive: true });
    await mkdir(join(repoB, ".git"), { recursive: true });
    await mkdir(join(repoA, ".ohbaby", "server"), { recursive: true });
    await mkdir(join(repoB, ".ohbaby", "server"), { recursive: true });
    await writeFile(
      join(repoA, ".ohbaby", "server", "daemon.pid"),
      `${JSON.stringify({ pid: 111, startedAt: 1, token: "token_a" })}\n`,
      "utf8",
    );
    await writeFile(
      join(repoA, ".ohbaby", "server", "daemon-state.json"),
      `${JSON.stringify({
        authToken: "auth_a",
        host: "127.0.0.1",
        packageVersion: "0.1.0",
        pid: 111,
        pidToken: "token_a",
        port: 4101,
        scopeRoot: repoA,
        status: "running",
        updatedAt: Date.now(),
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(repoB, ".ohbaby", "server", "daemon.pid"),
      `${JSON.stringify({ pid: 222, startedAt: 1, token: "token_b" })}\n`,
      "utf8",
    );
    await writeFile(
      join(repoB, ".ohbaby", "server", "daemon-state.json"),
      `${JSON.stringify({
        authToken: "auth_b",
        host: "127.0.0.1",
        packageVersion: "0.1.0",
        pid: 222,
        pidToken: "token_b",
        port: 4102,
        scopeRoot: repoB,
        status: "running",
        updatedAt: Date.now(),
      })}\n`,
      "utf8",
    );
    const kill = vi.fn();

    try {
      const { stopDaemonFromState } = await import("./main.js");
      await expect(
        stopDaemonFromState({
          homeDirectory: tempDir,
          kill,
          matchProcess: () => Promise.resolve("same"),
          observeProcess: vi
            .fn()
            .mockReturnValueOnce("alive")
            .mockReturnValue("dead"),
          workdir: repoA,
        }),
      ).resolves.toMatchObject({
        processExit: "confirmed",
        cleanup: "unknown",
      });
      expect(kill).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledWith(111, "SIGTERM");
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("refuses to stop when state does not own the pid lock", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-stop-"));
    const repo = join(tempDir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, ".ohbaby", "server"), { recursive: true });
    await writeFile(
      join(repo, ".ohbaby", "server", "daemon.pid"),
      `${JSON.stringify({ pid: 111, startedAt: 1, token: "new_owner" })}\n`,
      "utf8",
    );
    await writeFile(
      join(repo, ".ohbaby", "server", "daemon-state.json"),
      `${JSON.stringify({
        authToken: "auth",
        host: "127.0.0.1",
        packageVersion: "0.1.0",
        pid: 111,
        pidToken: "old_owner",
        port: 4101,
        scopeRoot: repo,
        status: "running",
        updatedAt: Date.now(),
      })}\n`,
      "utf8",
    );
    const kill = vi.fn();

    try {
      const { stopDaemonFromState } = await import("./main.js");
      await expect(
        stopDaemonFromState({
          homeDirectory: tempDir,
          kill,
          workdir: repo,
          observeProcess: () => "alive",
        }),
      ).resolves.toMatchObject({ processExit: "unconfirmed" });
      expect(kill).not.toHaveBeenCalled();
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("cleans orphan side chats on daemon startup and keeps workspaces isolated in one database", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-sqlite-"));
    const repoA = join(tempDir, "repo-a");
    const repoB = join(tempDir, "repo-b");
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });

    const dbPath = join(tempDir, "agent.db");
    const authTokenA = "token_a";
    const authTokenB = "token_b";
    let daemonA:
      | Awaited<ReturnType<(typeof import("./main.js"))["startDaemonServer"]>>
      | undefined;
    let daemonB:
      | Awaited<ReturnType<(typeof import("./main.js"))["startDaemonServer"]>>
      | undefined;
    let clientA:
      | ReturnType<
          (typeof import("../../protocols/jsonrpc/client.js"))["createRemoteUiBackendClient"]
        >
      | undefined;
    let clientB:
      | ReturnType<
          (typeof import("../../protocols/jsonrpc/client.js"))["createRemoteUiBackendClient"]
        >
      | undefined;

    const database = new NodeSqliteConnection(dbPath);
    try {
      const { startDaemonServer } = await import("./main.js");
      const { createRemoteUiBackendClient } =
        await import("../../protocols/jsonrpc/client.js");
      daemonA = await startDaemonServer({
        authToken: authTokenA,
        dbPath,
        defaultPort: 0,
        llmClient: createFakeLLMClient("Project A response"),
        pidFilePath: join(tempDir, "daemon-a.pid"),
        stateFilePath: join(tempDir, "daemon-a-state.json"),
        workdir: repoA,
      });
      database
        .prepare(
          "INSERT INTO session(id, project_id, working_directory, created_at, updated_at, data) VALUES ('orphan', 'p', ?, 1, 1, ?)",
        )
        .run(
          repoA,
          JSON.stringify({
            sideChat: {
              mainSessionId: "main",
              boundaryMessageId: "boundary",
              ownerId: "previous-process",
              ownerPid: process.pid,
            },
          }),
        );
      daemonB = await startDaemonServer({
        authToken: authTokenB,
        dbPath,
        defaultPort: daemonA.port,
        llmClient: createFakeLLMClient("Project B response"),
        pidFilePath: join(tempDir, "daemon-b.pid"),
        stateFilePath: join(tempDir, "daemon-b-state.json"),
        workdir: repoB,
      });
      expect(
        database.prepare("SELECT id FROM session WHERE id='orphan'").get(),
      ).toBeUndefined();
      clientA = createRemoteUiBackendClient({
        authToken: authTokenA,
        directory: repoA,
        host: daemonA.host,
        port: daemonA.port,
      });
      clientB = createRemoteUiBackendClient({
        authToken: authTokenB,
        directory: repoB,
        host: daemonB.host,
        port: daemonB.port,
      });

      await clientA.submitPromptAndWait("Prompt for project A");
      await clientB.submitPromptAndWait("Prompt for project B");

      const snapshotA = await clientA.getSnapshot();
      const snapshotB = await clientB.getSnapshot();
      const serializedA = JSON.stringify(snapshotA);
      const serializedB = JSON.stringify(snapshotB);

      expect(daemonB.port).not.toBe(daemonA.port);
      expect(snapshotA.activeSessionId).toBeTruthy();
      expect(snapshotB.activeSessionId).toBeTruthy();
      expect(snapshotA.activeSessionId).not.toBe(snapshotB.activeSessionId);
      expect(serializedA).toContain("Prompt for project A");
      expect(serializedA).not.toContain("Prompt for project B");
      expect(serializedB).toContain("Prompt for project B");
      expect(serializedB).not.toContain("Prompt for project A");
    } finally {
      database.close();
      await clientA?.dispose();
      await clientB?.dispose();
      await daemonB?.stop();
      await daemonA?.stop();
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("disposes MCP managers when the daemon stops", async () => {
    vi.resetModules();
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-daemon-main-"));
    const beforeBackendStart = vi.fn(() => Promise.resolve());
    const backendCleanup = vi.fn(() => Promise.resolve());
    const disposeBackend = vi.fn(() => Promise.resolve());
    const disposeAll = vi.fn(() => Promise.resolve());
    const closePersistentUiBackendDatabase = vi.fn();
    const createPersistentUiBackendClient = vi.fn(() =>
      createFakeBackend(disposeBackend),
    );
    vi.doMock("ohbaby-agent", async (importOriginal) => ({
      ...(await importOriginal<typeof import("ohbaby-agent")>()),
      closePersistentUiBackendDatabase,
      createSessionIdGenerator: (): (() => string) => () => "session_test",
      createPersistentUiBackendClient,
      getAgentPackageVersion: (): string => "0.1.0",
      McpManager: { disposeAll },
      NOOP_LOGGER: noopLogger,
    }));

    try {
      const { startDaemonServer } = await import("./main.js");
      const daemon = await startDaemonServer({
        beforeBackendStart,
        backendCleanup,
        pidFilePath: join(tempDir, "daemon.pid"),
        port: 0,
        stateFilePath: join(tempDir, "daemon-state.json"),
      });

      expect(beforeBackendStart.mock.invocationCallOrder[0]).toBeLessThan(
        createPersistentUiBackendClient.mock.invocationCallOrder[0] ?? Infinity,
      );
      expect(backendCleanup).not.toHaveBeenCalled();
      await daemon.stop();

      expect(backendCleanup).toHaveBeenCalledOnce();
      expect(disposeAll.mock.invocationCallOrder[0]).toBeLessThan(
        backendCleanup.mock.invocationCallOrder[0] ?? Infinity,
      );
      expect(disposeBackend).toHaveBeenCalledTimes(1);
      expect(disposeAll).toHaveBeenCalledTimes(1);
      expect(closePersistentUiBackendDatabase).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("ohbaby-agent");
      await rm(tempDir, { force: true, recursive: true });
    }
  });
});

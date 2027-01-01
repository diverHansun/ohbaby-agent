import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CoreSession,
  SessionWorkspaceMovePlan,
  WorkspaceRegistryEntry,
  WorkspaceRegistryStore,
} from "ohbaby-agent";
import { ensureDefaultDirectory, Ssh } from "ohbaby-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonAuthHeader } from "../../auth/token.js";
import type { GlobalSessionCatalog } from "../../coordination/session-workspace-move.js";
import {
  DirectoryBrowserError,
  type DirectoryBrowser,
} from "../directory-browser.js";
import { createDaemonHttpServer, type WorkspaceBackend } from "./server.js";

function createBackend(
  dispose = vi.fn(),
  adoptSessionWorkspaceMove?: WorkspaceBackend["adoptSessionWorkspaceMove"],
): WorkspaceBackend {
  return {
    ...(adoptSessionWorkspaceMove ? { adoptSessionWorkspaceMove } : {}),
    dispose,
    getSessionIndex: vi.fn(() => Promise.resolve([])),
    getPermissionSnapshot: vi.fn(
      ({ rootSessionId }: { rootSessionId: string | null }) =>
        Promise.resolve({
          permissionEpoch: "test-epoch",
          rootSessionId,
          permissionRevision: 0,
          requests: [],
        }),
    ),
    subscribePermissionEvents: vi.fn(() => vi.fn()),
    getSnapshot: vi.fn(() =>
      Promise.resolve({
        activeSessionId: null,
        permissions: [],
        runs: [],
        sessions: [],
        status: { kind: "idle" as const },
      }),
    ),
    subscribeEvents: vi.fn(() => vi.fn()),
  } as unknown as WorkspaceBackend;
}

function createRegistry(
  now = (): number => Date.now(),
): WorkspaceRegistryStore {
  const entries = new Map<string, WorkspaceRegistryEntry>();
  return {
    list: () => [...entries.values()].sort((a, b) => a.position - b.position),
    ensureDiscovered(
      scopeKeys: readonly string[],
    ): Promise<readonly WorkspaceRegistryEntry[]> {
      for (const scopeKey of new Set(scopeKeys)) {
        if (!entries.has(scopeKey)) {
          const timestamp = now();
          entries.set(scopeKey, {
            createdAt: timestamp,
            lastOpenedAt: timestamp,
            position: entries.size,
            scopeKey,
            updatedAt: timestamp,
            visibility: "visible",
          });
        }
      }
      return Promise.resolve(this.list());
    },
    hide(scopeKey: string): Promise<boolean> {
      const entry = entries.get(scopeKey);
      if (!entry) return Promise.resolve(false);
      entries.set(scopeKey, {
        ...entry,
        updatedAt: now(),
        visibility: "hidden",
      });
      return Promise.resolve(true);
    },
    open(scopeKey: string): Promise<WorkspaceRegistryEntry> {
      const timestamp = now();
      const current = entries.get(scopeKey);
      const entry: WorkspaceRegistryEntry = current
        ? {
            ...current,
            lastOpenedAt: timestamp,
            updatedAt: timestamp,
            visibility: "visible",
          }
        : {
            createdAt: timestamp,
            lastOpenedAt: timestamp,
            position: entries.size,
            scopeKey,
            updatedAt: timestamp,
            visibility: "visible",
          };
      entries.set(scopeKey, entry);
      return Promise.resolve(entry);
    },
  };
}

const anyDirectory: unknown = expect.any(String);

describe("global daemon workspace routing", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      cleanupDirs
        .splice(0)
        .map((directory) => rm(directory, { force: true, recursive: true })),
    );
  });

  it("keeps global routes header-free and workspace routes fail-closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-global-server-"));
    cleanupDirs.push(root);
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    const file = join(root, "not-a-directory");
    await mkdir(join(repoA, ".git"), { recursive: true });
    await mkdir(join(repoB, ".git"), { recursive: true });
    await writeFile(file, "file", "utf8");
    const canonicalRepoB = await realpath(repoB);
    const backendA = createBackend();
    const disposeB = vi.fn();
    const backendB = createBackend(disposeB);
    const createWorkspaceBackend = vi.fn((scopeKey: string) => {
      if (scopeKey !== canonicalRepoB) {
        throw new Error(`unexpected scope: ${scopeKey}`);
      }
      return backendB;
    });
    const server = createDaemonHttpServer({
      authToken: "token",
      backend: backendA,
      createWorkspaceBackend,
      port: 0,
      scopeRoot: await realpath(repoA),
    });
    await server.start();
    const authorization = daemonAuthHeader("token");

    try {
      const health = await fetch(`${server.url}/api/health`, {
        headers: { authorization },
      });
      expect(health.status).toBe(200);

      for (const request of [
        new Request(
          `${server.url}/v1/clients?directory=${encodeURIComponent(repoB)}`,
          {
            headers: { authorization, "content-type": "application/json" },
            method: "POST",
          },
        ),
        new Request(`${server.url}/v1/clients`, {
          headers: {
            authorization,
            "content-type": "application/json",
            "x-ohbaby-directory": "relative/repo",
          },
          method: "POST",
        }),
        new Request(`${server.url}/v1/clients`, {
          headers: {
            authorization,
            "content-type": "application/json",
            "x-ohbaby-directory": file,
          },
          method: "POST",
        }),
      ]) {
        const response = await fetch(request);
        expect(response.status).toBe(400);
      }

      const response = await fetch(`${server.url}/v1/clients`, {
        body: JSON.stringify({ clientId: "client_b" }),
        headers: {
          authorization,
          "content-type": "application/json",
          "x-ohbaby-directory": repoB,
        },
        method: "POST",
      });
      expect(response.status).toBe(200);
      expect(createWorkspaceBackend).toHaveBeenCalledWith(
        await realpath(repoB),
      );
    } finally {
      await server.stop();
    }

    expect(disposeB).toHaveBeenCalledTimes(1);
  });

  it("decodes marked percent-encoded workspace headers without breaking legacy ASCII callers", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-unicode-scope-"));
    cleanupDirs.push(root);
    const asciiRepo = join(root, "ascii-repo");
    const unicodeRepo = join(root, "李笑来作品集");
    await mkdir(join(asciiRepo, ".git"), { recursive: true });
    await mkdir(join(unicodeRepo, ".git"), { recursive: true });
    const canonicalAsciiRepo = await realpath(asciiRepo);
    const canonicalUnicodeRepo = await realpath(unicodeRepo);
    const createWorkspaceBackend = vi.fn(() => createBackend());
    const server = createDaemonHttpServer({
      authToken: "token",
      backend: createBackend(),
      createWorkspaceBackend,
      port: 0,
      scopeRoot: canonicalAsciiRepo,
    });
    await server.start();
    const headers = {
      authorization: daemonAuthHeader("token"),
      "content-type": "application/json",
    };

    try {
      const legacy = await fetch(`${server.url}/v1/clients`, {
        body: JSON.stringify({ clientId: "legacy_client" }),
        headers: { ...headers, "x-ohbaby-directory": canonicalAsciiRepo },
        method: "POST",
      });
      expect(legacy.status).toBe(200);

      const unicode = await fetch(`${server.url}/v1/clients`, {
        body: JSON.stringify({ clientId: "unicode_client" }),
        headers: {
          ...headers,
          "x-ohbaby-directory": encodeURIComponent(canonicalUnicodeRepo),
          "x-ohbaby-directory-encoding": "percent-utf8",
        },
        method: "POST",
      });
      expect(unicode.status).toBe(200);
      expect(createWorkspaceBackend).toHaveBeenCalledWith(canonicalUnicodeRepo);

      const malformed = await fetch(`${server.url}/v1/clients`, {
        body: JSON.stringify({ clientId: "malformed_client" }),
        headers: {
          ...headers,
          "x-ohbaby-directory": "%E0%A4%A",
          "x-ohbaby-directory-encoding": "percent-utf8",
        },
        method: "POST",
      });
      expect(malformed.status).toBe(400);
      await expect(malformed.json()).resolves.toMatchObject({
        error: { code: "INVALID_DIRECTORY" },
        ok: false,
      });
    } finally {
      await server.stop();
    }
  });

  it("lists known and loaded workspace scopes without a workspace header", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-global-scopes-"));
    cleanupDirs.push(root);
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    await mkdir(join(repoA, ".git"), { recursive: true });
    await mkdir(join(repoB, ".git"), { recursive: true });
    const canonicalA = await realpath(repoA);
    const canonicalB = await realpath(repoB);
    const server = createDaemonHttpServer({
      authToken: "token",
      backend: createBackend(),
      createWorkspaceBackend: () => createBackend(),
      listKnownWorkspaceScopes: () => [canonicalB, canonicalA, canonicalB],
      port: 0,
      scopeRoot: canonicalA,
      workspaceRegistry: createRegistry(() => 42_000),
    });
    await server.start();

    try {
      const authorization = daemonAuthHeader("token");
      const initial = await fetch(`${server.url}/v1/scopes`, {
        headers: { authorization },
      });
      expect(initial.status).toBe(200);
      await expect(initial.json()).resolves.toEqual({
        defaultDirectory: { directory: anyDirectory },
        ok: true,
        scopes: [
          {
            available: true,
            directory: canonicalA,
            lastOpenedAt: 42_000,
            loaded: true,
            position: 0,
          },
          {
            available: true,
            directory: canonicalB,
            lastOpenedAt: 42_000,
            loaded: false,
            position: 1,
          },
        ],
      });

      await fetch(`${server.url}/v1/snapshot`, {
        headers: {
          authorization,
          "x-ohbaby-client-id": "client_b",
          "x-ohbaby-directory": canonicalB,
        },
      });
      const afterLoad = await fetch(`${server.url}/v1/scopes`, {
        headers: { authorization },
      });
      await expect(afterLoad.json()).resolves.toEqual({
        defaultDirectory: { directory: anyDirectory },
        ok: true,
        scopes: [
          {
            available: true,
            directory: canonicalA,
            lastOpenedAt: 42_000,
            loaded: true,
            position: 0,
          },
          {
            available: true,
            directory: canonicalB,
            lastOpenedAt: 42_000,
            loaded: true,
            position: 1,
          },
        ],
      });
    } finally {
      await server.stop();
    }
  });

  it("reports a loaded workspace as unavailable once its folder is deleted", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-global-gone-"));
    cleanupDirs.push(root);
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    await mkdir(join(repoA, ".git"), { recursive: true });
    await mkdir(join(repoB, ".git"), { recursive: true });
    const canonicalA = await realpath(repoA);
    const canonicalB = await realpath(repoB);
    const server = createDaemonHttpServer({
      authToken: "token",
      backend: createBackend(),
      createWorkspaceBackend: () => createBackend(),
      listKnownWorkspaceScopes: () => [canonicalB],
      port: 0,
      scopeRoot: canonicalA,
      workspaceRegistry: createRegistry(() => 42_000),
    });
    await server.start();

    try {
      const authorization = daemonAuthHeader("token");
      await fetch(`${server.url}/v1/snapshot`, {
        headers: {
          authorization,
          "x-ohbaby-client-id": "client_b",
          "x-ohbaby-directory": canonicalB,
        },
      });
      // Listing registers the workspace while its folder still exists.
      await fetch(`${server.url}/v1/scopes`, { headers: { authorization } });
      await rm(repoB, { force: true, recursive: true });

      const scopes = await fetch(`${server.url}/v1/scopes`, {
        headers: { authorization },
      });
      const body = (await scopes.json()) as {
        readonly scopes: readonly {
          readonly available: boolean;
          readonly directory: string;
          readonly loaded: boolean;
        }[];
      };
      expect(body.scopes).toContainEqual(
        expect.objectContaining({
          available: false,
          directory: canonicalB,
          loaded: true,
        }),
      );
    } finally {
      await server.stop();
    }
  });

  it("opens and hides projects through authenticated global routes", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-global-projects-"));
    cleanupDirs.push(root);
    const repo = join(root, "repo");
    const child = join(root, "child");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(child, { recursive: true });
    const canonicalRepo = await realpath(repo);
    const registry = createRegistry(() => 77_000);
    const server = createDaemonHttpServer({
      authToken: "token",
      backend: createBackend(),
      createWorkspaceBackend: () => createBackend(),
      port: 0,
      scopeRoot: canonicalRepo,
      workspaceRegistry: registry,
    });
    await server.start();
    const headers = {
      authorization: daemonAuthHeader("token"),
      "content-type": "application/json",
    };

    try {
      const openedEmptyProject = await fetch(`${server.url}/v1/scopes/open`, {
        body: JSON.stringify({ directory: child }),
        headers,
        method: "POST",
      });
      expect(openedEmptyProject.status).toBe(200);
      const withEmptyProject = await fetch(`${server.url}/v1/scopes`, {
        headers,
      });
      const emptyProjectBody = (await withEmptyProject.json()) as {
        readonly scopes: readonly {
          readonly available: boolean;
          readonly directory: string;
        }[];
      };
      expect(emptyProjectBody.scopes).toContainEqual(
        expect.objectContaining({
          available: true,
          directory: await realpath(child),
        }),
      );

      const hidden = await fetch(`${server.url}/v1/scopes/hide`, {
        body: JSON.stringify({ directory: canonicalRepo }),
        headers,
        method: "POST",
      });
      expect(hidden.status).toBe(200);
      await fetch(`${server.url}/v1/scopes/hide`, {
        body: JSON.stringify({ directory: await realpath(child) }),
        headers,
        method: "POST",
      });
      const scopes = await fetch(`${server.url}/v1/scopes`, { headers });
      await expect(scopes.json()).resolves.toEqual({
        defaultDirectory: { directory: anyDirectory },
        ok: true,
        scopes: [],
      });

      const unauthorized = await fetch(`${server.url}/v1/scopes/open`, {
        body: JSON.stringify({ directory: child }),
        method: "POST",
      });
      expect(unauthorized.status).toBe(401);
    } finally {
      await server.stop();
    }
  });

  it("provides authenticated loopback-only directory metadata routes", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-global-picker-safety-"));
    cleanupDirs.push(root);
    const repo = join(root, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    const canonicalRepo = await realpath(repo);
    const listRoots = vi.fn<DirectoryBrowser["listRoots"]>(() =>
      Promise.resolve([{ directory: "/", name: "/" }]),
    );
    const list = vi.fn<DirectoryBrowser["list"]>(() =>
      Promise.resolve({
        children: [{ directory: "/projects", name: "projects" }],
        directory: "/",
        parent: null,
      }),
    );
    const directoryBrowser: DirectoryBrowser = { list, listRoots };
    const server = createDaemonHttpServer({
      authToken: "token",
      backend: createBackend(),
      createWorkspaceBackend: () => createBackend(),
      directoryBrowser,
      port: 0,
      scopeRoot: canonicalRepo,
    });
    await server.start();
    const headers = {
      authorization: daemonAuthHeader("token"),
      "content-type": "application/json",
    };

    try {
      const unauthorized = await fetch(
        `${server.url}/v1/directory-picker/roots`,
      );
      expect(unauthorized.status).toBe(401);
      expect(listRoots).not.toHaveBeenCalled();

      const unauthorizedListing = await fetch(
        `${server.url}/v1/directory-picker/list`,
        {
          body: JSON.stringify({ directory: "/" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        },
      );
      expect(unauthorizedListing.status).toBe(401);
      expect(list).not.toHaveBeenCalled();

      const roots = await fetch(`${server.url}/v1/directory-picker/roots`, {
        headers,
      });
      expect(roots.status).toBe(200);
      await expect(roots.json()).resolves.toEqual({
        ok: true,
        roots: [{ directory: "/", name: "/" }],
      });

      list.mockRejectedValueOnce(
        new DirectoryBrowserError(
          "DIRECTORY_NOT_READABLE",
          "Directory cannot be read",
        ),
      );
      const unreadable = await fetch(`${server.url}/v1/directory-picker/list`, {
        body: JSON.stringify({ directory: "/" }),
        headers,
        method: "POST",
      });
      expect(unreadable.status).toBe(400);
      await expect(unreadable.json()).resolves.toEqual({
        error: {
          code: "DIRECTORY_NOT_READABLE",
          message: "Directory cannot be read",
        },
        ok: false,
      });

      const listing = await fetch(`${server.url}/v1/directory-picker/list`, {
        body: JSON.stringify({ directory: "/" }),
        headers,
        method: "POST",
      });
      expect(listing.status).toBe(200);
      await expect(listing.json()).resolves.toEqual({
        children: [{ directory: "/projects", name: "projects" }],
        directory: "/",
        ok: true,
        parent: null,
      });
      expect(list).toHaveBeenCalledWith("/");

      const removedPicker = await fetch(`${server.url}/v1/scopes/open-picker`, {
        headers,
        method: "POST",
      });
      expect(removedPicker.status).not.toBe(200);
    } finally {
      await server.stop();
    }

    const nonLoopback = createDaemonHttpServer({
      authToken: "token",
      backend: createBackend(),
      createWorkspaceBackend: () => createBackend(),
      directoryBrowser,
      host: "0.0.0.0",
      port: 0,
      scopeRoot: canonicalRepo,
    });
    await nonLoopback.start();
    try {
      const response = await fetch(
        `http://127.0.0.1:${String(nonLoopback.port)}/v1/directory-picker/roots`,
        { headers },
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "DIRECTORY_BROWSER_LOOPBACK_ONLY" },
        ok: false,
      });
      expect(listRoots).toHaveBeenCalledTimes(1);
      const listing = await fetch(
        `http://127.0.0.1:${String(nonLoopback.port)}/v1/directory-picker/list`,
        {
          body: JSON.stringify({ directory: "/" }),
          headers,
          method: "POST",
        },
      );
      expect(listing.status).toBe(403);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      await nonLoopback.stop();
    }
  });

  it("reports active SSE connections with their workspace scope", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-global-connections-"));
    cleanupDirs.push(root);
    const repo = join(root, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    const canonicalRepo = await realpath(repo);
    const server = createDaemonHttpServer({
      authToken: "token",
      backend: createBackend(),
      createWorkspaceBackend: () => createBackend(),
      now: () => 42_000,
      port: 0,
      scopeRoot: canonicalRepo,
    });
    await server.start();
    const authorization = daemonAuthHeader("token");
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      await fetch(`${server.url}/v1/clients`, {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          authorization,
          "content-type": "application/json",
          "x-ohbaby-directory": canonicalRepo,
        },
        method: "POST",
      });
      const events = await fetch(`${server.url}/v1/events`, {
        headers: {
          authorization,
          "x-ohbaby-client-id": "client_web",
          "x-ohbaby-directory": canonicalRepo,
        },
      });
      reader = events.body?.getReader();
      await reader?.read();

      const connections = await fetch(`${server.url}/v1/connections`, {
        headers: { authorization },
      });
      expect(connections.status).toBe(200);
      await expect(connections.json()).resolves.toEqual({
        connections: [
          {
            clientId: "client_web",
            connectedAt: 42_000,
            scopeKey: canonicalRepo,
          },
        ],
        ok: true,
      });
    } finally {
      await reader?.cancel();
      await server.stop();
    }
  });
});

function coreSession(overrides: Partial<CoreSession> = {}): CoreSession {
  return {
    id: "s1",
    projectId: "global",
    workingDirectory: "/repo/a",
    workspaceDirectory: "/repo/a",
    title: "First",
    agentName: "default",
    createdAt: 0,
    updatedAt: 1_000,
    status: "active",
    stats: { messageCount: 2 },
    childrenIds: [],
    isSubagent: false,
    ...overrides,
  };
}

describe("global daemon session routes", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      cleanupDirs
        .splice(0)
        .map((directory) => rm(directory, { force: true, recursive: true })),
    );
  });

  async function createRepos(): Promise<{
    readonly home: string;
    readonly repoA: string;
    readonly repoB: string;
  }> {
    const home = await mkdtemp(join(tmpdir(), "ohbaby-global-sessions-"));
    cleanupDirs.push(home);
    vi.stubEnv("OHBABY_HOME", join(home, ".ohbaby"));
    await mkdir(join(home, "repo-a", ".git"), { recursive: true });
    await mkdir(join(home, "repo-b", ".git"), { recursive: true });
    return {
      home,
      repoA: await realpath(join(home, "repo-a")),
      repoB: await realpath(join(home, "repo-b")),
    };
  }

  it.each(["prompts", "commands"])(
    "binds SSH picker references to the local page and verifies them again for %s",
    async (route) => {
      const { home } = await createRepos();
      const directory = await ensureDefaultDirectory();
      await writeFile(join(home, "index.html"), "<head></head>");
      const backend = createBackend();
      const receipt = {
        promptId: "prompt",
        clientRequestId: "send",
        sessionId: "sess",
        status: "queued",
      };
      const submit = vi.fn(() => Promise.resolve(receipt));
      const execute = vi.fn(() => Promise.resolve({ promptReceipt: receipt }));
      Object.assign(backend, {
        submitPromptAccepted: submit,
        waitForPrompt: () => Promise.resolve({}),
        executeCommand: execute,
        listCommands: () =>
          Promise.resolve({
            version: "commands-v1",
            commands: [
              {
                acceptsArguments: true,
                argumentMode: "raw",
                category: "skill",
                description: "test",
                id: "skill.demo",
                path: ["demo"],
                source: "skill",
                surfaces: ["tui"],
              },
            ],
          }),
      });
      const identity = { account: "pi", fingerprint: "fixture" };
      const release = vi.fn();
      const acquire = vi
        .spyOn(Ssh.connections, "acquire")
        .mockImplementation((_target, _signal, check) => {
          check(identity);
          return Promise.resolve({
            identity,
            check: () => {
              check(identity);
            },
            release,
            revoked: new AbortController().signal,
            client: {
              info: { platform: "linux", caseSensitive: true, home: "/remote" },
              request: (op: string, params: { path: string }) => {
                if (op === "fs.path")
                  return Promise.resolve({ path: params.path });
                if (op === "fs.stat")
                  return Promise.resolve({ kind: "directory" });
                if (op === "fs.readdir") return Promise.resolve({ count: 0 });
                throw new Error("unexpected operation");
              },
            },
          } as unknown as Ssh.SshLease);
        });
      const server = createDaemonHttpServer({
        authToken: "token",
        scopeRoot: directory,
        createSessionId: () => "sess",
        webAssetsDir: home,
        backend,
        createWorkspaceBackend: () => backend,
        sessionCatalog: { get: () => null } as unknown as GlobalSessionCatalog,
        port: 0,
      });
      await server.start();
      try {
        const bootstrap = async (): Promise<{ sshManagementToken: string }> => {
          const html = await (
            await fetch(server.url, {
              headers: {
                "sec-fetch-site": "none",
                "sec-fetch-dest": "document",
              },
            })
          ).text();
          return JSON.parse(
            /window.__OHBABY__=(.*?);<\/script>/.exec(html)?.[1] ?? "{}",
          ) as { sshManagementToken: string };
        };
        const key = (await bootstrap()).sshManagementToken;
        expect(key).toBeTruthy();
        const post = (
          path: string,
          body: unknown,
          token: string = key,
        ): Promise<Response> =>
          fetch(server.url + "/v1/" + path, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: daemonAuthHeader("token"),
              "x-ohbaby-ssh-management": token,
              "x-ohbaby-client-id": "client-b",
              "x-ohbaby-directory": directory,
            },
            body: JSON.stringify(body),
          });
        const draftId = "draft";
        const browse = { action: "browse", host: "lab", draftId };
        expect((await post("ssh", browse, "")).status).toBe(403);
        expect(acquire).not.toHaveBeenCalled();
        acquire.mockRejectedValueOnce(
          new Ssh.PreparationError(
            "deploy",
            "EXEC_BINARY_MISSING",
            "private host path",
          ),
        );
        const missing = await post("ssh", browse);
        expect(missing.status).toBe(400);
        expect(await missing.json()).toEqual({
          ok: false,
          error: {
            stage: "deploy",
            code: "EXEC_BINARY_MISSING",
            message: "SSH deploy failed",
          },
        });
        acquire.mockClear();
        const listing = (await (await post("ssh", browse)).json()) as {
          kind: string;
          operationId: string;
        };
        expect(listing).toMatchObject({
          kind: "directory",
          children: [],
          directory: "/remote",
        });
        const confirm = {
          action: "confirm",
          operationId: listing.operationId,
          directory: "/remote/repo",
        };
        expect(
          (await post("ssh", confirm, (await bootstrap()).sshManagementToken))
            .ok,
        ).toBe(false);
        if (route === "prompts") {
          // Reloading other tabs must not cancel this active directory picker.
          for (let i = 0; i < 65; i++) await bootstrap();
        }
        const choice = (await (await post("ssh", confirm)).json()) as {
          selectionId: string;
        };
        expect(choice.selectionId).toBeTruthy();
        const registered = await post("clients", {
          clientId: "client-b",
          startupIntent: { kind: "new" },
        });
        expect(registered.ok).toBe(true);
        const initialWorkspaces = {
          workspaceDirectory: null,
          additionalWorkspaceDirectories: [],
          ssh: { selections: [choice.selectionId], draftId },
        };
        const message = {
          text: "hello",
          clientRequestId: "send",
          initialWorkspaces,
          ...(route === "commands"
            ? {
                argv: [],
                clientInvocationId: "invoke",
                commandId: "skill.demo",
                path: ["demo"],
                raw: "/demo",
                rawArgs: "",
                surface: "tui",
              }
            : {}),
        };
        const denied = await post(route, message, "");
        expect(denied.status, await denied.text()).toBe(403);
        expect(submit).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        const response = await post(route, message);
        expect(response.ok, await response.text()).toBe(true);
        expect(route === "prompts" ? submit : execute).toHaveBeenCalledOnce();
        expect(acquire).toHaveBeenCalledTimes(3);
        expect(release).toHaveBeenCalledTimes(3);
      } finally {
        acquire.mockRestore();
        await server.stop();
      }
    },
  );

  it("returns the default workspace without listing or opening it as a project", async () => {
    const { home, repoA } = await createRepos();
    const registry = createRegistry(() => 1);
    const defaultDirectory = await realpath(
      await mkdir(join(home, ".ohbaby", "workspace", "default"), {
        recursive: true,
      }).then(() => join(home, ".ohbaby", "workspace", "default")),
    );
    const server = createDaemonHttpServer({
      authToken: "token",
      backend: createBackend(),
      createWorkspaceBackend: () => createBackend(),
      listKnownWorkspaceScopes: () => [repoA, defaultDirectory],
      port: 0,
      scopeRoot: repoA,
      workspaceRegistry: registry,
    });
    await server.start();
    try {
      const headers = { authorization: daemonAuthHeader("token") };
      // A loaded default-workspace instance must not leak into the project list.
      await fetch(`${server.url}/v1/sessions/index`, {
        headers: { ...headers, "x-ohbaby-directory": defaultDirectory },
      });
      const scopes = await fetch(`${server.url}/v1/scopes`, { headers });
      const body = (await scopes.json()) as {
        readonly defaultDirectory: { readonly directory: string };
        readonly scopes: readonly { readonly directory: string }[];
      };
      expect(body.defaultDirectory.directory).toBe(defaultDirectory);
      expect(body).not.toHaveProperty("defaultWorkspace");
      expect(body.scopes.map((scope) => scope.directory)).toEqual([repoA]);
      expect(
        registry.list().some((entry) => entry.scopeKey === defaultDirectory),
      ).toBe(false);

      const open = await fetch(`${server.url}/v1/scopes/open`, {
        body: JSON.stringify({ directory: defaultDirectory }),
        headers,
        method: "POST",
      });
      expect(open.status).toBe(400);
      await expect(open.json()).resolves.toMatchObject({
        error: { code: "DEFAULT_DIRECTORY_NOT_WORKSPACE" },
      });
    } finally {
      await server.stop();
    }
  });

  it("recovers the file scope when the next workspace fails to start", async () => {
    const { repoA, repoB } = await createRepos();
    const session = coreSession({
      workingDirectory: repoA,
      pendingWorkingDirectory: repoB,
      workspaceDirectory: repoB,
    });
    let failStart!: (reason: Error) => void;
    const starting = new Promise<WorkspaceBackend>((_resolve, reject) => {
      failStart = reject;
    });
    let notifyStarted!: () => void;
    const entered = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const server = createDaemonHttpServer({
      authToken: "owner-test",
      port: 0,
      scopeRoot: repoA,
      backend: {
        ...createBackend(),
        getLocalActiveRunId: () => {
          setImmediate(() => {
            failStart(new Error("workspace failed"));
          });
          return Promise.resolve(undefined);
        },
      },
      createWorkspaceBackend: () => {
        notifyStarted();
        return starting;
      },
      sessionCatalog: {
        get: () => session,
        markSeen: vi.fn(),
        list: vi.fn(),
        search: vi.fn(),
        delete: vi.fn(),
        restore: vi.fn(),
        planMove: vi.fn(),
        commitMove: vi.fn(),
      },
    });
    await server.start();
    try {
      const loading = expect(
        server.loadWorkspaceScopes?.([repoB]),
      ).rejects.toThrow("workspace failed");
      await entered;
      const reading = fetch(server.url + "/v1/sessions/s1/active-owner", {
        headers: { authorization: "Bearer owner-test" },
      });
      await loading;
      const response = await reading;
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        workspaceDirectory: repoB,
        fileGeneration: expect.any(String) as unknown,
        activeRun: null,
      });
    } finally {
      failStart(new Error("workspace failed"));
      await server.stop();
    }
  });

  it("checks the entire saved selection on active-owner without loading a workspace", async () => {
    const { repoA, repoB } = await createRepos();
    const session = coreSession({
      workingDirectory: repoA,
      workspaceDirectory: repoA,
      additionalWorkspaceDirectories: [repoB],
    });
    const load = vi.fn(() => Promise.resolve(createBackend()));
    const server = createDaemonHttpServer({
      authToken: "owner-test",
      port: 0,
      scopeRoot: repoA,
      backend: createBackend(),
      createWorkspaceBackend: load,
      sessionCatalog: {
        get: () => session,
        markSeen: vi.fn(),
        list: vi.fn(),
        search: vi.fn(),
        delete: vi.fn(),
        restore: vi.fn(),
        planMove: vi.fn(),
        commitMove: vi.fn(),
      },
    });
    await server.start();
    try {
      const check = async (unavailable: string[]): Promise<void> => {
        const response = await fetch(
          server.url + "/v1/sessions/s1/active-owner",
          {
            headers: { authorization: "Bearer owner-test" },
          },
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          workspaceDirectory: repoA,
          additionalWorkspaceDirectories: [repoB],
          unavailableWorkspaceDirectories: unavailable,
        });
      };
      await check([]);
      await rm(repoB, { recursive: true });
      await check([repoB]);
      await rm(repoA, { recursive: true });
      await check([repoA, repoB]);
      await mkdir(repoB);
      await check([repoA]);
      expect(load).not.toHaveBeenCalled();
    } finally {
      await server.stop();
    }
  });

  it("rechecks the active owner if a queued Move finishes during the old instance lookup", async () => {
    const { repoA, repoB } = await createRepos();
    let session = coreSession({
      workingDirectory: repoA,
      workspaceDirectory: repoA,
    });
    let lookupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    let releaseLookup!: () => void;
    const wait = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const server = createDaemonHttpServer({
      authToken: "owner-test",
      port: 0,
      scopeRoot: repoA,
      backend: {
        ...createBackend(),
        async getLocalActiveRunId(): Promise<undefined> {
          lookupStarted();
          await wait;
          return undefined;
        },
      },
      createWorkspaceBackend: () => ({
        ...createBackend(undefined, () => {
          session = coreSession({
            workingDirectory: repoB,
            workspaceDirectory: repoB,
          });
          return Promise.resolve();
        }),
        getLocalActiveRunId: () => Promise.resolve("run-in-B"),
      }),
      sessionCatalog: {
        get: () => session,
        markSeen: vi.fn(),
        planMove: () => ({
          sessionId: session.id,
          change: repoB,
          queueRoot: repoB,
          needsQueueHandover: true,
        }),
        list: vi.fn(),
        search: vi.fn(),
        delete: vi.fn(),
        restore: vi.fn(),
        commitMove: vi.fn(),
      },
    });
    await server.start();
    try {
      const headers = { authorization: "Bearer owner-test" };
      await server.loadWorkspaceScopes?.([repoA]);
      const reading = fetch(server.url + "/v1/sessions/s1/active-owner", {
        headers,
      });
      await started;
      const move = await fetch(server.url + "/v1/sessions/s1/workspace", {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceDirectory: repoB }),
      });
      expect(move.status).toBe(200);
      const { session: moved } = (await move.json()) as {
        session: { fileGeneration: string };
      };
      releaseLookup();
      expect(await (await reading).json()).toMatchObject({
        activeRun: { runId: "run-in-B", directory: repoB },
        workspaceDirectory: repoB,
        fileGeneration: moved.fileGeneration,
      });
    } finally {
      releaseLookup();
      await server.stop();
    }
  });

  it("lists, searches and moves sessions without a workspace header", async () => {
    const { repoA, repoB } = await createRepos();
    const registry = createRegistry(() => 1);
    const adopt = vi.fn(() => Promise.resolve());
    const list = vi.fn(() => ({
      sessions: [
        coreSession({
          pendingWorkingDirectory: repoB,
          workspaceDirectory: repoB,
        }),
      ],
      nextCursor: "next",
    }));
    const search = vi.fn(() => ({
      hits: [
        {
          session: coreSession(),
          snippet: "hit",
          messageId: "m1",
        },
      ],
    }));
    const planMove = vi.fn(
      (
        sessionId: string,
        change: SessionWorkspaceMovePlan["change"],
      ): SessionWorkspaceMovePlan => {
        const workspaceDirectory =
          typeof change === "object" && change !== null
            ? change.workspaceDirectory
            : change;
        return {
          sessionId,
          change,
          queueRoot: workspaceDirectory ?? repoA,
          needsQueueHandover: workspaceDirectory !== null,
        };
      },
    );
    const markSeen = vi.fn();
    const catalog: GlobalSessionCatalog = {
      restore: vi.fn(),
      delete: vi.fn(),
      list,
      markSeen,
      search,
      get: () =>
        coreSession({
          workspaceDirectory: repoB,
          pendingWorkingDirectory: repoB,
        }),
      planMove,
      commitMove: () =>
        Promise.resolve(coreSession({ workspaceDirectory: undefined })),
    };
    const server = createDaemonHttpServer({
      authToken: "token",
      backend: createBackend(),
      createWorkspaceBackend: () => createBackend(vi.fn(), adopt),
      port: 0,
      scopeRoot: repoA,
      sessionCatalog: catalog,
      workspaceRegistry: registry,
    });
    await server.start();
    try {
      const headers = { authorization: daemonAuthHeader("token") };
      expect((await fetch(`${server.url}/v1/sessions`)).status).toBe(401);

      const listed = await fetch(
        `${server.url}/v1/sessions?limit=2&cursor=abc`,
        {
          headers,
        },
      );
      const token = (
        (await listed.clone().json()) as {
          sessions: { fileGeneration: string }[];
        }
      ).sessions[0].fileGeneration;
      expect(token).toEqual(expect.any(String));
      await expect(listed.json()).resolves.toMatchObject({
        ok: true,
        nextCursor: "next",
        sessions: [
          {
            id: "s1",
            workspaceDirectory: repoB,
            workingDirectory: "/repo/a",
            pendingWorkingDirectory: repoB,
          },
        ],
      });
      expect(list).toHaveBeenCalledWith({
        limit: 2,
        cursor: "abc",
        status: "active",
      });
      expect(
        (await fetch(`${server.url}/v1/sessions?limit=0`, { headers })).status,
      ).toBe(400);

      const searched = await fetch(`${server.url}/v1/sessions/search?q=a%20b`, {
        headers,
      });
      await expect(searched.json()).resolves.toMatchObject({
        results: [
          {
            snippet: "hit",
            messageId: "m1",
            session: { fileGeneration: token },
          },
        ],
      });
      expect(search).toHaveBeenCalledWith({
        query: "a b",
        order: "desc",
        limit: undefined,
        cursor: undefined,
      });

      await fetch(`${server.url}/v1/sessions/search?q=x&order=asc`, {
        headers,
      });
      expect(search).toHaveBeenLastCalledWith(
        expect.objectContaining({ order: "asc" }),
      );
      expect(
        (
          await fetch(`${server.url}/v1/sessions/search?q=x&order=other`, {
            headers,
          })
        ).status,
      ).toBe(400);

      // No directory header: the mark is global and loads no workspace.
      const seen = (body: string, auth = headers): Promise<Response> =>
        fetch(`${server.url}/v1/sessions/s1/seen`, {
          method: "POST",
          body,
          headers: auth,
        });
      const endedAt = "2027-01-01T00:00:00.000Z";
      const marked = await seen(JSON.stringify({ endedAt }));
      expect(marked.status).toBe(200);
      await expect(marked.json()).resolves.toEqual({ ok: true });
      expect(markSeen.mock.calls).toEqual([["s1", Date.parse(endedAt)]]);
      for (const body of ["", "{}", '{"endedAt":"soon"}', '{"endedAt":5}']) {
        const refused = await seen(body);
        expect(refused.status).toBe(400);
        await expect(refused.json()).resolves.toMatchObject({
          error: { code: "INVALID_QUERY" },
        });
      }
      expect(
        (await seen(JSON.stringify({ endedAt }), { authorization: "no" }))
          .status,
      ).toBe(401);
      expect((await seen(" ".repeat(1024 * 1024 + 1))).status).toBe(413);
      expect(markSeen).toHaveBeenCalledTimes(1);

      const post = (body: unknown): Promise<Response> =>
        fetch(`${server.url}/v1/sessions/s1/workspace`, {
          body: JSON.stringify(body),
          headers,
          method: "POST",
        });
      const moved = await post({ workspaceDirectory: join(repoB, ".") });
      await expect(moved.json()).resolves.toMatchObject({
        session: { workspaceDirectory: repoB, pendingWorkingDirectory: repoB },
      });
      expect(planMove).toHaveBeenCalledWith("s1", repoB, undefined);
      expect(adopt).toHaveBeenCalledTimes(1);
      expect(registry.list().some((entry) => entry.scopeKey === repoB)).toBe(
        true,
      );

      await expect(
        (await post({ workspaceDirectory: null })).json(),
      ).resolves.toMatchObject({
        session: { workspaceDirectory: null },
      });
      expect((await post({})).status).toBe(400);
      expect((await post({ projectDirectory: repoB })).status).toBe(400);
      const oldRoute = await fetch(`${server.url}/v1/sessions/s1/project`, {
        body: JSON.stringify({ workspaceDirectory: repoB }),
        headers,
        method: "POST",
      });
      expect(oldRoute.status).toBe(404);
      const defaultDirectory = await realpath(await ensureDefaultDirectory());
      const rejected = await post({ workspaceDirectory: defaultDirectory });
      expect(rejected.status).toBe(400);
      await expect(rejected.json()).resolves.toMatchObject({
        error: { code: "DEFAULT_DIRECTORY_NOT_WORKSPACE" },
      });

      expect((await post({ workspaceDirectory: "/missing/dir" })).status).toBe(
        400,
      );
    } finally {
      await server.stop();
    }
  });
});

it("exposes the Files response headers to the configured local development origin", async () => {
  const origin = "http://localhost:5173";
  vi.stubEnv("OHBABY_WEB_DEV_ORIGIN", origin);
  const server = createDaemonHttpServer({
    backend: createBackend(),
    authToken: "cors-fixture",
    port: 0,
  });
  try {
    await server.start();
    for (const path of [
      "/v1/sessions/test/files",
      "/v1/sessions/test/files/content",
      "/v1/files/open-targets",
    ]) {
      const response = await fetch(server.url + path, {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "GET",
          "access-control-request-headers": "Authorization,x-ohbaby-client-id",
        },
      });
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe(origin);
      expect(response.headers.get("access-control-allow-headers")).toContain(
        "x-ohbaby-client-id",
      );
    }
    const response = await fetch(
      server.url + "/v1/sessions/test/active-owner",
      { headers: { origin } },
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("access-control-expose-headers")).toContain(
      "X-Ohbaby-File-Generation",
    );
  } finally {
    await server.stop();
    vi.unstubAllEnvs();
  }
});

it.each([
  ["127.0.0.1", 200],
  ["0.0.0.0", 403],
] as const)(
  "uses the daemon listener %s to authorize external application discovery",
  async (host, expectedStatus) => {
    const server = createDaemonHttpServer({
      backend: createBackend(),
      authToken: "files-discovery",
      host,
      port: 0,
    });
    try {
      await server.start();
      const url = new URL("/v1/files/open-targets", server.url);
      url.hostname = "127.0.0.1";
      const expectFilesResponse = (result: Response, status: number): void => {
        expect(result.status).toBe(status);
        expect(result.headers.get("cache-control")).toBe("no-store");
        expect(result.headers.get("x-content-type-options")).toBe("nosniff");
      };
      expectFilesResponse(await fetch(url), 401);
      const response = await fetch(url, {
        headers: { authorization: daemonAuthHeader("files-discovery") },
      });
      expectFilesResponse(response, expectedStatus);
      if (expectedStatus === 403) {
        const open = new URL("/v1/sessions/chat/files/open", url);
        expectFilesResponse(await fetch(open, { method: "POST" }), 401);
        const launch = await fetch(open, {
          method: "POST",
          headers: { authorization: daemonAuthHeader("files-discovery") },
        });
        expectFilesResponse(launch, 403);
        expect(await launch.json()).toMatchObject({
          error: { code: "EXTERNAL_OPEN_LOOPBACK_ONLY" },
        });
        expect(await response.json()).toMatchObject({
          error: { code: "EXTERNAL_OPEN_LOOPBACK_ONLY" },
        });
      } else {
        const capabilities: unknown = await response.json();
        expect(capabilities).toHaveProperty("platform", process.platform);
        expect(capabilities).toHaveProperty("editors", expect.any(Array));
        expect(capabilities).toHaveProperty("revealLabel");
      }
    } finally {
      await server.stop();
    }
  },
);

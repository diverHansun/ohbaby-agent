import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FILE_DRAFT_HEADER,
  FILE_GENERATION_HEADER,
  FILE_TEXT_PREVIEW_MAX_BYTES,
  FILE_WORKSPACE_HEADER,
  parseFilesSseEvent,
  type FilesSseEvent,
  type DirectoryListing,
  type UiBackendClient,
  type UiSessionHistory,
  type UiSessionIndexEntry,
} from "ohbaby-sdk";
import {
  createPersistentUiBackendClient,
  createRemoteWorkspace,
  remoteWorkspaceSummary,
  Ssh,
  type RemoteSessionWorkspace,
  type UiPromptQueueExecutionPort,
} from "ohbaby-agent";
import { createBus } from "../../../ohbaby-agent/src/bus/index.js";
import {
  createMessageManager,
  createDatabaseMessageStore,
} from "../../../ohbaby-agent/src/core/message/index.js";
import {
  closeDatabase,
  initDatabase,
} from "../../../ohbaby-agent/src/services/database/index.js";
import { createDatabaseSessionStore } from "../../../ohbaby-agent/src/services/session/database-store.js";
import { FileWatchManager } from "../files/file-watch-manager.js";
import { ExternalOpenService } from "../files/external-open.js";
import {
  FileGenerationRegistry,
  type FileWorkspaces,
} from "../files/generation.js";
import {
  createDaemonServerApp,
  type DaemonServerAppOptions,
} from "./create-app.js";
import { listenToNodeServer } from "../transport/node-listen.js";

const epoch = "files-epoch";
let chatBinding: string;
let fileGenerations: FileGenerationRegistry;
let generation: string;
let binding: string;
const headers = {
  authorization: "Bearer files-token",
  "x-ohbaby-client-id": "files-client",
  "content-type": "application/json",
};
let home: string;
let scratch: string;
const cleanups: (() => Promise<void>)[] = [];
beforeEach(async () => {
  home = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "session-files-http-")),
  );
  fileGenerations = new FileGenerationRegistry();
  generation = fileGenerations.current("root");
  scratch = path.join(home, "sessions", "root", "scratch");
  vi.stubEnv("OHBABY_HOME", home);
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

async function setup(
  workspace?: string | null | FileWorkspaces | (() => string | null),
  realBackend?: ReturnType<typeof createPersistentUiBackendClient>,
  externalOpen?: ExternalOpenService,
  allowExternalOpen = externalOpen !== undefined,
  sidebar?: {
    draft?: boolean;
    remote?: RemoteSessionWorkspace;
    resolve: DaemonServerAppOptions["resolveSidebar"];
  },
): Promise<{
  request: (route: string, init?: RequestInit) => Promise<Response>;
  removeRoot: () => void;
}> {
  const stamp = "2026-11-05T00:00:00Z";
  let sessions: UiSessionIndexEntry[] = [
    ...["root", "other"].map((id) => ({
      ...(sidebar?.remote && id === "root"
        ? { remoteWorkspace: remoteWorkspaceSummary(sidebar.remote) }
        : {}),
      id,
      title: id,
      createdAt: stamp,
      updatedAt: stamp,
    })),
    {
      id: "child",
      title: "child",
      createdAt: stamp,
      updatedAt: stamp,
      parentId: "root",
      isSubagent: true,
    },
  ];
  const backend = {
    getSessionIndex: () => Promise.resolve(sessions),
    initializeSession: () => Promise.resolve(),
    getSessionView: () =>
      Promise.reject(new Error("Files must not load a chat view")),
    getSnapshot: () =>
      Promise.reject(new Error("Files must not load a snapshot")),
    getPermissionSnapshot: (input: { rootSessionId: string | null }) =>
      Promise.resolve({
        permissionEpoch: epoch,
        rootSessionId: input.rootSessionId,
        permissionRevision: 0,
        requests: [],
      }),
    subscribeEvents: () => (): void => undefined,
    subscribePermissionEvents: () => (): void => undefined,
  } as unknown as UiBackendClient & UiPromptQueueExecutionPort;
  const app = createDaemonServerApp({
    backend: realBackend ?? backend,
    resolveSidebar: sidebar?.resolve,
    authToken: "files-token",
    fileGenerations,
    workspaceOf:
      workspace === undefined
        ? undefined
        : (): FileWorkspaces => {
            if (workspace && typeof workspace === "object") return workspace;
            return {
              workspaceDirectory:
                typeof workspace === "function" ? workspace() : workspace,
              additionalWorkspaceDirectories: [],
            };
          },
    externalOpen,
    allowExternalOpen,
  });
  await app.start();
  const server = await listenToNodeServer({
    app: app.app,
    host: "127.0.0.1",
    port: 0,
  });
  cleanups.push(async () => {
    await server.stop();
    await app.dispose();
  });
  const request = (route: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${server.url}${route}`, {
      ...init,
      headers: init.headers ?? headers,
    });
  const registered = await request("/v1/clients", {
    method: "POST",
    body: JSON.stringify({
      clientId: "files-client",
      startupIntent: sidebar?.draft ? {} : { resumeSessionId: "root" },
    }),
  });
  expect(registered.status).toBe(200);
  const info = (await registered.json()) as {
    runtimeEpoch: string;
    bindingGeneration: number;
  };
  chatBinding = new URLSearchParams({
    runtimeEpoch: info.runtimeEpoch,
    bindingGeneration: String(info.bindingGeneration),
  }).toString();
  binding = chatBinding + "&fileGeneration=" + generation;
  return {
    request,
    removeRoot: (): void => {
      sessions = sessions.filter((session) => session.id !== "root");
    },
  };
}
async function put(name: string, data: string | Buffer): Promise<void> {
  const file = path.join(scratch, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
}
function contentRoute(name: string): string {
  return `/v1/sessions/root/files/content?${binding}&path=${encodeURIComponent(name)}`;
}

function hostContentRoute(absolutePath: string): string {
  return `/v1/sessions/root/files/content?${binding}&absolutePath=${encodeURIComponent(absolutePath)}`;
}

function hostOpen(
  absolutePath: string,
  extra?: Record<string, unknown>,
): RequestInit {
  return {
    method: "POST",
    body: JSON.stringify({ target: "vscode", absolutePath, ...extra }),
  };
}

/** Pause one real filesystem operation so the HTTP client can change scope mid-request. */
function ioGate(): {
  entered: Promise<void>;
  pause(): Promise<void>;
  release(): void;
} {
  let notify!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const resumed = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    pause(): Promise<void> {
      notify();
      return resumed;
    },
  };
}

describe("session Files REST contract", () => {
  describe("absolute file addresses", () => {
    it("returns a regular file outside both session roots with the current generation", async () => {
      const file = path.join(home, "notes.txt");
      await fs.writeFile(file, "Outside the roots\n");
      const { request } = await setup(null, undefined, undefined, true);
      const response = await request(hostContentRoute(file));
      expect(response.status).toBe(200);
      expect(response.headers.get(FILE_GENERATION_HEADER)).toBe(generation);
      expect(await response.json()).toMatchObject({
        kind: "text",
        path: "notes.txt",
        text: "Outside the roots\n",
        fileGeneration: generation,
      });
    });

    it("serves raster image bytes and downloads using the canonical filename", async () => {
      const file = path.join(home, "chart.png");
      const png = Buffer.from("89504e470d0a1a0a", "hex");
      await fs.writeFile(file, png);
      const { request } = await setup(null, undefined, undefined, true);
      const image = await request(hostContentRoute(file));
      expect(image.status).toBe(200);
      expect(image.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await image.arrayBuffer())).toEqual(png);

      let downloadPath = file;
      if (process.platform !== "win32") {
        downloadPath = path.join(home, "alias.png");
        await fs.symlink(file, downloadPath);
      }
      const download = await request(
        `${hostContentRoute(downloadPath)}&download=1`,
      );
      expect(download.status).toBe(200);
      expect(download.headers.get("content-disposition")).toContain(
        'filename="chart.png"',
      );
      expect(Buffer.from(await download.arrayBuffer())).toEqual(png);
    });

    it.each([
      ["root", "session"],
      ["path", ""],
    ])(
      "rejects mixing absolutePath with %s for both content and open",
      async (key, value) => {
        const { request } = await setup(null, undefined, undefined, true);
        const file = path.join(home, "notes.txt");
        for (const response of [
          await request(`${hostContentRoute(file)}&${key}=${value}`),
          await request(
            `/v1/sessions/root/files/open?${binding}`,
            hostOpen(file, { [key]: value }),
          ),
        ]) {
          expect(response.status).toBe(400);
          expect(await response.json()).toMatchObject({
            error: { code: "INVALID_FILE_PATH" },
          });
        }
      },
    );

    it("rejects directory addresses for both preview and external open", async () => {
      const { request } = await setup(null, undefined, undefined, true);
      for (const response of [
        await request(hostContentRoute(home)),
        await request(
          `/v1/sessions/root/files/open?${binding}`,
          hostOpen(home),
        ),
      ]) {
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({
          error: { code: "FILE_NOT_FOUND" },
        });
      }
    });

    it("rejects UNC and device forms before resolving a path on disk", async () => {
      const { request } = await setup(null, undefined, undefined, true);
      const realpath = vi
        .spyOn(fs, "realpath")
        .mockRejectedValue(new Error("unexpected filesystem access"));
      for (const file of [
        "\\\\server\\share\\note.txt",
        "//server/share/note.txt",
        "\\\\?\\C:\\note.txt",
        "\\\\.\\pipe\\note.txt",
      ]) {
        const response = await request(hostContentRoute(file));
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: { code: "INVALID_FILE_PATH" },
        });
      }
      expect(realpath).not.toHaveBeenCalled();
    });

    it("denies absolute previews, downloads and external opens when loopback access is disabled", async () => {
      const { request } = await setup();
      const file = path.join(home, "notes.txt");
      for (const response of [
        await request(hostContentRoute(file)),
        await request(`${hostContentRoute(file)}&download=1`),
        await request(
          `/v1/sessions/root/files/open?${binding}`,
          hostOpen(file),
        ),
      ]) {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({
          error: { code: "EXTERNAL_OPEN_LOOPBACK_ONLY" },
        });
      }
    });

    it("requires authentication and the current file generation for absolute addresses", async () => {
      const { request } = await setup(null, undefined, undefined, true);
      const file = path.join(home, "notes.txt");
      await fs.writeFile(file, "local notes");
      const staleBinding = `${chatBinding}&fileGeneration=stale`;
      for (const [route, init] of [
        [hostContentRoute(file), {}],
        [`/v1/sessions/root/files/open?${binding}`, hostOpen(file)],
      ] as const) {
        const unauthenticated = await request(route, { ...init, headers: {} });
        expect(unauthenticated.status).toBe(401);
        const stale = await request(route.replace(binding, staleBinding), init);
        expect(stale.status).toBe(409);
        expect(await stale.json()).toMatchObject({
          error: { code: "FILE_SCOPE_CHANGED" },
        });
      }
    });

    it.each([false, true])(
      "hands a regular file to the external opener and verifies it again (replaced by directory: %s)",
      async (replaced) => {
        const file = path.join(home, "notes.txt");
        await fs.writeFile(file, "local notes");
        const service = new ExternalOpenService();
        const open = vi
          .spyOn(service, "open")
          .mockImplementation(async ({ beforeSpawn }) => {
            if (replaced) {
              await fs.unlink(file);
              await fs.mkdir(file);
            }
            await beforeSpawn();
          });
        const { request } = await setup(null, undefined, service);
        const response = await request(
          `/v1/sessions/root/files/open?${binding}`,
          hostOpen(file),
        );
        expect(open).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenCalledWith(
          expect.objectContaining({
            target: "vscode",
            physicalPath: file,
            isDirectory: false,
          }),
        );
        expect(response.status).toBe(replaced ? 403 : 200);
        expect(await response.json()).toMatchObject(
          replaced ? { error: { code: "PATH_OUTSIDE_ROOT" } } : { ok: true },
        );
      },
    );

    it("keeps directory listing and watch on workspace/session roots", async () => {
      await put("scratch.txt", "session");
      const { request } = await setup(null, undefined, undefined, true);
      const file = path.join(home, "outside.txt");
      await fs.writeFile(file, "outside");
      const listing = await request(
        `/v1/sessions/root/files?${binding}&absolutePath=${encodeURIComponent(file)}`,
      );
      expect(listing.status).toBe(200);
      expect(await listing.json()).toMatchObject({
        root: "session",
        rootPath: scratch,
        entries: [{ name: "scratch.txt" }],
      });
      const watch = await request(`/v1/sessions/root/files/watch?${binding}`, {
        method: "PUT",
        body: JSON.stringify({
          revision: 1,
          absolutePath: file,
          watches: [{ root: "session", dir: "" }],
        }),
      });
      expect(watch.status).toBe(200);
      expect(await watch.json()).toMatchObject({
        activeCount: 1,
        rejected: [],
      });
    });
  });

  it.each([false, true])(
    "opens the authenticated workspace file only while its scope is current (move during detection: %s)",
    async (moveDuringDetection) => {
      let workspace = path.join(home, "A");
      const otherWorkspace = path.join(home, "B");
      const filename = "my result.csv";
      for (const dir of [workspace, otherWorkspace]) {
        await fs.mkdir(dir);
        await fs.writeFile(path.join(dir, filename), path.basename(dir));
      }
      const gate = ioGate();
      const bin = path.join(home, "mock-bin");
      const win = process.platform === "win32";
      const editor = path.join(bin, win ? "Code.exe" : "code");
      const spawn = vi.fn(() => {
        const child = new ChildProcess();
        queueMicrotask(() => child.emit("spawn"));
        return child;
      });
      const service = new ExternalOpenService({
        platform: win ? "win32" : "linux",
        env: { PATH: bin },
        exists: (file): Promise<boolean> => Promise.resolve(file === editor),
        isExecutable: async (file): Promise<boolean> => {
          if (file !== editor) return false;
          await gate.pause();
          return true;
        },
        spawn,
      });
      const { request } = await setup(() => workspace, undefined, service);
      const scopeRoute = `/v1/sessions/root/files/scope?${chatBinding}`;
      const scope = await request(scopeRoute);
      expect(scope.status).toBe(200);
      expect(await scope.json()).toMatchObject({
        workspaceDirectory: workspace,
        fileGeneration: fileGenerations.current("root"),
      });
      const route = `/v1/sessions/root/files/open?${binding}`;
      const open: RequestInit = {
        method: "POST",
        body: JSON.stringify({
          target: "vscode",
          root: "workspace",
          path: filename,
        }),
      };
      const unauthorized = await request(route, { ...open, headers: {} });
      expect(unauthorized.status).toBe(401);
      expect(unauthorized.headers.get("cache-control")).toBe("no-store");
      expect(unauthorized.headers.get("x-content-type-options")).toBe(
        "nosniff",
      );
      const pending = request(route, open);
      try {
        await Promise.race([
          gate.entered,
          pending.then((res) => {
            throw new Error(
              `Open ended before editor detection: ${String(res.status)}`,
            );
          }),
        ]);
        if (moveDuringDetection) {
          const move = await fileGenerations.commit("root", () => {
            workspace = otherWorkspace;
            return Promise.resolve({ workspaceDirectory: workspace });
          });
          expect(move.fileGeneration).not.toBe(generation);
          const current = await request(scopeRoute);
          expect(await current.json()).toMatchObject({
            workspaceDirectory: otherWorkspace,
            fileGeneration: move.fileGeneration,
          });
        }
      } finally {
        gate.release();
      }
      const response = await pending;
      if (moveDuringDetection) {
        for (const stale of [response, await request(route, open)]) {
          expect(stale.status).toBe(409);
          expect(await stale.json()).toMatchObject({
            error: { code: "FILE_SCOPE_CHANGED" },
          });
        }
        expect(spawn).not.toHaveBeenCalled();
      } else {
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true, workspace });
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(spawn).toHaveBeenCalledWith(
          editor,
          ["--", path.join(workspace, filename)],
          expect.objectContaining({ shell: false }),
        );
      }
    },
  );

  describe("session-selected workspace roots", () => {
    let a: string;
    let b: string;
    let d: string;
    beforeEach(async () => {
      a = path.join(home, "A");
      b = path.join(home, "含 空格 B");
      d = path.join(home, "D");
      for (const dir of [a, b, d]) {
        await fs.mkdir(path.join(dir, "src"), { recursive: true });
        await fs.writeFile(path.join(dir, "src/index.ts"), path.basename(dir));
      }
    });

    it("reads and opens the named workspace, with the primary as the legacy default", async () => {
      const service = new ExternalOpenService();
      const open = vi.spyOn(service, "open").mockResolvedValue(undefined);
      const { request } = await setup(
        { workspaceDirectory: a, additionalWorkspaceDirectories: [b] },
        undefined,
        service,
      );
      const base = "/v1/sessions/root/files";
      const scope = await request(base + "/scope?" + chatBinding);
      expect(await scope.json()).toMatchObject({
        workspaceDirectory: a,
        additionalWorkspaceDirectories: [b],
      });
      for (const workspace of [undefined, a, b]) {
        const resolved = workspace ?? a;
        const target =
          binding +
          "&root=workspace" +
          (workspace ? "&workspace=" + encodeURIComponent(workspace) : "");
        const list = await request(base + "?" + target + "&dir=src");
        expect(await list.json()).toMatchObject({
          workspace: resolved,
          rootPath: resolved,
          entries: [{ path: "src/index.ts" }],
        });
        const content = base + "/content?" + target + "&path=src/index.ts";
        const preview = await request(content);
        expect(await preview.json()).toMatchObject({
          workspace: resolved,
          text: path.basename(resolved),
        });
        const download = await request(content + "&download=1");
        expect(download.headers.get(FILE_WORKSPACE_HEADER)).toBe(
          encodeURIComponent(resolved),
        );
        expect(await download.text()).toBe(path.basename(resolved));
        const result = await request(base + "/open?" + binding, {
          method: "POST",
          body: JSON.stringify({
            root: "workspace",
            workspace,
            path: "src/index.ts",
            target: "vscode",
          }),
        });
        expect(await result.json()).toEqual({ ok: true, workspace: resolved });
        expect(open).toHaveBeenLastCalledWith(
          expect.objectContaining({
            physicalPath: path.join(resolved, "src/index.ts"),
          }),
        );
      }
    });

    it("rejects unselected, misplaced, escaping, and redirected roots without falling back to A", async () => {
      const { request } = await setup(
        { workspaceDirectory: a, additionalWorkspaceDirectories: [b] },
        undefined,
        undefined,
        true,
      );
      const base = "/v1/sessions/root/files";
      const content = base + "/content?" + binding;
      const dir = "&root=workspace&workspace=" + encodeURIComponent(b);
      const unknown = "&root=workspace&workspace=" + encodeURIComponent(d);
      const check = async (
        response: Response,
        status: number,
        code: string,
      ): Promise<void> => {
        expect(response.status).toBe(status);
        expect(await response.json()).toMatchObject({ error: { code } });
      };
      await check(
        await request(base + "?" + binding + unknown),
        409,
        "WORKSPACE_NOT_SELECTED",
      );
      await check(
        await request(content + unknown + "&path=src/index.ts&download=1"),
        409,
        "WORKSPACE_NOT_SELECTED",
      );
      await check(
        await request(base + "/open?" + binding, {
          method: "POST",
          body: JSON.stringify({
            root: "workspace",
            workspace: d,
            path: "src/index.ts",
            target: "vscode",
          }),
        }),
        409,
        "WORKSPACE_NOT_SELECTED",
      );
      await check(
        await request(
          base +
            "?" +
            binding +
            "&root=session&workspace=" +
            encodeURIComponent(b),
        ),
        400,
        "INVALID_FILE_PATH",
      );
      const file = path.join(d, "src/index.ts");
      await check(
        await request(
          hostContentRoute(file) + "&workspace=" + encodeURIComponent(b),
        ),
        400,
        "INVALID_FILE_PATH",
      );
      await check(
        await request(
          base + "/open?" + binding,
          hostOpen(file, { workspace: b }),
        ),
        400,
        "INVALID_FILE_PATH",
      );
      await check(
        await request(content + dir + "&path=../D/src/index.ts"),
        400,
        "INVALID_FILE_PATH",
      );
      await fs.symlink(d, path.join(b, "out"), "junction");
      await check(
        await request(content + dir + "&path=out/src/index.ts"),
        403,
        "PATH_OUTSIDE_ROOT",
      );
      await fs.rm(b, { recursive: true });
      await check(
        await request(content + dir + "&path=src/index.ts"),
        404,
        "FILE_NOT_FOUND",
      );
      await fs.symlink(d, b, "junction");
      await check(
        await request(content + dir + "&path=src/index.ts"),
        403,
        "PATH_OUTSIDE_ROOT",
      );
    });

    it("keeps one SSE stream, distinguishes duplicate watch paths and revokes a pending preview on removal", async () => {
      const additional = [b];
      const { request } = await setup({
        workspaceDirectory: a,
        additionalWorkspaceDirectories: additional,
      });
      const sync = vi.spyOn(FileWatchManager.prototype, "sync");
      const abort = new AbortController();
      const response = await request("/v1/events", { signal: abort.signal });
      if (!response.body) throw new Error("Missing event stream");
      const lines = createInterface({
        input: Readable.fromWeb(response.body),
        crlfDelay: Infinity,
      });
      const events: FilesSseEvent[] = [];
      const read = (async (): Promise<void> => {
        for await (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const event = parseFilesSseEvent(
            JSON.parse(line.slice(6)) as unknown,
          );
          if (event) events.push(event);
        }
      })().catch((error: unknown) => {
        if (!abort.signal.aborted) throw error;
      });
      try {
        const watch = (
          token: string,
          workspaces: (string | undefined)[],
        ): Promise<Response> =>
          request(
            "/v1/sessions/root/files/watch?" +
              chatBinding +
              "&fileGeneration=" +
              token,
            {
              method: "PUT",
              body: JSON.stringify({
                revision: 1,
                watches: workspaces.map((workspace) => ({
                  root: "workspace",
                  dir: "src",
                  workspace,
                })),
              }),
            },
          );
        expect(
          await (await watch(generation, [undefined, a, b, d])).json(),
        ).toMatchObject({
          activeCount: 2,
          rejected: [{ workspace: d, code: "WORKSPACE_NOT_SELECTED" }],
        });
        const manager = sync.mock.contexts[0];
        if (!(manager instanceof FileWatchManager))
          throw new Error("Missing watch manager");
        expect(manager.openHandleCount).toBe(2);
        const modify = async (
          directory: string,
          token: string,
        ): Promise<void> => {
          await fs.writeFile(path.join(directory, "src/index.ts"), "modified");
          await vi.waitFor(
            () => {
              expect(events).toContainEqual(
                expect.objectContaining({
                  type: "files.changed",
                  workspace: directory,
                  dir: "src",
                  fileGeneration: token,
                }),
              );
            },
            { timeout: 5000 },
          );
        };
        await modify(a, generation);
        await modify(b, generation);
        const gate = ioGate();
        const original = fs.open.bind(fs);
        vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
          const handle = await original(...args);
          await gate.pause();
          return handle;
        });
        const pending = request(
          contentRoute("src/index.ts") +
            "&root=workspace&workspace=" +
            encodeURIComponent(b),
        );
        await gate.entered;
        const move = await fileGenerations
          .commit("root", () => {
            additional.length = 0;
            return Promise.resolve({
              workspaceDirectory: a,
              additionalWorkspaceDirectories: [],
            });
          })
          .finally(() => {
            gate.release();
          });
        expect(await (await pending).json()).toMatchObject({
          error: { code: "FILE_SCOPE_CHANGED" },
        });
        expect(manager.openHandleCount).toBe(0);
        await vi.waitFor(
          () => {
            expect(events).toContainEqual(
              expect.objectContaining({
                type: "files.scope-changed",
                workspaceDirectory: a,
                additionalWorkspaceDirectories: [],
                fileGeneration: move.fileGeneration,
              }),
            );
          },
          { timeout: 5000 },
        );
        expect(
          await (await watch(move.fileGeneration, [a, b])).json(),
        ).toMatchObject({
          activeCount: 1,
          rejected: [{ workspace: b, code: "WORKSPACE_NOT_SELECTED" }],
        });
        await modify(a, move.fileGeneration);
      } finally {
        abort.abort();
        await read;
      }
    });
  });

  it("lists one level per request, returns markup as JSON and raster images as authenticated bytes", async () => {
    const workspace = path.join(home, "project");
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, "only-in-project"), "project");
    await put("nested/text.html", "<html>中文 👋</html>");
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    await put("picture", png);
    const { request } = await setup(workspace);
    const listed = await request(`/v1/sessions/root/files?${binding}`);
    expect(listed.status).toBe(200);
    expect(listed.headers.get("x-ohbaby-file-generation")).toBe(generation);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect(listed.headers.get("x-content-type-options")).toBe("nosniff");
    const body = (await listed.json()) as DirectoryListing;
    expect(body).toMatchObject({
      root: "session",
      dir: "",
      workspaceBound: true,
      fileGeneration: generation,
      truncated: false,
      rootPath: scratch,
    });
    expect(body.entries.map(({ path, kind }) => [path, kind])).toEqual([
      ["nested", "directory"],
      ["picture", "file"],
    ]);
    const nested = await request(
      `/v1/sessions/root/files?${binding}&dir=nested`,
    );
    const childListing = (await nested.json()) as DirectoryListing;
    expect(childListing.entries).toMatchObject([
      { path: "nested/text.html", size: 24 },
    ]);
    expect(childListing.entries[0].modifiedAt).toBeGreaterThan(0);
    const project = await request(
      `/v1/sessions/root/files?${binding}&root=workspace`,
    );
    expect(await project.json()).toMatchObject({
      root: "workspace",
      rootPath: workspace,
      entries: [{ name: "only-in-project" }],
    });
    const text = await request(contentRoute("nested/text.html"));
    expect(text.headers.get("content-type")).toMatch(/^application\/json/u);
    expect(text.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await text.json()).toMatchObject({
      kind: "text",
      path: "nested/text.html",
      text: "<html>中文 👋</html>",
      fileGeneration: generation,
    });
    const image = await request(contentRoute("picture"));
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("x-ohbaby-file-generation")).toBe(generation);
    expect(image.headers.get("x-ohbaby-file-size")).toBe("8");
    expect(Number(image.headers.get("x-ohbaby-file-mtime"))).toBeGreaterThan(0);
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
  });

  it("downloads private raw bytes and encodes a Unicode filename without exposing credentials", async () => {
    const name = "résumé 中文.bin";
    const data = Buffer.from([0, 255, 1, 254]);
    await put(name, data);
    const { request } = await setup();
    const link = contentRoute(name) + "&download=1";
    const denied = await request(link, {
      headers: { "x-ohbaby-client-id": "files-client" },
    });
    expect(denied.status).toBe(401);
    const response = await request(link);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("content-disposition")).toContain(
      "filename*=UTF-8''" + encodeURIComponent(name),
    );
    expect(response.headers.get("x-ohbaby-file-generation")).toBe(generation);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(data);
  });

  it("releases the prepared handle when the HTTP client disconnects before headers", async () => {
    await put("cancelled.txt", "whole file");
    const { request } = await setup();
    const opened = await fs.open(path.join(scratch, "cancelled.txt"));
    const gate = ioGate();
    const stat = opened.stat.bind(opened);
    vi.spyOn(fs, "open").mockResolvedValueOnce(opened);
    vi.spyOn(opened, "stat").mockImplementationOnce(async () => {
      await gate.pause();
      return stat();
    });
    const client = new AbortController();
    const pending = request(contentRoute("cancelled.txt") + "&download=1", {
      signal: client.signal,
    });
    try {
      await gate.entered;
      client.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      gate.release();
    }
    await vi.waitFor(() => {
      expect(opened.fd).toBe(-1);
    });
  });

  it.each([true, false])(
    "delivers an in-flight HTTP download according to the final Move result (success: %s)",
    async (succeeds) => {
      // Distinguish bytes sent before the move from bytes read during it.
      const content = Buffer.alloc(3 * 64 * 1024, 2);
      content.fill(1, 0, 64 * 1024);
      await put("in-flight.bin", content);
      const { request } = await setup();
      const gate = ioGate();
      const open = fs.open.bind(fs);
      vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
        const handle = await open(...args);
        const read = handle.read.bind(handle);
        let calls = 0;
        vi.spyOn(handle, "read").mockImplementation(
          async (...args: Parameters<typeof handle.read>) => {
            if (++calls === 2) {
              await gate.pause();
            }
            return read(...args);
          },
        );
        return handle;
      });
      const response = await request(
        contentRoute("in-flight.bin") + "&download=1",
      );
      const reader: ReadableStreamDefaultReader<Uint8Array> | undefined =
        response.body?.getReader();
      if (!reader) throw new Error("Missing download stream");
      try {
        expect(response.status).toBe(200);
        const first = await reader.read();
        if (first.done)
          throw new Error("Download ended before its first chunk");
        expect(first.value[0]).toBe(1);
        await gate.entered;
        const moveGate = ioGate();
        const move = fileGenerations.commit("root", async () => {
          await moveGate.pause();
          if (!succeeds) throw new Error("Move failed");
          return null;
        });
        const checked = vi.spyOn(fileGenerations, "whenSettled");
        try {
          gate.release();
          await vi.waitFor(() => {
            expect(checked).toHaveBeenCalled();
          });
        } finally {
          moveGate.release();
        }
        if (succeeds) await move;
        else await expect(move).rejects.toThrow("Move failed");
        if (!succeeds) {
          const chunks = [first.value];
          for (;;) {
            const result = await reader.read();
            if (result.done) break;
            chunks.push(result.value);
          }
          expect(Buffer.concat(chunks)).toEqual(content);
          return;
        }
      } finally {
        gate.release();
      }
      const received: number[] = [];
      const drain = async (): Promise<void> => {
        for (;;) {
          const result = await reader.read();
          if (result.done) return;
          received.push(...new Set(result.value));
        }
      };
      await expect(drain()).rejects.toThrow();
      expect(received).not.toContain(2);
    },
  );

  it("keeps a directory notification when a concurrent Move fails", async () => {
    await put("note.txt", "before");
    const { request } = await setup();
    const connection = new AbortController();
    const moveGate = ioGate();
    try {
      const events = await request("/v1/events", {
        signal: AbortSignal.any([connection.signal, AbortSignal.timeout(7000)]),
      });
      const stream = events.body
        ?.pipeThrough(new TextDecoderStream())
        .getReader();
      if (!stream) throw new Error("No SSE stream");
      const watch = await request("/v1/sessions/root/files/watch?" + binding, {
        method: "PUT",
        body: JSON.stringify({
          revision: 1,
          watches: [{ root: "session", dir: "" }],
        }),
      });
      expect(watch.status).toBe(200);
      const checked = vi.spyOn(fileGenerations, "whenSettled");
      const move = fileGenerations.commit("root", async () => {
        await moveGate.pause();
        throw new Error("Move failed");
      });
      const failure = expect(move).rejects.toThrow("Move failed");
      await fs.writeFile(path.join(scratch, "note.txt"), "one save");
      await vi.waitFor(
        () => {
          expect(checked).toHaveBeenCalled();
        },
        {
          timeout: 5000,
        },
      );
      moveGate.release();
      await failure;
      let text = "";
      while (!text.includes('"type":"files.changed"')) {
        const read = await stream.read();
        if (read.done) throw new Error("SSE ended before file notification");
        text += read.value;
      }
      expect(text).toContain(generation);
    } finally {
      moveGate.release();
      connection.abort();
    }
  }, 10000);

  it("issues a generation only after validating the requested root session", async () => {
    const { request, removeRoot } = await setup();
    const issue = vi.spyOn(fileGenerations, "current");
    const wrongSession = await request(
      "/v1/sessions/other/files/scope?" + chatBinding,
    );
    expect(wrongSession.status).toBe(409);
    removeRoot();
    expect(
      (await request("/v1/sessions/root/files/scope?" + chatBinding)).status,
    ).toBe(409);
    expect(issue).not.toHaveBeenCalled();
  });

  it("reads pre-upgrade scratch files and preserves the existing tool-result reference in chat history", async () => {
    await put("before-upgrade.txt", "unchanged");
    const output = path.join(
      home,
      "sessions",
      "root",
      "tool-results",
      "old-call.txt",
    );
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, "full old result");
    const project = path.join(home, "project");
    const dbPath = path.join(home, "agent.db");
    await fs.mkdir(project);
    initDatabase({ dbPath });
    cleanups.push(() => {
      closeDatabase();
      return Promise.resolve();
    });
    await createDatabaseSessionStore().insert({
      id: "root",
      projectId: "global",
      workingDirectory: project,
      workspaceDirectory: project,
      title: "Earlier chat",
      agentName: "build",
      status: "active",
      createdAt: 1000,
      updatedAt: 2000,
      stats: { messageCount: 2 },
      childrenIds: [],
      isSubagent: false,
    });
    const messages = createMessageManager({
      bus: createBus(),
      store: createDatabaseMessageStore(),
    });
    const user = await messages.createMessage({
      sessionId: "root",
      role: "user",
      agent: "build",
    });
    await messages.appendPart(user.id, {
      type: "text",
      text: "Show my report.",
    });
    const assistant = await messages.createMessage({
      sessionId: "root",
      parentId: user.id,
      role: "assistant",
      agent: "build",
    });
    await messages.appendPart(assistant.id, {
      type: "tool",
      tool: "bash",
      callId: "old-call",
      state: {
        status: "completed",
        input: { command: "report" },
        output: "Full result: " + output,
      },
    });
    const backend = createPersistentUiBackendClient({
      dbPath,
      workdir: project,
      resumeSessionId: "root",
    });
    cleanups.push(async () => {
      await backend.dispose();
    });
    const { request } = await setup(undefined, backend);
    await fs.writeFile(path.join(project, "project.csv"), "bound project");
    expect(
      await (
        await request("/v1/sessions/root/files/scope?" + chatBinding)
      ).json(),
    ).toMatchObject({
      workspaceBound: true,
      workspaceDirectory: project,
    });
    expect(
      await (
        await request(contentRoute("project.csv") + "&root=workspace")
      ).json(),
    ).toMatchObject({
      kind: "text",
      text: "bound project",
    });
    expect(
      await (await request(contentRoute("before-upgrade.txt"))).json(),
    ).toMatchObject({ kind: "text", text: "unchanged" });
    const list = (await (
      await request(`/v1/sessions/root/files?${binding}`)
    ).json()) as DirectoryListing;
    expect(list.entries.map((entry) => entry.name)).toEqual([
      "before-upgrade.txt",
    ]);
    expect(
      (await request(contentRoute("../tool-results/old-call.txt"))).status,
    ).toBe(400);
    const history = await request(`/v1/sessions/root/history?${chatBinding}`);
    expect(history.status).toBe(200);
    const page = (await history.json()) as { history: UiSessionHistory };
    const result = page.history.messages
      .flatMap((message) => message.parts)
      .find((part) => part.type === "tool-result");
    expect(result).toMatchObject({
      type: "tool-result",
      result: { callId: "old-call", output: "Full result: " + output },
    });
    expect(await fs.readFile(output, "utf8")).toBe("full old result");
  });

  it.each(["files", "files/content?path=file"])(
    "requires bearer auth and a registered client for %s",
    async (suffix) => {
      await put("file", "private");
      const { request } = await setup();
      const route = `/v1/sessions/root/${suffix}${suffix.includes("?") ? "&" : "?"}${binding}`;
      for (const [custom, status] of [
        [{ "x-ohbaby-client-id": "files-client" }, 401],
        [{ authorization: "Bearer files-token" }, 400],
        [
          {
            authorization: "Bearer files-token",
            "x-ohbaby-client-id": "unregistered",
          },
          409,
        ],
      ] as const) {
        const response = await request(route, { headers: custom });
        expect(response.status).toBe(status);
        const body = (await response.json()) as {
          ok: boolean;
          error: { message: string };
        };
        expect(body.ok).toBe(false);
        expect(typeof body.error.message).toBe("string");
      }
    },
  );

  it.each(["files", "files/content?path=file"])(
    "checks root identity and binding for %s",
    async (suffix) => {
      await put("file", "private");
      const { request, removeRoot } = await setup();
      const join = suffix.includes("?") ? "&" : "?";
      for (const [id, query, status] of [
        ["other", binding, 409],
        ["child", binding, 409],
        [
          "root",
          `runtimeEpoch=stale&bindingGeneration=1&fileGeneration=${generation}`,
          409,
        ],
        [
          "root",
          `runtimeEpoch=${epoch}&bindingGeneration=2&fileGeneration=${generation}`,
          409,
        ],
        ["root", chatBinding, 400],
        ["root", chatBinding + "&fileGeneration=previous", 409],
        ["root", "", 400],
      ] as const) {
        const response = await request(
          `/v1/sessions/${id}/${suffix}${join}${query}`,
        );
        expect(response.status).toBe(status);
        expect(await response.json()).toMatchObject({ ok: false });
      }
      removeRoot();
      expect(
        (await request(`/v1/sessions/root/${suffix}${join}${binding}`)).status,
      ).toBe(409);
    },
  );

  it("returns explicit file errors and does not decode a relative path twice", async () => {
    await put("dir/file", "safe");
    await put("%2e%2e/literal", "literal percent path");
    await put("binary", Buffer.from([0, 1, 2]));
    await put("large", Buffer.alloc(FILE_TEXT_PREVIEW_MAX_BYTES + 1, 0x61));
    await fs.symlink(
      path.join(scratch, "dir"),
      path.join(scratch, "linked"),
      "junction",
    );
    const { request } = await setup();
    for (const [name, status, code] of [
      ["../file", 400, "INVALID_FILE_PATH"],
      ["/etc/passwd", 400, "INVALID_FILE_PATH"],
      ["a\0b", 400, "INVALID_FILE_PATH"],
      ["dir", 404, "FILE_NOT_FOUND"],
      ["linked/file", 403, "PATH_OUTSIDE_ROOT"],
      ["missing", 404, "FILE_NOT_FOUND"],
      ["", 400, "INVALID_FILE_PATH"],
    ] as const) {
      const response = await request(contentRoute(name));
      expect(response.status).toBe(status);
      const body = (await response.json()) as {
        ok: boolean;
        error: { code: string; message: string };
      };
      expect(body.ok).toBe(false);
      expect(body.error.code).toBe(code);
      expect(typeof body.error.message).toBe("string");
    }
    expect(
      await (await request(contentRoute("%2e%2e/literal"))).json(),
    ).toMatchObject({ kind: "text", text: "literal percent path" });
    for (const [name, kind] of [
      ["large", "too-large"],
      ["binary", "binary"],
    ]) {
      const response = await request(contentRoute(name));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ kind });
    }
    expect(
      (await request(`/v1/sessions/root/files/content?${binding}`)).status,
    ).toBe(400);
  });

  it("rejects a scratch file symlink even when the target is inside scratch", async (context) => {
    await put("file", "safe");
    try {
      await fs.symlink(
        path.join(scratch, "file"),
        path.join(scratch, "link"),
        "file",
      );
    } catch (error) {
      if (
        process.platform === "win32" &&
        (error as NodeJS.ErrnoException).code === "EPERM"
      ) {
        context.skip(); // The junction test above still runs without elevation.
        return;
      }
      throw error;
    }
    const { request } = await setup();
    const response = await request(contentRoute("link"));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "PATH_OUTSIDE_ROOT" },
    });
  });

  it("does not create storage for an empty selected session", async () => {
    const { request } = await setup();
    expect(
      await (await request(`/v1/sessions/root/files?${binding}`)).json(),
    ).toMatchObject({
      ok: true,
      entries: [],
      workspaceBound: false,
      fileGeneration: generation,
    });
    const noWorkspace = await request(
      `/v1/sessions/root/files?${binding}&root=workspace`,
    );
    expect(noWorkspace.status).toBe(409);
    expect(await noWorkspace.json()).toMatchObject({
      error: { code: "WORKSPACE_NOT_BOUND" },
    });
    await expect(fs.stat(path.join(home, "sessions"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.each(["switch", "delete", "move"])(
    "drops bytes when the selected root changes during a real read: %s",
    async (change) => {
      await put("file", "private bytes must not be delivered");
      const { request, removeRoot } = await setup();
      const gate = ioGate();
      const original = fs.open.bind(fs);
      vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
        const handle = await original(...args);
        const read = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementationOnce(
          async (...readArgs: Parameters<typeof handle.read>) => {
            await gate.pause();
            return read(...readArgs);
          },
        );
        return handle;
      });
      const pending = request(contentRoute("file"));
      try {
        await gate.entered;
        if (change === "switch")
          expect(
            (await request("/v1/sessions/other/select", { method: "PATCH" }))
              .status,
          ).toBe(200);
        else if (change === "move")
          await fileGenerations.commit("root", () => Promise.resolve(null));
        else removeRoot();
      } finally {
        gate.release();
      }
      const response = await pending;
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: {
          code:
            change === "switch"
              ? "SESSION_SCOPE_CHANGED"
              : change === "move"
                ? "FILE_SCOPE_CHANGED"
                : "PERMISSION_SCOPE_CHANGED",
        },
      });
    },
  );

  it("returns a filesystem permission error without the denied directory path", async () => {
    await put("file", "safe");
    const { request } = await setup();
    vi.spyOn(fs, "readdir").mockRejectedValueOnce(
      Object.assign(new Error("permission denied: " + scratch), {
        code: "EACCES",
      }),
    );
    const response = await request(`/v1/sessions/root/files?${binding}`);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: "FILE_ACCESS_DENIED", message: "File access denied" },
    });
  });

  it("drops a file list if the client changes root during readdir", async () => {
    await put("file", "private");
    const { request } = await setup();
    const gate = ioGate();
    const original = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementationOnce(async (...args) => {
      await gate.pause();
      return original(...args);
    });
    const pending = request(`/v1/sessions/root/files?${binding}`);
    try {
      await gate.entered;
      expect(
        (await request("/v1/sessions/other/select", { method: "PATCH" }))
          .status,
      ).toBe(200);
    } finally {
      gate.release();
    }
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "SESSION_SCOPE_CHANGED" },
    });
  });

  it("keeps valid watches while reporting inaccessible entries with the protocol error", async () => {
    const { request } = await setup(home);
    vi.spyOn(fs, "lstat").mockRejectedValueOnce(
      Object.assign(new Error("permission denied: " + scratch), {
        code: "EACCES",
      }),
    );
    const response = await request("/v1/sessions/root/files/watch?" + binding, {
      method: "PUT",
      body: JSON.stringify({
        revision: 1,
        watches: [
          { root: "session", dir: "" },
          { root: "workspace", dir: "" },
        ],
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      activeCount: 1,
      skippedMissing: [],
      rejected: [{ root: "session", dir: "", code: "FILE_ACCESS_DENIED" }],
    });
  });

  it("returns a filesystem permission error without bytes or the denied file path", async () => {
    await put("file", "private");
    const { request } = await setup();
    vi.spyOn(fs, "open").mockRejectedValueOnce(
      Object.assign(
        new Error("operation not permitted: " + path.join(scratch, "file")),
        { code: "EPERM" },
      ),
    );
    const response = await request(contentRoute("file"));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: "FILE_ACCESS_DENIED", message: "File access denied" },
    });
  });
});

describe("draft and SSH file boundaries", () => {
  const remote = createRemoteWorkspace(
    {
      host: "test",
      expectedIdentity: { account: "pi", fingerprint: "test-key" },
    },
    [{ path: "/srv/project", key: "/srv/project" }],
  );

  it("authorizes each draft read without creating scratch and rejects a changed selection", async () => {
    const selection = {
      workspaceDirectory: home,
      additionalWorkspaceDirectories: [],
    };
    const resolve = vi.fn(() =>
      Promise.resolve({ ...selection, check: () => undefined }),
    );
    const { request } = await setup(undefined, undefined, undefined, true, {
      draft: true,
      resolve,
    });
    const draft = (dir: string): RequestInit => ({
      headers: {
        ...headers,
        [FILE_DRAFT_HEADER]: encodeURIComponent(
          JSON.stringify({ ...selection, workspaceDirectory: dir }),
        ),
      },
    });
    await fs.writeFile(path.join(home, "draft.txt"), "local");
    const base = "/v1/sessions/draft/files";
    const res = await request(base + "/scope?" + chatBinding, draft(home));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      sessionId: "draft",
      sessionRootPath: "",
      workspaceDirectory: home,
    });
    const bound =
      chatBinding +
      "&fileGeneration=" +
      String(res.headers.get(FILE_GENERATION_HEADER));
    const route = base + "/content?" + bound + "&root=workspace&path=draft.txt";
    expect(await (await request(route, draft(home))).json()).toMatchObject({
      text: "local",
    });
    expect((await request(route, draft("/another"))).status).toBe(409);
    expect(
      (await request(base + "?" + bound + "&root=session", draft(home))).status,
    ).toBe(403);
    expect((await request(route)).status).toBe(409);
    await expect(fs.stat(path.join(home, "sessions"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it("SSH scope is passive and cannot open, watch or read even an existing local file", async () => {
    const resolve = vi.fn(() =>
      Promise.resolve({
        workspaceDirectory: remote.directories[0].path,
        additionalWorkspaceDirectories: [],
        remoteWorkspace: remote,
        check: () => undefined,
      }),
    );
    const { request } = await setup(undefined, undefined, undefined, true, {
      remote,
      resolve,
    });
    const acquire = vi
      .spyOn(Ssh.connections, "acquire")
      .mockRejectedValue(new Ssh.SshLoginError("login", "PASSWORD_REQUIRED"));
    await put("local.txt", "must not leave this host");
    const base = "/v1/sessions/root/files";
    const scope = await (await request(base + "/scope?" + chatBinding)).json();
    expect(scope).toMatchObject({
      remote: true,
      workspaceDirectory: "/srv/project",
      sessionRootPath: "",
    });
    expect(JSON.stringify(scope)).not.toContain("test-key");
    expect(
      (await request(hostContentRoute(path.join(scratch, "local.txt")))).status,
    ).toBe(403);
    expect(
      (
        await request(
          base + "/open?" + binding,
          hostOpen(path.join(scratch, "local.txt")),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await request(base + "/watch?" + binding, {
          method: "PUT",
          body: JSON.stringify({ revision: 1, watches: [] }),
        })
      ).status,
    ).toBe(403);
    expect(acquire).not.toHaveBeenCalled();
    const failure = await request(contentRoute("local.txt"));
    expect(failure.status).toBe(400);
    expect(await failure.json()).toMatchObject({
      error: { code: "PASSWORD_REQUIRED" },
    });
    expect(acquire).toHaveBeenCalledWith(
      remote.target,
      expect.any(AbortSignal),
      expect.any(Function),
    );
  });

  it("routes remote drafts only through the current page selection", async () => {
    const check = vi.fn();
    const resolve = vi.fn(() =>
      Promise.resolve({
        workspaceDirectory: remote.directories[0].path,
        additionalWorkspaceDirectories: [],
        remoteWorkspace: remote,
        check,
      }),
    );
    const { request } = await setup(undefined, undefined, undefined, true, {
      draft: true,
      resolve,
    });
    const draft = {
      workspaceDirectory: null,
      additionalWorkspaceDirectories: [],
      ssh: { draftId: "d", selections: ["s"] },
    };
    const init = {
      headers: {
        ...headers,
        [FILE_DRAFT_HEADER]: encodeURIComponent(JSON.stringify(draft)),
      },
    };
    const scope = await request(
      "/v1/sessions/draft/files/scope?" + chatBinding,
      init,
    );
    expect(scope.status).toBe(200);
    expect(resolve).toHaveBeenCalledWith(expect.anything(), draft);
    const query =
      chatBinding +
      "&fileGeneration=" +
      String(scope.headers.get(FILE_GENERATION_HEADER));
    const acquire = vi
      .spyOn(Ssh.connections, "acquire")
      .mockRejectedValue(new Error("Unexpected login"));
    expect(
      (
        await request(
          "/v1/sessions/draft/files?" + query + "&root=session",
          init,
        )
      ).status,
    ).toBe(403);
    expect(acquire).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalled();
  });
});

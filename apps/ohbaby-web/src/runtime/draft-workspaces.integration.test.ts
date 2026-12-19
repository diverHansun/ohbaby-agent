import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT, fakeDaemon, session } from "./fake-daemon.test-support.js";
import { createOhbabyWebRuntime, type OhbabyWebRuntime } from "./index.js";

const runtimes: OhbabyWebRuntime[] = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
});

const SKILLS = {
  version: "1",
  commands: [
    {
      id: "skill.review",
      action: "executeCommand",
      argumentMode: "raw",
      acceptsArguments: true,
      category: "skill",
      description: "Review",
      executionKind: "command",
      path: ["review"],
      source: "skill",
      surfaces: ["tui"],
    },
  ],
};

async function live(runtime: OhbabyWebRuntime): Promise<void> {
  await vi.waitFor(() => {
    const { connectionState, permissionSync } = runtime.store.getSnapshot();
    expect(connectionState).toBe("live");
    expect(permissionSync.binding).toBeTruthy();
  });
}

async function start(): Promise<{
  readonly runtime: OhbabyWebRuntime;
  readonly daemon: ReturnType<typeof fakeDaemon>;
  readonly commands: unknown[];
  readonly imagePrompts: unknown[];
  /** Holds the next client registration until it is allowed or refused. */
  readonly holdRegistration: () => (allowed: boolean) => void;
}> {
  const daemon = fakeDaemon([session("A", "/a", "/a")]);
  const commands: unknown[] = [];
  const imagePrompts: unknown[] = [];
  let registration: Promise<boolean> | undefined;
  const holdRegistration = (): ((allowed: boolean) => void) => {
    let settle!: (allowed: boolean) => void;
    registration = new Promise((resolve) => {
      settle = resolve;
    });
    return settle;
  };
  const runtime = createOhbabyWebRuntime(
    { baseUrl: "http://daemon.test", clientId: "web", token: "token" },
    {
      fetch: async (input, init = {}) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
        );
        const body: unknown =
          typeof init.body === "string" ? JSON.parse(init.body) : undefined;
        if (pathname === "/v1/clients" && registration) {
          const held = registration;
          registration = undefined;
          if (!(await held))
            return Response.json(
              { ok: false, error: { message: "refused" } },
              { status: 500 },
            );
        }
        if (pathname === "/v1/scopes/open")
          return Response.json({ ok: true, scope: body });
        if (pathname === "/v1/prompts/images") {
          imagePrompts.push(body);
          return Response.json(
            { ok: false, error: { message: "refused" } },
            { status: 400 },
          );
        }
        if (pathname !== "/v1/commands") return daemon.fetch(input, init);
        if (init.method !== "POST")
          return Response.json({ ok: true, catalog: SKILLS });
        commands.push(body);
        return Response.json({
          ok: true,
          clientInvocationId: (body as { clientInvocationId: string })
            .clientInvocationId,
          commandRunId: "run",
          outputCount: 0,
          eventCount: 0,
          status: "failed",
          error: { code: "X", message: "refused", recoverable: true },
        });
      },
    },
  );
  runtimes.push(runtime);
  await runtime.ready;
  await live(runtime);
  return { runtime, daemon, commands, imagePrompts, holdRegistration };
}

const A_AND_B = {
  workspaceDirectory: "/a",
  additionalWorkspaceDirectories: ["/b"],
};

it("creates a session with the draft's whole selection: text, images and Skill", async () => {
  const { runtime, daemon, commands, imagePrompts } = await start();
  await runtime.openDraft("/a");
  await live(runtime);
  await runtime.saveDraftWorkspaces(A_AND_B);

  await runtime.executeSlashCommand({ text: "/review now" });
  expect(commands).toEqual([
    expect.objectContaining({ initialWorkspaces: A_AND_B }),
  ]);
  await runtime.openDraft("/a");
  await live(runtime);
  await runtime.saveDraftWorkspaces(A_AND_B);
  await runtime.submitPrompt("first").catch(() => undefined);
  expect(
    daemon.requests.find((request) => request.path === "/v1/prompts")?.body,
  ).toMatchObject({ initialWorkspaces: A_AND_B });

  await runtime.openDraft("/a");
  await live(runtime);
  await runtime.saveDraftWorkspaces(A_AND_B);
  await runtime
    .submitPrompt("look", {
      images: [{ name: "a.png", mimeType: "image/png", data: "AA==" }],
    })
    .catch(() => undefined);
  expect(imagePrompts).toEqual([
    expect.objectContaining({ initialWorkspaces: A_AND_B }),
  ]);
});

it("says No workspace outright, and never sends folders to an existing chat", async () => {
  const { runtime, daemon } = await start();
  const { sessionId } = await runtime.submitPrompt("first");
  const bodies = (): unknown[] =>
    daemon.requests
      .filter((request) => request.path === "/v1/prompts")
      .map((request) => request.body);
  expect(bodies()[0]).toMatchObject({
    initialWorkspaces: {
      workspaceDirectory: null,
      additionalWorkspaceDirectories: [],
    },
  });
  await vi.waitFor(() => {
    expect(runtime.store.getSnapshot().sessionSync.status).toBe("ready");
  });
  await runtime.submitPrompt("second", { sessionId });
  expect(bodies()[1]).not.toHaveProperty("initialWorkspaces");
});

it("leaves ordinary new chats unbound even with recent workspaces", async () => {
  const { runtime } = await start();
  const unbound = {
    workspaceDirectory: null,
    additionalWorkspaceDirectories: [],
  };
  expect(runtime.draft.getSnapshot()).toMatchObject(unbound);
  await runtime.saveDraftWorkspaces(A_AND_B);
  await runtime.openDraft();
  expect(runtime.draft.getSnapshot()).toMatchObject(unbound);
  expect(runtime.getWorkspaceSnapshot().selectedDirectory).toBe(DEFAULT);
});

it("edits additional folders in place and starts every new chat afresh", async () => {
  const { runtime, daemon } = await start();
  await runtime.openDraft("/a");
  const connections = (): number =>
    daemon.requests.filter((request) => request.path === "/v1/clients").length;
  const before = connections();
  await runtime.saveDraftWorkspaces(A_AND_B);
  expect(connections()).toBe(before);
  expect(runtime.draft.getSnapshot()).toMatchObject(A_AND_B);
  const release = runtime.draft.hold();
  await runtime.openDraft("/a");
  expect(runtime.draft.getSnapshot()).toEqual({
    workspaceDirectory: "/a",
    additionalWorkspaceDirectories: [],
    locked: false,
  });
  release();
});

it("connects a new primary first and restores the whole selection when it fails", async () => {
  const { runtime, daemon } = await start();
  await runtime.openDraft("/a");
  await runtime.saveDraftWorkspaces(A_AND_B);
  const swapped = {
    workspaceDirectory: "/b",
    additionalWorkspaceDirectories: ["/a"],
  };
  daemon.unavailable.add("/b");
  await expect(runtime.saveDraftWorkspaces(swapped)).rejects.toThrow();
  expect(runtime.draft.getSnapshot()).toMatchObject(A_AND_B);
  expect(runtime.getWorkspaceSnapshot().selectedDirectory).toBe("/a");

  daemon.unavailable.delete("/b");
  await runtime.saveDraftWorkspaces(swapped);
  expect(runtime.getWorkspaceSnapshot().selectedDirectory).toBe("/b");
  await runtime.hideWorkspace("/b");
  expect(runtime.draft.getSnapshot()).toMatchObject({
    workspaceDirectory: null,
    additionalWorkspaceDirectories: [],
  });
  expect(runtime.getWorkspaceSnapshot().selectedDirectory).toBe(DEFAULT);
});

it("knows the open chat while its client is replaced, and a draft as none", async () => {
  const { runtime, daemon } = await start();
  expect(runtime.openSessionId()).toBeNull();
  await runtime.openSession("A", "/a");
  expect(runtime.openSessionId()).toBe("A");
  const seen = new Set<string | null>();
  const stop = runtime.store.subscribe(() => {
    seen.add(runtime.openSessionId());
  });
  // Another page moved the chat to /b: this page follows it there.
  daemon.sessions.set("A", session("A", "/b", "/b"));
  await runtime.refreshCatalog();
  await vi.waitFor(() => {
    expect(runtime.getWorkspaceSnapshot().selectedDirectory).toBe("/b");
    expect(
      runtime.store.getSnapshot().permissionSync.binding?.rootSessionId,
    ).toBe("A");
  });
  stop();
  expect([...seen]).toEqual(["A"]);
});

it.each([true, false])(
  "reads a new client's model only once it is registered (allowed: %s)",
  async (allowed) => {
    const { runtime, daemon, holdRegistration } = await start();
    const modelReads = (): number =>
      daemon.requests.filter((request) => request.path === "/v1/model").length;
    const before = modelReads();
    // What mounts with a client reads its model as soon as it is shown.
    const reads: Promise<unknown>[] = [];
    const shown = runtime.client;
    const stop = runtime.subscribeWorkspaces(() => {
      const { client } = runtime;
      if (!client || client === shown || reads.length > 0) return;
      reads.push(
        client.getCurrentModel().catch(() => "gone"),
        client.getCurrentModel({ sessionId: "A" }).catch(() => "gone"),
      );
    });
    const settle = holdRegistration();
    const opening = runtime.openDraft("/a").then(
      () => "open",
      (error: unknown) => (error as Error).message,
    );
    await vi.waitFor(() => {
      expect(reads).toHaveLength(2);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(modelReads()).toBe(before);
    settle(allowed);
    expect(await opening).toBe(allowed ? "open" : "refused");
    expect(await Promise.all(reads)).toEqual(
      allowed ? [null, null] : ["gone", "gone"],
    );
    stop();
  },
);

it("says whether this connection still serves a chat after its primary changed", async () => {
  const { runtime, daemon } = await start();
  // It ran in /a and goes to /b next; this page opened it at /b.
  daemon.sessions.set("A", {
    ...session("A", "/b", "/a"),
    pendingWorkingDirectory: "/b",
  });
  await runtime.refreshCatalog();
  await runtime.openSession("A", "/b");
  expect(await runtime.sessionFiles.owner("A")).toMatchObject({
    here: true,
    workspaceDirectory: "/b",
  });
  // Cleared before that turn ran: the chat is back at /a.
  daemon.sessions.set("A", session("A", null, "/a"));
  expect(await runtime.sessionFiles.owner("A")).toEqual({
    here: false,
    workspaceDirectory: null,
    additionalWorkspaceDirectories: [],
  });
  await runtime.refreshCatalog();
  await vi.waitFor(() => {
    expect(runtime.getWorkspaceSnapshot().selectedDirectory).toBe("/a");
  });
  expect((await runtime.sessionFiles.owner("A")).here).toBe(true);
});

it("follows a chat to the same directory again after it had come back", async () => {
  const { runtime, daemon } = await start();
  const at = async (directory: string): Promise<void> => {
    await vi.waitFor(() => {
      expect(runtime.getWorkspaceSnapshot().selectedDirectory).toBe(directory);
      expect(runtime.openSessionId()).toBe("A");
      expect(
        runtime.store.getSnapshot().permissionSync.binding?.rootSessionId,
      ).toBe("A");
    });
  };
  await runtime.openSession("A", "/a");
  daemon.sessions.set("A", session("A", "/b", "/b"));
  await runtime.refreshCatalog();
  await at("/b");
  // The user reopens it at /a after it moved back.
  await runtime.openDraft("/a");
  daemon.sessions.set("A", session("A", "/a", "/a"));
  await runtime.refreshCatalog();
  await runtime.openSession("A", "/a");
  await at("/a");
  await runtime.refreshCatalog();
  daemon.sessions.set("A", session("A", "/b", "/b"));
  await runtime.refreshCatalog();
  await at("/b");
});

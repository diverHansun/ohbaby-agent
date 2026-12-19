import { afterEach, expect, it, vi } from "vitest";
import { fakeDaemon, session } from "./fake-daemon.test-support.js";
import { createOhbabyWebRuntime, type OhbabyWebRuntime } from "./index.js";

const runtimes: OhbabyWebRuntime[] = [];
function start(fetch: typeof globalThis.fetch): OhbabyWebRuntime {
  const runtime = createOhbabyWebRuntime(
    { baseUrl: "http://127.0.0.1:4096", clientId: "web", token: "token" },
    { fetch },
  );
  runtimes.push(runtime);
  return runtime;
}
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
});

it.each([false, true])(
  "moves a chat without replacing its idle/running connection (%s)",
  async (running) => {
    const daemon = fakeDaemon([session("chat", "/a", "/a")]);
    if (running) daemon.running.add("chat");
    const runtime = start(daemon.fetch);
    await runtime.ready;
    await runtime.openSession("chat");
    await vi.waitFor(() => {
      expect(runtime.store.getSnapshot().sessionSync.status).toBe("ready");
    });
    const client = runtime.client;
    const binding = runtime.store.getSnapshot().permissionSync.binding;
    const aborted = [...daemon.abortedStreams];
    await runtime.moveSession("chat", "/b");
    expect(runtime.catalog.getSnapshot().sessions[0]?.workspaceDirectory).toBe(
      "/b",
    );
    expect(runtime.client).toBe(client);
    expect(runtime.store.getSnapshot().permissionSync.binding).toEqual(binding);
    expect(daemon.abortedStreams).toEqual(aborted);
    expect(
      daemon.requests.find((request) => request.path.endsWith("/workspace"))
        ?.directory,
    ).toBeUndefined();
    if (!running) {
      await runtime.submitPrompt("next", { sessionId: "chat" });
      expect(runtime.getWorkspaceSnapshot().selectedDirectory).toBe("/b");
    }
  },
);

it("waits for a successful move and retains the working directory on removal", async () => {
  const daemon = fakeDaemon([session("chat", "/a", "/a")]);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = start(async (input, init) => {
    if (new URL(new Request(input, init).url).pathname.endsWith("/workspace"))
      await hold;
    return daemon.fetch(input, init);
  });
  await runtime.ready;
  daemon.failing.add("/v1/sessions/chat/workspace");
  const failed = runtime.moveSession("chat", "/b");
  expect(runtime.catalog.getSnapshot().sessions[0]?.workspaceDirectory).toBe(
    "/a",
  );
  release();
  await expect(failed).rejects.toThrow("unavailable");
  expect(runtime.catalog.getSnapshot().sessions[0]?.workspaceDirectory).toBe(
    "/a",
  );
  daemon.failing.clear();
  await runtime.moveSession("chat", null);
  expect(runtime.catalog.getSnapshot().sessions[0]).toMatchObject({
    workspaceDirectory: null,
    workingDirectory: "/a",
  });
});

it("hides cached rows after confirmation even when refresh fails, preserving the live chat", async () => {
  const daemon = fakeDaemon([session("chat", "/a", "/a")]);
  const runtime = start(daemon.fetch);
  await runtime.ready;
  await runtime.openSession("chat");
  const client = runtime.client;
  const aborted = [...daemon.abortedStreams];
  daemon.failing.add("/v1/scopes/hide");
  await expect(runtime.hideWorkspace("/a")).rejects.toThrow();
  expect(runtime.catalog.getSnapshot().sessions).toHaveLength(1);
  daemon.failing.delete("/v1/scopes/hide");
  daemon.failing.add("/v1/sessions");
  daemon.failing.add("/v1/scopes");
  await runtime.hideWorkspace("/a");
  expect(
    runtime.catalog
      .getSnapshot()
      .workspaces.some((workspace) => workspace.directory === "/a"),
  ).toBe(false);
  expect(runtime.catalog.getSnapshot().sessions).toHaveLength(0);
  expect(runtime.client).toBe(client);
  expect(daemon.abortedStreams).toEqual(aborted);
  expect(
    (await runtime.searchSessions({ query: "chat" })).results[0]?.session.id,
  ).toBe("chat");
});

it("forwards search pagination and cancellation through the directory-independent client", async () => {
  const daemon = fakeDaemon([session("old", "/a", "/a")]);
  let signal: AbortSignal | null | undefined;
  let searchUrl: URL | undefined;
  const runtime = start(async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === "/v1/sessions/search") {
      signal = init?.signal;
      searchUrl = new URL(request.url);
    }
    return daemon.fetch(input, init);
  });
  await runtime.ready;
  const controller = new AbortController();
  const page = await runtime.searchSessions({
    query: "old",
    cursor: "cursor",
    limit: 5,
    signal: controller.signal,
  });
  expect(page.results[0]?.session.id).toBe("old");
  expect(signal).toBe(controller.signal);
  expect(searchUrl?.searchParams.get("cursor")).toBe("cursor");
  expect(searchUrl?.searchParams.get("limit")).toBe("5");
  expect(daemon.requests.at(-1)?.directory).toBeUndefined();
});

it("archives another chat in the current directory through an isolated client", async () => {
  const daemon = fakeDaemon([
    session("open", "/a", "/a"),
    session("other", "/a", "/a"),
  ]);
  const runtime = start(daemon.fetch);
  await runtime.ready;
  await runtime.openSession("open");
  await vi.waitFor(() => {
    expect(runtime.store.getSnapshot().sessionSync.status).toBe("ready");
  });
  const client = runtime.client;
  const currentClientId = daemon.requests.find(
    (request) => request.path === "/v1/events" && request.directory === "/a",
  )?.clientId;
  const binding = runtime.store.getSnapshot().permissionSync.binding;
  const aborted = [...daemon.abortedStreams];
  await runtime.archiveSession("other");
  expect(runtime.client).toBe(client);
  expect(runtime.store.getSnapshot().permissionSync.binding).toEqual(binding);
  expect(daemon.abortedStreams).toEqual(aborted);
  expect(
    daemon.requests.find((request) => request.path.endsWith("/other/archive"))
      ?.clientId,
  ).not.toBe(currentClientId);
});

it.each(["hide", "archive"] as const)(
  "does not append a Show more page read before a confirmed %s when refresh fails",
  async (operation) => {
    const daemon = fakeDaemon(
      Array.from({ length: 101 }, (_, index) =>
        session(`chat-${String(index)}`, "/a", "/a"),
      ),
    );
    const runtime = start(daemon.fetch);
    await runtime.ready;
    expect(runtime.catalog.getSnapshot().nextCursor).toBe("100");
    let release!: () => void;
    daemon.holdNextList = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loading = runtime.loadMoreSessions(() => false);
    await vi.waitFor(() => {
      expect(daemon.holdNextList).toBeNull();
    });
    const changing =
      operation === "hide"
        ? runtime.hideWorkspace("/a")
        : runtime.archiveSession("chat-100");
    await vi.waitFor(() => {
      if (operation === "hide")
        expect(runtime.catalog.getSnapshot().sessions).toHaveLength(0);
      else expect(daemon.sessions.get("chat-100")?.archived).toBe(true);
    });
    daemon.failing.add("/v1/sessions");
    release();
    await Promise.all([loading, changing]);
    await runtime.refreshCatalog();
    expect(
      runtime.catalog
        .getSnapshot()
        .sessions.some((row) => row.id === "chat-100"),
    ).toBe(false);
    expect(runtime.catalog.getSnapshot().nextCursor).toBe("100");
    expect(runtime.catalog.getSnapshot().loadingMore).toBe(false);
  },
);

it("lists, restores and deletes archived chats through the global routes", async () => {
  const daemon = fakeDaemon([
    session("kept", "/a", "/a"),
    session("restored", "/a", "/a"),
    session("deleted", null, "/default"),
  ]);
  const runtime = start(daemon.fetch);
  await runtime.ready;
  await runtime.archiveSession("restored", "/a");
  await runtime.archiveSession("deleted", "/default");
  const ids = (): string[] =>
    runtime.catalog.getSnapshot().sessions.map((row) => row.id);
  expect(ids()).toEqual(["kept"]);

  const page = await runtime.listArchivedSessions();
  expect(page.sessions.map((row) => [row.id, row.status])).toEqual(
    expect.arrayContaining([
      ["restored", "archived"],
      ["deleted", "archived"],
    ]),
  );
  expect(
    daemon.requests.find(
      (request) => request.path === "/v1/sessions" && request.method === "GET",
    )?.directory,
  ).toBeUndefined();

  await runtime.unarchiveSession("restored");
  expect(ids()).toContain("restored");
  await runtime.deleteSession("deleted");
  expect(daemon.sessions.has("deleted")).toBe(false);
  expect((await runtime.listArchivedSessions()).sessions).toEqual([]);
  // Only archived chats can be deleted; the server says so.
  await expect(runtime.deleteSession("kept")).rejects.toMatchObject({
    code: "SESSION_NOT_ARCHIVED",
    status: 409,
  });
});

it("explains a refused archive of a running chat and puts the row back", async () => {
  const daemon = fakeDaemon([session("busy", "/a", "/a")]);
  daemon.running.add("busy");
  const runtime = start(daemon.fetch);
  await runtime.ready;
  await expect(runtime.archiveSession("busy", "/a")).rejects.toThrow(
    "Stop the chat before archiving.",
  );
  expect(runtime.catalog.getSnapshot().sessions.map((row) => row.id)).toEqual([
    "busy",
  ]);
});

it("renames a chat in place through its directory and puts the old title back on failure", async () => {
  const daemon = fakeDaemon([
    session("first", "/a", "/a", "2026-10-02T00:00:00.000Z"),
    session("second", "/b", "/b"),
  ]);
  const runtime = start(daemon.fetch);
  await runtime.ready;
  const rows = (): [string, string][] =>
    runtime.catalog.getSnapshot().sessions.map((row) => [row.id, row.title]);
  const before = rows();

  await runtime.renameSession("second", "Renamed", "/b");
  expect(rows()).toEqual(
    before.map(([id, title]) => [id, id === "second" ? "Renamed" : title]),
  );
  expect(daemon.sessions.get("second")?.title).toBe("Renamed");
  expect(
    daemon.requests.find((request) => request.path.endsWith("/title")),
  ).toMatchObject({
    method: "PATCH",
    directory: "/b",
    body: { title: "Renamed" },
  });

  daemon.failing.add("/v1/sessions/first/title");
  await expect(runtime.renameSession("first", "Refused", "/a")).rejects.toThrow(
    "unavailable",
  );
  expect(rows()).toEqual(
    before.map(([id, title]) => [id, id === "second" ? "Renamed" : title]),
  );
});

it("keeps the new title of the open chat while the live index still has the old one", async () => {
  const daemon = fakeDaemon([session("open", "/a", "/a")]);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = start(async (input, init) => {
    if (new URL(new Request(input, init).url).pathname.endsWith("/title"))
      await hold;
    return daemon.fetch(input, init);
  });
  await runtime.ready;
  await runtime.openSession("open");
  await vi.waitFor(() => {
    expect(runtime.store.getSnapshot().sessionSync.status).toBe("ready");
  });
  const title = (): string | undefined =>
    runtime.catalog.getSnapshot().sessions[0]?.title;
  const indexReads = (): number =>
    daemon.requests.filter((request) => request.path === "/v1/sessions/index")
      .length;

  const renaming = runtime.renameSession("open", "Renamed", "/a");
  expect(title()).toBe("Renamed");
  const reads = indexReads();
  daemon.emit("/a", { type: "session.index.invalidated" });
  await vi.waitFor(() => {
    expect(indexReads()).toBeGreaterThan(reads);
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(title()).toBe("Renamed");

  release();
  await renaming;
  expect(title()).toBe("Renamed");
  // The open chat goes through its own connection, not a scoped client.
  expect(
    daemon.requests.find((request) => request.path.endsWith("/title"))
      ?.clientId,
  ).toBe(
    daemon.requests.find(
      (request) => request.path === "/v1/events" && request.directory === "/a",
    )?.clientId,
  );
});

it.each([
  [true, true, "Second"],
  [false, true, "Second"],
  [true, false, "First"],
  [false, false, "chat"],
] as const)(
  "keeps rapid renames in edit order (first succeeds=%s, second succeeds=%s, final=%s)",
  async (firstSucceeds, secondSucceeds, expected) => {
    const daemon = fakeDaemon([session("chat", "/a", "/a")]);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = vi.fn();
    const runtime = start(async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname.endsWith("/title")) {
        const { title } = (await request.clone().json()) as { title: string };
        if (title === "First") {
          started();
          await hold;
          if (!firstSucceeds) throw new Error("First refused");
        } else if (!secondSucceeds) throw new Error("Second refused");
      }
      return daemon.fetch(input, init);
    });
    await runtime.ready;
    const first = runtime.renameSession("chat", "First");
    await vi.waitFor(() => {
      expect(started).toHaveBeenCalledOnce();
    });
    const second = runtime.renameSession("chat", "Second");
    expect(runtime.catalog.getSnapshot().sessions[0]?.title).toBe("Second");
    const settled = Promise.allSettled([first, second]);
    // Let the newer request reach the daemon if the writes were sent in parallel.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    release();
    const outcomes = await settled;
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      firstSucceeds ? "fulfilled" : "rejected",
      secondSucceeds ? "fulfilled" : "rejected",
    ]);
    expect(daemon.sessions.get("chat")?.title).toBe(expected);
    expect(runtime.catalog.getSnapshot().sessions[0]?.title).toBe(expected);
  },
);

it("deletes another chat through the global route and leaves the open one alone", async () => {
  const daemon = fakeDaemon([
    session("open", "/a", "/a"),
    session("other", "/b", "/b"),
  ]);
  const runtime = start(daemon.fetch);
  await runtime.ready;
  await runtime.openSession("open");
  await vi.waitFor(() => {
    expect(runtime.store.getSnapshot().sessionSync.status).toBe("ready");
  });
  const client = runtime.client;
  const binding = runtime.store.getSnapshot().permissionSync.binding;
  await runtime.deleteActiveSession("other");
  expect(daemon.sessions.has("other")).toBe(false);
  expect(runtime.catalog.getSnapshot().sessions.map((row) => row.id)).toEqual([
    "open",
  ]);
  expect(runtime.client).toBe(client);
  expect(runtime.store.getSnapshot().permissionSync.binding).toEqual(binding);
  const writes = daemon.requests.filter((request) =>
    request.path.startsWith("/v1/sessions/other"),
  );
  expect(
    writes.map(({ method, path, directory }) => [method, path, directory]),
  ).toEqual([["DELETE", "/v1/sessions/other/active", undefined]]);
});

it("returns to New chat after deleting the open chat", async () => {
  const daemon = fakeDaemon([session("open", "/a", "/a")]);
  const runtime = start(daemon.fetch);
  await runtime.ready;
  await runtime.openSession("open");
  await vi.waitFor(() => {
    expect(runtime.store.getSnapshot().sessionSync.status).toBe("ready");
  });
  await runtime.deleteActiveSession("open");
  expect(runtime.openSessionId()).toBeNull();
  expect(runtime.draft.getSnapshot().workspaceDirectory).toBeNull();
  expect(runtime.catalog.getSnapshot().sessions).toEqual([]);
});

it("keeps the open chat and its row when the server refuses a delete", async () => {
  const daemon = fakeDaemon([session("busy", "/a", "/a")]);
  const runtime = start(daemon.fetch);
  await runtime.ready;
  await runtime.openSession("busy");
  await vi.waitFor(() => {
    expect(runtime.store.getSnapshot().sessionSync.status).toBe("ready");
  });
  daemon.running.add("busy");
  await expect(runtime.deleteActiveSession("busy")).rejects.toThrow(
    "Stop the chat and its running tasks before deleting.",
  );
  daemon.running.clear();
  daemon.failing.add("/v1/sessions/busy/active");
  await expect(runtime.deleteActiveSession("busy")).rejects.toThrow(
    "unavailable",
  );
  expect(runtime.openSessionId()).toBe("busy");
  expect(runtime.catalog.getSnapshot().sessions.map((row) => row.id)).toEqual([
    "busy",
  ]);
});

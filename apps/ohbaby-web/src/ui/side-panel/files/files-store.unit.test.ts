import type {
  DirectoryListing,
  FileRoot,
  FilesSseEvent,
  UiBackendClient,
  UiSessionFileScope,
  WatchSyncResult,
} from "ohbaby-sdk";
import { describe, expect, it, vi } from "vitest";
import type {
  FilePreviewContent,
  FileRequest,
  SessionFilesApi,
} from "../../../api/daemon/session-files.js";
import { FilesStore } from "./files-store.js";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function daemonError(status: number, code: string): Error {
  return Object.assign(new Error(code), { status, code });
}

function listing(
  root: FileRoot,
  dir: string,
  names: readonly string[],
  fileGeneration = "g1",
): DirectoryListing {
  return {
    root,
    dir,
    workspaceBound: true,
    fileGeneration,
    rootLabel: "repo",
    rootPath: "/repo",
    truncated: false,
    entries: names.map((name) => ({
      name,
      path: dir === "" ? name : `${dir}/${name}`,
      kind: name.includes(".") ? "file" : "directory",
      size: 1,
      modifiedAt: 0,
    })),
  };
}

/** A fake daemon whose every call waits until the test answers it. */
function setup(remote = false) {
  const scopes: Deferred<UiSessionFileScope>[] = [];
  const lists: { request: FileRequest; answer: Deferred<DirectoryListing> }[] =
    [];
  const reads: {
    request: FileRequest;
    answer: Deferred<FilePreviewContent>;
  }[] = [];
  const watches: {
    input: Parameters<SessionFilesApi["watch"]>[0];
    answer: Deferred<WatchSyncResult>;
  }[] = [];
  const owner = vi.fn<SessionFilesApi["owner"]>(() =>
    Promise.resolve({
      here: true,
      workspaceDirectory: null,
      additionalWorkspaceDirectories: [],
    }),
  );
  let fileHandler: ((event: FilesSseEvent) => void) | undefined;
  const api: SessionFilesApi = {
    owner,
    scope: () => {
      const answer = deferred<UiSessionFileScope>();
      scopes.push(answer);
      return answer.promise;
    },
    list: (request) => {
      const answer = deferred<DirectoryListing>();
      lists.push({ request, answer });
      return answer.promise;
    },
    read: (request) => {
      const answer = deferred<FilePreviewContent>();
      reads.push({ request, answer });
      return answer.promise;
    },
    download: vi.fn(),
    watch: (input) => {
      const answer = deferred<WatchSyncResult>();
      watches.push({ input, answer });
      return answer.promise;
    },
    open: vi.fn(),
    openTargets: vi.fn(),
    subscribe: (handler) => {
      fileHandler = handler;
      return () => {
        fileHandler = undefined;
      };
    },
  };
  let emit: Parameters<UiBackendClient["subscribeEvents"]>[0] | undefined;
  const client = {
    subscribeEvents: (listener: typeof emit) => {
      emit = listener;
      return (): void => undefined;
    },
  } as unknown as UiBackendClient;
  const store = new FilesStore(api, client, "root-1", remote);
  const scope = (
    fileGeneration: string,
    workspaceDirectory: string | null,
  ): UiSessionFileScope =>
    ({
      ok: true,
      sessionId: "root-1",
      fileGeneration,
      workspaceDirectory,
    }) as unknown as UiSessionFileScope;
  return {
    store,
    owner,
    scopes,
    lists,
    reads,
    watches,
    scope,
    interrupt: (runId: string): void => {
      emit?.({ type: "run.interrupted", sessionId: "root-1", runId });
    },
    send: (event: FilesSseEvent): void => {
      fileHandler?.(event);
    },
  };
}

const flush = (): Promise<unknown> =>
  new Promise((resolve) => setTimeout(resolve, 0));

describe("FilesStore", () => {
  it("reads under the scope's generation and caches the listing", async () => {
    const t = setup();
    t.scopes[0]?.resolve(t.scope("g1", "/repo"));
    await flush();
    expect(t.store.scope).toMatchObject({
      status: "ready",
      fileGeneration: "g1",
    });
    t.store.loadDirectory("workspace", "");
    expect(t.lists[0]?.request).toMatchObject({
      rootSessionId: "root-1",
      fileGeneration: "g1",
      root: "workspace",
      path: "",
    });
    t.lists[0]?.answer.resolve(listing("workspace", "", ["src", "a.ts"]));
    await flush();
    expect(t.store.directory("workspace", "")?.listing?.entries).toHaveLength(
      2,
    );
  });

  it("drops a late answer from the old generation after a move", async () => {
    const t = setup();
    const reset = vi.fn();
    t.store.onReset(reset);
    t.scopes[0]?.resolve(t.scope("g1", "/a"));
    await flush();
    t.store.loadDirectory("workspace", "");
    t.send({
      type: "files.scope-changed",
      sessionId: "root-1",
      fileGeneration: "g2",
      workspaceDirectory: "/b",
      timestamp: 0,
    });
    await flush();
    t.scopes[1]?.resolve(t.scope("g2", "/b"));
    await flush();
    expect(reset).toHaveBeenCalledOnce();
    t.lists[0]?.answer.resolve(listing("workspace", "", ["old.ts"], "g1"));
    await flush();
    expect(t.store.directory("workspace", "")).toBeUndefined();
  });

  describe("when another page changes the folders", () => {
    async function opened(): Promise<ReturnType<typeof setup>> {
      const t = setup();
      t.scopes[0]?.resolve({
        ...t.scope("g1", "/b"),
        additionalWorkspaceDirectories: ["/a"],
      });
      await flush();
      t.store.setWatches([{ root: "workspace", dir: "" }]);
      t.store.loadDirectory("workspace", "");
      t.lists[0]?.answer.resolve(listing("workspace", "", ["x.ts"]));
      await flush();
      return t;
    }
    const changed = (
      workspaceDirectory: string | null,
      fileGeneration = "g2",
    ): FilesSseEvent => ({
      type: "files.scope-changed",
      sessionId: "root-1",
      fileGeneration,
      workspaceDirectory,
      timestamp: 0,
    });

    it("asks nothing more of an instance the chat left, and drops its folders", async () => {
      const t = await opened();
      const reset = vi.fn();
      t.store.onReset(reset);
      t.owner.mockResolvedValue({
        here: false,
        workspaceDirectory: null,
        additionalWorkspaceDirectories: [],
      });
      const sent = [t.lists.length, t.reads.length, t.watches.length];
      t.send(changed(null));
      await flush();
      expect(t.owner).toHaveBeenCalledOnce();
      expect(reset).toHaveBeenCalledWith(new Set(["/b", "/a"]), "/b");
      expect(t.store.directory("workspace", "", "/b")).toBeUndefined();
      t.store.setWatches([{ root: "session", dir: "" }]);
      t.store.loadDirectory("session", "");
      t.store.loadPreview("session", "a.md");
      t.store.refreshVisible();
      await flush();
      expect([t.lists.length, t.reads.length, t.watches.length]).toEqual(sent);
      expect(t.scopes).toHaveLength(1);
    });

    it("reads the scope again here when the chat stayed", async () => {
      const t = await opened();
      t.send(changed(null));
      await flush();
      expect(t.scopes).toHaveLength(2);
      t.scopes[1]?.resolve(t.scope("g2", null));
      await flush();
      expect(t.store.scope).toMatchObject({
        status: "ready",
        fileGeneration: "g2",
        workspaceDirectory: null,
      });
    });

    it("reads the scope at once when only additional folders changed", async () => {
      const t = await opened();
      t.send(changed("/b"));
      expect(t.scopes).toHaveLength(2);
      expect(t.owner).not.toHaveBeenCalled();
    });

    it("still asks first when a second change overtakes the first", async () => {
      const t = await opened();
      t.owner.mockReturnValueOnce(new Promise(() => undefined));
      t.send(changed(null));
      // Back at the primary it knows, but the chat may have left for good.
      t.send(changed("/b", "g3"));
      expect(t.owner).toHaveBeenCalledTimes(2);
      expect(t.scopes).toHaveLength(1);
    });

    it("lets the scope read report when the owner cannot be asked", async () => {
      const t = await opened();
      t.owner.mockRejectedValue(new Error("offline"));
      t.send(changed(null));
      await flush();
      expect(t.scopes).toHaveLength(2);
    });
  });

  it("keeps two folders' same-named files apart and drops only a removed one", async () => {
    const t = setup();
    const removed: string[][] = [];
    t.store.onReset((folders) => removed.push([...folders]));
    t.scopes[0]?.resolve({
      ...t.scope("g1", "/a"),
      additionalWorkspaceDirectories: ["/b"],
    });
    await flush();
    t.store.retainPreviews([
      { root: "workspace", path: "index.ts", workspace: "/a" },
      { root: "workspace", path: "index.ts", workspace: "/b" },
    ]);
    const text = (body: string): FilePreviewContent => ({
      kind: "text",
      fileGeneration: "g1",
      path: "index.ts",
      size: 1,
      modifiedAt: 0,
      text: body,
    });
    for (const folder of ["/a", "/b"]) {
      t.store.loadDirectory("workspace", "", { workspace: folder });
      t.store.loadPreview("workspace", "index.ts", { workspace: folder });
    }
    expect(t.reads.map(({ request }) => request.workspace)).toEqual([
      "/a",
      "/b",
    ]);
    t.lists[0]?.answer.resolve(listing("workspace", "", ["index.ts"]));
    t.lists[1]?.answer.resolve(listing("workspace", "", ["index.ts"]));
    t.reads[0]?.answer.resolve(text("A"));
    await flush();
    // A change in B rereads only B.
    t.send({
      type: "files.changed",
      sessionId: "root-1",
      fileGeneration: "g1",
      root: "workspace",
      workspace: "/b",
      dir: "",
      timestamp: 0,
    });
    expect(t.lists.at(-1)?.request.workspace).toBe("/b");
    expect(t.reads.at(-1)?.request.workspace).toBe("/b");
    const late = t.reads.at(-1);

    t.send({
      type: "files.scope-changed",
      sessionId: "root-1",
      fileGeneration: "g2",
      workspaceDirectory: "/a",
      timestamp: 0,
    });
    const before = t.reads.length;
    t.scopes[1]?.resolve(t.scope("g2", "/a"));
    await flush();
    late?.answer.resolve(text("B"));
    await flush();
    expect(removed).toEqual([["/b"]]);
    expect(t.store.preview("workspace", "index.ts", "/b")).toBeUndefined();
    expect(t.store.directory("workspace", "", "/b")).toBeUndefined();
    // A stays on screen while it is read again under the new generation.
    expect(t.store.preview("workspace", "index.ts", "/a")?.content).toEqual(
      text("A"),
    );
    expect(t.reads.slice(before).map(({ request }) => request)).toMatchObject([
      { workspace: "/a", fileGeneration: "g2" },
    ]);
  });

  it("rereads the selection when a folder is no longer selected", async () => {
    const t = setup();
    t.scopes[0]?.resolve(t.scope("g1", "/a"));
    await flush();
    t.store.loadDirectory("workspace", "", { workspace: "/b" });
    t.lists[0]?.answer.reject(daemonError(409, "WORKSPACE_NOT_SELECTED"));
    await flush();
    expect(t.scopes).toHaveLength(2);
    expect(t.store.directory("workspace", "", "/b")?.error).toBeUndefined();
  });

  it("marks a lost project folder instead of retrying forever", async () => {
    const t = setup();
    t.scopes[0]?.resolve(t.scope("g1", "/repo"));
    await flush();
    t.store.loadDirectory("workspace", "");
    t.lists[0]?.answer.reject(daemonError(404, "FILE_NOT_FOUND"));
    await flush();
    expect(t.store.directory("workspace", "")?.error).toBe("missing-root");
  });

  it("walks up from a deleted preview and recovers when it comes back", async () => {
    const t = setup();
    t.scopes[0]?.resolve(t.scope("g1", "/repo"));
    await flush();
    t.store.retainPreviews([{ root: "workspace", path: "docs/a.md" }]);
    t.store.loadPreview("workspace", "docs/a.md");
    t.reads[0]?.answer.reject(daemonError(404, "FILE_NOT_FOUND"));
    await flush();
    expect(t.store.preview("workspace", "docs/a.md")?.error).toBe("gone");
    expect(t.lists[0]?.request).toMatchObject({
      root: "workspace",
      path: "docs",
    });
    t.lists[0]?.answer.resolve(listing("workspace", "docs", []));
    await flush();
    // The editor wrote the file again: the folder changes and the preview returns.
    t.send({
      type: "files.changed",
      sessionId: "root-1",
      fileGeneration: "g1",
      root: "workspace",
      dir: "docs",
      timestamp: 0,
    });
    t.reads[1]?.answer.resolve({
      kind: "text",
      fileGeneration: "g1",
      path: "docs/a.md",
      size: 2,
      modifiedAt: 0,
      text: "hi",
    });
    await flush();
    expect(t.store.preview("workspace", "docs/a.md")).toMatchObject({
      loading: false,
      content: { kind: "text", text: "hi" },
    });
    expect(t.store.preview("workspace", "docs/a.md")?.error).toBeUndefined();
  });

  it("caches host previews separately and re-reads them on refresh", async () => {
    const t = setup();
    t.scopes[0]?.resolve(t.scope("g1", "/repo"));
    await flush();
    t.store.retainPreviews([
      { root: "workspace", path: "a.md" },
      { root: "host", path: "/tmp/a.md" },
    ]);
    t.store.loadPreview("workspace", "a.md");
    t.store.loadPreview("host", "/tmp/a.md");
    const content = {
      kind: "text",
      fileGeneration: "g1",
      path: "a.md",
      size: 5,
      modifiedAt: 0,
    } as const;
    t.reads[0]?.answer.resolve({ ...content, text: "inside" });
    t.reads[1]?.answer.resolve({ ...content, text: "outside" });
    await flush();

    expect(t.store.preview("workspace", "a.md")?.content).toMatchObject({
      text: "inside",
    });
    expect(t.store.preview("host", "/tmp/a.md")?.content).toMatchObject({
      text: "outside",
    });

    t.store.refreshVisible();
    expect(
      t.reads.filter(({ request }) => request.root === "host"),
    ).toHaveLength(2);
    expect(t.reads[3]?.request).toMatchObject({
      rootSessionId: "root-1",
      fileGeneration: "g1",
      root: "host",
      path: "/tmp/a.md",
    });
    expect(t.lists).toHaveLength(0);
    expect(t.watches).toHaveLength(0);
    t.store.dispose();
  });

  it.each([
    { status: 404, code: "FILE_NOT_FOUND", error: "gone" },
    { status: 403, code: "EXTERNAL_OPEN_LOOPBACK_ONLY", error: "local-only" },
  ])(
    "stores a host $code error without listing its parent directory",
    async ({ status, code, error }) => {
      const t = setup();
      t.scopes[0]?.resolve(t.scope("g1", "/repo"));
      await flush();
      t.store.loadPreview("host", "/tmp/a.md");
      t.reads[0]?.answer.reject(daemonError(status, code));
      await flush();

      expect(t.store.preview("host", "/tmp/a.md")).toMatchObject({
        loading: false,
        error,
      });
      expect(t.lists).toHaveLength(0);
      t.store.dispose();
    },
  );

  it("shows a failure when the network drops, not an endless load", async () => {
    const t = setup();
    t.scopes[0]?.resolve(t.scope("g1", "/repo"));
    await flush();
    t.store.loadDirectory("workspace", "");
    t.lists[0]?.answer.reject(new TypeError("Failed to fetch"));
    await flush();
    expect(t.store.directory("workspace", "")).toMatchObject({
      loading: false,
      error: "failed",
    });
  });

  it("keeps shown content when a silent reload fails", async () => {
    const t = setup();
    t.scopes[0]?.resolve(t.scope("g1", "/repo"));
    await flush();
    t.store.loadDirectory("session", "");
    t.lists[0]?.answer.resolve(listing("session", "", ["n.md"]));
    await flush();
    t.store.loadDirectory("session", "", { silent: true });
    t.lists[1]?.answer.reject(daemonError(500, "INTERNAL"));
    await flush();
    expect(t.store.directory("session", "")).toMatchObject({
      loading: false,
      listing: { entries: [{ name: "n.md" }] },
    });
    expect(t.store.directory("session", "")?.error).toBeUndefined();
  });

  it("asks again for a skipped session folder once something may have made it", async () => {
    const t = setup();
    t.scopes[0]?.resolve(t.scope("g1", null));
    await flush();
    t.store.setWatches([{ root: "session", dir: "" }]);
    t.store.scratchMayExist();
    expect(t.watches).toHaveLength(1);
    t.watches[0]?.answer.resolve({
      activeCount: 0,
      skippedMissing: [{ root: "session", dir: "" }],
      rejected: [],
    });
    await flush();
    t.store.scratchMayExist();
    expect(t.watches).toHaveLength(2);
    expect(t.watches[1]?.input.revision).toBe(2);
  });

  it("resends the watch list above the server's revision after a conflict", async () => {
    const t = setup();
    t.scopes[0]?.resolve(t.scope("g1", "/repo"));
    await flush();
    t.store.setWatches([{ root: "workspace", dir: "" }]);
    const first = t.watches.at(-1);
    expect(first?.input.watches).toEqual([
      { root: "workspace", dir: "", workspace: "/repo" },
    ]);
    first?.answer.reject(
      Object.assign(daemonError(409, "WATCH_REVISION_CONFLICT"), {
        lastRevision: 41,
      }),
    );
    await flush();
    expect(t.watches.at(-1)?.input.revision).toBe(42);
  });
});

describe("FilesStore retry on a lost project folder", () => {
  it("reads the preview and watches again once the folder is back", async () => {
    const t = setup();
    t.scopes[0]?.resolve(t.scope("g1", "/repo"));
    await flush();
    t.store.retainPreviews([{ root: "workspace", path: "README.md" }]);
    t.store.setWatches([{ root: "workspace", dir: "" }]);
    t.watches[0]?.answer.resolve({
      activeCount: 0,
      skippedMissing: [],
      rejected: [{ root: "workspace", dir: "", code: "FILE_NOT_FOUND" }],
    });
    await flush();
    expect(t.store.directory("workspace", "")?.error).toBe("missing-root");
    t.store.loadPreview("workspace", "README.md");
    t.reads[0]?.answer.reject(daemonError(404, "FILE_NOT_FOUND"));
    await flush();
    expect(t.store.preview("workspace", "README.md")?.error).toBe("gone");

    // The folder is back: Retry.
    const lists = t.lists.length;
    t.store.retryRoot("workspace");
    expect(t.lists.slice(lists).map((entry) => entry.request.path)).toContain(
      "",
    );
    expect(t.reads).toHaveLength(2);
    expect(t.watches).toHaveLength(2);
    for (const entry of t.lists.slice(lists))
      entry.answer.resolve(listing("workspace", "", ["README.md"]));
    t.reads[1]?.answer.resolve({
      kind: "text",
      fileGeneration: "g1",
      path: "README.md",
      size: 2,
      modifiedAt: 0,
      text: "hi",
    });
    await flush();
    expect(t.store.directory("workspace", "")?.error).toBeUndefined();
    expect(t.store.preview("workspace", "README.md")).toMatchObject({
      loading: false,
      content: { kind: "text", text: "hi" },
    });
    expect(t.store.preview("workspace", "README.md")?.error).toBeUndefined();
  });

  it("L13b: stores sessionRootPath and preserves it across scope changes", async () => {
    const t = setup();
    t.scopes[0].resolve({
      sessionId: "root",
      workspaceBound: true,
      workspaceDirectory: "/repo",
      fileGeneration: "g1",
      sessionRootPath: "/data/sessions/root/scratch",
    });
    await flush();
    expect(t.store.scope.sessionRootPath).toBe("/data/sessions/root/scratch");

    // Simulate a scope-changed SSE event triggering refreshScope.
    t.send({
      type: "files.scope-changed",
      sessionId: "root-1",
      fileGeneration: "g2",
      workspaceDirectory: "/repo2",
      timestamp: 1,
    });
    expect(t.store.scope.sessionRootPath).toBe("/data/sessions/root/scratch");
    await flush();
    t.scopes[1].resolve({
      sessionId: "root-1",
      workspaceBound: true,
      workspaceDirectory: "/repo2",
      fileGeneration: "g2",
      sessionRootPath: "/data/sessions/root/scratch",
    });
    await flush();
    expect(t.store.scope.workspaceDirectory).toBe("/repo2");
    expect(t.store.scope.sessionRootPath).toBe("/data/sessions/root/scratch");

    // A new generation that omits sessionRootPath does not keep the old one.
    t.send({
      type: "files.scope-changed",
      sessionId: "root-1",
      fileGeneration: "g3",
      workspaceDirectory: "/repo3",
      timestamp: 2,
    });
    await flush();
    t.scopes[2].resolve({
      sessionId: "root-1",
      workspaceBound: true,
      workspaceDirectory: "/repo3",
      fileGeneration: "g3",
      sessionRootPath: undefined as unknown as string,
    });
    await flush();
    expect(t.store.scope.workspaceDirectory).toBe("/repo3");
    expect(t.store.scope.sessionRootPath).toBeUndefined();
  });

  it("readImage bypasses previews cache, rejects non-image kinds, and revokes on abort race", async () => {
    const revoke = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    try {
      const t = setup();
      t.scopes[0].resolve({
        sessionId: "root",
        workspaceBound: true,
        workspaceDirectory: "/repo",
        fileGeneration: "g1",
        sessionRootPath: "/data/scratch",
      });
      await flush();

      const okPromise = t.store.readImage("workspace", "img/a.png");
      t.reads[0].answer.resolve({
        kind: "image",
        fileGeneration: "g1",
        path: "img/a.png",
        mimeType: "image/png",
        size: 42,
        modifiedAt: 0,
        url: "blob:img-a",
      });
      expect(await okPromise).toBe("blob:img-a");
      expect(t.store.preview("workspace", "img/a.png")).toBeUndefined();

      // Non-image (e.g., SVG text) returns undefined.
      const svgPromise = t.store.readImage("workspace", "icon.svg");
      t.reads[1].answer.resolve({
        kind: "text",
        fileGeneration: "g1",
        path: "icon.svg",
        size: 10,
        modifiedAt: 0,
        text: "<svg/>",
      });
      expect(await svgPromise).toBeUndefined();

      // Abort race revokes the arrived ObjectURL immediately.
      const controller = new AbortController();
      const abortedPromise = t.store.readImage(
        "workspace",
        "img/late.png",
        controller.signal,
      );
      controller.abort();
      t.reads[2].answer.resolve({
        kind: "image",
        fileGeneration: "g1",
        path: "img/late.png",
        mimeType: "image/png",
        size: 42,
        modifiedAt: 0,
        url: "blob:late",
      });
      expect(await abortedPromise).toBeUndefined();
      expect(revoke).toHaveBeenCalledWith("blob:late");
    } finally {
      revoke.mockRestore();
    }
  });
});

it("keeps cached content read-only through both reconnect reads, but not ordinary refresh", async () => {
  const t = setup(true);
  t.store.setVisible(true);
  t.scopes[0]?.resolve(t.scope("g1", "/repo"));
  await flush();
  const preview = { root: "workspace", path: "a.md" } as const;
  t.store.retainPreviews([preview], preview);
  t.store.setWatches([{ root: "workspace", dir: "" }]);
  t.store.loadDirectory("workspace", "");
  t.store.loadPreview("workspace", "a.md");
  t.lists[0]?.answer.resolve(listing("workspace", "", ["a.md"]));
  t.reads[0]?.answer.resolve({
    kind: "text",
    path: "a.md",
    text: "before",
    size: 6,
    modifiedAt: 0,
    fileGeneration: "g1",
  });
  await flush();
  t.store.setVisible(false);
  t.store.setVisible(true);
  t.store.refreshVisible("reconnect");
  expect(t.store.recovering).toBe(true);
  t.lists[1]?.answer.resolve(listing("workspace", "", ["a.md"]));
  await flush();
  expect(t.store.recovering).toBe(true);
  expect(t.store.preview("workspace", "a.md")?.content).toMatchObject({
    text: "before",
  });
  t.reads[1]?.answer.resolve({
    kind: "text",
    path: "a.md",
    text: "after",
    size: 5,
    modifiedAt: 0,
    fileGeneration: "g1",
  });
  await flush();
  expect(t.store.recovering).toBe(false);
  expect(t.store.preview("workspace", "a.md")?.content).toMatchObject({
    text: "after",
  });
  t.store.refreshVisible();
  expect(t.store.recovering).toBe(false);
  t.store.dispose();
});

it("distinguishes a missing executor capability from a permission denial", async () => {
  const t = setup(true);
  t.store.setVisible(true);
  t.scopes[0]?.resolve(t.scope("g1", "/repo"));
  await flush();
  t.store.loadDirectory("session", "");
  t.lists[0]?.answer.reject(daemonError(409, "SESSION_FILES_UNAVAILABLE"));
  await flush();
  expect(t.store.directory("session", "")?.error).toBe("unsupported");
  t.store.dispose();
});

it("only reads visible remote files, refreshes interrupted runs once and never installs a watch", async () => {
  const t = setup(true);
  expect(t.scopes).toHaveLength(0);
  t.store.setVisible(true);
  t.scopes[0]?.resolve(t.scope("g1", "/repo"));
  await flush();
  t.store.setWatches([{ root: "workspace", dir: "", workspace: "/elsewhere" }]);
  t.store.loadDirectory("workspace", "", { workspace: "/elsewhere" });
  expect(t.lists).toHaveLength(1);
  expect(t.lists[0]?.request.workspace).toBe("/elsewhere");
  t.interrupt("stop");
  t.interrupt("stop");
  expect(t.lists).toHaveLength(2);
  t.store.setVisible(false);
  expect(t.lists[1]?.request.signal?.aborted).toBe(true);
  t.interrupt("stop2");
  t.store.refreshVisible();
  expect(t.lists).toHaveLength(2);
  expect(t.watches).toHaveLength(0);
  t.store.dispose();
});

it.each([true, false])(
  "never watches when the scope says remote before the session list does (visible: %s)",
  async (visible) => {
    const t = setup();
    t.store.setVisible(visible);
    t.store.setWatches([{ root: "workspace", dir: "" }]);
    t.scopes[0]?.resolve({ ...t.scope("g1", "/repo"), remote: true });
    await flush();
    t.store.resyncWatches();
    expect(t.store.scope).toMatchObject({ status: "ready", remote: true });
    expect(t.watches).toHaveLength(0);
    // A hidden tab still reads nothing once its device is known.
    t.interrupt("stop");
    expect(t.lists).toHaveLength(visible ? 1 : 0);
    t.store.dispose();
  },
);

it("clears a remote preview on access denial and keeps the workspace connected", async () => {
  const t = setup(true);
  t.store.setVisible(true);
  t.scopes[0]?.resolve(t.scope("g1", "/repo"));
  await flush();
  const ref = { root: "workspace", path: "file.txt" } as const;
  t.store.retainPreviews([ref], ref);
  t.store.loadPreview(ref.root, ref.path);
  t.reads[0].answer.resolve({
    kind: "text",
    path: ref.path,
    text: "old",
    size: 3,
    modifiedAt: 0,
    fileGeneration: "g1",
  });
  await flush();
  expect(t.store.preview(ref.root, ref.path)?.content).toMatchObject({
    text: "old",
  });
  t.store.refreshVisible();
  t.store.loadDirectory(ref.root, "private");
  t.reads[1].answer.reject(daemonError(403, "FILE_ACCESS_DENIED"));
  t.lists[0].answer.reject(daemonError(403, "FILE_ACCESS_DENIED"));
  await flush();
  expect(t.store.preview(ref.root, ref.path)).toEqual({
    loading: false,
    error: "denied",
  });
  expect(t.store.directory(ref.root, "private")?.error).toBe("denied");
  expect(t.store.scope.status).toBe("ready");
  t.store.dispose();
});

describe("session Visual preflight", () => {
  const path = "visuals/spring.html";
  it("reads once with a closed SSH panel and commits only after startup", async () => {
    const t = setup(true);
    const signal = new AbortController().signal;
    const scope = t.store.sessionFileScope(signal, false);
    t.scopes[0].resolve({
      ...t.scope("g1", "/project"),
      remote: true,
      sessionRootPath: "/chat",
    });
    expect((await scope)?.sessionRootPath).toBe("/chat");
    const loading = t.store.prepareVisual(path, signal);
    expect(t.reads[0]?.request).toMatchObject({
      root: "session",
      path,
      fileGeneration: "g1",
    });
    t.reads[0].answer.resolve({
      kind: "text",
      path,
      text: "page",
      modifiedAt: 1,
      fileGeneration: "g1",
      size: 4,
    });
    const candidate = await loading;
    expect(t.store.preview("session", path)).toBeUndefined();
    expect(candidate?.accept()).toBe(true);
    expect(t.store.preview("session", path)?.content).toMatchObject({
      text: "page",
    });
    expect(t.lists).toHaveLength(0);
    expect(t.watches).toHaveLength(0);
  });
  it("coalesces writes and never runs a partial interrupted page", async () => {
    const t = setup();
    t.scopes[0].resolve({
      ...t.scope("g1", "/project"),
      sessionRootPath: "/chat",
    });
    await flush();
    for (const success of [false, true]) {
      t.store.setVisualWriteActive(true);
      for (let i = 0; i < 2; i++)
        t.store.loadPreview("session", path, { silent: true });
      expect(t.reads).toHaveLength(0);
      expect(t.store.finishVisualWrite(success).has(path)).toBe(true);
    }
    expect(t.reads).toHaveLength(1);
  });
  it("only a click can connect to discover the SSH root", async () => {
    const t = setup(true);
    const signal = new AbortController().signal;
    const scope = {
      ...t.scope("g1", "/project"),
      remote: true,
      sessionRootPath: "",
    };
    const attempt = t.store.sessionFileScope(signal, false);
    t.scopes[0].resolve(scope);
    expect(await attempt).toBeUndefined();
    expect(t.lists).toHaveLength(0);
    const manual = t.store.sessionFileScope(signal, true);
    t.scopes[1].resolve(scope);
    await flush();
    expect(t.lists[0]?.request).toMatchObject({ root: "session", path: "" });
    t.lists[0].answer.resolve({
      ...listing("session", "", []),
      rootPath: "/chat",
    });
    expect((await manual)?.sessionRootPath).toBe("/chat");
  });
  it("discards a stale candidate after switching workspaces", async () => {
    const t = setup();
    const signal = new AbortController().signal;
    t.scopes[0].resolve({ ...t.scope("g1", "/a"), sessionRootPath: "/chat" });
    await flush();
    const load = t.store.prepareVisual(path, signal);
    t.reads[0].answer.resolve({
      kind: "text",
      path,
      text: "stale",
      modifiedAt: 1,
      fileGeneration: "g1",
      size: 5,
    });
    const candidate = await load;
    t.send({
      type: "files.scope-changed",
      sessionId: "root-1",
      fileGeneration: "g2",
      workspaceDirectory: "/b",
      timestamp: 0,
    });
    expect(candidate?.accept()).toBe(false);
    expect(t.store.preview("session", path)).toBeUndefined();
  });
});

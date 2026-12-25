import {
  FILE_DRAFT_HEADER,
  SSH_MANAGEMENT_HEADER,
  FILE_GENERATION_HEADER,
  FILE_MTIME_HEADER,
  FILE_SIZE_HEADER,
  type FilesSseEvent,
} from "ohbaby-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOhbabyWebStore } from "../../store/store.js";
import { BrowserDaemonClient, parseDownloadFilename } from "./client.js";
import { FetchDaemonEventStream } from "./events.js";
import { DaemonHttpClient, isDaemonRequestError } from "./http.js";
import { recoveryBinding } from "./session-recovery.test-utils.js";

function httpClient(fetchImpl: typeof fetch): DaemonHttpClient {
  return new DaemonHttpClient({
    baseUrl: "http://daemon.test",
    clientId: "client-1",
    directory: "/work",
    fetch: fetchImpl,
    token: "secret",
  });
}

function requestUrlOf(input: RequestInfo | URL): URL {
  return new URL(
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input
        : input.url,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DaemonHttpClient files routes", () => {
  it("keeps page authorization and the draft reference off file URLs", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(Response.json({ ok: true })),
    );
    const http = new DaemonHttpClient({
      baseUrl: "http://daemon.test",
      clientId: "client-1",
      token: "secret",
      sshManagementToken: "page-key",
      fetch,
    });
    const draft = {
      workspaceDirectory: null,
      additionalWorkspaceDirectories: [],
      ssh: { draftId: "选中的设备", selections: ["one"] },
    };
    const input = {
      draft,
      sessionId: "draft",
      runtimeEpoch: "epoch",
      bindingGeneration: 2,
    };
    await http.getFileScope(input);
    await http.listFiles({
      ...input,
      root: "workspace",
      dir: "",
      fileGeneration: "g",
    });
    await http.readFileContent({
      ...input,
      root: "workspace",
      path: "a.txt",
      fileGeneration: "g",
    });
    for (const [url, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get(SSH_MANAGEMENT_HEADER)).toBe("page-key");
      expect(headers.get(FILE_DRAFT_HEADER)).toBe(
        encodeURIComponent(JSON.stringify(draft)),
      );
      expect(requestUrlOf(url).href).not.toMatch(/page-key|selections/u);
    }
  });

  it("requests file scope with binding query and auth/client/directory headers", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json({
          ok: true,
          sessionId: "root/1",
          workspaceBound: true,
          workspaceDirectory: "/repo",
          fileGeneration: "gen-1",
          sessionRootPath: "/home/.ohbaby/sessions/root%2F1/scratch",
        }),
      ),
    );
    const result = await httpClient(fetchImpl).getFileScope({
      sessionId: "root/1",
      runtimeEpoch: "epoch-1",
      bindingGeneration: 4,
    });
    expect(result.fileGeneration).toBe("gen-1");
    const [rawUrl, init] = fetchImpl.mock.calls[0] ?? [];
    const url = new URL(rawUrl as string);
    expect(url.pathname).toBe("/v1/sessions/root%2F1/files/scope");
    expect(url.searchParams.get("runtimeEpoch")).toBe("epoch-1");
    expect(url.searchParams.get("bindingGeneration")).toBe("4");
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer secret");
    expect(headers["x-ohbaby-client-id"]).toBe("client-1");
    expect(headers["x-ohbaby-directory"]).toBe(encodeURIComponent("/work"));
  });

  it("lists directory entries with root, dir, fileGeneration and binding query", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json({
          ok: true,
          root: "workspace",
          dir: "apps/web",
          workspaceBound: true,
          fileGeneration: "gen-2",
          rootLabel: "repo",
          rootPath: "/repo",
          entries: [],
          truncated: false,
        }),
      ),
    );
    await httpClient(fetchImpl).listFiles({
      sessionId: "root",
      root: "workspace",
      dir: "apps/web",
      fileGeneration: "gen-2",
      runtimeEpoch: "epoch",
      bindingGeneration: 3,
    });
    const [rawUrl, init] = fetchImpl.mock.calls[0] ?? [];
    const url = new URL(rawUrl as string);
    expect(init?.method).toBe("GET");
    expect(url.pathname).toBe("/v1/sessions/root/files");
    expect(url.searchParams.get("root")).toBe("workspace");
    expect(url.searchParams.get("dir")).toBe("apps/web");
    expect(url.searchParams.get("fileGeneration")).toBe("gen-2");
    expect(url.searchParams.get("runtimeEpoch")).toBe("epoch");
    expect(url.searchParams.get("bindingGeneration")).toBe("3");
  });

  it("reads file content raw with accept */* and encoded query params", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "image/png" },
        }),
      ),
    );
    const response = await httpClient(fetchImpl).readFileContent({
      sessionId: "root",
      root: "session",
      path: "reports/a b&c.png",
      fileGeneration: "gen-3",
      runtimeEpoch: "epoch",
      bindingGeneration: 2,
    });
    expect(response.headers.get("content-type")).toBe("image/png");
    const [rawUrl, init] = fetchImpl.mock.calls[0] ?? [];
    const url = new URL(rawUrl as string);
    expect(url.pathname).toBe("/v1/sessions/root/files/content");
    expect(url.searchParams.get("root")).toBe("session");
    expect(url.searchParams.get("path")).toBe("reports/a b&c.png");
    expect(url.searchParams.get("fileGeneration")).toBe("gen-3");
    expect(url.searchParams.get("download")).toBeNull();
    expect((init?.headers as Record<string, string>).accept).toBe("*/*");
  });

  it("downloads file content with download=1 and accept */*", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response("bytes", {
          headers: { "content-type": "application/octet-stream" },
        }),
      ),
    );
    await httpClient(fetchImpl).downloadFile({
      sessionId: "root",
      root: "workspace",
      path: "docs/guide.pdf",
      fileGeneration: "gen-4",
      runtimeEpoch: "epoch",
      bindingGeneration: 5,
    });
    const [rawUrl, init] = fetchImpl.mock.calls[0] ?? [];
    const url = new URL(rawUrl as string);
    expect(url.pathname).toBe("/v1/sessions/root/files/content");
    expect(url.searchParams.get("download")).toBe("1");
    expect(url.searchParams.get("root")).toBe("workspace");
    expect(url.searchParams.get("path")).toBe("docs/guide.pdf");
    expect(url.searchParams.get("fileGeneration")).toBe("gen-4");
    expect((init?.headers as Record<string, string>).accept).toBe("*/*");
  });

  it("syncs watches via PUT with binding and fileGeneration in query and revision/watches in body", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json({
          ok: true,
          activeCount: 1,
          skippedMissing: [],
          rejected: [],
        }),
      ),
    );
    await httpClient(fetchImpl).syncFileWatches({
      sessionId: "root",
      fileGeneration: "gen-5",
      revision: 7,
      watches: [{ root: "workspace", dir: "src" }],
      runtimeEpoch: "epoch",
      bindingGeneration: 2,
    });
    const [rawUrl, init] = fetchImpl.mock.calls[0] ?? [];
    const url = new URL(rawUrl as string);
    expect(init?.method).toBe("PUT");
    expect(url.pathname).toBe("/v1/sessions/root/files/watch");
    expect(url.searchParams.get("fileGeneration")).toBe("gen-5");
    expect(url.searchParams.get("runtimeEpoch")).toBe("epoch");
    expect(url.searchParams.get("bindingGeneration")).toBe("2");
    expect(JSON.parse(init?.body as string)).toEqual({
      revision: 7,
      watches: [{ root: "workspace", dir: "src" }],
    });
  });

  it("opens a file via POST with binding and fileGeneration in query and target payload in body", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json({ ok: true })),
    );
    await httpClient(fetchImpl).openFile({
      sessionId: "root",
      fileGeneration: "gen-6",
      root: "workspace",
      path: "README.md",
      target: "vscode",
      runtimeEpoch: "epoch",
      bindingGeneration: 8,
    });
    const [rawUrl, init] = fetchImpl.mock.calls[0] ?? [];
    const url = new URL(rawUrl as string);
    expect(init?.method).toBe("POST");
    expect(url.pathname).toBe("/v1/sessions/root/files/open");
    expect(url.searchParams.get("fileGeneration")).toBe("gen-6");
    expect(url.searchParams.get("runtimeEpoch")).toBe("epoch");
    expect(url.searchParams.get("bindingGeneration")).toBe("8");
    expect(JSON.parse(init?.body as string)).toEqual({
      root: "workspace",
      path: "README.md",
      target: "vscode",
    });
  });

  it("names the selected workspace folder only for workspace requests", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json({ ok: true })),
    );
    const http = httpClient(fetchImpl);
    const binding = { runtimeEpoch: "e", bindingGeneration: 1 };
    await http.listFiles({
      ...binding,
      sessionId: "root",
      root: "workspace",
      dir: "src",
      workspace: "/repos/b",
      fileGeneration: "g",
    });
    await http.readFileContent({
      ...binding,
      sessionId: "root",
      root: "workspace",
      path: "src/index.ts",
      workspace: "/repos/b",
      fileGeneration: "g",
    });
    await http.downloadFile({
      ...binding,
      sessionId: "root",
      root: "session",
      path: "a.txt",
      workspace: "/repos/b",
      fileGeneration: "g",
    });
    await http.openFile({
      ...binding,
      sessionId: "root",
      root: "workspace",
      path: "README.md",
      workspace: "/repos/b",
      target: "vscode",
      fileGeneration: "g",
    });
    await http.readFileContent({
      ...binding,
      sessionId: "root",
      root: "host",
      path: "/tmp/x.md",
      workspace: "/repos/b",
      fileGeneration: "g",
    });
    const urls = fetchImpl.mock.calls.map(
      ([raw]) => new URL(raw as string).searchParams,
    );
    expect(urls[0]?.get("workspace")).toBe("/repos/b");
    expect(urls[1]?.get("workspace")).toBe("/repos/b");
    expect(urls[2]?.has("workspace")).toBe(false);
    expect(JSON.parse(fetchImpl.mock.calls[3]?.[1]?.body as string)).toEqual({
      root: "workspace",
      path: "README.md",
      workspace: "/repos/b",
      target: "vscode",
    });
    expect(urls[4]?.has("workspace")).toBe(false);
    expect(urls[4]?.get("absolutePath")).toBe("/tmp/x.md");
  });

  it("queries global open-targets and archive-impact without x-ohbaby-directory", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          ok: true,
          platform: "darwin",
          editors: [{ id: "vscode", label: "VS Code" }],
          revealLabel: "Show in Finder",
        }),
      )
      .mockResolvedValueOnce(Response.json({ scratchFileCount: 4 }));

    const targets = await httpClient(fetchImpl).getOpenTargets();
    expect(targets.platform).toBe("darwin");
    const [targetsUrl, targetsInit] = fetchImpl.mock.calls[0] ?? [];
    expect(new URL(targetsUrl as string).pathname).toBe(
      "/v1/files/open-targets",
    );
    expect(
      (targetsInit?.headers as Record<string, string>)["x-ohbaby-directory"],
    ).toBeUndefined();
    expect((targetsInit?.headers as Record<string, string>).authorization).toBe(
      "Bearer secret",
    );

    const impact = await httpClient(fetchImpl).getArchiveImpact("root/2");
    expect(impact).toEqual({ scratchFileCount: 4 });
    const [impactUrl, impactInit] = fetchImpl.mock.calls[1] ?? [];
    expect(new URL(impactUrl as string).pathname).toBe(
      "/v1/sessions/root%2F2/archive-impact",
    );
    expect(
      (impactInit?.headers as Record<string, string>)["x-ohbaby-directory"],
    ).toBeUndefined();
  });

  it("preserves safe-integer lastRevision on WATCH_REVISION_CONFLICT and drops invalid values", async () => {
    const conflictFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json(
          {
            ok: false,
            error: {
              code: "WATCH_REVISION_CONFLICT",
              message: "Stale revision",
              lastRevision: 9,
            },
          },
          { status: 409 },
        ),
      ),
    );
    const conflict: unknown = await httpClient(conflictFetch)
      .syncFileWatches({
        sessionId: "root",
        fileGeneration: "gen-1",
        revision: 4,
        watches: [],
      })
      .catch((caught: unknown) => caught);
    expect(isDaemonRequestError(conflict)).toBe(true);
    expect(conflict).toMatchObject({
      code: "WATCH_REVISION_CONFLICT",
      status: 409,
      message: "Stale revision",
      lastRevision: 9,
    });

    const badRevisionFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json(
          {
            ok: false,
            error: {
              code: "WATCH_REVISION_CONFLICT",
              message: "Bad revision",
              lastRevision: 1.5,
            },
          },
          { status: 409 },
        ),
      ),
    );
    const bad: unknown = await httpClient(badRevisionFetch)
      .syncFileWatches({
        sessionId: "root",
        fileGeneration: "gen-1",
        revision: 4,
        watches: [],
      })
      .catch((caught: unknown) => caught);
    expect(isDaemonRequestError(bad)).toBe(true);
    expect((bad as { lastRevision?: unknown }).lastRevision).toBeUndefined();
  });
});

describe("parseDownloadFilename", () => {
  it("prefers RFC 5987 UTF-8 filename* over ASCII filename", () => {
    expect(
      parseDownloadFilename(
        `attachment; filename="____.md"; filename*=UTF-8''%E4%B8%AD%E6%96%87%20%281%29.md`,
        "docs/fallback.md",
      ),
    ).toBe("中文 (1).md");
  });

  it("falls back to quoted filename, unquoted filename, and then path basename", () => {
    expect(
      parseDownloadFilename(
        'attachment; filename="report.txt"',
        "a/b/other.txt",
      ),
    ).toBe("report.txt");
    expect(
      parseDownloadFilename(
        `attachment; filename="fallback.txt"; filename*=UTF-8''%ZZ`,
        "a/b/other.txt",
      ),
    ).toBe("fallback.txt");
    expect(
      parseDownloadFilename("attachment; filename=plain.log", "a/b/other.log"),
    ).toBe("plain.log");
    expect(parseDownloadFilename(null, "a/b/final.ts")).toBe("final.ts");
  });
});

function createConnectedBrowser(
  routeHandler: (url: URL, init?: RequestInit) => Promise<Response>,
): {
  readonly browser: BrowserDaemonClient;
  readonly emitBinding: (generation: number) => void;
  readonly emitEvent: (event: FilesSseEvent, id?: number) => Promise<void>;
  readonly events: FetchDaemonEventStream;
} {
  const config = {
    baseUrl: "http://daemon.test",
    clientId: "client-1",
    directory: "/work",
    token: "secret",
  };
  const fetchImpl: typeof fetch = (input, init) => {
    const url = requestUrlOf(input);
    if (url.pathname === "/v1/clients")
      return Promise.resolve(Response.json({ ok: true }));
    if (url.pathname === "/v1/sessions/index")
      return Promise.resolve(Response.json({ ok: true, sessions: [] }));
    return routeHandler(url, init);
  };
  const events = new FetchDaemonEventStream({ ...config, fetch: fetchImpl });
  let onEventRef:
    | ((event: { id?: number; payload: unknown }) => void | Promise<void>)
    | undefined;
  vi.spyOn(events, "start").mockImplementation((callbacks) => {
    onEventRef = callbacks.onEvent as typeof onEventRef;
    callbacks.onConnectionState?.("live");
    void callbacks.onEvent?.({
      payload: {
        type: "hello",
        clientId: config.clientId,
        ...recoveryBinding("root", 1),
      },
    });
    return Promise.resolve();
  });
  const browser = new BrowserDaemonClient({
    config,
    events,
    http: new DaemonHttpClient({ ...config, fetch: fetchImpl }),
    store: createOhbabyWebStore(),
  });
  return {
    browser,
    events,
    emitBinding: (generation: number): void => {
      void onEventRef?.({
        payload: {
          type: "hello",
          clientId: config.clientId,
          ...recoveryBinding("root", generation),
        },
      });
    },
    emitEvent: async (payload: FilesSseEvent, id?: number): Promise<void> => {
      await onEventRef?.({ ...(id === undefined ? {} : { id }), payload });
    },
  };
}

describe("BrowserDaemonClient files methods", () => {
  it("sends only absolutePath when reading, downloading, or opening a host file", async () => {
    const file = {
      rootSessionId: "root",
      fileGeneration: "gen-1",
      root: "host",
      path: "C:/outside/space & notes.md",
    } as const;
    const requests: { url: URL; init?: RequestInit }[] = [];
    const { browser } = createConnectedBrowser((url, init) => {
      if (!url.pathname.includes("/files/")) {
        return Promise.resolve(Response.json({ ok: true }));
      }
      requests.push({ url, init });
      if (url.pathname.endsWith("/files/open")) {
        return Promise.resolve(Response.json({ ok: true }));
      }
      if (url.searchParams.has("download")) {
        return Promise.resolve(
          new Response("hello", {
            headers: {
              "content-disposition": 'attachment; filename="notes.md"',
            },
          }),
        );
      }
      return Promise.resolve(
        Response.json({
          ok: true,
          kind: "text",
          path: "notes.md",
          fileGeneration: "gen-1",
          size: 5,
          modifiedAt: 0,
          text: "hello",
        }),
      );
    });

    try {
      await browser.connect();
      expect(await browser.readFile(file)).toMatchObject({
        path: "notes.md",
        text: "hello",
      });
      const download = await browser.downloadFile(file);
      expect(download.filename).toBe("notes.md");
      expect(await download.blob.text()).toBe("hello");
      await browser.openFile({ ...file, target: "vscode" });

      expect(requests.map(({ url }) => url.pathname)).toEqual([
        "/v1/sessions/root/files/content",
        "/v1/sessions/root/files/content",
        "/v1/sessions/root/files/open",
      ]);
      for (const { url } of requests.slice(0, 2)) {
        expect(url.searchParams.get("absolutePath")).toBe(file.path);
        expect(url.searchParams.has("root")).toBe(false);
        expect(url.searchParams.has("path")).toBe(false);
        expect(url.searchParams.get("fileGeneration")).toBe("gen-1");
      }
      expect(requests[0]?.url.searchParams.has("download")).toBe(false);
      expect(requests[1]?.url.searchParams.get("download")).toBe("1");
      expect(requests[2]?.url.searchParams.get("fileGeneration")).toBe("gen-1");
      expect(requests[2]?.init?.method).toBe("POST");
      expect(JSON.parse(requests[2]?.init?.body as string)).toEqual({
        absolutePath: file.path,
        target: "vscode",
      });
    } finally {
      await browser.close();
    }
  });

  it("strips ok from scope, list, json preview, watch, and openTargets", async () => {
    const { browser } = createConnectedBrowser((url) => {
      if (url.pathname.endsWith("/files/scope")) {
        return Promise.resolve(
          Response.json({
            ok: true,
            sessionId: "root",
            workspaceBound: true,
            workspaceDirectory: "/repo",
            fileGeneration: "gen-1",
            sessionRootPath: "/scratch",
          }),
        );
      }
      if (url.pathname.endsWith("/files")) {
        return Promise.resolve(
          Response.json({
            ok: true,
            root: "workspace",
            dir: "",
            workspaceBound: true,
            fileGeneration: "gen-1",
            rootLabel: "repo",
            rootPath: "/repo",
            entries: [],
            truncated: false,
          }),
        );
      }
      if (url.pathname.endsWith("/files/content")) {
        return Promise.resolve(
          Response.json({
            ok: true,
            kind: "text",
            fileGeneration: "gen-1",
            path: "README.md",
            size: 5,
            modifiedAt: 1700000000000,
            text: "hello",
          }),
        );
      }
      if (url.pathname.endsWith("/files/watch")) {
        return Promise.resolve(
          Response.json({
            ok: true,
            activeCount: 1,
            skippedMissing: [],
            rejected: [],
          }),
        );
      }
      if (url.pathname === "/v1/files/open-targets") {
        return Promise.resolve(
          Response.json({
            ok: true,
            platform: "darwin",
            editors: [{ id: "grok-build", label: "Grok Build" }],
            revealLabel: "Show in Finder",
          }),
        );
      }
      return Promise.resolve(
        Response.json({ error: { message: "unused" } }, { status: 503 }),
      );
    });
    try {
      await browser.connect();
      const scope = await browser.getFileScope("root");
      expect(scope).toEqual({
        sessionId: "root",
        workspaceBound: true,
        workspaceDirectory: "/repo",
        fileGeneration: "gen-1",
        sessionRootPath: "/scratch",
      });
      expect("ok" in scope).toBe(false);

      const listing = await browser.listFiles({
        rootSessionId: "root",
        fileGeneration: "gen-1",
        root: "workspace",
        path: "",
      });
      expect("ok" in listing).toBe(false);
      expect(listing.rootLabel).toBe("repo");

      const content = await browser.readFile({
        rootSessionId: "root",
        fileGeneration: "gen-1",
        root: "workspace",
        path: "README.md",
      });
      expect(content).toEqual({
        kind: "text",
        fileGeneration: "gen-1",
        path: "README.md",
        size: 5,
        modifiedAt: 1700000000000,
        text: "hello",
      });
      expect("ok" in content).toBe(false);

      const watch = await browser.watchFiles({
        rootSessionId: "root",
        fileGeneration: "gen-1",
        revision: 1,
        watches: [{ root: "workspace", dir: "" }],
      });
      expect(watch).toEqual({
        activeCount: 1,
        skippedMissing: [],
        rejected: [],
      });
      expect("ok" in watch).toBe(false);

      const targets = await browser.getOpenTargets();
      expect(targets).toEqual({
        platform: "darwin",
        editors: [{ id: "grok-build", label: "Grok Build" }],
        revealLabel: "Show in Finder",
      });
      expect("ok" in targets).toBe(false);
    } finally {
      await browser.close();
    }
  });

  it("parses image preview headers and creates an object URL", async () => {
    const create = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:img-1");
    const { browser } = createConnectedBrowser((url) => {
      if (url.pathname.endsWith("/files/content")) {
        return Promise.resolve(
          new Response(new Uint8Array([137, 80, 78, 71]), {
            headers: {
              "content-type": "image/png",
              [FILE_SIZE_HEADER]: "4096",
              [FILE_MTIME_HEADER]: "1700000001234",
              [FILE_GENERATION_HEADER]: "gen-img",
            },
          }),
        );
      }
      return Promise.resolve(
        Response.json({ error: { message: "unused" } }, { status: 503 }),
      );
    });
    try {
      await browser.connect();
      const preview = await browser.readFile({
        rootSessionId: "root",
        fileGeneration: "gen-1",
        root: "workspace",
        path: "assets/logo.png",
      });
      expect(preview).toEqual({
        kind: "image",
        fileGeneration: "gen-img",
        path: "assets/logo.png",
        mimeType: "image/png",
        size: 4096,
        modifiedAt: 1700000001234,
        url: "blob:img-1",
      });
      expect(create).toHaveBeenCalledOnce();
    } finally {
      await browser.close();
    }
  });

  it("downloads file blob with UTF-8 filename and rejects when binding changes mid-body", async () => {
    const makeStreamedDownload = (): {
      readonly response: Response;
      readonly bodyReady: Promise<void>;
      readonly finish: (text: string) => void;
    } => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl): void {
            controller = ctrl;
          },
        }),
        {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": `attachment; filename="____.txt"; filename*=UTF-8''%E6%B5%8B%E8%AF%95.txt`,
            [FILE_GENERATION_HEADER]: "gen-dl",
          },
        },
      );
      let resolveStarted!: () => void;
      const bodyReady = new Promise<void>((resolve) => {
        resolveStarted = resolve;
      });
      const consume = response.blob.bind(response);
      vi.spyOn(response, "blob").mockImplementation(() => {
        resolveStarted();
        return consume();
      });
      return {
        response,
        bodyReady,
        finish: (text: string): void => {
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      };
    };

    let currentDownload = makeStreamedDownload();
    const { browser, emitBinding } = createConnectedBrowser((url) => {
      if (url.pathname.endsWith("/files/content"))
        return Promise.resolve(currentDownload.response);
      return Promise.resolve(
        Response.json({ error: { message: "unused" } }, { status: 503 }),
      );
    });
    try {
      await browser.connect();
      const okPromise = browser.downloadFile({
        rootSessionId: "root",
        fileGeneration: "gen-dl",
        root: "session",
        path: "notes/test.txt",
      });
      await currentDownload.bodyReady;
      currentDownload.finish("hello download");
      const downloaded = await okPromise;
      expect(downloaded.filename).toBe("测试.txt");
      expect(downloaded.fileGeneration).toBe("gen-dl");
      expect(await downloaded.blob.text()).toBe("hello download");

      // Binding moves while body is streaming -> rejects with plain Error.
      currentDownload = makeStreamedDownload();
      const stalePromise = browser.downloadFile({
        rootSessionId: "root",
        fileGeneration: "gen-dl",
        root: "session",
        path: "notes/test.txt",
      });
      await currentDownload.bodyReady;
      emitBinding(2);
      currentDownload.finish("stale bytes");
      await expect(stalePromise).rejects.toThrow(
        "Session binding changed during file download",
      );
    } finally {
      await browser.close();
    }
  });

  it.each([
    { type: "application/json", changed: true },
    { type: "image/png", changed: true },
    { type: "application/json", changed: false },
    { type: "image/png", changed: false },
  ])(
    "readFile ($type) with mid-body binding change: $changed",
    async ({ type, changed }) => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl): void {
            controller = ctrl;
          },
        }),
        {
          headers: {
            "content-type": type,
            [FILE_GENERATION_HEADER]: "gen-1",
            [FILE_SIZE_HEADER]: "13",
            [FILE_MTIME_HEADER]: "1700000000000",
          },
        },
      );
      let bodyStarted!: () => void;
      const readingBody = new Promise<void>((resolve) => {
        bodyStarted = resolve;
      });
      const method = type.startsWith("image/") ? "blob" : "json";
      const consume = response[method].bind(response);
      vi.spyOn(response, method).mockImplementation(() => {
        bodyStarted();
        return consume();
      });
      const create = vi
        .spyOn(URL, "createObjectURL")
        .mockReturnValue("blob:read");
      const revoke = vi.spyOn(URL, "revokeObjectURL");

      const { browser, emitBinding } = createConnectedBrowser((url) => {
        if (url.pathname.endsWith("/files/content"))
          return Promise.resolve(response);
        return Promise.resolve(
          Response.json({ error: { message: "unused" } }, { status: 503 }),
        );
      });
      try {
        await browser.connect();
        const reading = browser.readFile({
          rootSessionId: "root",
          fileGeneration: "gen-1",
          root: "workspace",
          path: "file",
        });
        await readingBody;
        if (changed) emitBinding(2);
        const payload =
          type === "application/json"
            ? JSON.stringify({
                ok: true,
                kind: "text",
                fileGeneration: "gen-1",
                path: "file",
                size: 13,
                modifiedAt: 1700000000000,
                text: "file contents",
              })
            : "file contents";
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
        if (changed) {
          await expect(reading).rejects.toThrow(
            "Session binding changed during file read",
          );
          if (type === "image/png")
            expect(revoke).toHaveBeenCalledWith("blob:read");
        } else {
          await expect(reading).resolves.toEqual(
            type === "image/png"
              ? {
                  kind: "image",
                  fileGeneration: "gen-1",
                  path: "file",
                  mimeType: "image/png",
                  size: 13,
                  modifiedAt: 1700000000000,
                  url: "blob:read",
                }
              : {
                  kind: "text",
                  fileGeneration: "gen-1",
                  path: "file",
                  size: 13,
                  modifiedAt: 1700000000000,
                  text: "file contents",
                },
          );
          expect(revoke).not.toHaveBeenCalled();
        }
        expect(create).toHaveBeenCalledTimes(type === "image/png" ? 1 : 0);
      } finally {
        await browser.close();
      }
    },
  );
});

describe("Files SSE event delivery", () => {
  it("delivers files.changed and files.scope-changed without advancing lastEventId or breaking on subscriber errors", async () => {
    const sseEncoder = new TextEncoder();
    let sseController!: ReadableStreamDefaultController<Uint8Array>;
    const sseStream = new ReadableStream<Uint8Array>({
      start(ctrl): void {
        sseController = ctrl;
        ctrl.enqueue(
          sseEncoder.encode(
            `data: ${JSON.stringify({
              type: "hello",
              clientId: "client-1",
              ...recoveryBinding("root", 1),
            })}\n\n`,
          ),
        );
      },
    });
    const config = {
      baseUrl: "http://daemon.test",
      clientId: "client-1",
      directory: "/work",
      token: "secret",
    };
    const fetchImpl: typeof fetch = (input) => {
      const url = requestUrlOf(input);
      if (url.pathname === "/v1/events")
        return Promise.resolve(new Response(sseStream));
      if (url.pathname === "/v1/clients")
        return Promise.resolve(Response.json({ ok: true }));
      if (url.pathname === "/v1/sessions/index")
        return Promise.resolve(Response.json({ ok: true, sessions: [] }));
      return Promise.resolve(
        Response.json({ error: { message: "unused" } }, { status: 503 }),
      );
    };
    const events = new FetchDaemonEventStream({ ...config, fetch: fetchImpl });
    const setLastEventId = vi.spyOn(events, "setLastEventId");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const browser = new BrowserDaemonClient({
      config,
      events,
      http: new DaemonHttpClient({ ...config, fetch: fetchImpl }),
      store: createOhbabyWebStore(),
    });
    try {
      await browser.connect();
      const received: FilesSseEvent[] = [];
      const throwingUnsub = browser.subscribeFileEvents(() => {
        throw new Error("boom");
      });
      const goodUnsub = browser.subscribeFileEvents((event) => {
        received.push(event);
      });

      const changed: FilesSseEvent = {
        type: "files.changed",
        sessionId: "root",
        fileGeneration: "gen-1",
        root: "workspace",
        dir: "src",
        timestamp: 1700000000001,
      };
      const scopeChanged: FilesSseEvent = {
        type: "files.scope-changed",
        sessionId: "root",
        fileGeneration: "gen-2",
        workspaceDirectory: "/repo-b",
        timestamp: 1700000000002,
      };
      // Include a numeric SSE id on purpose to prove it is never applied to lastEventId.
      sseController.enqueue(
        sseEncoder.encode(`id: 99\ndata: ${JSON.stringify(changed)}\n\n`),
      );
      sseController.enqueue(
        sseEncoder.encode(`id: 100\ndata: ${JSON.stringify(scopeChanged)}\n\n`),
      );

      await vi.waitFor(() => {
        expect(received).toHaveLength(2);
      });
      expect(received).toEqual([changed, scopeChanged]);
      expect(setLastEventId).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalled();

      throwingUnsub();
      goodUnsub();
      sseController.enqueue(
        sseEncoder.encode(`data: ${JSON.stringify(changed)}\n\n`),
      );
      await Promise.resolve();
      expect(received).toHaveLength(2);
    } finally {
      await browser.close();
    }
  });

  it("rejects malformed files.changed SSE frames in FetchDaemonEventStream", async () => {
    const errors: Error[] = [];
    const received: unknown[] = [];
    const sseEncoder = new TextEncoder();
    const stream = new FetchDaemonEventStream({
      baseUrl: "http://daemon.test",
      clientId: "client-1",
      token: "secret",
      fetch: (): Promise<Response> =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(ctrl): void {
                ctrl.enqueue(
                  sseEncoder.encode(
                    'data: {"type":"hello","clientId":"client-1"}\n\n',
                  ),
                );
                ctrl.enqueue(
                  sseEncoder.encode(
                    'data: {"type":"files.changed","sessionId":"root","root":"invalid"}\n\n',
                  ),
                );
              },
            }),
          ),
        ),
    });
    try {
      await stream.start({
        onEvent: (event) => {
          received.push(event.payload);
        },
        onError: (error) => {
          errors.push(error);
        },
      });
      await vi.waitFor(() => {
        expect(errors.length).toBeGreaterThanOrEqual(1);
      });
      expect(errors[0]?.message).toContain("files.changed");
      expect(
        received.some(
          (payload) => (payload as { type?: string }).type === "files.changed",
        ),
      ).toBe(false);
    } finally {
      await stream.close();
    }
  });
});

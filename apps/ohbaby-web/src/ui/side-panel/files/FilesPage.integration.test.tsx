// @vitest-environment jsdom
import { act, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DirectoryEntry,
  DirectoryListing,
  UiBackendClient,
  UiEvent,
  UiEventHandler,
} from "ohbaby-sdk";
import type {
  FilePreviewContent,
  FileRequest,
  SessionFilesApi,
} from "../../../api/daemon/session-files.js";
import { FilesPage } from "./FilesPage.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of mounted.splice(0)) cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NOW_MS = Date.now();
const FILE_GENERATION = "gen-1";

function entry(
  path: string,
  patch: Partial<DirectoryEntry> = {},
): DirectoryEntry {
  const slash = path.lastIndexOf("/");
  const name = slash < 0 ? path : path.slice(slash + 1);
  return {
    name,
    path,
    kind: "file",
    size: 1200,
    modifiedAt: NOW_MS,
    ...patch,
  };
}

function listingOf(
  entries: readonly DirectoryEntry[],
  fileGeneration = FILE_GENERATION,
): DirectoryListing {
  return {
    root: "session",
    dir: "",
    workspaceBound: false,
    fileGeneration,
    rootLabel: "Session",
    rootPath: "/tmp/root/scratch",
    entries,
    truncated: false,
  };
}

function textContent(text: string, path = "file.txt"): FilePreviewContent {
  return {
    kind: "text",
    fileGeneration: FILE_GENERATION,
    path,
    size: text.length,
    modifiedAt: NOW_MS,
    text,
  };
}

function imageContent(url: string, path = "shot.png"): FilePreviewContent {
  return {
    kind: "image",
    fileGeneration: FILE_GENERATION,
    path,
    mimeType: "image/png",
    size: 1200,
    modifiedAt: NOW_MS,
    url,
  };
}

function codedError(code: string, status: number): Error {
  return Object.assign(new Error(code), { code, status });
}

function fakeClient(): {
  readonly client: UiBackendClient;
  readonly emit: (event: UiEvent) => void;
} {
  const handlers = new Set<UiEventHandler>();
  return {
    client: {
      subscribeEvents: (handler: UiEventHandler) => {
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
        };
      },
    } as unknown as UiBackendClient,
    emit: (event): void => {
      for (const handler of handlers) handler(event);
    },
  };
}

function Harness(props: {
  readonly api: SessionFilesApi;
  readonly client: UiBackendClient;
}): ReactElement {
  const [path, setPath] = useState<string>();
  return (
    <FilesPage
      api={props.api}
      client={props.client}
      rootSessionId="root"
      selectedPath={path}
      onSelect={setPath}
    />
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 8; index++) await Promise.resolve();
  });
}

async function render(
  api: SessionFilesApi,
  client: UiBackendClient,
): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<Harness api={api} client={client} />);
    await Promise.resolve();
  });
  await settle();
  mounted.push(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });
  return container;
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) =>
      candidate.textContent.includes(text) ||
      candidate.getAttribute("aria-label") === text,
  );
  if (!found) throw new Error(`No button "${text}"`);
  return found;
}

async function click(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.click();
    await Promise.resolve();
  });
  await settle();
}

function api(
  files: () => readonly DirectoryEntry[],
  read: (path: string) => Promise<FilePreviewContent>,
): SessionFilesApi & {
  readonly scope: ReturnType<typeof vi.fn>;
  readonly list: ReturnType<typeof vi.fn>;
  readonly read: ReturnType<typeof vi.fn>;
} {
  return {
    scope: vi.fn((rootSessionId: string) =>
      Promise.resolve({
        sessionId: rootSessionId,
        workspaceBound: false,
        workspaceDirectory: null,
        fileGeneration: FILE_GENERATION,
        sessionRootPath: `/tmp/${rootSessionId}/scratch`,
      }),
    ),
    list: vi.fn((request: FileRequest) =>
      Promise.resolve(listingOf(files(), request.fileGeneration)),
    ),
    read: vi.fn((request: FileRequest) => read(request.path)),
    download: () => Promise.reject(new Error("unused")),
    watch: () =>
      Promise.resolve({ activeCount: 0, skippedMissing: [], rejected: [] }),
    open: () => Promise.resolve(),
    openTargets: () =>
      Promise.resolve({
        platform: "darwin",
        editors: [],
        revealLabel: null,
      }),
    subscribe: () => () => undefined,
  };
}

describe("Files page", () => {
  it("lists scratch files with their folder and size, in the server's order", async () => {
    const files = api(
      () => [entry("build.log", { size: 5500 }), entry("reports/review.md")],
      () => Promise.reject(new Error("unused")),
    );
    const view = await render(files, fakeClient().client);
    const rows = [...view.querySelectorAll(".ohb-file-row")];
    expect(rows.map((row) => row.getAttribute("data-file-path"))).toEqual([
      "build.log",
      "reports/review.md",
    ]);
    expect(rows[0]?.textContent).toContain("5.4 KB");
    expect(rows[1]?.querySelector("small")?.textContent).toBe("reports");
    expect(files.list).toHaveBeenCalledTimes(1);
    const listRequest = files.list.mock.calls[0]?.[0] as FileRequest;
    expect(listRequest).toMatchObject({
      rootSessionId: "root",
      fileGeneration: FILE_GENERATION,
      root: "session",
      path: "",
    });
    expect(listRequest.signal).toBeInstanceOf(AbortSignal);
  });

  it("explains an empty scratch folder", async () => {
    const view = await render(
      api(
        () => [],
        () => Promise.reject(new Error("unused")),
      ),
      fakeClient().client,
    );
    expect(view.textContent).toContain("No files yet");
    expect(view.textContent).toContain("stay out of your workspace");
  });

  it("renders markdown, shows its numbered source, and returns focus to the row", async () => {
    const view = await render(
      api(
        () => [entry("notes/plan.md")],
        (path) => Promise.resolve(textContent("# Plan\n\nShip it\n", path)),
      ),
      fakeClient().client,
    );
    await click(button(view, "plan.md"));
    expect(view.querySelector(".ohb-file-markdown h1")?.textContent).toBe(
      "Plan",
    );
    expect(
      view.querySelector(".ohb-file-preview-title p")?.textContent,
    ).toContain("notes · 1.2 KB");
    await click(button(view, "Source"));
    expect(
      [...view.querySelectorAll(".ohb-file-line")].map(
        (line) => line.textContent,
      ),
    ).toEqual(["# Plan\n", "\n", "Ship it\n"]);
    await click(button(view, "Back to files"));
    expect(document.activeElement?.getAttribute("data-file-path")).toBe(
      "notes/plan.md",
    );
  });

  it("shows an image from its object URL and revokes it on leaving", async () => {
    // jsdom has no object URLs; the page only needs revoke to exist.
    const revoke = vi.fn();
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revoke,
    });
    const view = await render(
      api(
        () => [entry("shot.png")],
        (path) => Promise.resolve(imageContent("blob:shot", path)),
      ),
      fakeClient().client,
    );
    await click(button(view, "shot.png"));
    expect(view.querySelector(".ohb-file-image img")?.getAttribute("src")).toBe(
      "blob:shot",
    );
    await click(button(view, "Back to files"));
    expect(revoke).toHaveBeenCalledWith("blob:shot");
  });

  it("says why a file cannot be shown, and retries other failures", async () => {
    let outcome: () => Promise<FilePreviewContent> = () =>
      Promise.resolve({
        kind: "binary",
        fileGeneration: FILE_GENERATION,
        path: "a.zip",
        size: 3_400_000,
        modifiedAt: NOW_MS,
      });
    const files = api(
      () => [entry("a.zip", { size: 3_400_000 })],
      () => outcome(),
    );
    const view = await render(files, fakeClient().client);
    await click(button(view, "a.zip"));
    expect(view.textContent).toContain("No preview for this file type");
    expect(view.textContent).toContain("a.zip · 3.2 MB");

    await click(button(view, "Back to files"));
    outcome = (): Promise<FilePreviewContent> =>
      Promise.resolve({
        kind: "too-large",
        fileGeneration: FILE_GENERATION,
        path: "a.zip",
        size: 3_400_000,
        modifiedAt: NOW_MS,
      });
    await click(button(view, "a.zip"));
    expect(view.textContent).toContain("Text previews stop at 1 MB");

    await click(button(view, "Back to files"));
    outcome = (): Promise<FilePreviewContent> =>
      Promise.reject(new Error("disk unplugged"));
    await click(button(view, "a.zip"));
    expect(view.textContent).toContain("Couldn't open this file");
    const reads = files.read.mock.calls.length;
    await click(button(view, "Try again"));
    expect(files.read.mock.calls.length).toBe(reads + 1);
  });

  it("re-reads the list after a run changes, and the preview when its file changed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let current = [entry("log.txt", { size: 10 })];
    let text = "first";
    const files = api(
      () => current,
      (path) => Promise.resolve(textContent(text, path)),
    );
    const { client, emit } = fakeClient();
    const view = await render(files, client);
    await click(button(view, "log.txt"));
    expect(view.querySelector(".ohb-file-text")?.textContent).toBe("first\n");

    current = [entry("log.txt", { size: 20 })];
    text = "second";
    // A burst of run updates costs one list read.
    act(() => {
      emit({ type: "run.updated" } as UiEvent);
      emit({ type: "run.updated" } as UiEvent);
    });
    expect(files.list).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    await settle();
    expect(files.list).toHaveBeenCalledTimes(2);
    expect(view.querySelector(".ohb-file-text")?.textContent).toBe("second\n");
  });

  it("says so when the open file left the folder", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let current = [entry("gone.txt")];
    const { client, emit } = fakeClient();
    const view = await render(
      api(
        () => current,
        (path) => Promise.resolve(textContent("bye", path)),
      ),
      client,
    );
    await click(button(view, "gone.txt"));
    current = [];
    act(() => {
      emit({ type: "run.updated" } as UiEvent);
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    await settle();
    expect(view.textContent).toContain("This file is no longer here");
  });

  it("keeps the last list when a refresh fails, with a retry", async () => {
    let fail = false;
    const files: SessionFilesApi & { list: ReturnType<typeof vi.fn> } = {
      ...api(
        () => [entry("a.txt")],
        () => Promise.reject(new Error("unused")),
      ),
      list: vi.fn((request: FileRequest) =>
        fail
          ? Promise.reject(new Error("Failed to fetch"))
          : Promise.resolve(
              listingOf([entry("a.txt")], request.fileGeneration),
            ),
      ),
    };
    const view = await render(files, fakeClient().client);
    fail = true;
    await click(button(view, "Refresh files"));
    expect(view.textContent).toContain("Can't reach your services");
    expect(view.querySelector("[data-file-path='a.txt']")).not.toBeNull();
    fail = false;
    await click(button(view, "Retry"));
    expect(view.textContent).not.toContain("Can't reach your services");
  });

  it("re-reads the list when a read finds the file gone, and focuses the list on return", async () => {
    let current = [entry("old.txt")];
    const files = api(
      () => current,
      () => Promise.reject(codedError("FILE_NOT_FOUND", 404)),
    );
    const view = await render(files, fakeClient().client);
    current = [];
    await click(button(view, "old.txt"));
    expect(view.textContent).toContain("This file is no longer here");
    expect(files.list).toHaveBeenCalledTimes(2);
    expect(files.read).toHaveBeenCalledTimes(1);
    await click(button(view, "Back to files"));
    expect(view.querySelector("[data-file-path]")).toBeNull();
    expect(document.activeElement?.classList.contains("ohb-files-page")).toBe(
      true,
    );
  });

  it("refreshes after reconnect, but not when the connection drops", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let current = [entry("before.txt")];
    const files = api(
      () => current,
      () => Promise.reject(new Error("unused")),
    );
    const { client, emit } = fakeClient();
    const view = await render(files, client);
    const resync = {
      type: "session.resync-required" as const,
      runtimeEpoch: "epoch",
      sessionId: "root",
      bindingGeneration: 1,
      connectionGeneration: 2,
    };
    await act(async () => {
      emit({ ...resync, disconnected: true });
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(files.list).toHaveBeenCalledTimes(1);
    current = [entry("after.txt")];
    await act(async () => {
      emit({ ...resync, disconnected: false });
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    await settle();
    expect(view.querySelector("[data-file-path='after.txt']")).not.toBeNull();
    expect(view.querySelector("[data-file-path='before.txt']")).toBeNull();
  });

  it("releases a late image from the previous root without replacing the new preview", async () => {
    const revoke = vi.fn();
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revoke,
    });
    let finishList!: (listing: DirectoryListing) => void;
    let finishImage!: (content: FilePreviewContent) => void;
    const oldList = new Promise<DirectoryListing>((resolve) => {
      finishList = resolve;
    });
    const oldImage = new Promise<FilePreviewContent>((resolve) => {
      finishImage = resolve;
    });
    const signals: AbortSignal[] = [];
    const files: SessionFilesApi = {
      ...api(
        () => [],
        () => Promise.reject(new Error("unused")),
      ),
      list: (request) => {
        if (request.rootSessionId === "old") {
          if (request.signal) signals.push(request.signal);
          return oldList;
        }
        return Promise.resolve(
          listingOf([entry("current.txt")], request.fileGeneration),
        );
      },
      read: (request) => {
        if (request.rootSessionId === "old") {
          if (request.signal) signals.push(request.signal);
          return oldImage;
        }
        return Promise.resolve(textContent("Current root", request.path));
      },
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    mounted.push(() => {
      act(() => {
        root.unmount();
      });
      container.remove();
    });
    const { client } = fakeClient();
    const show = async (id: string, path: string): Promise<void> => {
      await act(async () => {
        // SidePanelPage keys FilesPage by rootSessionId when the chat changes.
        root.render(
          <FilesPage
            key={id}
            api={files}
            client={client}
            rootSessionId={id}
            selectedPath={path}
            onSelect={() => undefined}
          />,
        );
        await Promise.resolve();
      });
      await settle();
    };
    await show("old", "previous.png");
    await show("new", "current.txt");
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await act(async () => {
      // A transport can finish despite abort; the disposed reader owns cleanup.
      finishList(listingOf([entry("previous.png")]));
      finishImage(imageContent("blob:previous-root", "previous.png"));
      await Promise.resolve();
    });
    await settle();
    expect(revoke).toHaveBeenCalledWith("blob:previous-root");
    expect(container.querySelector(".ohb-file-text")?.textContent).toBe(
      "Current root\n",
    );
    expect(container.textContent).not.toContain("previous.png");
    expect(container.querySelector("img")).toBeNull();
  });
});

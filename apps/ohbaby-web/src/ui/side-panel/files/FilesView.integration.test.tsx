// @vitest-environment jsdom
import { act, useEffect, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  FilesSseEvent,
  DirectoryEntry,
  ExternalOpenCapabilities,
  FileRoot,
  UiBackendClient,
  UiSessionFileScope,
} from "ohbaby-sdk";
import type {
  FilePreviewContent,
  FileRequest,
  SessionFilesApi,
} from "../../../api/daemon/session-files.js";
import { FilesView } from "./FilesView.js";
import { FilesStore } from "./files-store.js";
import type { FilesTabState } from "./files-tab.js";
import type { ViewerAction } from "./FileViewer.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const GENERATION = "g1";
const mounted: (() => void)[] = [];
let pageWidth = 900;

beforeEach(() => {
  pageWidth = 900;
  // jsdom lays nothing out; the page measures itself to pick one or two columns.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, pageWidth, 600),
  );
});

afterEach(() => {
  for (const cleanup of mounted.splice(0)) cleanup();
  vi.restoreAllMocks();
});

function file(
  path: string,
  patch: Partial<DirectoryEntry> = {},
): DirectoryEntry {
  return {
    name: path.slice(path.lastIndexOf("/") + 1),
    path,
    kind: "file",
    size: 1200,
    modifiedAt: 0,
    ...patch,
  };
}

function folder(path: string): DirectoryEntry {
  return file(path, { kind: "directory", size: 0 });
}

function text(path: string, body: string): FilePreviewContent {
  return {
    kind: "text",
    fileGeneration: GENERATION,
    path,
    size: body.length,
    modifiedAt: 0,
    text: body,
  };
}

function codedError(status: number, code: string): Error {
  return Object.assign(new Error(code), { status, code });
}

type Tree = Partial<
  Record<FileRoot, Record<string, readonly DirectoryEntry[]>>
>;

/** A daemon that answers at once from `tree` and `contents`. */
function fakeApi(input: {
  readonly workspaceDirectory?: string | null;
  readonly tree: Tree;
  readonly contents?: Record<string, FilePreviewContent>;
  readonly listError?: (request: FileRequest) => Error | undefined;
}): SessionFilesApi & {
  readonly list: ReturnType<typeof vi.fn>;
  readonly read: ReturnType<typeof vi.fn>;
  /** Another page moved the chat: a new generation, announced over SSE. */
  move(directory: string): void;
} {
  let workspaceDirectory =
    input.workspaceDirectory === undefined
      ? "/work/repo"
      : input.workspaceDirectory;
  let generation = GENERATION;
  let handler: ((event: FilesSseEvent) => void) | undefined;
  return {
    move: (directory) => {
      workspaceDirectory = directory;
      generation = `${generation}+`;
      handler?.({
        type: "files.scope-changed",
        sessionId: "root",
        fileGeneration: generation,
        workspaceDirectory: directory,
        timestamp: 0,
      });
    },
    scope: (sessionId) =>
      Promise.resolve({
        sessionId,
        workspaceBound: workspaceDirectory !== null,
        workspaceDirectory,
        fileGeneration: generation,
        sessionRootPath: "/data/root/scratch",
      } satisfies UiSessionFileScope),
    list: vi.fn((request: FileRequest) => {
      const error = input.listError?.(request);
      if (error) return Promise.reject(error);
      const entries = input.tree[request.root]?.[request.path];
      if (!entries) return Promise.reject(codedError(404, "FILE_NOT_FOUND"));
      return Promise.resolve({
        root: request.root,
        dir: request.path,
        workspaceBound: workspaceDirectory !== null,
        fileGeneration: generation,
        rootLabel: "repo",
        rootPath:
          request.root === "workspace" ? "/work/repo" : "/data/root/scratch",
        entries,
        truncated: false,
      });
    }),
    read: vi.fn((request: FileRequest) => {
      const content = input.contents?.[`${request.root}:${request.path}`];
      return content
        ? Promise.resolve(content)
        : Promise.reject(codedError(404, "FILE_NOT_FOUND"));
    }),
    download: () => Promise.reject(new Error("unused")),
    watch: () =>
      Promise.resolve({ activeCount: 0, skippedMissing: [], rejected: [] }),
    open: () => Promise.resolve(),
    openTargets: () =>
      Promise.resolve({ platform: "darwin", editors: [], revealLabel: null }),
    subscribe: (next) => {
      handler = next;
      return () => {
        handler = undefined;
      };
    },
  };
}

const client = {
  subscribeEvents: () => () => undefined,
} as unknown as UiBackendClient;

function Harness(props: {
  readonly api: SessionFilesApi;
  readonly initial: FilesTabState;
  readonly onState: (state: FilesTabState) => void;
  readonly onDownload: (ref: ViewerAction) => void;
  readonly targets?: ExternalOpenCapabilities;
  readonly onOpenIn?: (
    ref: ViewerAction,
    target: string,
    label: string,
  ) => void;
  readonly onCopy?: (text: string) => void;
}): ReactElement {
  const [store] = useState(() => new FilesStore(props.api, client, "root"));
  const [state, setState] = useState(props.initial);
  useEffect(
    () => (): void => {
      store.dispose();
    },
    [store],
  );
  return (
    <FilesView
      store={store}
      state={state}
      onChange={(next) => {
        props.onState(next);
        setState(next);
      }}
      onDownload={props.onDownload}
      targets={props.targets}
      onOpenIn={props.onOpenIn}
      onCopy={props.onCopy}
    />
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 12; index++) await Promise.resolve();
  });
}

async function render(
  api: SessionFilesApi,
  initial: FilesTabState = {},
  menu: {
    readonly targets?: ExternalOpenCapabilities;
    readonly onOpenIn?: (
      ref: ViewerAction,
      target: string,
      label: string,
    ) => void;
    readonly onCopy?: (text: string) => void;
  } = {},
): Promise<{
  readonly view: HTMLElement;
  readonly state: () => FilesTabState;
  readonly onDownload: ReturnType<typeof vi.fn>;
}> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let latest = initial;
  const onDownload = vi.fn();
  await act(async () => {
    root.render(
      <Harness
        api={api}
        initial={initial}
        onState={(next) => {
          latest = next;
        }}
        onDownload={onDownload}
        {...menu}
      />,
    );
    await Promise.resolve();
  });
  await settle();
  mounted.push(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });
  return { view: container, state: () => latest, onDownload };
}

function row(view: HTMLElement, path: string): HTMLElement {
  const found = view.querySelector<HTMLElement>(
    `[role="treeitem"][data-path="${path}"]`,
  );
  if (!found) throw new Error(`No row ${path}`);
  return found;
}

function button(view: HTMLElement, name: string): HTMLButtonElement {
  const found = [...view.querySelectorAll("button")].find(
    (candidate) =>
      candidate.textContent.trim() === name ||
      candidate.getAttribute("aria-label") === name,
  );
  if (!found) throw new Error(`No button ${name}`);
  return found;
}

async function click(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.click();
    await Promise.resolve();
  });
  await settle();
}

describe("Files view", () => {
  it("shows the project tree with folders first and previews a file beside it", async () => {
    const api = fakeApi({
      tree: {
        workspace: {
          "": [file("README.md"), folder(".git"), folder("src")],
        },
      },
      contents: { "workspace:README.md": text("README.md", "plain notes") },
    });
    const { view, state } = await render(api);
    const rows = [...view.querySelectorAll('[role="treeitem"]')].map((item) =>
      item.getAttribute("data-path"),
    );
    expect(rows).toEqual(["src", "README.md"]);
    expect(api.list.mock.calls[0]?.[0]).toMatchObject({
      root: "workspace",
      path: "",
      fileGeneration: GENERATION,
    });

    await click(row(view, "README.md"));
    expect(state().preview).toEqual({ root: "workspace", path: "README.md" });
    expect(view.querySelector(".ohb-file-viewer")?.textContent).toContain(
      "plain notes",
    );
    // Wide: the tree stays beside the preview.
    expect(view.querySelector('[role="tree"]')).not.toBeNull();
  });

  it("shows session files when the chat has no project", async () => {
    const api = fakeApi({
      workspaceDirectory: null,
      tree: { session: { "": [file("build.log")] } },
    });
    const { view } = await render(api, { root: "workspace" });
    expect(view.querySelector(".ohb-root-picker.is-static")?.textContent).toBe(
      "Session files",
    );
    expect(api.list.mock.calls[0]?.[0]).toMatchObject({ root: "session" });
    expect(row(view, "build.log")).toBeTruthy();
  });

  it("opens relative Markdown links in the panel and others in a new tab, without images", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const api = fakeApi({
      tree: {
        workspace: {
          "": [folder("docs")],
          docs: [file("docs/guide.md"), file("docs/next.md")],
        },
      },
      contents: {
        "workspace:docs/guide.md": text(
          "docs/guide.md",
          "[next](./next.md) [site](https://example.com)\n\n![shot](https://example.com/x.png)",
        ),
        "workspace:docs/next.md": text("docs/next.md", "second page"),
      },
    });
    const { view, state } = await render(api, {
      preview: { root: "workspace", path: "docs/guide.md" },
      expandedByRoot: { workspace: ["docs"] },
    });
    const markdown = view.querySelector(".ohb-file-markdown");
    expect(markdown?.querySelector("img")).toBeNull();
    const links = [...(markdown?.querySelectorAll("a") ?? [])];

    const external = links.find((link) => link.textContent === "site");
    if (!external) throw new Error("no external link");
    await click(external);
    expect(open).toHaveBeenCalledWith(
      "https://example.com/",
      "_blank",
      "noopener,noreferrer",
    );

    const relative = links.find((link) => link.textContent === "next");
    if (!relative) throw new Error("no relative link");
    await click(relative);
    expect(state().preview).toEqual({
      root: "workspace",
      path: "docs/next.md",
    });
    expect(view.querySelector(".ohb-file-viewer")?.textContent).toContain(
      "second page",
    );
  });

  it("never reads through a link that points outside the folder", async () => {
    const api = fakeApi({
      tree: {
        workspace: {
          "": [
            file("outside", { kind: "symlink", symlinkTargetKind: "outside" }),
          ],
        },
      },
    });
    const { view } = await render(api);
    await click(row(view, "outside"));
    expect(view.querySelector(".ohb-file-viewer")?.textContent).toContain(
      "This link points outside the folder, so it can't be previewed.",
    );
    expect(api.read).not.toHaveBeenCalled();
  });

  it("offers session files when the project folder is gone", async () => {
    const api = fakeApi({
      tree: { session: { "": [file("notes.md")] } },
    });
    const { view, state } = await render(api);
    expect(view.textContent).toContain("This project folder can't be found.");
    await click(button(view, "Show session files"));
    expect(state().root).toBe("session");
    expect(row(view, "notes.md")).toBeTruthy();
  });

  it("uses one column in a narrow panel and goes back to the tree", async () => {
    pageWidth = 420;
    const api = fakeApi({
      tree: { workspace: { "": [file("a.ts")] } },
      contents: { "workspace:a.ts": text("a.ts", "const a = 1;") },
    });
    const { view } = await render(api);
    expect(view.querySelector(".ohb-file-viewer")).toBeNull();

    await click(row(view, "a.ts"));
    expect(view.querySelector('[role="tree"]')).toBeNull();
    expect(view.querySelector(".ohb-file-viewer")?.textContent).toContain(
      "const a = 1;",
    );

    await click(button(view, "Back to files"));
    expect(view.querySelector('[role="tree"]')).not.toBeNull();
    // The keyboard lands on the file it left, ready for the arrow keys.
    expect(document.activeElement).toBe(row(view, "a.ts"));
  });

  it("explains a file it can't preview and still offers the download", async () => {
    const api = fakeApi({
      tree: { workspace: { "": [file("app.bin", { size: 4096 })] } },
      contents: {
        "workspace:app.bin": {
          kind: "binary",
          fileGeneration: GENERATION,
          path: "app.bin",
          size: 4096,
          modifiedAt: 0,
        },
      },
    });
    const { view, onDownload } = await render(api, {
      preview: { root: "workspace", path: "app.bin" },
    });
    expect(view.textContent).toContain("This file can't be previewed.");
    await click(button(view, "Download"));
    expect(onDownload).toHaveBeenCalledWith({
      root: "workspace",
      path: "app.bin",
    });
  });

  it("copies an entry's paths and opens it in the apps this machine has", async () => {
    const onCopy = vi.fn();
    const onOpenIn = vi.fn();
    const api = fakeApi({
      tree: {
        workspace: { "": [folder("docs")], docs: [file("docs/a.md")] },
      },
    });
    const { view } = await render(
      api,
      { expandedByRoot: { workspace: ["docs"] } },
      {
        targets: {
          platform: "darwin",
          editors: [{ id: "cursor", label: "Cursor" }],
          revealLabel: "Show in Finder",
        },
        onCopy,
        onOpenIn,
      },
    );
    const entry = row(view, "docs/a.md");
    act(() => {
      entry.focus();
    });
    await act(async () => {
      entry.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    const items = (): string[] =>
      [...document.querySelectorAll("[role='menuitem']")].map((item) =>
        item.textContent.trim(),
      );
    expect(items()).toEqual(["Open in", "Copy"]);

    await click(button(document.body, "Copy"));
    expect(items()).toEqual([
      "Open in",
      "Copy",
      "Absolute path",
      "Relative path",
      "Filename",
    ]);
    await click(button(document.body, "Absolute path"));
    expect(onCopy).toHaveBeenCalledWith("/work/repo/docs/a.md");
    expect(document.querySelector(".ohb-menu")).toBeNull();
    expect(document.activeElement).toBe(entry);

    await act(async () => {
      entry.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "F10",
          shiftKey: true,
          bubbles: true,
        }),
      );
      await Promise.resolve();
    });
    await click(button(document.body, "Open in"));
    expect(items().slice(2)).toEqual(["Finder", "Cursor"]);
    await click(button(document.body, "Cursor"));
    expect(onOpenIn).toHaveBeenCalledWith(
      { root: "workspace", path: "docs/a.md" },
      "cursor",
      "Cursor",
    );
  });

  it("closes an open menu once the chat moves to another project", async () => {
    const onCopy = vi.fn();
    const api = fakeApi({ tree: { workspace: { "": [file("README.md")] } } });
    const { view } = await render(api, {}, { onCopy });
    await act(async () => {
      row(view, "README.md").dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(document.querySelector(".ohb-menu")).not.toBeNull();

    act(() => {
      api.move("/work/other");
    });
    await settle();
    expect(document.querySelector(".ohb-menu")).toBeNull();
    expect(onCopy).not.toHaveBeenCalled();
  });

  it("leaves only Copy when no external app can be opened", async () => {
    const api = fakeApi({ tree: { workspace: { "": [file("a.ts")] } } });
    const { view } = await render(
      api,
      {},
      {
        targets: { platform: "linux", editors: [], revealLabel: null },
      },
    );
    await act(async () => {
      row(view, "a.ts").dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(
      [...document.querySelectorAll("[role='menuitem']")].map((item) =>
        item.textContent.trim(),
      ),
    ).toEqual(["Copy"]);
  });
});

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
  readonly additionalWorkspaceDirectories?: readonly string[];
  readonly tree: Tree;
  readonly contents?: Record<string, FilePreviewContent>;
  readonly scopeError?: Error;
  readonly rootPath?: string;
  readonly listError?: (
    request: Parameters<SessionFilesApi["list"]>[0],
  ) => Error | undefined;
  readonly readError?: (request: FileRequest) => Error | undefined;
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
    move: (directory): void => {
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
    owner: () =>
      Promise.resolve({
        here: true,
        workspaceDirectory,
        additionalWorkspaceDirectories: [],
      }),
    scope: (sessionId: string): Promise<UiSessionFileScope> => {
      if (input.scopeError) return Promise.reject(input.scopeError);
      return Promise.resolve({
        sessionId,
        workspaceBound: workspaceDirectory !== null,
        workspaceDirectory,
        additionalWorkspaceDirectories: input.additionalWorkspaceDirectories,
        fileGeneration: generation,
        sessionRootPath: "/data/root/scratch",
      } satisfies UiSessionFileScope);
    },
    list: vi.fn<SessionFilesApi["list"]>((request) => {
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
          request.root === "workspace"
            ? (input.rootPath ?? "/work/repo")
            : "/data/root/scratch",
        entries,
        truncated: false,
      });
    }),
    read: vi.fn((request: FileRequest) => {
      const error = input.readError?.(request);
      if (error) return Promise.reject(error);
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
  subscribeEvents: (): (() => void) => (): void => undefined,
} as unknown as UiBackendClient;

function Harness(props: {
  readonly remote?: boolean;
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
  const [store] = useState(
    () => new FilesStore(props.api, client, "root", props.remote),
  );
  const [state, setState] = useState(props.initial);
  useEffect(() => {
    if (props.remote && state.preview)
      store.retainPreviews([state.preview], state.preview);
  }, [store, props.remote, state.preview]);
  useEffect(() => {
    if (!props.remote) return;
    store.setVisible(true);
    store.setWatches([
      { root: "workspace", dir: "" },
      { root: "workspace", dir: "link" },
    ]);
  }, [store, props.remote]);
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
    readonly remote?: boolean;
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
  it("auto-renders Markdown through 1 MiB and lets the user render larger files", async () => {
    const limit = 1024 * 1024;
    const body = "# Title\n\n" + "文".repeat(349520) + "\n\nFinal";
    expect(new TextEncoder().encode(body)).toHaveLength(limit);
    const api = fakeApi({
      tree: { workspace: { "": [file("a.md"), file("b.markdown")] } },
      contents: {
        "workspace:a.md": { ...text("a.md", body), size: limit },
        "workspace:b.markdown": {
          ...text("b.markdown", body + "!"),
          size: limit + 1,
        },
      },
    });
    const { view } = await render(api, {
      preview: { root: "workspace", path: "a.md" },
    });
    expect(view.querySelector(".ohb-file-markdown h1")?.textContent).toBe(
      "Title",
    );
    await click(row(view, "b.markdown"));
    expect(view.querySelector(".ohb-file-markdown")).toBeNull();
    expect(view.querySelector(".ohb-file-text")?.textContent).toBe(body + "!");
    await click(button(view, "Show rendered"));
    expect(view.querySelector(".ohb-file-markdown")?.textContent).toContain(
      "Final!",
    );
    await click(button(view, "Show source"));
    expect(view.querySelector(".ohb-file-text")?.textContent).toBe(body + "!");
  });

  it("keeps rendering edits after switching a small Markdown line link to preview", async () => {
    const contents = { "workspace:guide.md": text("guide.md", "# Before") };
    const api = fakeApi({
      tree: { workspace: { "": [file("guide.md")] } },
      contents,
    });
    const { view } = await render(
      api,
      { preview: { root: "workspace", path: "guide.md", line: 1 } },
      { remote: true },
    );
    await click(button(view, "Show rendered"));
    contents["workspace:guide.md"] = text("guide.md", "# After");
    await click(button(view, "Refresh files"));
    expect(view.querySelector(".ohb-file-markdown h1")?.textContent).toBe(
      "After",
    );
  });

  it("keeps the full large text but creates a DOM row only for a linked line", async () => {
    const body = "x\n".repeat(524288) + "target\nend";
    const api = fakeApi({
      tree: { workspace: { "": [file("log.txt")] } },
      contents: { "workspace:log.txt": text("log.txt", body) },
    });
    const { view } = await render(api, {
      preview: { root: "workspace", path: "log.txt", line: 524289 },
    });
    expect(view.querySelector(".ohb-file-text")?.textContent).toBe(body);
    expect(view.querySelectorAll(".ohb-file-text [data-line]")).toHaveLength(1);
    expect(view.querySelector(".is-line-target")?.textContent).toBe("target\n");
  });

  it("lists every selected folder before Session files and browses the chosen one", async () => {
    const api = fakeApi({
      workspaceDirectory: "/work/frontend/src",
      additionalWorkspaceDirectories: ["/work/backend/src"],
      tree: { workspace: { "": [file("index.ts")] } },
    });
    const { view, state } = await render(api);
    const trigger = view.querySelector<HTMLElement>(".ohb-root-picker");
    if (!trigger) throw new Error("no root picker");
    await click(trigger);
    const items = [
      ...document.querySelectorAll<HTMLElement>("[role='menuitem']"),
    ];
    expect(items.map((item) => item.textContent)).toEqual([
      "frontend/srcWorkspace",
      "backend/src",
      "Session files",
    ]);
    expect(items[1]?.title).toBe("/work/backend/src");
    await click(items[1]);
    expect(state()).toMatchObject({
      root: "workspace",
      workspace: "/work/backend/src",
    });
    expect(api.list.mock.calls.at(-1)?.[0]).toMatchObject({
      workspace: "/work/backend/src",
    });
  });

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
    expect(state().preview).toEqual({
      root: "workspace",
      path: "README.md",
      workspace: "/work/repo",
    });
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
      workspace: "/work/repo",
    });
    expect(view.querySelector(".ohb-file-viewer")?.textContent).toContain(
      "second page",
    );
  });

  it("opens Windows-relative Markdown links and images from the document's directory", async () => {
    const api = fakeApi({
      workspaceDirectory: String.raw`C:\work\repo`,
      rootPath: String.raw`C:\work\repo`,
      tree: {
        workspace: {
          "": [folder("docs")],
          docs: [file("docs/guide.md"), file("docs/next page %#.md")],
        },
      },
      contents: {
        "workspace:docs/guide.md": text(
          "docs/guide.md",
          [
            String.raw`[next](<.\next page %25%23.md>)`,
            String.raw`![setup](.\images\setup.png)`,
            "![outside](..%5C..%5Coutside.png)",
            "![rooted](%5Coutside.png)",
            "![share](%5C%5Cserver%5Cshare%5Coutside.png)",
          ].join("\n\n"),
        ),
        "workspace:docs/next page %#.md": text(
          "docs/next page %#.md",
          "# Windows file",
        ),
        "workspace:docs/images/setup.png": {
          kind: "image",
          fileGeneration: GENERATION,
          path: "docs/images/setup.png",
          mimeType: "image/png",
          size: 120,
          modifiedAt: 0,
          url: "blob:setup-png",
        },
      },
    });
    const { view, state } = await render(api, {
      preview: { root: "workspace", path: "docs/guide.md" },
    });
    await settle();

    expect(
      view.querySelector(".ohb-file-markdown img")?.getAttribute("src"),
    ).toBe("blob:setup-png");
    expect(api.read).toHaveBeenCalledTimes(3);
    expect(api.read).toHaveBeenCalledWith(
      expect.objectContaining({ path: "docs/images/setup.png" }),
    );
    expect(api.read).toHaveBeenCalledWith(
      expect.objectContaining({ root: "host", path: "C:/work/outside.png" }),
    );

    const link = view.querySelector<HTMLAnchorElement>(".ohb-file-markdown a");
    if (!link) throw new Error("no relative link");
    await click(link);
    expect(state().preview).toEqual({
      root: "workspace",
      path: "docs/next page %#.md",
      workspace: String.raw`C:\work\repo`,
    });
    expect(view.querySelector(".ohb-file-markdown h1")?.textContent).toBe(
      "Windows file",
    );
  });

  it.each([
    { workspaceDirectory: "C:\\work\\repo", expectedPath: "docs/guide.md" },
    { workspaceDirectory: "/work/repo", expectedPath: "DOCS/guide.md" },
  ])(
    "locates a mixed-case preview in the tree for $workspaceDirectory",
    async ({ workspaceDirectory, expectedPath }) => {
      const api = fakeApi({
        workspaceDirectory,
        tree: {
          workspace: {
            "": [folder("docs")],
            docs: [file("docs/guide.md")],
            DOCS: [file("DOCS/guide.md")],
          },
        },
        contents: {
          "workspace:docs/guide.md": text("docs/guide.md", "# Guide"),
          "workspace:DOCS/guide.md": text("DOCS/guide.md", "# Guide"),
        },
      });
      const { state, view } = await render(api, {
        preview: {
          root: "workspace",
          path: "DOCS/guide.md",
          line: 1,
          jumpToken: 1,
        },
        expandedByRoot: { workspace: ["DOCS"] },
      });
      await settle();

      expect(state().preview).toMatchObject({
        path: expectedPath,
        line: 1,
        jumpToken: 1,
      });
      const inTree = expectedPath === "docs/guide.md";
      expect(row(view, "docs").getAttribute("aria-expanded")).toBe(
        String(inTree),
      );
      if (inTree)
        expect(row(view, expectedPath).getAttribute("aria-selected")).toBe(
          "true",
        );
    },
  );

  it("keeps an expanded SSH link open across refresh until the target becomes a file", async () => {
    let directory = true;
    const api = fakeApi({
      tree: {
        workspace: {
          "": [file("link", { kind: "symlink" })],
          link: [file("link/a.md")],
        },
      },
      listError: ({ path }) =>
        path === "link" && !directory
          ? codedError(404, "FILE_NOT_FOUND")
          : undefined,
      readError: () =>
        directory ? codedError(400, "FILE_IS_DIRECTORY") : undefined,
      contents: { "workspace:link": text("link", "updated link") },
    });
    const { view } = await render(api, {}, { remote: true });
    await click(row(view, "link"));
    expect(row(view, "link/a.md")).toBeTruthy();
    await click(button(view, "Refresh files"));
    expect(row(view, "link").getAttribute("aria-expanded")).toBe("true");
    expect(row(view, "link/a.md")).toBeTruthy();
    directory = false;
    await click(button(view, "Refresh files"));
    expect(row(view, "link").hasAttribute("aria-expanded")).toBe(false);
    await click(row(view, "link"));
    expect(view.textContent).toContain("updated link");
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
      workspace: "/work/repo",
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
          editors: [{ id: "grok-build", label: "Grok Build" }],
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
    expect(items().slice(2)).toEqual(["Finder", "Grok Build"]);
    await click(button(document.body, "Grok Build"));
    expect(onOpenIn).toHaveBeenCalledWith(
      { root: "workspace", path: "docs/a.md", workspace: "/work/repo" },
      "grok-build",
      "Grok Build",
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

  it("L26-L28: jumps to and highlights target line, handles re-clicks and out-of-range, and opens Markdown with line in source view", async () => {
    const previousScroll = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      value: scrollSpy,
      configurable: true,
      writable: true,
    });
    try {
      const api = fakeApi({
        tree: {
          workspace: { "": [file("app.ts"), file("README.md")] },
        },
        contents: {
          "workspace:app.ts": text(
            "app.ts",
            Array.from({ length: 40 }, (_, i) => `line ${String(i + 1)}`).join(
              "\n",
            ),
          ),
          "workspace:README.md": text(
            "README.md",
            "# Title\n\nline 3\nline 4\nline 5",
          ),
        },
      });
      const { view } = await render(api, {
        root: "workspace",
        preview: { root: "workspace", path: "app.ts", line: 24, jumpToken: 1 },
      });
      const line24 = view.querySelector<HTMLElement>(
        '.ohb-file-line[data-line="24"]',
      );
      expect(line24?.classList.contains("is-line-target")).toBe(true);
      expect(scrollSpy).toHaveBeenCalled();

      // Markdown file opened with line starts in source view and highlights the target line.
      const mdView = await render(api, {
        root: "workspace",
        preview: {
          root: "workspace",
          path: "README.md",
          line: 3,
          jumpToken: 1,
        },
      });
      expect(
        mdView.view
          .querySelector('.ohb-file-line[data-line="3"]')
          ?.classList.contains("is-line-target"),
      ).toBe(true);
      expect(mdView.view.querySelector(".ohb-file-markdown")).toBeNull();

      // Line past EOF opens cleanly without crashing or highlighting.
      const oob = await render(api, {
        root: "workspace",
        preview: { root: "workspace", path: "app.ts", line: 999, jumpToken: 1 },
      });
      expect(oob.view.querySelector(".is-line-target")).toBeNull();
    } finally {
      if (previousScroll) {
        Object.defineProperty(
          HTMLElement.prototype,
          "scrollIntoView",
          previousScroll,
        );
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
      }
    }
  });

  it.each([
    { workspaceDirectory: "/work/repo", treeRoot: "workspace" },
    { workspaceDirectory: null, treeRoot: "session" },
  ])(
    "previews a host file with the $treeRoot tree untouched",
    async ({ workspaceDirectory, treeRoot }) => {
      const path = "/tmp/standalone/guide.md";
      const api = fakeApi({
        workspaceDirectory,
        tree: { [treeRoot]: { "": [folder("docs"), file("guide.md")] } },
        contents: {
          [`host:${path}`]: text(
            "guide.md",
            Array.from(
              { length: 50 },
              (_, index) => `Source line ${String(index + 1)}`,
            ).join("\n"),
          ),
        },
      });
      const { view, onDownload } = await render(api, {
        preview: { root: "host", path, line: 42, jumpToken: 1 },
      });

      const viewer = view.querySelector<HTMLElement>(
        '.ohb-file-viewer[aria-label="guide.md"]',
      );
      expect(viewer?.querySelector("h2")?.textContent).toBe("guide.md");
      expect(viewer?.textContent).toContain(path);
      expect(
        viewer?.querySelector('[data-line="42"].is-line-target')?.textContent,
      ).toContain("Source line 42");
      expect(viewer?.querySelector(".ohb-file-markdown")).toBeNull();
      expect(row(view, "docs").getAttribute("aria-expanded")).toBe("false");
      expect(
        view.querySelector('[role="treeitem"][aria-selected="true"]'),
      ).toBeNull();
      expect(api.list).toHaveBeenCalledOnce();
      expect(api.list).toHaveBeenCalledWith(
        expect.objectContaining({ root: treeRoot, path: "" }),
      );
      expect(api.read).toHaveBeenCalledWith(
        expect.objectContaining({ root: "host", path }),
      );

      await click(button(view, "Download"));
      expect(onDownload).toHaveBeenCalledWith(
        expect.objectContaining({ root: "host", path }),
      );
    },
  );

  it.each([
    [404, "FILE_NOT_FOUND", "This file doesn't exist or isn't a file."],
    [
      403,
      "EXTERNAL_OPEN_LOOPBACK_ONLY",
      "This file is outside this chat's Workspace and Session files.",
    ],
  ])(
    "shows a path and Copy path action for host preview error %s",
    async (status, code, explanation) => {
      const path = "/tmp/standalone/guide.md";
      const writeText = vi.fn((_text: string) => Promise.resolve());
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      try {
        const api = fakeApi({
          tree: { workspace: { "": [file("a.ts")] } },
          readError: () => codedError(status, code),
        });
        const { view } = await render(api, { preview: { root: "host", path } });

        expect(view.textContent).toContain(explanation);
        expect(view.textContent).toContain(path);
        await click(button(view, "Copy path"));
        expect(writeText).toHaveBeenCalledWith(path);
        expect(api.list).toHaveBeenCalledOnce();
        expect(api.list).toHaveBeenCalledWith(
          expect.objectContaining({ root: "workspace", path: "" }),
        );
      } finally {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    },
  );

  it.each([
    { root: "workspace", path: "a.ts", relative: true },
    { root: "host", path: "/tmp/a.ts", relative: false },
  ] as const)(
    "offers the existing file menu in the $root preview header",
    async ({ root, path, relative }) => {
      const onCopy = vi.fn();
      const onOpenIn = vi.fn();
      const api = fakeApi({
        tree: { workspace: { "": [file("a.ts")] } },
        contents: { [`${root}:${path}`]: text("a.ts", "hello") },
      });
      const { view } = await render(
        api,
        { preview: { root, path } },
        {
          targets: {
            platform: "darwin",
            editors: [{ id: "vscode", label: "VS Code" }],
            revealLabel: "Show in Finder",
          },
          onCopy,
          onOpenIn,
        },
      );
      const actions = button(view, "File actions");
      await click(actions);
      act(() => {
        actions.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      });
      expect(actions.getAttribute("aria-expanded")).toBe("true");
      await click(actions);
      expect(actions.getAttribute("aria-expanded")).toBe("false");
      await click(actions);
      await click(button(document.body, "Open in"));
      await click(button(document.body, "VS Code"));
      expect(onOpenIn).toHaveBeenCalledWith(
        expect.objectContaining({ root, path }),
        "vscode",
        "VS Code",
      );
      expect(document.activeElement).toBe(actions);

      await click(actions);
      await click(button(document.body, "Copy"));
      const items = [...document.querySelectorAll("[role='menuitem']")].map(
        (item) => item.textContent.trim(),
      );
      expect(items.includes("Relative path")).toBe(relative);
      await click(button(document.body, "Absolute path"));
      expect(onCopy).toHaveBeenCalledWith(
        relative ? "/work/repo/a.ts" : "/tmp/a.ts",
      );
    },
  );

  it("leaves only Copy in the preview menu when no external app can open the file", async () => {
    const path = "/tmp/a.ts";
    const api = fakeApi({
      tree: { workspace: { "": [] } },
      contents: { [`host:${path}`]: text("a.ts", "hello") },
    });
    const { view } = await render(api, { preview: { root: "host", path } });
    await click(button(view, "File actions"));
    expect(
      [...document.querySelectorAll("[role='menuitem']")].map((item) =>
        item.textContent.trim(),
      ),
    ).toEqual(["Copy"]);
  });

  it.each(["/tmp/standalone.md", "src/standalone.md"])(
    "keeps the explanation for %s when the file scope cannot be loaded",
    async (path) => {
      const api = fakeApi({ tree: {}, scopeError: new Error("offline") });
      const { view } = await render(api, {
        outside: { path },
        narrowView: "preview",
      });

      expect(view.textContent).toContain(
        "This file is outside this chat's Workspace and Session files.",
      );
      expect(view.textContent).toContain(path);
      expect(button(view, "Copy path")).toBeDefined();
      expect(api.read).not.toHaveBeenCalled();
    },
  );

  it("L31/L31a: falls back to expanding and selecting a folder when preview targets a directory", async () => {
    const api = fakeApi({
      tree: {
        workspace: {
          "": [folder("src"), file("README.md")],
          src: [file("src/app.ts")],
        },
      },
    });
    const { view, state } = await render(api, {
      root: "workspace",
      preview: { root: "workspace", path: "src" },
    });
    expect(state().preview).toBeUndefined();
    expect(state().selectedFolder).toEqual({
      root: "workspace",
      path: "src",
      workspace: "/work/repo",
    });
    expect(state().expandedByRoot?.["/work/repo"]).toContain("src");
    expect(api.read).not.toHaveBeenCalled();
    const srcRow = row(view, "src");
    expect(srcRow.getAttribute("aria-selected")).toBe("true");
    expect(srcRow.getAttribute("aria-expanded")).toBe("true");
  });

  it("I14-I18 & I22: loads relative, scratch and host images in Markdown preview and revokes on switch", async () => {
    const previousRevoke = Object.getOwnPropertyDescriptor(
      URL,
      "revokeObjectURL",
    );
    const revoke = vi.fn();
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revoke,
      configurable: true,
      writable: true,
    });
    try {
      const api = fakeApi({
        tree: {
          workspace: {
            "": [folder("docs"), file("other.md")],
            docs: [file("docs/guide.md")],
          },
        },
        contents: {
          "workspace:docs/guide.md": text(
            "docs/guide.md",
            [
              "![setup](./images/setup.png)",
              "![outside](../../outside.png)",
              "![scratch](/data/root/scratch/plot.png)",
              "![vector](./icon.svg)",
            ].join("\n\n"),
          ),
          "workspace:docs/images/setup.png": {
            kind: "image",
            fileGeneration: GENERATION,
            path: "docs/images/setup.png",
            mimeType: "image/png",
            size: 120,
            modifiedAt: 0,
            url: "blob:setup-png",
          },
          "session:plot.png": {
            kind: "image",
            fileGeneration: GENERATION,
            path: "plot.png",
            mimeType: "image/png",
            size: 80,
            modifiedAt: 0,
            url: "blob:scratch-plot",
          },
          "host:/work/outside.png": {
            kind: "image",
            fileGeneration: GENERATION,
            path: "outside.png",
            mimeType: "image/png",
            size: 80,
            modifiedAt: 0,
            url: "blob:host-outside",
          },
          "workspace:docs/icon.svg": text("docs/icon.svg", "<svg/>"),
          "workspace:other.md": text("other.md", "# Plain"),
        },
      });
      const { view } = await render(api, {
        root: "workspace",
        preview: { root: "workspace", path: "docs/guide.md" },
      });
      await settle();

      const imgs = [...view.querySelectorAll(".ohb-file-markdown img")];
      expect(imgs.map((el) => el.getAttribute("src"))).toEqual([
        "blob:setup-png",
        "blob:host-outside",
        "blob:scratch-plot",
      ]);
      expect(
        view.querySelector('[data-file-src="./icon.svg"]')?.textContent,
      ).toBe("vector");

      // Switching to another file revokes the previous document's ObjectURLs.
      act(() => {
        row(view, "other.md").click();
      });
      await settle();
      expect(revoke).toHaveBeenCalledWith("blob:setup-png");
      expect(revoke).toHaveBeenCalledWith("blob:host-outside");
      expect(revoke).toHaveBeenCalledWith("blob:scratch-plot");
    } finally {
      if (previousRevoke) {
        Object.defineProperty(URL, "revokeObjectURL", previousRevoke);
      } else {
        Reflect.deleteProperty(URL, "revokeObjectURL");
      }
    }
  });

  it("draws Mermaid files, switches to their source and explains a syntax error", async () => {
    const flow = "flowchart TD\n  A --> B\n";
    const api = fakeApi({
      tree: {
        workspace: {
          "": [file("flow.mmd"), file("bad.mermaid"), file("page.html")],
        },
      },
      contents: {
        "workspace:flow.mmd": text("flow.mmd", flow),
        "workspace:bad.mermaid": text(
          "bad.mermaid",
          "flowchart TD\n  A --> [[[",
        ),
        "workspace:page.html": text("page.html", "<h1>Hi</h1>"),
      },
    });
    const { view } = await render(api, {
      preview: { root: "workspace", path: "flow.mmd" },
    });
    await vi.waitFor(async () => {
      await settle();
      expect(view.querySelector(".ohb-mermaid-diagram > svg")).not.toBeNull();
    });
    await click(button(view, "Show source"));
    expect(view.querySelector(".ohb-mermaid-diagram")).toBeNull();
    expect(view.querySelector(".ohb-file-text")?.textContent).toBe(flow);

    await click(row(view, "bad.mermaid"));
    await vi.waitFor(async () => {
      await settle();
      expect(
        view.querySelector(".ohb-file-drawing-error")?.textContent,
      ).toContain("line 2");
    });
    expect(view.querySelectorAll(".ohb-file-line")).toHaveLength(2);

    // A web page stays source, with nothing to switch to.
    await click(row(view, "page.html"));
    expect(view.querySelector(".ohb-file-text")?.textContent).toContain(
      "<h1>Hi</h1>",
    );
    expect(() => button(view, "Show source")).toThrow();
  });

  it("auto-draws up to 20,000 characters and lets Files draw longer Mermaid on request", async () => {
    const flow = "flowchart TD\n  A --> B\n%% ".padEnd(20_000, "x");
    const api = fakeApi({
      tree: {
        workspace: {
          "": [file("small.mmd"), file("long.mermaid"), file("larger.mmd")],
        },
      },
      contents: {
        "workspace:small.mmd": text("small.mmd", flow + "\r\n"),
        "workspace:long.mermaid": text("long.mermaid", flow + "x\n"),
        "workspace:larger.mmd": text("larger.mmd", flow.padEnd(50_001, "x")),
      },
    });
    const { view } = await render(api, {
      preview: { root: "workspace", path: "small.mmd" },
    });
    const diagram = (): Element | null =>
      view.querySelector(".ohb-mermaid-diagram > svg");
    await vi.waitFor(() => {
      expect(diagram()).not.toBeNull();
    });
    for (const path of ["long.mermaid", "larger.mmd"]) {
      await click(row(view, path));
      expect(diagram()).toBeNull();
      expect(view.querySelector(".ohb-file-drawing-error")).toBeNull();
      expect(view.querySelector(".ohb-file-text")?.textContent).toContain(flow);
      await click(button(view, "Show rendered"));
      await vi.waitFor(() => {
        expect(diagram()?.getAttribute("role")).toBe("img");
      });
      await click(button(view, "Show source"));
      expect(diagram()).toBeNull();
      expect(view.querySelector(".ohb-file-text")?.textContent).toContain(flow);
    }
  });

  it("keeps a manual preview on refresh only while the large diagram is unchanged", async () => {
    const flow = (label: string): FilePreviewContent =>
      text(
        "flow.mmd",
        `flowchart TD\n A[${label}] --> B\n%% `.padEnd(20_001, "x"),
      );
    const contents = { "workspace:flow.mmd": flow("Before") };
    const api = fakeApi({
      tree: { workspace: { "": [file("flow.mmd")] } },
      contents,
    });
    const { view } = await render(
      api,
      { preview: { root: "workspace", path: "flow.mmd" } },
      { remote: true },
    );
    await click(button(view, "Show rendered"));
    contents["workspace:flow.mmd"] = flow("Before");
    await click(button(view, "Refresh files"));
    expect(view.querySelector(".ohb-file-diagram")?.textContent).toContain(
      "Before",
    );
    contents["workspace:flow.mmd"] = flow("After");
    await click(button(view, "Refresh files"));
    expect(view.querySelector(".ohb-file-text")?.textContent).toContain(
      "After",
    );
    expect(view.querySelector(".ohb-file-diagram")).toBeNull();
  });

  it("opens an SVG or Mermaid link to a line in the source", async () => {
    const api = fakeApi({
      tree: { workspace: { "": [file("logo.svg"), file("flow.mmd")] } },
      contents: {
        "workspace:logo.svg": text("logo.svg", "<svg>\n</svg>"),
        "workspace:flow.mmd": text("flow.mmd", "flowchart TD\n  A --> B"),
      },
    });
    for (const path of ["logo.svg", "flow.mmd"]) {
      const { view } = await render(api, {
        preview: { root: "workspace", path, line: 2, jumpToken: 1 },
      });
      expect(
        view
          .querySelector('.ohb-file-line[data-line="2"]')
          ?.classList.contains("is-line-target"),
      ).toBe(true);
      expect(button(view, "Show rendered")).toBeTruthy();
    }
  });

  it("navigates from a workspace Markdown document to a host document and resolves its relative images and links", async () => {
    const api = fakeApi({
      rootPath: "/canonical/repo",
      tree: {
        workspace: { "": [folder("docs")], docs: [file("docs/guide.md")] },
      },
      contents: {
        "workspace:docs/guide.md": text(
          "docs/guide.md",
          "[Outside](../../outside.md)",
        ),
        "host:/canonical/outside.md": text(
          "outside.md",
          ["![chart](./img.png)", "[Notes](./notes%2520%23.md)"].join("\n\n"),
        ),
        "host:/canonical/img.png": {
          kind: "image",
          fileGeneration: GENERATION,
          path: "img.png",
          mimeType: "image/png",
          size: 80,
          modifiedAt: 0,
          url: "blob:host-chart",
        },
        "host:/canonical/notes%20#.md": text(
          "notes%20#.md",
          "# Relative notes",
        ),
      },
    });
    const { view, state } = await render(api, {
      preview: { root: "workspace", path: "docs/guide.md" },
    });
    const documentLink = (): HTMLAnchorElement => {
      const link = view.querySelector<HTMLAnchorElement>(
        ".ohb-file-markdown a",
      );
      if (!link) throw new Error("No link in the previewed document");
      return link;
    };

    await click(documentLink());
    expect(state().preview).toMatchObject({
      root: "host",
      path: "/canonical/outside.md",
    });
    expect(view.querySelector('img[alt="chart"]')?.getAttribute("src")).toBe(
      "blob:host-chart",
    );

    await click(documentLink());
    expect(state().preview).toMatchObject({
      root: "host",
      path: "/canonical/notes%20#.md",
    });
    expect(view.querySelector(".ohb-file-markdown h1")?.textContent).toBe(
      "Relative notes",
    );
  });
});

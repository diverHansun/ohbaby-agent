// @vitest-environment jsdom
import { act, type ReactElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { UiBackendClient } from "ohbaby-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  FilePreviewContent,
  FileRequest,
  SessionFilesApi,
} from "../../../api/daemon/session-files.js";
import { AppShell } from "../../shell/AppShell.js";
import { SidePanel } from "../SidePanel.js";
import { type SidePageContext, SidePanelPage } from "../SidePanelPage.js";
import {
  type SidePanelControls,
  type StageResult,
  useSidePanel,
} from "../use-side-panel.js";
import { isVisualFile } from "./file-format.js";
import { FilesStore } from "./files-store.js";
import type { VisualPreviewProps } from "./VisualStage.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SPRING = "visuals/spring.html";
const WAVE = "visuals/wave.html";

const mounted: (() => void)[] = [];
let controls: SidePanelControls;
let store: FilesStore;
let files: Record<string, string | undefined>;
let narrow: boolean;
let narrowListeners: Set<() => void>;
let pageWidth: number;
/** Every instance that ever started, in order. */
let started: { readonly props: VisualPreviewProps; stopped: boolean }[];

beforeEach(() => {
  files = { [SPRING]: "spring", [WAVE]: "wave", "notes.md": "notes" };
  narrow = false;
  narrowListeners = new Set();
  pageWidth = 900;
  started = [];
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return narrow && query.includes("1023px");
    },
    addEventListener: (_: string, listener: () => void) =>
      narrowListeners.add(listener),
    removeEventListener: (_: string, listener: () => void) =>
      narrowListeners.delete(listener),
  }));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, pageWidth, 600),
  );
});
afterEach(() => {
  for (const cleanup of mounted.splice(0)) cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** Stands in for the real runner: a test decides when it is ready or fails. */
function Sample(props: VisualPreviewProps): ReactElement {
  const [run] = useState(() => ({ props, stopped: false }));
  useEffect(() => {
    started.push(run);
    return (): void => {
      run.stopped = true;
    };
  }, [run]);
  return <iframe title={props.title} data-text={props.text} />;
}

function fakeApi(): SessionFilesApi & {
  readonly read: ReturnType<typeof vi.fn>;
  readonly list: ReturnType<typeof vi.fn>;
} {
  return {
    owner: () => new Promise(() => undefined),
    scope: (sessionId) =>
      Promise.resolve({
        sessionId,
        workspaceBound: false,
        workspaceDirectory: null,
        fileGeneration: "g1",
        sessionRootPath: "/data/scratch",
      }),
    list: vi.fn<SessionFilesApi["list"]>((request) =>
      Promise.resolve({
        root: request.root,
        dir: request.path,
        workspaceBound: false,
        fileGeneration: "g1",
        rootLabel: "session",
        rootPath: "/data/scratch",
        entries: Object.keys(files)
          .filter((path) =>
            request.path === ""
              ? !path.includes("/")
              : path.startsWith(`${request.path}/`),
          )
          .map((path) => ({
            name: path.slice(path.lastIndexOf("/") + 1),
            path,
            kind: "file" as const,
            size: 1,
            modifiedAt: 0,
          })),
        truncated: false,
      }),
    ),
    read: vi.fn((request: FileRequest): Promise<FilePreviewContent> => {
      const text = files[request.path];
      return text === undefined
        ? Promise.reject(
            Object.assign(new Error("gone"), {
              status: 404,
              code: "FILE_NOT_FOUND",
            }),
          )
        : Promise.resolve({
            kind: "text",
            fileGeneration: "g1",
            path: request.path,
            size: text.length,
            modifiedAt: 0,
            text,
          });
    }),
    download: () => new Promise(() => undefined),
    watch: () =>
      Promise.resolve({ activeCount: 0, skippedMissing: [], rejected: [] }),
    open: () => Promise.resolve(),
    openTargets: () => new Promise(() => undefined),
    subscribe: () => () => undefined,
  };
}

const client = {
  subscribeEvents: () => () => undefined,
} as unknown as UiBackendClient;

/** The shell, panel and Files page wired as `AppController` does. */
function Harness(props: {
  readonly api: SessionFilesApi;
  readonly session: string;
}): ReactElement {
  const panel = useSidePanel(props.session, ["backgroundTasks"]);
  controls = panel;
  const [current] = useState(() => new FilesStore(props.api, client, "root"));
  store = current;
  useEffect(
    () => (): void => {
      current.dispose();
    },
    [current],
  );
  const context = {
    client,
    rootSessionId: props.session,
    setTabState: panel.setTabState,
    files: {
      store: current,
      onDownload: (): void => undefined,
      visualPreview: Sample,
      staged: panel.staged,
      preparing: panel.preparing !== undefined,
      onStaged: panel.settleStaged,
    },
  } as unknown as SidePageContext;
  return (
    <AppShell
      renderSidebar={() => null}
      renderHeader={() => null}
      main={<textarea />}
      asidePreparing={panel.preparing !== undefined}
      asideExpanded={panel.state.expanded}
      aside={
        panel.state.open || panel.preparing ? (
          <SidePanel
            controls={panel}
            renderPage={(tab) =>
              tab.kind === "subagents" ? (
                <div>Agents</div>
              ) : (
                <SidePanelPage key={tab.id} tab={tab} context={context} />
              )
            }
          />
        ) : undefined
      }
    />
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 12; index++) await Promise.resolve();
  });
}

async function mount(): Promise<{
  readonly view: HTMLElement;
  readonly api: ReturnType<typeof fakeApi>;
  readonly render: (session: string) => void;
}> {
  const view = document.createElement("div");
  document.body.append(view);
  const root = createRoot(view);
  const api = fakeApi();
  const render = (session: string): void => {
    act(() => {
      root.render(<Harness api={api} session={session} />);
    });
  };
  render("root");
  mounted.push(() => {
    act(() => {
      root.unmount();
    });
    view.remove();
  });
  await settle();
  return { view, api, render };
}

function stage(path: string, text = files[path] ?? ""): StageResult[] {
  const results: StageResult[] = [];
  act(() => {
    expect(
      controls.stageFile({
        path,
        text,
        onSettled: (result) => {
          results.push(result);
          // What the Files store does with a text it already read.
          if (result.status === "shown") store.loadPreview("session", path);
        },
      }),
    ).toBe(true);
  });
  return results;
}

function ready(index: number): void {
  act(() => {
    started[index]?.props.onReady();
  });
}

function fail(index: number, reason = "boom"): void {
  act(() => {
    started[index]?.props.onFail(reason);
  });
}

function frames(view: HTMLElement): HTMLIFrameElement[] {
  return [...view.querySelectorAll("iframe")];
}

function aside(view: HTMLElement): HTMLElement | null {
  return view.querySelector("aside");
}

function click(view: HTMLElement, name: string): void {
  const button = [...view.querySelectorAll("button")].find(
    (item) =>
      item.getAttribute("aria-label") === name || item.textContent === name,
  );
  if (!button) throw new Error(`no button ${name}`);
  act(() => {
    button.click();
  });
}

/** A manual open, as `openFile` does it. */
async function open(path: string): Promise<void> {
  act(() => {
    controls.revealPage("files", {
      root: "session",
      preview: { root: "session", path },
      treeOpen: false,
      narrowView: "preview",
    });
  });
  await settle();
}

it("knows a Visual by its place alone", () => {
  const at = (path: string, root = "session"): boolean =>
    isVisualFile({ root, path });
  expect(at(SPRING)).toBe(true);
  expect(at("visuals/a/b.html")).toBe(true);
  expect(at(SPRING, "workspace")).toBe(false);
  expect(at("/data/visuals/a.html", "host")).toBe(false);
  for (const path of [
    "a/visuals/b.html",
    "visuals.html",
    "visuals-2/a.html",
    "visuals/a.svg",
    "visuals/../a.html",
    "visuals//a.html",
  ])
    expect(at(path)).toBe(false);
});

it("starts unseen beside an untouched chat, then opens with the same iframe", async () => {
  const { view, api } = await mount();
  const input = view.querySelector("textarea");
  input?.focus();
  const results = stage(SPRING);
  await settle();

  expect(controls.state).toMatchObject({ open: false, tabs: [] });
  expect(aside(view)?.classList.contains("is-preparing")).toBe(true);
  expect(aside(view)?.hasAttribute("inert")).toBe(true);
  expect(view.querySelector("main")?.hasAttribute("inert")).toBe(false);
  expect(api.list).not.toHaveBeenCalled();
  expect(api.read).not.toHaveBeenCalled();
  const [iframe] = frames(view);
  const removed = vi.fn();
  new MutationObserver((records) => {
    for (const { removedNodes } of records)
      for (const node of removedNodes) if (node.contains(iframe)) removed();
  }).observe(view, { childList: true, subtree: true });

  ready(0);
  await settle();
  expect(results).toEqual([{ status: "shown" }]);
  expect(controls.state.open).toBe(true);
  expect(controls.state.tabs).toHaveLength(1);
  expect(aside(view)?.classList.contains("is-preparing")).toBe(false);
  expect(aside(view)?.hasAttribute("inert")).toBe(false);
  expect(frames(view)).toEqual([iframe]);
  expect(removed).not.toHaveBeenCalled();
  expect(started).toHaveLength(1);
  expect(view.querySelector(".ohb-visual-instance")?.className).toBe(
    "ohb-visual-instance",
  );
  expect(document.activeElement).toBe(input);
  // The caller's own read is the only one.
  expect(api.read).toHaveBeenCalledTimes(1);

  expect(view.querySelector('[role="tree"]')).toBeNull();
  click(view, "Show file tree");
  await settle();
  expect(view.querySelector('[role="tree"]')).not.toBeNull();
  expect(frames(view)).toEqual([iframe]);
  expect(started).toHaveLength(1);
});

it("keeps an existing Files tab's id and folders, and its state if the page fails", async () => {
  const { view, api } = await mount();
  act(() => {
    controls.openPage("files", {
      root: "session",
      preview: { root: "session", path: "notes.md" },
      expandedByRoot: { session: ["old"] },
    });
    controls.openPage("subagents");
    controls.setOpen(false);
  });
  const before = controls.state;
  api.read.mockClear();
  const failed = stage(SPRING);
  fail(0);
  await settle();
  expect(failed).toEqual([{ status: "failed", reason: "boom" }]);
  expect(controls.state.tabs).toEqual(before.tabs);
  expect(controls.state).toMatchObject({
    open: false,
    activeTabId: before.activeTabId,
  });
  expect(aside(view)).toBeNull();
  expect(started[0]?.stopped).toBe(true);
  expect(api.read).not.toHaveBeenCalled();
  // A late success of the dropped page changes nothing.
  ready(0);
  expect(controls.state.open).toBe(false);
  expect(failed).toHaveLength(1);

  const shown = stage(SPRING);
  ready(1);
  await settle();
  expect(shown).toEqual([{ status: "shown" }]);
  expect(controls.state.tabs.map(({ id }) => id)).toEqual(
    before.tabs.map(({ id }) => id),
  );
  expect(controls.state.activeTabId).toBe(before.tabs[0]?.id);
  expect(controls.state.tabs[0]?.state).toMatchObject({
    preview: { root: "session", path: SPRING },
    expandedByRoot: { session: ["old", "visuals"] },
    treeOpen: false,
  });
});

it("replaces the Visual on screen only once the next one runs", async () => {
  const { view } = await mount();
  await open(SPRING);
  ready(0);
  const [old] = frames(view);

  stage(WAVE);
  expect(frames(view)[0]).toBe(old);
  const next = frames(view)[1];
  expect(next.parentElement?.hasAttribute("inert")).toBe(true);
  expect(view.querySelector("h2")?.title).toBe(SPRING);
  ready(1);
  await settle();
  expect(frames(view)).toEqual([next]);
  expect(view.querySelector("h2")?.title).toBe(WAVE);
  expect(started.map(({ stopped }) => stopped)).toEqual([true, false]);

  const failed = stage(SPRING);
  fail(2);
  expect(failed).toEqual([{ status: "failed", reason: "boom" }]);
  expect(frames(view)).toEqual([next]);
  expect(view.querySelector("h2")?.title).toBe(WAVE);
  expect(view.querySelector(".ohb-visual-stage-note")).toBeNull();
});

it("updates a file in place, keeping the last good page when the new one fails", async () => {
  const { view } = await mount();
  await open(SPRING);
  expect(view.querySelector('[role="status"]')?.textContent).toBe("Loading…");
  ready(0);
  const [first] = frames(view);
  const reload = async (text: string): Promise<void> => {
    files[SPRING] = text;
    act(() => {
      store.loadPreview("session", SPRING, { silent: true });
    });
    await settle();
  };

  await reload("spring");
  expect(started).toHaveLength(1);

  await reload("broken");
  expect(frames(view)[0]).toBe(first);
  fail(1);
  expect(frames(view)).toEqual([first]);
  const note = view.querySelector(".ohb-visual-stage-note");
  expect(note?.textContent).toContain("boom");
  await reload("broken");
  expect(started).toHaveLength(2);
  click(view, "Retry");
  expect(started).toHaveLength(3);
  fail(2);

  await reload("fixed");
  ready(3);
  expect(frames(view).map((frame) => frame.dataset.text)).toEqual(["fixed"]);
  expect(view.querySelector(".ohb-visual-stage-note")).toBeNull();

  // Stopped after it ran, e.g. by an endless loop: the source is there again.
  fail(3, "loop");
  expect(frames(view)).toEqual([]);
  expect(view.querySelector(".ohb-visual-stage")).toBeNull();
  expect(view.querySelector(".ohb-file-text")?.textContent).toContain("fixed");

  await reload("again");
  ready(4);
  files[SPRING] = undefined;
  act(() => {
    store.loadPreview("session", SPRING, { silent: true });
  });
  await settle();
  expect(frames(view)).toEqual([]);
});

it("goes on behind the tree of a narrow page", async () => {
  pageWidth = 400;
  const { view } = await mount();
  await open(SPRING);
  ready(0);
  const [iframe] = frames(view);
  click(view, "Back to files");
  await settle();
  expect(
    view.querySelector(".ohb-files-preview-column")?.hasAttribute("inert"),
  ).toBe(true);
  expect(controls.canStageFile()).toBe(false);
  act(() => {
    view
      .querySelector<HTMLElement>(
        `[role="treeitem"][data-path="${SPRING}"], [role="treeitem"][data-path="notes.md"]`,
      )
      ?.click();
  });
  await settle();
  const path = view.querySelector("h2")?.title;
  expect(frames(view)).toEqual(path === SPRING ? [iframe] : []);
});

it("shows the source for a link to a line", async () => {
  const { view } = await mount();
  act(() => {
    controls.revealPage("files", {
      root: "session",
      preview: { root: "session", path: SPRING, line: 1, jumpToken: 1 },
    });
  });
  await settle();
  expect(frames(view)).toEqual([]);
  expect(view.querySelector(".ohb-file-text")?.textContent).toContain("spring");
  expect(controls.canStageFile()).toBe(false);
});

it("waits for a click while the user is on another page or a narrow window", async () => {
  await mount();
  const refused = (): void => {
    const onSettled = vi.fn();
    const before = controls.state;
    act(() => {
      expect(controls.stageFile({ path: SPRING, text: "x", onSettled })).toBe(
        false,
      );
    });
    expect(controls.state).toBe(before);
    expect(onSettled).not.toHaveBeenCalled();
  };
  act(() => {
    controls.setOpen(true);
  });
  refused();
  act(() => {
    controls.openPage("subagents");
  });
  refused();
  await open("notes.md");
  refused();
  act(() => {
    controls.setOpen(false);
  });
  narrow = true;
  refused();
});

it("lets whatever the user does meanwhile win", async () => {
  const { view, render } = await mount();
  const cancelledBy = (path: string, action: () => void): void => {
    const results = stage(path);
    const run = started.at(-1);
    act(action);
    expect(results).toEqual([{ status: "cancelled" }]);
    expect(run?.stopped).toBe(true);
    const { open: isOpen, activeTabId } = controls.state;
    act(() => {
      run?.props.onReady();
    });
    expect(controls.state).toMatchObject({ open: isOpen, activeTabId });
    expect(results).toHaveLength(1);
  };
  cancelledBy(SPRING, () => {
    controls.setOpen(true);
  });
  expect(aside(view)?.hasAttribute("inert")).toBe(false);
  act(() => {
    controls.setOpen(false);
  });
  cancelledBy(SPRING, () => {
    controls.openPage("subagents");
  });
  await open(SPRING);
  ready(started.length - 1);
  cancelledBy(WAVE, () => {
    controls.setOpen(false);
  });
  await open(SPRING);
  ready(started.length - 1);
  cancelledBy(WAVE, () => {
    controls.selectTab(controls.state.tabs[0]?.id ?? "");
  });
  await open(SPRING);
  ready(started.length - 1);
  const files = controls.state.activeTabId ?? "";
  cancelledBy(WAVE, () => {
    controls.setTabState(files, "files", {
      preview: { root: "session", path: "notes.md" },
    });
  });
  act(() => {
    controls.setOpen(false);
  });
  cancelledBy(SPRING, () => {
    narrow = true;
    for (const listener of narrowListeners) listener();
  });
  act(() => {
    narrow = false;
    for (const listener of narrowListeners) listener();
  });
  const results = stage(SPRING);
  render("other");
  expect(results).toEqual([{ status: "cancelled" }]);
  expect(aside(view)).toBeNull();
});

it("keeps only the newest request and answers every one once", async () => {
  await mount();
  const results: string[] = [];
  const request = (name: string): void => {
    controls.stageFile({
      path: SPRING,
      text: name,
      onSettled: ({ status }) => {
        results.push(`${name}:${status}`);
      },
    });
  };
  // In one batch, so neither "a" nor "c" is ever rendered.
  act(() => {
    request("a");
    request("b");
  });
  expect(results).toEqual(["a:cancelled"]);
  expect(started.map(({ props }) => props.text)).toEqual(["b"]);
  act(() => {
    request("c");
    controls.cancelStaged();
  });
  expect(results).toEqual(["a:cancelled", "b:cancelled", "c:cancelled"]);
  act(() => {
    request("d");
  });
  // Changes that are not the user's choice of page leave it alone.
  act(() => {
    controls.setWidth(500);
    controls.updateTabs("files", (state) => state);
  });
  act(() => {
    started.at(-1)?.props.onReady();
    started.at(-1)?.props.onReady();
  });
  expect(results.at(-1)).toBe("d:shown");
  expect(results).toHaveLength(4);
});

it("does not report a cancelled candidate as shown in the same batch", async () => {
  await mount();
  const results = stage(SPRING);
  act(() => {
    controls.cancelStaged();
    started.at(-1)?.props.onReady();
  });
  expect(results).toEqual([{ status: "cancelled" }]);
  expect(controls.state.open).toBe(false);
});

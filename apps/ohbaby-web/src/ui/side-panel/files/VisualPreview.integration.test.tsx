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
import { t } from "../../../i18n/index.js";
import { downloadVisual } from "../../shared/visual-file.js";
import { FilesView } from "./FilesView.js";
import { FilesStore } from "./files-store.js";
import type { FilesTabState } from "./files-tab.js";
import type { StagedVisual, VisualPreviewProps } from "./VisualStage.js";

vi.mock("../../shared/visual-file.js", () => ({ downloadVisual: vi.fn() }));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SPRING = "visuals/spring.html";
const WAVE = "visuals/wave.html";
const saveVisual = vi.mocked(downloadVisual);

const mounted: (() => void)[] = [];
let files: Record<string, string>;
let readError: Error | undefined;
let pageWidth: number;
let remote: boolean;
let store: FilesStore;
let state: FilesTabState;
let setState: (state: FilesTabState) => void;
let setStaged: (staged: StagedVisual | undefined) => void;
let onDownload: ReturnType<typeof vi.fn>;
/** Every instance that ever started, in order. */
let started: VisualPreviewProps[];

beforeEach(() => {
  files = { [SPRING]: "spring", [WAVE]: "wave", "page.html": "<p>page</p>" };
  readError = undefined;
  pageWidth = 900;
  remote = false;
  onDownload = vi.fn();
  started = [];
  saveVisual.mockReset().mockResolvedValue(undefined);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, pageWidth, 600),
  );
});
afterEach(() => {
  for (const cleanup of mounted.splice(0)) cleanup();
  vi.restoreAllMocks();
});

/** Stands in for the real runner: a test decides when it is ready or fails. */
function Sample(props: VisualPreviewProps): ReactElement {
  const [first] = useState(props);
  useEffect(() => {
    started.push(first);
  }, [first]);
  return <iframe title={props.title} data-text={props.text} />;
}

function fakeApi(): SessionFilesApi {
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
    list: (request) =>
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
    read: (request: FileRequest): Promise<FilePreviewContent> => {
      const text = Object.hasOwn(files, request.path)
        ? files[request.path]
        : undefined;
      if (readError) return Promise.reject(readError);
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
    },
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

function Harness(props: { readonly initial: FilesTabState }): ReactElement {
  const [current] = useState(
    () => new FilesStore(fakeApi(), client, "root", remote),
  );
  const [tab, setTab] = useState(props.initial);
  const [staged, stage] = useState<StagedVisual>();
  store = current;
  state = tab;
  setState = setTab;
  setStaged = stage;
  useEffect(() => {
    if (remote) current.setVisible(true);
    return (): void => {
      current.dispose();
    };
  }, [current]);
  return (
    <>
      <textarea />
      <FilesView
        store={current}
        state={tab}
        onChange={setTab}
        onDownload={onDownload}
        visualPreview={Sample}
        staged={staged}
        onStaged={(_id, failure) => {
          stage(undefined);
          if (staged && failure === undefined)
            setTab((before) => ({
              ...before,
              preview: { root: "session", path: staged.path },
            }));
        }}
      />
    </>
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 12; index++) await Promise.resolve();
  });
}

async function open(path: string, line?: number): Promise<HTMLElement> {
  const view = document.createElement("div");
  document.body.append(view);
  const root = createRoot(view);
  act(() => {
    root.render(
      <Harness
        initial={{
          root: "session",
          preview: {
            root: "session",
            path,
            ...(line === undefined ? {} : { line, jumpToken: 1 }),
          },
          narrowView: "preview",
        }}
      />,
    );
  });
  mounted.push(() => {
    act(() => {
      root.unmount();
    });
    view.remove();
  });
  await settle();
  return view;
}

async function reload(text: string, silent = true): Promise<void> {
  files[SPRING] = text;
  act(() => {
    store.loadPreview("session", SPRING, { silent });
  });
  await settle();
}

function ready(index: number): void {
  act(() => {
    started[index]?.onReady();
  });
}

function fail(index: number, reason = "boom"): void {
  act(() => {
    started[index]?.onFail(reason);
  });
}

function find(view: HTMLElement, name: string): HTMLButtonElement | undefined {
  return [...view.querySelectorAll("button")].find(
    (item) =>
      item.getAttribute("aria-label") === name || item.textContent === name,
  );
}

function button(view: HTMLElement, name: string): HTMLButtonElement {
  const found = find(view, name);
  if (!found) throw new Error(`no button ${name}`);
  return found;
}

async function click(view: HTMLElement, name: string): Promise<void> {
  act(() => {
    button(view, name).click();
  });
  await settle();
}

function frames(view: HTMLElement): HTMLIFrameElement[] {
  return [...view.querySelectorAll("iframe")];
}

function source(view: HTMLElement): string | undefined {
  return view.querySelector(".ohb-file-text")?.textContent;
}

function note(view: HTMLElement): string | undefined {
  return view.querySelector(".ohb-visual-stage-note")?.textContent;
}

it("switches between the Visual and its source without restarting it", async () => {
  const view = await open(SPRING);
  ready(0);
  const [iframe] = frames(view);
  expect(source(view)).toBeUndefined();

  await click(view, "Show source");
  expect(source(view)).toContain("spring");
  expect(view.querySelector(".ohb-visual-stage")?.hasAttribute("inert")).toBe(
    true,
  );
  // Nothing starts behind the source, however often the file changes.
  await reload("newer");
  expect(source(view)).toContain("newer");
  expect(started).toHaveLength(1);
  expect(button(view, "Download").disabled).toBe(true);
  await reload("spring");

  await click(view, "Show rendered");
  expect(source(view)).toBeUndefined();
  expect(frames(view)).toEqual([iframe]);
  expect(started).toHaveLength(1);
});

it("shows the Visual again once its file is opened again", async () => {
  const view = await open(SPRING);
  ready(0);
  await click(view, "Show source");
  act(() => {
    setState({ ...state, preview: { root: "session", path: SPRING } });
  });
  expect(source(view)).toBeUndefined();
  expect(started).toHaveLength(1);
});

it("runs the Visual from a link to a line only when asked", async () => {
  const view = await open(SPRING, 1);
  expect(source(view)).toContain("spring");
  expect(started).toHaveLength(0);
  expect(button(view, "Download").disabled).toBe(true);

  await click(view, "Show rendered");
  expect(state.preview?.line).toBeUndefined();
  expect(started).toHaveLength(1);
  ready(0);

  // The next line link shows the source again.
  act(() => {
    setState({
      ...state,
      preview: { root: "session", path: SPRING, line: 1, jumpToken: 2 },
    });
  });
  expect(source(view)).toContain("spring");
  expect(started).toHaveLength(1);
});

it("saves only the version that runs, also on a remote device", async () => {
  remote = true;
  const view = await open(SPRING);
  expect(button(view, "Download").disabled).toBe(true);
  ready(0);
  await click(view, "Download");
  expect(saveVisual.mock.calls).toEqual([["spring", "spring.html"]]);
  expect(onDownload).not.toHaveBeenCalled();

  await reload("broken");
  expect(button(view, "Download").disabled).toBe(true);
  fail(1);
  expect(note(view)).toContain(t("panel.visualPrevious"));
  expect(note(view)).toContain("boom");
  expect(button(view, "Download").disabled).toBe(true);
  await click(view, "Show source");
  expect(source(view)).toContain("broken");
  expect(note(view)).toBeUndefined();
  await click(view, "Show rendered");

  await reload("fixed");
  ready(2);
  expect(note(view)).toBeUndefined();
  await click(view, "Download");
  expect(saveVisual).toHaveBeenLastCalledWith("fixed", "spring.html");
});

it("says when a download failed and tries it again", async () => {
  saveVisual.mockRejectedValueOnce(new Error("no library"));
  const view = await open(SPRING);
  ready(0);
  await click(view, "Download");
  expect(note(view)).toContain("Couldn't download this file.");
  await click(view, "Retry");
  expect(saveVisual).toHaveBeenCalledTimes(2);
  expect(note(view)).toBeUndefined();
});

it("leaves the source when the first start fails, and can retry", async () => {
  const view = await open(SPRING);
  fail(0);
  expect(source(view)).toContain("spring");
  expect(note(view)).toContain("boom");
  expect(note(view)).not.toContain(t("panel.visualPrevious"));
  expect(find(view, "Show source")).toBeUndefined();
  expect(find(view, "Show rendered")).toBeUndefined();
  await click(view, "Retry");
  ready(1);
  expect(note(view)).toBeUndefined();
  expect(source(view)).toBeUndefined();
});

it("keeps the Visual when reading its file again fails", async () => {
  const view = await open(SPRING);
  ready(0);
  const [iframe] = frames(view);
  readError = new Error("offline");
  await reload("spring", false);
  expect(frames(view)).toEqual([iframe]);
  expect(note(view)).toContain(t("panel.fileError"));
  readError = undefined;
  await click(view, "Retry");
  expect(note(view)).toBeUndefined();
  expect(started).toHaveLength(1);
});

it("takes the focus for a file the user opens, not for one that comes up", async () => {
  pageWidth = 400;
  const view = await open(SPRING);
  expect(document.activeElement).toBe(view.querySelector("h2"));
  ready(0);

  const input = view.querySelector("textarea");
  input?.focus();
  act(() => {
    setStaged({ id: "wave", path: WAVE, text: "wave" });
  });
  ready(1);
  await settle();
  expect(view.querySelector("h2")?.title).toBe(WAVE);
  expect(document.activeElement).toBe(input);

  // Coming back from the tree is the user's own step.
  await click(view, "Back to files");
  act(() => {
    setState({ ...state, narrowView: "preview" });
  });
  expect(document.activeElement).toBe(view.querySelector("h2"));
});

it("leaves other HTML as source with the usual download", async () => {
  const view = await open("page.html");
  expect(source(view)).toContain("page");
  expect(started).toHaveLength(0);
  expect(find(view, "Show rendered")).toBeUndefined();
  await click(view, "Download");
  expect(onDownload).toHaveBeenCalledTimes(1);
  expect(saveVisual).not.toHaveBeenCalled();
});

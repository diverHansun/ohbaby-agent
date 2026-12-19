// @vitest-environment jsdom
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type {
  UiBackendClient,
  UiMessage,
  UiSubagentConversationReaderState,
  createSubagentConversationReader,
} from "ohbaby-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionFilesApi } from "../../api/daemon/session-files.js";
import {
  ChatFilesContext,
  useFilesPanel,
  type ChatFilesActions,
} from "../side-panel/files/use-files-panel.js";
import type { SidePanelControls } from "../side-panel/use-side-panel.js";
import {
  SubagentConversationBody,
  readingMemory,
  type SubagentReadingCache,
} from "../session/SubagentConversationBody.js";
import { ConversationStream } from "./ConversationStream.js";
import { CommandNoticeList } from "../commands/CommandResultModal.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

function mount(element: ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  cleanups.push(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });
  return container;
}

function makeMessage(
  id: string,
  role: "user" | "assistant",
  text: string,
): UiMessage {
  return {
    id,
    role,
    status: "completed",
    createdAt: "2026-11-29T10:00:00.000Z",
    parts: [{ type: "text", text }],
  };
}

/**
 * The real Files hook bound to the root session, wired as AppController does.
 * Opening goes through `openFile`, which drops any other session id, so a
 * `revealPage` call means the root session's Files were asked to open.
 */
function rootFiles(read?: SessionFilesApi["read"]): {
  readonly Provider: (props: { readonly children: ReactNode }) => ReactElement;
  readonly revealPage: ReturnType<typeof vi.fn>;
  readonly scope: ReturnType<typeof vi.fn>;
} {
  const revealPage = vi.fn();
  const panel = {
    state: { open: false, tabs: [], activeTabId: undefined },
    updateTabs: vi.fn(),
    revealPage,
  } as unknown as SidePanelControls;
  const scope = vi.fn((sessionId: string) =>
    Promise.resolve({
      sessionId,
      workspaceBound: true,
      workspaceDirectory: "/repo",
      fileGeneration: "g1",
      sessionRootPath: "/data/scratch",
    }),
  );
  const api: SessionFilesApi = {
    scope,
    list: () => new Promise(() => undefined),
    read: read ?? (() => new Promise(() => undefined)),
    download: () => new Promise(() => undefined),
    watch: () =>
      Promise.resolve({ activeCount: 0, skippedMissing: [], rejected: [] }),
    open: () => Promise.resolve(),
    openTargets: () => new Promise(() => undefined),
    owner: () => new Promise(() => undefined),
    subscribe: () => () => undefined,
  };
  const client = {
    subscribeEvents: () => () => undefined,
  } as unknown as UiBackendClient;
  function Provider(props: { readonly children: ReactNode }): ReactElement {
    const files = useFilesPanel({
      api,
      client,
      rootSessionId: "root-session",
      panel,
      onError: () => undefined,
    });
    return (
      <ChatFilesContext.Provider
        value={
          files.store
            ? { openTarget: files.openTarget, loadImage: files.loadImage }
            : undefined
        }
      >
        {props.children}
      </ChatFilesContext.Provider>
    );
  }
  return { Provider, revealPage, scope };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 8; index++) await Promise.resolve();
  });
}

function conversation(
  messages: readonly UiMessage[],
  variant?: "side-chat",
): ReactElement {
  return (
    <ConversationStream
      variant={variant}
      sessionId={variant ? "sidechat-id" : "root-session"}
      historyState="ready"
      historyHasMore={false}
      historyStale={false}
      onLoadHistory={() => Promise.resolve(false)}
      promptRows={[]}
      messages={messages}
      prompts={[]}
      activeRun={undefined}
      isRunning={false}
      reasoningByMessageId={{}}
      commandNotices={null}
    />
  );
}

function childBody(
  messages: readonly UiMessage[],
  storedResult?: string,
): ReactElement {
  const reader = {
    refresh: vi.fn(),
    loadEarlier: vi.fn(() => Promise.resolve(false)),
    loadLater: vi.fn(() => Promise.resolve(false)),
  } as unknown as ReturnType<typeof createSubagentConversationReader>;
  const state = {
    selected: {
      rootSessionId: "root-session",
      subagentId: "w",
      executionId: "e",
    },
    loading: false,
    locating: false,
    reconnecting: false,
    conversation: {
      anchorFound: true,
      executions: [],
      history: { hasMore: false, hasLater: false },
      messages,
      storedResult,
      view: {
        session: { id: "child-session" },
        runs: [],
        reasoningMissing: false,
      },
    },
  } as unknown as UiSubagentConversationReaderState;
  return (
    <SubagentConversationBody
      reader={reader}
      state={state}
      memory={readingMemory(new Map(), "root-session:w")}
      identity="root-session:w"
    />
  );
}

describe("chat file links and images integration (L21-L25, I19-I21, R7, R9)", () => {
  it.each([
    {
      where: "Sidechat",
      view: conversation(
        [makeMessage("sa1", "assistant", "[a.ts](/repo/src/a.ts:3)")],
        "side-chat",
      ),
    },
    {
      where: "child conversation",
      view: childBody([makeMessage("p1", "user", "[a.ts](/repo/src/a.ts:3)")]),
    },
    {
      where: "child Stored result",
      view: childBody([], "[a.ts](/repo/src/a.ts:3)"),
    },
  ])(
    "L23, L24: a link in the $where opens the root session's Files once",
    async ({ view }) => {
      const files = rootFiles();
      const container = mount(<files.Provider>{view}</files.Provider>);
      await settle();
      act(() => {
        container
          .querySelector<HTMLElement>('a[data-file-ref="/repo/src/a.ts:3"]')
          ?.click();
      });
      await settle();
      expect(files.revealPage).toHaveBeenCalledTimes(1);
      expect(files.revealPage).toHaveBeenCalledWith(
        "files",
        expect.objectContaining({
          preview: expect.objectContaining({
            root: "workspace",
            path: "src/a.ts",
            line: 3,
          }) as unknown,
        }),
      );
      expect(
        new Set(files.scope.mock.calls.map(([id]) => id as string)),
      ).toEqual(new Set(["root-session"]));
    },
  );

  it("opens an absolute path outside both roots from a main chat reply", async () => {
    const files = rootFiles();
    const container = mount(
      <files.Provider>
        {conversation([
          makeMessage("a1", "assistant", "[Notes](/tmp/notes.md:42)"),
        ])}
      </files.Provider>,
    );
    await settle();
    const link = container.querySelector<HTMLAnchorElement>(
      'a[data-file-ref="/tmp/notes.md:42"]',
    );
    if (!link) throw new Error("No host file link");
    act(() => {
      link.click();
    });
    await settle();

    expect(files.revealPage).toHaveBeenCalledOnce();
    expect(files.revealPage).toHaveBeenCalledWith(
      "files",
      expect.objectContaining({
        preview: expect.objectContaining({
          root: "host",
          path: "/tmp/notes.md",
          line: 42,
        }) as unknown,
      }),
    );
  });

  const hostImage = "![Chart](/tmp/chart.png)";
  it.each([
    ["main chat", conversation([makeMessage("a1", "assistant", hostImage)])],
    [
      "Sidechat",
      conversation([makeMessage("s1", "assistant", hostImage)], "side-chat"),
    ],
    [
      "subagent conversation",
      childBody([makeMessage("a2", "assistant", hostImage)]),
    ],
  ])(
    "renders host images in %s using the root session's Files store",
    async (_where, view) => {
      const read = vi.fn<SessionFilesApi["read"]>(() =>
        Promise.resolve({
          kind: "image",
          fileGeneration: "g1",
          path: "chart.png",
          mimeType: "image/png",
          size: 80,
          modifiedAt: 0,
          url: "blob:host-chart",
        }),
      );
      const files = rootFiles(read);
      const container = mount(<files.Provider>{view}</files.Provider>);
      await settle();

      expect(
        container.querySelector('img[alt="Chart"]')?.getAttribute("src"),
      ).toBe("blob:host-chart");
      expect(read).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({
          rootSessionId: "root-session",
          fileGeneration: "g1",
          root: "host",
          path: "/tmp/chart.png",
        }),
      );
    },
  );

  it.each([
    [403, "EXTERNAL_OPEN_LOOPBACK_ONLY"],
    [404, "FILE_NOT_FOUND"],
  ])(
    "keeps a placeholder when reading a host image returns %s",
    async (status, code) => {
      const read = vi.fn<SessionFilesApi["read"]>(() =>
        Promise.reject(Object.assign(new Error(code), { status, code })),
      );
      const files = rootFiles(read);
      const container = mount(
        <files.Provider>
          {conversation([makeMessage("a1", "assistant", hostImage)])}
        </files.Provider>,
      );
      await settle();

      expect(read).toHaveBeenCalledOnce();
      expect(container.querySelector("img")).toBeNull();
      expect(
        container.querySelector('[data-file-src="/tmp/chart.png"]')
          ?.textContent,
      ).toBe("Chart");
    },
  );

  it("R7: agent answers, delegated tasks and Stored results show remote images; compaction summaries do not", () => {
    const remote = (name: string): string =>
      `![${name}](https://example.com/${name}.png)`;
    const shown = (root: HTMLElement): (string | null)[] =>
      [...root.querySelectorAll("img")].map((img) => img.getAttribute("alt"));

    const main = mount(
      conversation([
        makeMessage("u1", "user", remote("typed")),
        makeMessage("a1", "assistant", remote("answer")),
        {
          ...makeMessage("c1", "assistant", ""),
          parts: [
            {
              type: "text",
              text: remote("summary"),
              metadata: { kind: "context-compaction" },
            },
          ],
        },
      ]),
    );
    expect(shown(main)).toEqual(["answer"]);
    expect(
      main.querySelector('[data-file-src="https://example.com/summary.png"]'),
    ).not.toBeNull();

    const child = mount(
      childBody([makeMessage("p1", "user", remote("delegated"))]),
    );
    expect(shown(child)).toEqual(["delegated"]);

    const stored = mount(childBody([], remote("stored")));
    expect(shown(stored)).toEqual(["stored"]);
  });

  it("R9: a picture that grows the page keeps the bottom in view, unless the reader scrolled up", () => {
    vi.useFakeTimers();
    cleanups.push(() => {
      vi.useRealTimers();
    });
    const callbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          callbacks.push(callback);
        }
        observe(): void {
          /* Triggered by the test. */
        }
        unobserve(): void {
          /* Nothing held. */
        }
        disconnect(): void {
          /* Nothing held. */
        }
      },
    );
    cleanups.push(() => {
      vi.unstubAllGlobals();
    });
    const container = mount(
      conversation([
        makeMessage("a1", "assistant", "![shot](https://example.com/s.png)"),
      ]),
    );
    const stream = container.querySelector<HTMLElement>(".ohb-stream");
    if (!stream) throw new Error("no stream");
    let height = 1000;
    let top = 600;
    Object.defineProperties(stream, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, get: () => 400 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = value;
        },
      },
    });
    const grow = (next: number): void => {
      height = next;
      act(() => {
        for (const callback of callbacks) {
          callback([], {} as ResizeObserver);
        }
        vi.advanceTimersByTime(50);
      });
    };

    grow(1500);
    expect(top).toBeGreaterThanOrEqual(1100);

    act(() => {
      stream.dispatchEvent(new WheelEvent("wheel", { deltaY: -50 }));
    });
    top = 200;
    grow(2000);
    expect(top).toBeLessThan(1100);
  });

  it("L21, L22, L25, I19, I20: clicks and Enter open file refs once, user text stays plain, and local images load", async () => {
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
    cleanups.push(() => {
      if (previousRevoke) {
        Object.defineProperty(URL, "revokeObjectURL", previousRevoke);
      } else {
        Reflect.deleteProperty(URL, "revokeObjectURL");
      }
    });
    const openTarget = vi.fn();
    const loadImage = vi.fn((src: string) =>
      Promise.resolve(
        src === "/repo/chart.png" ? "blob:chat-chart" : undefined,
      ),
    );
    const chatFiles: ChatFilesActions = { openTarget, loadImage };

    const container = mount(
      <ChatFilesContext.Provider value={chatFiles}>
        <ConversationStream
          sessionId="root-session"
          historyState="ready"
          historyHasMore={false}
          historyStale={false}
          onLoadHistory={() => Promise.resolve(false)}
          promptRows={[]}
          messages={[
            makeMessage(
              "u1",
              "user",
              "Please inspect [src/app.ts](/repo/src/app.ts:10) and `README.md`",
            ),
            makeMessage(
              "a1",
              "assistant",
              [
                "Updated [src/app.ts:42](/repo/src/app.ts:42) and `src/utils.ts`.",
                "",
                "![Chart](/repo/chart.png)",
                "![Missing](/tmp/missing.png)",
              ].join("\n"),
            ),
          ]}
          prompts={[]}
          activeRun={undefined}
          isRunning={false}
          reasoningByMessageId={{}}
          commandNotices={null}
        />
      </ChatFilesContext.Provider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // L21: plain user message has no data-file-ref links.
    const userRow = container.querySelector('[data-message-id="u1"]');
    expect(userRow?.querySelector("[data-file-ref]")).toBeNull();

    // L22: clicking link and inline-code path calls openTarget once each.
    const fileLink = container.querySelector<HTMLElement>(
      'a[data-file-ref="/repo/src/app.ts:42"]',
    );
    expect(fileLink).not.toBeNull();
    act(() => {
      fileLink?.click();
    });
    expect(openTarget).toHaveBeenCalledTimes(1);
    expect(openTarget).toHaveBeenCalledWith("/repo/src/app.ts:42");

    // L25: pressing Enter on a focused inline-code path opens it too.
    const codeRef = container.querySelector<HTMLElement>(
      'code[data-file-ref="src/utils.ts"]',
    );
    expect(codeRef).not.toBeNull();
    act(() => {
      codeRef?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(openTarget).toHaveBeenCalledTimes(2);
    expect(openTarget).toHaveBeenLastCalledWith("src/utils.ts");

    // Available images render; a failed image read keeps its placeholder.
    const img = container.querySelector<HTMLImageElement>('img[alt="Chart"]');
    expect(img?.getAttribute("src")).toBe("blob:chat-chart");
    expect(
      container.querySelector('[data-file-src="/tmp/missing.png"]')
        ?.textContent,
    ).toBe("Missing");
    expect(revoke).not.toHaveBeenCalled();
  });

  it("L23: Sidechat variant routes file link clicks through the root ChatFilesContext", () => {
    const openTarget = vi.fn();
    const chatFiles: ChatFilesActions = {
      openTarget,
      loadImage: () => Promise.resolve(undefined),
    };
    const container = mount(
      <ChatFilesContext.Provider value={chatFiles}>
        <ConversationStream
          variant="side-chat"
          sessionId="sidechat-id"
          historyState="ready"
          historyHasMore={false}
          historyStale={false}
          onLoadHistory={() => Promise.resolve(false)}
          promptRows={[]}
          messages={[
            makeMessage(
              "sa1",
              "assistant",
              "See [report.md](/data/scratch/report.md).",
            ),
          ]}
          prompts={[]}
          activeRun={undefined}
          isRunning={false}
          reasoningByMessageId={{}}
          commandNotices={null}
        />
      </ChatFilesContext.Provider>,
    );
    const link = container.querySelector<HTMLElement>(
      'a[data-file-ref="/data/scratch/report.md"]',
    );
    expect(link).not.toBeNull();
    act(() => {
      link?.click();
    });
    expect(openTarget).toHaveBeenCalledTimes(1);
    expect(openTarget).toHaveBeenCalledWith("/data/scratch/report.md");
  });

  it("L21 & L24: SubagentConversationBody supports fromParent and Stored result links and fires once", async () => {
    const openTarget = vi.fn();
    const loadImage = vi.fn((src: string) =>
      Promise.resolve(
        src === "/repo/result.png" ? "blob:stored-result" : undefined,
      ),
    );
    const chatFiles: ChatFilesActions = { openTarget, loadImage };
    const reader = {
      refresh: vi.fn(),
      loadEarlier: vi.fn(() => Promise.resolve(false)),
      loadLater: vi.fn(() => Promise.resolve(false)),
    } as unknown as ReturnType<typeof createSubagentConversationReader>;
    const cache: SubagentReadingCache = new Map();

    // Case 1: fromParent message in subagent history.
    const historyState = {
      selected: { rootSessionId: "root", subagentId: "w1", executionId: "e1" },
      loading: false,
      locating: false,
      reconnecting: false,
      conversation: {
        anchorFound: true,
        executions: [],
        history: { hasMore: false, hasLater: false },
        messages: [
          makeMessage("p1", "user", "Check [app.ts](/repo/src/app.ts:9)"),
        ],
        view: {
          session: { id: "child-session" },
          runs: [],
          reasoningMissing: false,
        },
      },
    } as unknown as UiSubagentConversationReaderState;

    const historyContainer = mount(
      <ChatFilesContext.Provider value={chatFiles}>
        <SubagentConversationBody
          reader={reader}
          state={historyState}
          memory={readingMemory(cache, "root:w1")}
          identity="root:w1"
        />
      </ChatFilesContext.Provider>,
    );
    const parentLink = historyContainer.querySelector<HTMLElement>(
      'a[data-file-ref="/repo/src/app.ts:9"]',
    );
    expect(parentLink).not.toBeNull();
    act(() => {
      parentLink?.click();
    });
    expect(openTarget).toHaveBeenCalledTimes(1);
    expect(openTarget).toHaveBeenCalledWith("/repo/src/app.ts:9");

    // Case 2: Stored result fallback when child messages are empty.
    openTarget.mockClear();
    const storedState = {
      selected: { rootSessionId: "root", subagentId: "w2", executionId: "e2" },
      loading: false,
      locating: false,
      reconnecting: false,
      conversation: {
        anchorFound: true,
        executions: [],
        history: { hasMore: false, hasLater: false },
        messages: [],
        storedResult:
          "Summary in [notes.md](/data/scratch/notes.md)\n\n![Output](/repo/result.png)",
        view: {
          session: { id: "child-session-2" },
          runs: [],
          reasoningMissing: false,
        },
      },
    } as unknown as UiSubagentConversationReaderState;

    const storedContainer = mount(
      <ChatFilesContext.Provider value={chatFiles}>
        <SubagentConversationBody
          reader={reader}
          state={storedState}
          memory={readingMemory(cache, "root:w2")}
          identity="root:w2"
        />
      </ChatFilesContext.Provider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const storedLink = storedContainer.querySelector<HTMLElement>(
      'a[data-file-ref="/data/scratch/notes.md"]',
    );
    expect(storedLink).not.toBeNull();
    act(() => {
      storedLink?.click();
    });
    expect(openTarget).toHaveBeenCalledTimes(1);
    expect(openTarget).toHaveBeenCalledWith("/data/scratch/notes.md");
    expect(
      storedContainer.querySelector('img[alt="Output"]')?.getAttribute("src"),
    ).toBe("blob:stored-result");
  });

  it("I21: CommandNoticeList keeps images as placeholders and never renders live img", () => {
    const container = mount(
      <CommandNoticeList
        notices={[
          {
            id: "n1",
            kind: "success",
            commandId: "custom",
            path: ["custom"],
            createdAt: "2026-11-29T10:00:00.000Z",
            markdown: "![local](./a.png) ![remote](https://example.com/r.png)",
          },
        ]}
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(
      container.querySelector('[data-file-src="./a.png"]')?.textContent,
    ).toBe("local");
    expect(
      container.querySelector('[data-file-src="https://example.com/r.png"]'),
    ).not.toBeNull();
  });
});

// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  SideChatConnection,
  SideChatEntry,
} from "../../runtime/side-chat.js";
import {
  type SidePanelControls,
  useSidePanel,
} from "../side-panel/use-side-panel.js";
import { useSideChats } from "./use-side-chats.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const entry: SideChatEntry = {
  sideChatId: "side-1",
  title: "Side chat 1",
  boundaryMessageId: "m1",
  workingDirectory: "/work",
};

let root: Root;
let panel: SidePanelControls;
let sideChats: ReturnType<typeof useSideChats>;
let finish: (entry: SideChatEntry) => void;
let fail: (error: Error) => void;
const requestFocus = vi.fn();
const onError = vi.fn();
const runtime = {
  openSideChat: vi.fn(
    () =>
      new Promise<SideChatEntry>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
  ),
  listSideChats: vi.fn(() => Promise.resolve([] as SideChatEntry[])),
  closeSideChat: vi.fn(() => Promise.resolve()),
  connectSideChat: vi.fn(
    () =>
      ({
        sideChatId: entry.sideChatId,
        store: {
          subscribe: (): (() => void) => () => undefined,
          getSnapshot: () => ({ permissionSync: { requests: [] } }),
        },
        draft: { requestFocus },
        close: () => Promise.resolve(),
      }) as unknown as SideChatConnection,
  ),
};

function Harness(props: { readonly main: string }): ReactElement {
  panel = useSidePanel(props.main);
  sideChats = useSideChats({
    runtime,
    panel,
    mainSessionId: props.main,
    started: true,
    onError,
  });
  return <></>;
}

async function render(main: string): Promise<void> {
  await act(async () => {
    root.render(<Harness main={main} />);
    await Promise.resolve();
  });
}

const kinds = (): string[] => panel.state.tabs.map((tab) => tab.kind);
const activeKind = (): string | undefined =>
  panel.state.tabs.find((tab) => tab.id === panel.state.activeTabId)?.kind;

/** Opens a side chat from a New tab that sits before a Files tab. */
async function openFromNewTab(): Promise<string> {
  await render("main-a");
  act(() => {
    panel.openPage("newTab");
  });
  const id = panel.state.activeTabId ?? "";
  act(() => {
    panel.openPage("files");
    panel.selectTab(id);
  });
  act(() => {
    sideChats.open(id);
  });
  expect(sideChats.opening).toBe(true);
  return id;
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
});

it("puts the side chat in its New tab's place once the server made it", async () => {
  await openFromNewTab();
  expect(kinds()).toEqual(["newTab", "files"]);
  await act(async () => {
    finish(entry);
    await Promise.resolve();
  });
  expect(kinds()).toEqual(["sideChat", "files"]);
  expect(activeKind()).toBe("sideChat");
  expect(sideChats.opening).toBe(false);
  expect(requestFocus).toHaveBeenCalledTimes(1);
});

it("keeps the New tab and stops waiting when the side chat cannot be made", async () => {
  await openFromNewTab();
  await act(async () => {
    fail(new Error("no"));
    await Promise.resolve();
  });
  expect(kinds()).toEqual(["newTab", "files"]);
  expect(sideChats.opening).toBe(false);
  expect(onError).toHaveBeenCalledTimes(1);
});

it("leaves the New tab alone when another main chat was opened meanwhile", async () => {
  const id = await openFromNewTab();
  await render("main-b");
  await act(async () => {
    finish(entry);
    await Promise.resolve();
  });
  // The pending side chat and Files both belong to main-a.
  expect(kinds()).toEqual(["newTab"]);
  expect(panel.state.activeTabId).toBe(id);
  expect(requestFocus).not.toHaveBeenCalled();
  await render("main-a");
  expect(kinds()).toEqual(["newTab", "files", "sideChat"]);
});

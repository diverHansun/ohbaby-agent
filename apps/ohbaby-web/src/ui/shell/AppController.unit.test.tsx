// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UiBackendClient } from "ohbaby-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSnapshot } from "../../api/daemon/wire.js";
import { createMockRuntime } from "../../dev/mock-runtime.js";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import { OhbabyWebApp } from "../App.js";
import { SessionScreen } from "../session/SessionScreen.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const noFolder: WorkspaceSnapshot = { scopes: [], selectedDirectory: null };
const folder = (directory: string): WorkspaceSnapshot => ({
  scopes: [
    { available: true, directory, lastOpenedAt: 1, loaded: true, position: 0 },
  ],
  selectedDirectory: directory,
});

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

/**
 * The dev mock runtime with a switchable client and workspace, so a test can
 * walk through "no folder → folder opening → connected or failed".
 */
function switchableRuntime(): {
  readonly runtime: OhbabyWebRuntime;
  readonly mockClient: UiBackendClient;
  readonly setState: (
    client: UiBackendClient | null,
    workspace: WorkspaceSnapshot,
  ) => void;
} {
  const base = createMockRuntime("typical");
  const mockClient = base.client;
  if (!mockClient) throw new Error("mock runtime has no client");
  let client: UiBackendClient | null = null;
  let workspace = noFolder;
  const listeners = new Set<() => void>();
  const runtime: OhbabyWebRuntime = {
    ...base,
    get client() {
      return client;
    },
    getWorkspaceSnapshot: () => workspace,
    subscribeWorkspaces: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    runtime,
    mockClient,
    setState: (nextClient, nextWorkspace): void => {
      client = nextClient;
      workspace = nextWorkspace;
      for (const listener of listeners) listener();
    },
  };
}

function mount(runtime: OhbabyWebRuntime): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<OhbabyWebApp runtime={runtime} />);
  });
  return container;
}

function textarea(container: ParentNode): HTMLTextAreaElement {
  const element = container.querySelector("textarea");
  if (!element) throw new Error("textarea not found");
  return element;
}

function typeText(container: ParentNode, text: string): void {
  const element = textarea(container);
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  );
  act(() => {
    if (descriptor?.set) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- React controlled inputs need the native textarea setter in jsdom tests.
      const setValue = descriptor.set;
      Reflect.apply(setValue, element, [text]);
    } else {
      element.value = text;
    }
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function button(container: ParentNode, name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === name ||
      candidate.textContent === name,
  );
  if (!found) throw new Error(`button not found: ${name}`);
  return found;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
}

async function openPicker(container: HTMLElement): Promise<void> {
  const trigger = container.querySelector<HTMLButtonElement>(
    ".ohb-workspace-picker:not(.ohb-device-picker)",
  );
  if (!trigger) throw new Error("workspace picker not found");
  act(() => {
    trigger.click();
  });
  await settle();
}

describe("AppController new-chat draft", () => {
  it("keeps text typed while no instance is reachable and hands it to the composer", async () => {
    const { runtime, mockClient, setState } = switchableRuntime();
    const container = mount(runtime);
    expect(
      container.querySelector(".ohb-draft-fallback-reason"),
    ).not.toBeNull();

    typeText(container, "Keep this draft");
    act(() => {
      setState(mockClient, folder("/workspace"));
    });
    await settle();

    expect(container.querySelector(".ohb-draft-fallback-reason")).toBeNull();
    expect(textarea(container).value).toBe("Keep this draft");
  });

  it("opens the selected draft folder directly and cancels without changing the draft", async () => {
    const { runtime, mockClient, setState } = switchableRuntime();
    setState(mockClient, folder("/w/ohbaby-cli"));
    runtime.draft.setWorkspace("/w/ohbaby-cli");
    const save = vi.spyOn(runtime, "saveDraftWorkspaces");
    const container = mount(runtime);
    typeText(container, "Same words");

    await openPicker(container);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) throw new Error("workspace dialog not open");
    expect(dialog.textContent).toContain("Workspaces for this chat");
    const row = dialog.querySelector(".ohb-workspaces-row");
    expect(row?.querySelector(".ohb-workspaces-name")?.textContent).toBe(
      "ohbaby-cli",
    );
    expect(row?.querySelector(".ohb-workspaces-primary")?.textContent).toBe(
      "Primary",
    );
    act(() => {
      button(dialog, "Remove ohbaby-cli").click();
    });
    act(() => {
      button(dialog, "Cancel").click();
    });
    expect(save).not.toHaveBeenCalled();
    expect(button(container, "Workspace: ohbaby-cli")).toBeTruthy();
    expect(textarea(container).value).toBe("Same words");
  });

  it("opens the empty editor directly and makes the first folder primary on save", async () => {
    const { runtime, mockClient, setState } = switchableRuntime();
    setState(mockClient, folder("/workspace"));
    const save = vi.spyOn(runtime, "saveDraftWorkspaces");
    const container = mount(runtime);
    typeText(container, "Question for the new folder");
    expect(button(container, "Workspace: Choose workspaces")).toBeTruthy();

    await openPicker(container);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) throw new Error("workspace dialog not open");
    act(() => {
      button(dialog, "Open folder…").click();
    });
    await settle();
    act(() => {
      button(document.body, "/").click();
    });
    await settle();
    act(() => {
      button(document.body, "Choose this folder").click();
    });
    await settle();
    expect(save).not.toHaveBeenCalled();
    expect(document.querySelector(".ohb-workspaces-primary")?.textContent).toBe(
      "Primary",
    );
    await act(async () => {
      button(document.body, "Save").click();
      await Promise.resolve();
    });
    await settle();

    expect(save).toHaveBeenCalledWith({
      workspaceDirectory: "/",
      additionalWorkspaceDirectories: [],
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(textarea(container).value).toBe("Question for the new folder");
  });

  it("only registers a folder opened from the sidebar; the current place stays", async () => {
    const { runtime, mockClient, setState } = switchableRuntime();
    setState(mockClient, folder("/workspace"));
    const openFolder = vi.fn((directory: string) => Promise.resolve(directory));
    const openDraft = vi.fn((): Promise<void> => Promise.resolve());
    runtime.openFolder = openFolder;
    runtime.openDraft = openDraft;
    const container = mount(runtime);

    act(() => {
      const sidebar = container.querySelector(".ohb-sidebar");
      if (!sidebar) throw new Error("sidebar missing");
      button(sidebar, "Open folder…").click();
    });
    await settle();
    act(() => {
      button(container, "/").click();
    });
    await settle();
    await act(async () => {
      button(container, "Choose this folder").click();
      await Promise.resolve();
    });
    await settle();

    expect(openFolder).toHaveBeenCalledWith("/");
    expect(openDraft).not.toHaveBeenCalled();
  });

  it("edits an open chat's folders from the same button", async () => {
    const runtime = createMockRuntime("running");
    const sessionId =
      runtime.store.getSnapshot().view.snapshot?.activeSessionId;
    const save = vi.spyOn(runtime, "updateSessionWorkspaces");
    const container = mount(runtime);
    await settle();
    const bar = container.querySelector(".ohb-composer-bar");
    expect(bar?.querySelector(".ohb-workspace-picker")).not.toBeNull();

    await openPicker(container);
    const dialog = document.querySelector<HTMLElement>("[role='dialog']");
    expect(dialog?.textContent).toContain("Workspaces for this chat");
    act(() => {
      dialog
        ?.querySelector<HTMLButtonElement>(
          ".ohb-workspaces-row .ohb-icon-button",
        )
        ?.click();
    });
    await act(async () => {
      if (dialog) button(dialog, "Save").click();
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(save).toHaveBeenCalledWith(sessionId, {
      workspaceDirectory: null,
      additionalWorkspaceDirectories: [],
    });
    expect(document.querySelector("[role='dialog']")).toBeNull();
    expect(button(container, "Workspace: Choose workspaces")).toBeTruthy();
  });

  it("keeps a draft dialog open with the reason when its new primary cannot connect", async () => {
    const { runtime, mockClient, setState } = switchableRuntime();
    setState(mockClient, folder("/workspace"));
    runtime.draft.setSelection({
      workspaceDirectory: "/w/a",
      additionalWorkspaceDirectories: ["/w/b"],
    });
    runtime.saveDraftWorkspaces = vi.fn(() =>
      Promise.reject(new Error("Directory is unavailable: /w/b")),
    );
    const container = mount(runtime);
    await openPicker(container);
    act(() => {
      button(document.body, "Make primary: b").click();
    });
    await act(async () => {
      button(document.body, "Save").click();
      await Promise.resolve();
    });
    await settle();
    expect(
      document.querySelector("[role='dialog'] [role='alert']")?.textContent,
    ).toBe("Directory is unavailable: /w/b");
    expect(container.querySelector(".ohb-notice")).toBeNull();
    expect(button(container, "Workspace: a, 1 more folder")).toBeTruthy();
  });

  it.each(["prompt", "skill"])(
    "freezes the draft's folders until a failed first %s returns them",
    async (kind) => {
      const { runtime, mockClient, setState } = switchableRuntime();
      setState(mockClient, folder("/workspace"));
      runtime.draft.setSelection({
        workspaceDirectory: "/w/a",
        additionalWorkspaceDirectories: ["/w/b"],
      });
      let fail!: (error: Error) => void;
      const pending = new Promise<never>((_resolve, reject) => {
        fail = reject;
      });
      runtime.submitPrompt = (): Promise<never> => pending;
      runtime.executeSlashCommand = (): Promise<never> => pending;
      const container = mount(runtime);
      const picker = (): HTMLButtonElement =>
        button(container, "Workspace: a, 1 more folder");
      expect(picker().disabled).toBe(false);
      typeText(container, kind === "prompt" ? "Hello" : "/unknown-skill go");
      await settle();
      act(() => {
        button(container, "Send message").click();
      });
      await settle();
      expect(picker().disabled).toBe(true);
      await act(async () => {
        fail(new Error("Directory is unavailable: /w/b"));
        await Promise.resolve();
      });
      await settle();
      expect(picker().disabled).toBe(false);
      expect(container.textContent).toContain("Directory is unavailable: /w/b");
    },
  );

  it("does not show a connection state when there is no instance to connect to", () => {
    const { runtime } = switchableRuntime();
    runtime.store.setConnectionState("connecting");
    const container = mount(runtime);

    expect(container.querySelector(".ohb-connection-state")).toBeNull();
  });
});

describe("AppController cleanup notice", () => {
  it.each([true, false])(
    "follows the desktop's answer after a start: %s",
    async (pending) => {
      const takeCleanupNotice = vi.fn(() => Promise.resolve(pending));
      vi.stubGlobal("ohbabyDesktop", { takeCleanupNotice });
      const container = mount(createMockRuntime("typical"));
      await settle();

      expect(takeCleanupNotice).toHaveBeenCalledOnce();
      const notice = container.querySelector(
        ".ohb-notice-stack [role='status']",
      );
      if (pending) expect(notice?.textContent).toContain("Check task status");
      else expect(notice).toBeNull();
    },
  );

  it("keeps the only positive answer when StrictMode repeats the effect", async () => {
    const takeCleanupNotice = vi
      .fn(() => Promise.resolve(false))
      .mockResolvedValueOnce(true);
    vi.stubGlobal("ohbabyDesktop", { takeCleanupNotice });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => {
      root.render(
        <StrictMode>
          <OhbabyWebApp runtime={createMockRuntime("typical")} />
        </StrictMode>,
      );
    });
    await settle();

    expect(takeCleanupNotice).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll(".ohb-notice")).toHaveLength(1);
  });
});

describe("AppController on a narrow window", () => {
  it("closes the sidebar drawer after a session is chosen", async () => {
    vi.stubGlobal(
      "matchMedia",
      (query: string): Partial<MediaQueryList> => ({
        matches: query.includes("max-width"),
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    );
    const { runtime, mockClient, setState } = switchableRuntime();
    setState(mockClient, folder("/Users/demo/Projects/ohbaby-agent"));
    const container = mount(runtime);
    const shell = (): Element | null => container.querySelector(".ohb-shell");

    expect(shell()?.classList.contains("is-sidebar-open")).toBe(false);
    act(() => {
      button(container, "Open sidebar").click();
    });
    expect(shell()?.classList.contains("is-sidebar-open")).toBe(true);

    act(() => {
      button(container, "Select Refactor the session sidebar").click();
    });
    expect(shell()?.classList.contains("is-sidebar-open")).toBe(false);
    await settle();
  });
});

describe("dev mock runtime", () => {
  it("returns synchronous unsubscribe functions for event subscriptions", () => {
    const client = createMockRuntime("running").client;
    const unsubscribe = client?.subscribeEvents(() => undefined);
    expect(typeof unsubscribe).toBe("function");
  });
});

describe("improve-3 sidebar actions", () => {
  it("opens the search card with Cmd/Ctrl+K without opening a collapsed sidebar", () => {
    const container = mount(createMockRuntime("typical"));
    act(() => {
      button(container, "Collapse sidebar").click();
    });
    act(() => {
      textarea(container).focus();
    });
    const shortcut = (modifier: "ctrlKey" | "metaKey"): void => {
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "k",
            [modifier]: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    };
    shortcut("ctrlKey");
    expect(
      container
        .querySelector(".ohb-shell")
        ?.classList.contains("is-sidebar-open"),
    ).toBe(false);
    const search = (): HTMLInputElement | null =>
      document.querySelector<HTMLInputElement>('[role="combobox"]');
    const input = search();
    if (!input) throw new Error("Missing search input");
    expect(input.closest('[role="dialog"]')?.getAttribute("aria-modal")).toBe(
      "true",
    );
    expect(document.activeElement).toBe(input);
    // A second shortcut while the card is open opens nothing new.
    shortcut("metaKey");
    expect(document.querySelectorAll('[role="combobox"]')).toHaveLength(1);
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(search()).toBeNull();
    expect(document.activeElement).toBe(textarea(container));
  });

  it("releases a search anchor in live messages as soon as a new prompt is sent", async () => {
    const runtime = createMockRuntime("running");
    const client = runtime.client;
    const session = runtime.store.getSnapshot().sessionSync.view?.session;
    const anchor = session?.messages[0];
    if (!client || !session || !anchor)
      throw new Error("Missing running chat fixture");
    const submit = vi.spyOn(runtime, "submitPrompt").mockImplementation(
      () =>
        new Promise(() => {
          // Keep the daemon receipt pending until after the follow assertion.
        }),
    );
    const clearLocation = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => {
      root.render(
        <SessionScreen
          modelSaves={new Map()}
          runtime={runtime}
          client={client}
          location={{
            sessionId: session.id,
            messageId: anchor.id,
            ticket: 1,
            selection: runtime.getSelectionGeneration(),
          }}
          clearLocation={clearLocation}
          onOpenModelSettings={vi.fn()}
          onError={vi.fn()}
        />,
      );
    });
    expect(
      container.querySelector(`[data-message-id="${anchor.id}"]`),
    ).toBeTruthy();
    expect(clearLocation).not.toHaveBeenCalled();
    typeText(container, "Follow this new prompt");
    act(() => {
      button(container, "Send message").click();
    });
    await settle();
    expect(submit).toHaveBeenCalledOnce();
    expect(clearLocation).toHaveBeenCalledOnce();
  });

  it("opens a search result in another chat, displays its old message, and returns to the live conversation", async () => {
    vi.useFakeTimers();
    try {
      const runtime = createMockRuntime("typical");
      const container = mount(runtime);
      act(() => {
        button(container, "Search chats").click();
      });
      const input =
        document.querySelector<HTMLInputElement>('[role="combobox"]');
      const descriptor = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      );
      if (!input) throw new Error("Missing search input");
      act(() => {
        descriptor?.set?.call(input, "sidebar layout");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      const result = document.querySelector<HTMLElement>(".ohb-search-row");
      if (!result) throw new Error("Missing search result");
      act(() => {
        result.click();
      });
      await settle();
      const id = runtime.store.getSnapshot().sessionSync.scope?.sessionId;
      expect(id).toBeTruthy();
      const row = container.querySelector(
        `[data-message-id="${id ?? ""}-message"]`,
      );
      expect(row?.textContent).toContain(
        "A previous message about sidebar layout.",
      );
      act(() => {
        button(container, "Back to latest").click();
      });
      expect(container.contains(row)).toBe(false);
      expect(runtime.store.getSnapshot().sessionSync.scope?.sessionId).toBe(id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns focus to the Search button after the card closes", () => {
    const container = mount(createMockRuntime("typical"));
    act(() => {
      button(container, "Search chats").focus();
      button(container, "Search chats").click();
    });
    const layer = document.querySelector(".ohb-search-layer");
    if (!layer) throw new Error("Missing search layer");
    act(() => {
      layer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(document.querySelector('[role="combobox"]')).toBeNull();
    expect(document.activeElement).toBe(button(container, "Search chats"));
  });

  it("keeps the row and reports the backend reason when moving fails", async () => {
    const runtime = createMockRuntime("typical");
    const container = mount({
      ...runtime,
      moveSession: () =>
        Promise.reject(new Error("Workspace folder is not readable.")),
    });
    act(() => {
      button(container, "Actions for Refactor the session sidebar").click();
    });
    act(() => {
      button(document, "Move to workspace…").click();
    });
    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          '[role="menuitem"][title="/Users/demo/Projects/pi-web"]',
        )
        ?.click();
    });
    await settle();
    expect(container.textContent).toContain(
      "Workspace folder is not readable.",
    );
    expect(
      button(container, "Select Refactor the session sidebar").closest(
        ".ohb-workspace-group",
      )?.textContent,
    ).toContain("ohbaby-agent");
    expect(container.querySelector('[aria-label="Moving chat"]')).toBeNull();
  });
});

it("shows one actionable notice for repeated failures to open a chat and animates it out", async () => {
  const runtime = createMockRuntime("typical");
  runtime.openSession = vi.fn().mockRejectedValue(
    Object.assign(new Error("Internal directory validation failed"), {
      status: 400,
      code: "directory-unavailable",
    }),
  );
  vi.useFakeTimers();
  try {
    const container = mount(runtime);
    const select = button(container, "Select Refactor the session sidebar");
    await act(async () => {
      select.click();
      select.click();
      await Promise.resolve();
    });
    const notices = (): NodeListOf<Element> =>
      container.querySelectorAll(".ohb-notice-stack .ohb-banner");
    expect(notices()).toHaveLength(1);
    expect(notices()[0].textContent).toContain("Move to workspace");
    expect(notices()[0].textContent).not.toContain("Internal directory");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(container.querySelector(".ohb-notice.is-exiting")).not.toBeNull();
    expect(notices()).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(notices()).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a notice open until both the pointer and keyboard focus leave it", async () => {
  const runtime = createMockRuntime("typical");
  runtime.openSession = vi
    .fn()
    .mockRejectedValue(new Error("Session not found"));
  vi.useFakeTimers();
  try {
    const container = mount(runtime);
    await act(async () => {
      button(container, "Select Refactor the session sidebar").click();
      await Promise.resolve();
    });
    const notice = container.querySelector(".ohb-notice");
    if (!(notice instanceof HTMLElement)) throw new Error("No notice shown");
    act(() => {
      notice.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(notice.classList.contains("is-exiting")).toBe(false);

    const dismiss = button(notice, "Dismiss");
    act(() => {
      dismiss.focus();
      notice.dispatchEvent(
        new MouseEvent("mouseout", {
          bubbles: true,
          relatedTarget: document.body,
        }),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(notice.classList.contains("is-exiting")).toBe(false);

    act(() => {
      dismiss.blur();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(notice.classList.contains("is-exiting")).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(container.querySelector(".ohb-notice")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("says why an SSH device refused a message, and keeps the text", async () => {
  const runtime: OhbabyWebRuntime = {
    ...createMockRuntime("ssh"),
    submitPrompt: () =>
      Promise.reject(
        Object.assign(new Error("identity differs"), {
          status: 400,
          code: "MISMATCH",
          stage: "identity",
        }),
      ),
  };
  const container = mount(runtime);
  await settle();
  typeText(container, "hello");
  await act(async () => {
    button(container, "Send message").click();
    await Promise.resolve();
  });
  await settle();
  expect(container.querySelector("[role=alert]")?.textContent).toContain(
    "isn't the device you connected to before",
  );
  expect(textarea(container).value).toBe("hello");
});

it("opens Connections in Settings from a new chat's device menu", async () => {
  const base = createMockRuntime("ssh");
  const container = mount({ ...base, ssh: { ...base.ssh, available: true } });
  await settle();
  act(() => {
    button(container, "New chat").click();
  });
  await settle();
  act(() => {
    button(container, "Device: Local").click();
  });
  const manage = await vi.waitFor(() => {
    const found = [
      ...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]"),
    ].find(({ textContent }) => textContent === "Manage connections…");
    if (!found) throw new Error("the menu is not open yet");
    return found;
  });
  act(() => {
    manage.click();
  });
  expect(
    document.querySelector(".ohb-settings-dialog [aria-label=Connections]"),
  ).toBeTruthy();
});

it("moves a disconnected SSH chat between its folders without contacting the device", async () => {
  const base = createMockRuntime("ssh");
  const request = vi.fn<typeof base.ssh.request>((input, signal) =>
    base.ssh.request(input, signal),
  );
  const changeRemoteSession = vi.fn<typeof base.changeRemoteSession>((input) =>
    base.changeRemoteSession(input),
  );
  const runtime: OhbabyWebRuntime = {
    ...base,
    ssh: { ...base.ssh, available: true, request },
    changeRemoteSession,
  };
  const container = mount(runtime);
  await settle();
  const openMove = async (): Promise<void> => {
    act(() => {
      button(container, "Actions for Move the site to Astro").click();
    });
    act(() => {
      item("Move to workspace…").click();
    });
    await settle();
  };
  const items = (): HTMLButtonElement[] => [
    ...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]"),
  ];
  const item = (text: string): HTMLButtonElement => {
    const found = items().find((entry) => entry.textContent === text);
    if (!found) throw new Error(`no menu item ${text}`);
    return found;
  };

  await openMove();
  // The other device's folder and "Remove from workspace" are not offered.
  expect(items().map(({ textContent }) => textContent)).toEqual([
    "Move to workspace",
    "web(current)",
    "garden-sensors",
    "Open folder…",
  ]);
  act(() => {
    item("garden-sensors").click();
  });
  await vi.waitFor(() => {
    expect(
      runtime.catalog.getSnapshot().sessions.find(({ id }) => id === "ssh_2")
        ?.remoteWorkspace,
    ).toMatchObject({
      disconnected: true,
      directories: [{ id: "dir_2" }, { id: "dir_1" }],
    });
  });
  expect(request).not.toHaveBeenCalled();
  await settle();

  await openMove();
  act(() => {
    item("Open folder…").click();
  });
  expect(document.querySelector("[role=dialog]")?.textContent).toContain(
    "Resume it first",
  );
  expect(request).not.toHaveBeenCalled();
});

it.each(["the chat", "elsewhere"])(
  "allows a legacy paused chat to restore access once from %s",
  async (entry) => {
    const runtime = createMockRuntime("ssh");
    const container = mount(runtime);
    await settle();
    await act(async () => {
      button(container, "Select Move the site to Astro").click();
      await Promise.resolve();
    });
    const refuse = (callId: string): void => {
      const { sessionSync } = runtime.store.getSnapshot();
      const { view } = sessionSync;
      if (!view) throw new Error("no open chat");
      act(() => {
        runtime.store.setSessionSync({
          ...sessionSync,
          view: {
            ...view,
            session: {
              ...view.session,
              messages: [
                {
                  id: `message-${callId}`,
                  role: "assistant",
                  createdAt: "2026-12-24T00:00:00Z",
                  parts: [
                    {
                      type: "tool-result",
                      result: { callId, output: "", sshCode: "DISCONNECTED" },
                    },
                  ],
                },
              ],
            },
          },
        });
      });
    };
    const prompt = (): Element | null =>
      container.querySelector(".ohb-ssh-access");
    const disconnected = async (expected: boolean): Promise<void> => {
      await vi.waitFor(() => {
        expect(
          runtime.catalog
            .getSnapshot()
            .sessions.find(({ id }) => id === "ssh_2")?.remoteWorkspace
            ?.disconnected,
        ).toBe(expected);
      });
      await settle();
    };
    refuse("call-1");
    expect(prompt()?.textContent).toContain("Resume");
    if (entry === "the chat")
      act(() => {
        prompt()?.querySelector("button")?.click();
      });
    else
      await act(async () => {
        await runtime.changeRemoteSession({
          action: "restoreAccess",
          sessionId: "ssh_2",
          accessVersion: 1,
        });
      });
    await disconnected(false);
    expect(prompt()).toBeNull();

    expect(container.querySelector(".ohb-device-picker")?.tagName).toBe("SPAN");
  },
);

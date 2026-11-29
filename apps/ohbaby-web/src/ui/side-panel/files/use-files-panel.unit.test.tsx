// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { UiBackendClient } from "ohbaby-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionFilesApi } from "../../../api/daemon/session-files.js";
import type { SidePanelControls } from "../use-side-panel.js";
import { fileManagerName, useFilesPanel } from "./use-files-panel.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});

function codedError(status: number, code: string): Error {
  return Object.assign(new Error(code), { status, code });
}

const TARGETS = {
  platform: "darwin",
  editors: [{ id: "vscode", label: "VS Code" }],
  revealLabel: "Show in Finder",
} as const;

const panel = {
  state: { open: false, tabs: [], activeTabId: undefined },
  updateTabs: vi.fn(),
  revealPage: vi.fn(),
} as unknown as SidePanelControls;

const client = {
  subscribeEvents: () => () => undefined,
} as unknown as UiBackendClient;

function setup(api: Partial<SessionFilesApi>): {
  readonly latest: () => ReturnType<typeof useFilesPanel>;
  readonly onError: ReturnType<typeof vi.fn>;
} {
  const full: SessionFilesApi = {
    scope: () =>
      Promise.resolve({
        sessionId: "root",
        workspaceBound: true,
        workspaceDirectory: "/repo",
        fileGeneration: "g1",
        sessionRootPath: "/data/scratch",
      }),
    list: () => new Promise(() => undefined),
    read: () => new Promise(() => undefined),
    download: () => new Promise(() => undefined),
    watch: () =>
      Promise.resolve({ activeCount: 0, skippedMissing: [], rejected: [] }),
    open: () => Promise.resolve(),
    openTargets: () => Promise.resolve(TARGETS),
    subscribe: () => () => undefined,
    ...api,
  };
  const onError = vi.fn();
  let result: ReturnType<typeof useFilesPanel> | undefined;
  function Probe(): ReactElement | null {
    result = useFilesPanel({
      api: full,
      client,
      rootSessionId: "root",
      panel,
      onError,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => {
    root.render(<Probe />);
  });
  cleanups.push(() => {
    act(() => {
      root.unmount();
    });
  });
  return {
    latest: () => {
      if (!result) throw new Error("not rendered");
      return result;
    },
    onError,
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 8; index++) await Promise.resolve();
  });
}

describe("Files panel open targets", () => {
  it("names the file manager by platform, never by the menu sentence", () => {
    expect(fileManagerName({ ...TARGETS, platform: "win32" })).toBe("Explorer");
    expect(fileManagerName({ ...TARGETS, platform: "linux" })).toBe(
      "File Manager",
    );
    expect(fileManagerName({ ...TARGETS, revealLabel: null })).toBeUndefined();
    expect(fileManagerName(undefined)).toBeUndefined();
  });

  it("asks once a minute and stops asking after a remote refusal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const openTargets = vi.fn(() => Promise.resolve(TARGETS));
    const t = setup({ openTargets });
    await settle();
    expect(openTargets).toHaveBeenCalledOnce();
    expect(t.latest().targets).toEqual(TARGETS);
    t.latest().loadTargets();
    expect(openTargets).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 61_000);
    openTargets.mockReturnValueOnce(
      Promise.reject(codedError(403, "EXTERNAL_OPEN_LOOPBACK_ONLY")),
    );
    t.latest().loadTargets();
    await settle();
    expect(t.latest().targets).toBeUndefined();
    t.latest().loadTargets();
    expect(openTargets).toHaveBeenCalledTimes(2);
  });

  it("hides Open in after any other failure and asks again next time", async () => {
    const openTargets = vi
      .fn()
      .mockReturnValueOnce(Promise.reject(new TypeError("Failed to fetch")))
      .mockReturnValue(Promise.resolve(TARGETS));
    const t = setup({ openTargets });
    await settle();
    expect(t.latest().targets).toBeUndefined();
    t.latest().loadTargets();
    await settle();
    expect(t.latest().targets).toEqual(TARGETS);
  });

  it("says which app failed and checks the apps again when one is gone", async () => {
    const openTargets = vi.fn(() => Promise.resolve(TARGETS));
    const t = setup({
      openTargets,
      open: () => Promise.reject(codedError(400, "OPEN_TARGET_UNAVAILABLE")),
    });
    await settle();
    t.latest().openIn({ root: "workspace", path: "a.ts" }, "vscode", "VS Code");
    await settle();
    expect(t.onError).toHaveBeenCalledWith("Couldn't open in VS Code.");
    expect(openTargets).toHaveBeenCalledTimes(2);
  });

  it("reports a refused clipboard", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: () => Promise.reject(new Error("denied")) },
    });
    // jsdom has no execCommand, so the selection fallback fails as well.
    try {
      const t = setup({});
      await settle();
      t.latest().copy("/repo/a.ts");
      await settle();
      expect(t.onError).toHaveBeenCalledWith("Couldn't copy to the clipboard.");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("L32: waits for scope before opening, and falls back to outside when scope fails", async () => {
    const revealPage = vi.mocked(panel.revealPage);
    revealPage.mockClear();
    let resolveScope!: (value: {
      sessionId: string;
      workspaceBound: boolean;
      workspaceDirectory: string | null;
      fileGeneration: string;
      sessionRootPath: string;
    }) => void;
    const t = setup({
      scope: () =>
        new Promise((resolve) => {
          resolveScope = resolve;
        }),
    });

    t.latest().openTarget("/repo/src/app.ts:42");
    expect(revealPage).not.toHaveBeenCalled();

    resolveScope({
      sessionId: "root",
      workspaceBound: true,
      workspaceDirectory: "/repo",
      fileGeneration: "g1",
      sessionRootPath: "/data/scratch",
    });
    await settle();
    expect(revealPage).toHaveBeenCalledTimes(1);
    const firstCall = revealPage.mock.calls[0];
    expect(firstCall[0]).toBe("files");
    expect(firstCall[1]).toMatchObject({
      root: "workspace",
      preview: {
        root: "workspace",
        path: "src/app.ts",
        line: 42,
      },
    });

    revealPage.mockClear();
    const tFail = setup({
      scope: () => Promise.reject(new Error("offline")),
    });
    tFail.latest().openTarget("/etc/hosts");
    await settle();
    expect(revealPage).toHaveBeenCalledWith(
      "files",
      expect.objectContaining({
        preview: undefined,
        outside: { path: "/etc/hosts" },
      }),
    );

    revealPage.mockClear();
    tFail.latest().openTarget("src/app.ts:9");
    await settle();
    expect(revealPage).toHaveBeenCalledWith(
      "files",
      expect.objectContaining({
        preview: undefined,
        outside: { path: "src/app.ts", line: 9 },
      }),
    );
  });
});

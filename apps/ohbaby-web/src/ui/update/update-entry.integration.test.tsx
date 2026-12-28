// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import { createMockRuntime } from "../../dev/mock-runtime.js";
import type {
  DesktopUpdate,
  DesktopUpdateState,
} from "../../ohbaby-desktop.js";
import { AboutSection } from "../settings/AboutSection.js";
import { SidebarUpdate } from "../sidebar/SidebarUpdate.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

type Listener = (state: DesktopUpdateState) => void;

function host(first: Partial<DesktopUpdateState> = {}): {
  readonly update: Pick<DesktopUpdate, "subscribe"> & {
    readonly getState: Mock<DesktopUpdate["getState"]>;
    readonly open: Mock<DesktopUpdate["open"]>;
    readonly check: Mock<DesktopUpdate["check"]>;
    readonly getCliVersion: Mock<DesktopUpdate["getCliVersion"]>;
  };
  readonly listeners: ReadonlySet<Listener>;
  readonly push: (fields: Partial<DesktopUpdateState>) => void;
} {
  const listeners = new Set<Listener>();
  const full = (fields: Partial<DesktopUpdateState>): DesktopUpdateState => ({
    status: "idle",
    currentVersion: "0.1.26",
    ...fields,
  });
  const update = {
    getState: vi.fn<DesktopUpdate["getState"]>(() =>
      Promise.resolve(full(first)),
    ),
    subscribe: (listener: Listener): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open: vi.fn<DesktopUpdate["open"]>(() => Promise.resolve()),
    check: vi.fn<DesktopUpdate["check"]>(() => Promise.resolve()),
    getCliVersion: vi.fn<DesktopUpdate["getCliVersion"]>(() =>
      Promise.resolve(null),
    ),
  };
  vi.stubGlobal("ohbabyDesktop", { update });
  return {
    update,
    listeners,
    push: (fields: Partial<DesktopUpdateState>): void => {
      act(() => {
        for (const listener of listeners) listener(full(fields));
      });
    },
  };
}

async function show(element: ReactElement): Promise<void> {
  await act(async () => {
    root.render(element);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label,
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}

async function click(label: string): Promise<void> {
  await act(async () => {
    button(label).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("sidebar update line", () => {
  it("shows nothing in a browser or beside an app without the updater", async () => {
    await show(<SidebarUpdate />);
    expect(container.childElementCount).toBe(0);
    vi.stubGlobal("ohbabyDesktop", {});
    await show(<SidebarUpdate key="app" />);
    expect(container.childElementCount).toBe(0);
  });

  it("follows the update and always opens the update window", async () => {
    const { push, update } = host();
    await show(<SidebarUpdate />);
    expect(container.childElementCount).toBe(0);
    push({ status: "available", version: "0.1.27" });
    await click("Update to 0.1.27");
    push({ status: "downloading", version: "0.1.27", percent: 43 });
    await click("Downloading 43%");
    push({ status: "ready", version: "0.1.27" });
    await click("Restart to update");
    expect(update.open).toHaveBeenCalledTimes(3);
    push({ status: "idle" });
    expect(container.childElementCount).toBe(0);
  });

  it("keeps a pushed state over the slower first read, and unsubscribes", async () => {
    const { listeners, push, update } = host();
    let answer: (state: DesktopUpdateState) => void = () => undefined;
    update.getState.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await show(<SidebarUpdate />);
    push({ status: "ready", version: "0.1.27" });
    await act(async () => {
      answer({ status: "idle", currentVersion: "0.1.26" });
      await Promise.resolve();
    });
    expect(container.textContent).toBe("Restart to update");
    await show(<p />);
    expect(listeners.size).toBe(0);
  });
});

describe("About version", () => {
  const settings = createMockRuntime("settings").settings;
  const about = (visible = true): ReactElement => (
    <AboutSection settings={settings} visible={visible} />
  );

  it("offers no update check in a browser", async () => {
    await show(about());
    await act(async () => {
      await vi.waitFor(() => {
        expect(container.textContent).toContain("0.1.16");
      });
    });
    expect(container.textContent).not.toContain("Check for updates");
    expect(container.querySelector(".ohb-about-cli")).toBeNull();
  });

  it("answers a check here, and stays quiet about background ones", async () => {
    const { push, update } = host();
    await show(about());
    push({ status: "error", message: "Background failure." });
    expect(container.textContent).not.toContain("Background failure.");
    push({ status: "idle" });
    await click("Check for updates");
    expect(update.check).toHaveBeenCalledOnce();
    push({ status: "checking" });
    expect(button("Checking…").disabled).toBe(true);
    push({ status: "idle", message: "You’re up to date." });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "You’re up to date.",
    );
    push({ status: "available", version: "0.1.27" });
    expect(container.querySelector('[role="status"]')).toBeNull();
    await click("Update to 0.1.27");
    expect(update.open).toHaveBeenCalledOnce();
  });

  it("says so when the check itself cannot run", async () => {
    const { update } = host();
    update.check.mockRejectedValue(new Error("gone"));
    await show(about());
    await click("Check for updates");
    expect(container.textContent).toContain("Couldn't check for updates.");
  });

  it.each([null, "0.1.26", "not a version"])(
    "says nothing about a terminal version of %s",
    async (version) => {
      const { update } = host();
      update.getCliVersion.mockResolvedValue(
        version === null ? null : { version, kind: "script" },
      );
      await show(about());
      expect(container.querySelector(".ohb-about-cli")).toBeNull();
    },
  );

  it("says nothing when the terminal version cannot be read", async () => {
    const { update } = host();
    update.getCliVersion.mockRejectedValue(new Error("timeout"));
    await show(about());
    expect(container.querySelector(".ohb-about-cli")).toBeNull();
  });

  it("offers the command for an older script install until it matches on reopening", async () => {
    const { update } = host();
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    update.getCliVersion.mockResolvedValue({
      version: "0.1.25",
      kind: "script",
    });
    await show(about());
    const note = container.querySelector(".ohb-about-cli");
    expect(note?.textContent).toContain("0.1.25");
    expect(note?.textContent).toContain(
      "Quit the app, then run ohbaby update 0.1.26.",
    );
    await act(async () => {
      note?.querySelector("button")?.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("ohbaby update 0.1.26");
    update.getCliVersion.mockResolvedValue({
      version: "0.1.26",
      kind: "script",
    });
    await show(about(false));
    await show(about());
    expect(container.querySelector(".ohb-about-cli")).toBeNull();
    expect(update.getCliVersion).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["npm", "update the CLI with npm"],
    ["other", "the way you installed it"],
  ] as const)(
    "only gives advice about an older %s install",
    async (kind, advice) => {
      const { update } = host();
      update.getCliVersion.mockResolvedValue({ version: "0.1.25", kind });
      await show(about());
      const note = container.querySelector(".ohb-about-cli");
      expect(note?.textContent).toContain(advice);
      expect(note?.querySelector("button, code")).toBeNull();
    },
  );

  it("points a newer terminal to an app update, never a downgrade", async () => {
    const { update } = host();
    update.getCliVersion.mockResolvedValue({
      version: "0.1.27",
      kind: "script",
    });
    await show(about());
    const note = container.querySelector(".ohb-about-cli")?.textContent;
    expect(note).toContain("0.1.27");
    expect(note).toContain("Check for updates");
    expect(note).not.toContain("ohbaby update");
  });
});

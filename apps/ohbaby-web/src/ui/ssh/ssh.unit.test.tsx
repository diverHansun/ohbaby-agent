// @vitest-environment jsdom
import type { UiSshRequest, UiSshResult } from "ohbaby-sdk";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SshApi } from "../../runtime/index.js";
import { DevicePicker, type DevicePickerState } from "./DevicePicker.js";
import { RemoteFolderDialog } from "./RemoteFolderDialog.js";
import { SshConnectionDialog } from "./SshConnectionDialog.js";
import { SshLoginDialog } from "./SshLoginDialog.js";
import { remoteCrumbs, sshErrorText } from "./ssh-text.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
});

async function mount(element: ReactElement): Promise<Root> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(element);
    await Promise.resolve();
  });
  return root;
}

function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (item) =>
      item.getAttribute("aria-label") === name || item.textContent === name,
  );
  if (!found) throw new Error(`button not found: ${name}`);
  return found;
}

async function click(name: string): Promise<void> {
  await act(async () => {
    button(name).click();
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
}

function type(selector: string, value: string): void {
  const input = document.querySelector<HTMLInputElement>(selector);
  if (!input) throw new Error(`no field ${selector}`);
  act(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- React controlled inputs need the native setter.
    const set = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    if (set) Reflect.apply(set, input, [value]);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function api(
  answer: (request: UiSshRequest) => UiSshResult | Promise<UiSshResult>,
): SshApi & { readonly sent: UiSshRequest[]; readonly released: string[] } {
  const sent: UiSshRequest[] = [];
  const released: string[] = [];
  return {
    available: true,
    sent,
    released,
    release: (operationId) => released.push(operationId),
    request: async (request): Promise<UiSshResult> => {
      sent.push(request);
      return answer(request);
    },
  };
}

const refused = (code: string, stage: string): Error =>
  Object.assign(new Error("refused"), { status: 422, code, stage });

const listing = (directory: string): UiSshResult => ({
  kind: "directory",
  operationId: "op",
  label: "hansun-pi",
  deviceId: "device",
  target: { host: "hansun-pi" },
  directory,
  home: "/home/pi",
  parent: null,
  children: [{ name: "web", directory: `${directory}/web` }],
  skipped: 0,
});

const BROWSE = {
  action: "browse",
  draftId: "draft",
  host: "hansun-pi",
} as const;

describe("choosing a folder on a device", () => {
  it("walks fingerprint, password and folder, then hands over the operation", async () => {
    const ssh = api((request) =>
      request.action === "browse"
        ? {
            kind: "fingerprint",
            operationId: "op",
            host: "10.0.0.2",
            port: 2222,
            keyType: "ssh-ed25519",
            fingerprint: "SHA256:abc",
          }
        : request.action === "continue" && request.trust
          ? {
              kind: "password",
              operationId: "op",
              host: "10.0.0.2",
              account: "pi",
            }
          : request.action === "confirm"
            ? {
                kind: "selection",
                operationId: "op",
                selectionId: "sel",
                directory: request.directory,
              }
            : listing("/home/pi"),
    );
    const onChoose = vi.fn(() => Promise.resolve());
    const root = await mount(
      <RemoteFolderDialog
        ssh={ssh}
        title="hansun-pi"
        request={BROWSE}
        onChoose={onChoose}
        onClose={vi.fn()}
      />,
    );
    for (const fact of ["10.0.0.2", "2222", "ssh-ed25519", "SHA256:abc"])
      expect(document.body.textContent).toContain(fact);
    await click("Trust and continue");
    type("input[type=password]", "secret");
    await click("Log in");
    expect(ssh.sent.at(-1)).toEqual({
      action: "continue",
      operationId: "op",
      password: "secret",
    });
    expect(document.querySelector("input[type=password]")).toBeNull();
    await click("Choose this folder");
    expect(onChoose).toHaveBeenCalledWith(
      expect.objectContaining({
        directory: "/home/pi",
        operationId: "op",
        selectionId: "sel",
        deviceId: "device",
      }),
    );
    act(() => {
      root.render(<></>);
    });
    expect(ssh.released).toEqual([]);
  });

  it("gives a list that arrives after closing back to the host", async () => {
    let answer!: (result: UiSshResult) => void;
    const ssh = api(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const onChoose = vi.fn(() => Promise.resolve());
    const root = await mount(
      <RemoteFolderDialog
        ssh={ssh}
        title="hansun-pi"
        request={BROWSE}
        onChoose={onChoose}
        onClose={vi.fn()}
      />,
    );
    expect(document.body.textContent).toContain("Connecting…");
    act(() => {
      root.render(<></>);
    });
    await act(async () => {
      answer(listing("/home/pi"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ssh.released).toEqual(["op"]);
    expect(onChoose).not.toHaveBeenCalled();
  });

  it("pauses folder navigation but allows cancellation while a listing is pending", async () => {
    let finish!: (result: UiSshResult) => void;
    const pending = new Promise<UiSshResult>((resolve) => {
      finish = resolve;
    });
    const ssh = api((request) =>
      request.action === "listDirectory" ? pending : listing("/home/pi"),
    );
    await mount(
      <RemoteFolderDialog
        ssh={ssh}
        title="hansun-pi"
        request={BROWSE}
        onChoose={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await click("web");
    const path = document.querySelector<HTMLInputElement>("input[type=text]");
    expect(path?.disabled).toBe(true);
    expect(button("Home").disabled).toBe(true);
    expect(button("web").disabled).toBe(true);
    expect(button("Cancel").disabled).toBe(false);
    await act(async () => {
      finish(listing("/home/pi/web"));
      await pending;
    });
    expect(path?.disabled).toBe(false);
    expect(button("Home").disabled).toBe(false);
  });

  it("goes to a typed path before choosing and keeps the list when it fails", async () => {
    const ssh = api((request) => {
      if (request.action === "listDirectory") throw refused("EACCES", "browse");
      return listing("/home/pi");
    });
    await mount(
      <RemoteFolderDialog
        ssh={ssh}
        title="hansun-pi"
        request={BROWSE}
        onChoose={vi.fn(() => Promise.resolve())}
        onClose={vi.fn()}
      />,
    );
    type("input[type=text]", "~/private");
    await click("Go to path");
    expect(ssh.sent.at(-1)).toEqual({
      action: "listDirectory",
      operationId: "op",
      directory: "/home/pi/private",
    });
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "can't open this folder",
    );
    expect(button("web")).toBeTruthy();
    expect(ssh.released).toEqual([]);
  });

  it("asks again instead of resending a refused password", async () => {
    const ssh = api(() => {
      throw refused("PASSWORD_REJECTED", "login");
    });
    await mount(
      <RemoteFolderDialog
        ssh={ssh}
        title="hansun-pi"
        request={{ ...BROWSE, password: "wrong" }}
        onChoose={vi.fn(() => Promise.resolve())}
        onClose={vi.fn()}
      />,
    );
    await click("Try again");
    expect(ssh.sent).toEqual([{ ...BROWSE, password: "wrong" }, BROWSE]);
  });
});

describe("a login the device asks for while browsing", () => {
  const ASK: UiSshResult = {
    kind: "password",
    operationId: "op",
    host: "hansun-pi",
    account: "pi",
  };
  const show = async (
    answer: (request: UiSshRequest) => UiSshResult,
  ): Promise<{
    readonly ssh: ReturnType<typeof api>;
    readonly onChoose: ReturnType<typeof vi.fn>;
    readonly root: Root;
  }> => {
    const ssh = api((request) =>
      request.action === "browse" ? listing("/home/pi") : answer(request),
    );
    const onChoose = vi.fn(() => Promise.resolve());
    const root = await mount(
      <RemoteFolderDialog
        ssh={ssh}
        title="hansun-pi"
        request={BROWSE}
        onChoose={onChoose}
        onClose={vi.fn()}
      />,
    );
    return { ssh, onChoose, root };
  };
  const logIn = async (): Promise<void> => {
    expect(document.querySelector("[aria-label=Folders]")).toBeNull();
    type("input[type=password]", "secret");
    await click("Log in");
  };

  it("finishes the choice once logged in", async () => {
    const { ssh, onChoose } = await show((request) =>
      request.action === "confirm"
        ? ASK
        : {
            kind: "selection",
            operationId: "op",
            selectionId: "sel",
            directory: "/home/pi",
          },
    );
    await click("Choose this folder");
    await logIn();
    expect(onChoose).toHaveBeenCalledOnce();
    expect(onChoose).toHaveBeenCalledWith(
      expect.objectContaining({ directory: "/home/pi", selectionId: "sel" }),
    );
    expect(ssh.released).toEqual([]);
  });

  it("opens the folder once logged in", async () => {
    await show((request) =>
      request.action === "listDirectory" ? ASK : listing("/home/pi/web"),
    );
    await click("web");
    await logIn();
    expect(document.querySelector("[aria-current=location]")?.textContent).toBe(
      "web",
    );
  });

  it("returns to the list when only the folder failed", async () => {
    const { ssh, root } = await show((request) => {
      if (request.action === "listDirectory") return ASK;
      throw refused("EACCES", "browse");
    });
    await click("web");
    await logIn();
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "can't open this folder",
    );
    expect(button("Choose this folder").disabled).toBe(false);
    act(() => {
      root.render(<></>);
    });
    expect(ssh.released).toEqual(["op"]);
  });

  it("offers a new login when the password was wrong", async () => {
    await show((request) => {
      if (request.action === "listDirectory") return ASK;
      throw refused("PASSWORD_REJECTED", "login");
    });
    await click("web");
    await logIn();
    expect(document.querySelector("[aria-label=Folders]")).toBeNull();
    await click("Try again");
    expect(button("web")).toBeTruthy();
  });
});

describe("adding a connection", () => {
  const connections: UiSshResult = {
    kind: "connections",
    connections: [],
    passwordSupported: true,
  };
  const show = async (ssh: SshApi): Promise<ReturnType<typeof vi.fn>> => {
    const onSaved = vi.fn();
    await mount(
      <SshConnectionDialog
        ssh={ssh}
        passwordSupported
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    return onSaved;
  };
  const HOST = "input[type=text]";
  const PORT = "input[inputmode=numeric]";
  const PASSWORD = "input[type=password]";
  const value = (selector: string): string | undefined =>
    document.querySelector<HTMLInputElement>(selector)?.value;

  it("tests without saving, and hands the password over only once", async () => {
    const ssh = api((request) =>
      request.action === "test"
        ? { kind: "login", account: "pi" }
        : connections,
    );
    const onSaved = await show(ssh);
    expect(button("Add").disabled).toBe(true);
    type(HOST, " pi@10.0.0.2 ");
    type(PORT, "2222");
    type(PASSWORD, "secret");
    await click("Test connection");
    expect(document.body.textContent).toContain("Logged in as pi.");
    expect(value(PASSWORD)).toBe("");
    expect(onSaved).not.toHaveBeenCalled();
    await click("Add");
    expect(ssh.sent).toEqual([
      { action: "test", host: "pi@10.0.0.2", port: 2222, password: "secret" },
      { action: "save", host: "pi@10.0.0.2", port: 2222 },
    ]);
    expect(onSaved).toHaveBeenCalledWith({
      connections: [],
      target: { host: "pi@10.0.0.2", port: 2222 },
    });
  });

  it("passes an untested password on to the login that follows", async () => {
    const onSaved = await show(api(() => connections));
    type(HOST, "10.0.0.2");
    type(PASSWORD, "secret");
    await click("Add");
    expect(onSaved).toHaveBeenCalledWith(
      expect.objectContaining({ password: "secret" }),
    );
  });

  it("forgets the password when the host or port changes", async () => {
    const onSaved = await show(api(() => connections));
    type(HOST, "first");
    type(PASSWORD, "secret");
    type(HOST, "second");
    expect(value(PASSWORD)).toBe("");
    type(PASSWORD, "secret");
    type(PORT, "2200");
    expect(value(PASSWORD)).toBe("");
    await click("Add");
    expect(onSaved).toHaveBeenCalledWith({
      connections: [],
      target: { host: "second", port: 2200 },
    });
  });

  it("keeps the keyboard in the card and ignores Enter while testing", async () => {
    const ssh = api(() => new Promise(() => undefined));
    await show(ssh);
    type(HOST, "10.0.0.2");
    button("Test connection").focus();
    await click("Test connection");
    expect(document.activeElement).toBe(
      document.querySelector("[role=dialog]"),
    );
    act(() => {
      document
        .querySelector(HOST)
        ?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
    });
    expect(ssh.sent.map(({ action }) => action)).toEqual(["test"]);
  });

  it("refuses a bad port before asking the host", async () => {
    const ssh = api(() => ({ kind: "cancelled" }));
    await mount(
      <SshConnectionDialog
        ssh={ssh}
        passwordSupported={false}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(document.querySelector("input[type=password]")).toBeNull();
    type("input[type=text]", "10.0.0.2");
    type("input[inputmode=numeric]", "70000");
    await click("Add");
    expect(ssh.sent).toEqual([]);
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "between 1 and 65535",
    );
  });
});

it("leaves one closing button, focused, once a login has worked", async () => {
  const onClose = vi.fn();
  await mount(
    <SshLoginDialog
      ssh={api(() => ({ kind: "login", account: "pi" }))}
      title="Test hansun-pi"
      request={{ action: "test", host: "hansun-pi" }}
      onResult={() => Promise.resolve("Logged in as pi.")}
      onClose={onClose}
    />,
  );
  await act(async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
  expect(document.querySelector("[role=status]")?.textContent).toBe(
    "Logged in as pi.",
  );
  expect(() => button("Cancel")).toThrow();
  expect(document.activeElement).toBe(button("Done"));
  await click("Done");
  expect(onClose).toHaveBeenCalledOnce();
});

describe("device button", () => {
  const show = (device: DevicePickerState, ssh: SshApi): Promise<Root> =>
    mount(
      <DevicePicker
        ssh={ssh}
        device={device}
        onLocal={vi.fn()}
        onConnect={vi.fn()}
        onAdd={vi.fn()}
        onAccess={vi.fn()}
      />,
    );
  const nothing = api(() => ({ kind: "cancelled" }));

  it("is only a label for a local chat and without management rights", async () => {
    await show({ kind: "session" }, nothing);
    await show({ kind: "draft" }, { ...nothing, available: false });
    expect(
      document.querySelectorAll("[aria-label='Device: Local']"),
    ).toHaveLength(2);
    expect(document.querySelector("button")).toBeNull();
  });

  it("checks only the connection with the same address and port", async () => {
    const connection = { host: "hansun-pi", label: "hansun-pi" };
    await show(
      {
        kind: "draft",
        remote: { target: { host: "hansun-pi", port: 2222 } },
      },
      api(() => ({
        kind: "connections",
        passwordSupported: true,
        connections: [
          { ...connection, id: "a", source: "config" },
          { ...connection, id: "b", source: "manual", port: 2222 },
        ],
      })),
    );
    await click("Device: hansun-pi:2222");
    expect(
      [...document.querySelectorAll("[role=menuitem][aria-current=true]")].map(
        (item) => item.textContent,
      ),
    ).toEqual(["hansun-pi:2222"]);
  });

  const devices = (count: number): SshApi =>
    api(() => ({
      kind: "connections",
      passwordSupported: true,
      connections: Array.from({ length: count }, (_, index) => ({
        id: `c${String(index)}`,
        host: `box-${String(index)}`,
        label: `box-${String(index)}`,
        source: "config" as const,
      })),
    }));
  const visible = (): (string | null)[] =>
    [...document.querySelectorAll<HTMLElement>("[role=menuitem]")]
      .filter((item) => !item.hidden)
      .map((item) => item.textContent);

  it.each([6, 8, 12, 60])(
    "scrolls only the devices of a list of %i",
    async (count) => {
      await show({ kind: "draft" }, devices(count));
      await click("Device: Local");
      const list = document.querySelector(".ohb-device-menu-list");
      expect(list?.querySelectorAll("[role=menuitem]")).toHaveLength(count);
      expect(list?.contains(button("Local"))).toBe(false);
      expect(list?.contains(button("Add SSH connection…"))).toBe(false);
      expect(document.querySelector(".ohb-menu-filter") !== null).toBe(
        count > 8,
      );
    },
  );

  it("filters devices by keyboard, keeping Local and Add", async () => {
    await show({ kind: "draft" }, devices(12));
    await click("Device: Local");
    const press = (key: string): void => {
      act(() => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true }),
        );
      });
    };
    expect(document.activeElement).toBe(
      document.querySelector(".ohb-menu-filter"),
    );
    type(".ohb-menu-filter", "BOX-11");
    expect(visible()).toEqual(["Local", "box-11", "Add SSH connection…"]);
    press("ArrowDown");
    press("ArrowDown");
    expect(document.activeElement).toBe(button("box-11"));
    press("ArrowDown");
    expect(document.activeElement).toBe(button("Add SSH connection…"));
    type(".ohb-menu-filter", "nowhere");
    expect(visible()).toEqual(["Local", "Add SSH connection…"]);
    expect(document.querySelector(".ohb-menu-empty")?.textContent).toBe(
      "No matches",
    );
  });

  it("offers Resume alone while an SSH chat is disconnected", async () => {
    await show(
      { kind: "session", remote: { label: "hansun-pi", disconnected: true } },
      nothing,
    );
    await click("Device: hansun-pi, disconnected");
    expect(
      [...document.querySelectorAll("[role=menuitem]")].map(
        (item) => item.textContent,
      ),
    ).toEqual(["Resume"]);
  });
});

it("names the steps to a folder from Home, or from the root outside it", () => {
  const labels = (directory: string, home: string): string[] =>
    remoteCrumbs(directory, home).map(({ label }) => label);
  expect(labels("/home/pi", "/home/pi")).toEqual(["Home"]);
  expect(labels("/home/pi/a/b", "/home/pi")).toEqual(["Home", "a", "b"]);
  expect(labels("/home/pip", "/home/pi")).toEqual(["Home", "/", "home", "pip"]);
  expect(labels("/", "/root")).toEqual(["Home", "/"]);
  expect(remoteCrumbs("D:\\work\\app", "C:\\Users\\me")).toEqual([
    { label: "Home", directory: "C:\\Users\\me" },
    { label: "D:\\", directory: "D:\\" },
    { label: "work", directory: "D:\\work" },
    { label: "app", directory: "D:\\work\\app" },
  ]);
});

it("says a changed device is not the one trusted before", () => {
  expect(sshErrorText(refused("MISMATCH", "identity"))).toContain(
    "isn't the device you connected to before",
  );
});

it.each([
  ["EXEC_MANIFEST_INVALID", "manifest is missing or invalid"],
  ["EXEC_TARGET_MISSING", "doesn't include this device's platform"],
  ["EXEC_BINARY_MISSING", "program for this device's platform is missing"],
  ["MISSING_PACKAGE", "ohbaby-exec is missing or incomplete"],
])("blames the host, not the device, for %s", (code, missing) => {
  const error = refused(code, "deploy");
  error.message = "ENOENT /Users/someone/bin/manifest.json";
  const text = sshErrorText(error);
  expect(text).toContain("ohbaby-exec");
  expect(text).toContain("on the computer running ohbaby");
  expect(text).toContain(missing);
  expect(text).toContain("pnpm exec:prepare");
  expect(text).toContain("Reinstall ohbaby");
  expect(text).not.toContain("Logged in");
  expect(text).not.toContain("/Users/");
});

it("still says the device couldn't be set up when its copy is damaged", () => {
  expect(sshErrorText(refused("DAMAGED", "deploy"))).toBe(
    "Logged in, but this device couldn't be set up for ohbaby (deploy: DAMAGED).",
  );
});

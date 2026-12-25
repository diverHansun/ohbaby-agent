// @vitest-environment jsdom
import type {
  UiGlobalSession,
  UiMessage,
  UiRemoteWorkspace,
  UiSshRequest,
  UiSshResult,
  UiToolResult,
} from "ohbaby-sdk";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SshApi, OhbabyWebRuntime } from "../../runtime/index.js";
import { useSshConnection } from "./use-ssh-connection.js";
import { DevicePicker, type DevicePickerState } from "./DevicePicker.js";
import { RemoteFolderDialog } from "./RemoteFolderDialog.js";
import { ConnectionsSection } from "../settings/ConnectionsSection.js";
import { RemoteMoveDialog, remoteMove } from "./RemoteMoveDialog.js";
import {
  latestSshFailure,
  SshAccess,
  SshAccessPrompt,
  useAnsweredCalls,
} from "./SshAccessPrompt.js";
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

it("keeps failed host verification disabled until a user retry is verified", async () => {
  vi.useFakeTimers();
  try {
    let online = false;
    const ssh = api((request) => {
      if (request.action === "watch" && request.retry) {
        online = true;
        return { kind: "connection", state: "offline", revision: 2 };
      }
      return online
        ? { kind: "connection", state: "online", revision: 3 }
        : {
            kind: "connection",
            state: "unavailable",
            code: "MISMATCH",
            revision: 1,
          };
    });
    const runtime = { ssh } as unknown as OhbabyWebRuntime;
    function Probe(): ReactElement {
      const state = useSshConnection(runtime, "r1");
      return (
        <button
          onClick={() => {
            void state.retry();
          }}
        >
          {state.code ?? (state.offline ? "offline" : "online")}
        </button>
      );
    }
    await mount(<Probe />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(
      ssh.sent.some((request) => request.action === "watch" && request.retry),
    ).toBe(false);
    await click("MISMATCH");
    expect(ssh.sent.at(-1)).toMatchObject({
      sessionId: "r1",
      action: "watch",
      retry: true,
    });
    expect(button("offline")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(button("online")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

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
        onPasswordUnsaved={vi.fn()}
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
    await click("Connect");
    expect(ssh.sent.at(-1)).toEqual({
      action: "continue",
      operationId: "op",
      password: "secret",
      rememberPassword: true,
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
        onPasswordUnsaved={vi.fn()}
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
        onPasswordUnsaved={vi.fn()}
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
        onPasswordUnsaved={vi.fn()}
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
        onPasswordUnsaved={vi.fn()}
        ssh={ssh}
        title="hansun-pi"
        request={{ ...BROWSE, password: "wrong", rememberPassword: true }}
        onChoose={vi.fn(() => Promise.resolve())}
        onClose={vi.fn()}
      />,
    );
    await click("Try again");
    expect(ssh.sent).toEqual([
      { ...BROWSE, password: "wrong", rememberPassword: true },
      BROWSE,
    ]);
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
    readonly onPasswordUnsaved: ReturnType<typeof vi.fn>;
    readonly root: Root;
  }> => {
    const ssh = api((request) =>
      request.action === "browse" ? listing("/home/pi") : answer(request),
    );
    const onChoose = vi.fn(() => Promise.resolve());
    const onPasswordUnsaved = vi.fn();
    const root = await mount(
      <RemoteFolderDialog
        onPasswordUnsaved={onPasswordUnsaved}
        ssh={ssh}
        title="hansun-pi"
        request={BROWSE}
        onChoose={onChoose}
        onClose={vi.fn()}
      />,
    );
    return { ssh, onChoose, onPasswordUnsaved, root };
  };
  const logIn = async (): Promise<void> => {
    expect(document.querySelector("[aria-label=Folders]")).toBeNull();
    type("input[type=password]", "secret");
    await click("Connect");
  };

  it.each([true, false])(
    "finishes the choice once logged in (password unsaved: %s)",
    async (passwordSaveFailed) => {
      const { ssh, onChoose, onPasswordUnsaved } = await show((request) =>
        request.action === "confirm"
          ? ASK
          : {
              kind: "selection",
              passwordSaveFailed,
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
      expect(onPasswordUnsaved).toHaveBeenCalledTimes(
        passwordSaveFailed ? 1 : 0,
      );
      expect(ssh.released).toEqual([]);
    },
  );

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
        ? { kind: "login", account: "pi", testId: "test-1" }
        : connections,
    );
    const onSaved = await show(ssh);
    expect(button("Add").disabled).toBe(true);
    type(HOST, " pi@10.0.0.2 ");
    type(PORT, "2222");
    type(PASSWORD, "secret");
    await click("Test connection");
    expect(document.body.textContent).toContain("Connected as pi.");
    expect(value(PASSWORD)).toBe("");
    expect(onSaved).not.toHaveBeenCalled();
    await click("Add");
    expect(ssh.sent).toEqual([
      {
        action: "test",
        host: "pi@10.0.0.2",
        port: 2222,
        password: "secret",
        rememberPassword: true,
        deferSave: true,
      },
      {
        action: "save",
        host: "pi@10.0.0.2",
        port: 2222,
        testId: "test-1",
      },
    ]);
    act(() => {
      for (const root of roots.splice(0)) root.unmount();
    });
    // The save took the test over.
    expect(ssh.released).toEqual([]);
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
      expect.objectContaining({
        secret: { password: "secret", rememberPassword: true },
      }),
    );
  });

  const settings = async (
    ssh: SshApi,
  ): Promise<{ readonly onSaved: ReturnType<typeof vi.fn> }> => {
    const onSaved = vi.fn();
    await mount(
      <SshConnectionDialog
        ssh={ssh}
        passwordSupported
        verifyPassword
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    return { onSaved };
  };
  const actions = (ssh: ReturnType<typeof api>): string[] =>
    ssh.sent.map(({ action }) => action);

  it("tries a typed password once before saving where nothing logs in after", async () => {
    const ssh = api((request) =>
      request.action === "test"
        ? { kind: "login", account: "pi", testId: "test-1" }
        : { ...connections, passwordSaveFailed: true },
    );
    const { onSaved } = await settings(ssh);
    type(HOST, "10.0.0.2");
    type(PASSWORD, "secret");
    act(() => {
      document.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
    });
    await click("Add");
    expect(ssh.sent).toEqual([
      {
        action: "test",
        host: "10.0.0.2",
        password: "secret",
        rememberPassword: false,
        deferSave: true,
      },
      { action: "save", host: "10.0.0.2", testId: "test-1" },
    ]);
    expect(onSaved).toHaveBeenCalledWith({
      connections: [],
      target: { host: "10.0.0.2" },
      passwordSaveFailed: true,
    });
  });

  it("doesn't try a tested password again, or contact the device for an address", async () => {
    const ssh = api((request) =>
      request.action === "test"
        ? { kind: "login", account: "pi" }
        : connections,
    );
    await settings(ssh);
    type(HOST, "10.0.0.2");
    type(PASSWORD, "secret");
    await click("Test connection");
    // What was chosen for that password can't change after the fact.
    const remember = document.querySelector<HTMLInputElement>(
      "input[type=checkbox]",
    );
    expect(remember?.disabled).toBe(true);
    await click("Add");
    expect(actions(ssh)).toEqual(["test", "save"]);
  });

  it("saves nothing when the password is refused or the form changes", async () => {
    let answer!: (result: UiSshResult) => void;
    const ssh = api((request) => {
      if (request.action !== "test") return connections;
      if (request.password === "wrong")
        throw refused("PASSWORD_REJECTED", "login");
      return new Promise((resolve) => {
        answer = resolve;
      });
    });
    const { onSaved } = await settings(ssh);
    type(HOST, "10.0.0.2");
    type(PASSWORD, "wrong");
    await click("Add");
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "didn't accept this password",
    );
    expect(value(PASSWORD)).toBe("");
    type(PASSWORD, "secret");
    await click("Add");
    type(HOST, "10.0.0.3");
    await act(async () => {
      answer({ kind: "login", account: "pi", testId: "late" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(actions(ssh)).toEqual(["test", "test"]);
    expect(ssh.released).toEqual(["late"]);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("gives a test back unless it is being saved", async () => {
    let tests = 0;
    let fail!: (error: Error) => void;
    const ssh = api((request) =>
      request.action === "test"
        ? {
            kind: "login",
            account: "pi",
            testId: `test-${String((tests += 1))}`,
          }
        : new Promise((_resolve, reject) => {
            fail = reject;
          }),
    );
    await settings(ssh);
    type(HOST, "10.0.0.2");
    await click("Test connection");
    await click("Test connection");
    expect(ssh.released).toEqual(["test-1"]);
    type(HOST, "10.0.0.3");
    expect(ssh.released).toEqual(["test-1", "test-2"]);
    await click("Test connection");
    await click("Add");
    expect(ssh.sent.at(-1)).toEqual({
      action: "save",
      host: "10.0.0.3",
      testId: "test-3",
    });
    expect(ssh.released).toHaveLength(2);
    await act(async () => {
      fail(refused("BUSY", "workspace"));
      for (let index = 0; index < 5; index += 1) await Promise.resolve();
    });
    act(() => {
      for (const root of roots.splice(0)) root.unmount();
    });
    expect(ssh.released).toEqual(["test-1", "test-2", "test-3"]);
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
      onResult={() => Promise.resolve("Connected as pi.")}
      onClose={onClose}
    />,
  );
  await act(async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
  expect(document.querySelector("[role=status]")?.textContent).toBe(
    "Connected as pi.",
  );
  expect(() => button("Cancel")).toThrow();
  expect(document.activeElement).toBe(button("Done"));
  await click("Done");
  expect(onClose).toHaveBeenCalledOnce();
});

it("says in the folder list that the password couldn't be saved", async () => {
  const ssh = api((request) =>
    request.action === "browse"
      ? {
          kind: "password",
          operationId: "op",
          host: "hansun-pi",
          account: "pi",
        }
      : request.action === "continue"
        ? { ...listing("/home/pi"), passwordSaveFailed: true }
        : listing("/home/pi/web"),
  );
  await mount(
    <RemoteFolderDialog
      onPasswordUnsaved={vi.fn()}
      ssh={ssh}
      title="hansun-pi"
      request={BROWSE}
      onChoose={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  type("input[type=password]", "secret");
  await click("Connect");
  await click("web");
  expect(document.body.textContent).toContain("Couldn't save the password");
});

describe("moving a chat on its device", () => {
  const remote = (
    paths: readonly string[],
    disconnected = false,
  ): UiRemoteWorkspace => ({
    label: "hansun-pi",
    disconnected,
    accessVersion: 3,
    directories: paths.map((path) => ({
      id: `id:${path}`,
      path,
      groupId: path,
    })),
  });

  it("follows the rule of local moves", () => {
    const move = (
      paths: readonly string[],
      directory: string,
      selectionId?: string,
    ): unknown =>
      remoteMove("s", remote(paths), { directory, selectionId }).directories;
    expect(move(["/a"], "/c", "sel")).toEqual([{ selectionId: "sel" }]);
    expect(move(["/a", "/b"], "/c", "sel")).toEqual([
      { selectionId: "sel" },
      { id: "id:/b" },
    ]);
    expect(move(["/a", "/b", "/d"], "/d")).toEqual([
      { id: "id:/d" },
      { id: "id:/a" },
      { id: "id:/b" },
    ]);
    expect(() => move(["/a"], "/c")).toThrow();
  });

  it("asks to resume before it contacts the device, then moves", async () => {
    const ssh = api((request) =>
      request.action === "confirm"
        ? {
            kind: "selection",
            operationId: "op",
            selectionId: "sel",
            directory: request.directory,
          }
        : listing("/c"),
    );
    const changeRemoteSession = vi.fn(() =>
      Promise.resolve({} as UiGlobalSession),
    );
    const onClose = vi.fn();
    const dialog = (disconnected: boolean): ReactElement => (
      <RemoteMoveDialog
        onPasswordUnsaved={vi.fn()}
        runtime={{ ssh, changeRemoteSession }}
        sessionId="s"
        remote={remote(["/a", "/b"], disconnected)}
        startDirectory="/c"
        onClose={onClose}
      />
    );
    const root = await mount(dialog(true));
    await click("Resume");
    expect(changeRemoteSession).toHaveBeenLastCalledWith({
      action: "restoreAccess",
      sessionId: "s",
      accessVersion: 3,
    });
    expect(ssh.sent).toEqual([]);
    await act(async () => {
      root.render(dialog(false));
      for (let index = 0; index < 5; index += 1) await Promise.resolve();
    });
    expect(ssh.sent).toEqual([
      { action: "browse", sessionId: "s", directory: "/c" },
    ]);
    await click("Choose this folder");
    expect(changeRemoteSession).toHaveBeenLastCalledWith({
      action: "update",
      sessionId: "s",
      accessVersion: 3,
      expectedIds: ["id:/a", "id:/b"],
      directories: [{ selectionId: "sel" }, { id: "id:/b" }],
    });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("a call the device kept out", () => {
  it("is remembered per chat, across a reload, and without storage", async () => {
    const Probe = (): ReactElement => {
      const [calls, answer] = useAnsweredCalls();
      return (
        <>
          <output>{JSON.stringify(calls)}</output>
          {["a", "b"].map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                answer(id, `call-${id}`);
              }}
            >
              {id}
            </button>
          ))}
        </>
      );
    };
    const shown = (): unknown =>
      JSON.parse(document.querySelector("output")?.textContent ?? "");
    const reload = async (): Promise<void> => {
      act(() => {
        for (const root of roots.splice(0)) root.unmount();
      });
      document.body.replaceChildren();
      await mount(<Probe />);
    };
    const both = { a: "call-a", b: "call-b" };
    sessionStorage.clear();
    await reload();
    await click("a");
    await click("b");
    expect(shown()).toEqual(both);
    await reload();
    expect(shown()).toEqual(both);
    sessionStorage.clear();
    await reload();
    const blocked = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("blocked");
      });
    try {
      await click("a");
      await click("b");
      expect(shown()).toEqual(both);
    } finally {
      blocked.mockRestore();
    }
  });

  const message = (
    role: UiMessage["role"],
    ...sshCodes: UiToolResult["sshCode"][]
  ): UiMessage => ({
    id: role,
    role,
    createdAt: "2026-12-24T00:00:00Z",
    parts: sshCodes.map((sshCode, index) => ({
      type: "tool-result",
      result: { callId: `call_${String(index)}`, output: "", sshCode },
    })),
  });

  it("counts only in the current turn", () => {
    const failed = message(
      "assistant",
      "PASSWORD_REQUIRED",
      "PASSWORD_REJECTED",
      undefined,
    );
    expect(latestSshFailure([message("user"), failed])?.callId).toBe("call_1");
    expect(latestSshFailure([failed, message("user")])).toBeUndefined();
  });

  it.each([
    ["DISCONNECTED", true, "Resume"],
    ["DISCONNECTED", false, null],
    ["PASSWORD_REQUIRED", false, "Connect"],
    ["PASSWORD_REJECTED", false, "Connect"],
    ["PASSWORD_REQUIRED", true, null],
  ] as const)(
    "%s in a chat with disconnected=%s offers %s",
    async (sshCode, disconnected, action) => {
      const resume = vi.fn();
      const login = vi.fn();
      const show = (answeredCall?: string): ReactElement => (
        <SshAccess.Provider
          value={{
            label: "hansun-pi",
            disconnected,
            answeredCall,
            resume,
            login,
          }}
        >
          <SshAccessPrompt result={{ callId: "call", output: "", sshCode }} />
        </SshAccess.Provider>
      );
      const root = await mount(show());
      if (action === null) {
        expect(document.querySelector("button")).toBeNull();
        return;
      }
      await click(action);
      if (action === "Resume") {
        expect(resume).toHaveBeenCalledOnce();
        return;
      }
      expect(login).toHaveBeenCalledWith("call");
      act(() => {
        root.render(show("call"));
      });
      expect(document.querySelector("button")).toBeNull();
    },
  );
});

describe("saved passwords in Settings", () => {
  const open = async (
    forget: () => UiSshResult,
  ): Promise<ReturnType<typeof api>> => {
    const ssh = api((request) =>
      request.action === "forgetPassword"
        ? forget()
        : {
            kind: "connections",
            passwordSupported: true,
            connections: [
              {
                id: "c1",
                host: "hansun-pi",
                label: "hansun-pi",
                source: "config",
              },
            ],
          },
    );
    await mount(<ConnectionsSection ssh={ssh} visible />);
    await click("Actions for hansun-pi");
    await click("Forget password");
    return ssh;
  };

  it("forgets one, and keeps the connection", async () => {
    const ssh = await open(() => ({
      kind: "connections",
      connections: [],
      passwordSupported: true,
    }));
    expect(ssh.sent.at(-1)).toEqual({ action: "forgetPassword", id: "c1" });
    expect(document.querySelector("[role=status]")?.textContent).toBe(
      "ohbaby no longer keeps a password for hansun-pi.",
    );
    expect(button("Actions for hansun-pi")).toBeTruthy();
  });

  it("never claims it is gone when that failed", async () => {
    await open(() => {
      throw refused("SSH_FORGET_FAILED", "workspace");
    });
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "Couldn't clear the saved password",
    );
    expect(document.body.textContent).not.toContain("no longer keeps");
  });

  it("keeps a connection listed when its password couldn't be cleared", async () => {
    const ssh = api((request) => {
      if (request.action === "delete")
        throw refused("SSH_FORGET_FAILED", "workspace");
      return {
        kind: "connections",
        passwordSupported: true,
        connections: [
          { id: "m1", host: "nas", label: "nas", source: "manual" },
        ],
      };
    });
    await mount(<ConnectionsSection ssh={ssh} visible />);
    await click("Actions for nas");
    await click("Delete");
    await click("Delete");
    expect(ssh.sent.at(-1)).toEqual({ action: "delete", id: "m1" });
    expect(
      document.querySelector("[role=alertdialog] [role=alert]")?.textContent,
    ).toContain("Couldn't clear the saved password");
    expect(button("Actions for nas")).toBeTruthy();
  });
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

  it.each([true, false])(
    "keeps the device fixed on an existing SSH chat (paused=%s)",
    async (disconnected) => {
      await show(
        { kind: "session", remote: { label: "hansun-pi", disconnected } },
        nothing,
      );
      const name = document.querySelector('[aria-label="Device: hansun-pi"]');
      expect(name?.tagName).toBe("SPAN");
      expect(name?.textContent).toBe("hansun-pi");
      expect(name?.hasAttribute("aria-haspopup")).toBe(false);
    },
  );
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
  expect(text).not.toContain("Connected");
  expect(text).not.toContain("/Users/");
});

it("still says the device couldn't be set up when its copy is damaged", () => {
  expect(sshErrorText(refused("DAMAGED", "deploy"))).toBe(
    "Connected, but this device couldn't be set up for ohbaby (deploy: DAMAGED).",
  );
});

// @vitest-environment jsdom
import type {
  UiGlobalSession,
  UiMessage,
  UiRemoteWorkspace,
  UiSshConnection,
  UiSshRequest,
  UiSshResult,
  UiToolResult,
} from "ohbaby-sdk";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initializeLanguage } from "../../i18n/index.js";
import type { SshApi, OhbabyWebRuntime } from "../../runtime/index.js";
import type { RemoteDraft } from "../../store/draft.js";
import { panelSelection } from "../../runtime/draft-panels.js";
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

it.each([503, "SSH_SELECTION_EXPIRED"])(
  "recovers an offline SSH draft after %s without replaying actions",
  async (error) => {
    vi.useFakeTimers();
    try {
      const remote: RemoteDraft = {
        draftId: "draft",
        deviceId: "device",
        label: "pi",
        target: { host: "pi" },
        folders: [
          {
            directory: "/srv",
            confirmed: { operationId: "op", selectionId: "sel" },
          },
        ],
      };
      let calls = 0;
      const ssh = api(() => {
        calls++;
        if (calls === 1)
          return { kind: "connection", state: "offline", revision: 1 };
        if (calls === 2)
          throw typeof error === "number"
            ? Object.assign(new Error(), { status: error })
            : refused(error, "workspace");
        return { kind: "connection", state: "online", revision: 2 };
      });
      const renew = vi.fn<NonNullable<OhbabyWebRuntime["withPanelDraft"]>>(
        (open) => open(panelSelection(remote)),
      );
      const runtime = {
        ssh,
        draft: { getSnapshot: () => ({ remote }) },
        withPanelDraft: renew,
      } as unknown as OhbabyWebRuntime;
      let state!: ReturnType<typeof useSshConnection>;
      function Probe(): null {
        state = useSshConnection(runtime, undefined, remote);
        return null;
      }
      await mount(<Probe />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3200);
      });
      expect(renew).not.toHaveBeenCalled();
      if (typeof error === "number") {
        expect(ssh.sent[2]).toEqual({
          action: "watch",
          draft: panelSelection(remote),
          revision: 1,
        });
      } else {
        expect(ssh.sent).toHaveLength(2);
        expect(state.code).toBe(error);
        renew.mockRejectedValueOnce(refused("MISMATCH", "identity"));
        await expect(state.retry()).rejects.toMatchObject({ code: "MISMATCH" });
        expect(state.offline).toBe(true);
        await act(async () => {
          await state.retry();
        });
        expect(ssh.sent[2]).toEqual({
          action: "watch",
          draft: panelSelection(remote),
          retry: true,
        });
      }
      expect(state.offline).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  },
);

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
    expect(document.body.textContent).toContain(
      "ordinary files across the device",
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

const HOST = "input[type=text]";
const PORT = "input[inputmode=numeric]";
const device = (
  id: string,
  extra: Partial<UiSshConnection> = {},
): UiSshConnection => ({ id, host: id, label: id, ...extra });
const listed = (...connections: readonly UiSshConnection[]): UiSshResult => ({
  kind: "connections",
  connections,
});

describe("the card that adds or edits a connection", () => {
  const show = async (
    ssh: SshApi,
    connections: readonly UiSshConnection[] = [],
    connection?: UiSshConnection,
  ): Promise<{
    readonly onSaved: ReturnType<typeof vi.fn>;
    readonly onPasswordCleared: ReturnType<typeof vi.fn>;
  }> => {
    const onSaved = vi.fn();
    const onPasswordCleared = vi.fn();
    await mount(
      <SshConnectionDialog
        ssh={ssh}
        connections={connections}
        {...(connection ? { connection } : {})}
        onSaved={onSaved}
        onPasswordCleared={onPasswordCleared}
        onClose={vi.fn()}
      />,
    );
    return { onSaved, onPasswordCleared };
  };
  const offered = (): (string | null)[] =>
    [...document.querySelectorAll(".ohb-ssh-aliases button")].map(
      (item) => item.textContent,
    );

  it("offers aliases that aren't added, and saves only on Add", async () => {
    const saved = listed(device("lab"));
    const ssh = api((request) =>
      request.action === "aliases"
        ? { kind: "aliases", aliases: ["pi", "lab", "lab-ts", "nas"] }
        : saved,
    );
    const { onSaved } = await show(ssh, [
      // Hidden is still added; an explicit port is another entry.
      device("pi", { hidden: true }),
      device("nas", { port: 22 }),
    ]);
    expect(document.querySelector("input[type=password]")).toBeNull();
    expect(() => button("Test connection")).toThrow();
    expect(button("Add").disabled).toBe(true);
    expect(offered()).toEqual(["lab", "lab-ts", "nas"]);
    type(HOST, "LAB");
    expect(offered()).toEqual(["lab", "lab-ts"]);
    await click("lab");
    expect(document.querySelector<HTMLInputElement>(HOST)?.value).toBe("lab");
    expect(document.activeElement).toBe(document.querySelector(HOST));
    // What is filled in already isn't offered again.
    expect(offered()).toEqual(["lab-ts"]);
    expect(ssh.sent).toEqual([{ action: "aliases" }]);
    await click("Add");
    expect(ssh.sent.at(-1)).toEqual({ action: "save", host: "lab" });
    expect(onSaved).toHaveBeenCalledWith([device("lab")]);
  });

  it("leaves no empty alias list without a match or with a port", async () => {
    await show(api(() => ({ kind: "aliases", aliases: ["lab", "lab-ts"] })));
    const title = "From ~/.ssh/config";
    const expectNone = (): void => {
      expect(document.querySelector(".ohb-ssh-aliases")).toBeNull();
      expect(document.body.textContent).not.toContain(title);
    };
    expect(document.body.textContent).toContain(title);
    for (const host of ["user@", "10.0.0.2", "lab-ts"]) {
      type(HOST, host);
      expectNone();
    }
    type(HOST, "lab");
    expect(offered()).toEqual(["lab-ts"]);
    type(PORT, "22");
    expectNone();
    type(PORT, "");
    expect(offered()).toEqual(["lab-ts"]);
  });

  it("still adds a typed host when the aliases can't be read", async () => {
    const ssh = api((request) => {
      if (request.action === "aliases") throw new Error("unreadable");
      return listed();
    });
    const { onSaved } = await show(ssh);
    expect(document.querySelector("[role=alert]")).toBeNull();
    type(HOST, " pi@10.0.0.2 ");
    type(PORT, "2222");
    await click("Add");
    expect(ssh.sent.at(-1)).toEqual({
      action: "save",
      host: "pi@10.0.0.2",
      port: 2222,
    });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("refuses a bad port before asking the host, and names a duplicate", async () => {
    const ssh = api((request) => {
      if (request.action === "save")
        throw refused("SSH_CONNECTION_EXISTS", "connections");
      return { kind: "aliases", aliases: [] };
    });
    const { onSaved } = await show(ssh);
    const alert = (): string | null | undefined =>
      document.querySelector("[role=alert]")?.textContent;
    type(HOST, "10.0.0.2");
    type(PORT, "70000");
    await click("Add");
    expect(ssh.sent).toEqual([{ action: "aliases" }]);
    expect(alert()).toContain("between 1 and 65535");
    type(PORT, "");
    await click("Add");
    expect(alert()).toContain("already been added");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("clears a saved password only once that is confirmed", async () => {
    let locked = true;
    const ssh = api(() => {
      if (locked) throw refused("SSH_FORGET_FAILED", "workspace");
      return listed(device("nas"));
    });
    const nas = device("nas", { hasSavedPassword: true });
    const { onPasswordCleared } = await show(ssh, [nas], nas);
    // The login it belongs to, whatever the form says by now.
    type(HOST, "elsewhere");
    await click("Clear saved password…");
    expect(document.activeElement).toBe(
      document.querySelector("[role=alertdialog] button"),
    );
    expect(
      document.querySelector("[role=alertdialog] .ohb-confirm-subject")
        ?.textContent,
    ).toBe("nas");
    expect(ssh.sent).toEqual([]);
    await click("Clear");
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "Couldn't clear the saved password",
    );
    expect(onPasswordCleared).not.toHaveBeenCalled();
    locked = false;
    await click("Clear");
    expect(ssh.sent.at(-1)).toEqual({ action: "forgetPassword", id: "nas" });
    expect(document.querySelector("[role=alertdialog]")).toBeNull();
    expect(document.querySelector("[role=status]")?.textContent).toBe(
      "ohbaby no longer keeps a password for nas.",
    );
    expect(onPasswordCleared).toHaveBeenCalledWith([device("nas")]);
  });

  it("offers no clearing without a saved password, and no aliases to edit", async () => {
    const ssh = api(() => listed());
    await show(ssh, [device("nas")], device("nas"));
    expect(() => button("Clear saved password…")).toThrow();
    expect(ssh.sent).toEqual([]);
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

describe("Connections in Settings", () => {
  /** A host that keeps the list, like the real one. */
  const host = (
    ...initial: UiSshConnection[]
  ): ReturnType<typeof api> & { fail?: Error } => {
    let connections = initial;
    const ssh: ReturnType<typeof api> & { fail?: Error } = api((request) => {
      if (request.action === "list") return listed(...connections);
      if (ssh.fail) throw ssh.fail;
      if (request.action === "setHidden")
        connections = connections.map((entry) =>
          entry.id === request.id
            ? { ...entry, hidden: request.hidden }
            : entry,
        );
      if (request.action === "delete")
        connections = connections.filter(({ id }) => id !== request.id);
      return listed(...connections);
    });
    return ssh;
  };
  const rows = (): (string | undefined)[] =>
    [...document.querySelectorAll<HTMLElement>("[data-connection-id]")].map(
      (row) => row.dataset.connectionId,
    );

  it("hides a device, and shows it again from the folded list", async () => {
    const ssh = host(device("pi"), device("nas"));
    await mount(<ConnectionsSection ssh={ssh} visible />);
    expect(() => button("Show hidden devices (1)")).toThrow();
    expect(
      button("Actions for pi").classList.contains("ohb-settings-hover-action"),
    ).toBe(false);
    await click("Actions for pi");
    expect(
      [...document.querySelectorAll("[role=menuitem]")].map(
        (item) => item.textContent,
      ),
    ).toEqual(["Test connection", "Edit", "Hide", "Remove"]);
    await click("Hide");
    expect(rows()).toEqual(["nas"]);
    expect(document.activeElement).toBe(button("Actions for nas"));
    await click("Show hidden devices (1)");
    expect(rows()).toEqual(["nas", "pi"]);
    await click("Actions for pi");
    expect(() => button("Hide")).toThrow();
    await click("Show pi");
    expect(rows()).toEqual(["pi", "nas"]);
    expect(ssh.sent.slice(1)).toEqual([
      { action: "setHidden", id: "pi", hidden: true },
      { action: "setHidden", id: "pi", hidden: false },
    ]);
    // Emptied, the list folds again for the next one.
    await click("Actions for nas");
    await click("Hide");
    expect(rows()).toEqual(["pi"]);
    expect(
      button("Show hidden devices (1)").getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it.each(["Cancel", "Done"])(
    "reads the saved passwords again once a test closes with %s",
    async (closing) => {
      let hasSavedPassword = true;
      const ssh = api((request) => {
        if (request.action === "list")
          return listed(device("nas", { hasSavedPassword }));
        if (request.action === "continue") {
          hasSavedPassword = true;
          return { kind: "login", account: "pi" };
        }
        // The device refused the saved password, so the host dropped it.
        hasSavedPassword = false;
        return {
          kind: "password",
          operationId: "op",
          host: "nas",
          account: "pi",
        };
      });
      const lists = (): number =>
        ssh.sent.filter(({ action }) => action === "list").length;
      await mount(<ConnectionsSection ssh={ssh} visible />);
      await click("Actions for nas");
      await click("Test connection");
      if (closing === "Done") {
        type("input[type=password]", "secret");
        await click("Connect");
      }
      expect(lists()).toBe(1);
      await click(closing);
      expect(lists()).toBe(2);
      await click("Actions for nas");
      await click("Edit");
      expect(document.querySelector(".ohb-ssh-clear-password") !== null).toBe(
        closing === "Done",
      );
    },
  );

  it("keeps the way back when every device is hidden", async () => {
    await mount(
      <ConnectionsSection ssh={host(device("pi", { hidden: true }))} visible />,
    );
    expect(document.body.textContent).not.toContain("No devices added yet");
    expect(button("Show hidden devices (1)")).toBeTruthy();
  });

  it("removes a device only once confirmed, and stays open on failure", async () => {
    const ssh = host(device("nas"));
    await mount(<ConnectionsSection ssh={ssh} visible />);
    await click("Actions for nas");
    await click("Remove");
    expect(document.querySelector("[role=alertdialog]")?.textContent).toContain(
      "SSH settings, saved passwords, chats, and terminals won’t change.",
    );
    expect(document.activeElement).toBe(button("Cancel"));
    act(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(button("Actions for nas"));
    expect(ssh.sent).toEqual([{ action: "list" }]);
    await click("Actions for nas");
    await click("Remove");
    ssh.fail = refused("BUSY", "workspace");
    await click("Remove");
    expect(
      document.querySelector("[role=alertdialog] [role=alert]"),
    ).toBeTruthy();
    expect(rows()).toEqual(["nas"]);
    ssh.fail = undefined;
    await click("Remove");
    expect(ssh.sent.at(-1)).toEqual({ action: "delete", id: "nas" });
    expect(rows()).toEqual([]);
    expect(document.body.textContent).toContain("No devices added yet");
    expect(document.activeElement).toBe(button("Add"));
  });

  it("says which device couldn't be hidden", async () => {
    const ssh = host(device("nas"));
    ssh.fail = refused("BUSY", "workspace");
    await mount(<ConnectionsSection ssh={ssh} visible />);
    await click("Actions for nas");
    await click("Hide");
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "nas: ",
    );
    expect(rows()).toEqual(["nas"]);
  });
});

describe("device button", () => {
  const onManage = vi.fn();
  const show = (device: DevicePickerState, ssh: SshApi): Promise<Root> =>
    mount(
      <DevicePicker
        ssh={ssh}
        device={device}
        onLocal={vi.fn()}
        onConnect={vi.fn()}
        onManage={onManage}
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
        connections: [
          { ...connection, id: "a" },
          { ...connection, id: "b", port: 2222 },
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
      connections: Array.from({ length: count }, (_, index) => ({
        id: `c${String(index)}`,
        host: `box-${String(index)}`,
        label: `box-${String(index)}`,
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
      expect(list?.contains(button("Manage connections…"))).toBe(false);
      expect(document.querySelector(".ohb-menu-filter") !== null).toBe(
        count > 8,
      );
    },
  );

  it("filters devices by keyboard, keeping Local and Manage", async () => {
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
    expect(visible()).toEqual(["Local", "box-11", "Manage connections…"]);
    press("ArrowDown");
    press("ArrowDown");
    expect(document.activeElement).toBe(button("box-11"));
    press("ArrowDown");
    expect(document.activeElement).toBe(button("Manage connections…"));
    type(".ohb-menu-filter", "nowhere");
    expect(visible()).toEqual(["Local", "Manage connections…"]);
    expect(document.querySelector(".ohb-menu-empty")?.textContent).toBe(
      "No matches",
    );
  });

  it("leaves out hidden devices, and leads to where they are managed", async () => {
    await show(
      { kind: "draft", remote: { target: { host: "nas" } } },
      api(() => listed(device("pi"), device("nas", { hidden: true }))),
    );
    // The draft keeps its device.
    await click("Device: nas");
    expect(visible()).toEqual(["Local", "pi", "Manage connections…"]);
    await click("Manage connections…");
    expect(onManage).toHaveBeenCalledOnce();
    expect(document.querySelector("[role=menu]")).toBeNull();
  });

  it("offers no devices from an earlier read when the list fails", async () => {
    let broken = false;
    await show(
      { kind: "draft" },
      api(() => {
        if (broken) throw refused("BUSY", "workspace");
        return listed(device("pi"));
      }),
    );
    await click("Device: Local");
    expect(visible()).toEqual(["Local", "pi", "Manage connections…"]);
    await click("Device: Local");
    broken = true;
    await click("Device: Local");
    expect(visible()).toEqual(["Local", "Manage connections…"]);
    expect(document.querySelector("[role=menu] [role=alert]")).toBeTruthy();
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

it("localizes network failures instead of showing the English SSH diagnostic", () => {
  try {
    localStorage.setItem("ohbaby.language", "de");
    initializeLanguage();
    const error = refused("NETWORK", "login");
    error.message = "Could not reach the SSH device.";
    expect(sshErrorText(error)).toBe("Das SSH-Gerät ist nicht erreichbar.");
  } finally {
    localStorage.removeItem("ohbaby.language");
    initializeLanguage();
  }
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

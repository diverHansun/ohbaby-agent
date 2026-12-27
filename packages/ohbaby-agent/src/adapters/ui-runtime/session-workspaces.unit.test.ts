import { afterEach, expect, it, vi } from "vitest";
import {
  createSessionWorkspaces,
  invalidateSessionTargets,
} from "./session-workspaces.js";
import {
  createRemoteWorkspace,
  replaceDirectories,
} from "../../services/session/remote-binding.js";
import type { ExecutionTargets } from "../../execution/types.js";
import { connections } from "../../execution/ssh/index.js";
import { createToolHost } from "../../execution/remote/host.test-utils.js";
import { createEnvironmentReminderProvider } from "../../services/reminder/environment.js";

const target = {
  host: "lab",
  expectedIdentity: { account: "pi", fingerprint: "test-key" },
};
const initial = createRemoteWorkspace(target, [
  { path: "/first", key: "/first" },
  { path: "/second", key: "/second" },
]);

function sessions(): {
  a: { remoteWorkspace: typeof initial };
  binder: ReturnType<typeof createSessionWorkspaces>;
  bind: (id?: string) => Promise<ExecutionTargets>;
} {
  const a = {
    id: "a",
    workingDirectory: "/host",
    isSubagent: false,
    remoteWorkspace: initial,
  };
  const records = [
    a,
    { ...a, id: "b" },
    {
      id: "side",
      workingDirectory: "/host",
      isSubagent: false,
      sideChat: {
        mainSessionId: "a",
        boundaryMessageId: "tip",
        ownerPid: process.pid,
      },
    },
    { id: "child", workingDirectory: "/host", isSubagent: true, parentId: "a" },
    { id: "local", workingDirectory: "/host", isSubagent: false },
  ];
  const binder = createSessionWorkspaces(
    (id) => records.find((item) => item.id === id) ?? null,
  );
  async function bind(id = "a"): Promise<ExecutionTargets> {
    const result = await binder.bindTargets(id);
    if (!result) throw new Error("Missing SSH binding");
    return result;
  }
  return { a, binder, bind };
}

afterEach(() => {
  invalidateSessionTargets("a");
  invalidateSessionTargets("b");
  vi.restoreAllMocks();
});

it("pins the turn default while children read their root's current grants", async () => {
  const { a, bind } = sessions();
  const targets = await bind();
  const [first, second] = targets.list();
  const other = (await bind("b")).list()[0];
  expect((await bind("child")).list()[0].revoked).toBe(first.revoked);
  expect((await bind("side")).list()[0].revoked).toBe(first.revoked);
  a.remoteWorkspace = replaceDirectories(a.remoteWorkspace, ["w2", "w1"]);
  expect(targets.defaultId).toBe("w1");
  expect((await bind()).defaultId).toBe("w2");
  expect(targets.list()[0].revoked).toBe(second.revoked);
  a.remoteWorkspace = replaceDirectories(a.remoteWorkspace, ["w2"]);
  invalidateSessionTargets("a", a.remoteWorkspace);
  expect(first.revoked.aborted).toBe(true);
  expect(second.revoked.aborted).toBe(false);
  expect(other.revoked.aborted).toBe(false);
  const host = createToolHost(process.cwd(), targets);
  const result = await host.execute("read", "read", { file_path: "file" });
  expect(result.error?.message).toContain("w1");
});

it("an observed disconnect and resume invalidate old approvals but leave a separate root alone", async () => {
  const { a, bind } = sessions();
  const current = await bind();
  const one = current.list()[0];
  const other = (await bind("b")).list()[0];
  // Another process toggled disconnect twice between two local requests.
  a.remoteWorkspace = { ...a.remoteWorkspace, accessVersion: 2 };
  const fresh = current.list()[0];
  expect(one.disconnected?.aborted).toBe(true);
  expect(one.revoked.aborted).toBe(true);
  expect(fresh.revoked).not.toBe(one.revoked);
  expect(fresh.revoked.aborted).toBe(false);
  invalidateSessionTargets("a");
  expect(fresh.disconnected?.aborted).toBe(true);
  expect(other.disconnected?.aborted).toBe(false);
});

it("cannot read files or spawn commands on the host when SSH access is unavailable", async () => {
  const { a, binder, bind } = sessions();
  const dial = vi
    .spyOn(connections, "acquire")
    .mockRejectedValue(new Error("unexpected SSH"));
  expect(await binder.bindTargets("local")).toBeUndefined();
  expect((await binder.bind("local", "/scratch"))()).toEqual([
    { fsId: "local", path: "/scratch" },
  ]);
  expect((await binder.bind("a", "/scratch"))()).toEqual([]);
  expect(await binder.forRewind("a")).toEqual([]);
  for (const workspace of [
    replaceDirectories(initial, []),
    { ...initial, disconnected: true, accessVersion: 1 },
  ]) {
    a.remoteWorkspace = workspace;
    const host = createToolHost(process.cwd(), await bind());
    expect(
      (await host.execute("read", "read", { file_path: "package.json" }))
        .status,
    ).toBe("error");
    expect(
      (await host.execute("bash", "bash", { command: "echo local" })).status,
    ).toBe("error");
    expect(
      (await host.execute("explicit", "list", { workspace: "local" })).status,
    ).toBe("error");
  }
  expect(dial).not.toHaveBeenCalled();
});

it.each(["account", "fingerprint"])(
  "stops a child call if the bound %s changes",
  async (field) => {
    const { a, bind } = sessions();
    const targets = await bind("child");
    a.remoteWorkspace = {
      ...initial,
      target: {
        ...target,
        expectedIdentity: { ...target.expectedIdentity, [field]: "changed" },
      },
    };
    const dial = vi
      .spyOn(connections, "acquire")
      .mockRejectedValue(new Error("unexpected SSH"));
    const host = createToolHost(process.cwd(), targets);
    const result = await host.execute("wrong-device", "read", {
      file_path: "package.json",
    });
    expect(result.status).toBe("error");
    expect(result.metadata?.sshCode).toBeUndefined();
    expect(result.error?.message).toContain("did not run");
    expect(dial).not.toHaveBeenCalled();
  },
);

it("reminders list the SSH roots without disclosing the host or connecting to discover its shell", async () => {
  const { bind } = sessions();
  const dial = vi
    .spyOn(connections, "acquire")
    .mockRejectedValue(new Error("unexpected SSH"));
  const reminder = await createEnvironmentReminderProvider().collect({
    targets: await bind(),
    sessionId: "a",
    isSubagent: false,
    history: [],
    fullHistory: [],
    protectedInputs: [],
    environment: {
      cwd: "/host",
      platform: "win32",
      osVersion: "host-version",
      date: "today",
      isGitRepo: true,
    },
    sessionScratchDirectory: "/host/scratch",
  });
  expect(reminder?.text).toContain("w1 /first");
  expect(reminder?.text).toContain("w2 /second");
  expect(reminder?.text).toContain("Platform: unknown");
  expect(reminder?.text).not.toMatch(/\/host|win32|host-version|test-key/u);
  expect(dial).not.toHaveBeenCalled();
});

it("uses the verified executor data directory for the main chat, children and side chat", async () => {
  const { bind } = sessions();
  const info = {
    protocol: 1 as const,
    executorVersion: "1",
    platform: "win32" as const,
    arch: "x64" as const,
    home: "C:\\User",
    ohbabyHome: "D:\\数据",
    caseSensitive: false,
    shellPath: null,
    cleanupMode: "none" as const,
    capabilities: [],
    heartbeatMs: 1000,
  };
  vi.spyOn(connections, "peekInfo").mockReturnValue(info);
  for (const id of ["a", "child", "side", "b"]) {
    const targets = await bind(id);
    const owner = id === "b" ? id : "a";
    expect(targets.list()[0].sessionOwnerId).toBe(owner);
    expect(targets.ssh?.().scratch).toBe(
      "D:\\数据\\sessions\\" + owner + "\\scratch",
    );
  }
});

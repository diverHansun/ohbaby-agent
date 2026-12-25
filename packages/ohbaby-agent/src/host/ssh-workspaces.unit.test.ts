import { describe, it, expect, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SshWorkspacePage,
  verifiedSshSelection,
  bindTerminalDraft,
  initialWorkspaceAdmission,
} from "./ssh-workspaces.js";
import { credentialId } from "../execution/ssh/credentials.js";
import { parseSshTarget, sshConnections } from "./ssh-connections.js";
import { parseSshRequest } from "./ssh-requests.js";
import {
  SshLoginError,
  type SshLease,
  type SshTarget,
  type SshLoginOptions,
} from "../execution/ssh/index.js";
import { createRemoteWorkspace } from "../services/session/remote-workspace.js";
import type { Session } from "../services/session/types.js";

const cleared = vi.hoisted(() => vi.fn());
vi.mock("@napi-rs/keyring", () => ({
  AsyncEntry: class {
    constructor(
      readonly service: string,
      readonly id: string,
    ) {}
    deleteCredential(): void {
      cleared(this.id);
    }
  },
}));

const identity = { fingerprint: "SHA256:fixture", account: "pi" };
const target = { host: "lab", expectedIdentity: identity };
const key = {
  host: "lab",
  port: 2222,
  keyType: "ssh-ed25519",
  fingerprint: identity.fingerprint,
  publicKey: "private-to-host",
};
const signal = new AbortController().signal;
function fixture() {
  const release = vi.fn();
  const realpath = vi.fn((path: string) => path);
  const check = vi.fn();
  const request = vi.fn(
    (
      op: string,
      p: { path: string },
      o: { onEvent?: (kind: string, value: unknown) => void },
    ) => {
      if (op === "fs.path") return Promise.resolve({ path: realpath(p.path) });
      if (op === "fs.stat") return Promise.resolve({ kind: "directory" });
      if (op !== "fs.readdir") throw new Error("unexpected write");
      o.onEvent?.("entries", {
        entries: [
          { kind: "file", name: "hidden" },
          { kind: "directory", name: "目录" },
        ],
      });
      return Promise.resolve({ count: 2, skipped: 1 });
    },
  );
  const lease = {
    identity,
    release,
    check,
    revoked: signal,
    client: {
      info: { home: "/home/pi", platform: "linux", caseSensitive: true },
      request,
    },
  } as unknown as SshLease;
  const login = vi.fn(
    (_target: SshTarget, _signal?: AbortSignal, _auth?: SshLoginOptions) =>
      Promise.resolve(identity),
  );
  const acquire = vi.fn(
    (
      _target: SshTarget,
      _signal: AbortSignal,
      access: (id: typeof identity) => void,
    ) => {
      access(identity);
      return Promise.resolve(lease);
    },
  );
  const binding = createRemoteWorkspace(target, [
    { path: "/code", key: "/code" },
  ]);
  const session = {
    id: "session",
    status: "active",
    remoteWorkspace: binding,
  } as Session;
  const host = {
    acquire,
    testLogin: login,
    get: vi.fn(() => session),
    groups: vi.fn(() => []),
    commit: vi.fn(() => Promise.resolve(session)),
    connections: vi.fn(() => Promise.resolve([])),
  };
  const page = new SshWorkspacePage(host);
  return { page, host, release, login, realpath, acquire, request, session };
}
const draft = { action: "browse", draftId: "draft", host: "lab" };
describe("trusted SSH workspace selection", () => {
  it("discards cancelled tests and only commits once for the tested target", async () => {
    const { page, login, host } = fixture();
    const save = vi.fn(() => Promise.resolve(false));
    login.mockImplementation((_target, _signal, auth) => {
      auth?.deferPassword?.(save);
      return Promise.resolve(identity);
    });
    const test = async (): Promise<string> => {
      const result = await page.request({
        action: "test",
        host: "pi@lab",
        deferSave: true,
        password: "fixture",
      });
      if (result.kind !== "login" || !result.testId)
        throw new Error("missing test");
      return result.testId;
    };
    const cancelled = await test();
    await page.request({ action: "cancel", operationId: cancelled });
    const request = { action: "save", host: "pi@lab", testId: await test() };
    const expired = { code: "SSH_SELECTION_EXPIRED" };
    await expect(
      page.request({ ...request, testId: cancelled }),
    ).rejects.toMatchObject(expired);
    await expect(page.request({ ...request, port: 22 })).rejects.toMatchObject(
      expired,
    );
    expect(host.connections).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    await expect(page.request(request)).resolves.toMatchObject({
      kind: "connections",
      passwordSaveFailed: true,
    });
    await expect(page.request(request)).rejects.toMatchObject(expired);
    expect(save).toHaveBeenCalledOnce();
    expect(login).toHaveBeenCalledTimes(2);
    page.close();
  });

  it("preserves the account from a saved row without allowing an ambiguous target", async () => {
    const { page, login } = fixture();
    await page.request({ action: "test", host: "lab", user: "pi", port: 2222 });
    expect(login.mock.calls[0][0]).toEqual({
      host: "lab",
      user: "pi",
      port: 2222,
    });
    expect(() => parseSshTarget({ host: "pi@lab", user: "other" })).toThrow();
    await expect(
      page.request({ ...draft, host: "pi@lab", port: 2222 }),
    ).resolves.toMatchObject({
      kind: "directory",
      label: "pi@lab:2222",
      target: { host: "pi@lab", port: 2222 },
    });
    page.close();
  });
  it("keeps target metadata independent of login secrets and config aliases", async () => {
    const home = await mkdtemp(join(tmpdir(), "ohbaby-ssh-list-"));
    try {
      const list = (
        change: Parameters<typeof sshConnections>[0],
      ): ReturnType<typeof sshConnections> =>
        sshConnections(change, home, () => Promise.resolve(["lab"]));
      expect(() =>
        parseSshRequest({ action: "save", host: "lab", password: "x" }),
      ).toThrow();
      const [alias] = await list({ action: "save", host: "lab" });
      cleared.mockClear();
      const mark = (args: string[]): Promise<void> =>
        writeFile(
          join(home, "ssh", credentialId(args, home) + ".remembered"),
          "",
        );
      await mkdir(join(home, "ssh"));
      await mark(["--", "lab"]);
      await mark(["-l", "pi", "--", "lab"]);
      await mark(["-p", "22", "--", "lab"]);
      expect(await list({ action: "forgetPassword", id: alias.id })).toEqual([
        alias,
      ]);
      expect(cleared).toHaveBeenCalledOnce();
      const rows = await list({ action: "save", host: "pi@lab" });
      expect(rows[1]).toMatchObject({
        source: "manual",
        host: "lab",
        user: "pi",
      });
      expect(
        JSON.parse(await readFile(join(home, "ssh-connections.json"), "utf8")),
      ).toEqual([{ host: "lab", user: "pi" }]);
      expect(
        await list({ action: "save", id: rows[1].id, host: "lab", port: 22 }),
      ).toHaveLength(2);
      expect(cleared).toHaveBeenCalledTimes(2);
      expect(cleared.mock.calls[0]).not.toEqual(cleared.mock.calls[1]);
      const [, edited] = await list({ action: "list" });
      cleared.mockImplementationOnce(() => {
        throw new Error("locked");
      });
      await expect(
        list({ action: "delete", id: edited.id }),
      ).rejects.toMatchObject({ code: "SSH_FORGET_FAILED" });
      expect(await list({ action: "delete", id: edited.id })).toEqual([alias]);
      await expect(
        list({ action: "delete", id: rows[0].id }),
      ).rejects.toThrow();
      await expect(list({ action: "save", host: "-ofoo" })).rejects.toThrow();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it("only confirms the observed key in the originating page; Test never deploys", async () => {
    const { page, login, acquire } = fixture();
    login.mockRejectedValueOnce(
      new SshLoginError("identity", "UNKNOWN_HOST", undefined, key, "pi"),
    );
    const prompt = await page.request({
      action: "test",
      host: "pi@lab",
      password: "fixture-only",
    });
    if (prompt.kind !== "fingerprint") throw new Error("missing key");
    expect(JSON.stringify(prompt)).not.toMatch(/fixture-only|private-to-host/);
    const next = {
      action: "continue",
      operationId: prompt.operationId,
      trust: true,
    };
    await expect(fixture().page.request(next)).rejects.toThrow();
    expect(await page.request(next)).toEqual({ kind: "login", account: "pi" });
    expect(login.mock.calls[1][2]).toEqual({
      trust: key,
      password: "fixture-only",
    });
    expect(acquire).not.toHaveBeenCalled();
    await expect(page.request(next)).rejects.toThrow();
  });
  it("distinguishes a missing password, an unverified identity and a cancelled login", async () => {
    const { page, login } = fixture();
    login.mockRejectedValueOnce(
      new SshLoginError("login", "PASSWORD_REQUIRED", undefined, key, "pi"),
    );
    const challenge = await page.request({
      action: "login",
      sessionId: "session",
    });
    if (challenge.kind !== "password") throw new Error("missing password");
    expect(
      await page.request({
        action: "continue",
        operationId: challenge.operationId,
        password: "fixture",
      }),
    ).toMatchObject({
      kind: "login",
      account: "pi",
      remoteWorkspace: { label: "lab", disconnected: false },
    });
    expect(login.mock.calls[1][0]).toEqual(target);
    expect(login.mock.calls[1][2]?.trust).toBe(key);
    login.mockRejectedValueOnce(new SshLoginError("identity", "UNVERIFIED"));
    await expect(
      page.request({ action: "test", host: "lab" }),
    ).rejects.toMatchObject({ code: "UNVERIFIED" });
    login.mockRejectedValueOnce(
      new SshLoginError("identity", "UNKNOWN_HOST", undefined, key),
    );
    const unknown = await page.request({ action: "test", host: "lab" });
    if (unknown.kind !== "fingerprint") throw new Error();
    const { operationId } = unknown;
    await page.request({ action: "cancel", operationId });
    expect(await page.request({ action: "cancel", operationId })).toEqual({
      kind: "cancelled",
    });
    await expect(
      page.request({ action: "continue", operationId, trust: true }),
    ).rejects.toThrow();
  });
  it("expires an unanswered challenge and discards its pending input", async () => {
    vi.useFakeTimers();
    const { page, login } = fixture();
    try {
      login.mockRejectedValueOnce(
        new SshLoginError("identity", "UNKNOWN_HOST", undefined, key),
      );
      const prompt = await page.request({
        action: "test",
        host: "lab",
        password: "fixture",
      });
      if (prompt.kind !== "fingerprint") throw new Error();
      vi.advanceTimersByTime(120001);
      await expect(
        page.request({
          action: "continue",
          operationId: prompt.operationId,
          trust: true,
        }),
      ).rejects.toMatchObject({ code: "SSH_SELECTION_EXPIRED" });
      expect(login).toHaveBeenCalledOnce();
    } finally {
      page.close();
      vi.useRealTimers();
    }
  });
  it("finishes a pending confirmation after a password challenge", async () => {
    const { page, acquire } = fixture();
    const list = await page.request(draft);
    if (list.kind !== "directory") throw new Error();
    acquire.mockRejectedValueOnce(
      new SshLoginError("login", "PASSWORD_REQUIRED", undefined, key, "pi"),
    );
    const { operationId } = list;
    expect(
      await page.request({
        action: "confirm",
        operationId,
        directory: "/repo",
      }),
    ).toMatchObject({ kind: "password" });
    expect(
      await page.request({
        action: "continue",
        operationId,
        password: "fixture",
      }),
    ).toMatchObject({ kind: "selection", directory: "/repo" });
  });
  it("binds confirmation to a draft, request and actual identity; rechecks paths and cancels late commits", async () => {
    const { page, request, release, realpath } = fixture();
    const listing = await page.request(draft);
    if (listing.kind !== "directory") throw new Error();
    expect(listing).toMatchObject({
      skipped: 1,
      parent: null,
      children: [{ name: "目录", directory: "/home/pi/目录" }],
    });
    expect(request.mock.calls.map(([name]) => name)).toEqual([
      "fs.path",
      "fs.stat",
      "fs.readdir",
    ]);
    const { operationId } = listing;
    const selected = await page.request({
      action: "confirm",
      operationId,
      directory: "/repo",
    });
    if (selected.kind !== "selection") throw new Error();
    const input = {
      workspaceDirectory: null,
      additionalWorkspaceDirectories: [],
      ssh: { draftId: "draft", selections: [selected.selectionId] },
    };
    await expect(
      fixture().page.authorizeInitial(input, "r", signal),
    ).rejects.toThrow();
    await expect(
      page.authorizeInitial(
        { ...input, ssh: { ...input.ssh, draftId: "another" } },
        "r",
        signal,
      ),
    ).rejects.toThrow();
    const panel = page.sidebar(input, signal);
    expect(panel.workspace.directories[0].path).toBe("/repo");
    expect(() => fixture().page.sidebar(input, signal)).toThrow();
    expect(() =>
      page.sidebar(
        { ...input, ssh: { ...input.ssh, draftId: "another" } },
        signal,
      ),
    ).toThrow();
    realpath.mockReturnValueOnce("/other");
    await expect(page.authorizeInitial(input, "r", signal)).rejects.toThrow();
    const rejected = await page.authorizeInitial(input, "refused", signal);
    const verified = await page.authorizeInitial(input, "r", signal);
    const handoff = { check: vi.fn(), commit: vi.fn() };
    bindTerminalDraft(verified, handoff);
    const admission = initialWorkspaceAdmission(verified);
    admission?.check();
    expect(handoff.check).toHaveBeenCalledWith(panel.workspace.target);
    expect(handoff.commit).not.toHaveBeenCalled();
    admission?.commit("created");
    expect(handoff.commit).toHaveBeenCalledWith(
      "created",
      panel.workspace.target,
    );
    expect(() => {
      panel.check();
    }).toThrow();
    expect(() => page.sidebar(input, signal)).toThrow();
    expect(() => verifiedSshSelection(rejected)?.check()).toThrow();
    expect(verifiedSshSelection(verified)?.workspace.directories[0].path).toBe(
      "/repo",
    );
    expect(() => verifiedSshSelection({ ...verified })).toThrow();
    await expect(
      page.authorizeInitial(input, "different", signal),
    ).rejects.toThrow();
    expect(release).toHaveBeenCalledTimes(5);
    await page.request({ action: "cancel", operationId });
    expect(() => verifiedSshSelection(verified)?.check()).toThrow();
  });
  it("refuses a changed device before directory access, and offline edits need the original order", async () => {
    const { page, request, host, acquire } = fixture();
    await expect(
      page.request({ ...draft, deviceId: "another" }),
    ).rejects.toMatchObject({ code: "MISMATCH" });
    expect(request).not.toHaveBeenCalled();
    const update = {
      action: "update" as const,
      sessionId: "session",
      accessVersion: 0,
      directories: [],
    };
    await expect(
      page.prepareChange({ ...update, expectedIds: [] }, signal),
    ).rejects.toThrow();
    const commit = await page.prepareChange(
      { ...update, expectedIds: ["w1"] },
      signal,
    );
    await commit();
    expect(host.commit).toHaveBeenCalledOnce();
    expect(acquire).toHaveBeenCalledOnce();
  });
});

it("keeps Remember through host confirmation and reports a failed save", async () => {
  const { login, page } = fixture();
  login.mockRejectedValueOnce(
    new SshLoginError("identity", "UNKNOWN_HOST", undefined, key, "pi"),
  );
  login.mockImplementationOnce((_target, _signal, options) => {
    expect(options?.rememberPassword).toBe(true);
    options?.onPasswordSaveFailed?.();
    return Promise.resolve(identity);
  });
  const start = await page.request({
    ...draft,
    password: "fixture",
    rememberPassword: true,
  });
  if (start.kind !== "fingerprint") throw new Error();
  const result = await page.request({
    action: "continue",
    trust: true,
    operationId: start.operationId,
  });
  expect(result).toMatchObject({ kind: "directory", passwordSaveFailed: true });
  expect(JSON.stringify(result)).not.toContain("fixture");
  page.close();
});
it("offers an inline password challenge after a saved password is rejected", async () => {
  const { login, page } = fixture();
  login.mockRejectedValueOnce(
    new SshLoginError("login", "PASSWORD_REJECTED", undefined, key, "pi"),
  );
  const next = await page.request({ action: "login", sessionId: "session" });
  expect(next).toMatchObject({ kind: "password", account: "pi" });
  page.close();
});

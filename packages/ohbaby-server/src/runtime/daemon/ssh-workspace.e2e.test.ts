import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  closePersistentUiBackendDatabase,
  createPersistentUiBackendClient,
  ensureDefaultDirectory,
  getGlobalSession,
  invalidateSessionTargets,
  listGlobalSessions,
  listRemoteGroups,
  readRemoteWorkspace,
  searchGlobalSessions,
  Ssh,
} from "ohbaby-agent";
import {
  SSH_MANAGEMENT_HEADER,
  type UiSshRequest,
  type UiSshResult,
} from "ohbaby-sdk";
import type { InterfaceProviderStreamEvent } from "ohbaby-llm";
import { daemonAuthHeader } from "../../auth/token.js";
import { createDaemonHttpServer } from "./server.js";

it("commits the SSH choice through HTTP on first send and edits only the bound session", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "ohbaby-ssh-http-"));
  const webAssetsDir = join(root, "assets");
  await mkdir(webAssetsDir);
  await writeFile(join(webAssetsDir, "index.html"), "<head></head>");
  vi.stubEnv("OHBABY_HOME", join(root, "home"));
  vi.spyOn(os, "homedir").mockReturnValue(root);
  const workdir = await ensureDefaultDirectory();
  const identity = { account: "pi", fingerprint: "fixture-fingerprint" };
  const release = vi.fn();
  // Keep the picker, first-send verification and SQLite session binding real.
  const acquire = vi
    .spyOn(Ssh.connections, "acquire")
    .mockImplementation((_target, _signal, check) => {
      check(identity);
      return Promise.resolve({
        identity,
        release,
        check: () => {
          check(identity);
        },
        revoked: new AbortController().signal,
        client: {
          info: { platform: "linux", caseSensitive: true, home: "/remote" },
          request: (op: string, params: { path: string }) => {
            if (op === "fs.path") return Promise.resolve({ path: params.path });
            if (op === "fs.stat") return Promise.resolve({ kind: "directory" });
            if (op === "fs.readdir") return Promise.resolve({ count: 0 });
            throw new Error("Unexpected operation " + op);
          },
        },
      } as unknown as Ssh.SshLease);
    });
  const prompts: string[] = [];
  const backend = createPersistentUiBackendClient({
    dbPath: join(root, "session.db"),
    workdir,
    enableSnapshots: false,
    llmClient: {
      config: {
        provider: "test",
        model: "fixture",
        baseUrl: "http://localhost",
        interfaceProvider: "openai-compatible",
        maxTokens: 128,
        modelProfiles: [
          {
            model: "fixture",
            contextWindowTokens: 128000,
            reasoningCapabilities: {
              mode: "none",
              wire: "none",
              supportsDisabled: true,
            },
          },
        ],
      },
      provider: {
        id: "test",
        client: {},
        kind: "openai-compatible",
        isAbortError: () => false,
        streamResponse(request) {
          if (request.purpose === "agent-step")
            prompts.push(JSON.stringify(request.messages));
          return Promise.resolve(
            (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
              yield await Promise.resolve<InterfaceProviderStreamEvent>({
                finishReason: "stop",
                textDelta: "done",
              });
            })(),
          );
        },
      },
    },
  });
  const sessionId = "ssh_http_session";
  const authToken = randomUUID();
  const server = createDaemonHttpServer({
    backend,
    authToken,
    host: "127.0.0.1",
    port: 0,
    webAssetsDir,
    scopeRoot: workdir,
    createSessionId: () => sessionId,
    createWorkspaceBackend: () => backend,
    sessionCatalog: {
      get: getGlobalSession,
      list: listGlobalSessions,
      remoteGroups: listRemoteGroups,
      search: searchGlobalSessions,
      restore: vi.fn(),
      delete: vi.fn(),
      planMove: vi.fn(),
      commitMove: vi.fn(),
    },
  });
  const updates: (boolean | undefined)[] = [];
  const unsubscribe = backend.subscribeEvents((event) => {
    if (event.type === "session.updated" && event.session.id === sessionId)
      updates.push(event.session.remoteWorkspace?.disconnected);
  });
  try {
    await server.start();
    const plain = await (await fetch(server.url)).text();
    expect(plain).not.toContain("sshManagementToken");
    const html = await (
      await fetch(server.url, {
        headers: { "sec-fetch-site": "none", "sec-fetch-dest": "document" },
      })
    ).text();
    const { sshManagementToken } = JSON.parse(
      /window.__OHBABY__=(.*?);<\/script>/.exec(html)?.[1] ?? "{}",
    ) as { sshManagementToken: string };
    expect(sshManagementToken).toBeTruthy();
    const post = (
      path: string,
      body: unknown,
      token = sshManagementToken,
    ): Promise<Response> =>
      fetch(server.url + "/v1/" + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: daemonAuthHeader(authToken),
          [SSH_MANAGEMENT_HEADER]: token,
          "x-ohbaby-client-id": "http-test",
          "x-ohbaby-directory": workdir,
        },
        body: JSON.stringify(body),
      });
    const ssh = async (input: UiSshRequest): Promise<UiSshResult> => {
      const response = await post("ssh", input);
      const result = (await response.json()) as UiSshResult;
      expect(response.status, JSON.stringify(result)).toBe(200);
      return result;
    };
    const draftId = "draft";
    const listing = await ssh({
      action: "browse",
      host: "pi@lab",
      port: 2222,
      draftId,
    });
    if (listing.kind !== "directory")
      throw new Error("Expected remote directory");
    expect(listing.label).toBe("pi@lab:2222");
    const directory = "/remote/project";
    const choice = await ssh({
      action: "confirm",
      operationId: listing.operationId,
      directory,
    });
    if (choice.kind !== "selection")
      throw new Error("Expected verified directory");
    expect(readRemoteWorkspace(sessionId)).toBeUndefined();
    expect(
      (
        await post("clients", {
          clientId: "http-test",
          startupIntent: { kind: "new" },
        })
      ).ok,
    ).toBe(true);
    const first = await post("prompts", {
      text: "Where are we?",
      clientRequestId: "first-send",
      initialWorkspaces: {
        workspaceDirectory: null,
        additionalWorkspaceDirectories: [],
        ssh: { draftId, selections: [choice.selectionId] },
      },
    });
    const receipt = (await first.json()) as {
      promptId: string;
      sessionId: string;
      runtimeEpoch: string;
      bindingGeneration: number;
    };
    expect(first.status, JSON.stringify(receipt)).toBe(202);
    expect(receipt.sessionId).toBe(sessionId);
    const directories = [{ id: "w1", path: directory }];
    expect(readRemoteWorkspace(sessionId)).toMatchObject({
      target: {
        host: "lab",
        user: "pi",
        port: 2222,
        expectedIdentity: identity,
      },
      directories,
      accessVersion: 0,
      disconnected: false,
    });
    expect(getGlobalSession(sessionId)?.workingDirectory).toBe(workdir);
    expect((await backend.waitForPrompt(receipt.promptId)).prompt.status).toBe(
      "succeeded",
    );
    const blocked = await post(
      "prompts",
      { text: "read", clientRequestId: "no-ssh", sessionId },
      "invalid",
    );
    expect(blocked.status).toBe(403);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("w1 " + directory);
    const view = await backend.getSessionView?.({ sessionId });
    expect(view?.session.remoteWorkspace?.label).toBe(listing.label);
    const query = new URLSearchParams({
      runtimeEpoch: receipt.runtimeEpoch,
      bindingGeneration: String(receipt.bindingGeneration),
    });
    const read = (path: string): Promise<Response> =>
      fetch(server.url + "/v1/" + path + "?" + query.toString(), {
        headers: {
          authorization: daemonAuthHeader(authToken),
          "x-ohbaby-client-id": "http-test",
          "x-ohbaby-directory": workdir,
        },
      });
    const files = await read("sessions/" + sessionId + "/files/scope");
    expect(await files.json()).toMatchObject({
      ok: false,
      error: { code: "PERMISSION_SCOPE_CHANGED" },
    });
    const move = await post("sessions/" + sessionId + "/workspace", {
      workspaceDirectory: null,
    });
    expect(move.status).toBe(409);
    const terminal = await post("terminals", { sessionId, rows: 24, cols: 80 });
    expect(terminal.status).toBe(409);
    expect(await terminal.json()).toMatchObject({
      error: { code: "SSH_TERMINAL_UNAVAILABLE" },
    });
    query.set("clientRequestId", "first-send");
    expect(await (await read("prompts/receipt")).json()).toMatchObject({
      result: { receipt: { promptId: receipt.promptId, sessionId } },
    });

    const sidebar = await fetch(server.url + "/v1/scopes", {
      headers: { authorization: daemonAuthHeader(authToken) },
    });
    const payload = (await sidebar.json()) as {
      remoteGroups: unknown[];
      scopes: unknown[];
    };
    expect(payload.scopes).toEqual([]);
    expect(payload.remoteGroups).toEqual([
      {
        groupId: expect.any(String) as unknown,
        label: listing.label,
        path: directory,
        updatedAt: expect.any(Number) as unknown,
      },
    ]);
    const disconnected = await ssh({
      action: "disconnect",
      sessionId,
      accessVersion: 0,
    });
    expect(disconnected).toMatchObject({
      kind: "session",
      session: {
        remoteWorkspace: { directories, disconnected: true, accessVersion: 1 },
      },
    });
    expect(updates[0]).toBe(false);
    expect(updates.at(-1)).toBe(true);
    const stale = await post("ssh", {
      action: "resume",
      sessionId,
      accessVersion: 0,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      ok: false,
      error: { code: "WORKSPACE_MOVE_STALE" },
    });
    expect(readRemoteWorkspace(sessionId)?.disconnected).toBe(true);
    const resumed = await ssh({
      action: "resume",
      sessionId,
      accessVersion: 1,
    });
    expect(resumed).toMatchObject({
      kind: "session",
      session: {
        remoteWorkspace: {
          label: listing.label,
          directories,
          disconnected: false,
          accessVersion: 2,
        },
      },
    });
    expect(updates.at(-1)).toBe(false);
    const cleared = await ssh({
      action: "update",
      sessionId,
      accessVersion: 2,
      expectedIds: ["w1"],
      directories: [],
    });
    expect(cleared).toMatchObject({
      kind: "session",
      session: {
        remoteWorkspace: {
          directories: [],
          disconnected: false,
          accessVersion: 2,
        },
      },
    });
    expect(readRemoteWorkspace(sessionId)).toMatchObject({
      target: { expectedIdentity: identity },
      directories: [],
      nextId: 2,
    });
    const changes = [disconnected, resumed, cleared];
    const generations = changes.map((change) => {
      if (change.kind !== "session" || !change.session.fileGeneration)
        throw new Error("Missing Files generation");
      return change.session.fileGeneration;
    });
    expect(new Set(generations).size).toBe(3);
    expect(JSON.stringify(changes)).not.toContain(identity.fingerprint);
    expect(acquire).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledTimes(3);
  } finally {
    unsubscribe();
    invalidateSessionTargets(sessionId);
    await server.stop();
    await backend.dispose();
    closePersistentUiBackendDatabase();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

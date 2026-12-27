import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import { createPersistentUiBackendClient } from "../../adapters/ui-persistent.js";
import {
  createSessionWorkspaces,
  invalidateSessionTargets,
} from "../../adapters/ui-runtime/session-workspaces.js";
import { ensureDefaultDirectory } from "../../paths/default-directory.js";
import {
  closeDatabase,
  initDatabase,
  getDatabase,
} from "../../services/database/index.js";
import { createBus } from "../../bus/index.js";
import { createSessionManager } from "../../services/session/manager.js";
import { createDatabaseSessionStore } from "../../services/session/database-store.js";
import { createToolHost } from "./host.test-utils.js";
import { SshWorkspacePage } from "../../host/ssh-workspaces.js";
import {
  commitRemoteWorkspace,
  createRemoteWorkspace,
  readRemoteWorkspace,
} from "../../services/session/remote-workspace.js";
import { getGlobalSession } from "../../services/session/global-query.js";
import { pendingRemoteWrites } from "../../services/remote-writes.js";
import { SshLoginError, connections } from "../ssh/index.js";
import { ExecError } from "./client.js";
import { PipeFixture } from "./pipe.test-utils.js";

const identity = { account: "pi", fingerprint: "test-fingerprint" };
const target = { host: "lab", expectedIdentity: identity };
const release = vi.fn<() => void>();
let pipes: PipeFixture, page: SshWorkspacePage;
let host: string;
let acquire: MockInstance<typeof connections.acquire>;
beforeEach(async () => {
  pipes = await PipeFixture.create();
  vi.stubEnv("OHBABY_HOME", join(pipes.root, "home"));
  host = await ensureDefaultDirectory();
  const client = await pipes.connect();
  release.mockClear();
  acquire = vi
    .spyOn(connections, "acquire")
    .mockImplementation(async (request, _signal, check) => {
      expect(request.host).toBe("lab");
      if (request.expectedIdentity) expect(request).toEqual(target);
      check(identity);
      return Promise.resolve({
        client,
        identity,
        warnings: [],
        revoked: new AbortController().signal,
        check: () => {
          check(identity);
        },
        retain: () => vi.fn<() => void>(),
        release,
      });
    });
  page = new SshWorkspacePage();
});
afterEach(async () => {
  page.close();
  closeDatabase();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await pipes.close();
});

it("routes persistent-session reads through the executor, pinning only this turn's default workspace", async () => {
  const dirs = [join(pipes.root, "one"), join(pipes.root, "two")];
  for (const [i, path] of dirs.entries()) {
    await mkdir(path);
    await writeFile(join(path, "value.txt"), "remote-" + String(i));
  }
  const requests: InterfaceProviderRequest[] = [];
  const denialId = crypto.randomUUID();
  const writeId = crypto.randomUUID();
  const live = new Set<string>();
  const summaries = new Set<boolean | undefined>();
  const writeOutputs = new Set<string>();
  const sessionId = "remote_test_session";
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const backend = createPersistentUiBackendClient({
    dbPath: join(pipes.root, "agent.db"),
    workdir: host,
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
          return Promise.resolve(
            (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
              if (request.purpose === "agent-step") {
                requests.push(request);
                if (requests.length === 1) await gate;
                if ([1, 3, 5, 7].includes(requests.length)) {
                  const writing = requests.length === 7;
                  yield {
                    finishReason: "tool_calls",
                    toolCallDeltas: [
                      {
                        index: 0,
                        id: writing
                          ? writeId
                          : requests.length === 5
                            ? denialId
                            : crypto.randomUUID(),
                        name: writing ? "write" : "read",
                        argumentsDelta: JSON.stringify(
                          writing
                            ? {
                                workspace: "w1",
                                file_path: join(dirs[1], "pending.txt"),
                                content: "fixture",
                              }
                            : { file_path: "value.txt" },
                        ),
                      },
                    ],
                  };
                  return;
                }
              }
              yield { finishReason: "stop", textDelta: "done" };
            })(),
          );
        },
      },
    },
  });
  const updates: (string | undefined)[] = [];
  const projected: (string | undefined)[] = [];
  let disconnected: boolean | undefined;
  const unsubscribe = backend.subscribeEvents((event) => {
    if (event.type === "session.changed")
      for (const part of event.messages?.flatMap((message) => message.parts) ??
        []) {
        if (part.type !== "tool-result") continue;
        if (part.result.callId === denialId) {
          live.add(part.result.error ?? "");
          summaries.add(part.result.hasErrorSummary);
        }
        if (part.result.callId === writeId)
          writeOutputs.add(part.result.output);
      }
    if (event.type === "session.updated" && event.session.id === sessionId)
      updates.push(event.session.remoteWorkspace?.directories[0]?.id);
    if (event.type === "session.changed" && event.session?.id === sessionId) {
      projected.push(event.session.remoteWorkspace?.directories[0]?.id);
      disconnected = event.session.remoteWorkspace?.disconnected;
    }
  });
  try {
    const draftId = "draft";
    const clientRequestId = "ssh-first";
    const listing = await page.request({
      action: "browse",
      draftId,
      host: "lab",
      directory: pipes.root,
    });
    if (listing.kind !== "directory")
      throw new Error("Expected an SSH directory");
    const selections: string[] = [];
    for (const directory of dirs) {
      const selected = await page.request({
        action: "confirm",
        operationId: listing.operationId,
        directory,
      });
      if (selected.kind !== "selection")
        throw new Error("Expected an SSH directory selection");
      selections.push(selected.selectionId);
    }
    const initialWorkspaces = await page.authorizeInitial(
      {
        workspaceDirectory: null,
        additionalWorkspaceDirectories: [],
        ssh: { draftId, selections },
      },
      clientRequestId,
      new AbortController().signal,
    );
    expect(release.mock.calls.length).toBe(acquire.mock.calls.length);
    acquire.mockClear();
    release.mockClear();
    const running = await backend.submitPromptAccepted("Read value.", {
      sessionId,
      initialWorkspaces,
      clientRequestId,
    });
    await vi.waitFor(
      () => {
        expect(requests).toHaveLength(1);
      },
      { timeout: 5000 },
    );
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    const binding = readRemoteWorkspace(sessionId);
    if (!binding) throw new Error("Missing first-send SSH binding");
    const snapshot = await backend.getSnapshot();
    expect(
      snapshot.sessions.find((s) => s.id === sessionId)?.remoteWorkspace
        ?.directories[0]?.id,
    ).toBe("w1");
    expect(updates[0]).toBe("w1");
    expect(projected[0]).toBe("w1");
    // The second message sees the previous handshake. Only acquire can tell
    // whether that connection still matches the bundled executor.
    const firstLease = acquire.mock.settledResults.at(0);
    if (firstLease?.type !== "fulfilled") throw new Error("Missing SSH lease");
    vi.spyOn(connections, "peekInfo").mockReturnValue(
      firstLease.value.client.info,
    );
    const queued = await backend.submitPromptAccepted("Read again.", {
      sessionId,
    });
    const moved = await commitRemoteWorkspace(sessionId, binding, {
      directories: ["w2", "w1"],
    });
    backend.notifyRemoteWorkspaceChanged(moved);
    expect(updates.at(-1)).toBe("w2");
    const firstW2 = updates.length - 1;
    resume();
    for (const [index, receipt] of [running, queued].entries()) {
      const response = await backend.waitForPrompt(receipt.promptId);
      expect(response.prompt.status, JSON.stringify(response.prompt)).toBe(
        "succeeded",
      );
      const lastTool = requests[index * 2 + 1]?.messages
        .filter((message) => message.role === "tool")
        .at(-1);
      expect(JSON.stringify(lastTool)).toContain("remote-" + String(index));
    }
    expect(acquire).toHaveBeenCalledTimes(4);
    expect(release).toHaveBeenCalledTimes(4);
    const first = JSON.stringify(requests[0]?.messages);
    expect(first).toContain("Turn default workspace: w1");
    expect(first).toContain("Platform: unknown");
    expect(JSON.stringify(requests[1]?.messages)).toContain(
      "Platform: " + process.platform,
    );
    expect(first).not.toContain(join(pipes.root, "home", "sessions"));
    expect(
      JSON.stringify(requests[0]?.tools?.find((t) => t.name === "read")),
    ).toContain("verify_write");
    expect(
      JSON.stringify(requests[0]?.tools?.find((t) => t.name === "bash")),
    ).toContain("its own shell");
    const index = await backend.getSessionIndex();
    expect(
      index.find((row) => row.id === sessionId)?.remoteWorkspace?.directories[0]
        ?.id,
    ).toBe("w2");
    expect(JSON.stringify(index)).not.toContain("test-fingerprint");
    if (!backend.getSessionView) throw new Error("Missing session view");
    const view = await backend.getSessionView({ sessionId });
    expect(view.session.remoteWorkspace?.directories[0]?.id).toBe("w2");

    expect(updates.slice(firstW2).every((id) => id === "w2")).toBe(true);
    expect(disconnected).toBe(false);
    expect(projected.at(-1)).toBe("w2");

    // One failed read must carry the same safe reason to the next model step,
    // stream events, and a fresh history query, without replaying the request.
    const client = firstLease.value.client;
    const original = client.request.bind(client);
    let attempts = 0;
    vi.spyOn(client, "request").mockImplementation((op, params, options) => {
      if (op !== "fs.read") return original(op, params, options);
      attempts++;
      return Promise.reject(
        new ExecError(
          "EACCES",
          "SECRET_TOKEN",
          true,
          false,
          "/SECRET",
          "SECRET",
          undefined,
          "os",
        ),
      );
    });
    const denied = await backend.submitPromptAccepted("Read once more.", {
      sessionId,
    });
    await backend.waitForPrompt(denied.promptId);
    expect(attempts).toBe(1);
    const history = await backend.getSessionHistory?.({ sessionId });
    const parts = history?.messages
      .flatMap((m) => m.parts)
      .filter((p) => p.type === "tool-result" && p.result.callId === denialId);
    expect(parts).toHaveLength(1);
    const part = parts?.[0];
    if (part?.type !== "tool-result") throw new Error("Missing tool result");
    const reason = part.result.error;
    expect(reason).toContain("The remote account cannot access");
    expect(reason).toContain("Workspace w2 · Read · EACCES");
    expect(live).toEqual(new Set([reason]));
    expect(summaries).toEqual(new Set([true]));
    expect(part.result.hasErrorSummary).toBe(true);
    const model = requests[5]?.messages.filter((m) => m.role === "tool").at(-1);
    expect(model).toMatchObject({ callId: denialId, isError: true });
    expect(JSON.stringify(model)).not.toContain("hasErrorSummary");
    expect(JSON.stringify(model)).toContain("Workspace w2 · Read · EACCES");
    expect(JSON.stringify({ model, history })).not.toMatch(
      /SECRET|__hostErrorSummary/,
    );
    // Inject a lost receipt here. C3 separately verifies the real disk commit.
    let writes = 0;
    vi.spyOn(client, "request").mockImplementation((op, params, options) => {
      if (op !== "fs.writeAtomic") return original(op, params, options);
      writes++;
      return Promise.reject(
        new ExecError("DISCONNECTED", "SECRET", true, true),
      );
    });
    const write = await backend.submitPromptAccepted("Write once.", {
      sessionId,
    });
    await backend.waitForPrompt(write.promptId);
    expect(writes).toBe(1);
    const [row] = pendingRemoteWrites(sessionId);
    expect(row).toMatchObject({
      workspace: "w1",
      path: join(dirs[1], "pending.txt"),
    });
    const updated = await backend.getSessionHistory?.({ sessionId });
    const written = updated?.messages
      .flatMap((m) => m.parts)
      .filter((p) => p.type === "tool-result" && p.result.callId === writeId);
    expect(written).toHaveLength(1);
    const saved = written?.[0];
    if (saved?.type !== "tool-result") throw new Error("Missing write result");
    expect(saved.result).toMatchObject({
      hasErrorSummary: true,
      outputAvailable: true,
    });
    expect(saved.result.output).toContain(row.id);
    expect(saved.result.output).toContain("workspace=w1");
    expect(saved.result.output).toContain("file_path=" + row.path);
    expect(saved.result.details).toBeUndefined();
    expect(saved.result.output).toContain("Do not replay");
    expect(saved.result.error).not.toContain(row.id);
    expect(writeOutputs).toEqual(new Set([saved.result.output]));
    const next = requests[7]?.messages.filter((m) => m.role === "tool").at(-1);
    expect(next).toMatchObject({ callId: writeId, isError: true });
    expect(JSON.stringify(next).split(row.id)).toHaveLength(2);
    expect(JSON.stringify(next)).toContain("Do not replay");
    expect(JSON.stringify({ saved, next })).not.toContain("SECRET");
  } finally {
    unsubscribe();
    resume();
    invalidateSessionTargets(sessionId);
    await backend.dispose();
  }
});

it("isolates a legacy paused binding, requires explicit restoration, and never falls back to the host", async () => {
  initDatabase({ dbPath: join(pipes.root, "agent.db") });
  const manager = createSessionManager({
    bus: createBus(),
    store: createDatabaseSessionStore(),
    messageCleaner: { removeMessages: () => Promise.resolve() },
    projectResolver: {
      fromDirectory: (directory) => ({ id: "global", rootPath: directory }),
    },
  });
  const path = join(pipes.root, "project");
  await mkdir(path);
  await writeFile(join(path, ".env"), "remote-secret");
  await writeFile(join(path, "test.txt"), "remote-file");
  await writeFile(join(host, "test.txt"), "local-file");
  const remoteWorkspace = createRemoteWorkspace(target, [{ path, key: path }]);
  const { id: a } = await manager.create(host, { remoteWorkspace });
  const { id: b } = await manager.create(host, { remoteWorkspace });
  const binder = createSessionWorkspaces(getGlobalSession);
  const bind = async (
    id: string,
  ): Promise<ReturnType<typeof createToolHost>> => {
    const targets = await binder.bindTargets(id);
    if (!targets) throw new Error("Missing remote root");
    return createToolHost(host, targets);
  };
  const change = async (
    input: Parameters<SshWorkspacePage["prepareChange"]>[0],
  ): Promise<void> => {
    const commit = await page.prepareChange(
      input,
      new AbortController().signal,
    );
    const saved = await commit();
    invalidateSessionTargets(saved.id, saved.remoteWorkspace);
  };
  try {
    const A = await bind(a);
    const B = await bind(b);
    const sensitive = { file_path: ".env" };
    const text = { file_path: "test.txt" };
    const waiting = A.execute("secret-a", "read", sensitive, a);
    const other = B.execute("secret-b", "read", sensitive, b);
    await expect.poll(() => A.manager.listPending().length).toBe(1);
    await expect.poll(() => B.manager.listPending().length).toBe(1);
    const [stale] = A.manager.listPending();
    const [active] = B.manager.listPending();
    expect(active.metadata.summary).toContain("Workspace w1 (lab)");
    expect(active.metadata.summary).not.toContain("ssh:");
    expect(active.metadata.summary).toContain(
      join(path, ".env") + " from .env",
    );
    // Simulate loading an older paused binding without exposing a pause API.
    const legacy = { ...remoteWorkspace, disconnected: true, accessVersion: 1 };
    getDatabase()
      .prepare("UPDATE session SET remote_workspace=? WHERE id=?")
      .run(JSON.stringify(legacy), a);
    invalidateSessionTargets(a, legacy);
    expect((await waiting).status).toBe("error");
    const dials = acquire.mock.calls.length;
    expect(await A.execute("blocked", "read", text, a)).toMatchObject({
      status: "error",
      metadata: { sshCode: "DISCONNECTED" },
    });
    expect(acquire).toHaveBeenCalledTimes(dials);
    expect(B.manager.listPending()[0]?.id).toBe(active.id);
    B.manager.respond(b, active.id, { type: "once" });
    expect((await other).output).toContain("remote-secret");
    await expect(
      change({ action: "restoreAccess", sessionId: a, accessVersion: 0 }),
    ).rejects.toMatchObject({ code: "WORKSPACE_MOVE_STALE" });
    await change({ action: "restoreAccess", sessionId: a, accessVersion: 1 });
    expect(A.manager.respond(a, stale.id, { type: "once" })).toBe("revoked");
    const denied = ["PASSWORD_REQUIRED", "PASSWORD_REJECTED"] as const;
    for (const code of denied) {
      acquire.mockRejectedValueOnce(new SshLoginError("login", code, "SECRET"));
      const result = await A.execute(code, "read", text, a);
      expect(JSON.stringify(result)).not.toContain("SECRET");
      expect(result).toMatchObject({
        status: "error",
        metadata: { sshCode: code },
      });
    }
    expect((await A.execute("resumed", "read", text, a)).output).toContain(
      "remote-file",
    );
    const remove = A.execute("removed", "read", sensitive, a);
    await expect.poll(() => A.manager.listPending().length).toBe(1);
    const [removed] = A.manager.listPending();
    await change({
      action: "update",
      sessionId: a,
      accessVersion: 2,
      expectedIds: ["w1"],
      directories: [],
    });
    expect((await remove).status).toBe("error");
    expect(A.manager.respond(a, removed.id, { type: "once" })).toBe("revoked");
    const empty = await bind(a);
    const before = acquire.mock.calls.length;
    expect((await empty.execute("empty", "read", text, a)).status).toBe(
      "error",
    );
    expect(
      (
        await empty.execute(
          "empty-bash",
          "bash",
          { command: "echo wrong-host" },
          a,
        )
      ).status,
    ).toBe("error");
    expect(acquire).toHaveBeenCalledTimes(before);
    expect((await B.execute("still-live", "read", text, b)).output).toContain(
      "remote-file",
    );
    expect(release).toHaveBeenCalledTimes(
      acquire.mock.calls.length - denied.length,
    );
  } finally {
    invalidateSessionTargets(a);
    invalidateSessionTargets(b);
  }
});

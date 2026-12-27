import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import { createHostLocalEnvironment } from "../adapters/ui-runtime/host-local-environment.js";
import type { ToolExecutionContext } from "../core/tool-scheduler/types.js";
import { ExecError } from "../execution/remote/protocol.js";
import type {
  ExecutionTarget,
  FileVersion,
  ToolExecutionEnvironment,
  WorkspaceFiles,
} from "../execution/types.js";
import { closeDatabase, getDatabase, initDatabase } from "./database/index.js";
import { createEnvironmentReminderProvider } from "./reminder/environment.js";
import {
  pendingRemoteWrites,
  remoteWriteSummary,
  submitRemoteWrite,
  verifyRemoteWrite,
} from "./remote-writes.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "remote-journal-"));
  vi.stubEnv("OHBABY_DB_PATH", join(root, "journal.db"));
  initDatabase();
});
afterEach(async () => {
  closeDatabase();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const child: ToolExecutionContext = {
  signal: new AbortController().signal,
  sessionId: "child",
  runId: "child-run",
  messageId: "msg",
  callId: "write",
  owner: {
    sessionId: "child",
    rootSessionId: "parent",
    rootRunId: "child-run",
    messageId: "msg",
    callId: "write",
  },
};
const input = {
  filePath: "/w2/target.txt",
  content: "new",
  previous: undefined,
};
const version: FileVersion = ["2", "3", "3", "4", "5"];
const origin: ExecutionTarget = {
  id: "w1",
  root: "/w1",
  fsId: "test-device",
  sessionOwnerId: "parent",
  revoked: new AbortController().signal,
};

function fixture(writeAtomic: WorkspaceFiles["writeAtomic"]): {
  env: ToolExecutionEnvironment;
  digest: Mock<() => Promise<string>>;
} {
  const host = createHostLocalEnvironment(root);
  const digest = vi.fn(() =>
    Promise.resolve(createHash("sha256").update(input.content).digest("hex")),
  );
  const env: ToolExecutionEnvironment = {
    ...host,
    workspace: origin.id,
    approvedRead: {
      path: input.filePath,
      kind: "file",
      identity: { dev: "2", ino: "3" },
      external: true,
    },
    fs: {
      ...host.fs,
      id: origin.fsId,
      writeAtomic,
      digest,
      stat() {
        return Promise.resolve({
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          dev: 2,
          ino: 3,
          size: 3,
          mtimeMs: 0,
          version,
        });
      },
    },
  };
  return { env, digest };
}

const lost = new ExecError("DISCONNECTED", "lost receipt", true, true);

it.each(["SSH", "generic"])(
  "S4 %s reminders wait for a child upload across scopes and use only the original binding",
  async (kind) => {
    async function reminder(
      sessionId: string,
      target = origin,
      disconnected = false,
    ): Promise<string | undefined> {
      const body = await createEnvironmentReminderProvider().collect({
        sessionId,
        sessionOwnerId: "parent",
        isSubagent: sessionId !== "parent",
        runId: sessionId + "-run",
        // Other scopes cannot see the writer's tool part in their history.
        fullHistory: [],
        history: [],
        protectedInputs: [],
        targets: {
          defaultId: origin.id,
          list: () => [target],
          ssh:
            kind === "SSH"
              ? (): { disconnected: boolean } => ({ disconnected })
              : undefined,
        },
        environment: {
          cwd: root,
          platform: "darwin",
          date: "today",
          isGitRepo: false,
        },
      });
      return body?.text;
    }

    const { env, digest } = fixture(async () => {
      const [row] = pendingRemoteWrites("parent");
      expect(row).toMatchObject({
        runId: "child-run",
        callId: "write",
        workspace: "w1",
      });
      for (const viewer of ["parent", "sibling", "child"]) {
        const text = await reminder(viewer);
        expect(text).not.toContain(row.id);
        expect(text).toContain("Ordinary reads can go beyond the workspace");
        expect(text).toContain(
          "running scripts follow the current permission level",
        );
        expect(text).not.toContain("Stay within the chosen root");
      }
      await expect(
        verifyRemoteWrite(child, env, input.filePath, row.id),
      ).rejects.toThrow(/in progress/);
      expect(digest).not.toHaveBeenCalled();
      throw lost;
    });
    await expect(submitRemoteWrite(child, env, input)).rejects.toBe(lost);
    const [row] = pendingRemoteWrites("parent");
    expect(await reminder("sibling")).toContain("verify_write=" + row.id);
    const wrongBindings = [
      { ...origin, id: "w2", root: "/w2" },
      { ...origin, id: "re-added" },
      { ...origin, fsId: "other-device" },
      { ...origin, sessionOwnerId: "other-owner" },
      { ...origin, revoked: AbortSignal.abort() },
      { ...origin, disconnected: AbortSignal.abort() },
    ];
    for (const target of wrongBindings) {
      const notice = await reminder("parent", target);
      expect(notice).toContain(row.id);
      expect(notice).toContain("Do not replay");
      expect(notice).not.toContain(row.path);
      expect(notice).not.toContain("verify_write=");
    }
    if (kind === "SSH")
      expect(await reminder("parent", origin, true)).not.toContain(row.path);
    closeDatabase();
    initDatabase();
    expect(await reminder("parent")).toContain(
      "workspace=w1 file_path=" + row.path,
    );
    const parent = { ...child, owner: undefined, sessionId: "parent" };
    await expect(
      verifyRemoteWrite(parent, { ...env, workspace: "w2" }, row.path, row.id),
    ).rejects.toThrow(/Cannot verify/);
    await expect(
      verifyRemoteWrite(
        parent,
        { ...env, fs: { ...env.fs, id: "other-device" } },
        row.path,
        row.id,
      ),
    ).rejects.toThrow(/Cannot verify/);
    expect(digest).not.toHaveBeenCalled();
    await expect(
      verifyRemoteWrite(parent, env, row.path, row.id),
    ).resolves.toContain("match exactly");
    expect(digest).toHaveBeenCalledOnce();
    expect(await reminder("child")).not.toContain(row.id);
  },
);

it("S4 cannot use the digest of a different object or retain a cancelled verification", async () => {
  const { env, digest } = fixture(() => Promise.reject(lost));
  await expect(submitRemoteWrite(child, env, input)).rejects.toBe(lost);
  const [row] = pendingRemoteWrites("parent");
  if (!env.approvedRead) throw new Error("Missing approval");
  const replaced = {
    ...env,
    approvedRead: { ...env.approvedRead, identity: { dev: "2", ino: "30" } },
  };
  await expect(
    verifyRemoteWrite(child, replaced, row.path, row.id),
  ).rejects.toThrow(/could not be verified/);
  expect(digest).not.toHaveBeenCalled();
  digest.mockRejectedValueOnce(
    new ExecError("EACCES", "private rejection", true),
  );
  await expect(verifyRemoteWrite(child, env, row.path, row.id)).rejects.toThrow(
    /outcome remains unknown.*could not be verified.*Do not replay/,
  );
  const stop = new AbortController();
  digest.mockImplementationOnce(() => {
    stop.abort(new Error("cancelled"));
    return Promise.resolve("different");
  });
  await expect(
    verifyRemoteWrite({ ...child, signal: stop.signal }, env, row.path, row.id),
  ).rejects.toThrow("cancelled");
  expect(pendingRemoteWrites("parent")).toHaveLength(1);
});

it.each([
  new ExecError("CANCELLED", "not dispatched"),
  new ExecError("DISCONNECTED", "partial upload", true),
  new ExecError("VERSION_CONFLICT", "final rejection", true),
])("S4 does not leave a pending file record for $message", async (failure) => {
  const { env } = fixture(() => Promise.reject(failure));
  await expect(submitRemoteWrite(child, env, input)).rejects.toBe(failure);
  expect(remoteWriteSummary(getDatabase(), "parent")).toBeUndefined();
});

it("S4 preserves a successful commit with a warning when updating the journal fails", async () => {
  getDatabase().exec(
    "CREATE TRIGGER fail_update BEFORE UPDATE ON remote_write BEGIN SELECT RAISE(ABORT, 'fixture'); END",
  );
  const write = vi.fn(() => Promise.resolve({ version, sizeBytes: 3 }));
  const { env } = fixture(write);
  const result = await submitRemoteWrite(child, env, input);
  expect(result.metadataWarning).toContain("File committed");
  expect(write).toHaveBeenCalledOnce();
});

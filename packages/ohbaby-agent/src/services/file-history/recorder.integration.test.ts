import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUiRuntimeComposition } from "../../adapters/ui-runtime/composition.js";
import { createHostLocalEnvironment } from "../../adapters/ui-runtime/host-local-environment.js";
import { DatabaseSubagentExecutionStore } from "../../agents/subagents/execution-store.js";
import { createBus } from "../../bus/index.js";
import { ContextEvent } from "../../core/context/events.js";
import {
  createMessageManager,
  createInMemoryMessageStore,
} from "../../core/message/index.js";
import type {
  FileHistoryRecorder,
  ToolExecutionContext,
  ToolExecutionOwner,
} from "../../core/tool-scheduler/types.js";
import {
  fileHistoryBackupFailed,
  fileHistoryCommitFailed,
} from "../../observability/events.js";
import { resolveSessionStorageDir } from "../../paths/session-storage.js";
import { createPermissionState } from "../../permission/index.js";
import { createEditTool } from "../../tools/edit.js";
import { createWriteTool } from "../../tools/write.js";
import { WRITE_MAX_BYTES } from "../../tools/utils/mutation-budgets.js";
import { localFiles } from "../../execution/local.js";
import { createTestEnvironment } from "../../execution/testing.js";
import {
  redirectedFiles,
  watchHost,
} from "../../execution/workspace.test-utils.js";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
  runWriteTransaction,
  type DatabaseConnection,
} from "../database/index.js";
import { archiveIdleRoot, deleteArchivedSession } from "../session/archive.js";
import { cleanupDeletedSessionFiles } from "../session/archive-files.js";
import {
  createDatabaseSessionStore,
  createSessionManager,
  type SessionManager,
} from "../session/index.js";
import {
  cleanupFileHistory,
  createFileHistoryRecorder,
  deleteFileHistoryForRuns,
  listFileHistory,
} from "./index.js";
import { storeBlob } from "./blobs.js";

let db: DatabaseConnection;
let home: string;
let workdir: string;
let dir: string;
let file: string;
let bus: ReturnType<typeof createBus>;
let sessionManager: SessionManager;
let context: ToolExecutionContext & { fileHistory: FileHistoryRecorder };
let now: number;
const emit = vi.fn();
const owner: ToolExecutionOwner = {
  sessionId: "root",
  rootSessionId: "root",
  rootRunId: "run",
  messageId: "m",
  callId: "c",
};
const digest = (data: string | Buffer): string =>
  createHash("sha256").update(data).digest("hex");
const blob = (data: string): string => path.join(dir, digest(data));
const rows = (runs = ["run"]): ReturnType<typeof listFileHistory> =>
  listFileHistory(db, "root", runs);

beforeEach(async () => {
  home = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-history-")),
  );
  vi.stubEnv("OHBABY_HOME", home);
  workdir = path.join(home, "workspace");
  await fs.mkdir(workdir);
  dir = path.join(resolveSessionStorageDir("root"), "file-history");
  file = path.join(workdir, "note.txt");
  initDatabase({ dbPath: path.join(home, "db") });
  db = getDatabase();
  bus = createBus();
  now = 1;
  sessionManager = createSessionManager({
    bus,
    store: createDatabaseSessionStore({ db }),
    projectResolver: { fromDirectory: () => ({ id: "p", rootPath: workdir }) },
    messageCleaner: { removeMessages: () => Promise.resolve() },
  });
  await sessionManager.create(workdir, { id: "root" });
  context = {
    ...owner,
    owner,
    signal: new AbortController().signal,
    environment: createHostLocalEnvironment(workdir),
    fileHistory: createFileHistoryRecorder({
      db,
      sessionManager,
      logger: { emit },
      now: () => now,
    }),
  };
});

afterEach(async () => {
  closeDatabase();
  vi.restoreAllMocks();
  emit.mockClear();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

it.each([
  ["preview", true],
  ["reread", true],
  ["preview", false],
  ["reread", false],
] as const)(
  "T5 backs up %s only for a local filesystem (local=%s), never via a same-named host file",
  async (source, local) => {
    const original =
      source === "preview" ? "\ufefftarget B\r\n" : "b".repeat(300 * 1024);
    const backing = path.join(home, "target");
    await fs.mkdir(backing);
    await fs.writeFile(file, "host A");
    const target = path.join(backing, "note.txt");
    await fs.writeFile(target, original);
    const { version } = await localFiles.stat(target);
    const adapter = redirectedFiles(workdir, backing);
    const files = local ? { ...adapter, id: localFiles.id } : adapter;
    const read = vi.spyOn(files, "readBounded");
    const publish = vi.spyOn(files, "writeAtomic");
    const check = watchHost(workdir);
    const environment = createTestEnvironment({ workdir, fs: files });
    await createWriteTool().execute(
      { file_path: file, content: "after" },
      { ...context, environment },
    );
    check();
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: file, previous: version }),
    );
    if (!local || source === "preview") expect(read).not.toHaveBeenCalled();
    else {
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith({
        filePath: file,
        expected: version,
        limit: WRITE_MAX_BYTES,
        label: "File backup",
        noFollow: true,
        signal: context.signal,
      });
    }
    if (local) {
      expect(rows()).toMatchObject([
        { path: file, backupState: "stored", beforeHash: digest(original) },
      ]);
      expect(await fs.readFile(blob(original), "utf8")).toBe(original);
    } else {
      expect(rows()).toEqual([]);
      await expect(fs.stat(blob(original))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    expect(await fs.readFile(file, "utf8")).toBe("host A");
    expect(await fs.readFile(target, "utf8")).toBe(
      source === "preview" ? "\ufeffafter" : "after",
    );
  },
);

it("T5 discards a failed target write and commits a metadata warning only once", async () => {
  await fs.writeFile(file, "before");
  const publish = localFiles.writeAtomic.bind(localFiles);
  const write = vi
    .spyOn(localFiles, "writeAtomic")
    .mockRejectedValueOnce(new Error("target refused"))
    .mockImplementationOnce(async (input) => ({
      ...(await publish(input)),
      mtimeMs: undefined,
      metadataWarning: "Change committed; post-write metadata unavailable.",
    }));
  const tool = createWriteTool();
  const params = { file_path: file, content: "after" };
  await expect(tool.execute(params, context)).rejects.toThrow("target refused");
  expect(rows()).toEqual([]);
  expect(await fs.readFile(file, "utf8")).toBe("before");
  const result = await tool.execute(params, context);
  expect(result.output).toContain("metadata unavailable");
  expect(write).toHaveBeenCalledTimes(2);
  expect(rows()).toMatchObject([
    { beforeHash: digest("before"), afterHash: digest("after"), writeSeq: 1 },
  ]);
  expect(await fs.readFile(file, "utf8")).toBe("after");
});

it("C1 keeps the first edit's BOM and CRLF and hashes the last published text", async () => {
  const original = "\uFEFFone\r\nunchanged\r\n";
  await fs.writeFile(file, original);
  const read = vi.spyOn(localFiles, "readBounded");
  const edit = createEditTool();
  for (const [old_string, new_string] of [
    ["one", "two"],
    ["two", "three"],
    ["three", "four"],
  ]) {
    const result = await edit.execute(
      { file_path: file, old_string, new_string },
      context,
    );
    expect(result.metadata).not.toHaveProperty("original");
    now++;
  }
  expect(read).not.toHaveBeenCalledWith(
    expect.objectContaining({ label: "File backup" }),
  );
  expect(await fs.readFile(file, "utf8")).toBe("\uFEFFfour\r\nunchanged\r\n");
  expect(rows()).toEqual([
    {
      id: 1,
      sessionId: "root",
      rootRunId: "run",
      path: file,
      backupState: "stored",
      beforeHash: digest(original),
      afterHash: digest(await fs.readFile(file)),
      writeSeq: 3,
      createdAt: 1,
    },
  ]);
  expect(await fs.readdir(dir)).toEqual([digest(original)]);
  expect(await fs.readFile(blob(original), "utf8")).toBe(original);
});

it("C2 keeps absent on a second write without creating a blob", async () => {
  const write = createWriteTool();
  for (const content of ["first", "second"])
    await write.execute({ file_path: file, content }, context);
  expect(rows()).toMatchObject([
    {
      backupState: "absent",
      beforeHash: null,
      afterHash: digest("second"),
      id: 1,
      writeSeq: 2,
    },
  ]);
  await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  ["empty", "", 0],
  ["BOM", "\uFEFFsmall", 0],
  ["300 KiB", "a".repeat(300 * 1024), 1],
] as const)(
  "C3 preserves the exact %s original and only fills a missing preview once",
  async (_label, original, reads) => {
    await fs.writeFile(file, original);
    const read = vi.spyOn(localFiles, "readBounded");
    const write = createWriteTool();
    for (const content of [
      reads ? "x".repeat(300 * 1024) : "small text",
      "done",
    ])
      await write.execute({ file_path: file, content }, context);
    expect(read).toHaveBeenCalledTimes(reads);
    expect(rows()).toMatchObject([
      {
        backupState: "stored",
        beforeHash: digest(original),
        afterHash: digest(await fs.readFile(file)),
      },
    ]);
    expect(await fs.readFile(blob(original), "utf8")).toBe(original);
  },
);

it("C4 overwrites a target beyond the backup limit without reading it again", async () => {
  await fs.writeFile(file, Buffer.alloc(WRITE_MAX_BYTES + 1, 97));
  const read = vi.spyOn(localFiles, "readBounded");
  await createWriteTool().execute({ file_path: file, content: "ok" }, context);
  expect(await fs.readFile(file, "utf8")).toBe("ok");
  expect(read).not.toHaveBeenCalledWith(
    expect.objectContaining({ label: "File backup" }),
  );
  expect(rows()).toMatchObject([
    { backupState: "none", beforeHash: null, afterHash: digest("ok") },
  ]);
  expect(emit).toHaveBeenCalledWith(
    fileHistoryBackupFailed,
    expect.objectContaining({ path: file, tooLarge: true }),
  );
});

it.each(["changed", "cancelled", "occupied"])(
  "C5 discards the prepared write when %s",
  async (failure) => {
    if (failure !== "occupied") await fs.writeFile(file, "original");
    const controller = new AbortController();
    const history = context.fileHistory;
    const prepare = history.prepare.bind(history);
    vi.spyOn(history, "prepare").mockImplementationOnce(async (input) => {
      const pending = await prepare(input);
      if (failure === "cancelled") controller.abort();
      else await fs.writeFile(file, "external");
      return pending;
    });
    await expect(
      createWriteTool().execute(
        { file_path: file, content: "tool" },
        { ...context, signal: controller.signal },
      ),
    ).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toBe(
      failure === "cancelled" ? "original" : "external",
    );
    expect(rows()).toEqual([]);
    expect(await fs.readdir(workdir)).toEqual(["note.txt"]);
    await cleanupFileHistory(db, "root");
    if (failure !== "occupied") expect(await fs.readdir(dir)).toEqual([]);
  },
);

it("C6 orders interleaved turns, deduplicates across turns and deletes only selected runs in a transaction", async () => {
  const write = createWriteTool();
  await fs.writeFile(file, "a");
  for (const [rootRunId, content] of [
    ["run", "b"],
    ["next", "a"],
    ["third", "c"],
    ["run", "d"],
  ])
    await write.execute(
      { file_path: file, content },
      { ...context, owner: { ...owner, rootRunId } },
    );
  const runs = ["run", "next", "third"];
  expect(rows(runs)).toMatchObject([
    { id: 1, writeSeq: 4, beforeHash: digest("a"), afterHash: digest("d") },
    { id: 2, writeSeq: 2, beforeHash: digest("b"), afterHash: digest("a") },
    { id: 3, writeSeq: 3, beforeHash: digest("a"), afterHash: digest("c") },
  ]);
  expect((await fs.readdir(dir)).sort()).toEqual(
    [digest("a"), digest("b")].sort(),
  );
  await runWriteTransaction(db, (tx) => {
    deleteFileHistoryForRuns(tx, "root", ["run", "next"]);
  });
  await cleanupFileHistory(db, "root");
  expect(rows(runs)).toMatchObject([{ rootRunId: "third" }]);
  expect(await fs.readdir(dir)).toEqual([digest("a")]);
  await archiveIdleRoot(db, "root", 42);
  expect(rows(runs)).toHaveLength(1);
  const deleted = await deleteArchivedSession("root", db);
  await cleanupDeletedSessionFiles(deleted, { log: emit });
  expect(rows(runs)).toEqual([]);
  await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

function compose(
  subagentExecutionStore?: DatabaseSubagentExecutionStore,
): ReturnType<typeof createUiRuntimeComposition> {
  return createUiRuntimeComposition({
    bus,
    workdir,
    sessionManager,
    subagentExecutionStore,
    sessionDb: db,
    resolveRunModel: () =>
      Promise.reject(new Error("No model request expected")),
    messageManager: createMessageManager({
      bus,
      store: createInMemoryMessageStore(),
    }),
    permissionState: createPermissionState({
      bus,
      initialLevel: "full-access",
    }),
    goalExecutionControl: { interruptGoalExecution: () => Promise.resolve() },
    mcpManager: { getAllTools: () => Promise.resolve([]) },
  });
}

it("C7/C8 uses actual scheduler ownership for a child edit and ignores side chat writes", async () => {
  await sessionManager.create(workdir, { id: "child", parentId: "root" });
  await sessionManager.create(workdir, { id: "side" });
  db.prepare("UPDATE session SET data = ? WHERE id='side'").run(
    JSON.stringify({
      sideChat: {
        mainSessionId: "root",
        boundaryMessageId: "boundary",
        ownerPid: process.pid,
      },
    }),
  );
  await fs.writeFile(file, "start");
  const executions = new DatabaseSubagentExecutionStore({ db });
  const lookup = {
    executionId: "e",
    parentSessionId: "root",
    requesterScopeId: "primary",
  };
  await executions.accept({
    ...lookup,
    requestId: "agent",
    requesterRunId: "run",
    rootSessionId: "root",
    rootRunId: "run",
    subagentId: "writer",
    mode: "background",
    prompt: "edit",
    createdAt: 1,
  });
  const child = { sessionId: "child", contextScopeId: "scope" };
  await executions.bindChild(lookup, child, 2);
  await executions.start(lookup, "child-run", 3);
  const runtime = await compose(executions);
  try {
    const result = await runtime.toolScheduler.execute({
      ...child,
      callId: "child-edit",
      messageId: "m",
      runId: "child-run",
      isSubagent: true,
      environment: context.environment,
      toolName: "edit",
      params: { file_path: file, old_string: "start", new_string: "edited" },
    });
    expect(result.status, result.error?.message).toBe("success");
    expect(await fs.readFile(blob("start"), "utf8")).toBe("start");
    expect(rows(["child-run"])).toMatchObject([
      {
        sessionId: "root",
        rootRunId: "child-run",
        afterHash: digest("edited"),
      },
    ]);
    expect(
      db
        .prepare(
          `SELECT e.root_run_id FROM subagent_execution e JOIN file_history h
      ON e.root_session_id=h.session_id AND e.child_run_id=h.root_run_id`,
        )
        .all(),
    ).toEqual([{ root_run_id: "run" }]);

    const side = await runtime.toolScheduler.execute({
      sessionId: "side",
      runId: "side-run",
      callId: "side-write",
      messageId: "m",
      environment: context.environment,
      toolName: "write",
      params: { file_path: file, content: "side edit" },
    });
    expect(side.status, side.error?.message).toBe("success");
    expect(await fs.readFile(file, "utf8")).toBe("side edit");
    expect(db.prepare("SELECT root_run_id FROM file_history").all()).toEqual([
      { root_run_id: "child-run" },
    ]);
  } finally {
    await runtime.dispose();
  }
});

it("C8 dry runs, standalone tools and incomplete owners perform no backup I/O", async () => {
  await fs.writeFile(file, "start");
  const read = vi.spyOn(localFiles, "readBounded");
  await createEditTool().execute(
    {
      file_path: file,
      old_string: "start",
      new_string: "edited",
      dry_run: true,
    },
    context,
  );
  await createWriteTool().execute(
    { file_path: file, content: "dry", dry_run: true },
    context,
  );
  expect(await fs.readFile(file, "utf8")).toBe("start");
  const large = "a".repeat(300 * 1024);
  await fs.writeFile(file, large);
  for (const incomplete of [
    undefined,
    { ...owner, rootSessionId: undefined },
    { ...owner, rootRunId: undefined },
  ])
    await createWriteTool().execute(
      { file_path: file, content: large + "b" },
      { ...context, owner: incomplete },
    );
  await createWriteTool().execute(
    { file_path: file, content: "done" },
    { ...context, fileHistory: undefined },
  );
  expect(await fs.readFile(file, "utf8")).toBe("done");
  expect(rows()).toEqual([]);
  expect(read).not.toHaveBeenCalledWith(
    expect.objectContaining({ label: "File backup" }),
  );
  await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

function summary(id: string, at: number, scope: string | null = null): void {
  db.prepare(
    `INSERT INTO message(id,session_id,role,created_at,updated_at,data,context_scope_id)
    VALUES (?,'root','assistant',?,?,'{}',?)`,
  ).run(id, at, at, scope);
  db.prepare(
    `INSERT INTO part(id,message_id,session_id,type,created_at,updated_at,data)
    VALUES (?,?,'root','text',?,?,'{"metadata":{"kind":"context-summary"}}')`,
  ).run("p" + id, id, at, at);
}

it("C9 defers time cleanup through Undo and uses only the latest visible main summary after retirement", async () => {
  const runtime = await compose();
  const event = {
    sessionId: "root",
    attemptId: "a",
    status: "compacted",
    outcome: "success",
  } as const;
  const write = createWriteTool();
  try {
    for (const [i, original] of [
      "old",
      "shared",
      "shared",
      "recent",
    ].entries()) {
      now = i + 1;
      const target = path.join(workdir, String(i));
      await fs.writeFile(target, original);
      await write.execute({ file_path: target, content: "new" }, context);
    }
    await cleanupFileHistory(db, "root");
    expect(rows()).toHaveLength(4);
    summary("prior", 2);
    summary("visible", 3);
    summary("undo-summary", 5);
    summary("child", 6, "child");
    bus.publish(ContextEvent.CompactionFinished, {
      ...event,
      contextScopeId: "child",
    });
    bus.publish(ContextEvent.CompactionFinished, {
      ...event,
      status: "failed",
      outcome: "failed",
    });
    await runWriteTransaction(db, () => undefined);
    expect(rows()).toHaveLength(4);
    const undo = await storeBlob("root", "only Undo");
    db.prepare("UPDATE session SET rewind_undo=? WHERE id='root'").run(
      JSON.stringify({ files: [{ beforeHash: undo.hash }] }),
    );
    undo.release();
    (await storeBlob("root", "orphan")).release();
    bus.publish(ContextEvent.CompactionFinished, event);
    await vi.waitFor(async () => {
      expect((await fs.readdir(dir)).sort()).toEqual(
        ["old", "shared", "recent", "only Undo"].map(digest).sort(),
      );
    });
    expect(rows()).toHaveLength(4);
    db.exec(
      "UPDATE message SET rewound_at=7 WHERE id='undo-summary'; UPDATE session SET rewind_undo=NULL WHERE id='root'",
    );
    await cleanupFileHistory(db, "root");
    expect(rows().map((row) => row.createdAt)).toEqual([3, 4]);
    expect((await fs.readdir(dir)).sort()).toEqual(
      ["shared", "recent"].map(digest).sort(),
    );
    summary("new", 4);
    bus.publish(ContextEvent.CompactionFinished, event);
    await vi.waitFor(async () => {
      expect(await fs.readdir(dir)).toEqual([digest("recent")]);
    });
    expect(rows().map((row) => row.createdAt)).toEqual([4]);
  } finally {
    await runtime.dispose();
  }
});

it("C10 protects prepared blobs until commit even if the earlier matching reference is compacted", async () => {
  await fs.writeFile(file, "original");
  await createWriteTool().execute(
    { file_path: file, content: "original" },
    context,
  );
  summary("cut", 2);
  now = 3;
  const history = context.fileHistory;
  const prepare = history.prepare.bind(history);
  vi.spyOn(history, "prepare").mockImplementationOnce(async (input) => {
    const pending = await prepare(input);
    await cleanupFileHistory(db, "root");
    expect(rows()).toEqual([]);
    expect(await fs.readFile(blob("original"), "utf8")).toBe("original");
    return pending;
  });
  await createWriteTool().execute(
    { file_path: file, content: "final" },
    { ...context, owner: { ...owner, rootRunId: "next" } },
  );
  await cleanupFileHistory(db, "root");
  expect(rows(["next"])).toMatchObject([
    { beforeHash: digest("original"), afterHash: digest("final") },
  ]);
  expect(await fs.readFile(blob("original"), "utf8")).toBe("original");
});

it("does not resurrect a compacted record during a repeat write", async () => {
  await fs.writeFile(file, "before");
  const write = createWriteTool();
  await write.execute({ file_path: file, content: "one" }, context);
  summary("cut", 2);
  const { fileHistory } = context;
  const prepare = fileHistory.prepare.bind(fileHistory);
  vi.spyOn(fileHistory, "prepare").mockImplementationOnce(async (input) => {
    const pending = await prepare(input);
    await cleanupFileHistory(db, "root");
    return pending;
  });
  await write.execute({ file_path: file, content: "two" }, context);
  expect(await fs.readFile(file, "utf8")).toBe("two");
  expect(rows()).toEqual([]);
  expect(await fs.readdir(dir)).toEqual([]);
});

it("continues a write if the bounded fallback read fails", async () => {
  await fs.writeFile(file, "x".repeat(300 * 1024));
  vi.spyOn(localFiles, "readBounded").mockRejectedValueOnce(
    new Error("failed read"),
  );
  await createWriteTool().execute({ file_path: file, content: "ok" }, context);
  expect(await fs.readFile(file, "utf8")).toBe("ok");
  expect(rows()).toMatchObject([
    { backupState: "none", beforeHash: null, afterHash: digest("ok") },
  ]);
  expect(emit).toHaveBeenCalledWith(
    fileHistoryBackupFailed,
    expect.objectContaining({ path: file, tooLarge: false }),
  );
});

it("keeps a successful write and warns on a failed backup or database commit", async () => {
  await fs.writeFile(file, "old");
  await fs.mkdir(path.dirname(dir), { recursive: true });
  await fs.writeFile(dir, "blocked");
  const write = createWriteTool();
  await write.execute({ file_path: file, content: "no backup" }, context);
  expect(rows()).toMatchObject([{ backupState: "none", beforeHash: null }]);
  expect(emit).toHaveBeenCalledWith(
    fileHistoryBackupFailed,
    expect.objectContaining({ path: file, tooLarge: false }),
  );
  await fs.unlink(dir);
  db.exec(
    "CREATE TRIGGER fail_insert BEFORE INSERT ON file_history BEGIN SELECT RAISE(ABORT,'fail'); END",
  );
  await write.execute(
    { file_path: file, content: "no row" },
    { ...context, owner: { ...owner, rootRunId: "next" } },
  );
  expect(await fs.readFile(file, "utf8")).toBe("no row");
  expect(rows(["next"])).toEqual([]);
  expect(emit).toHaveBeenCalledWith(
    fileHistoryCommitFailed,
    expect.objectContaining({ sessionId: "root", runId: "next", path: file }),
  );
  await cleanupFileHistory(db, "root");
  expect(await fs.readdir(dir)).toEqual([]);
});

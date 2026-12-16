import {
  RestoreConfirmations,
  type RestorePlan,
} from "../../adapters/ui-inprocess/restore-confirmation.js";
import fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { getDatabase, initDatabase, closeDatabase } from "../database/index.js";
import * as files from "../../tools/utils/text-files.js";
import { resolveSessionStorageDir } from "../../paths/session-storage.js";
import { storeBlob, contentHash } from "./blobs.js";
import { recordFileWrite, listFileHistory } from "./store.js";
import {
  applyFilePlan,
  planRewindFiles,
  planUndoFiles,
  type RewindAccess,
  type RewindFile,
} from "./restore.js";

const scope = {
  sessionId: "s",
  promptId: "p",
  revision: 1,
  promptIds: ["p"],
  runIds: ["main"],
};
const inside: RewindAccess = () => Promise.resolve("inside");
let dir: string;
const preview = (access = inside): ReturnType<typeof planRewindFiles> =>
  planRewindFiles(getDatabase(), scope, access, false);
const commit = (log: RewindFile[]): Promise<RewindFile[]> =>
  Promise.resolve(log);

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "rewind-plan-")));
  vi.stubEnv("OHBABY_HOME", join(dir, "home"));
  initDatabase({ dbPath: join(dir, "db") });
  getDatabase().exec(
    "INSERT INTO session(id,project_id,working_directory,title,status,created_at,updated_at,data) VALUES('s','p','/tmp','test','active',1,1,'{}')",
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  closeDatabase();
  vi.unstubAllEnvs();
  await fs.rm(dir, { recursive: true, force: true });
});

async function write(
  name: string,
  before: string | undefined,
  after: string,
  rootRunId = "main",
): Promise<string> {
  const path = join(dir, name);
  const backup =
    before === undefined ? undefined : await storeBlob("s", before);
  await fs.writeFile(path, after);
  await recordFileWrite(
    getDatabase(),
    { sessionId: "s", path, rootRunId },
    contentHash(after),
    {
      backupState: backup ? "stored" : "none",
      beforeHash: backup?.hash ?? null,
      createdAt: 1,
    },
  );
  backup?.release();
  return path;
}

it("classifies symlinks, parent redirection, ENOTDIR, directories, missing backups and denied paths as unavailable", async () => {
  const no = await write("no", undefined, "agent");
  const lost = await write("lost", "gone", "agent");
  await fs.rm(
    join(resolveSessionStorageDir("s"), "file-history", contentHash("gone")),
  );
  const directory = await write("directory", "old", "agent");
  await fs.rm(directory);
  await fs.mkdir(directory);
  const link = await write("link", "old", "agent");
  await fs.rm(link);
  await fs.symlink(no, link);
  const parent = join(dir, "parent");
  await fs.mkdir(parent);
  const nested = await write("parent/file", "old", "agent");
  await fs.rename(parent, parent + "-moved");
  await fs.symlink(parent + "-moved", parent, "dir");
  const denied = await write("denied", "old", "agent");
  const access: RewindAccess = (path) =>
    Promise.resolve(path === denied ? "denied" : "inside");
  const expected = [
    { path: no, reason: "no-backup" },
    { path: lost, reason: "backup-lost" },
    ...[directory, link, nested].map((path) => ({
      path,
      reason: "not-a-file",
    })),
    { path: denied, reason: "unreadable" },
  ];
  const plan = await preview(access);
  expect(plan.preview).toMatchObject({
    changedFileCount: 6,
    unavailable: expected,
    conflicts: [],
  });
  expect(await applyFilePlan("s", plan.items, access, commit)).toEqual([]);
  expect(await fs.readFile(nested, "utf8")).toBe("agent");
  await fs.rm(parent);
  await fs.writeFile(parent, "blocked");
  expect((await preview(access)).preview.unavailable).toEqual(expected);
});

it("counts outside paths once even when modified, excludes earlier background turns, and rechecks access", async () => {
  const a = await write("a", "original", "agent");
  const b = await write("b", "old", "new");
  await write("a", "agent", "background", "earlier-child");
  const outside: RewindAccess = () => Promise.resolve("outside");
  const plan = await preview(outside);
  expect(plan.preview.conflicts).toEqual(
    [a, b].map((path) => ({ path, reason: "outside-workspace" })),
  );
  expect((await preview()).preview.conflicts).toEqual([
    { path: a, reason: "modified" },
  ]);
  await expect(
    applyFilePlan("s", plan.items, () => Promise.resolve("denied"), commit),
  ).rejects.toMatchObject({ code: "REWIND_FILES_FAILED" });
  expect(await fs.readFile(a, "utf8")).toBe("background");
});

it.each(["write", "version", "backup", "uncertain", "undo"] as const)(
  "compensates completed work after a second-path %s failure",
  async (fault) => {
    const a = await write("a", "old-a", "new-a");
    const b = await write("b", "old-b", "new-b");
    let { items } = await preview();
    if (fault === "undo") {
      const log = await applyFilePlan("s", items, inside, commit);
      items = await planUndoFiles("s", log, [], inside);
    }
    if (fault === "version") await fs.writeFile(b, "external");
    else if (fault === "backup")
      await fs.rm(
        join(
          resolveSessionStorageDir("s"),
          "file-history",
          contentHash("old-b"),
        ),
      );
    else {
      const writeFile = files.writeTextFileAtomic;
      vi.spyOn(files, "writeTextFileAtomic").mockImplementation(
        async (path, ...args) => {
          if (path === b) {
            if (fault === "uncertain") await fs.writeFile(a, "intervening");
            throw new Error("second write failed");
          }
          return writeFile(path, ...args);
        },
      );
    }
    const save = vi.fn(commit);
    const attempt = applyFilePlan("s", items, inside, save);
    await expect(attempt).rejects.toMatchObject({
      code: "REWIND_FILES_FAILED",
    });
    if (fault === "uncertain") await expect(attempt).rejects.toThrow(a);
    expect(save).not.toHaveBeenCalled();
    expect(await fs.readFile(a, "utf8")).toBe(
      fault === "uncertain"
        ? "intervening"
        : fault === "undo"
          ? "old-a"
          : "new-a",
    );
    expect(await fs.readFile(b, "utf8")).toBe(
      fault === "version" ? "external" : fault === "undo" ? "old-b" : "new-b",
    );
  },
);

it.each(["gap", "interleaved", "missing"] as const)(
  "rejects a %s history before Undo changes the workspace",
  async (fault) => {
    const file = await write("a", "white", "blue");
    await write("a", fault === "gap" ? "green" : "blue", "yellow", "child");
    if (fault === "interleaved") await write("a", "yellow", "purple");
    if (fault === "missing")
      await fs.rm(
        join(
          resolveSessionStorageDir("s"),
          "file-history",
          contentHash("white"),
        ),
      );
    const rows = listFileHistory(getDatabase(), "s", ["main", "child"]);
    await expect(planUndoFiles("s", [], rows, inside)).rejects.toMatchObject({
      code: "REWIND_UNDO_EXPIRED",
    });
    expect(await fs.readFile(file, "utf8")).toBe(
      fault === "interleaved" ? "purple" : "yellow",
    );
  },
);
it("previews sensitive history without opening content and refuses an unconfirmed apply", async () => {
  await write(".env", "before", "after");
  const hash = vi.spyOn(files, "hashFile");
  const open = vi.spyOn(files, "readBackupBytes");
  const plan = await planRewindFiles(getDatabase(), scope, inside);
  expect(plan.items[0].sensitive?.[0].reason).toBe("env-file");
  await expect(
    applyFilePlan("s", plan.items, inside, commit),
  ).rejects.toMatchObject({ code: "REWIND_FILES_CONFLICT" });
  expect(hash).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  const log = await applyFilePlan(
    "s",
    plan.items,
    inside,
    commit,
    undefined,
    confirm(plan.items, "rewind"),
  );
  expect(log[0].afterVersion).toHaveLength(5);
});
it("checks every candidate before the first mutation", async () => {
  await write("a", "before", "after");
  const b = await write("b", "before", "after");
  const plan = await preview();
  const writer = vi.spyOn(files, "writeTextFileAtomic");
  await fs.writeFile(b, "changed");
  await expect(
    applyFilePlan("s", plan.items, inside, commit),
  ).rejects.toThrow();
  expect(writer).not.toHaveBeenCalled();
});

function prepare(
  items: RestorePlan["items"],
  direction: RestorePlan["direction"],
): RestorePlan {
  return { items, direction, revision: 1, sessionId: "s", history: ["main"] };
}
function confirm(
  items: RestorePlan["items"],
  direction: RestorePlan["direction"],
): ReturnType<RestoreConfirmations["consume"]> {
  const confirmations = new RestoreConfirmations();
  const plan = prepare(items, direction);
  const { planHash } = confirmations.preview(plan);
  return confirmations.consume(plan, { planHash, confirmed: true });
}

it("T16 creates report after conditional confirmation and needs a fresh direct Undo delete", async () => {
  const report = await write("report.txt", "saved", "agent");
  await fs.rm(report);
  const confirmations = new RestoreConfirmations();
  const deleted = vi.spyOn(files, "deleteFileIfUnchanged");
  const plan = prepare((await preview()).items, "rewind");
  const shown = confirmations.preview(plan);
  expect(shown.conditionalDeletes).toMatchObject([{ path: report }]);
  const reply = { confirmed: true, planHash: shown.planHash } as const;
  const log = await applyFilePlan(
    "s",
    plan.items,
    inside,
    commit,
    undefined,
    confirmations.consume(plan, reply),
  );
  expect(log[0].afterVersion).toHaveLength(5);
  const undo = prepare(
    await planUndoFiles("s", log, [], inside, "authorized"),
    "undo",
  );
  expect(() => confirmations.consume(undo, reply)).toThrow();
  expect(await fs.readFile(report, "utf8")).toBe("saved");
  expect(deleted).not.toHaveBeenCalled();
  const next = confirmations.preview(undo);
  expect(next.directDeletes).toMatchObject([{ path: report }]);
  const approval = { confirmed: true, planHash: next.planHash } as const;
  const check = confirmations.consume(undo, approval);
  expect(() => confirmations.consume(undo, approval)).toThrow();
  await applyFilePlan("s", undo.items, inside, commit, undefined, check);
  expect(deleted).toHaveBeenCalledTimes(1);
  await expect(fs.stat(report)).rejects.toMatchObject({ code: "ENOENT" });
});

it("T16 independently confirms .env on rewind and undo without pre-reading either version", async () => {
  const file = await write(".env", "before", "after");
  const open = vi.spyOn(files, "readBackupBytes");
  const hash = vi.spyOn(files, "hashFile");
  const plan = await preview();
  expect(open).not.toHaveBeenCalled();
  expect(hash).not.toHaveBeenCalled();
  const log = await applyFilePlan(
    "s",
    plan.items,
    inside,
    commit,
    undefined,
    confirm(plan.items, "rewind"),
  );
  expect(await fs.readFile(file, "utf8")).toBe("before");
  open.mockClear();
  hash.mockClear();
  const undo = await planUndoFiles("s", log, [], inside, "authorized");
  await expect(applyFilePlan("s", undo, inside, commit)).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
  expect(hash).not.toHaveBeenCalled();
  await applyFilePlan(
    "s",
    undo,
    inside,
    commit,
    undefined,
    confirm(undo, "undo"),
  );
  expect(await fs.readFile(file, "utf8")).toBe("after");
});

it.each(["rollback", "replaced", "revoked"] as const)(
  "T16 conditional delete on failed commit %s",
  async (fault) => {
    const file = await write("report", "saved", "agent");
    await fs.rm(file);
    const { items } = await preview();
    let revoked = false;
    const deleted = vi.spyOn(files, "deleteFileIfUnchanged");
    await expect(
      applyFilePlan(
        "s",
        items,
        () => Promise.resolve(revoked ? "denied" : "inside"),
        async () => {
          if (fault === "replaced") {
            await fs.rename(file, file + ".old");
            await fs.writeFile(file, "saved");
          }
          revoked = fault === "revoked";
          throw new Error("commit failed");
        },
        undefined,
        confirm(items, "rewind"),
      ),
    ).rejects.toThrow();
    expect(deleted).toHaveBeenCalledTimes(fault === "rollback" ? 1 : 0);
    if (fault !== "rollback")
      expect(await fs.readFile(file, "utf8")).toBe("saved");
  },
);
it.each(["plain", ".env"])(
  "T16 only confirmed absent history may delete %s",
  async (name) => {
    const path = join(dir, name);
    await fs.writeFile(path, "agent");
    await recordFileWrite(
      getDatabase(),
      { sessionId: "s", path, rootRunId: "main" },
      contentHash("agent"),
      { backupState: "absent", beforeHash: null, createdAt: 1 },
    );
    const { items } = await preview();
    await expect(applyFilePlan("s", items, inside, commit)).rejects.toThrow();
    expect(await fs.readFile(path, "utf8")).toBe("agent");
    await applyFilePlan(
      "s",
      items,
      inside,
      commit,
      undefined,
      confirm(items, "rewind"),
    );
    await expect(fs.stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("T16 refuses to delete a manually changed creation even with confirmation", async () => {
  const path = join(dir, "new.txt");
  await fs.writeFile(path, "manual");
  await recordFileWrite(
    getDatabase(),
    { sessionId: "s", path, rootRunId: "main" },
    contentHash("agent"),
    { backupState: "absent", beforeHash: null, createdAt: 1 },
  );
  const { items } = await preview();
  expect(items[0].conflict).toBe("modified");
  await expect(
    applyFilePlan(
      "s",
      items,
      inside,
      commit,
      undefined,
      confirm(items, "rewind"),
    ),
  ).rejects.toThrow();
  expect(await fs.readFile(path, "utf8")).toBe("manual");
});
it("T16 refuses a replaced last sensitive item before the first ordinary write", async () => {
  await write("report", "original", "new");
  const secret = await write(".env", "old", "new");
  const { items } = await preview();
  const approve = confirm(items, "rewind");
  const writer = vi.spyOn(files, "writeTextFileAtomic");
  await fs.rename(secret, secret + ".moved");
  await fs.writeFile(secret, "new");
  await expect(
    applyFilePlan("s", items, inside, commit, undefined, approve),
  ).rejects.toThrow();
  expect(writer).not.toHaveBeenCalled();
});

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBus } from "../bus/index.js";
import {
  createToolScheduler,
  type ToolSchedulerInstance,
} from "../core/tool-scheduler/index.js";
import { createPermissionState } from "../permission/index.js";
import { createBuiltinTools } from "../tools/index.js";
import { createTestEnvironment } from "./testing.js";
import type { ToolExecutionEnvironment, WorkspaceFiles } from "./types.js";
import { redirectedFiles, watchHost } from "./workspace.test-utils.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(() => {
    throw new Error("Unexpected host process");
  }),
}));

let root: string;
let workdir: string;
let backing: string;
let storage: string;
let files: WorkspaceFiles;
let environment: ToolExecutionEnvironment;
let scheduler: ToolSchedulerInstance;
let check: () => void;
let call: number;

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "workspace-tools-")),
  );
  workdir = path.join(root, "workspace");
  backing = path.join(root, "target");
  storage = path.join(root, "storage");
  for (const dir of [workdir, backing, storage]) await fs.mkdir(dir);
  await fs.writeFile(path.join(workdir, "same.txt"), "host A");
  await fs.writeFile(
    path.join(backing, "same.txt"),
    "\ufefffirst\r\ntarget B\r\nlast\r\n",
  );
  await fs.writeFile(path.join(backing, "only.txt"), "target only");
  check = watchHost(workdir);
  files = redirectedFiles(workdir, backing);
  environment = createTestEnvironment({
    workdir,
    fs: files,
    trustedRoots: () => [
      { kind: "workspace", path: workdir },
      { kind: "session-storage", path: storage },
    ],
  });
  const bus = createBus();
  scheduler = createToolScheduler({
    bus,
    permissionState: createPermissionState({
      bus,
      initialLevel: "full-access",
    }),
  });
  for (const tool of createBuiltinTools()) scheduler.register(tool);
  call = 0;
});

afterEach(async () => {
  try {
    check();
    expect(spawn).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(await fs.readdir(workdir)).toEqual(["same.txt"]);
    expect(await fs.readFile(path.join(workdir, "same.txt"), "utf8")).toBe(
      "host A",
    );
  } finally {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});

function run(
  toolName: string,
  params: Record<string, unknown>,
): ReturnType<ToolSchedulerInstance["execute"]> {
  return scheduler.execute({
    toolName,
    params,
    sessionId: "session",
    messageId: "message",
    runId: "run",
    callId: String(++call),
    environment,
  });
}

it.each(["same.txt", "only.txt"])(
  "T4 lists, reads and edits %s in the selected workspace",
  async (file_path) => {
    const list = await run("list", {});
    expect(list.output).toBe("only.txt\nsame.txt");
    const read = await run("read", { file_path });
    const old_string = file_path === "same.txt" ? "target B" : "target only";
    expect(read.output).toContain(old_string);
    const mkdir = vi.spyOn(files, "mkdir");
    const publish = vi.spyOn(files, "writeAtomic");
    const params = { file_path, old_string, new_string: "changed" };
    const preview = await run("edit", { ...params, dry_run: true });
    expect(preview.metadata?.diff).toContain("+changed");
    expect(mkdir).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    const edit = await run("edit", params);
    expect(edit.metadata?.diff).toBe(preview.metadata?.diff);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(path.join(backing, file_path), "utf8")).toBe(
      file_path === "same.txt"
        ? "\ufefffirst\r\nchanged\r\nlast\r\n"
        : "changed",
    );
  },
);

it("T4 keeps page ranges, cursor, read identity and the observed version for later edits", async () => {
  const file_path = "same.txt";
  const file = path.join(backing, file_path);
  const { dev, ino } = await fs.stat(file);
  environment = {
    ...environment,
    expectedReadIdentity: (): { dev: number; ino: number } => ({ dev, ino }),
  };
  const read = vi.spyOn(files, "readPage");
  const first = await run("read", { file_path, offset: 2, limit: 1 });
  expect(first.output).toContain("target B");
  expect(first.metadata).toMatchObject({
    startLine: 2,
    shownLineCount: 1,
    lineEnding: "CRLF",
    hasMore: true,
  });
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({ expectedDeviceInode: { dev, ino } }),
  );
  const second = await run("read", {
    file_path,
    cursor: first.metadata?.nextCursor,
  });
  expect(second.output).toContain("last");
  expect(second.metadata).toMatchObject({ startLine: 3, hasMore: false });
  await fs.writeFile(file, "target B changed by another writer");
  const edit = await run("edit", {
    file_path,
    old_string: "target B",
    new_string: "lost",
  });
  expect(edit.error?.message).toContain("changed since");
  expect(await fs.readFile(file, "utf8")).toBe(
    "target B changed by another writer",
  );
});

it("T4 previews without mkdir and creates nested parents only on the target", async () => {
  const mkdir = vi.spyOn(files, "mkdir");
  const stat = vi.spyOn(files, "stat");
  const params = { file_path: "one/two/new.txt", content: "created" };
  expect(
    (await run("write", { ...params, dry_run: true })).metadata,
  ).toMatchObject({ wouldCreate: true });
  expect(mkdir).not.toHaveBeenCalled();
  await expect(fs.stat(path.join(backing, "one"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect((await run("write", params)).metadata).toMatchObject({
    created: true,
  });
  expect(stat).toHaveBeenCalledWith(path.join(workdir, params.file_path), {
    noFollow: true,
  });
  expect(await fs.readFile(path.join(backing, params.file_path), "utf8")).toBe(
    "created",
  );
});

it.each(["same.txt", "new.txt"])(
  "T4 rechecks an intervening writer before publishing %s",
  async (file_path) => {
    const file = path.join(backing, file_path);
    const publish = files.writeAtomic.bind(files);
    vi.spyOn(files, "writeAtomic").mockImplementationOnce(async (input) => {
      expect(Boolean(input.previous)).toBe(file_path === "same.txt");
      await fs.writeFile(file, "winner");
      return publish(input);
    });
    const result = await run("write", { file_path, content: "lost" });
    expect(result.error?.message).toMatch(/changed since|EEXIST/u);
    expect(await fs.readFile(file, "utf8")).toBe("winner");
  },
);

it("T4 checks image identity and size on the target and saves only the snapshot on the host", async () => {
  const { default: sharp } = await import("sharp");
  const bytes = await sharp({
    create: { width: 2, height: 2, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
  const file = path.join(backing, "image.png");
  await fs.writeFile(file, bytes);
  const { dev, ino } = await fs.stat(file);
  const params = { file_path: "image.png" };
  const read = vi.spyOn(files, "readBounded");
  environment = {
    ...environment,
    expectedReadIdentity: (): { dev: number; ino: number } => ({ dev, ino }),
  };
  const result = await run("view_image", params);
  expect(result.status, result.error?.message).toBe("success");
  const snapshot = result.media?.[0];
  if (!snapshot) throw new Error("Missing snapshot");
  expect(snapshot.path.startsWith(storage + path.sep)).toBe(true);
  expect(await fs.readFile(snapshot.path)).toEqual(bytes);
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedDeviceInode: { dev, ino },
      noFollow: true,
      limit: 64 * 1024 * 1024,
    }),
  );
  environment = {
    ...environment,
    expectedReadIdentity: (): { dev: number; ino: number } => ({
      dev,
      ino: ino + 1,
    }),
  };
  expect((await run("view_image", params)).error?.message).toContain(
    "changed before",
  );
  environment = { ...environment, expectedReadIdentity: undefined };
  await fs.truncate(file, 64 * 1024 * 1024 + 1);
  expect((await run("view_image", params)).error?.message).toContain(
    "Image input budget exceeded",
  );
  expect(await fs.readdir(path.dirname(snapshot.path))).toEqual([
    path.basename(snapshot.path),
  ]);
});

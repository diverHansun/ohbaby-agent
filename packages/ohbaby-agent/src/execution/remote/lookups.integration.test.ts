import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBus } from "../../bus/index.js";
import {
  createToolScheduler,
  type PermissionPort,
  type ToolCallResult,
} from "../../core/tool-scheduler/index.js";
import { createPermissionState } from "../../permission/index.js";
import {
  authorizedFiles,
  inspectFileAccess,
} from "../../sandbox/authorized-files.js";
import { createEditTool } from "../../tools/edit.js";
import { createGlobTool } from "../../tools/glob.js";
import { createGrepTool } from "../../tools/grep.js";
import { createListTool } from "../../tools/list.js";
import { createReadTool } from "../../tools/read.js";
import { createViewImageTool } from "../../tools/view-image.js";
import { createWriteTool } from "../../tools/write.js";
import { localPaths } from "../../utils/path-canonicalize.js";
import { localExecution, localFiles } from "../local.js";
import { createTestEnvironment } from "../testing.js";
import type {
  ToolExecutionEnvironment,
  WorkspaceFiles,
  WorkspaceSearch,
} from "../types.js";

// Each file system call stands for one executor request. Binding the workspace
// adds two more, which these counts leave out.
let root: string;
let workdir: string;
let environment: ToolExecutionEnvironment;
let calls: string[];
let before: ((op: string, count: number) => Promise<void>) | undefined;
const ask = vi.fn<PermissionPort["ask"]>();

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "remote-lookups-")),
  );
  workdir = path.join(root, "work");
  await fs.mkdir(path.join(workdir, "dir"), { recursive: true });
  await fs.mkdir(path.join(root, "session"));
  await fs.writeFile(path.join(workdir, "note.txt"), "original");
  await fs.writeFile(path.join(workdir, "dir", "a.txt"), "original");
  await fs.writeFile(path.join(workdir, "dot.png"), png);
  calls = [];
  before = undefined;
  ask.mockReset().mockReturnValue("reject");
  function recorded<T extends object>(target: T): T {
    return new Proxy(target, {
      get(from, name, self): unknown {
        const value: unknown = Reflect.get(from, name, self);
        if (typeof value !== "function" || name === "sensitiveLocations")
          return value;
        return async (...args: unknown[]): Promise<unknown> => {
          const op = String(name);
          calls.push(op);
          await before?.(op, calls.filter((call) => call === op).length);
          return Reflect.apply(value, from, args) as unknown;
        };
      },
    });
  }
  const files: WorkspaceFiles = {
    ...localFiles,
    id: "device",
    verifiesSearchIdentity: true,
    paths: { ...localPaths, home: path.join(root, "home") },
    sensitiveLocations: () => ({}),
    targetPaths: (paths) =>
      Promise.all(
        paths.map(async (item) => ({
          path: await localFiles.targetPath(item),
        })),
      ),
    // The journalled remote write is one request, with no check of its own.
    writeAtomic: (input) =>
      localFiles.writeAtomic({ ...input, beforePublish: undefined }),
  };
  // The executor applies the filter without calling back.
  const search: WorkspaceSearch = {
    ...localExecution.search,
    grep: (input) =>
      localExecution.search.grep({
        ...input,
        filter: input.filter && {
          ...input.filter,
          allowFile: () => Promise.resolve(true),
        },
      }),
  };
  environment = createTestEnvironment({
    workdir,
    fs: recorded(files),
    search: recorded(search),
    assertCurrent: vi.fn(),
    trustedRoots: () => [
      { kind: "workspace", path: workdir },
      { kind: "session-storage", path: path.join(root, "session") },
    ],
  });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function execute(
  toolName: string,
  params: Record<string, unknown>,
): Promise<ToolCallResult> {
  const bus = createBus();
  const scheduler = createToolScheduler({
    bus,
    permissionState: createPermissionState({ bus }),
    permission: { ask },
  });
  for (const tool of [
    createReadTool(),
    createViewImageTool(),
    createListTool(),
    createGlobTool(),
    createGrepTool(),
    createWriteTool(),
    createEditTool(),
  ])
    scheduler.register(tool);
  return scheduler.execute({
    callId: "call",
    messageId: "message",
    sessionId: "session",
    runId: "run",
    toolName,
    params,
    environment,
  });
}

const inspect = ["realpath", "stat", "targetPaths", "targetPath", "stat"];
const inspectNew = [...inspect, "stat"];
const admitted = [
  ...inspect,
  "targetPath",
  "resourcePath",
  ...inspect,
  "resourcePath",
];
const edit = { old_string: "original", new_string: "edited" };

it.each([
  ["read", { file_path: "note.txt" }, [...admitted, "readPage"]],
  ["view_image", { file_path: "dot.png" }, [...admitted, "readBounded"]],
  ["list", { path: "dir" }, [...admitted, "targetPaths", "readdir"]],
  [
    "glob",
    { path: "dir", pattern: "**" },
    [...admitted, "targetPaths", "glob"],
  ],
  [
    "grep",
    { path: "dir", pattern: "original" },
    [...admitted, "targetPaths", "grep"],
  ],
  // The search filter still resolves the one file it is about to allow.
  [
    "grep",
    { path: "note.txt", pattern: "original" },
    [...admitted, "targetPaths", "realpath", "grep"],
  ],
  [
    "write",
    { file_path: "new.txt", content: "new" },
    [
      ...inspectNew,
      "targetPath",
      "resourcePath",
      ...inspectNew,
      "resourcePath",
      "stat",
      "resourcePath",
      "realpath",
      ...inspectNew,
      "writeAtomic",
    ],
  ],
  [
    "write",
    { file_path: "note.txt", content: "new" },
    [
      ...admitted,
      "stat",
      "resourcePath",
      "realpath",
      "readWriteTarget",
      ...inspect,
      "writeAtomic",
    ],
  ],
  [
    "edit",
    { file_path: "note.txt", ...edit },
    [
      ...admitted,
      "stat",
      "resourcePath",
      "stat",
      "readBounded",
      ...inspect,
      "writeAtomic",
    ],
  ],
  [
    "edit",
    { file_path: "note.txt", ...edit, dry_run: true },
    [...admitted, "resourcePath", "stat", "readBounded", ...inspect],
  ],
] as const)(
  "P3 resolves a plain remote target once per stage for %s %o",
  async (tool, params, expected) => {
    const result = await execute(tool, params);
    expect(result.status, result.error?.message).toBe("success");
    expect(calls).toEqual(expected);
    expect(ask).not.toHaveBeenCalled();
  },
);

it("keeps search lookups when the executor cannot check the root identity", async () => {
  environment = {
    ...environment,
    fs: { ...environment.fs, verifiesSearchIdentity: false },
  };
  const result = await execute("grep", {
    path: "note.txt",
    pattern: "original",
  });
  expect(result.status, result.error?.message).toBe("success");
  expect(calls.filter((name) => name === "stat")).toHaveLength(7);
});

it("P3 combines only the path and state that one stage reads together", async () => {
  const pathStat: WorkspaceFiles["pathStat"] = async (target, mode) => {
    calls.push("pathStat");
    const found = await localFiles[mode](target);
    try {
      const noFollow = mode === "targetPath";
      return { path: found, info: await localFiles.stat(found, { noFollow }) };
    } catch (error) {
      return { path: found, error: error as Error };
    }
  };
  environment = { ...environment, fs: { ...environment.fs, pathStat } };
  const review = ["pathStat", "targetPaths", "pathStat"];
  expect((await execute("read", { file_path: "note.txt" })).output).toBe(
    "1: original",
  );
  expect(calls).toEqual([
    ...review,
    "targetPath",
    "resourcePath",
    ...review,
    "resourcePath",
    "readPage",
  ]);
  calls.length = 0;
  const written = await execute("write", {
    file_path: "new.txt",
    content: "new",
  });
  expect(written.status, written.error?.message).toBe("success");
  expect(calls).toEqual([
    ...review,
    "stat",
    "targetPath",
    "resourcePath",
    ...review,
    "stat",
    "resourcePath",
    "stat",
    "resourcePath",
    "realpath",
    ...review,
    "stat",
    "writeAtomic",
  ]);
});

it("P3 keeps every lookup for a link and for a missing parent", async () => {
  await fs.symlink(
    path.join(workdir, "dir"),
    path.join(workdir, "alias"),
    "junction",
  );
  const linked = await execute("read", { file_path: "alias/a.txt" });
  expect(linked.output).toBe("1: original");
  expect(calls).toEqual([
    ...inspect,
    "targetPath",
    "realpath",
    "resourcePath",
    ...inspect,
    "realpath",
    "resourcePath",
    "realpath",
    "readPage",
  ]);
  calls.length = 0;
  const nested = await execute("write", {
    file_path: "fresh/new.txt",
    content: "new",
  });
  expect(nested.status, nested.error?.message).toBe("success");
  // Review once each for admission, stability, lock, execution, mkdir, the
  // resolved write path, and publication.
  expect(calls.filter((op) => op === "targetPath").length).toBeGreaterThan(6);
});

it("P3 does not widen a single-file search to a directory that replaced it", async () => {
  const target = path.join(workdir, "note.txt");
  before = async (op, count): Promise<void> => {
    if (op !== "resourcePath" || count !== 1) return;
    await fs.rename(target, target + ".old");
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "inner.txt"), "original secret");
  };
  const result = await execute("grep", { path: target, pattern: "original" });
  expect(result.status).toBe("rejected");
  expect(calls).not.toContain("grep");
  expect(JSON.stringify(result)).not.toContain("inner.txt");
});

it("P3 leaves a target redirected after the locked review to the lease check", async () => {
  const target = path.join(workdir, "dir");
  const other = path.join(root, "other");
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, "a.txt"), "private");
  before = async (op, count): Promise<void> => {
    if (op !== "resourcePath" || count !== 2) return;
    await fs.rename(target, target + ".old");
    await fs.symlink(other, target, "junction");
  };
  const result = await execute("read", { file_path: "dir/a.txt" });
  expect(result.status).toBe("error");
  expect(result.error?.message).toContain("lease does not cover");
  expect(calls).not.toContain("readPage");
});

it("P3 opens only the approved identity after the last lookup", async () => {
  const target = path.join(workdir, "note.txt");
  before = async (op): Promise<void> => {
    if (op !== "readPage") return;
    await fs.rename(target, target + ".old");
    await fs.writeFile(target, "replacement");
  };
  const result = await execute("read", { file_path: "note.txt" });
  expect(result.status).toBe("error");
  expect(JSON.stringify(result)).not.toContain("replacement");
});

it.each(["removed", "created"])(
  "P3 checks again under the file lock whether a write target was %s",
  async (change) => {
    const name = change === "removed" ? "note.txt" : "new.txt";
    const target = path.join(workdir, name);
    before = async (op, count): Promise<void> => {
      if (op !== "resourcePath" || count !== 3) return;
      if (change === "removed") await fs.unlink(target);
      else await fs.writeFile(target, "someone else");
    };
    const result = await execute("write", { file_path: name, content: "mine" });
    expect(result.status).toBe("error");
    expect(result.error?.message).toContain(
      change === "removed" ? "Approved version changed" : "appeared",
    );
    expect(calls).not.toContain("writeAtomic");
    if (change === "removed")
      await expect(fs.stat(target)).rejects.toThrow("ENOENT");
    else expect(await fs.readFile(target, "utf8")).toBe("someone else");
  },
);

it("P3 starts from new facts on the next call", async () => {
  const target = path.join(workdir, "note.txt");
  expect((await execute("read", { file_path: target })).output).toBe(
    "1: original",
  );
  await fs.rename(target, target + ".old");
  await fs.writeFile(target, "second");
  calls.length = 0;
  expect((await execute("read", { file_path: target })).output).toBe(
    "1: second",
  );
  expect(calls).toEqual([...admitted, "readPage"]);
});

it("stops reusing a write path when the target workspace grant is replaced", async () => {
  const sibling = path.join(root, "sibling");
  await fs.mkdir(sibling);
  const file = path.join(sibling, "note.txt");
  await fs.writeFile(file, "original");
  let grant = "first";
  const env = {
    ...environment,
    directoryGrants: () => [
      { path: workdir, grant: "start" },
      { path: sibling, grant },
    ],
  };
  const access = await inspectFileAccess(env, file, "write", false);
  if (!access) throw new Error("Missing file facts");
  const bound = authorizedFiles(env, access, false);
  await expect(bound.resolvePathForWrite(file)).resolves.toBe(file);
  grant = "second";
  await expect(bound.resolvePathForWrite(file)).rejects.toThrow(
    "File write authorization changed",
  );
  expect(calls).not.toContain("writeAtomic");
});

import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBus } from "../bus/index.js";
import {
  createToolScheduler,
  type ToolSchedulerInstance,
  type ToolSchedulerOptions,
} from "../core/tool-scheduler/index.js";
import { createPermissionState } from "../permission/index.js";
import { closeDatabase, initDatabase } from "../services/database/index.js";
import {
  createFileHistoryRecorder,
  listFileHistory,
} from "../services/file-history/index.js";
import { readBlob } from "../services/file-history/blobs.js";
import {
  createDatabaseSessionStore,
  createSessionManager,
} from "../services/session/index.js";
import { createBuiltinTools } from "../tools/index.js";
import * as ripgrep from "../tools/utils/ripgrep-search.js";
import { createTestEnvironment } from "./testing.js";
import type {
  ToolExecutionEnvironment,
  WorkspaceFiles,
  WorkspaceSearch,
  WorkspaceProcess,
} from "./types.js";
import { redirectedFiles, watchHost } from "./workspace.test-utils.js";

const hostLaunch = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("Unexpected host process");
  }),
);
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const blocked = {
    spawn: hostLaunch,
    spawnSync: hostLaunch,
    exec: hostLaunch,
    execSync: hostLaunch,
    execFile: hostLaunch,
    execFileSync: hostLaunch,
    fork: hostLaunch,
  };
  return { ...actual, ...blocked, default: { ...actual, ...blocked } };
});

let root: string;
let workdir: string;
let backing: string;
let storage: string;
let files: WorkspaceFiles;
let environment: ToolExecutionEnvironment;
let scheduler: ToolSchedulerInstance;
let check: () => void;
let call: number;

function schedulerWithTools(
  options: ToolSchedulerOptions,
): ToolSchedulerInstance {
  const instance = createToolScheduler(options);
  for (const tool of createBuiltinTools({
    shell: { acceptable: () => "/bin/bash" },
  }))
    instance.register(tool);
  return instance;
}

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
  scheduler = schedulerWithTools({
    bus,
    permissionState: createPermissionState({
      bus,
      initialLevel: "full-access",
    }),
  });
  call = 0;
});

afterEach(async () => {
  try {
    check();
    expect(hostLaunch).not.toHaveBeenCalled();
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

async function imageBytes(): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  return sharp({
    create: { width: 2, height: 2, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
}

it("T4 checks image identity and size on the target and saves only the snapshot on the host", async () => {
  const bytes = await imageBytes();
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

it("T6 streams target matches, file summaries and paths without spawning local ripgrep", async () => {
  const search: WorkspaceSearch = {
    supportsFilter: true,
    grep(input) {
      expect(input.fileOnly).toBe(true);
      expect(input.cwd).toBe(workdir);
      expect(input.target).toBe(
        path.join(workdir, input.onFileEnd ? "only.txt" : "same.txt"),
      );
      const stopReason = input.onFileEnd
        ? input.onFileEnd(input.target, 2, 3)
        : input.onMatch({
            path: input.target,
            text: "target B",
            line: 2,
            matchCount: 1,
            matchStart: 0,
          });
      expect(stopReason).toBe("match-limit");
      return Promise.resolve({
        stopReason,
        processExited: true,
        binaryFileCount: 0,
      });
    },
    glob(input) {
      expect(input.cwd).toBe(workdir);
      expect(input.includeIgnored).toBe(true);
      expect(input.onPath("only.txt")).toBeUndefined();
      const stopReason = input.onPath("same.txt");
      expect(stopReason).toBe("match-limit");
      return Promise.resolve({ stopReason, processExited: true });
    },
  };
  environment = { ...environment, search };
  const grep = await run("grep", {
    path: "same.txt",
    pattern: "target",
    limit: 1,
  });
  expect(grep.output).toContain("same.txt:2: target B");
  const count = await run("grep", {
    path: "only.txt",
    pattern: "target",
    limit: 1,
    output_mode: "count",
  });
  expect(count.output).toContain("only.txt: 2");
  expect(count.metadata?.matchCount).toBe(3);
  const glob = await run("glob", {
    pattern: "*.txt",
    limit: 1,
    include_ignored: true,
  });
  expect(glob.output).toContain("only.txt");
  expect(glob.output).not.toContain("same.txt");
  for (const result of [grep, count, glob])
    expect(result.metadata).toMatchObject({
      count: 1,
      stopReason: "match-limit",
      scanComplete: false,
    });
});

it.each(["grep", "glob"])(
  "T6 reports a missing bundled executable as a %s error, never an empty scan",
  async (tool) => {
    vi.spyOn(ripgrep, "resolveBundledRipgrepPath").mockImplementation(() => {
      throw new Error("missing bundled rg");
    });
    const result = await run(tool, { pattern: "needle" });
    expect(result.status).toBe("error");
    expect(result.error?.message).toContain("missing bundled rg");
  },
);

it.each(["grep", "glob"])(
  "T6 forwards cancellation during a %s stream",
  async (toolName) => {
    const controller = new AbortController();
    const cleanup = vi.fn();
    const stop = (signal: AbortSignal): never => {
      controller.abort(new Error("cancel target search"));
      signal.throwIfAborted();
      throw new Error("Cancellation did not reach the target");
    };
    const search: WorkspaceSearch = {
      supportsFilter: true,
      grep(input) {
        input.onMatch({
          path: "only.txt",
          line: 1,
          text: "target",
          matchCount: 1,
          matchStart: 0,
        });
        return stop(input.signal);
      },
      glob(input) {
        input.onPath("only.txt");
        input.reportCleanup?.("in-progress");
        try {
          return stop(input.signal);
        } finally {
          input.reportCleanup?.("confirmed");
        }
      },
    };
    const tool = scheduler.get(toolName);
    if (!tool) throw new Error("Missing tool");
    await expect(
      tool.execute(
        { pattern: "target" },
        {
          sessionId: "session",
          messageId: "message",
          callId: "call",
          environment: { ...environment, search },
          signal: controller.signal,
          reportCleanup: cleanup,
        },
      ),
    ).rejects.toThrow("cancel target search");
    if (toolName === "glob")
      expect(cleanup.mock.calls).toEqual([["in-progress"], ["confirmed"]]);
  },
);

it.each([
  "stable",
  "changed",
  "retargeted",
  "truncated",
  "failed-before",
  "failed-after",
  "nonzero",
] as const)(
  "T7 Bash observes a %s target read and Edit uses only reliable versions",
  async (scenario) => {
    const pathOnTarget = path.join(backing, "same.txt");
    const target = path.join(workdir, "same.txt");
    const originalStat = files.stat.bind(files);
    const stat = vi.spyOn(files, "stat");
    const retain = vi.fn(() => vi.fn());
    const spawn = vi.fn<WorkspaceProcess["spawn"]>((input) => {
      expect(input.cwd).toBe(workdir);
      expect(input.file).toBe("/bin/bash");
      expect(input.args.at(-1)).toBe("cat same.txt");
      if (scenario === "retargeted")
        vi.spyOn(files, "realpath").mockResolvedValueOnce(
          path.join(workdir, "alias.txt"),
        );
      expect(input.env.OHBABY_WORKDIR).toBe(workdir);
      return {
        observe(events): void {
          events.stdout(new TextEncoder().encode("target "));
          events.stdout(new TextEncoder().encode("B\n"));
          if (scenario === "truncated")
            events.stdout(new Uint8Array(50_000).fill(97));
          const code = scenario === "nonzero" ? 7 : 0;
          events.exit(code, null);
          events.close(code, null);
        },
        stop: vi.fn(),
        closeOutput: vi.fn(),
        probeTree: (): "stopped" => "stopped",
      };
    });
    environment = { ...environment, process: { spawn }, retain };
    if (scenario === "retargeted") {
      // Equal inode and version, but the second resolution names another path.
      await fs.link(pathOnTarget, path.join(backing, "alias.txt"));
    } else if (scenario === "changed") {
      // Boundary checks use noFollow. Change the file at spawn, after admission.
      const launch = spawn.getMockImplementation();
      if (!launch) throw new Error("Missing spawn implementation");
      spawn.mockImplementation((input) => {
        nodeFs.writeFileSync(pathOnTarget, "target B updated while reading");
        return launch(input);
      });
    } else if (scenario.startsWith("failed")) {
      let remaining = scenario === "failed-after" ? 1 : 0;
      stat.mockImplementation(async (value, options) => {
        if (!options?.noFollow && remaining-- === 0)
          throw new Error("stat unavailable");
        return originalStat(value, options);
      });
    }
    const result = await run("bash", {
      command: "cat same.txt",
      auto_background: false,
    });
    expect(result.status, result.error?.message).toBe("success");
    expect(result.executionOutcome).toBe(
      scenario === "nonzero" ? "error" : "success",
    );
    expect(result.output).toContain("target B");
    expect(result.metadata?.observedReadPath).toBe(
      scenario === "stable" ? target : undefined,
    );
    expect(result.metadata?.exitCode).toBe(scenario === "nonzero" ? 7 : 0);
    expect(spawn).toHaveBeenCalledOnce();
    expect(retain).toHaveBeenCalledTimes(2);
    for (const release of retain.mock.results)
      expect(release.value).toHaveBeenCalledOnce();
    await fs.writeFile(pathOnTarget, "target B after command");
    const edit = await run("edit", {
      file_path: "same.txt",
      old_string: "target B",
      new_string: "changed",
    });
    if (scenario === "stable") {
      expect(edit.error?.message).toContain("changed since");
      expect(await fs.readFile(pathOnTarget, "utf8")).toBe(
        "target B after command",
      );
    } else {
      expect(edit.status, edit.error?.message).toBe("success");
      expect(await fs.readFile(pathOnTarget, "utf8")).toBe(
        "changed after command",
      );
    }
  },
);

it.each([
  ["only.txt", "target only"],
  ["same.txt", "target B"],
])(
  "T9 keeps all eight builtins, approval, locks and backups on the selected target for %s",
  async (file_path, original) => {
    vi.stubEnv("OHBABY_HOME", path.join(root, "home"));
    const db = initDatabase({ dbPath: path.join(root, "history.db") });
    try {
      const bus = createBus();
      const sessionManager = createSessionManager({
        bus,
        store: createDatabaseSessionStore({ db }),
        projectResolver: {
          fromDirectory: () => ({ id: "project", rootPath: storage }),
        },
        messageCleaner: { removeMessages: () => Promise.resolve() },
      });
      // The host session owns the backup store. Only the environment names the target.
      await sessionManager.create(storage, { id: "session" });
      const approvals: string[] = [];
      scheduler = schedulerWithTools({
        bus,
        permissionState: createPermissionState({ bus }),
        permission: {
          ask({ toolName }) {
            approvals.push(toolName);
            return "once";
          },
        },
        resolveOwner: ({ sessionId, messageId, callId, runId }) => ({
          sessionId,
          messageId,
          callId,
          runId,
          rootSessionId: sessionId,
          rootRunId: runId,
        }),
        fileHistory: createFileHistoryRecorder({ db, sessionManager }),
      });

      const target = path.join(workdir, file_path);
      const source = path.join(backing, file_path);
      const before = await fs.readFile(source);
      const keys = vi.spyOn(files, "resourcePath");
      const publish = vi.spyOn(files, "writeAtomic");
      const search: WorkspaceSearch = {
        supportsFilter: true,
        async grep(input) {
          expect(input.cwd).toBe(workdir);
          expect(input.target).toBe(target);
          const lines = (await fs.readFile(source, "utf8")).split(/\r?\n/u);
          const index = lines.findIndex((line) => line.includes(input.pattern));
          if (index !== -1)
            input.onMatch({
              path: input.target,
              line: index + 1,
              text: lines[index],
              matchStart: 0,
              matchCount: 1,
            });
          return { binaryFileCount: 0, processExited: true };
        },
        async glob(input) {
          expect(input.cwd).toBe(workdir);
          expect(input.pattern).toBe("*.txt");
          for (const name of await fs.readdir(backing)) {
            if (name.endsWith(".txt")) input.onPath(name);
          }
          return { processExited: true };
        },
      };
      const spawn = vi.fn<WorkspaceProcess["spawn"]>((input) => {
        expect(input.cwd).toBe(workdir);
        expect(input.args.at(-1)).toBe("echo marker");
        return {
          observe(events): void {
            events.stdout(new TextEncoder().encode("target-process\n"));
            events.exit(0, null);
            events.close(0, null);
          },
          stop: vi.fn(),
          closeOutput: vi.fn(),
          probeTree: (): "stopped" => "stopped",
        };
      });
      environment = { ...environment, search, process: { spawn } };

      expect((await run("list", {})).output).toBe("only.txt\nsame.txt");
      expect((await run("read", { file_path })).output).toContain(original);
      const grep = await run("grep", { path: file_path, pattern: original });
      expect(grep.output).toContain(original);
      const glob = await run("glob", { pattern: "*.txt" });
      expect(glob.output).toContain("only.txt");
      expect(glob.output).toContain(file_path);

      keys.mockClear();
      const edit = await run("edit", {
        file_path,
        old_string: original,
        new_string: "edited on target",
      });
      expect(edit.status, edit.error?.message).toBe("success");
      expect(approvals).toEqual([]);
      // Planning, scheduler acquisition and lock coverage must use the target key.
      expect(
        keys.mock.calls.filter(([value]) => value === target).length,
      ).toBeGreaterThanOrEqual(3);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ filePath: target }),
      );
      expect(await fs.readFile(source, "utf8")).toContain("edited on target");
      const [row] = listFileHistory(db, "session", ["run"]);
      expect(row).toMatchObject({ path: target, backupState: "stored" });
      if (!row.beforeHash) throw new Error("Missing backup");
      expect(await readBlob("session", row.beforeHash)).toEqual(before);

      const nested = "new/deep/file.txt";
      const write = await run("write", {
        file_path: nested,
        content: "nested",
      });
      expect(write.status, write.error?.message).toBe("success");
      expect(await fs.readFile(path.join(backing, nested), "utf8")).toBe(
        "nested",
      );
      const image = await imageBytes();
      await fs.writeFile(path.join(backing, "target.png"), image);
      const viewed = await run("view_image", { file_path: "target.png" });
      const snapshot = viewed.media?.[0];
      if (!snapshot) throw new Error("Missing target snapshot");
      expect(snapshot.path.startsWith(storage + path.sep)).toBe(true);
      expect(await fs.readFile(snapshot.path)).toEqual(image);
      const command = {
        command: "echo marker",
        auto_background: false,
      };
      const bash = await run("bash", command);
      expect(bash.output).toContain("target-process");
      expect(bash.metadata?.exitCode).toBe(0);

      publish.mockRejectedValueOnce(new Error("target refused write"));
      const denied = await run("write", { file_path, content: "forbidden" });
      expect(denied.error?.message).toContain("target refused write");
      expect(await fs.readFile(source, "utf8")).toContain("edited on target");
      spawn.mockImplementationOnce(() => {
        throw new Error("target refused launch");
      });
      expect((await run("bash", command)).error?.message).toContain(
        "target refused launch",
      );
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      closeDatabase();
      vi.unstubAllEnvs();
    }
  },
);

it("B1 isolates three copies of one path and B2 preserves a version across environments", async () => {
  const file_path = "same.txt";
  const second = path.join(root, "second");
  await fs.mkdir(second);
  await fs.writeFile(path.join(second, file_path), "target C");
  const first = environment;
  expect((await run("read", { file_path })).output).toContain("target B");
  environment = createTestEnvironment({
    workdir,
    fs: redirectedFiles(workdir, second),
  });
  expect((await run("read", { file_path })).output).toContain("target C");
  expect(
    (
      await run("edit", {
        file_path,
        old_string: "target C",
        new_string: "new C",
      })
    ).status,
  ).toBe("success");
  expect(await fs.readFile(path.join(second, file_path), "utf8")).toBe("new C");
  environment = { ...first, fs: redirectedFiles(workdir, backing) };
  expect(
    (
      await run("edit", {
        file_path,
        old_string: "target B",
        new_string: "new B",
      })
    ).status,
  ).toBe("success");
  const target = path.join(backing, file_path);
  await fs.writeFile(target, "external");
  environment = { ...first };
  expect((await run("write", { file_path, content: "stale" })).status).toBe(
    "error",
  );
  expect(await fs.readFile(target, "utf8")).toBe("external");
});

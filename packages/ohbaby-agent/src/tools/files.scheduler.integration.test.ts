import type { ToolExecutionEnvironment } from "../execution/types.js";
import { createSessionWorkspaces } from "../adapters/ui-runtime/session-workspaces.js";
import { InMemoryShellJobStore } from "../shell-jobs/store.js";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
} from "../services/database/index.js";
import {
  createDatabaseSessionStore,
  readSessionRow,
} from "../services/session/database-store.js";
import {
  planSessionWorkspaceMove,
  commitSessionWorkspaceMove,
} from "../services/session/workspace-move.js";
import { createSessionManager } from "../services/session/manager.js";
import { ShellJobRegistry } from "../shell-jobs/registry.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBus } from "../bus/index.js";
import {
  createToolScheduler,
  type ToolSchedulerInstance,
} from "../core/tool-scheduler/index.js";
import { createHostLocalEnvironment } from "../adapters/ui-runtime/host-local-environment.js";
import {
  createPermissionManager,
  createPermissionState,
  PermissionEvent,
  type PermissionInfo,
} from "../permission/index.js";
import { restoreAccess, type ReviewHook } from "../permission/evaluator.js";
import { createBuiltinTools } from "./index.js";
import { trustedToolAdmission } from "../core/tool-scheduler/tool-admission.js";
import * as fileLocks from "./utils/file-locks.js";
import { ResourceUnavailableError } from "../core/tool-scheduler/resources.js";

function createScheduler(): ToolSchedulerInstance {
  const bus = createBus();
  const scheduler = createToolScheduler({
    bus,
    permissionState: createPermissionState({
      bus,
      initialLevel: "full-access",
    }),
  });
  for (const tool of createBuiltinTools()) {
    scheduler.register(tool);
  }

  return scheduler;
}

describe("file tools scheduler integration", () => {
  let outsideRoot: string;
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-file-scheduler-")),
    );
    outsideRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-file-outside-")),
    );
  });

  async function sessionSelection(): Promise<{
    environment(id: string): Promise<ToolExecutionEnvironment>;
    select(primary?: string, ...additional: string[]): Promise<void>;
  }> {
    initDatabase({ dbPath: path.join(tempRoot, "sessions.db") });
    const db = getDatabase();
    const manager = createSessionManager({
      bus: createBus(),
      store: createDatabaseSessionStore({ db }),
      projectResolver: {
        fromDirectory: (directory) => ({ id: "repo", rootPath: directory }),
      },
      messageCleaner: { removeMessages: () => Promise.resolve() },
    });
    for (const id of ["root", "child", "side", "other"])
      await manager.create(tempRoot, {
        id,
        ...(id === "child" ? { parentId: "root" } : {}),
      });
    db.prepare(
      "UPDATE session SET data=json_set(data, '$.sideChat', json(?)) WHERE id='side'",
    ).run(
      JSON.stringify({
        mainSessionId: "root",
        boundaryMessageId: "b",
        ownerPid: process.pid,
      }),
    );
    const access = createSessionWorkspaces((id) => readSessionRow(db, id));
    return {
      environment: async (id: string): Promise<ToolExecutionEnvironment> => ({
        ...createHostLocalEnvironment(tempRoot),
        workspaces: await access.bind(id),
      }),
      async select(
        workspaceDirectory?: string,
        ...additionalWorkspaceDirectories: string[]
      ): Promise<void> {
        await commitSessionWorkspaceMove(
          planSessionWorkspaceMove(
            "root",
            workspaceDirectory
              ? { workspaceDirectory, additionalWorkspaceDirectories }
              : null,
            db,
          ),
          db,
        );
      },
    };
  }

  afterEach(async () => {
    closeDatabase();
    vi.restoreAllMocks();
    await fs.rm(outsideRoot, { force: true, recursive: true });
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  it
    .skipIf(process.platform === "win32")
    .each(["default", "auto-review"] as const)(
    "checks the actual cp destination under %s",
    async (policyLevel) => {
      const bus = createBus();
      const ask = vi.fn(() => Promise.resolve("reject" as const));
      const review = vi.fn<ReviewHook>(() => Promise.resolve(false));
      const scheduler = createToolScheduler({
        bus,
        policyLevel,
        permission: { ask },
        review,
      });
      for (const tool of createBuiltinTools()) scheduler.register(tool);
      const environment = createHostLocalEnvironment(tempRoot);
      const run = (command: string): ReturnType<typeof scheduler.execute> =>
        scheduler.execute({
          sessionId: "s",
          runId: "run",
          messageId: "m",
          callId: crypto.randomUUID(),
          toolName: "bash",
          params: { command },
          environment,
        });
      const file = path.join(outsideRoot, "src");
      await fs.writeFile(file, "original");
      await fs.writeFile(path.join(tempRoot, "src"), "copy");
      await fs.mkdir(path.join(tempRoot, "dir"));
      await fs.symlink(file, path.join(tempRoot, "dir/src"));
      await fs.mkdir(path.join(tempRoot, "dist"));
      await fs.mkdir(path.join(tempRoot, "out/dist"), { recursive: true });
      for (const command of [
        "cp src dir/",
        "cp src dir",
        `cp -t "${outsideRoot}" src`,
        `cp --target-directory="${outsideRoot}" src`,
        `cp --target-directory "${outsideRoot}" src`,
        "cp --backup=numbered src dst",
        "cp -r dist out/",
      ])
        expect((await run(command)).status, command).toBe("rejected");
      expect(ask).toHaveBeenCalledTimes(policyLevel === "default" ? 7 : 0);
      expect(review).toHaveBeenCalledTimes(
        policyLevel === "auto-review" ? 7 : 0,
      );
      if (policyLevel === "default")
        expect(ask).toHaveBeenLastCalledWith(
          expect.objectContaining({ rememberable: false }),
        );
      else
        for (const [input] of review.mock.calls.slice(0, 5))
          expect(input.summary).toContain("write " + file);
      expect(await fs.readFile(file, "utf8")).toBe("original");
      await fs.mkdir(path.join(tempRoot, "sub"));
      for (const command of ["cp src sub/", "cp -pv -- src sub/"]) {
        expect((await run(command)).status, command).toBe("success");
        expect(await fs.readFile(path.join(tempRoot, "sub/src"), "utf8")).toBe(
          "copy",
        );
      }
    },
  );

  it("T03 T05 shares one exact external write across agents, never the directory, a fork, or a restart", async () => {
    const bus = createBus();
    const target = path.join(outsideRoot, "nested", "more", "file.txt");
    const source = (
      id: string,
    ): { rootSessionId: string; ancestorSessionIds: string[] } =>
      id.startsWith("child")
        ? { rootSessionId: "A", ancestorSessionIds: ["A"] }
        : { rootSessionId: id, ancestorSessionIds: [] };
    const pending: PermissionInfo[] = [];
    let choice: "once" | "always" | "reject" = "reject";
    let serial = 0;
    const backend = () => {
      const manager = createPermissionManager({ bus });
      const scheduler = createToolScheduler({
        bus,
        permissionState: manager.state,
        resolveOwner: (request) => ({
          ...request,
          ...source(request.sessionId),
        }),
        permission: {
          resolveSource: (input) => Promise.resolve(source(input.sessionId)),
          ask: (input) =>
            manager.ask({
              ...input,
              source: source(input.sessionId),
              category: "write",
            }),
        },
      });
      for (const tool of createBuiltinTools()) scheduler.register(tool);
      const unsubscribe = bus.subscribe(PermissionEvent.Updated, ({ info }) => {
        pending.push(info);
        manager.respond(info.sessionId, info.id, { type: choice });
      });
      return {
        manager,
        unsubscribe,
        write: (sessionId: string, file_path = target) =>
          scheduler.execute({
            sessionId,
            environment: createHostLocalEnvironment(tempRoot),
            runId: "run",
            messageId: "m",
            callId: String(++serial),
            toolName: "write",
            params: { file_path, content: sessionId },
          }),
      };
    };
    const f = backend();
    expect((await f.write("child-active")).status).toBe("rejected");
    expect(pending[0].title).not.toContain(target);
    expect(pending[0].metadata.summary).toContain(
      "Local working directory: " + (await fs.realpath(tempRoot)),
    );
    expect(pending[0].metadata.summary).toContain(
      "mkdir " + path.dirname(target),
    );
    await expect(fs.stat(path.dirname(target))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(pending[0].metadata.rememberable).toBe(false);
    choice = "once";
    expect((await f.write("child-grant")).status).toBe("success");
    expect(pending[1].metadata.rememberable).toBe(false);
    choice = "always";
    expect((await f.write("child-grant")).status).toBe("success");
    expect(pending[2].metadata.rememberable).toBe(true);
    const restore = (cwd: string): string =>
      restoreAccess(
        f.manager.state,
        "A",
        target,
        true,
        createHostLocalEnvironment(cwd),
      );
    expect(restore(tempRoot)).toBe("outside");
    expect(restore(path.join(tempRoot, "other"))).toBe("denied");
    choice = "reject";
    f.manager.clearSession("child-grant");
    f.manager.state.setLevel("full-access");
    f.manager.state.setLevel("default");
    for (const agent of ["A", "child-active", "child-new"])
      expect((await f.write(agent)).status).toBe("success");
    expect(await fs.readFile(target, "utf8")).toBe("child-new");
    expect(await fs.readdir(path.dirname(target))).toEqual(["file.txt"]);
    expect(pending).toHaveLength(3);
    expect(f.manager.state.toSnapshot("A").sessionRules).toEqual([]);
    expect(
      (await f.write("A", path.join(path.dirname(target), "sibling.txt")))
        .status,
    ).toBe("rejected");
    for (const id of ["B", "fork"])
      expect((await f.write(id)).status).toBe("rejected");
    f.manager.clearSession("A");
    expect((await f.write("child-new")).status).toBe("rejected");
    choice = "always";
    await f.write("A");
    f.unsubscribe();
    f.manager.dispose();
    choice = "reject";
    const restarted = backend();
    expect((await restarted.write("A")).status).toBe("rejected");
    restarted.unsubscribe();
    restarted.manager.dispose();
  });
  it.each(["default", "auto-review"] as const)(
    "T05 T06 T15 external reads do not grant writes under %s",
    async (policyLevel) => {
      const bus = createBus();
      const state = createPermissionState({ bus });
      const ask = vi.fn(() => Promise.resolve("reject" as const));
      const review = vi.fn(() => Promise.resolve(false));
      const scheduler = createToolScheduler({
        bus,
        permissionState: state,
        policyLevel,
        review,
        permission: { ask },
      });
      for (const tool of createBuiltinTools()) scheduler.register(tool);
      const storage = path.join(tempRoot, "storage");
      await fs.mkdir(storage);
      const environment = {
        ...createHostLocalEnvironment(tempRoot),
        trustedRoots: () => [
          { kind: "workspace" as const, path: tempRoot },
          { kind: "session-storage" as const, path: storage },
        ],
      };
      const file = path.join(outsideRoot, "ordinary.txt"),
        secret = path.join(outsideRoot, ".env"),
        image = path.join(outsideRoot, "icon.png");
      await fs.writeFile(file, "public_marker");
      await fs.writeFile(secret, "private_marker");
      await fs.writeFile(
        image,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
          "base64",
        ),
      );
      const before = environment.trustedRoots();
      let id = 0;
      const call = (toolName: string, params: Record<string, unknown>) =>
        scheduler.execute({
          sessionId: "s",
          runId: "run",
          messageId: "m",
          callId: String(++id),
          toolName,
          params,
          environment,
        });
      for (const [tool, params] of [
        ["read", { file_path: file }],
        ["list", { path: outsideRoot }],
        ["glob", { path: outsideRoot, pattern: "*.txt" }],
        [
          "grep",
          { path: outsideRoot, pattern: "marker", include_ignored: true },
        ],
        ["view_image", { file_path: image }],
      ] as const) {
        const result = await call(tool, params);
        expect(result.status, tool + " " + String(result.error?.message)).toBe(
          "success",
        );
        expect(result.output).not.toContain("private_marker");
        if (tool === "read" || tool === "grep")
          expect(result.output).toContain("public_marker");
      }
      expect(ask).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
      for (const [tool, params] of [
        ["write", { file_path: file, content: "changed" }],
        [
          "edit",
          {
            file_path: file,
            old_string: "public_marker",
            new_string: "changed",
          },
        ],
        ["read", { file_path: secret }],
        ["grep", { path: secret, pattern: "marker" }],
      ] as const)
        expect((await call(tool, params)).status, tool).toBe("rejected");
      expect(ask).toHaveBeenCalledTimes(policyLevel === "default" ? 4 : 0);
      expect(review).toHaveBeenCalledTimes(
        policyLevel === "auto-review" ? 4 : 0,
      );
      expect(environment.trustedRoots()).toEqual(before);
      expect(state.getSessionRules("s")).toEqual([]);
      expect(await fs.readFile(file, "utf8")).toBe("public_marker");
    },
  );
  it.skipIf(process.platform === "win32")(
    "joint 10 keeps a running job observable after removing B while checking new invocations separately",
    async () => {
      const bus = createBus();
      const store = new InMemoryShellJobStore();
      const shellJobRegistry = new ShellJobRegistry({
        store,
        terminationManagesObservation: true,
      });
      const ask = vi
        .fn<() => Promise<"once" | "reject">>(() => Promise.resolve("reject"))
        .mockResolvedValueOnce("once");
      const scheduler = createToolScheduler({ bus, permission: { ask } });
      for (const tool of createBuiltinTools({
        shellJobRegistry,
        shell: { acceptable: () => "/bin/bash" },
      }))
        scheduler.register(tool);
      const selection = await sessionSelection();
      await selection.select(tempRoot, outsideRoot);
      const environment = await selection.environment("root");
      const childEnvironment = await selection.environment("child");
      const script = path.join(outsideRoot, "test.sh");
      await fs.writeFile(
        script,
        "echo ready; while true; do echo tick; sleep 0.1; done",
      );
      let serial = 0;
      const run = (
        toolName: string,
        params: Record<string, unknown>,
        child = false,
      ): ReturnType<ToolSchedulerInstance["execute"]> =>
        scheduler.execute({
          environment: child ? childEnvironment : environment,
          sessionId: child ? "child" : "root",
          isSubagent: child,
          runId: "r",
          messageId: "m",
          callId: String(++serial),
          toolName,
          params,
        });
      try {
        const command = "bash test.sh";
        const started = await run("bash", {
          command,
          cwd: outsideRoot,
          run_in_background: true,
          timeout: 10000,
        });
        expect(started.status, started.error?.message).toBe("success");
        const job_id = started.metadata?.jobId;
        expect(job_id).toBeTruthy();
        expect(ask).toHaveBeenCalledOnce();
        expect(store.get(String(job_id))).toMatchObject({
          workspaceKey: tempRoot,
          cwd: outsideRoot,
        });
        await selection.select(tempRoot);
        expect(environment.workdir).toBe(tempRoot);
        await vi.waitFor(async () => {
          expect(
            (await run("task", { action: "output", job_id })).output,
          ).toContain("tick");
        });
        for (const child of [false, true]) {
          expect((await run("read", { file_path: script }, child)).status).toBe(
            "success",
          );
          expect(
            (
              await run(
                "write",
                { file_path: script, content: "changed" },
                child,
              )
            ).status,
          ).toBe("rejected");
          expect(
            (await run("bash", { command, cwd: outsideRoot }, child)).status,
          ).toBe("rejected");
        }
        expect(ask).toHaveBeenCalledTimes(5);
        expect(await fs.readFile(script, "utf8")).toContain("echo ready");
        const stopped = await run("task", { action: "stop", job_id });
        expect(stopped.metadata).toMatchObject({ status: "cancelled" });
      } finally {
        await shellJobRegistry.dispose();
      }
    },
  );

  it("joint 12 enforces subagent tool availability independently of Full access", async () => {
    const bus = createBus();
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const scheduler = createToolScheduler({
      bus,
      policyLevel: "full-access",
      permission: { ask },
    });
    const execute = vi.fn(() => Promise.resolve({ output: "unexpected" }));
    for (const name of ["agent", "history"])
      scheduler.register({
        name,
        source: "builtin",
        description: name,
        parametersJsonSchema: {},
        execute,
      });
    expect(
      (await scheduler.getAvailableTools({ isSubagent: true })).map(
        (tool) => tool.name,
      ),
    ).toEqual([]);
    for (const toolName of ["agent", "history"]) {
      const result = await scheduler.execute({
        toolName,
        params: {},
        sessionId: "child",
        isSubagent: true,
        messageId: "m",
        runId: "r",
        callId: toolName,
      });
      expect(result.error?.message).toContain("not available");
    }
    expect(ask).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
  it.each(["default", "auto-review"] as const)(
    "joint 5 checks concurrent file operations against the saved selection under %s",
    async (policyLevel) => {
      const ask = vi.fn(() => Promise.resolve("reject" as const));
      const review = vi.fn<ReviewHook>(() => Promise.resolve(false));
      const scheduler = createToolScheduler({
        bus: createBus(),
        permission: { ask },
        policyLevel,
        review,
      });
      for (const tool of createBuiltinTools()) scheduler.register(tool);
      const selection = await sessionSelection();
      await selection.select(tempRoot, outsideRoot);
      const environment = await selection.environment("root");
      const run = (
        toolName: string,
        params: Record<string, unknown>,
      ): ReturnType<typeof scheduler.execute> =>
        scheduler.execute({
          sessionId: "root",
          runId: "r",
          messageId: "m",
          callId: crypto.randomUUID(),
          environment,
          toolName,
          params,
        });
      await Promise.all(
        [tempRoot, outsideRoot].map(async (dir) => {
          const file = path.join(dir, "same.txt");
          const file_path = dir === tempRoot ? "same.txt" : file;
          expect(
            (await run("write", { file_path, content: "before" })).status,
          ).toBe("success");
          expect((await run("read", { file_path })).output).toContain("before");
          expect(
            (
              await run("edit", {
                file_path,
                old_string: "before",
                new_string: path.basename(dir),
              })
            ).status,
          ).toBe("success");
          expect(await fs.readFile(file, "utf8")).toContain(path.basename(dir));
        }),
      );
      expect(ask).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
      expect(environment.workdir).toBe(tempRoot);
      await selection.select(tempRoot);
      const file_path = path.join(outsideRoot, "same.txt");
      expect((await run("read", { file_path })).status).toBe("success");
      expect((await run("write", { file_path, content: "no" })).status).toBe(
        "rejected",
      );
      expect(ask).toHaveBeenCalledTimes(policyLevel === "default" ? 1 : 0);
      expect(review).toHaveBeenCalledTimes(
        policyLevel === "auto-review" ? 1 : 0,
      );
      expect(await fs.readFile(file_path, "utf8")).toContain(
        path.basename(outsideRoot),
      );
    },
  );

  it("S3-1/5/14 shares live root grants with child and side chat, without affecting a sibling session", async () => {
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const scheduler = createToolScheduler({
      bus: createBus(),
      permission: { ask },
    });
    for (const tool of createBuiltinTools()) scheduler.register(tool);
    const nested = path.join(outsideRoot, "nested");
    await fs.mkdir(nested);
    const selection = await sessionSelection();
    let serial = 0;
    const calls = await Promise.all(
      ["root", "child", "side", "other"].map(async (sessionId) => {
        const environment = await selection.environment(sessionId);
        return (
          dir: string,
          toolName = "write",
        ): ReturnType<ToolSchedulerInstance["execute"]> =>
          scheduler.execute({
            environment,
            sessionId,
            runId: "r",
            messageId: "m",
            callId: String(++serial),
            toolName,
            params: {
              file_path: path.join(dir, sessionId + ".txt"),
              ...(toolName === "write" ? { content: String(serial) } : {}),
            },
          });
      }),
    );
    await selection.select(tempRoot, outsideRoot, nested);
    for (const write of calls.slice(0, 3))
      expect((await write(outsideRoot)).status).toBe("success");
    expect((await calls[3](outsideRoot)).status).toBe("rejected");
    await selection.select(tempRoot, nested);
    for (const write of calls.slice(0, 3))
      expect((await write(outsideRoot)).status).toBe("rejected");
    expect((await calls[0](nested)).status).toBe("success");
    await selection.select(tempRoot, outsideRoot);
    expect((await calls[0](nested)).status).toBe("success");
    await fs.writeFile(path.join(tempRoot, "root.txt"), "before");
    await selection.select();
    expect((await calls[0](tempRoot, "read")).output).toContain("before");
    expect((await calls[0](tempRoot)).status).toBe("rejected");
    expect((await calls[3](tempRoot)).status).toBe("success");
  });

  it.each([false, true])(
    "S4 stops a queued write after losing its additional workspace (readded=%s)",
    async (readded) => {
      const bus = createBus();
      let queued!: () => void;
      const waiting = new Promise<void>((resolve) => {
        queued = resolve;
      });
      const ask = vi.fn(() => Promise.resolve("once" as const));
      const permissionState = createPermissionState({
        bus,
        initialLevel: "default",
      });
      permissionState.addSessionRule("root", {
        tool: "write",
        decision: "allow",
        scope: "session",
      });
      const scheduler = createToolScheduler({
        bus,
        permissionState,
        permission: { ask },
        onExecutionFact: (fact) => {
          if (fact.reason === "resource") queued();
        },
      });
      for (const tool of createBuiltinTools()) scheduler.register(tool);
      const selection = await sessionSelection();
      await selection.select(tempRoot, outsideRoot);
      const environment = await selection.environment("root");
      const target = path.join(outsideRoot, "test");
      const request = {
        sessionId: "root",
        runId: "r",
        messageId: "m",
        toolName: "write",
        environment,
        params: { file_path: target, content: "first" },
      };
      const initial = await scheduler.execute({ ...request, callId: "a" });
      expect(initial.status).toBe("success");
      expect(ask).not.toHaveBeenCalled();
      let execution!: ReturnType<typeof scheduler.execute>;
      await fileLocks.withFileLock(target, async () => {
        execution = scheduler.execute({
          ...request,
          callId: "b",
          params: { file_path: target, content: "second" },
        });
        await waiting;
        await selection.select(tempRoot);
        if (readded) await selection.select(tempRoot, outsideRoot);
      });
      expect((await execution).status).toBe("error");
      expect(ask).not.toHaveBeenCalled();
      expect(await fs.readFile(target, "utf8")).toBe("first");
      await expect(fs.stat(path.join(tempRoot, "test"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it.each(["write", "edit"] as const)(
    "cancels a queued %s before entering its protected operation",
    async (toolName) => {
      const bus = createBus();
      let resourceWaiting!: () => void;
      const waiting = new Promise<void>((resolve) => {
        resourceWaiting = resolve;
      });
      const scheduler = createToolScheduler({
        bus,
        permissionState: createPermissionState({
          bus,
          initialLevel: "full-access",
        }),
        onExecutionFact: (fact) => {
          if (fact.owner.callId === "queued_call" && fact.reason === "resource")
            resourceWaiting();
        },
      });
      for (const builtin of createBuiltinTools()) scheduler.register(builtin);
      const environment = createHostLocalEnvironment(tempRoot);
      const filePath = path.join(tempRoot, "queued.txt");
      await fs.writeFile(filePath, "old\n");
      let release!: () => void;
      let entered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holder = fileLocks.withFileLock(filePath, () => {
        entered();
        return gate;
      });
      await enteredPromise;
      const tool = scheduler.get(toolName);
      if (!tool) throw new Error(`Missing tool: ${toolName}`);
      const execute = tool.execute.bind(tool);
      let executionCount = 0;
      vi.spyOn(tool, "execute").mockImplementation((...args) => {
        executionCount++;
        return execute(...args);
      });
      const controller = new AbortController();
      const call = scheduler.execute({
        runId: "queued_run",
        callId: "queued_call",
        environment,
        messageId: "queued_message",
        sessionId: "queued_session",
        toolName,
        signal: controller.signal,
        params:
          toolName === "write"
            ? {
                file_path: filePath,
                content: "new\n",
              }
            : { file_path: filePath, old_string: "old", new_string: "new" },
      });
      let successor: Promise<void> | undefined;
      try {
        await waiting;
        controller.abort();
        expect((await call).status).toBe("cancelled");
        expect(executionCount).toBe(0);
        let successorStarted = false;
        successor = fileLocks.withFileLock(filePath, () => {
          successorStarted = true;
          return Promise.resolve();
        });
        await fileLocks.withFileLock(
          path.join(tempRoot, "independent.txt"),
          () => Promise.resolve(),
        );
        expect(successorStarted).toBe(false);
        await expect(fs.readFile(filePath, "utf8")).resolves.toBe("old\n");
      } finally {
        release();
        await holder;
        await call;
        await successor;
      }
      expect(executionCount).toBe(0);
      await expect(fs.readFile(filePath, "utf8")).resolves.toBe("old\n");
    },
  );

  it.each([
    ["write", "resolve"],
    ["write", "reject"],
    ["edit", "resolve"],
    ["edit", "reject"],
  ] as const)(
    "keeps %s protected after scheduler timeout until rename %s",
    async (toolName, settlement) => {
      let confirmed!: () => void;
      const cleanupConfirmed = new Promise<void>((resolve) => {
        confirmed = resolve;
      });
      let capacityWaiting!: () => void;
      const waitingForCapacity = new Promise<void>((resolve) => {
        capacityWaiting = resolve;
      });
      const startedCalls: string[] = [];
      const bus = createBus();
      const scheduler = createToolScheduler({
        bus,
        config: { concurrency: { maxConcurrency: 1 } },
        permissionState: createPermissionState({
          bus,
          initialLevel: "full-access",
        }),
        onExecutionFact: (fact) => {
          if (fact.phase === "started") startedCalls.push(fact.owner.callId);
          if (
            fact.owner.callId === "capacity_waiter" &&
            fact.reason === "capacity"
          )
            capacityWaiting();
          if (fact.owner.callId === "late_call" && fact.cleanup === "confirmed")
            confirmed();
        },
      });
      for (const tool of createBuiltinTools()) scheduler.register(tool);
      const environment = createHostLocalEnvironment(tempRoot);
      const filePath = path.join(tempRoot, "late.txt");
      await fs.writeFile(filePath, "old\n");
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let releaseIndependent!: () => void;
      const independentGate = new Promise<void>((resolve) => {
        releaseIndependent = resolve;
      });
      let independentEntered!: () => void;
      const independentStarted = new Promise<void>((resolve) => {
        independentEntered = resolve;
      });
      const pending: Promise<unknown>[] = [];
      const rename = fs.rename;
      vi.spyOn(fs, "rename").mockImplementationOnce(async (...args) => {
        entered();
        await gate;
        if (settlement === "reject") throw new Error("late rename failure");
        await rename(...args);
      });
      vi.useFakeTimers();
      const call = scheduler.execute({
        runId: "late_run",
        callId: "late_call",
        environment,
        messageId: "late_message",
        sessionId: "late_session",
        toolName,
        params:
          toolName === "write"
            ? {
                file_path: filePath,
                content: "new\n",
              }
            : { file_path: filePath, old_string: "old", new_string: "new" },
      });
      try {
        await enteredPromise;
        // Timeout ends the logical call; cleanup continues to own the file.
        await vi.advanceTimersByTimeAsync(120_001);
        const result = await call;
        expect(result.status).toBe("error");
        expect(result.error?.message).toContain("timed out");
        await vi.advanceTimersByTimeAsync(1_000);
        let successorStarted = false;
        const successor = fileLocks
          .withFileLock(filePath, async () => {
            successorStarted = true;
            return await fs.readFile(filePath, "utf8");
          })
          .catch((error: unknown) => error);
        expect(await successor).toBeInstanceOf(ResourceUnavailableError);
        expect(successorStarted).toBe(false);
        await expect(fs.readFile(filePath, "utf8")).resolves.toBe("old\n");
        const blockedRead = await scheduler.execute({
          callId: "late_reader",
          messageId: "late_message",
          sessionId: "other_session",
          toolName: "read",
          params: { file_path: filePath },
          environment,
        });
        expect(blockedRead.status).toBe("error");
        expect(blockedRead.error?.message).toContain("unconfirmed");
        const blockedWrite = await scheduler.execute({
          callId: "late_writer",
          messageId: "late_message",
          sessionId: "late_session",
          toolName: "write",
          params: { file_path: filePath, content: "must not execute\n" },
          environment,
        });
        expect(blockedWrite.error?.message).toContain("unconfirmed");
        expect(startedCalls).not.toContain("late_reader");
        expect(startedCalls).not.toContain("late_writer");
        const independentPath = path.join(tempRoot, "independent.txt");
        const run = (
          callId: string,
          name: string,
          params: Record<string, unknown>,
        ): ReturnType<typeof scheduler.execute> =>
          scheduler.execute({
            callId,
            messageId: "late_message",
            sessionId: "late_session",
            toolName: name,
            params,
            environment,
          });
        // Real file tools use the returned single slot while A still owns its file.
        expect(
          (
            await run("independent_write", "write", {
              file_path: independentPath,
              content: "independent\n",
            })
          ).status,
        ).toBe("success");
        const independentRead = await run("independent_read", "read", {
          file_path: independentPath,
        });
        expect(independentRead.status).toBe("success");
        expect(independentRead.output).toContain("independent");
        vi.mocked(fs.rename).mockImplementationOnce(async (...args) => {
          independentEntered();
          await independentGate;
          await rename(...args);
        });
        const independentHolder = run("independent_holder", "write", {
          file_path: independentPath,
          content: "second\n",
        });
        pending.push(independentHolder);
        await independentStarted;
        const capacityWaiter = run("capacity_waiter", "write", {
          file_path: path.join(tempRoot, "third.txt"),
          content: "third\n",
        });
        pending.push(capacityWaiter);
        await waitingForCapacity;
        release();
        await cleanupConfirmed;
        // A's late settlement must not return the slot now owned by B.
        await vi.advanceTimersByTimeAsync(0);
        expect(scheduler.getStatus("capacity_waiter")).toBe("queued");
        expect(startedCalls).not.toContain("capacity_waiter");
        releaseIndependent();
        expect((await independentHolder).status).toBe("success");
        expect((await capacityWaiter).status).toBe("success");
        await expect(
          fileLocks.withFileLock(filePath, () => fs.readFile(filePath, "utf8")),
        ).resolves.toBe(settlement === "resolve" ? "new\n" : "old\n");
        await expect(fs.readdir(tempRoot)).resolves.toEqual([
          "independent.txt",
          "late.txt",
          "third.txt",
        ]);
      } finally {
        release();
        releaseIndependent();
        try {
          await Promise.allSettled(pending);
          await call;
          await cleanupConfirmed;
        } finally {
          vi.useRealTimers();
        }
      }
    },
  );

  it("routes write dry_run and absolute-path writes through ToolScheduler", async () => {
    const scheduler = createScheduler();
    const environment = createHostLocalEnvironment(tempRoot);
    const absolutePath = path.join(tempRoot, "nested", "note.txt");

    const preview = await scheduler.execute({
      runId: "file_test_run",
      callId: "write_preview",
      environment,
      messageId: "message_1",
      params: {
        content: "hello\n",
        dry_run: true,
        file_path: absolutePath,
      },
      sessionId: "session_1",
      toolName: "write",
    });

    expect(preview.status).toBe("success");
    expect(preview.output).toContain("Dry run: no changes written.");
    expect(preview.output).toContain("@@ -0,0 +1,1 @@");
    await expect(fs.access(absolutePath)).rejects.toThrow();

    const write = await scheduler.execute({
      runId: "file_test_run",
      callId: "write_actual",
      environment,
      messageId: "message_1",
      params: {
        content: "hello\n",
        file_path: absolutePath,
      },
      sessionId: "session_1",
      toolName: "write",
    });

    expect(write.status).toBe("success");
    await expect(fs.readFile(absolutePath, "utf8")).resolves.toBe("hello\n");
  });

  it.each([
    { sessionId: "other", contextScopeId: undefined },
    { sessionId: "main", contextScopeId: "child" },
  ])(
    "requires a fresh read after a write from $sessionId / $contextScopeId",
    async (other) => {
      const scheduler = createScheduler();
      const environment = createHostLocalEnvironment(tempRoot);
      const target = path.join(tempRoot, "note.txt");
      const call = (
        toolName: string,
        params: Record<string, unknown>,
        scope: { sessionId: string; contextScopeId?: string } = {
          sessionId: "main",
        },
      ): ReturnType<typeof scheduler.execute> =>
        scheduler.execute({
          callId: crypto.randomUUID(),
          messageId: "message",
          ...scope,
          environment,
          toolName,
          params: { file_path: target, ...params },
        });
      await fs.writeFile(target, "original");
      expect((await call("read", { limit: 1 })).status).toBe("success");
      expect((await call("write", { content: "external" }, other)).status).toBe(
        "success",
      );
      expect(
        (await call("edit", { old_string: "external", new_string: "ours" }))
          .error?.message,
      ).toContain("has changed");
      expect(
        (await call("write", { content: "ours" })).error?.message,
      ).toContain("has changed");
      expect(await fs.readFile(target, "utf8")).toBe("external");
      expect((await call("read", {})).status).toBe("success");
      expect((await call("write", { content: "ours" })).status).toBe("success");
      expect(
        (await call("edit", { old_string: "ours", new_string: "final" }))
          .status,
      ).toBe("success");
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["read", "inside"],
    ["read", "outside"],
    ["bash", "inside"],
    ["bash", "outside"],
  ])(
    "protects changes after %s reads a file %s the workspace",
    async (toolName, location) => {
      const bus = createBus();
      const ask = vi.fn(() => Promise.resolve("once" as const));
      const scheduler = createToolScheduler({ bus, permission: { ask } });
      for (const tool of createBuiltinTools()) scheduler.register(tool);
      const environment = createHostLocalEnvironment(tempRoot);
      const file_path = path.join(
        location === "inside" ? tempRoot : outsideRoot,
        "note.txt",
      );
      const call = (
        toolName: string,
        params: Record<string, unknown>,
      ): ReturnType<typeof scheduler.execute> =>
        scheduler.execute({
          environment,
          runId: "r",
          sessionId: "s",
          messageId: "m",
          callId: crypto.randomUUID(),
          toolName,
          params,
        });
      await fs.writeFile(file_path, "original");
      const read = await call(
        toolName,
        toolName === "read" ? { file_path } : { command: `cat "${file_path}"` },
      );
      expect(read.output).toContain("original");
      expect(ask).not.toHaveBeenCalled();
      await fs.writeFile(file_path, "user change");
      const write = await call("write", { file_path, content: "replacement" });
      expect(write.error?.message).toContain(
        "File has changed since it was last observed",
      );
      expect(await fs.readFile(file_path, "utf8")).toBe("user change");
    },
  );

  it.skipIf(process.platform === "win32")(
    "remembers a successful shell read without requiring a specific reading tool",
    async () => {
      const scheduler = createScheduler();
      const environment = createHostLocalEnvironment(tempRoot);
      const target = path.join(tempRoot, "from-bash.txt");
      await fs.writeFile(target, "title: original\nbody\n");
      const call = (toolName: string, params: Record<string, unknown>) =>
        scheduler.execute({
          environment,
          callId: crypto.randomUUID(),
          messageId: "shell-read",
          sessionId: "main",
          toolName,
          params,
        });
      const read = await call("bash", { command: "head -n 1 from-bash.txt" });
      expect(read.output).toContain("title: original");
      await fs.appendFile(target, "external change\n");
      const edit = () =>
        call("edit", {
          file_path: target,
          old_string: "title: original",
          new_string: "title: revised",
        });
      expect((await edit()).error?.message).toContain("has changed");
      // A filename alone does not refresh the stale version.
      expect(
        (await call("bash", { command: "grep -l title from-bash.txt" })).output,
      ).toContain("from-bash.txt");
      expect((await edit()).error?.message).toContain("has changed");
      expect(
        (await call("bash", { command: "grep -n title from-bash.txt" })).output,
      ).toContain("original");
      expect((await edit()).status).toBe("success");
      expect(await fs.readFile(target, "utf8")).toContain("external change");
    },
  );

  it("surfaces failed file creation through ToolScheduler and cleans temporary files", async () => {
    const scheduler = createScheduler();
    const environment = createHostLocalEnvironment(tempRoot);
    vi.spyOn(fs, "link").mockRejectedValueOnce(new Error("link failed"));

    const result = await scheduler.execute({
      runId: "file_test_run",
      callId: "write_publish_failure",
      environment,
      messageId: "message_1",
      params: {
        content: "hello\n",
        file_path: "note.txt",
      },
      sessionId: "session_1",
      toolName: "write",
    });

    expect(result.status).toBe("error");
    expect(result.error?.message).toContain("link failed");
    await expect(fs.readdir(tempRoot)).resolves.toEqual([]);
  });

  it("plans the same write lock for home shorthand and its absolute path", async () => {
    vi.spyOn(os, "homedir").mockReturnValue(outsideRoot);
    const tool = createScheduler().get("write");
    const plan = tool && trustedToolAdmission(tool)?.plan;
    if (!plan) throw new Error("Missing write resource plan");
    const context = {
      callId: "write",
      messageId: "message",
      sessionId: "session",
      signal: new AbortController().signal,
      environment: createHostLocalEnvironment(tempRoot),
    };
    const absolute = await plan(
      { file_path: path.join(outsideRoot, "new.txt") },
      context,
    );
    expect(await plan({ file_path: "~/new.txt" }, context)).toEqual(absolute);
    expect(await plan({ file_path: "./~/new.txt" }, context)).not.toEqual(
      absolute,
    );
  });

  it.each(["absolute", "home"])(
    "approves external %s paths before file operations",
    async (form) => {
      vi.spyOn(os, "homedir").mockReturnValue(outsideRoot);
      const argument = (target: string) =>
        form === "home" ? "~/" + path.relative(outsideRoot, target) : target;
      const bus = createBus();
      const permissionState = createPermissionState({
        bus,
        initialLevel: "default",
      });
      const permission = createPermissionManager({
        bus,
        generateId: (() => {
          let next = 1;
          return (): string => `permission_${String(next++)}`;
        })(),
        state: permissionState,
      });
      const scheduler = createToolScheduler({
        bus,
        permission: {
          ask: (input) =>
            permission.ask({
              ...input,
              category:
                input.category === "subagent-control"
                  ? "dangerous"
                  : input.category,
              source: {
                rootSessionId: input.sessionId,
                ancestorSessionIds: [],
              },
            }),
        },
        permissionState,
      });
      const permissionUpdates: PermissionInfo[] = [];
      for (const tool of createBuiltinTools()) {
        scheduler.register(tool);
      }
      bus.subscribe(PermissionEvent.Updated, (event) => {
        permissionUpdates.push(event.info);
        permission.respond(event.info.sessionId, event.info.id, {
          type: "once",
        });
      });
      const environment = createHostLocalEnvironment(tempRoot);
      const outsideReadPath = path.join(outsideRoot, "secret.txt");
      const outsideWritePath = path.join(outsideRoot, "written.txt");
      const outsideEditPath = path.join(outsideRoot, "editable.txt");
      await fs.writeFile(outsideReadPath, "secret\n", "utf8");
      await fs.writeFile(outsideEditPath, "old\n", "utf8");

      const list = await scheduler.execute({
        runId: "file_test_run",
        callId: "list_outside",
        environment,
        messageId: "message_1",
        params: { path: argument(outsideRoot) },
        sessionId: "session_1",
        toolName: "list",
      });
      expect(list.status).toBe("success");
      expect(list.output).toContain("secret.txt");
      const read = await scheduler.execute({
        runId: "file_test_run",
        callId: "read_outside",
        environment,
        messageId: "message_1",
        params: { file_path: argument(outsideReadPath) },
        sessionId: "session_1",
        toolName: "read",
      });
      const readForEdit = await scheduler.execute({
        runId: "file_test_run",
        callId: "read_outside_edit_target",
        environment,
        messageId: "message_1",
        params: { file_path: argument(outsideEditPath) },
        sessionId: "session_1",
        toolName: "read",
      });
      const write = await scheduler.execute({
        runId: "file_test_run",
        callId: "write_outside",
        environment,
        messageId: "message_1",
        params: {
          content: "changed\n",
          file_path: argument(outsideWritePath),
        },
        sessionId: "session_1",
        toolName: "write",
      });
      const edit = await scheduler.execute({
        runId: "file_test_run",
        callId: "edit_outside",
        environment,
        messageId: "message_1",
        params: {
          file_path: argument(outsideEditPath),
          new_string: "changed",
          old_string: "old",
        },
        sessionId: "session_1",
        toolName: "edit",
      });

      expect(read.status).toBe("success");
      expect(read.output).toContain("secret");
      expect(readForEdit.status).toBe("success");
      expect(write.status).toBe("success");
      expect(edit.status).toBe("success");
      expect(permissionUpdates.map((info) => info.callId)).toEqual([
        "write_outside",
        "edit_outside",
      ]);
      expect(permissionUpdates.map((info) => info.name)).toEqual([
        "write",
        "edit",
      ]);
      expect(permissionUpdates[0]?.pattern).toContain("write(");
      expect(permissionUpdates[1]?.pattern).toContain("edit(");
      await expect(fs.readFile(outsideReadPath, "utf8")).resolves.toBe(
        "secret\n",
      );
      await expect(fs.readFile(outsideWritePath, "utf8")).resolves.toBe(
        "changed\n",
      );
      await expect(fs.readFile(outsideEditPath, "utf8")).resolves.toBe(
        "changed\n",
      );
    },
  );

  it("allows full-access external absolute writes without approval or saved rules", async () => {
    const bus = createBus();
    const permissionState = createPermissionState({
      bus,
      initialLevel: "full-access",
    });
    const permission = createPermissionManager({
      bus,
      generateId: (() => {
        let next = 1;
        return (): string => `permission_external_auto_${String(next++)}`;
      })(),
      state: permissionState,
    });
    const scheduler = createToolScheduler({
      bus,
      permission: {
        ask: (input) =>
          permission.ask({
            ...input,
            category:
              input.category === "subagent-control"
                ? "dangerous"
                : input.category,
            source: { rootSessionId: input.sessionId, ancestorSessionIds: [] },
          }),
      },
      permissionState,
    });
    const permissionUpdates: PermissionInfo[] = [];
    for (const tool of createBuiltinTools()) {
      scheduler.register(tool);
    }
    bus.subscribe(PermissionEvent.Updated, (event) => {
      permissionUpdates.push(event.info);
      permission.respond(event.info.sessionId, event.info.id, {
        type: permissionUpdates.length === 1 ? "always" : "once",
      });
    });
    const environment = createHostLocalEnvironment(tempRoot);
    const outsideWritePath = path.join(outsideRoot, "auto-external.txt");
    const outsideEditPath = path.join(outsideRoot, "auto-editable.txt");
    await fs.writeFile(outsideEditPath, "old\n", "utf8");

    const internal = await scheduler.execute({
      runId: "file_test_run",
      callId: "write_internal_auto",
      environment,
      messageId: "message_1",
      params: {
        content: "internal\n",
        file_path: "auto-internal.txt",
      },
      sessionId: "session_1",
      toolName: "write",
    });
    const external = await scheduler.execute({
      runId: "file_test_run",
      callId: "write_external_auto",
      environment,
      messageId: "message_1",
      params: {
        content: "external\n",
        file_path: outsideWritePath,
      },
      sessionId: "session_1",
      toolName: "write",
    });
    const readForEdit = await scheduler.execute({
      runId: "file_test_run",
      callId: "read_external_auto_edit",
      environment,
      messageId: "message_1",
      params: { file_path: outsideEditPath },
      sessionId: "session_1",
      toolName: "read",
    });
    const externalEdit = await scheduler.execute({
      runId: "file_test_run",
      callId: "edit_external_auto",
      environment,
      messageId: "message_1",
      params: {
        file_path: outsideEditPath,
        new_string: "new",
        old_string: "old",
      },
      sessionId: "session_1",
      toolName: "edit",
    });

    expect(internal.status).toBe("success");
    expect(external.status).toBe("success");
    expect(readForEdit.status).toBe("success");
    expect(externalEdit.status).toBe("success");
    expect(permissionUpdates).toEqual([]);
    expect(permissionState.getSessionRules("session_1")).toEqual([]);
    await expect(fs.readFile(outsideWritePath, "utf8")).resolves.toBe(
      "external\n",
    );
    await expect(fs.readFile(outsideEditPath, "utf8")).resolves.toBe("new\n");
  });

  it("matches remembered absolute-path permissions against canonical paths", async () => {
    const bus = createBus();
    const permissionState = createPermissionState({ bus });
    const permission = createPermissionManager({
      bus,
      generateId: (() => {
        let next = 1;
        return (): string => `permission_canonical_${String(next++)}`;
      })(),
      state: permissionState,
    });
    const scheduler = createToolScheduler({
      bus,
      permission: {
        ask: (input) =>
          permission.ask({
            ...input,
            category:
              input.category === "subagent-control"
                ? "dangerous"
                : input.category,
            source: { rootSessionId: input.sessionId, ancestorSessionIds: [] },
          }),
      },
      permissionState,
    });
    const permissionUpdates: PermissionInfo[] = [];
    for (const tool of createBuiltinTools()) {
      scheduler.register(tool);
    }
    bus.subscribe(PermissionEvent.Updated, (event) => {
      permissionUpdates.push(event.info);
      permission.respond(event.info.sessionId, event.info.id, {
        type: permissionUpdates.length === 1 ? "always" : "once",
      });
    });
    const environment = createHostLocalEnvironment(tempRoot);
    const safeDir = path.join(outsideRoot, "safe");
    const otherDir = path.join(outsideRoot, "other");
    await fs.mkdir(safeDir);
    await fs.mkdir(otherDir);
    const safePath = path.join(safeDir, "note.txt");
    const siblingViaDotDot = `${safeDir}${path.sep}..${path.sep}other${path.sep}note.txt`;

    const safeWrite = await scheduler.execute({
      runId: "file_test_run",
      callId: "write_safe_absolute",
      environment,
      messageId: "message_1",
      params: {
        content: "safe\n",
        file_path: safePath,
      },
      sessionId: "session_1",
      toolName: "write",
    });
    const siblingWrite = await scheduler.execute({
      runId: "file_test_run",
      callId: "write_sibling_dotdot",
      environment,
      messageId: "message_1",
      params: {
        content: "other\n",
        file_path: siblingViaDotDot,
      },
      sessionId: "session_1",
      toolName: "write",
    });

    expect(safeWrite.status).toBe("success");
    expect(siblingWrite.status).toBe("success");
    expect(permissionUpdates.map((info) => info.callId)).toEqual([
      "write_safe_absolute",
      "write_sibling_dotdot",
    ]);
    expect(permissionUpdates[1]?.pattern).not.toContain("..");
    expect(permissionUpdates[1]?.pattern.replaceAll("\\", "/")).toContain(
      "/other/note.txt",
    );
  });

  it("allows explicit absolute paths through symlinked parents", async () => {
    const bus = createBus();
    const permissionState = createPermissionState({
      bus,
      initialLevel: "full-access",
    });
    const permission = createPermissionManager({
      bus,
      generateId: () => "permission_symlink_absolute",
      state: permissionState,
    });
    const scheduler = createToolScheduler({
      bus,
      permission,
      permissionState,
    });
    for (const tool of createBuiltinTools()) {
      scheduler.register(tool);
    }
    bus.subscribe(PermissionEvent.Updated, (event) => {
      permission.respond(event.info.sessionId, event.info.id, { type: "once" });
    });
    const environment = createHostLocalEnvironment(tempRoot);
    const linkedPath = path.join(tempRoot, "linked-outside");
    await fs.symlink(outsideRoot, linkedPath, "junction");
    const escapedTarget = path.join(linkedPath, "newdir", "note.txt");
    const escapedDirectory = path.join(outsideRoot, "newdir");

    const result = await scheduler.execute({
      runId: "file_test_run",
      callId: "write_symlink_escape",
      environment,
      messageId: "message_1",
      params: {
        content: "escape\n",
        file_path: escapedTarget,
      },
      sessionId: "session_1",
      toolName: "write",
    });

    expect(result.status).toBe("success");
    await expect(fs.access(escapedDirectory)).resolves.toBeUndefined();
    await expect(
      fs.readFile(path.join(escapedDirectory, "note.txt"), "utf8"),
    ).resolves.toBe("escape\n");
  });

  it("asks before default relative symlink escapes and writes the canonical target", async () => {
    const bus = createBus();
    const permissionState = createPermissionState({
      bus,
      initialLevel: "default",
    });
    const permission = createPermissionManager({
      bus,
      generateId: () => "permission_relative_symlink_escape",
      state: permissionState,
    });
    const scheduler = createToolScheduler({
      bus,
      permission: {
        ask: (input) =>
          permission.ask({
            ...input,
            category:
              input.category === "subagent-control"
                ? "dangerous"
                : input.category,
            source: { rootSessionId: input.sessionId, ancestorSessionIds: [] },
          }),
      },
      permissionState,
    });
    const permissionUpdates: PermissionInfo[] = [];
    for (const tool of createBuiltinTools()) {
      scheduler.register(tool);
    }
    bus.subscribe(PermissionEvent.Updated, (event) => {
      permissionUpdates.push(event.info);
      permission.respond(event.info.sessionId, event.info.id, {
        type: "once",
      });
    });
    const environment = createHostLocalEnvironment(tempRoot);
    await fs.symlink(
      outsideRoot,
      path.join(tempRoot, "linked-outside"),
      "junction",
    );

    const result = await scheduler.execute({
      runId: "file_test_run",
      callId: "write_relative_symlink_escape",
      environment,
      messageId: "message_1",
      params: {
        content: "escape\n",
        file_path: path.join("linked-outside", "newdir", "note.txt"),
      },
      sessionId: "session_1",
      toolName: "write",
    });

    expect(result.status).toBe("success");
    expect(permissionUpdates.map((info) => info.callId)).toEqual([
      "write_relative_symlink_escape",
    ]);
    expect(permissionUpdates[0]?.metadata.rememberable).toBe(false);
    expect(permissionUpdates[0]?.name).toBe("write");
    expect(permissionUpdates[0]?.pattern.replaceAll("\\", "/")).toContain(
      "/newdir/note.txt",
    );
    await expect(
      fs.readFile(path.join(outsideRoot, "newdir", "note.txt"), "utf8"),
    ).resolves.toBe("escape\n");
  });

  it("uses content-based edit matching through ToolScheduler and supports edit dry_run", async () => {
    const scheduler = createScheduler();
    const environment = createHostLocalEnvironment(tempRoot);
    const filePath = path.join(tempRoot, "note.txt");
    await fs.writeFile(filePath, "old\nunchanged\n", "utf8");

    const preview = await scheduler.execute({
      runId: "file_test_run",
      callId: "edit_preview",
      environment,
      messageId: "message_1",
      params: {
        dry_run: true,
        file_path: "note.txt",
        new_string: "new",
        old_string: "old",
      },
      sessionId: "session_edit",
      toolName: "edit",
    });

    expect(preview.status).toBe("success");
    expect(preview.output).toContain("Dry run: no changes written.");
    expect(preview.output).toContain("@@ -1,2 +1,2 @@");
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe(
      "old\nunchanged\n",
    );

    const actual = await scheduler.execute({
      runId: "file_test_run",
      callId: "edit_actual",
      environment,
      messageId: "message_1",
      params: {
        file_path: "note.txt",
        new_string: "new",
        old_string: "old",
      },
      sessionId: "session_edit",
      toolName: "edit",
    });

    expect(actual.status).toBe("success");
    expect(actual.metadata?.mtimeMs).toEqual(expect.any(Number));
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe(
      "new\nunchanged\n",
    );

    const consecutive = await scheduler.execute({
      runId: "file_test_run",
      callId: "edit_consecutive",
      environment,
      messageId: "message_1",
      params: {
        file_path: "note.txt",
        new_string: "newer",
        old_string: "new",
      },
      sessionId: "session_edit",
      toolName: "edit",
    });

    expect(consecutive.status).toBe("success");
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe(
      "newer\nunchanged\n",
    );

    await fs.writeFile(filePath, "external\n", "utf8");
    const staleContentEdit = await scheduler.execute({
      runId: "file_test_run",
      callId: "edit_stale_content",
      environment,
      messageId: "message_1",
      params: {
        file_path: "note.txt",
        new_string: "bad",
        old_string: "newer",
      },
      sessionId: "session_edit",
      toolName: "edit",
    });

    expect(staleContentEdit.status).toBe("error");
    expect(staleContentEdit.error?.message).toContain("has changed");
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("external\n");

    expect(
      (
        await scheduler.execute({
          callId: "edit_reread",
          sessionId: "session_edit",
          messageId: "message_1",
          toolName: "read",
          environment,
          params: { file_path: filePath },
        })
      ).status,
    ).toBe("success");
    const contentMatched = await scheduler.execute({
      runId: "file_test_run",
      callId: "edit_current_content",
      environment,
      messageId: "message_1",
      params: {
        file_path: "note.txt",
        new_string: "updated",
        old_string: "external",
      },
      sessionId: "session_edit",
      toolName: "edit",
    });

    expect(contentMatched.status).toBe("success");
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("updated\n");
  });
});

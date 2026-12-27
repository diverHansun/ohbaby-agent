import { createTestEnvironment } from "../../../packages/ohbaby-agent/src/execution/testing.js";
import type { ToolExecutionEnvironment } from "../../../packages/ohbaby-agent/src/execution/types.js";
import { EventEmitter } from "node:events";
import { spawn as nodeSpawn } from "node:child_process";
import type {
  ChildProcess,
  SpawnOptionsWithoutStdio,
} from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBus } from "../../../packages/ohbaby-agent/src/bus/index.js";
import { createToolScheduler } from "../../../packages/ohbaby-agent/src/core/tool-scheduler/index.js";
import {
  createHostLocalEnvironment,
  createHostLocalSandboxManager,
} from "../../../packages/ohbaby-agent/src/adapters/ui-runtime/host-local-environment.js";
import {
  createPermissionManager,
  createPermissionState,
  PermissionEvent,
} from "../../../packages/ohbaby-agent/src/permission/index.js";
import type {
  PermissionAskInput,
  PermissionInfo,
} from "../../../packages/ohbaby-agent/src/permission/index.js";
import { createBashFixture as createBashTool } from "../../../packages/ohbaby-agent/src/execution/process.test-utils.js";
import { type SpawnCommand } from "../../../packages/ohbaby-agent/src/execution/process.test-utils.js";
import { installSystemProxy } from "../../../packages/ohbaby-agent/src/utils/network-proxy/index.js";

class FakeChildProcess extends EventEmitter {
  readonly pid = 123;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
}

let tempRoot: string;
let workspace: string;

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-bash-scheduler-"));
  workspace = path.join(tempRoot, "workspace");
  await fs.mkdir(workspace);
  workspace = await fs.realpath(workspace);
});

afterEach(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

function successfulSpawn(): SpawnCommand {
  return () => {
    const child = new FakeChildProcess();
    queueMicrotask(() => {
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
    });
    return child as unknown as ChildProcess;
  };
}

function createHarness(
  spawn: SpawnCommand = successfulSpawn(),
  externalChoice: "once" | "always" = "once",
) {
  const bus = createBus();
  const permissionState = createPermissionState({ bus });
  const permission = createPermissionManager({ bus, state: permissionState });
  const scheduler = createToolScheduler({
    bus,
    permissionState,
    permission: {
      ask: (input) =>
        permission.ask({
          ...input,
          source: { rootSessionId: input.sessionId, ancestorSessionIds: [] },
        }),
    },
  });
  const permissionUpdates: string[] = [];
  const permissionTypes: string[] = [];
  const prompts: PermissionInfo[] = [];

  scheduler.register(
    createBashTool({
      shell: {
        acceptable: () => "/bin/bash",
        killTree: vi.fn(),
      },
      spawn,
    }),
  );
  bus.subscribe(PermissionEvent.Updated, (event) => {
    prompts.push(event.info);
    permissionUpdates.push(event.info.callId);
    permissionTypes.push(event.info.type);
    permission.respond(event.info.sessionId, event.info.id, {
      type: event.info.type === "external_directory" ? externalChoice : "once",
    });
  });

  return {
    permissionState,
    permissionUpdates,
    permissionTypes,
    prompts,
    scheduler,
  };
}

function request(
  callId: string,
  command: string,
): Parameters<ReturnType<typeof createToolScheduler>["execute"]>[0] {
  return {
    callId,
    runId: "bash_test_run",
    environment: createHostLocalEnvironment(workspace),
    messageId: "message_1",
    params: { command },
    sessionId: "session_1",
    toolName: "bash",
  };
}

describe("bash tool scheduler integration", () => {
  it.skipIf(process.platform === "win32")(
    "executes real commands after approval with macOS wildcard and local proxy bypass rules",
    async () => {
      const installation = await installSystemProxy({
        env: {},
        readSystem: () =>
          Promise.resolve({
            source: "system",
            httpProxy: "http://127.0.0.1:1",
            httpsProxy: "http://127.0.0.1:1",
            bypass: [
              "127.0.0.1",
              "192.168.0.0/16",
              "10.0.0.0/8",
              "172.16.0.0/12",
              "localhost",
              "*.local",
              "*.crashlytics.com",
              "<local>",
            ],
          }),
      });
      try {
        const { permissionUpdates, scheduler } = createHarness(
          (file, args, options) => nodeSpawn(file, [...args], options),
        );
        const result = await scheduler.execute(
          request(
            "bash_system_proxy",
            "echo ok && true && printf approved > approved.txt",
          ),
        );
        expect(permissionUpdates).toEqual(["bash_system_proxy"]);
        expect(result).toMatchObject({
          status: "success",
          metadata: { exitCode: 0 },
        });
        expect(result.output).toContain("ok");
        expect(
          await fs.readFile(path.join(workspace, "approved.txt"), "utf8"),
        ).toBe("approved");
      } finally {
        await installation.dispose();
      }
    },
  );

  it("runs approved bash commands through permission", async () => {
    const child = new FakeChildProcess();
    const spawn = vi.fn<SpawnCommand>(
      (
        _file: string,
        _args: readonly string[],
        _options: SpawnOptionsWithoutStdio,
      ) => {
        queueMicrotask(() => {
          child.stdout.emit("data", "scheduler-ok\n");
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
        return child as unknown as ChildProcess;
      },
    );
    const { permissionUpdates, scheduler } = createHarness(spawn);

    await expect(
      scheduler.execute(request("bash_ok", "touch scheduler-ok")),
    ).resolves.toMatchObject({
      metadata: {
        cwd: workspace,
        exitCode: 0,
        shellKind: "bash",
        truncated: false,
      },
      status: "success",
    });
    expect(permissionUpdates).toEqual([]);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("uses default permission approval for mutating bash in plan mode", async () => {
    const spawn = vi.fn(successfulSpawn());
    const { permissionState, permissionUpdates, scheduler } =
      createHarness(spawn);
    permissionState.setMode("plan");

    await expect(
      scheduler.execute(request("bash_plan", "touch approved")),
    ).resolves.toMatchObject({
      status: "success",
    });
    expect(permissionUpdates).toEqual([]);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("reads an external directory without approval", async () => {
    const spawn = vi.fn(successfulSpawn());
    const { permissionUpdates, permissionTypes, scheduler } =
      createHarness(spawn);

    await expect(
      scheduler.execute(request("bash_escape", "cd .. && pwd")),
    ).resolves.toMatchObject({
      metadata: {
        cdTargets: [await fs.realpath(tempRoot)],
        shellKind: "bash",
      },
      status: "success",
    });
    expect(permissionUpdates).toEqual([]);
    expect(permissionTypes).toEqual([]);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("passes workspace reads through the main and explore schedulers without an approval", async () => {
    const spawn = vi.fn(successfulSpawn());
    const { permissionTypes, scheduler } = createHarness(spawn);
    await fs.mkdir(path.join(workspace, "src"));
    await fs.writeFile(path.join(workspace, "src", "note.txt"), "fixture");
    const commands = [
      "pwd",
      "ls -la src",
      "cat src/note.txt",
      "head -n 10 src/note.txt",
      "tail -n 10 src/note.txt",
      "wc -l src/note.txt",
      "ls -l",
      "cat src/note.txt | wc -l",
      "cd src && ls && cat note.txt",
      "ls src 2>/dev/null",
    ];
    for (const [index, command] of commands.entries()) {
      const result = await scheduler.execute(
        request("read-" + String(index), command),
      );
      expect(result.status).toBe("success");
    }
    const child = await scheduler.execute({
      ...request("explore-read", "cat src/note.txt"),
      sessionId: "child",
      isSubagent: true,
      agentName: "explore",
    });
    expect(child.status).toBe("success");
    expect(permissionTypes).toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(commands.length + 1);
  });

  it.each([
    "git status",
    "git status --porcelain",
    "git log",
    "grep foo a.txt",
    "ls -R",
    "cd sub && git status",
  ])("keeps the ordinary shell prompt for %s", async (command) => {
    await fs.mkdir(path.join(workspace, "sub"));
    const { prompts, scheduler } = createHarness();
    expect((await scheduler.execute(request("ask", command))).status).toBe(
      "success",
    );
    expect(prompts).toMatchObject([{ type: "bash" }]);
  });

  it("reads ordinary external files without any grants", async () => {
    const home = await fs.realpath(tempRoot);
    const directory = path.join(home, ".ordinary");
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "note.txt"), "fixture");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const sandbox = createHostLocalSandboxManager(workspace);
    const lease = await sandbox.prepare("session_1");
    try {
      const spawn = vi.fn(successfulSpawn());
      const { permissionTypes, scheduler } = createHarness(spawn, "always");
      const read = (id: string, command: string) =>
        scheduler.execute({
          ...request(id, command),
          environment: createTestEnvironment(lease),
        });
      expect((await read("first", "ls ~/.ordinary")).status).toBe("success");
      expect(permissionTypes).toEqual([]);
      expect(lease.trustedRoots()).not.toContainEqual(
        expect.objectContaining({ path: directory, kind: "external-approved" }),
      );
      expect((await read("second", "cat ~/.ordinary/note.txt")).status).toBe(
        "success",
      );
      expect(permissionTypes).toEqual([]);
      expect((await read("from-cd", "cd ../.ordinary && ls")).status).toBe(
        "success",
      );
      expect((await read("wc", "wc -l ../.ordinary/note.txt")).status).toBe(
        "success",
      );
      expect(permissionTypes).toEqual([]);
      expect(spawn).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["cat .env", "wc -l .env", "cd sub && cat .env"])(
    "retains the sensitive path prompt for %s",
    async (command) => {
      await fs.writeFile(path.join(workspace, ".env"), "fixture");
      await fs.mkdir(path.join(workspace, "sub"));
      await fs.writeFile(path.join(workspace, "sub", ".env"), "sub fixture");
      const { scheduler, prompts } = createHarness();
      const result = await scheduler.execute({
        ...request("sensitive-path", command),
        isSubagent: true,
        agentName: "explore",
      });
      expect(result.status).toBe("success");
      expect(prompts).toMatchObject([
        { type: "bash", metadata: { rememberable: false } },
      ]);
    },
  );

  it.each(["cat ~/.ssh/id_rsa", "wc -l ~/.ssh/id_rsa", "cd ~/.ssh && ls"])(
    "requires approval for sensitive home access %s",
    async (command) => {
      const spawn = vi.fn(successfulSpawn());
      const { scheduler, permissionTypes } = createHarness(spawn);
      const result = await scheduler.execute(request("deny-home", command));
      expect(result.status).toBe("success");
      expect(permissionTypes).toEqual(["bash"]);
      expect(spawn).toHaveBeenCalledOnce();
    },
  );

  it("combines the external target with Bash and then executes with a rich session environment", async () => {
    const externalFile = path.join(tempRoot, "outside.txt");
    await fs.writeFile(externalFile, "outside\n", "utf8");
    const spawn = vi.fn(successfulSpawn());
    const bus = createBus();
    const permissionState = createPermissionState({ bus });
    const permission = createPermissionManager({ bus, state: permissionState });
    const scheduler = createToolScheduler({
      bus,
      permissionState,
      permission: {
        ask: (input) =>
          permission.ask({
            ...input,
            source: { rootSessionId: input.sessionId, ancestorSessionIds: [] },
          }),
      },
    });
    const permissionUpdates: PermissionInfo[] = [];
    const sandboxManager = createHostLocalSandboxManager(workspace);
    const lease = await sandboxManager.prepare("session_1");

    scheduler.register(
      createBashTool({
        shell: {
          acceptable: () => "/bin/bash",
          killTree: vi.fn(),
        },
        spawn,
      }),
    );
    bus.subscribe(PermissionEvent.Updated, (event) => {
      permissionUpdates.push(event.info);
      permission.respond(event.info.sessionId, event.info.id, { type: "once" });
    });

    try {
      await expect(
        scheduler.execute({
          runId: "bash_test_run",
          callId: "bash_external",
          environment: createTestEnvironment(lease),
          messageId: "message_1",
          params: { command: "chmod 600 ../outside.txt" },
          sessionId: "session_1",
          toolName: "bash",
        }),
      ).resolves.toMatchObject({
        metadata: {
          cwd: workspace,
          shellKind: "bash",
        },
        status: "success",
      });
      expect(permissionUpdates.map((i) => i.type)).toEqual(["bash"]);
      expect(permissionUpdates[0]?.metadata.summary).toContain(
        await fs.realpath(externalFile),
      );
      expect(spawn).toHaveBeenCalledOnce();
    } finally {
      await sandboxManager.dispose();
    }
  });
});

// These policy scenarios describe an explicit POSIX Git executable, even
// when the scheduler is tested on Windows. Only system program identities and
// the process are synthetic; workspace file metadata comes from the real fixture.
function posixGitEnvironment(): ToolExecutionEnvironment {
  const host = createHostLocalEnvironment(workspace);
  const root = "/fixture";
  const hostRoot = path.dirname(workspace);
  const programs = ["git", "cp", "bash", "npm", "pnpm", "ls"].map(
    (name) => "/usr/bin/" + name,
  );
  const contains = (file: string): boolean =>
    file === root || file.startsWith(root + "/");
  const native = (file: string): string =>
    path.join(hostRoot, path.posix.relative(root, file));
  const virtual = (file: string): string =>
    path.posix.join(root, ...path.relative(hostRoot, file).split(path.sep));
  const targetPath = (file: string): Promise<string> =>
    contains(file)
      ? host.fs.targetPath(native(file)).then(virtual)
      : Promise.resolve(file);
  return createTestEnvironment({
    workdir: root + "/workspace",
    fs: {
      ...host.fs,
      id: "fixture-posix-git",
      paths: { platform: "posix", home: "/home/fixture", caseSensitive: true },
      sensitiveLocations: () => ({}),
      targetPath,
      resourcePath: targetPath,
      realpath: (file) =>
        contains(file)
          ? host.fs.realpath(native(file)).then(virtual)
          : Promise.resolve(file),
      stat: (file, options) => {
        if (contains(file)) return host.fs.stat(native(file), options);
        const program = programs.indexOf(file);
        if (program >= 0)
          return Promise.resolve({
            isFile: () => true,
            isDirectory: () => false,
            isSymbolicLink: () => false,
            dev: 1,
            ino: program + 2,
            size: 10,
            mtimeMs: 0,
            version: ["1", String(program + 2), "10", "0", "0"],
          });
        return Promise.reject(
          Object.assign(new Error("Fixture path missing"), { code: "ENOENT" }),
        );
      },
    },
    process: {
      ...host.process,
      shellPath: "/bin/bash",
      executable: (file) => Promise.resolve(programs.includes(file)),
      searchPath: () => Promise.resolve("/usr/bin:/bin"),
    },
  });
}

function joint(
  policyLevel: "auto-review" | "default" | "full-access",
  posixGit = false,
) {
  const review = vi.fn((_input: { summary: string }) => Promise.resolve(false));
  const spawn = vi.fn(successfulSpawn());
  const ask = vi.fn<(input: PermissionAskInput) => Promise<"once" | "reject">>(
    () => Promise.resolve("reject"),
  );
  const bus = createBus();
  const state = createPermissionState({ bus });
  const scheduler = createToolScheduler({
    bus,
    permissionState: state,
    policyLevel,
    review,
    permission: { ask },
  });
  scheduler.register(
    createBashTool({
      shell: { acceptable: () => "/bin/bash", killTree: vi.fn() },
      spawn,
    }),
  );
  let id = 0,
    selected = true,
    url = "https://user:fakepass@example.test/repo?token=fakevalue";
  const environment = posixGit
    ? posixGitEnvironment()
    : createHostLocalEnvironment(workspace);
  const repo = environment.workdir;
  const run = (command: string, signal?: AbortSignal) =>
    scheduler.execute({
      ...request(String(++id), command),
      signal,
      environment: {
        ...environment,
        workspaces: () =>
          selected ? [{ fsId: environment.fs.id, path: repo }] : [],
        process: {
          ...environment.process,
          readGit: ({ args }) =>
            Promise.resolve(
              args[1] === "-z"
                ? []
                : args[0] === "rev-parse"
                  ? [
                      args[1] === "--show-toplevel"
                        ? repo
                        : (posixGit ? path.posix : path).join(
                            repo,
                            ".git",
                            "hooks",
                          ),
                    ]
                  : args[0] === "remote"
                    ? args.at(-1)?.startsWith("https://")
                      ? []
                      : [url]
                    : ["main"],
            ),
        },
      },
    });
  return {
    scheduler,
    run,
    review,
    spawn,
    ask,
    state,
    remove: () => {
      selected = false;
    },
    move: () => {
      url = "https://example.test/other";
    },
  };
}
it
  .skipIf(process.platform === "win32")
  .each(["default", "auto-review", "full-access"] as const)(
  "P07 checks recursive copy scope before launching in %s",
  async (level) => {
    const { run, ask, review, spawn } = joint(level);
    await fs.mkdir(path.join(workspace, "tree"));
    await fs.writeFile(path.join(workspace, "file"), "fixture");
    expect((await run("cp file dst")).status).toBe("success");
    expect((await run("cp -a file dst")).status).toBe("success");
    const direct = level === "full-access";
    for (const command of [
      "cp -r tree dst",
      "cp --archive tree dst",
      "cp -R file tree dst",
    ]) {
      expect((await run(command)).status, command).toBe(
        direct ? "success" : "rejected",
      );
    }
    expect(spawn).toHaveBeenCalledTimes(direct ? 5 : 2);
    expect(ask).toHaveBeenCalledTimes(level === "default" ? 3 : 0);
    for (const [input] of ask.mock.calls)
      expect(input.rememberable).toBe(false);
    expect(review).toHaveBeenCalledTimes(level === "auto-review" ? 3 : 0);
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["default", "auto-review"] as const)(
  "P07 trusts ordinary SSH queries without a PATH probe in %s",
  async (level) => {
    const { scheduler, spawn, ask, review } = joint(level);
    const host = createHostLocalEnvironment(workspace);
    const run = (command: string, search?: string) =>
      scheduler.execute({
        ...request(crypto.randomUUID(), command),
        environment: createTestEnvironment({
          workdir: workspace,
          fs: { ...host.fs, id: "ssh-posix" },
          process: {
            ...host.process,
            shellPath: "/bin/bash",
            searchPath: () => Promise.resolve(search),
            executable: () => Promise.reject(new Error("unverified candidate")),
          },
        }),
      });
    for (const command of ["ls -l", "df -h /"])
      expect((await run(command)).status, command).toBe("success");
    expect(ask).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    expect((await run("ls -l", "")).status).toBe("rejected");
    expect((await run("ls -l", ".:/bin")).status).toBe("rejected");
    expect((await run("ls -l", "/bin")).status).toBe("rejected");
    expect((await run("pnpm test")).status).toBe("rejected");
    expect(spawn).toHaveBeenCalledTimes(2);
  },
);

it.each(["default", "auto-review"] as const)(
  "P07 allows only bare PowerShell identity queries without known overrides in %s",
  async (level) => {
    const { scheduler, spawn, ask, review } = joint(level);
    const host = createHostLocalEnvironment(workspace);
    const shellPath =
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const win = createTestEnvironment({
      workdir: "C:\\project",
      fs: {
        ...host.fs,
        id: "ssh-win",
        paths: { platform: "win32", home: "C:\\account", caseSensitive: false },
        sensitiveLocations: () => ({}),
        targetPath: (file) => Promise.resolve(file),
        stat: vi.fn().mockResolvedValue({
          isFile: () => true,
          isDirectory: () => false,
          version: ["1", "2", "0", "0", "0"],
        }),
      },
    });
    let id = 0;
    const run = (
      command: string,
      path?: string,
      env?: Record<string, string>,
    ): ReturnType<typeof scheduler.execute> =>
      scheduler.execute({
        ...request(String(++id), command),
        environment: {
          ...win,
          process: {
            ...win.process,
            shellPath,
            searchPath: () => Promise.resolve(path),
          },
          commandEnv: { FIXTURE: "kept", ...env },
        },
      });
    for (const [command, search] of [
      ["hostname", undefined],
      ["whoami", undefined],
      [" \twhoami ", "C:\\Windows\\System32"],
    ] as const) {
      const result = await run(command, search);
      expect(result.status, result.error?.message).toBe("success");
      expect(spawn).toHaveBeenLastCalledWith(
        shellPath,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
        expect.objectContaining({ env: { FIXTURE: "kept" } }),
      );
    }
    expect(ask).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    for (const command of [
      "hostname changed",
      "hostname -F file",
      "whoami /all",
      "hostname > report",
      "hostname | whoami",
      "hostname; whoami",
      "hostname\nwhoami",
      "& $name",
      "& hostname",
      "$env:Path = '.'; hostname",
      "Set-Alias hostname other; hostname",
      "function hostname { whoami }; hostname",
      ".\\hostname.exe",
      ".\\whoami.ps1",
      "Get-ChildItem",
    ]) {
      expect((await run(command)).status, command).toBe("rejected");
    }
    for (const path of [
      "C:\\project\\bin;C:\\Windows\\System32",
      ".;C:\\Windows\\System32",
    ]) {
      expect((await run("hostname", path)).status).toBe("rejected");
    }
    for (const key of ["PATH", "Path", "pAtH"]) {
      expect(
        (await run("whoami", undefined, { [key]: "C:\\other" })).status,
      ).toBe("rejected");
    }
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(ask.mock.calls.length + review.mock.calls.length).toBe(id - 3);
  },
);
it("requires approval for both parent and workspace package scripts", async () => {
  const f = joint("default");
  const manifest = JSON.stringify({ scripts: { test: "echo test" } });
  await fs.writeFile(path.join(tempRoot, "package.json"), manifest);
  expect((await f.run("npm test")).status).toBe("rejected");
  expect(f.ask).toHaveBeenCalledOnce();
  expect(f.spawn).not.toHaveBeenCalled();

  await fs.writeFile(path.join(workspace, "package.json"), manifest);
  expect((await f.run("npm test")).status).toBe("rejected");
  expect(f.ask).toHaveBeenCalledTimes(2);
  expect(f.spawn).not.toHaveBeenCalled();

  await fs.mkdir(path.join(workspace, "child"));
  expect((await f.run("npm test && cd child && npm test")).status).toBe(
    "rejected",
  );
  expect(f.ask).toHaveBeenCalledTimes(3);
  expect(f.spawn).not.toHaveBeenCalled();
});

it.each(["default", "auto-review", "full-access"] as const)(
  "T07 T11 known repository commands and first push in %s",
  async (level) => {
    const f = joint(level, true);
    await fs.writeFile(path.join(workspace, "package.json"), "{}");
    await fs.writeFile(path.join(workspace, "build.sh"), "echo build");
    for (const command of [
      "/usr/bin/git add file.txt",
      "/usr/bin/git commit -m first",
      "/usr/bin/git commit -m second",
      "echo ok > report.txt",
      "cp a.txt b.txt",
    ]) {
      const result = await f.run(command);
      expect(result.status, command + " " + String(result.error?.message)).toBe(
        "success",
      );
    }
    expect(f.ask).not.toHaveBeenCalled();
    expect(f.review).not.toHaveBeenCalled();
    const next = await f.run("/usr/bin/git push -u origin feature/docs");
    expect(next.status).toBe(level === "default" ? "rejected" : "success");
    expect(f.ask).toHaveBeenCalledTimes(level === "default" ? 1 : 0);
    expect(f.review).not.toHaveBeenCalled();
    expect(f.spawn).toHaveBeenCalledTimes(level === "default" ? 5 : 6);
    const before = f.spawn.mock.calls.length;
    for (const cmd of [
      "pnpm test",
      "npm run build",
      "bash ./build.sh",
      "./build.sh",
      "ls | ./build.sh",
      "echo sample > build.sh && ./build.sh",
    ]) {
      expect((await f.run(cmd)).status, cmd).toBe(
        level === "full-access" ? "success" : "rejected",
      );
    }
    expect(f.ask).toHaveBeenCalledTimes(level === "default" ? 7 : 0);
    expect(f.review).toHaveBeenCalledTimes(level === "auto-review" ? 6 : 0);
    expect(f.spawn).toHaveBeenCalledTimes(
      before + (level === "full-access" ? 6 : 0),
    );
  },
);
it("T07 T08 T11 rechecks uncovered test without extending report approval", async () => {
  const f = joint("auto-review");
  await fs.writeFile(path.join(workspace, "package.json"), "{}");
  f.review.mockImplementationOnce(() => {
    f.remove();
    return Promise.resolve(true);
  });
  expect((await f.run("pnpm test > ../report.txt")).status).toBe("rejected");
  expect(f.review).toHaveBeenCalledTimes(2);
  expect(f.review.mock.calls[0][0].summary).toContain("execute ");
  expect(f.review.mock.calls[1][0].summary).toContain("execute ");
  expect(f.ask).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});
it("T09 T10 T12 does not fall back on denial, error, cancellation or late approval", async () => {
  const f = joint("auto-review", true);
  for (const command of [
    "/usr/bin/git push --force origin main",
    "/usr/bin/git commit --amend",
    "/usr/bin/git push origin main && cat .env",
    "npm install package",
    "cat .env",
    "echo token=fakevalue > ../file",
  ]) {
    expect((await f.run(command)).status, command).toBe("rejected");
  }
  expect(JSON.stringify(f.review.mock.calls)).not.toMatch(
    /fakepass|fakevalue/u,
  );
  expect(f.review).toHaveBeenCalledTimes(6);
  f.review.mockRejectedValueOnce(new Error("offline"));
  expect((await f.run("cat .env")).status).toBe("error");
  const controller = new AbortController();
  f.review.mockImplementationOnce(() => {
    controller.abort();
    return Promise.resolve(true);
  });
  expect((await f.run("cat .env", controller.signal)).status).toBe("cancelled");
  f.state.addSessionRule("session_1", {
    tool: "bash",
    scope: "session",
    decision: "deny",
  });
  expect((await f.run("pnpm test")).status).toBe("rejected");
  expect(f.review).toHaveBeenCalledTimes(8);
  expect(f.ask).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});
it("T07 rechecks the effective push URL after an approval and never reuses a stale decision", async () => {
  const f = joint("default", true);
  f.ask.mockImplementationOnce(() => {
    f.move();
    return Promise.resolve("once");
  });
  expect((await f.run("/usr/bin/git push origin feature/docs")).status).toBe(
    "rejected",
  );
  expect(f.ask).toHaveBeenCalledTimes(2);
  expect(f.spawn).not.toHaveBeenCalled();
  expect(f.review).not.toHaveBeenCalled();
});

it("T07 T10 asks once per push even with a declared allow and rechecks external scripts", async () => {
  const f = joint("default", true);
  f.state.addSessionRule("session_1", {
    tool: "bash",
    pattern: "*",
    decision: "allow",
    scope: "session",
  });
  f.ask.mockResolvedValueOnce("once");
  expect((await f.run("/usr/bin/git push origin feature/docs")).status).toBe(
    "success",
  );
  expect((await f.run("/usr/bin/git push origin feature/docs")).status).toBe(
    "rejected",
  );
  expect((await f.run("/usr/bin/git push --force origin main")).status).toBe(
    "rejected",
  );
  expect(f.ask).toHaveBeenCalledTimes(3);
  expect(f.spawn).toHaveBeenCalledTimes(1);
  const pathToScript = path.join(tempRoot, "outside.sh");
  await fs.writeFile(pathToScript, "echo fixture");
  await fs.symlink(pathToScript, path.join(workspace, "build.sh"));
  expect((await f.run("bash ./build.sh")).status).toBe("rejected");
  expect(f.ask).toHaveBeenCalledTimes(4);
  expect(f.spawn).toHaveBeenCalledTimes(1);
});
it("T07 T11 a resolved default push needs no reviewer, while a temporary remote does", async () => {
  const f = joint("auto-review", true);
  expect((await f.run("/usr/bin/git push")).status).toBe("success");
  expect(f.review).not.toHaveBeenCalled();
  expect(f.ask).not.toHaveBeenCalled();
  expect(f.spawn).toHaveBeenCalledTimes(1);
  expect(
    (await f.run("/usr/bin/git push https://example.invalid/tmp main")).status,
  ).toBe("rejected");
  expect(f.review).toHaveBeenCalledTimes(1);
  expect(f.spawn).toHaveBeenCalledTimes(1);
});

it
  .skipIf(process.platform === "win32")
  .each(["default", "auto-review"] as const)(
  "S3 resolves parent segments from the physical directory for %s",
  async (level) => {
    const f = joint(level);
    const link = path.join(workspace, "link"),
      parent = path.dirname(workspace);
    await fs.writeFile(path.join(workspace, "task.sh"), "# decoy");
    const summaries = (): string[] =>
      level === "default"
        ? f.ask.mock.calls.map(([input]) => String(input.metadata?.summary))
        : f.review.mock.calls.map(([input]) => input.summary);
    let calls = 0;
    for (const name of ["x", "y"]) {
      const dir = path.join(parent, name);
      await fs.mkdir(path.join(dir, "sub"), { recursive: true });
      await fs.writeFile(path.join(dir, "task.sh"), "# fixture");
      await fs.symlink(path.join(dir, "sub"), link);
      for (const [command, target] of [
        ["./link/../task.sh", "task.sh"],
        ["cd link && pwd > ../report", "report"],
      ]) {
        const result = await f.run(command);
        expect(result.status, command).toBe("rejected");
        expect(summaries()).toHaveLength(++calls);
        expect(summaries().at(-1)).toContain(path.join(dir, target));
        if (level === "default" && target === "task.sh")
          expect(f.ask.mock.calls.at(-1)?.[0].grantKey).toBeUndefined();
        expect(f.spawn).not.toHaveBeenCalled();
      }
      await fs.unlink(link);
    }
    expect((await f.run("ls ../x")).status).toBe("success");
    expect((await f.run("cd ../x && ls")).status).toBe("success");
    expect(summaries()).toHaveLength(4);
    expect(f.spawn).toHaveBeenCalledTimes(2);
  },
);

it.skipIf(process.platform === "win32")(
  "S3 rechecks the physical redirect when a cd link moves during approval",
  async () => {
    const f = joint("auto-review");
    const link = path.join(workspace, "link");
    const targets = ["first", "second"].map((name) =>
      path.join(path.dirname(workspace), name),
    );
    for (const dir of targets)
      await fs.mkdir(path.join(dir, "sub"), { recursive: true });
    await fs.symlink(path.join(targets[0], "sub"), link);
    f.review.mockImplementationOnce(async () => {
      await fs.unlink(link);
      await fs.symlink(path.join(targets[1], "sub"), link);
      return true;
    });
    expect((await f.run("cd link && pwd > ../report")).status).toBe("rejected");
    expect(f.review).toHaveBeenCalledTimes(2);
    for (const [i, dir] of targets.entries())
      expect(f.review.mock.calls[i][0].summary).toContain(
        path.join(dir, "report"),
      );
    expect(f.spawn).not.toHaveBeenCalled();
  },
);

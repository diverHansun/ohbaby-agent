import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createBus } from "../../bus/index.js";
import { admit, decideTool } from "../../permission/evaluator.js";
import { createPermissionState } from "../../permission/state.js";
import { inspectBoundary, recheckBoundary } from "../../sandbox/facts.js";
import { preflightSandboxShellAnalysis } from "../../sandbox/preflight.js";
import { analyzeShellCommand } from "../../shell/analysis/index.js";
import { createTestEnvironment } from "../testing.js";
import { remoteExecution } from "./environment.js";
import { createToolHost } from "./host.test-utils.js";
import { PipeFixture } from "./pipe.test-utils.js";

it.skipIf(process.platform === "win32")(
  "S3 queries only the target Git and invalidates pending approvals when hooks or config change",
  async () => {
    const pipe = await PipeFixture.create();
    for (const key of Object.keys(process.env))
      if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    try {
      const client = await pipe.connect();
      const requests = vi.spyOn(client, "request");
      const store = createPermissionState({ bus: createBus() });
      const local = join(pipe.root, "local"),
        remote = join(pipe.root, "device");
      for (const path of [local, remote])
        execFileSync("/usr/bin/git", ["init", "-q", path]);
      const caps = remoteExecution(client, {
        fsId: "device",
        root: remote,
        // A separate read-only fixture for system program metadata. The Git cwd stays in the temporary repo.
        rootFor: (file) => (file === "/usr/bin/git" ? "/usr/bin" : remote),
      });
      const device = createTestEnvironment({ ...caps, workdir: remote });
      const host = createTestEnvironment({ workdir: local });
      type Policy = (
        level: "default" | "auto-review" | "full-access",
      ) => ReturnType<typeof decideTool>;
      const probe = async (
        command: string,
        environment = device,
      ): Promise<{
        shell: Awaited<ReturnType<typeof preflightSandboxShellAnalysis>>;
        facts: Awaited<ReturnType<typeof inspectBoundary>>;
        policy: Policy;
      }> => {
        const { workdir, process, fs } = environment;
        const shellAnalysis = await analyzeShellCommand(
          command,
          "bash",
          workdir,
        );
        const shell = await preflightSandboxShellAnalysis({
          files: fs,
          workdir,
          shellAnalysis,
          executable: process.executable,
          readGit: process.readGit,
          env: { PATH: "/usr/bin:/bin" },
        });
        const facts = await inspectBoundary(environment, [], shell);
        const policy: Policy = (level) =>
          decideTool(store, admit(store, "s", level), {
            sessionId: "s",
            messageId: "m",
            callId: "c",
            toolName: "bash",
            params: { command },
            environment,
            shellAnalysis,
            facts,
          });
        return { shell, facts, policy };
      };
      const config = join(remote, ".git", "config");
      const base = await readFile(config, "utf8");
      const included = join(remote, ".git", "settings");
      const marker = join(remote, "started");
      const helper = join(remote, "helper");
      await writeFile(helper, "#!/bin/sh\n: > " + marker + "\n", {
        mode: 0o755,
      });
      await writeFile(config, base + "\n[include]\npath = settings\n");
      await writeFile(included, "");
      expect(await device.process.searchPath?.()).toBeTruthy();
      expect(
        (await probe("git status")).policy("default").decision,
      ).toMatchObject({ type: "ask", rememberable: false });
      // Only the executor inherits this helper setting, never the host.
      vi.stubEnv("GIT_EXTERNAL_DIFF", helper);
      const overridden = await pipe.connect();
      vi.stubEnv("GIT_EXTERNAL_DIFF", undefined);
      const other = createTestEnvironment({
        ...remoteExecution(overridden, {
          fsId: "other",
          root: remote,
          rootFor: (file) => (file === "/usr/bin/git" ? "/usr/bin" : remote),
        }),
        workdir: remote,
      });
      expect(
        (await probe("/usr/bin/git diff --stat", other)).policy("default")
          .decision,
      ).toMatchObject({ type: "ask", rememberable: false });
      // Git inspections share the same 32 request slots with file tools.
      const readGit = device.process.readGit;
      if (!readGit) throw new Error("Missing remote Git reader");
      const rootQuery = (): Promise<readonly string[]> =>
        readGit({
          operation: "status",
          cwd: remote,
          program: "/usr/bin/git",
          globals: [],
          args: ["rev-parse", "--show-toplevel"],
          env: {},
        });
      for (const count of [2, 4]) {
        const [repositories, page] = await Promise.all([
          Promise.all(Array.from({ length: count }, rootQuery)),
          device.fs.readPage({
            filePath: config,
            offset: 1,
            limit: 2,
            signal: new AbortController().signal,
          }),
        ]);
        expect(repositories).toEqual(
          Array.from({ length: count }, () => [remote]),
        );
        expect(page.output).toContain("[core]");
      }
      const clean = await probe("/usr/bin/git status");
      for (const cmd of [
        "/usr/bin/git status",
        "/usr/bin/git diff --stat",
        "/usr/bin/git add note",
        "/usr/bin/git commit -m ok",
      ]) {
        const { policy } = await probe(cmd);
        for (const level of ["default", "auto-review", "full-access"] as const)
          expect(policy(level).decision, cmd).toEqual({ type: "allow" });
      }
      await writeFile(included, "[core]\nfsmonitor = " + helper + "\n");
      expect(
        (await probe("/usr/bin/git status", host)).policy("default").decision
          .type,
      ).toBe("allow");
      const external = await probe("/usr/bin/git status");
      expect(
        (await recheckBoundary(device, clean.facts, external.shell)).valid,
      ).toBe(false);
      for (const settings of [
        "[core]\nfsmonitor = " + helper,
        "[diff]\nexternal = " + helper,
        "[broken",
      ]) {
        await writeFile(included, settings);
        const { policy } = await probe(
          settings.startsWith("[diff")
            ? "/usr/bin/git diff --stat"
            : "/usr/bin/git status",
        );
        for (const level of ["default", "auto-review"] as const)
          expect(policy(level).decision).toMatchObject({
            type: "ask",
            rememberable: false,
          });
        expect(policy("full-access").decision.type).toBe("allow");
      }
      await writeFile(included, "[core]\nhooksPath = .checks\n");
      const dir = join(remote, ".checks");
      await mkdir(dir);
      const hook = join(dir, "pre-commit");
      await writeFile(hook, "#!/bin/sh\n: > " + marker + "\n", { mode: 0o755 });
      const first = await probe("/usr/bin/git commit -m ok");
      for (const level of ["default", "auto-review"] as const) {
        expect(first.policy(level).decision.type).toBe("ask");
        expect(first.policy(level).summary).toContain(hook);
        expect(first.policy(level).grantKey).toBeTruthy();
      }
      expect(first.policy("full-access").decision.type).toBe("allow");
      await writeFile(hook, "# updated");
      const second = await probe("/usr/bin/git commit -m ok");
      expect(
        (await recheckBoundary(device, first.facts, second.shell)).valid,
      ).toBe(false);
      expect(second.policy("default").grantKey).toEqual(
        first.policy("default").grantKey,
      );
      await writeFile(included, "[core]\nhooksPath = .other\n");
      expect(
        (await probe("/usr/bin/git commit -m ok")).policy("default").grantKey,
      ).not.toEqual(first.policy("default").grantKey);
      const exec = requests.mock.calls.filter(([op]) => op === "exec");
      expect(exec.length).toBeGreaterThan(5);
      for (const [, input] of exec) {
        expect(input.cwd).toBe(remote);
        expect(["/usr/bin/git", "/usr/bin/printenv", "/bin/test"]).toContain(
          input.file,
        );
        if (input.file === "/usr/bin/git")
          expect(input.args).toEqual(expect.arrayContaining(["--no-pager"]));
        for (const subcommand of ["commit", "diff", "add", "status"])
          expect(input.args).not.toContain(subcommand);
      }
      await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      vi.unstubAllEnvs();
      await pipe.close();
    }
  },
  30000,
);

it.skipIf(process.platform === "win32").each([
  ["GIT_CONFIG_COUNT", "0", "status"],
  ["GIT_TRACE2_EVENT", "0", "status"],
  ["GIT_TRACE_CURL", "0", "push"],
  ["GIT_PROXY_COMMAND", "fixture", "push"],
])(
  "S3 detects %s inherited only by the executor before Git metadata runs",
  async (key, value, operation) => {
    const pipe = await PipeFixture.create();
    try {
      for (const name of Object.keys(process.env))
        if (name.startsWith("GIT_")) vi.stubEnv(name, undefined);
      vi.stubEnv(key, value);
      const client = await pipe.connect();
      vi.unstubAllEnvs();
      const requests = vi.spyOn(client, "request");
      const { process: device } = remoteExecution(client, {
        fsId: "device",
        root: pipe.root,
      });
      await expect(
        device.readGit?.({
          operation,
          program: "/usr/bin/git",
          cwd: pipe.root,
          args: ["rev-parse", "--show-toplevel"],
          globals: [],
          env: {},
        }),
      ).rejects.toThrow("Unverified Git environment");
      expect(
        requests.mock.calls.some(([, input]) => input.file === "/usr/bin/git"),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await pipe.close();
    }
  },
);

it.skipIf(process.platform === "win32").each(["local", "remote"])(
  "S3 remembers a Git hook only for the same target and live grant on %s",
  async (side) => {
    const pipe = await PipeFixture.create();
    for (const key of Object.keys(process.env))
      if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("PATH", "/usr/bin:/bin");
    try {
      const root = join(pipe.root, "repo");
      execFileSync("/usr/bin/git", ["init", "-q", root]);
      const config = join(root, ".git", "config");
      const base = await readFile(config, "utf8");
      for (const name of ["one", "two"]) {
        await mkdir(join(root, name));
        await writeFile(join(root, name, "pre-commit"), "#!/bin/sh\nexit 1\n", {
          mode: 0o755,
        });
      }
      const hooks = (name: string): Promise<void> =>
        writeFile(config, base + "\n[core]\nhooksPath = " + name + "\n");
      await hooks("one");
      const caps =
        side === "remote"
          ? remoteExecution(await pipe.connect(), {
              fsId: "device",
              root,
              rootFor: (file) => (file === "/usr/bin/git" ? "/usr/bin" : root),
            })
          : {};
      const h = createToolHost(root, { list: () => [] });
      const remember = vi.spyOn(h.manager.state, "rememberGrant");
      const launches = vi.fn();
      vi.spyOn(h.registry, "start").mockImplementation(async (input) => {
        await input.beforeSpawn?.();
        launches();
        throw new Error("Intercepted before Git launch");
      });
      let id = 0,
        grant = "initial";
      const run = (): ReturnType<typeof h.scheduler.execute> =>
        h.scheduler.execute({
          ...h.request(String(++id), "bash", {
            command: "/usr/bin/git commit -m fixture",
          }),
          environment: createTestEnvironment({
            ...caps,
            workdir: root,
            directoryGrants: () => [{ path: root, grant }],
          }),
        });
      async function respond(
        name: string,
        type: "always" | "reject",
      ): Promise<void> {
        await expect.poll(() => h.manager.listPending().length).toBe(1);
        const pending = h.manager.listPending()[0];
        expect(pending.metadata.summary).toContain(
          join(root, name, "pre-commit"),
        );
        expect(pending.metadata.rememberable).toBe(true);
        h.manager.respond("host", pending.id, { type });
      }
      const first = run();
      await respond("one", "always");
      await first;
      await run();
      expect(launches).toHaveBeenCalledTimes(2);
      expect(remember).toHaveBeenCalledOnce();
      await hooks("two");
      const moved = run();
      await respond("two", "reject");
      expect((await moved).status).toBe("rejected");
      await hooks("one");
      grant = "readded";
      const revoked = run();
      await respond("one", "reject");
      expect((await revoked).status).toBe("rejected");
      expect(launches).toHaveBeenCalledTimes(2);
      expect(remember).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      await pipe.close();
    }
  },
  20000,
);

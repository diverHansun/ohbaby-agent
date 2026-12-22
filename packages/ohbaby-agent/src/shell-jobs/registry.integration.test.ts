import { realpathSync } from "node:fs";
import { createTestEnvironment } from "../execution/testing.js";
import { createTaskTool } from "../tools/task.js";
import { InMemoryShellJobStore, type ShellJobRecord } from "./store.js";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readProcessIdentity } from "../shell/process-identity.js";
import { spawnLocalProcess } from "../execution/local-process.js";
import type { ProcessHandle } from "../execution/types.js";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type {
  ToolExecutionContext,
  ToolExecutionEnvironment,
} from "../core/tool-scheduler/index.js";
import { resolveAcceptableShell } from "../shell/index.js";
import { createBashFixture as createBashTool } from "../execution/process.test-utils.js";
import { ShellJobRegistry } from "./registry.js";

// Match nodeCommand's dialect independently of the developer's SHELL setting.
const fixtureShell = {
  acceptable: (): string =>
    process.platform === "win32"
      ? resolveAcceptableShell({ env: { SHELL: "powershell.exe" } })
      : "/bin/sh",
};

function createContext(directory: string): ToolExecutionContext {
  const workdir = realpathSync(directory);
  const commandContext = { cwd: workdir, env: {}, kind: "host-local" as const };
  const environment: ToolExecutionEnvironment = createTestEnvironment({
    workdir,
    resolvePath: (inputPath) => path.resolve(workdir, inputPath),
    resolvePathForExisting: (inputPath) =>
      Promise.resolve(path.resolve(workdir, inputPath)),
    resolvePathForWrite: (inputPath) =>
      Promise.resolve(path.resolve(workdir, inputPath)),
    resolveCommandContext: () => commandContext,
  });
  return {
    callId: "call_1",
    environment,
    messageId: "message_1",
    sessionId: "session_1",
    signal: new AbortController().signal,
  };
}

function spawnNode(args: string[], cwd: string): ProcessHandle {
  return spawnLocalProcess({
    file: process.execPath,
    args,
    cwd,
    env: process.env,
  });
}

function nodeCommand(script: string, ...args: string[]): string {
  const quote = (value: string): string =>
    process.platform === "win32"
      ? `'${value.replaceAll("'", "''")}'`
      : `'${value.replaceAll("'", "'\\''")}'`;
  return `${process.platform === "win32" ? "&" : "exec"} ${[process.execPath, script, ...args].map(quote).join(" ")}`;
}

async function writeNodeCommand(
  workdir: string,
  source: string,
): Promise<string> {
  const script = path.join(workdir, `${randomUUID()}.mjs`);
  await writeFile(script, source);
  return nodeCommand(script);
}

async function writeParentWithChild(workdir: string): Promise<string> {
  await writeFile(
    path.join(workdir, "child.mjs"),
    `
import fs from 'node:fs';
if (process.argv[2] === 'inherit') {
  process.on('SIGTERM', () => fs.writeSync(2, 'child-final-output'));
}
fs.writeFileSync('child.pid', String(process.pid));
setTimeout(() => process.exit(2), 10000);
`,
  );
  const parent = path.join(workdir, "parent.mjs");
  await writeFile(
    parent,
    `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const stdio = process.argv[2];
// Windows needs detached for the child to outlive Node; POSIX must keep the group.
const child = spawn(process.execPath, ['child.mjs', stdio], {
  stdio, windowsHide: true, detached: process.platform === 'win32',
});
child.unref();
// Wait until the child has installed its signal handler before exiting.
const ready = setInterval(() => {
  if (!fs.existsSync('child.pid')) return;
  clearInterval(ready);
  console.log('parent-exiting');
  process.exitCode = stdio === 'inherit' ? 7 : 0;
}, 10);
`,
  );
  return parent;
}

async function expectChildGone(workdir: string): Promise<void> {
  const pid = Number(await readFile(path.join(workdir, "child.pid"), "utf8"));
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow();
}

describe("shell job real-process integration", () => {
  it.runIf(process.platform === "darwin" || process.platform === "linux")(
    "T8 persists the real local process group and birth tokens",
    async () => {
      const store = new InMemoryShellJobStore();
      const registry = new ShellJobRegistry({
        store,
        readProcessIdentity,
        terminationManagesObservation: true,
      });
      try {
        const job = await registry.start({
          sessionId: "session",
          background: true,
          timeoutMs: 10000,
          spawn: (): ProcessHandle =>
            spawnNode(["-e", "setTimeout(() => {}, 30000)"], os.tmpdir()),
        });
        const record = store.get(job.jobId);
        expect(record?.pid).toBeGreaterThan(0);
        expect(record?.pgid).toBe(record?.pid);
        expect(record?.processStartToken).toBeTruthy();
        expect(record?.ownerStartToken).toBeTruthy();
      } finally {
        await registry.dispose();
      }
    },
  );

  it("T8 releases a local failed spawn when Node reports ENOENT without a pid", async () => {
    const store = new InMemoryShellJobStore();
    const registry = new ShellJobRegistry({ store });
    const release = vi.fn();
    try {
      const job = await registry.start({
        sessionId: "session",
        timeoutMs: 10000,
        release,
        spawn: (): ProcessHandle =>
          spawnLocalProcess({
            file: path.join(os.tmpdir(), randomUUID()),
            args: [],
            cwd: os.tmpdir(),
            env: process.env,
          }),
      });
      const result = await registry.waitForTerminal(job.jobId, "session");
      expect(result.status).toBe("failed");
      expect(result.metadata.error).toContain("ENOENT");
    } finally {
      await registry.dispose();
    }
    expect(release).toHaveBeenCalledOnce();
  });

  it("returns the original Bash job on promotion and keeps its hard deadline after Stop", async () => {
    const workdir = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "ohbaby-shell-promote-")),
    );
    const store = new InMemoryShellJobStore();
    const registry = new ShellJobRegistry({ store });
    const controller = new AbortController();
    const context = { ...createContext(workdir), signal: controller.signal };
    const bash = createBashTool({ registry, shell: fixtureShell });
    const script = path.join(workdir, "controlled.mjs");
    const states: ShellJobRecord[] = [];
    const unsubscribe = store.subscribe((row) => {
      states.push(row);
    });
    try {
      await writeFile(
        script,
        `import fs from 'node:fs';
fs.appendFileSync('launches', process.pid + '\\n');
process.stdout.write('x'.repeat(65536) + 'before-promotion\\n');
const timer = setInterval(() => {
  if (!fs.existsSync('continue')) return;
  clearInterval(timer);
  console.log('after-promotion');
  setTimeout(() => console.log('past-original-deadline'), 1200);
}, 10);
setTimeout(() => process.exit(0), 2300);
`,
      );
      const receipt = await bash.execute(
        {
          command: nodeCommand(script),
          wait_ms: 800,
          timeout: 1600,
        },
        context,
      );
      const foreground = states.find(
        (row) => row.mode === "foreground" && row.status === "running",
      );
      if (!foreground) throw new Error("Missing foreground job");
      if (foreground.startedAt === null)
        throw new Error("Missing foreground job");
      const jobId = foreground.jobId;
      expect(receipt.metadata).toMatchObject({
        jobId,
        mode: "background",
        status: "running",
        pid: foreground.pid,
        startedAt: foreground.startedAt,
        deadline: foreground.startedAt + 1600,
      });
      expect(store.get(jobId)?.outputTail).toContain("before-promotion");
      const launches = (await readFile(path.join(workdir, "launches"), "utf8"))
        .trim()
        .split("\n");
      expect(launches).toHaveLength(1);
      expect(() => process.kill(Number(launches[0]), 0)).not.toThrow();
      if (process.platform !== "win32")
        expect(Number(launches[0])).toBe(foreground.pid);

      controller.abort();
      expect(registry.get(jobId, context.sessionId).status).toBe("running");
      await writeFile(path.join(workdir, "continue"), "");
      const result = await createTaskTool(registry).execute(
        { action: "output", block: true, job_id: jobId, wait_ms: 3500 },
        createContext(workdir),
      );
      expect(result.metadata).toMatchObject({ jobId, status: "timed_out" });
      expect(result.output).toContain("before-promotion");
      expect(result.output).toContain("after-promotion");
      expect(result.output).not.toContain("past-original-deadline");
      await vi.waitFor(() => {
        expect(store.get(jobId)).toMatchObject({
          mode: "background",
          status: "timed_out",
          noticeState: "pending",
        });
      });
      expect(store.listByOwner(context.sessionId, null)).toHaveLength(1);
    } finally {
      unsubscribe();
      await registry
        .dispose()
        .finally(() => rm(workdir, { force: true, recursive: true }));
    }
  });

  it("lets one foreground command take the last background slot without stopping the other background jobs", async () => {
    const workdir = await mkdtemp(
      path.join(os.tmpdir(), "ohbaby-promote-quota-"),
    );
    const store = new InMemoryShellJobStore();
    const registry = new ShellJobRegistry({
      store,
      backgroundLimit: (): Promise<number> => Promise.resolve(2),
    });
    const bash = createBashTool({ registry, shell: fixtureShell });
    const context = createContext(workdir);
    try {
      const old = await bash.execute(
        {
          command: await writeNodeCommand(
            workdir,
            "setTimeout(() => {}, 15000);",
          ),
          run_in_background: true,
        },
        context,
      );
      const foreground = await Promise.all(
        ["left", "right"].map((id) =>
          registry.start({
            sessionId: context.sessionId,
            timeoutMs: 15000,
            owner: {
              sessionId: context.sessionId,
              runId: "run",
              rootRunId: "root",
              executionId: id,
              callId: id,
              messageId: id,
            },
            spawn: () =>
              spawnNode(
                [
                  "-e",
                  "console.log(process.argv[1]); setTimeout(() => {}, 15000);",
                  id,
                ],
                workdir,
              ),
          }),
        ),
      );
      await vi.waitFor(() => {
        for (const job of foreground)
          expect(registry.get(job.jobId, context.sessionId).output).toContain(
            String(store.get(job.jobId)?.callId),
          );
      });
      const results = await Promise.all(
        foreground.map(
          async (job) =>
            (
              await registry.waitForForeground(job.jobId, context.sessionId, {
                waitMs: 1,
                signal: context.signal,
                onBackground: () => undefined,
              })
            ).snapshot,
        ),
      );
      expect(results.map((result) => result.metadata)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ mode: "background", status: "running" }),
          expect.objectContaining({
            mode: "foreground",
            status: "cancelled",
            stopReason: "capacity-limit",
          }),
        ]),
      );
      const rows = store.listByOwner(context.sessionId, null);
      expect(rows).toHaveLength(3);
      const refused = rows.find((row) => row.mode === "foreground");
      if (!refused) throw new Error("Missing refused job");
      const refusedResult = results.find(
        (result) => result.metadata.jobId === refused.jobId,
      );
      expect(refusedResult?.output).toContain(String(refused.callId));
      await vi.waitFor(() => {
        expect(store.get(refused.jobId)).toMatchObject({
          cleanup: "confirmed",
          noticeState: "suppressed",
        });
      });
      await expect(
        store.allocateNoticeBatch({
          sessionId: context.sessionId,
          contextScopeId: null,
        }),
      ).resolves.toBeNull();

      const running = store
        .listByOwner(context.sessionId, null)
        .filter((row) => row.status === "running");
      expect(running).toHaveLength(2);
      expect(running.map((row) => row.jobId)).toContain(old.metadata?.jobId);
      for (const row of running) {
        expect(row.mode).toBe("background");
        expect(() => process.kill(Number(row.pid), 0)).not.toThrow();
      }
    } finally {
      await registry
        .dispose()
        .finally(() => rm(workdir, { force: true, recursive: true }));
    }
  });

  it("cleans up a redirected child after a successful exit and frees the background slot", async () => {
    const workdir = await mkdtemp(
      path.join(os.tmpdir(), "ohbaby-shell-descendant-"),
    );
    const store = new InMemoryShellJobStore();
    const registry = new ShellJobRegistry({
      store,
      backgroundLimit: (): Promise<number> => Promise.resolve(1),
    });
    const bash = createBashTool({ registry, shell: fixtureShell });
    const context = createContext(workdir);
    let firstNotice: ShellJobRecord | undefined;
    const unsubscribe = store.subscribe((row) => {
      if (row.noticeState === "pending") firstNotice ??= row;
    });
    try {
      const script = await writeParentWithChild(workdir);
      const first = await registry.start({
        sessionId: context.sessionId,
        background: true,
        timeoutMs: 10000,
        spawn: () => spawnNode([script, "ignore"], workdir),
      });
      const exitCommand = await writeNodeCommand(workdir, "process.exit(0);");
      const id = first.jobId;
      await vi.waitFor(
        () => {
          expect(store.get(id)).toMatchObject({
            status: "completed",
            exitCode: 0,
            stopReason: null,
            cleanup: "confirmed",
            outputComplete: true,
            noticeState: "pending",
          });
          expect(store.get(id)?.settledAt).toBeTypeOf("number");
        },
        { timeout: 4000 },
      );
      expect(firstNotice).toMatchObject({
        cleanup: "confirmed",
        terminatedChildren: true,
      });
      await expectChildGone(workdir);
      const second = await bash.execute(
        { command: exitCommand, run_in_background: true },
        context,
      );
      expect(second.metadata?.jobId).toBeTruthy();
    } finally {
      unsubscribe();
      await registry
        .dispose()
        .finally(() => rm(workdir, { force: true, recursive: true }));
    }
  });

  it.runIf(process.platform !== "win32")(
    "keeps the exit code and final output when a child holds the pipes and ignores TERM, without stopping a sibling",
    async () => {
      const workdir = await mkdtemp(
        path.join(os.tmpdir(), "ohbaby-shell-pipes-"),
      );
      const registry = new ShellJobRegistry({
        terminationManagesObservation: true,
      });
      const context = createContext(workdir);
      const bash = createBashTool({ registry, shell: fixtureShell });
      try {
        const sibling = await registry.start({
          sessionId: context.sessionId,
          background: true,
          timeoutMs: 10000,
          spawn: () =>
            spawnNode(["-e", "setTimeout(() => {}, 15000)"], workdir),
        });
        const command = nodeCommand(
          await writeParentWithChild(workdir),
          "inherit",
        );
        const result = await bash.execute(
          { command, auto_background: false, timeout: 4000 },
          context,
        );
        expect(result.metadata).toMatchObject({
          status: "failed",
          exitCode: 7,
          stopReason: null,
          terminatedChildren: true,
          cleanup: "confirmed",
          outputComplete: false,
        });
        expect(result.output).toContain("parent-exiting");
        expect(result.output).toContain("child-final-output");
        expect(result.output).toContain("child processes");
        await expectChildGone(workdir);
        expect(registry.get(sibling.jobId, context.sessionId).status).toBe(
          "running",
        );
        expect(() =>
          process.kill(Number(sibling.metadata.pid), 0),
        ).not.toThrow();
      } finally {
        await registry
          .dispose()
          .finally(() => rm(workdir, { force: true, recursive: true }));
      }
    },
  );

  it.each([false, true])(
    "persists real stdout and stderr beyond capture (background=%s)",
    async (background) => {
      const workdir = await realpath(
        await mkdtemp(path.join(os.tmpdir(), "ohbaby-shell-full-output-")),
      );
      const storage = path.join(workdir, "owner");
      await mkdir(storage);
      const registry = new ShellJobRegistry();
      const bash = createBashTool({ registry, shell: fixtureShell });
      const script = path.join(workdir, "large-output.mjs");
      await writeFile(
        script,
        `function write(stream, text) {
  return new Promise((resolve, reject) => {
    stream.write(text, (error) => error ? reject(error) : resolve());
  });
}
await Promise.all([
  write(process.stdout, 'A'.repeat(524288) + 'stdout-end'),
  write(process.stderr, 'B'.repeat(524288) + 'stderr-end'),
]);
`,
      );
      const base = createContext(workdir);
      if (!base.environment) throw new Error("Missing fixture environment");
      const context = {
        ...base,
        sessionId: "child-session",
        environment: {
          ...base.environment,
          trustedRoots: (): ReturnType<
            NonNullable<ToolExecutionEnvironment["trustedRoots"]>
          > => [{ kind: "session-storage", path: storage }],
        },
      };
      try {
        const started = await bash.execute(
          {
            command: nodeCommand(script),
            run_in_background: background,
            timeout: 5000,
          },
          context,
        );
        const result = background
          ? await createTaskTool(registry).execute(
              {
                action: "output",
                job_id: started.metadata?.jobId,
                block: true,
                wait_ms: 5000,
              },
              context,
            )
          : started;
        expect(result.metadata).toMatchObject({
          status: "completed",
          exitCode: 0,
          truncated: true,
          outputFile: { status: "full" },
        });
        const file = (result.metadata?.outputFile as { path: string }).path;
        expect(file).toBe(
          path.join(
            storage,
            "tool-results",
            `${String(result.metadata?.jobId)}.log`,
          ),
        );
        const bytes = await readFile(file);
        expect(bytes.length).toBe(1_048_596);
        expect(bytes.filter((byte) => byte === 65).length).toBe(524288);
        expect(bytes.filter((byte) => byte === 66).length).toBe(524288);
        expect(bytes.toString("utf8")).toContain("stdout-end");
        expect(bytes.toString("utf8")).toContain("stderr-end");
        await registry.dispose();
        expect(await readFile(file)).toEqual(bytes);
      } finally {
        await registry.dispose();
        await rm(workdir, { force: true, recursive: true });
      }
    },
  );
  it("runs a background command and reads its terminal output", async () => {
    const workdir = await mkdtemp(path.join(os.tmpdir(), "ohbaby-shell-"));
    const registry = new ShellJobRegistry();
    const bash = createBashTool({ registry, shell: fixtureShell });
    const output = createTaskTool(registry);
    try {
      const context = createContext(workdir);
      const started = await bash.execute(
        {
          command: await writeNodeCommand(
            workdir,
            "console.log('background-ready');",
          ),
          run_in_background: true,
          timeout: 1_000,
        },
        context,
      );
      const result = await output.execute(
        {
          action: "output",
          block: true,
          job_id: started.metadata?.jobId,
          wait_ms: 1_000,
        },
        context,
      );

      expect(result.output).toContain("background-ready");
      expect(result.metadata).toMatchObject({ status: "completed" });
    } finally {
      await registry.dispose();
      await rm(workdir, { force: true, recursive: true });
    }
  });

  it("automatically times out a real background process", async () => {
    const workdir = await mkdtemp(path.join(os.tmpdir(), "ohbaby-shell-"));
    const registry = new ShellJobRegistry();
    const bash = createBashTool({ registry, shell: fixtureShell });
    const output = createTaskTool(registry);
    try {
      const context = createContext(workdir);
      const started = await bash.execute(
        {
          command: await writeNodeCommand(
            workdir,
            "setTimeout(() => {}, 2000);",
          ),
          run_in_background: true,
          timeout: 50,
        },
        context,
      );
      const result = await output.execute(
        {
          action: "output",
          block: true,
          job_id: started.metadata?.jobId,
          wait_ms: 1_000,
        },
        context,
      );

      expect(result.metadata).toMatchObject({ status: "timed_out" });
      expect(result.metadata).toHaveProperty("exitCode");
      expect(result.metadata).toHaveProperty("signal");
    } finally {
      await registry.dispose();
      await rm(workdir, { force: true, recursive: true });
    }
  });

  it("cancels a real background process through task", async () => {
    const workdir = await mkdtemp(path.join(os.tmpdir(), "ohbaby-shell-"));
    const registry = new ShellJobRegistry();
    const bash = createBashTool({ registry, shell: fixtureShell });
    const kill = createTaskTool(registry);
    try {
      const context = createContext(workdir);
      const started = await bash.execute(
        {
          command: await writeNodeCommand(
            workdir,
            "setTimeout(() => {}, 2000);",
          ),
          run_in_background: true,
          timeout: 1_000,
        },
        context,
      );
      const result = await kill.execute(
        { action: "stop", job_id: started.metadata?.jobId },
        context,
      );

      expect(result.metadata).toMatchObject({
        taskAction: "stop",
        stopResult: "requested",
        status: "cancelled",
        stopReason: "model",
      });
    } finally {
      await registry.dispose();
      await rm(workdir, { force: true, recursive: true });
    }
  });

  it("cleans up a promoted command when its subagent scope closes", async () => {
    const workdir = await mkdtemp(path.join(os.tmpdir(), "ohbaby-shell-root-"));
    const registry = new ShellJobRegistry();
    const bash = createBashTool({ registry, shell: fixtureShell });
    const output = createTaskTool(registry);
    const scopedContext = (id: string): ToolExecutionContext => ({
      ...createContext(workdir),
      callId: `call-${id}`,
      messageId: `message-${id}`,
      contextScopeId: `scope-${id}`,
      owner: {
        sessionId: "session_1",
        runId: `child-run-${id}`,
        rootRunId: `root-${id}`,
        executionId: `execution-${id}`,
        contextScopeId: `scope-${id}`,
        callId: `call-${id}`,
        messageId: `message-${id}`,
      },
    });
    try {
      const script = path.join(workdir, "controlled-job.mjs");
      await writeFile(
        script,
        `import fs from 'node:fs';
const id = process.argv[2];
fs.writeFileSync(id + '.pid', String(process.pid));
const deadline = setTimeout(() => process.exit(2), 15000);
const timer = setInterval(() => {
  if (!fs.existsSync(id + '.release')) return;
  clearInterval(timer);
  clearTimeout(deadline);
  fs.writeFileSync(id + '.completed', 'once');
  console.log(id + '-completed');
}, 20);
`,
      );
      const a = scopedContext("a");
      const b = scopedContext("b");
      const start = async (
        id: string,
        context: ToolExecutionContext,
        promote: boolean,
      ): Promise<{ jobId: string; pid: number }> => {
        const result = await bash.execute(
          {
            command: nodeCommand(script, id),
            ...(promote ? { wait_ms: 50 } : { run_in_background: true }),
            timeout: 15_000,
          },
          context,
        );
        const jobId = result.metadata?.jobId;
        if (typeof jobId !== "string") throw new Error("Missing job ID");
        expect(result.metadata).toMatchObject({ mode: "background" });
        if (promote) expect(result.metadata?.promotedAt).toBeTypeOf("number");
        await vi.waitFor(
          async () => {
            const pid = Number(
              await readFile(path.join(workdir, `${id}.pid`), "utf8"),
            );
            expect(Number.isInteger(pid) && pid > 0).toBe(true);
            expect(() => process.kill(pid, 0)).not.toThrow();
          },
          { timeout: 5_000, interval: 20 },
        );
        return {
          jobId,
          pid: Number(await readFile(path.join(workdir, `${id}.pid`), "utf8")),
        };
      };
      const [jobA, jobB] = await Promise.all([
        start("a", a, true),
        start("b", b, false),
      ]);
      expect(jobA.jobId).not.toBe(jobB.jobId);
      expect(jobA.pid).not.toBe(jobB.pid);
      expect(
        registry.get(jobA.jobId, a.sessionId, a.contextScopeId).status,
      ).toBe("running");
      expect(
        registry.get(jobB.jobId, b.sessionId, b.contextScopeId).status,
      ).toBe("running");

      if (!a.contextScopeId) throw new Error("Missing subagent scope");
      const cleanup = await registry.cleanupScope(
        a.sessionId,
        a.contextScopeId,
      );
      if (!cleanup.confirmed) await cleanup.settled;
      await vi.waitFor(
        () => {
          expect(
            registry.get(jobA.jobId, a.sessionId, a.contextScopeId),
          ).toMatchObject({
            status: "cancelled",
            metadata: {
              mode: "background",
              stopReason: "owner-ended",
              cleanup: "confirmed",
            },
          });
          expect(() => process.kill(jobA.pid, 0)).toThrow();
          expect(registry.hasActiveWork("root-a")).toBe(false);
        },
        { timeout: 5_000, interval: 20 },
      );
      expect(
        registry.get(jobB.jobId, b.sessionId, b.contextScopeId).status,
      ).toBe("running");
      expect(() => process.kill(jobB.pid, 0)).not.toThrow();
      expect(registry.hasActiveWork("root-b")).toBe(true);
      await Promise.all(
        ["a", "b"].map((id) =>
          writeFile(path.join(workdir, `${id}.release`), "release"),
        ),
      );
      const resultB = await output.execute(
        { action: "output", block: true, job_id: jobB.jobId, wait_ms: 5_000 },
        b,
      );
      expect(resultB.metadata).toMatchObject({
        status: "completed",
        exitCode: 0,
      });
      expect(resultB.output).toContain("b-completed");
      expect(await readFile(path.join(workdir, "b.completed"), "utf8")).toBe(
        "once",
      );
      await expect(
        readFile(path.join(workdir, "a.completed")),
      ).rejects.toHaveProperty("code", "ENOENT");
      expect(
        registry.get(jobA.jobId, a.sessionId, a.contextScopeId).output,
      ).not.toContain("a-completed");
    } finally {
      await registry
        .dispose()
        .finally(() => rm(workdir, { force: true, recursive: true }));
    }
  });
});

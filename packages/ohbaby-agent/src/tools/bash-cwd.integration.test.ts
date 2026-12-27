import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { createHostLocalEnvironment } from "../adapters/ui-runtime/host-local-environment.js";
import { createBus } from "../bus/index.js";
import {
  createToolScheduler,
  type ToolSchedulerInstance,
} from "../core/tool-scheduler/index.js";
import type { PermissionPort } from "../core/tool-scheduler/types.js";
import type { ReviewHook } from "../permission/evaluator.js";
import { createBuiltinTools } from "./builtin.js";

let home: string;
let primary: string;
let other: string;
beforeEach(async () => {
  home = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-bash-cwd-")),
  );
  primary = path.join(home, "main");
  other = path.join(home, "second dir");
  await Promise.all([fs.mkdir(primary), fs.mkdir(other)]);
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

type ToolResult = ReturnType<ToolSchedulerInstance["execute"]>;
type LocalProcess = ReturnType<typeof createHostLocalEnvironment>["process"];

function commands(options: Parameters<typeof createToolScheduler>[0]): {
  bash: (command: string, cwd?: unknown) => ToolResult;
  run: (toolName: string, params: Record<string, unknown>) => ToolResult;
  spawn: Mock<LocalProcess["spawn"]>;
  readGit: Mock<NonNullable<LocalProcess["readGit"]>>;
} {
  const scheduler = createToolScheduler(options);
  for (const tool of createBuiltinTools({
    shell: { acceptable: () => "/bin/bash" },
  }))
    scheduler.register(tool);
  const env = createHostLocalEnvironment(primary);
  const spawn = vi.fn(env.process.spawn.bind(env.process));
  const readGit = vi.fn(env.process.readGit);
  const environment: typeof env = {
    ...env,
    fs: { ...env.fs, paths: { ...env.fs.paths, home } },
    process: { spawn, readGit },
    workspaces: () => [primary, other].map((path) => ({ fsId: "local", path })),
  };
  const run = (toolName: string, params: Record<string, unknown>): ToolResult =>
    scheduler.execute({
      sessionId: "s",
      runId: "r",
      messageId: "m",
      callId: crypto.randomUUID(),
      toolName,
      params,
      environment,
    });
  const bash = (command: string, cwd?: unknown): ToolResult =>
    run("bash", { command, ...(cwd === undefined ? {} : { cwd }) });
  return { bash, run, spawn, readGit };
}

it("S3-7 fails before starting a command for an invalid cwd", async () => {
  const { bash, spawn } = commands({
    bus: createBus(),
    policyLevel: "full-access",
  });
  const file = path.join(primary, "file");
  await fs.writeFile(file, "data");
  for (const invalid of [
    "",
    "   ",
    42,
    false,
    null,
    file,
    path.join(primary, "missing"),
  ]) {
    const result = await bash("pwd", invalid);
    expect(result.status).not.toBe("success");
    expect(result.error?.message).toMatch(/cwd|directory|ENOENT/u);
  }
  expect(spawn).not.toHaveBeenCalled();
});

describe.skipIf(process.platform === "win32")("Bash per-call directory", () => {
  it("S3-6/7 runs each command and Git query in the resolved directory without changing the next call", async () => {
    const { bash, spawn, readGit } = commands({
      bus: createBus(),
      policyLevel: "full-access",
    });
    for (const [cwd, expected] of [
      [other, other],
      [undefined, primary],
      ["../second dir", other],
      ["~", home],
      ["~/main", primary],
    ] as const) {
      const result = await bash('pwd; echo "$OHBABY_WORKDIR"', cwd);
      expect(result.status, result.error?.message).toBe("success");
      expect(result.output).toContain(expected + "\n" + expected);
      expect(spawn.mock.calls.at(-1)?.[0].cwd).toBe(expected);
    }
    execFileSync("git", ["init", "-q", other]);
    const result = await bash("/usr/bin/git status --short", other);
    expect(result.status, result.error?.message).toBe("success");
    expect(readGit).toHaveBeenCalled();
    for (const [input] of readGit.mock.calls) expect(input.cwd).toBe(other);
  });

  it("S3-8 gives Auto-review the command directory without changing the turn binding", async () => {
    const review = vi.fn<ReviewHook>(() => Promise.resolve(true));
    const { bash, spawn } = commands({
      bus: createBus(),
      policyLevel: "auto-review",
      review,
    });
    const result = await bash('echo "$OHBABY_WORKDIR"', other);
    expect(result.status, result.error?.message).toBe("success");
    expect(review).toHaveBeenCalledOnce();
    const input = review.mock.calls[0][0];
    expect(input.operation.at(-1)?.content).toContain(JSON.stringify(other));
    expect(input.summary).toContain("Local working directory: ");
    expect(input.summary.split("cwd: " + other)).toHaveLength(2);
    expect(spawn.mock.calls[0][0].cwd).toBe(other);
  });

  it("S3-9 aborts if the cwd symlink changes during manual approval", async () => {
    const link = path.join(home, "alias");
    await fs.symlink(other, link);
    const ask = vi.fn<PermissionPort["ask"]>(async () => {
      await fs.unlink(link);
      await fs.symlink(primary, link);
      return "once" as const;
    });
    const { bash, spawn } = commands({ bus: createBus(), permission: { ask } });
    const result = await bash('echo "$OHBABY_WORKDIR"', link);
    expect(ask).toHaveBeenCalledOnce();
    expect(ask.mock.calls[0][0].metadata?.summary).toContain("cwd: " + other);
    expect(result.status).not.toBe("success");
    expect(result.error?.message).toContain("cwd changed");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("keeps Bash read versions separate for same-name files in different roots", async () => {
    const { bash, run } = commands({ bus: createBus() });
    const file = path.join(other, "source.txt");
    await fs.writeFile(path.join(primary, "source.txt"), "primary");
    await fs.writeFile(file, "additional");
    const read = await bash("cat source.txt", other);
    expect(read.output).toContain("additional");
    expect(read.metadata?.observedReadPath).toBe(file);
    await fs.writeFile(file, "user edit");
    const write = await run("write", { file_path: file, content: "stale" });
    expect(write.error?.message).toContain("changed since");
    expect(await fs.readFile(file, "utf8")).toBe("user edit");
    expect(
      (await run("write", { file_path: "source.txt", content: "new" })).status,
    ).toBe("success");
  });
});

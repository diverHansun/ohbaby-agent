import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLLMClientFromConfig } from "ohbaby-llm";
import { createRunModel } from "../adapters/ui-runtime/run-model.js";
import {
  createHostLocalEnvironment,
  createHostLocalSandboxManager,
} from "../adapters/ui-runtime/host-local-environment.js";
import { createInMemoryRunLedger } from "../runtime/run-ledger/index.js";
import {
  RunManager,
  type RunLifecycle,
  DEFAULT_RUN_POLICY,
} from "../runtime/run-manager/index.js";
import { toToolExecutionEnvironment } from "../runtime/run-manager/worker.js";
import { createInMemoryStreamBridge } from "../runtime/stream-bridge/index.js";
import { sandboxScopeKey } from "../sandbox/index.js";
import { createTestLease } from "./testing.js";
import {
  localExecution,
  localFiles,
  type ToolExecutionEnvironment,
} from "./index.js";

let root: string;
beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "execution-local-")),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it("T1 takes cwd only for standalone local defaults and rejects invalid run leases", () => {
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  const implicit = createHostLocalEnvironment();
  const explicit = createHostLocalEnvironment(path.join(root, "explicit"));
  const calls = cwd.mock.calls.length;
  cwd.mockRestore();
  expect(calls).toBe(1);
  expect(implicit.resolveCommandContext().cwd).toBe(root);
  expect(explicit.workdir).toBe(path.join(root, "explicit"));
  expect(() =>
    toToolExecutionEnvironment(createTestLease(root), undefined),
  ).toThrow(/workspace capabilities/u);
  for (const lease of [undefined, createTestLease("")]) {
    expect(() => toToolExecutionEnvironment(lease, localExecution)).toThrow(
      /valid sandbox lease/u,
    );
  }
});

it("T1 gives primary and child runs separate working directories and retained lifetimes", async () => {
  const sandboxManager = createHostLocalSandboxManager(root);
  const release = vi.spyOn(sandboxManager, "release");
  const execution = {
    ...localExecution,
    fs: {
      ...localFiles,
      realpath: vi.fn(localFiles.realpath.bind(localFiles)),
    },
  };
  const seen: ToolExecutionEnvironment[] = [];
  const retained: (() => void | Promise<void>)[] = [];
  const runModel = createRunModel(
    "fixture",
    createLLMClientFromConfig({
      provider: "custom",
      model: "fixture",
      baseUrl: "https://fixture.invalid",
      apiKey: "test",
      promptCache: "auto",
      interfaceProvider: "openai-compatible",
      maxTokens: 512,
      contextWindowTokens: 16384,
    }),
  );
  const manager = new RunManager({
    execution,
    sandboxManager,
    runLedger: createInMemoryRunLedger(),
    streamBridge: createInMemoryStreamBridge({ heartbeatIntervalMs: 0 }),
    policy: DEFAULT_RUN_POLICY,
    lifecycle: {
      async *run({ environment }): ReturnType<RunLifecycle["run"]> {
        if (!environment?.retain) throw new Error("Missing run environment");
        seen.push(environment);
        retained.push(environment.retain());
        const filePath = await environment.resolvePathForExisting("same.txt");
        const bytes = await environment.fs.readBounded({
          filePath,
          limit: 64,
          label: "test",
        });
        yield* [];
        return {
          finalResponse: new TextDecoder().decode(bytes),
          finishReason: "stop",
          success: true,
        };
      },
    },
  });
  try {
    for (const contextScopeId of [undefined, "child"]) {
      const label = contextScopeId ?? "primary";
      const directory = path.join(root, label);
      await fs.mkdir(directory);
      await fs.writeFile(path.join(directory, "same.txt"), label);
      const scope = { sessionId: "session", contextScopeId };
      const run = await manager.create({
        ...scope,
        runModel,
        modelId: "fixture",
        directory,
        triggerSource: contextScopeId ? "subagent" : "user",
        isSubagent: Boolean(contextScopeId),
      });
      expect(await manager.waitForCompletion(run.runId)).toMatchObject({
        status: "succeeded",
        finalResponse: label,
      });
      const environment = seen.at(-1);
      expect(environment?.scopeKey).toBe(sandboxScopeKey(scope));
      expect(environment?.resolveCommandContext().cwd).toBe(directory);
      expect(environment?.fs).toBe(execution.fs);
      expect(execution.fs.realpath).toHaveBeenCalledWith(
        path.join(directory, "same.txt"),
      );
      expect(() => environment?.retain?.()).toThrow(/released/u);
      await expect(
        sandboxManager.acquire({ ...scope, workdir: root }),
      ).rejects.toThrow(/active sandbox/u);
    }
    expect(release).toHaveBeenCalledTimes(2);
    await retained[0]();
    const next = await sandboxManager.acquire({
      sessionId: "session",
      workdir: root,
    });
    await next.release();
    await expect(
      sandboxManager.acquire({
        sessionId: "session",
        contextScopeId: "child",
        workdir: root,
      }),
    ).rejects.toThrow(/active sandbox/u);
  } finally {
    for (const done of retained) await done();
    await sandboxManager.dispose();
  }
});

it("keeps local versions, previews, paging and streaming search on the same file", async () => {
  const filePath = path.join(root, "sample.txt");
  const signal = new AbortController().signal;
  await localFiles.mkdir(path.join(root, "nested", "child"), {
    recursive: true,
  });
  const created = await localFiles.writeAtomic({
    filePath,
    content: "alpha\nbeta\n",
    previous: undefined,
    signal,
  });
  const stat = await localFiles.stat(filePath, { noFollow: true });
  expect(stat.version).toEqual(created.version);
  const page = await localFiles.readPage({
    filePath,
    signal,
    offset: 1,
    limit: 1,
    expectedDeviceInode: stat,
  });
  expect(page.version).toEqual(created.version);
  expect(page.metadata.nextCursor).toEqual(expect.any(String));
  expect(
    (await localFiles.readWriteTarget({ filePath, previewBudget: 64 }))
      .previewText,
  ).toBe("alpha\nbeta\n");
  expect((await localFiles.readdir(root)).map((entry) => entry.name)).toContain(
    "sample.txt",
  );
  const onMatch = vi.fn<() => undefined>();
  const onPath = vi.fn<() => undefined>();
  await localExecution.search.grep({
    target: root,
    cwd: root,
    pattern: "alpha",
    signal,
    onMatch,
  });
  await localExecution.search.glob({
    cwd: root,
    pattern: "*.txt",
    signal,
    onPath,
  });
  expect(onMatch).toHaveBeenCalledTimes(1);
  expect(onPath).toHaveBeenCalledWith("sample.txt");
  await fs.writeFile(filePath, "replaced");
  await expect(
    localFiles.writeAtomic({
      filePath,
      content: "overwrite",
      previous: created.version,
    }),
  ).rejects.toThrow(/changed/u);
});

it("buffers local output, exit and close until the observer attaches", async () => {
  const child = localExecution.process.spawn({
    file: process.execPath,
    args: [
      "-e",
      "process.stdin.resume(); process.stdin.on('end',()=>{console.log('out');console.error('err');process.exitCode=7})",
    ],
    cwd: root,
    env: process.env,
  });
  expect(child.local?.pid).toBeGreaterThan(0);
  await expect.poll(() => child.probeTree()).toBe("stopped");
  const output: string[] = [];
  const events: string[] = [];
  await new Promise<void>((resolve, reject) => {
    child.observe({
      stdout: (bytes) => output.push(new TextDecoder().decode(bytes)),
      stderr: (bytes) => output.push(new TextDecoder().decode(bytes)),
      error: reject,
      exit: (code) => events.push("exit " + String(code)),
      close: (code) => {
        events.push("close " + String(code));
        resolve();
      },
    });
  });
  expect(output.join("")).toContain("out");
  expect(output.join("")).toContain("err");
  expect(events).toEqual(["exit 7", "close 7"]);
});

it("T1 keeps injected queries local to a lease, including initial and remembered roots", async () => {
  const manager = createHostLocalSandboxManager(undefined, {
    initialTrustedRoots: () =>
      Promise.resolve([
        { kind: "session-scratch", path: path.join(root, "scratch") },
      ]),
  });
  const calls: string[] = [];
  const files = {
    ...localFiles,
    realpath: (value: string): Promise<string> => Promise.resolve(value),
    targetPath(value: string): Promise<string> {
      calls.push(value);
      return Promise.resolve(value);
    },
  };
  const scope = { sessionId: "session", workdir: root };
  const selected = await manager.acquire(scope, files);
  const local = await manager.acquire(scope);
  const other = await manager.acquire({ sessionId: "other", workdir: root });
  try {
    expect(calls).toContain(path.join(root, "scratch"));
    expect(await selected.resolvePathForExisting("missing")).toBe(
      path.join(root, "missing"),
    );
    await selected.trustPath({
      kind: "external-read-approved",
      path: path.join(root, "remember"),
    });
    expect(calls).toContain(path.join(root, "remember"));
    const count = calls.length;
    for (const lease of [local, other]) {
      await expect(
        lease.resolvePathForExisting("missing"),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await lease.resolvePathForWrite("missing");
    }
    expect(calls).toHaveLength(count);
    expect(
      other
        .trustedRoots()
        .some((item) => item.kind === "external-read-approved"),
    ).toBe(false);
  } finally {
    await Promise.all([selected.release(), local.release(), other.release()]);
    await manager.dispose();
  }
});

it("T2 resolves an existing final symlink and a missing child through the standalone boundary", async () => {
  const env = createHostLocalEnvironment(root);
  const real = path.join(root, "real");
  await fs.mkdir(real);
  await fs.symlink(real, path.join(root, "alias"), "junction");
  expect(await env.resolvePathForWrite("alias")).toBe(real);
  expect(await env.resolvePathForWrite("alias/new/file")).toBe(
    path.join(real, "new", "file"),
  );
  expect(await env.fs.resourcePath(path.join(root, "alias", "new"))).toBe(
    await env.fs.resourcePath(path.join(real, "new")),
  );
  expect(
    (
      await env.fs.stat(path.join(root, "alias"), { noFollow: true })
    ).isSymbolicLink(),
  ).toBe(true);
});

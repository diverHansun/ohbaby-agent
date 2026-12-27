import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHostLocalSandboxManager } from "../adapters/ui-runtime/host-local-environment.js";
import { createBus } from "../bus/index.js";
import {
  createToolScheduler,
  type PermissionPort,
  type Tool,
  type ToolCallRequest,
  type ToolExecutionContext,
} from "../core/tool-scheduler/index.js";
import { resourcePathFor } from "../core/tool-scheduler/resources.js";
import { createPermissionState } from "../permission/index.js";
import { toToolExecutionEnvironment } from "../runtime/run-manager/worker.js";
import { createBashTool } from "../tools/bash.js";
import { withFileAccess } from "../tools/utils/file-access.js";
import { withFileLock } from "../tools/utils/file-locks.js";
import {
  localExecution,
  type FileInfo,
  type ToolExecutionEnvironment,
} from "./index.js";

import { watchHost } from "./workspace.test-utils.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let root: string;
let workdir: string;
let outside: string;
let alias: string;
let destination: string;
let environment: ToolExecutionEnvironment;
let cleanup: () => Promise<void>;
const seen: string[] = [];
const queries: string[] = [];

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "execution-target-")),
  );
  workdir = path.join(root, "workspace");
  outside = path.join(root, "external");
  alias = path.join(workdir, "alias");
  destination = path.join(workdir, "real");
  await fs.mkdir(workdir);
  await fs.writeFile(path.join(workdir, "same.txt"), "host A");
  const manager = createHostLocalSandboxManager(root);
  const file = await localExecution.fs.stat(path.join(workdir, "same.txt"));
  const directory = await localExecution.fs.stat(workdir);
  const check = watchHost(root);
  seen.length = 0;
  queries.length = 0;
  function target(value: string): string {
    if (value === alias || value.startsWith(alias + path.sep))
      return destination + value.slice(alias.length);
    return value;
  }
  const files = {
    ...localExecution.fs,
    targetPath(value: string): Promise<string> {
      queries.push("target " + value);
      return Promise.resolve(target(value));
    },
    async realpath(value: string): Promise<string> {
      queries.push("real " + value);
      if (value.endsWith("new.txt"))
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return Promise.resolve(target(value));
    },
    stat(value: string): Promise<FileInfo> {
      queries.push("stat " + value);
      return Promise.resolve(
        [workdir, outside].includes(value) ? directory : file,
      );
    },
    resourcePath(value: string): Promise<string> {
      queries.push("key " + value);
      return Promise.resolve(
        path.join(root, "locks", path.relative(root, target(value))),
      );
    },
    readBounded({ filePath }: { filePath: string }): Promise<Uint8Array> {
      seen.push(filePath);
      return Promise.resolve(new TextEncoder().encode("target B"));
    },
  };
  const boundary = await manager.prepare(
    { sessionId: "session", workdir },
    { ...localExecution, fs: files },
  );
  environment = toToolExecutionEnvironment(boundary);
  cleanup = async (): Promise<void> => {
    await manager.dispose();
    try {
      check();
    } finally {
      vi.restoreAllMocks();
    }
    expect(await fs.readFile(path.join(workdir, "same.txt"), "utf8")).toBe(
      "host A",
    );
  };
});

afterEach(async () => {
  try {
    await cleanup();
  } finally {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});

function request(
  callId: string,
  toolName: string,
  value: string,
): ToolCallRequest {
  return {
    callId,
    toolName,
    sessionId: "session",
    runId: "run",
    messageId: "message",
    environment,
    params:
      toolName === "grep" || toolName === "list"
        ? { path: value }
        : { file_path: value },
  };
}
function schedulerFor(
  execute: Tool["execute"],
  ask: PermissionPort["ask"] = () => "reject",
): ReturnType<typeof createToolScheduler> {
  const bus = createBus();
  const permissionState = createPermissionState({ bus });
  permissionState.addSessionRule("session", {
    tool: "write",
    decision: "allow",
    scope: "session",
  });
  const scheduler = createToolScheduler({
    bus,
    permissionState,
    permission: { ask },
  });
  for (const [name, kind] of [
    ["write", "write"],
    ["read", "read"],
    ["grep", "search"],
    ["list", "tree"],
  ] as const) {
    scheduler.register(
      withFileAccess(
        {
          name,
          category: name === "write" ? "write" : "readonly",
          source: "builtin",
          description: name,
          parametersJsonSchema: { type: "object" },
          execute,
        },
        kind,
        { toolResultsReadOnly: name !== "write" },
      ),
    );
  }
  return scheduler;
}

it.each(["existing.txt", "new.txt"])(
  "T2 plans aliases and rechecks the lease under the target lock for %s",
  async (name) => {
    const first = path.join(alias, name);
    const second = path.join(destination, name);
    const gate = deferred();
    const started: string[] = [];
    const scheduler = schedulerFor(async (params, context) => {
      expect(params.file_path).toBe(second);
      return withFileLock(
        second,
        async () => {
          started.push(context.callId);
          if (context.callId === "one") await gate.promise;
          return { output: second };
        },
        {
          lease: context.resourceLease,
          resourcePath: resourcePathFor(context.environment),
        },
      );
    });
    const batch = scheduler.executeBatch({
      calls: [request("one", "write", first), request("two", "write", second)],
    });
    try {
      await expect.poll(() => started).toEqual(["one"]);
      expect(queries).toContain("key " + first);
      expect(
        queries.filter((q) => q === "key " + second).length,
      ).toBeGreaterThanOrEqual(4);
    } finally {
      gate.resolve();
    }
    expect((await batch).map((r) => r.status)).toEqual(["success", "success"]);
    expect(started).toEqual(["one", "two"]);
    expect(queries.some((q) => q.includes(path.join(root, "locks")))).toBe(
      false,
    );
  },
);

it("T2 blocks a direct writer behind a scheduled one and rejects changed lock coverage", async () => {
  const target = path.join(destination, "existing.txt");
  const gate = deferred();
  const started: string[] = [];
  const scheduler = schedulerFor(async (_params, context) => {
    started.push(context.callId);
    if (context.callId === "scheduled") {
      await gate.promise;
      await expect(
        withFileLock(path.join(workdir, "other"), () => Promise.resolve(), {
          lease: context.resourceLease,
          resourcePath: resourcePathFor(context.environment),
        }),
      ).rejects.toThrow(/does not cover/u);
    }
    return { output: "ok" };
  });
  const scheduled = scheduler.execute(request("scheduled", "write", target));
  await expect.poll(() => started).toEqual(["scheduled"]);
  const tool = scheduler.get("write");
  if (!tool) throw new Error("Missing writer");
  const context: ToolExecutionContext = {
    ...request("direct", "write", target),
    signal: new AbortController().signal,
  };
  const before = queries.filter((q) => q === "key " + target).length;
  const direct = tool.execute(
    { file_path: path.join(alias, "existing.txt") },
    context,
  );
  try {
    await expect
      .poll(() => queries.filter((q) => q === "key " + target).length)
      .toBeGreaterThan(before);
    expect(started).toEqual(["scheduled"]);
  } finally {
    gate.resolve();
  }
  expect((await scheduled).status).toBe("success");
  await direct;
  expect(started).toEqual(["scheduled", "direct"]);
});

it("T2 admits independent readers together and reads only the selected copy", async () => {
  const gate = deferred();
  const scheduler = schedulerFor(async (params, { environment: env }) => {
    if (!env || typeof params.file_path !== "string")
      throw new Error("Missing input");
    const bytes = await env.fs.readBounded({
      filePath: params.file_path,
      limit: 64,
      label: "test",
    });
    await gate.promise;
    return { output: new TextDecoder().decode(bytes) };
  });
  const batch = scheduler.executeBatch({
    calls: [request("a", "read", "same.txt"), request("b", "read", "new.txt")],
  });
  try {
    await expect.poll(() => seen.length).toBe(2);
  } finally {
    gate.resolve();
  }
  expect((await batch).map((r) => r.output)).toEqual(["target B", "target B"]);
  expect(seen).toContain(path.join(workdir, "same.txt"));
  expect(queries).toContain("real " + path.join(workdir, "new.txt"));
});

it.each(["read", "write"])(
  "T3 rejects, approves once, keeps Always outside the runtime %s roots",
  async (tool) => {
    destination = outside;
    const first = path.join(outside, tool === "read" ? ".env" : "existing.txt");
    const sibling = path.join(
      outside,
      tool === "read" ? ".env.sibling" : "sibling.txt",
    );
    const ask = vi
      .fn<PermissionPort["ask"]>()
      .mockReturnValueOnce("reject")
      .mockReturnValueOnce("once")
      .mockReturnValueOnce("always")
      .mockReturnValue("reject");
    const scheduler = schedulerFor(async (params, context) => {
      const env = context.environment;
      if (!env || typeof params.file_path !== "string")
        throw new Error("Missing environment");
      for (const key of ["fs", "search", "process"] as const)
        expect(env[key]).toBe(environment[key]);
      if (context.callId === "once") {
        expect(() => env.resolvePath(sibling)).toThrow(/not approved/u);
        await expect(env.resolvePathForExisting(sibling)).rejects.toThrow(
          /not approved/u,
        );
        if (tool === "write")
          await expect(env.resolvePathForWrite(sibling)).rejects.toThrow(
            /not approved/u,
          );
      }
      seen.push(await env.resolvePathForExisting(params.file_path));
      return { output: "ok" };
    }, ask);
    const run = (
      id: string,
      value = path.join(alias, tool === "read" ? ".env" : "existing.txt"),
    ): ReturnType<typeof scheduler.execute> =>
      scheduler.execute(request(id, tool, value));
    expect((await run("deny")).status).toBe("rejected");
    expect(seen).toEqual([]);
    expect((await run("once")).status).toBe("success");
    expect(environment.containsTrustedPath?.(first)).toBe(false);
    expect((await run("remember")).status).toBe("success");
    expect(environment.containsTrustedPath?.(first)).toBe(false);
    expect((await run("sibling", sibling)).status).toBe("rejected");
    expect(ask).toHaveBeenCalledTimes(4);
    expect(seen).toEqual([first, first]);
  },
);

it.each(["read", "write"])(
  "T3 reauthorizes reads and stops stale writes when a link moves during %s approval",
  async (tool) => {
    destination = outside;
    const second = path.join(root, "elsewhere");
    const ask = vi
      .fn<PermissionPort["ask"]>()
      .mockImplementationOnce(() => {
        destination = second;
        return "once";
      })
      .mockReturnValue("reject");
    const execute = vi.fn<Tool["execute"]>(() => ({}));
    const scheduler = schedulerFor(execute, ask);
    const result = await scheduler.execute(
      request(
        "changed",
        tool,
        path.join(alias, tool === "read" ? ".env" : "existing.txt"),
      ),
    );
    if (tool === "write") {
      expect(result.status).toBe("error");
      expect(result.error?.message).toContain("approved version changed");
      expect(ask).toHaveBeenCalledOnce();
      expect(ask.mock.calls[0][0].params.file_path).toBe(
        path.join(outside, "existing.txt"),
      );
    } else {
      expect(result.status).toBe("rejected");
      expect(ask.mock.calls.map(([input]) => input.params.file_path)).toEqual([
        path.join(outside, ".env"),
        path.join(second, ".env"),
      ]);
    }
    expect(execute).not.toHaveBeenCalled();
  },
);

it("T3 checks target directory type for list and single-file grep", async () => {
  const ask = vi.fn<PermissionPort["ask"]>().mockReturnValue("once");
  const scheduler = schedulerFor(
    (params, context) => ({
      output: String(params.path),
      metadata: { single: context.singleFileSearch },
    }),
    ask,
  );
  const file = path.join(outside, "existing.txt");
  for (const [tool, value, single] of [
    ["list", outside, false],
    ["grep", outside, false],
    ["grep", file, true],
  ] as const) {
    expect(
      await scheduler.execute(request(tool + value, tool, value)),
    ).toMatchObject({ status: "success", output: value, metadata: { single } });
  }
  expect(ask).not.toHaveBeenCalled();
});

it("T3 uses the same target in shell and sandbox preflight without starting a process", async () => {
  destination = outside;
  const command = "cat alias/existing.txt";
  const file = path.join(outside, "existing.txt");
  const bash = createBashTool({
    shell: { acceptable: () => "/bin/bash" },
  });
  const ask = vi.fn<PermissionPort["ask"]>().mockReturnValue("once");
  const scheduler = schedulerFor(() => ({}), ask);
  bash.execute = (_params, context): ReturnType<Tool["execute"]> => ({
    output: context.shellExecution?.metadata?.resolvedPaths.join(","),
  });
  scheduler.register(bash);
  expect(
    await scheduler.execute({
      ...request("shell", "bash", ""),
      params: { command },
    }),
  ).toMatchObject({ status: "success", output: file });
  expect(ask).not.toHaveBeenCalled();
  expect(
    (await environment.preflight?.(command, "bash"))?.externalPaths[0]
      .absolutePath,
  ).toBe(file);
});

// A lone call only locks. Siblings also need one plan each to be compared.
it.each([
  { ids: ["lone"], lookups: 1 },
  { ids: ["one", "two"], lookups: 4 },
])(
  "T2 fails closed if the target rejects a resource query even when a host file exists ($ids)",
  async ({ ids, lookups }) => {
    const execute = vi.fn<Tool["execute"]>(() => ({}));
    const scheduler = schedulerFor(execute);
    const resourcePath = vi
      .spyOn(environment.fs, "resourcePath")
      .mockRejectedValue(new Error("target unavailable"));
    const results = await scheduler.executeBatch({
      calls: ids.map((id) => request(id, "read", "same.txt")),
    });
    for (const result of results)
      expect(result).toMatchObject({
        status: "error",
        error: { message: "target unavailable" },
      });
    expect(resourcePath).toHaveBeenCalledTimes(lookups);
    expect(execute).not.toHaveBeenCalled();
  },
);

function useRemoteScratch(scratch: string): void {
  const remote: ToolExecutionEnvironment = {
    ...environment,
    fs: { ...environment.fs, id: "pi" },
    workspaces: () => [{ fsId: "pi", path: workdir }],
    trustedRoots: () => [
      { kind: "session-scratch", path: scratch, source: "pi" },
    ],
  };
  environment = remote;
}

it("P1 still prepares a remote scratch directory before inspecting a lone read", async () => {
  useRemoteScratch(outside);
  const scheduler = schedulerFor(() => ({ output: "ok" }));
  const run = async (id: string, target: string): Promise<void> => {
    queries.length = 0;
    const [result] = await scheduler.executeBatch({
      calls: [request(id, "list", target)],
    });
    expect(result.status, result.error?.message).toBe("success");
  };
  await run("scratch", outside);
  const planned = queries.indexOf("key " + outside);
  expect(planned).toBeGreaterThanOrEqual(0);
  expect(planned).toBeLessThan(queries.indexOf("stat " + outside));
  await run("workspace", workdir);
  expect(queries.indexOf("key " + workdir)).toBeGreaterThan(
    queries.indexOf("stat " + workdir),
  );
});

it("P1 still reports a remote scratch redirected into the workspace", async () => {
  useRemoteScratch(alias);
  const resourcePath = environment.fs.resourcePath.bind(environment.fs);
  const redirected = vi
    .spyOn(environment.fs, "resourcePath")
    .mockImplementation((value) =>
      value.startsWith(alias)
        ? Promise.reject(new Error("Session directory was redirected"))
        : resourcePath(value),
    );
  const execute = vi.fn<Tool["execute"]>(() => ({}));
  const scheduler = schedulerFor(execute);
  const file = path.join(alias, "existing.txt");
  const [batch] = await scheduler.executeBatch({
    calls: [request("batch", "read", file)],
  });
  const direct = await scheduler.execute(request("direct", "read", file));
  expect([batch.status, direct.status]).toEqual(["error", "error"]);
  expect(redirected).toHaveBeenCalledWith(file);
  expect(execute).not.toHaveBeenCalled();
});

it("T3 grants the read-only exception only for independently verified host results", async () => {
  const owner = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "execution-owner-")),
  );
  const directory = path.join(owner, "tool-results");
  const target = path.join(directory, "actual.txt");
  const ask = vi.fn<PermissionPort["ask"]>().mockReturnValue("reject");
  const scheduler = schedulerFor((_params, context) => {
    const env = context.environment;
    if (!env) throw new Error("Missing controlled environment");
    expect(env.fs).toBe(environment.fs);
    expect(env.search).toBe(environment.search);
    expect(env.process).toBe(environment.process);
    expect(context.spillExempt).toBe(true);
    const { dev, ino } = nodeFs.statSync(target);
    expect(env.expectedReadIdentity?.(target)).toMatchObject({ dev, ino });
    expect(() => env.resolvePath(workdir)).toThrow(/outside/u);
    seen.push(context.callId);
    return { output: "verified" };
  }, ask);
  try {
    await fs.mkdir(directory);
    await fs.writeFile(target, "host result");
    await environment.trustPath?.({ kind: "session-storage", path: owner });
    expect(
      (await scheduler.execute(request("host", "read", target))).status,
    ).toBe("success");
    expect(
      (
        await scheduler.execute(
          request(
            "missing",
            "read",
            path.join(directory, "only-in-target.txt"),
          ),
        )
      ).status,
    ).toBe("rejected");
    expect(
      (await scheduler.execute(request("write", "write", target))).status,
    ).toBe("rejected");
    expect(seen).toEqual(["host"]);
    expect(await fs.readFile(target, "utf8")).toBe("host result");
  } finally {
    await fs.rm(owner, { recursive: true, force: true });
  }
});

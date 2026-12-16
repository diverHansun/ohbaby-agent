import { createTestEnvironment } from "../execution/testing.js";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBus } from "../bus/index.js";
import type { ToolCallResult } from "../core/tool-scheduler/types.js";
import type { TrustPathInput } from "../sandbox/types.js";
import { createToolScheduler } from "../core/tool-scheduler/index.js";
import { createHostLocalSandboxManager } from "../adapters/ui-runtime/host-local-environment.js";
import {
  createPermissionManager,
  createPermissionState,
  PermissionEvent,
  type PermissionInfo,
} from "../permission/index.js";
import { createBuiltinTools } from "./index.js";

let root: string;
beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-session-permissions-")),
  );
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function approvals(tools = createBuiltinTools()): {
  scheduler: ReturnType<typeof createToolScheduler>;
  state: ReturnType<typeof createPermissionState>;
  requests: PermissionInfo[];
  respond: (value: "always" | "once" | "reject" | "cancel") => void;
} {
  const bus = createBus();
  const state = createPermissionState({ bus });
  const manager = createPermissionManager({ bus, state });
  const requests: PermissionInfo[] = [];
  let response: "always" | "once" | "reject" | "cancel" = "always";
  bus.subscribe(PermissionEvent.Updated, ({ info }) => {
    requests.push(info);
    if (response === "cancel") manager.revokeBySession(info.sessionId, "test");
    else
      manager.respond(info.sessionId, info.id, {
        type:
          response === "always" && info.metadata.rememberable === false
            ? "once"
            : response,
      });
  });
  const scheduler = createToolScheduler({
    bus,
    permissionState: state,
    permission: {
      ask: (input) =>
        manager.ask({
          ...input,
          category:
            input.category === "subagent-control"
              ? "dangerous"
              : input.category,
          source: { rootSessionId: input.sessionId, ancestorSessionIds: [] },
        }),
    },
  });
  for (const tool of tools) scheduler.register(tool);
  return {
    scheduler,
    state,
    requests,
    respond: (value: typeof response): void => {
      response = value;
    },
  };
}

it("lets a child tool persist into the registered owner root and read its generated output without approval", async () => {
  const workspace = path.join(root, "workspace");
  const storage = path.join(root, "owner");
  const scratch = path.join(storage, "scratch");
  await fs.mkdir(workspace);
  await fs.mkdir(scratch, { recursive: true });
  const names = Array.from(
    { length: 180 },
    (_, index) => `${String(index).padStart(3, "0")}-${"x".repeat(200)}`,
  );
  await Promise.all(
    names.map((name) => fs.writeFile(path.join(workspace, name), "")),
  );
  const sandbox = createHostLocalSandboxManager(workspace, {
    initialTrustedRoots: () =>
      Promise.resolve<readonly TrustPathInput[]>([
        { kind: "session-storage", path: storage },
        { kind: "session-scratch", path: scratch },
      ]),
  });
  const policy = approvals();
  const environment = await sandbox.prepare("child-session");
  try {
    const listed = await policy.scheduler.execute({
      sessionId: "child-session",
      runId: "run",
      messageId: "message",
      callId: "list",
      toolName: "list",
      params: { limit: 180 },
      environment: createTestEnvironment(environment),
    });
    expect(listed.status).toBe("success");
    expect(listed.metadata?.outputFile).toMatchObject({ status: "full" });
    const file = (listed.metadata?.outputFile as { path: string }).path;
    expect(path.dirname(file)).toBe(path.join(storage, "tool-results"));
    expect(policy.requests).toHaveLength(0);
    const read = await policy.scheduler.execute({
      sessionId: "child-session",
      runId: "run",
      messageId: "message",
      callId: "read",
      toolName: "read",
      params: { file_path: file, offset: 180, limit: 1 },
      environment: createTestEnvironment(environment),
    });
    expect(read.status).toBe("success");
    expect(read.output).toContain(names[179]);
    expect(policy.requests).toHaveLength(0);
  } finally {
    await sandbox.dispose();
  }
});

it("ordinary reads need no grant before or after context rebuild", async () => {
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  await fs.mkdir(workspace);
  await fs.mkdir(outside);
  const target = path.join(outside, "note.txt");
  await fs.writeFile(target, "original");
  const sandbox = createHostLocalSandboxManager(workspace);
  const policy = approvals();
  let environment = await sandbox.prepare("session");
  let next = 0;
  const run = (
    toolName: string,
    params: Record<string, unknown>,
  ): Promise<ToolCallResult> =>
    policy.scheduler.execute({
      sessionId: "session",
      runId: "run",
      messageId: "message",
      callId: `call_${String(next++)}`,
      toolName,
      params,
      environment: createTestEnvironment(environment),
    });
  try {
    expect((await run("read", { file_path: target })).status).toBe("success");
    for (const tool of ["write", "edit", "bash"])
      policy.state.addSessionRule("session", {
        tool,
        decision: "allow",
        scope: "session",
      });
    const count = policy.requests.length;
    expect(count).toBe(0);
    expect((await run("read", { file_path: target })).status).toBe("success");
    expect(policy.requests).toHaveLength(count);
    policy.respond("reject");
    for (const rebuild of [false, true]) {
      if (rebuild) {
        await sandbox.destroyContext("session");
        environment = await sandbox.prepare("session");
      }
      expect(
        (
          await run("write", {
            file_path: target,
            content: "changed",
          })
        ).status,
      ).toBe("rejected");
      expect(
        (
          await run("edit", {
            file_path: target,
            old_string: "original",
            new_string: "changed",
          })
        ).status,
      ).toBe("rejected");
      expect((await run("bash", { command: `cat "${target}"` })).status).toBe(
        "success",
      );
      expect(await fs.readFile(target, "utf8")).toBe("original");
      expect((await run("read", { file_path: target })).status).toBe("success");
    }
  } finally {
    await sandbox.dispose();
  }
});

it.each(["home", "ohbaby", "workspace"])(
  "protects system targets before %s cwd and wider roots, including scratch symlinks",
  async (cwdKind) => {
    const home = path.join(root, "home");
    const ohbaby = path.join(home, ".ohbaby");
    const storage = path.join(ohbaby, "sessions", "session");
    const scratch = path.join(storage, "scratch");
    const workspace = path.join(root, "workspace");
    for (const directory of [
      scratch,
      workspace,
      path.join(storage, "subagents", "x"),
      path.join(storage, "tool-results"),
    ])
      await fs.mkdir(directory, { recursive: true });
    const cwd =
      cwdKind === "home" ? home : cwdKind === "ohbaby" ? ohbaby : workspace;
    const sandbox = createHostLocalSandboxManager(cwd, {
      initialTrustedRoots: () =>
        Promise.resolve<readonly TrustPathInput[]>([
          { kind: "session-storage", path: storage },
          { kind: "session-scratch", path: scratch },
        ]),
    });
    const policy = approvals();
    policy.state.addSessionRule("session", {
      tool: "external_directory",
      decision: "allow",
      scope: "session",
    });
    for (const tool of ["write", "edit", "bash"])
      policy.state.addSessionRule("session", {
        tool,
        decision: "allow",
        scope: "session",
      });
    let environment = await sandbox.prepare("session");
    let next = 0;
    const run = (
      toolName: string,
      params: Record<string, unknown>,
    ): Promise<ToolCallResult> =>
      policy.scheduler.execute({
        sessionId: "session",
        runId: "run",
        messageId: "message",
        callId: `system_${String(next++)}`,
        toolName,
        params,
        environment: createTestEnvironment(environment),
      });
    try {
      policy.respond("once");
      if (cwdKind === "workspace") {
        expect((await run("list", { path: home })).status).toBe("success");
        expect(policy.requests).toHaveLength(0);
        policy.requests.length = 0;
      }
      await environment.trustPath({ kind: "skill-output", path: home });
      for (const relative of ["subagents/x/y.output", "tool-results/x.txt"]) {
        const target = path.join(storage, relative);
        await fs.writeFile(target, "original");
        policy.respond("reject");
        const controlled = relative.startsWith("tool-results/");
        expect((await run("read", { file_path: target })).status).toBe(
          controlled ? "success" : "rejected",
        );
        expect(
          (
            await run("grep", {
              path: path.dirname(target),
              pattern: "original",
            })
          ).status,
        ).toBe(controlled ? "success" : "rejected");
        expect(policy.requests.map((request) => request.name)).toEqual(
          controlled ? [] : ["read", "grep"],
        );
        const linked = path.join(scratch, `link_${String(next)}`);
        await fs.symlink(target, linked);
        for (const location of [target, linked]) {
          policy.respond("reject");
          expect(
            (
              await run("write", {
                file_path: location,
                content: "changed",
              })
            ).status,
          ).toBe("rejected");
          expect(policy.requests.at(-1)?.name).toBe("write");
          expect(
            (
              await run("edit", {
                file_path: location,
                old_string: "original",
                new_string: "changed",
              })
            ).status,
          ).toBe("rejected");
          expect(
            (await run("bash", { command: `cat "${location}"` })).status,
          ).toBe("rejected");
          expect(policy.requests.at(-1)?.type).toBe("bash");
          expect(
            (await run("bash", { command: `echo changed > "${location}"` }))
              .status,
          ).toBe("rejected");
          policy.respond("cancel");
          expect(
            (
              await run("write", {
                file_path: location,
                content: "changed",
              })
            ).status,
          ).toBe("cancelled");
          expect(await fs.readFile(target, "utf8")).toBe("original");
        }
        policy.requests.length = 0;
      }
      policy.respond("reject");
      expect(
        (
          await run("write", {
            file_path: path.join(scratch, "a.txt"),
            content: "scratch",
          })
        ).status,
      ).toBe("success");
      expect(
        (
          await run("bash", {
            command: `echo scratch > "${path.join(scratch, "b.txt")}"`,
          })
        ).status,
      ).toBe("success");
      expect(
        (await run("write", { file_path: "project.txt", content: "project" }))
          .status,
      ).toBe("success");
      expect(await fs.readFile(path.join(cwd, "project.txt"), "utf8")).toBe(
        "project",
      );
      expect(environment.resolveCommandContext().cwd).toBe(cwd);
      expect(policy.requests).toHaveLength(0);
      await sandbox.destroyContext("session");
      environment = await sandbox.prepare("session");
      expect(
        (
          await run("read", {
            file_path: path.join(storage, "tool-results", "x.txt"),
          })
        ).status,
      ).toBe("success");
      expect(
        (
          await run("write", {
            file_path: path.join(storage, "tool-results", "after-rebuild.txt"),
            content: "blocked",
          })
        ).status,
      ).toBe("rejected");
      expect(
        (await run("read", { file_path: path.join(scratch, "a.txt") })).output,
      ).toContain("scratch");
    } finally {
      await sandbox.dispose();
    }
  },
);

it("reuses explicit write approval only for that scope and honors a later deny even with live trust", async () => {
  const workspace = path.join(root, "workspace");
  const storage = path.join(root, "sessions", "session");
  const scratch = path.join(storage, "scratch");
  const records = path.join(storage, "tool-results");
  for (const directory of [workspace, scratch, records])
    await fs.mkdir(directory, { recursive: true });
  const sandbox = createHostLocalSandboxManager(workspace, {
    initialTrustedRoots: () =>
      Promise.resolve<readonly TrustPathInput[]>([
        { kind: "session-storage", path: storage },
        { kind: "session-scratch", path: scratch },
      ]),
  });
  const environment = await sandbox.prepare("session");
  const policy = approvals();
  policy.state.addSessionRule("session", {
    tool: "write",
    decision: "allow",
    scope: "session",
  });
  const run = (callId: string, file: string): Promise<ToolCallResult> =>
    policy.scheduler.execute({
      callId,
      sessionId: "session",
      runId: "run",
      messageId: "message",
      environment: createTestEnvironment(environment),
      toolName: "write",
      params: { file_path: path.join(file, `${callId}.txt`), content: "saved" },
    });
  try {
    expect((await run("first", records)).status).toBe("success");
    const count = policy.requests.length;
    expect((await run("second", records)).status).toBe("success");
    expect(policy.requests).toHaveLength(count + 1);
    expect(
      policy.requests.every((i) => i.metadata.rememberable === false),
    ).toBe(true);
    policy.respond("reject");
    expect(
      (await run("different", path.join(storage, "subagents"))).status,
    ).toBe("rejected");
    policy.state.addSessionRule("session", {
      tool: "external_directory_write",
      pattern: `${records.replaceAll("\\", "/")}/**`,
      decision: "deny",
      scope: "session",
    });
    expect((await run("denied", records)).status).toBe("rejected");
    await expect(
      fs.stat(path.join(records, "denied.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await sandbox.dispose();
  }
});

it("shares task files between root and sibling scopes while another root remains external", async () => {
  const workspace = path.join(root, "workspace");
  const storage = path.join(root, "sessions", "owner");
  const scratch = path.join(storage, "scratch");
  await fs.mkdir(workspace);
  await fs.mkdir(scratch, { recursive: true });
  const sandbox = createHostLocalSandboxManager(workspace, {
    initialTrustedRoots: (scope) =>
      Promise.resolve<readonly TrustPathInput[]>(
        scope.sessionId === "other"
          ? [{ kind: "sessions", path: storage }]
          : [
              { kind: "session-storage", path: storage },
              { kind: "session-scratch", path: scratch },
            ],
      ),
  });
  const policy = approvals();
  policy.state.addSessionRule("child", {
    tool: "write",
    decision: "allow",
    scope: "session",
  });
  const writer = await sandbox.prepare({
    sessionId: "child",
    contextScopeId: "writer",
  });
  const sibling = await sandbox.prepare({
    sessionId: "child",
    contextScopeId: "sibling",
  });
  const parent = await sandbox.prepare("owner");
  const other = await sandbox.prepare("other");
  const target = path.join(scratch, "writer-task.txt");
  let next = 0;
  try {
    expect(
      (
        await policy.scheduler.execute({
          sessionId: "child",
          runId: "run",
          messageId: "message",
          callId: "task_write",
          environment: createTestEnvironment(writer),
          toolName: "write",
          params: { file_path: target, content: "shared task" },
        })
      ).status,
    ).toBe("success");
    for (const environment of [sibling, parent])
      expect(
        (
          await policy.scheduler.execute({
            sessionId: environment.sessionId,
            runId: "run",
            messageId: "message",
            callId: `read_${String(next++)}`,
            environment: createTestEnvironment(environment),
            toolName: "read",
            params: { file_path: target },
          })
        ).output,
      ).toContain("shared task");
    expect(policy.requests).toHaveLength(0);
    policy.respond("reject");
    expect(
      (
        await policy.scheduler.execute({
          sessionId: "other",
          runId: "run",
          messageId: "message",
          callId: "other_read",
          environment: createTestEnvironment(other),
          toolName: "read",
          params: { file_path: target },
        })
      ).status,
    ).toBe("rejected");
  } finally {
    await sandbox.dispose();
  }
});

it("reads ordinary external view_image without approval and records a tool failure on a text-only model", async () => {
  const workspace = path.join(root, "workspace");
  const storage = path.join(root, "owner");
  await fs.mkdir(workspace);
  await fs.mkdir(storage);
  const source = path.join(root, "external.gif");
  await fs.copyFile(
    new URL("../../../../tests/fixtures/media/first-red.gif", import.meta.url),
    source,
  );
  const sandbox = createHostLocalSandboxManager(workspace, {
    initialTrustedRoots: () =>
      Promise.resolve([{ kind: "session-storage", path: storage }]),
  });
  const policy = approvals();
  const environment = await sandbox.prepare("session");
  const call = {
    sessionId: "session",
    runId: "run",
    messageId: "message",
    callId: "first",
    toolName: "view_image",
    params: { file_path: source },
    environment: createTestEnvironment(environment),
  };
  try {
    const result = await policy.scheduler.execute(call);
    expect(result.status).toBe("success");
    expect(result.output).toContain("automatically extracted");
    expect(result.media).toHaveLength(1);
    expect(path.dirname(result.media?.[0].path ?? "")).toBe(
      path.join(storage, "tool-results", "images"),
    );
    expect(policy.requests).toHaveLength(0);
    const failed = await policy.scheduler.execute({
      ...call,
      callId: "second",
      mediaCapabilities: {
        image: "unsupported",
        audio: "unknown",
        video: "unknown",
      },
    });
    expect(failed.status).toBe("error");
    expect(failed.error?.message).toContain("does not support image");
    expect(failed.media).toBeUndefined();
  } finally {
    await sandbox.dispose();
  }
});

async function ownerFixture(): Promise<{
  workspace: string;
  records: string;
  marker: string;
  sandbox: ReturnType<typeof createHostLocalSandboxManager>;
  policy: ReturnType<typeof approvals>;
  tools: ReturnType<typeof createBuiltinTools>;
  call: (
    tool: string,
    params: Record<string, unknown>,
    session?: string,
    contextScopeId?: string,
  ) => Promise<ToolCallResult>;
}> {
  const workspace = path.join(root, "workspace");
  const owner = path.join(root, "owner");
  const fork = path.join(root, "fork");
  const records = path.join(owner, "tool-results");
  const marker = path.join(records, "marker.txt");
  await fs.mkdir(workspace);
  await fs.mkdir(path.join(fork, "tool-results"), { recursive: true });
  await fs.mkdir(records, { recursive: true });
  await fs.writeFile(marker, "recorded line");
  const sandbox = createHostLocalSandboxManager(workspace, {
    initialTrustedRoots: ({ sessionId }) =>
      Promise.resolve([
        ...(sessionId === "fork"
          ? [{ kind: "sessions" as const, path: owner }]
          : []),
        { kind: "session-storage", path: sessionId === "fork" ? fork : owner },
      ]),
  });
  const tools = createBuiltinTools();
  const policy = approvals(tools);
  policy.respond("reject");
  let counter = 0;
  async function call(
    toolName: string,
    params: Record<string, unknown>,
    sessionId = "owner",
    contextScopeId?: string,
  ): Promise<ToolCallResult> {
    const environment = await sandbox.prepare({ sessionId, contextScopeId });
    return await policy.scheduler.execute({
      toolName,
      params,
      environment: createTestEnvironment(environment),
      sessionId,
      contextScopeId,
      runId: "run",
      messageId: "message",
      callId: String(++counter),
    });
  }
  return { workspace, records, marker, sandbox, policy, tools, call };
}

it("returns 100 correct owner, child and side-chat reads without external approval, while a fork retains its own root", async () => {
  const { records, marker, call, sandbox, policy } = await ownerFixture();
  try {
    for (let i = 0; i < 100; i++) {
      const session = i % 3 === 1 ? "child" : "owner";
      const scope = i % 3 === 2 ? "side-chat" : undefined;
      const result = await call("read", { file_path: marker }, session, scope);
      expect(result).toMatchObject({
        status: "success",
        output: "1: recorded line",
      });
    }
    for (const [name, params] of [
      ["list", { path: records }],
      ["glob", { path: records, pattern: "*.txt" }],
      ["grep", { path: records, pattern: "recorded" }],
    ] as const) {
      const result = await call(name, params);
      expect(result.status).toBe("success");
      expect(result.output).toContain("marker.txt");
    }
    const picture = path.join(records, "input.gif");
    await fs.copyFile(
      new URL(
        "../../../../tests/fixtures/media/first-red.gif",
        import.meta.url,
      ),
      picture,
    );
    const photo = await call("view_image", { file_path: picture });
    expect(photo.status).toBe("success");
    expect(photo.media).toHaveLength(1);
    const media = photo.media?.[0];
    if (!media) throw new Error("Missing image snapshot");
    expect(path.dirname(media.path)).toBe(path.join(records, "images"));
    expect((await fs.stat(media.path)).size).toBe(media.byteLength);
    expect((await fs.readdir(records)).sort()).toEqual([
      "images",
      "input.gif",
      "marker.txt",
    ]);
    expect(policy.requests).toHaveLength(0);
    expect((await call("read", { file_path: marker }, "fork")).status).toBe(
      "rejected",
    );
    expect(policy.requests.map((r) => r.name)).toEqual(["read"]);
  } finally {
    await sandbox.dispose();
  }
});

it("uses each builtin's consumed field for approval, deny and the omitted search root", async () => {
  const { marker, records, workspace, call, sandbox, policy } =
    await ownerFixture();
  const outside = path.join(root, ".env");
  try {
    await fs.mkdir(outside);
    await fs.writeFile(path.join(workspace, "local.txt"), "local");
    for (const name of ["read", "view_image"]) {
      expect(
        (await call(name, { path: marker, file_path: outside })).status,
      ).toBe("rejected");
    }
    for (const name of ["list", "glob", "grep"]) {
      const pattern = name === "glob" ? "*.txt" : "local";
      expect(
        (await call(name, { path: outside, file_path: marker, pattern }))
          .status,
      ).toBe("rejected");
      const result = await call(name, { file_path: records, pattern });
      expect(result.status).toBe("success");
      expect(result.output).toContain("local.txt");
      policy.state.addSessionRule("owner", {
        tool: name,
        scope: "session",
        decision: "deny",
        pattern: records,
      });
      expect(
        (await call(name, { path: records, file_path: outside, pattern })).error
          ?.type,
      ).toBe("PermissionDeniedError");
    }
    expect(policy.requests.map((r) => r.name)).toEqual([
      "read",
      "view_image",
      "list",
      "glob",
      "grep",
    ]);
  } finally {
    await sandbox.dispose();
  }
});

it.each(["external_directory_read", "external_directory"])(
  "rejects recursive reads covered by a %s descendant deny after prior parent approval",
  async (tool) => {
    const { records, marker, call, sandbox, policy } = await ownerFixture();
    try {
      for (const suffix of [
        "-other/**",
        "/**/private/*.txt",
        "/secret*",
        "/**",
      ]) {
        policy.state.clearSession("owner");
        policy.state.addSessionRule("owner", {
          tool,
          scope: "session",
          decision: "allow",
          pattern: records + "/**",
        });

        policy.state.addSessionRule("owner", {
          tool,
          scope: "session",
          decision: "deny",
          pattern: records + suffix,
        });
        for (const name of ["list", "grep", "glob"]) {
          const result = await call(name, {
            path: records,
            pattern: name === "grep" ? "recorded" : "*.txt",
          });
          if (suffix.startsWith("-")) expect(result.status).toBe("success");
          else
            expect(result).toMatchObject({
              status: "rejected",
              error: { type: "PermissionDeniedError" },
            });
        }
        const single = await call("read", { file_path: marker });
        expect(single.status).toBe(suffix === "/**" ? "rejected" : "success");
      }
      expect(policy.requests).toHaveLength(0);
    } finally {
      await sandbox.dispose();
    }
  },
);

it("still enforces explicit approval and tool-level deny on a registered owner read", async () => {
  const { marker, call, sandbox, policy, tools } = await ownerFixture();
  try {
    const read = tools.find((t) => t.name === "read");
    if (!read) throw new Error("Missing builtin read");
    Object.defineProperty(read, "requireExplicitApproval", { value: true });
    expect((await call("read", { file_path: marker })).status).toBe("rejected");
    expect(policy.requests.map((info) => info.name)).toEqual(["read"]);
    policy.state.addSessionRule("owner", {
      tool: "read",
      scope: "session",
      decision: "deny",
    });
    expect((await call("read", { file_path: marker })).error?.type).toBe(
      "PermissionDeniedError",
    );
    expect(policy.requests).toHaveLength(1);
  } finally {
    await sandbox.dispose();
  }
});

it.each(["read", "view_image"])(
  "%s validates the opened handle before consuming any bytes",
  async (name) => {
    const { marker, records, call, sandbox, policy } = await ownerFixture();
    const other = path.join(records, "other");
    await fs.writeFile(other, "different file");
    // Simulate the OS returning a different file identity at open. This keeps the
    // test deterministic and exercises the actual tool's opened-handle check.
    const handle = await fs.open(other, "r");
    const close = vi.spyOn(handle, "close");
    const read = vi.spyOn(handle, "read");
    const open = vi.spyOn(fs, "open").mockResolvedValueOnce(handle);
    try {
      const result = await call(name, { file_path: marker });
      expect(result.error?.message).toContain(
        "changed before it could be opened",
      );
      const flags = open.mock.calls[0]?.[1];
      expect(typeof flags).toBe("number");
      if (process.platform !== "win32")
        expect(Number(flags) & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
      expect(read).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
      expect(policy.requests).toHaveLength(0);
    } finally {
      open.mockRestore();
      await handle.close();
      await sandbox.dispose();
    }
  },
);

it("asks before following file and directory redirects or an unverified results root", async () => {
  const { records, workspace, call, sandbox, policy } = await ownerFixture();
  try {
    const external = path.join(workspace, "example.txt");
    await fs.writeFile(external, "workspace fixture");
    const alias = path.join(records, "linked.txt");
    await fs.symlink(external, alias);
    for (const name of ["read", "view_image"]) {
      const result = await call(name, { file_path: alias });
      expect(result.status).toBe("rejected");
    }
    expect((await call("list", { path: records })).output).not.toContain(
      "linked.txt",
    );
    await fs.rename(records, records + "-original");
    await fs.symlink(workspace, records, "junction");
    const result = await call("list", { path: records });
    expect(result.status).toBe("rejected");
    expect(policy.requests.map((r) => r.name)).toEqual([
      "read",
      "view_image",
      "list",
    ]);
  } finally {
    await sandbox.dispose();
  }
});

it("applies a path deny to the caller's relative spelling as well as the resolved owner file", async () => {
  const { marker, workspace, policy, call, sandbox } = await ownerFixture();
  const relative = path.relative(workspace, marker);
  try {
    for (const pattern of [relative, marker]) {
      policy.state.clearSession("owner");
      policy.state.addSessionRule("owner", {
        tool: "external_directory_read",
        scope: "session",
        decision: "deny",
        pattern: pattern.replaceAll("\\", "/"),
      });
      expect(
        (await call("read", { file_path: relative, path: workspace })).error
          ?.type,
      ).toBe("PermissionDeniedError");
    }
    expect(policy.requests).toHaveLength(0);
  } finally {
    await sandbox.dispose();
  }
});

it("applies subtree denies to directory grep and exact-file denies to single-file grep", async () => {
  const { records, marker, call, sandbox, policy } = await ownerFixture();
  try {
    await fs.writeFile(path.join(records, "hidden.txt"), "recorded line");
    policy.state.addSessionRule("owner", {
      tool: "external_directory_read",
      scope: "session",
      decision: "deny",
      pattern: "**/hidden.txt",
    });
    const grep = (target: string): Promise<ToolCallResult> =>
      call("grep", { path: target, pattern: "recorded" });
    expect((await grep(marker)).output).toContain("recorded line");
    expect((await grep(records)).error?.type).toBe("PermissionDeniedError");
    expect((await grep(path.join(records, "hidden.txt"))).error?.type).toBe(
      "PermissionDeniedError",
    );
    expect(policy.requests).toHaveLength(0);
  } finally {
    await sandbox.dispose();
  }
});

it("reads dot-prefixed owner result names while traversal out of that owner still needs approval", async () => {
  const { records, call, sandbox, policy } = await ownerFixture();
  try {
    await fs.mkdir(path.join(records, "..notes"));
    for (const name of ["..report.txt", "..notes/result.txt"]) {
      const target = path.join(records, name);
      await fs.writeFile(target, "owner record");
      expect(await call("read", { file_path: target })).toMatchObject({
        status: "success",
        output: "1: owner record",
      });
    }
    expect(policy.requests).toHaveLength(0);
    const outside = path.join(records, "..", "escape");
    await fs.writeFile(outside, "other record");
    expect((await call("read", { file_path: outside })).status).toBe(
      "rejected",
    );
    expect(policy.requests.map((r) => r.name)).toEqual(["read"]);
  } finally {
    await sandbox.dispose();
  }
});

it("T06/T15 checks sensitive origins before all seven builtins and filters parent searches", async () => {
  const sandbox = createHostLocalSandboxManager(root);
  const policy = approvals();
  const environment = createTestEnvironment(await sandbox.prepare("session"));
  const file = path.join(root, ".env");
  const dir = path.join(root, ".ohbaby");
  await fs.mkdir(dir);
  await fs.writeFile(file, "secret_marker");
  await fs.writeFile(path.join(dir, "hidden"), "secret_marker");
  await fs.writeFile(path.join(root, ".env.example"), "visible_marker");
  const link = path.join(root, "template");
  await fs.symlink(file, link);
  const run = (
    toolName: string,
    params: Record<string, unknown>,
  ): Promise<ToolCallResult> =>
    policy.scheduler.execute({
      sessionId: "session",
      runId: "r",
      messageId: "m",
      callId: String(++id),
      environment,
      toolName,
      params,
    });
  let id = 0;
  try {
    policy.respond("reject");
    for (const name of [
      "read",
      "write",
      "edit",
      "view_image",
      "list",
      "glob",
      "grep",
    ]) {
      policy.state.addSessionRule("session", {
        tool: name,
        decision: "allow",
        scope: "session",
      });
      for (const target of [file, link]) {
        const result = await run(name, {
          file_path: target,
          path: ["list", "glob", "grep"].includes(name) ? dir : target,
          content: "changed",
          old_string: "secret",
          new_string: "changed",
          pattern: "marker",
        });
        expect(result.status, name).toBe("rejected");
        expect(policy.requests.at(-1)?.metadata.rememberable).toBe(false);
      }
    }
    expect(policy.requests).toHaveLength(14);
    expect(JSON.stringify(policy.requests)).not.toContain("secret_marker");
    const result = await run("grep", {
      path: root,
      pattern: "marker",
      include_ignored: true,
    });
    expect(result.status, result.error?.message).toBe("success");
    expect(result.output).not.toContain("secret_marker");
    expect(result.output).toContain("visible_marker");
    expect(await fs.readFile(file, "utf8")).toBe("secret_marker");
  } finally {
    await sandbox.dispose();
  }
});

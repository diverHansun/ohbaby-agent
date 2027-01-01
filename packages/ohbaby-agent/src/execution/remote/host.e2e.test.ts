import { toUiPermissionRequest } from "../../adapters/app-events/permission-projection.js";
import { InvalidPermissionChoiceError } from "../../permission/index.js";
import type { ReviewHook } from "../../permission/evaluator.js";
import * as outputGuard from "../../core/tool-scheduler/output-guard.js";
import * as sessionStorage from "../../services/session-storage.js";
import * as images from "../../services/prepare-image.js";
import { mkdirSync, renameSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createEnvironmentReminderProvider } from "../../services/reminder/environment.js";
import type { ReminderContext } from "../../services/reminder/index.js";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import {
  afterEach,
  beforeEach,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import type { ExecutionLease, ExecutionTarget } from "../types.js";
import { FileVersions } from "../../tools/utils/file-versions.js";
import { createToolHost } from "./host.test-utils.js";
import { binary, PipeFixture } from "./pipe.test-utils.js";
import { sshFiles } from "../../host/ssh-files.js";
import { remoteScratchPath } from "./scratch.js";
import { ExecError, type ExecClient } from "./client.js";
import { resultToToolState } from "../../core/lifecycle/lifecycle.js";
import {
  toolResultContent,
  serializeHistoryMessages,
} from "../../core/context/serializer.js";
import { createHash } from "node:crypto";
import { userInfo } from "node:os";
import {
  initDatabase,
  closeDatabase,
  getDatabase,
} from "../../services/database/index.js";
import {
  remoteWriteSummary,
  pendingRemoteWrites,
} from "../../services/remote-writes.js";
import { remoteFiles } from "./files.js";
import { extractFileOps } from "../../core/context/file-ops.js";
import { createBashTool } from "../../tools/bash.js";
import {
  trustedToolAdmission,
  withToolAdmission,
} from "../../core/tool-scheduler/tool-admission.js";
import { DIFF_INPUT_MAX_BYTES } from "../../tools/utils/mutation-budgets.js";
import { TargetBinding } from "../targets.js";
import { currentRoots } from "../../sandbox/facts.js";
import { TOOL_OUTPUT_MAX_BYTES } from "../../utils/truncate.js";

let execParams: Record<string, unknown> | undefined;
let client: ExecClient;
let writeFault: ExecClient["request"] | undefined;
let original: ExecClient["request"];
let fault: ExecClient["request"] | undefined;
let pipes: PipeFixture;
let host: string, root: string;
let selected: ExecutionTarget[];
let grant: AbortController;
let leases: number;
let acquired: string[];
let calls: string[];
let readModes: unknown[];
beforeEach(async () => {
  pipes = await PipeFixture.create();
  client = await pipes.connect();
  fault = undefined;
  host = join(pipes.root, "host");
  root = join(pipes.root, "pi");
  grant = new AbortController();
  acquired = [];
  calls = [];
  readModes = [];
  leases = 0;
  original = client.request.bind(client);
  writeFault = undefined;
  vi.spyOn(client, "request").mockImplementation((op, params, options) => {
    calls.push(op);
    if (op === "fs.read") readModes.push(params.mode);
    if (op === "exec") execParams = params;
    if (writeFault && op === "fs.writeAtomic")
      return writeFault(op, params, options);
    if (fault && op === "exec") return fault(op, params, options);
    return original(op, params, options);
  });
  function retain(): () => void {
    leases++;
    return () => {
      leases--;
    };
  }
  selected = await Promise.all(
    ["host", "pi", "test"].map(async (id) => {
      const root = join(pipes.root, id);
      await mkdir(root);
      await writeFile(join(root, "note.txt"), id);
      return {
        id,
        fsId: id === "host" ? "local" : "device-" + id,
        root,
        revoked: id === "pi" ? grant.signal : new AbortController().signal,
        acquire: (
          _signal: AbortSignal,
          check: () => void,
        ): Promise<ExecutionLease> => {
          acquired.push(id);
          return Promise.resolve({
            client,
            check,
            revoked: new AbortController().signal,
            retain,
            release: retain(),
          });
        },
      };
    }),
  );
});
afterEach(async () => {
  await pipes.close();
  expect(leases).toBe(0);
});
const note = { file_path: "note.txt" };
const metadataOps = ["fs.path", "fs.targetPaths", "fs.stat", "fs.pathStat"];

// A junction redirects a directory without the Windows file-symlink privilege.
// Keep the same file behind the alias and only fall back on that specific denial.
async function makeFileAlias(
  directory: string,
  name: string,
  alias: string,
): Promise<"file" | "junction"> {
  try {
    await symlink(join(directory, name), alias, "file");
    return "file";
  } catch (error) {
    if (
      process.platform !== "win32" ||
      (error as NodeJS.ErrnoException).code !== "EPERM"
    )
      throw error;
    await symlink(directory, alias, "junction");
    return "junction";
  }
}

const directoryLink = process.platform === "win32" ? "junction" : "dir";

it("A1 shows target parameters only in turns with execution targets", async () => {
  const { scheduler } = createToolHost(host, { list: () => selected });
  for (const hasExecutionTargets of [false, true, false]) {
    const tools = await scheduler.getAvailableTools({ hasExecutionTargets });
    for (const name of ["read", "bash"]) {
      const parameters = tools.find((t) => t.name === name)?.parameters;
      expect(parameters).toBeDefined();
      const props = parameters?.properties as Record<string, unknown>;
      expect(Object.hasOwn(props, "workspace")).toBe(hasExecutionTargets);
      expect(Object.hasOwn(props, "verify_write")).toBe(
        hasExecutionTargets && name === "read",
      );
    }
  }
});
it("A1 binds real reads per invocation without switching the host or inspecting bad targets", async () => {
  const { execute, scheduler } = createToolHost(host, { list: () => selected });
  expect((await execute("1", "read", note)).output).toBe("1: host");
  for (const id of ["pi", "test"]) {
    const result = await execute(id, "read", { ...note, workspace: id });
    expect(result.output, result.error?.message).toBe("1: " + id);
  }
  expect((await execute("2", "read", note)).output).toBe("1: host");
  grant.abort();
  calls.length = 0;
  for (const [index, workspace] of [
    null,
    undefined,
    "",
    "   ",
    "unknown",
    "pi",
  ].entries())
    expect(
      (await execute("bad" + String(index), "read", { workspace, ...note }))
        .status,
    ).toBe("error");
  scheduler.unregister("read");
  scheduler.register({
    name: "read",
    source: "builtin",
    category: "readonly",
    description: "extension",
    parametersJsonSchema: { type: "object" },
    execute: (_params, ctx) => ({ output: ctx.environment?.fs.id ?? "" }),
  });
  expect(
    (await execute("extension", "read", { workspace: "test" })).output,
  ).toBe("local");
  expect(acquired).toEqual(["pi", "test"]);
  expect(calls).toEqual([]);
});
it("S1 distinguishes an unavailable selection from an empty SSH workspace list", async () => {
  const { execute } = createToolHost(host, {
    defaultId: "pi",
    list: () => selected,
    ssh: () => ({ disconnected: false }),
  });
  const result = await execute("removed", "read", {
    ...note,
    workspace: "SECRET-removed",
  });
  expect(result.status).toBe("error");
  expect(result.error?.message).toContain("requested workspace is unavailable");
  expect(JSON.stringify(result)).not.toMatch(/SECRET|No valid SSH/);
  expect(acquired).toEqual([]);
  expect(calls).toEqual([]);
  expect((await execute("default", "read", note)).output).toBe("1: pi");
  const unpinned = createToolHost(host, {
    list: () => selected,
    ssh: () => ({ disconnected: false }),
  });
  const choose = await unpinned.execute("unpinned", "read", note);
  expect(choose.error?.message).toContain("Select a workspace");
  expect(choose.metadata?.sshCode).toBeUndefined();
  selected = [];
  const empty = await execute("empty", "read", note);
  expect(empty.error?.message).toContain("Select a workspace");
  expect(acquired).toEqual(["pi"]);
});
it("A1 leaves explicit host calls available while the turn default is offline", async () => {
  selected[1] = { ...selected[1], acquire: undefined };
  const { execute } = createToolHost(host, {
    defaultId: "pi",
    list: () => selected,
  });
  const offline = await execute("offline", "read", note);
  expect(offline.status).toBe("error");
  expect(offline.error?.message).toContain("workspace is unavailable");
  expect(offline.error?.message).not.toContain("remote request failed");
  expect(
    (await execute("host", "read", { ...note, workspace: "host" })).output,
  ).toBe("1: host");
  expect(calls).toEqual([]);
});
it("A2 releases a late lease exactly once and lets a second device run during acquisition", async () => {
  const { promise, resolve } = deferred();
  const acquire = selected[1].acquire?.bind(selected[1]);
  if (!acquire) throw new Error("Missing test lease");
  selected[1] = {
    ...selected[1],
    acquire: async (...args): Promise<ExecutionLease> => {
      await promise;
      return acquire(...args);
    },
  };
  const { request, scheduler } = createToolHost(host, { list: () => selected });
  const batch = scheduler.executeBatch({
    calls: [
      request("slow", "read", { workspace: "pi", ...note }),
      request("fast", "read", { workspace: "test", ...note }),
    ],
  });
  await expect.poll(() => calls.includes("fs.read")).toBe(true);
  grant.abort();
  const [a, b] = await batch;
  expect(a.status).toBe("error");
  expect(b.output).toBe("1: test");
  resolve();
  await expect.poll(() => acquired.length).toBe(2);
  expect(leases).toBe(0);
});
it("A2 a later alias read waits for an earlier writer on the same device", async () => {
  initDatabase({ dbPath: join(host, "host.db") });
  const notes = join(root, "notes");
  await mkdir(notes);
  await copyFile(join(root, "note.txt"), join(notes, "note.txt"));
  const link = await makeFileAlias(notes, "note.txt", join(root, "alias"));
  const { promise, resolve } = deferred();
  const acquire = selected[1].acquire?.bind(selected[1]);
  if (!acquire) throw new Error("Missing test lease");
  let first = true;
  selected[1] = {
    ...selected[1],
    acquire: async (...args): Promise<ExecutionLease> => {
      if (first) {
        first = false;
        await promise;
      }
      return acquire(...args);
    },
  };
  const { request, scheduler } = createToolHost(host, { list: () => selected });
  const batch = scheduler.executeBatch({
    calls: [
      request("slow", "write", {
        workspace: "pi",
        file_path: "notes/note.txt",
        content: "actual",
      }),
      request("alias", "read", {
        workspace: "pi",
        file_path: link === "file" ? "alias" : "alias/note.txt",
      }),
    ],
  });
  await expect.poll(() => calls.includes("fs.path")).toBe(true);
  expect(calls).not.toContain("fs.read");
  resolve();
  const [a, b] = await batch;
  expect(a.status, a.error?.message).toBe("success");
  expect(b.output, b.error?.message).toBe("1: actual");
});
it("S4 reads and previews an ordinary sibling without uploading", async () => {
  const { execute, manager } = createToolHost(host, { list: () => selected });
  const params = { workspace: "pi", file_path: join(host, "note.txt") };
  expect((await execute("outside", "read", params)).output).toBe("1: host");
  expect(manager.listPending()).toEqual([]);
  calls.length = 0;
  manager.state.setLevel("full-access");
  expect(
    (
      await execute("preview", "write", {
        ...params,
        content: "test",
        dry_run: true,
      })
    ).status,
  ).toBe("success");
  expect(calls).toContain("fs.read");
  expect(calls).not.toContain("fs.writeAtomic");
});

it("A3 removes an outstanding approval on revocation", async () => {
  const { execute, manager } = createToolHost(host, { list: () => selected });
  await writeFile(join(root, ".env"), "secret");
  const waiting = execute("sensitive", "read", {
    workspace: "pi",
    file_path: ".env",
  });
  await expect.poll(() => manager.listPending().length).toBe(1);
  const [pending] = manager.listPending();
  expect(pending.metadata.summary).toContain("pi (device-pi)");
  grant.abort();
  const revoked = await waiting;
  expect(revoked.status).toBe("error");
  expect(revoked.error?.message).toContain("stopped before execution");
  expect(revoked.error?.message).not.toContain("not sent");
  expect(manager.respond("host", pending.id, { type: "once" })).toBe("revoked");
  expect(calls).not.toContain("fs.read");
});

const denials = [
  ["os", "remote account cannot access"],
  ["constraint", "outside the allowed scope"],
  [undefined, "was denied"],
] as const;

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "S1 distinguishes a visible file from an open denied by the operating system",
  async () => {
    const locked = join(root, "locked.txt");
    await writeFile(locked, "do not read", { mode: 0 });
    const { execute, manager } = createToolHost(host, {
      defaultId: "pi",
      list: () => selected,
    });
    manager.state.setLevel("full-access");
    expect((await stat(locked)).isFile()).toBe(true);
    const read = await execute("file", "read", { file_path: "locked.txt" });
    expect(read.error?.message).toContain("remote account cannot access");
    expect(read.error?.message).toContain("EACCES");
    expect(read.metadata?.sshCode).toBeUndefined();
    expect(calls).toContain("fs.read");
    const command = await execute("cat", "bash", { command: "cat locked.txt" });
    expect(command.executionOutcome).toBe("error");
    expect(command.metadata?.exitCode).not.toBe(0);
    expect(command.output).toContain("locked.txt");
    expect(command.output).not.toContain("do not read");
    expect((await execute("continue", "read", note)).output).toBe("1: pi");
  },
);

it.each(denials)(
  "S1 keeps %s denial safe from workspace check through actual Read",
  async (origin, reason) => {
    const { execute, manager } = createToolHost(host, {
      defaultId: "pi",
      list: () => selected,
    });
    for (const stage of ["workspace", "preflight", "execution"] as const) {
      calls.length = 0;
      vi.spyOn(client, "request").mockImplementation((op, params, options) => {
        calls.push(op);
        if (
          stage === "workspace"
            ? op === "fs.pathStat"
            : stage === "preflight"
              ? op === "fs.path" && params.path !== root
              : op === "fs.read"
        )
          return Promise.reject(
            new ExecError(
              "EACCES",
              "SECRET_PASSWORD=leak ".repeat(5000),
              true,
              false,
              "/private/SECRET",
              "SECRET",
              undefined,
              origin,
            ),
          );
        return original(op, params, options);
      });
      const result = await execute(stage, "read", note);
      expect(result).toMatchObject({
        status: "error",
        callId: stage,
        error: { type: "ExecutionError" },
      });
      const message = result.error?.message ?? "";
      expect(message).toContain(reason);
      expect(message).toContain("Workspace pi · Read · EACCES");
      expect(message.includes("did not run")).toBe(stage !== "execution");
      expect(message).not.toContain("not sent");
      expect(result.metadata?.__hostErrorSummary).toBe(message.split("\n")[0]);
      expect(result.metadata?.sshCode).toBeUndefined();
      expect(result.metadata?.outputFile).toBeUndefined();
      expect(result.error?.details).toBeUndefined();
      const state = resultToToolState(result, note);
      const model = toolResultContent({
        id: "part",
        type: "tool",
        callId: stage,
        tool: "read",
        messageId: "msg",
        sessionId: "host",
        orderIndex: 0,
        state,
      });
      expect(model).toContain(reason);
      expect(model).not.toContain("__hostErrorSummary");
      expect(JSON.stringify({ result, state, model })).not.toContain("SECRET");
      expect(calls.filter((op) => op === "fs.read")).toHaveLength(
        stage === "execution" ? 1 : 0,
      );
      expect(manager.listPending()).toEqual([]);
    }
  },
);

it.runIf(process.platform === "linux")(
  "S5 gives the model and user the same snapshot identity warning without edit advice",
  async () => {
    // Simulate replacement between the final approval check and open.
    vi.spyOn(client, "request").mockImplementation((op, params, options) =>
      original(
        op,
        op === "fs.readSnapshot"
          ? { ...params, expectedDeviceInode: { dev: "0", ino: "0" } }
          : params,
        options,
      ),
    );
    const target = { file_path: "/proc/cpuinfo" };
    const { execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => selected,
    });
    const result = await execute("snapshot-conflict", "read", target);
    const summary =
      "The snapshot target changed. Read it again for a new sample.";
    expect(result.metadata?.__hostErrorSummary).toBe(summary);
    expect(result.error?.message).toBe(
      summary +
        "\nWorkspace pi · Read · VERSION_CONFLICT. The operation failed during execution.",
    );
    const model = toolResultContent({
      id: "part",
      type: "tool",
      callId: result.callId,
      tool: "read",
      messageId: "msg",
      sessionId: "host",
      orderIndex: 0,
      state: resultToToolState(result, target),
    });
    expect(model).toContain(summary);
    expect(model).not.toMatch(/edit/i);
  },
);

it.each(denials)(
  "S1 reports created parents separately from a %s write refusal",
  async (origin, reason) => {
    initDatabase({ dbPath: join(host, "host.db") });
    const { execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => selected,
    });
    writeFault = (): Promise<never> =>
      Promise.reject(
        new ExecError(
          "EACCES",
          "SECRET_TOKEN=leak",
          true,
          false,
          "/SECRET",
          "SECRET",
          undefined,
          origin,
        ),
      );
    const result = await execute("parents", "write", {
      file_path: "sub/file",
      content: "hello",
    });
    expect(result.error?.message).toContain(reason);
    expect(result.error?.message).toContain("Parent directories created");
    expect(result.metadata?.directoriesCreated).toBe(true);
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(await readdir(join(root, "sub"))).toEqual([]);
    expect(pendingRemoteWrites("host")).toEqual([]);
  },
);

it("S1 treats peer codes as data, never login or display instructions", async () => {
  const { execute } = createToolHost(host, {
    defaultId: "pi",
    list: () => selected,
  });
  for (const code of ["PASSWORD_REQUIRED", "DISCONNECTED", "SECRET_UNKNOWN"]) {
    vi.spyOn(client, "request").mockRejectedValueOnce(
      new ExecError(code, "SECRET", true),
    );
    const result = await execute(
      code === "SECRET_UNKNOWN" ? "unknown" : code,
      "read",
      note,
    );
    expect(result.status).toBe("error");
    expect(result.metadata?.sshCode).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("SECRET");
  }
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

it.skipIf(process.platform === "win32")(
  "B1 starts the target shell with its own cwd and environment delta",
  async () => {
    selected[1] = {
      ...selected[1],
      env: { MARK: "hello", EMPTY: "", REMOVED_BY_EXEC: undefined },
    };
    await mkdir(join(root, "with spaces"));
    const { execute, manager, store } = createToolHost(host, {
      list: () => selected,
    });
    manager.state.setLevel("full-access");
    const result = await execute("shell", "bash", {
      workspace: "pi",
      cwd: "with spaces",
      command:
        'pwd && printf "%s|%s|%s" "$MARK" "${EMPTY-x}" "${REMOVED_BY_EXEC-x}"',
    });
    expect(result.status, result.error?.message).toBe("success");
    expect(result.output).toContain(join(root, "with spaces"));
    expect(result.output).toContain("hello||x");
    expect(execParams).toMatchObject({
      root,
      file: client.info.shellPath,
      cwd: join(root, "with spaces"),
      env: { MARK: "hello", EMPTY: "", REMOVED_BY_EXEC: null },
    });
    expect(store.listByOwner("host", null)[0]).toMatchObject({
      remoteWorkspace: "pi",
      workspaceKey: host,
      exitCode: 0,
      outputComplete: true,
      cleanup: "confirmed",
    });
  },
);
it("B1 keeps file tools usable when the target has no interpreter", async () => {
  vi.spyOn(client, "info", "get").mockReturnValue({
    ...client.info,
    shellPath: null,
  });
  const { execute } = createToolHost(host, {
    defaultId: "pi",
    list: () => selected,
  });
  const result = await execute("noshell", "bash", { command: "pwd" });
  expect(result.error?.message).toContain("did not run");
  expect(result.error?.message).not.toContain("workspace check failed");
  expect(calls).not.toContain("exec");
  expect((await execute("read", "read", note)).output).toBe("1: pi");
});

it.each([
  ["before registration completes", 1, false],
  ["before registration completes", 0, true],
  ["during the foreground wait", 1, false],
  ["after output closed", 0, true],
  ["before exit", null, false],
] as const)(
  "S1 keeps foreground facts on cancellation %s (exit %s, EOF %s)",
  async (phase, exitCode, eof) => {
    const { scheduler, request, manager, registry, store } = createToolHost(
      host,
      {
        defaultId: "pi",
        list: () => selected,
      },
    );
    manager.state.setLevel("full-access");
    const wait = vi.spyOn(registry, "waitForForeground");
    const stop = new AbortController();
    const receipt = deferred();
    const settled = vi.fn().mockResolvedValue(undefined);
    const output = eof
      ? "begin" + "界".repeat(85000) + "known output"
      : "known output";
    fault = async (_op, _params, options): Promise<never> => {
      options?.onEvent?.("stdout", {
        base64: Buffer.from(output).toString("base64"),
      });
      if (exitCode !== null)
        options?.onEvent?.("exit", { exitCode, signal: null });
      if (eof) options?.onEvent?.("outputClosed", { outputComplete: true });
      if (phase === "before registration completes") stop.abort();
      await receipt.promise;
      throw new ExecError("DISCONNECTED", "SECRET", true, true);
    };
    const input = { command: "pwd", auto_background: false };
    const pending = scheduler.executeBatch({
      calls: [{ ...request("stop-bash", "bash", input), signal: stop.signal }],
      observer: {
        onCallState: vi.fn().mockResolvedValue(undefined),
        onCallSettled: settled,
      },
    });
    if (phase !== "before registration completes") {
      await expect.poll(() => wait.mock.calls.length).toBe(1);
      stop.abort();
    }
    const [result] = await pending;
    const delivered = JSON.stringify(result);
    receipt.resolve();
    await expect.poll(() => leases).toBe(0);
    expect(result.status).toBe("cancelled");
    expect(result.output).toContain("known output");
    expect(result.output).not.toContain("already returned");
    expect(result.metadata?.exitCode ?? null).toBe(exitCode);
    const complete = eof
      ? true
      : phase === "before registration completes"
        ? false
        : null;
    expect(result.metadata?.outputComplete).toBe(complete);
    expect(result.output).toContain(
      complete === null
        ? "output completeness unconfirmed"
        : complete
          ? "output complete"
          : "output incomplete",
    );
    expect(result.metadata?.command).toBeUndefined();
    expect(result.metadata?.cwd).toBeUndefined();
    expect(result.output).toContain("cleanup");
    if (exitCode !== null)
      expect(result.output).toContain("exit " + String(exitCode));
    else expect(result.output).toContain("exit unknown");
    const state = resultToToolState(result, input);
    const model = toolResultContent({
      id: "part",
      sessionId: "host",
      messageId: "msg",
      orderIndex: 0,
      type: "tool",
      tool: "bash",
      callId: result.callId,
      state,
    });
    expect(model).toContain("known output");
    expect(model).toContain("Tool execution aborted by user");
    if (exitCode === 1) expect(model).toContain("Exit code: 1");
    if (eof) {
      expect(Buffer.byteLength(result.output ?? "")).toBeLessThanOrEqual(
        TOOL_OUTPUT_MAX_BYTES,
      );
      expect(Buffer.byteLength(model)).toBeLessThanOrEqual(
        TOOL_OUTPUT_MAX_BYTES,
      );
      expect(model).toContain("begin");
      expect(result.metadata?.truncated).toBe(true);
    }
    expect(JSON.stringify(result)).toBe(delivered);
    expect(settled).toHaveBeenCalledOnce();
    expect(store.get(String(result.metadata?.jobId))).toMatchObject({
      exitCode,
    });
    expect(calls.filter((op) => op === "exec")).toHaveLength(1);
  },
);

it.each(["unsent", "unknown", "exited", "failed"])(
  "B2 projects one original tool message after %s",
  async (phase) => {
    const { execute, manager, store } = createToolHost(host, {
      defaultId: "pi",
      list: () => selected,
    });
    manager.state.setLevel("full-access");
    fault = (_op, _params, options): Promise<never> => {
      if (phase !== "unsent")
        options?.onEvent?.("stdout", {
          base64: Buffer.from("known output").toString("base64"),
        });
      if (phase === "exited" || phase === "failed")
        options?.onEvent?.("exit", {
          exitCode: phase === "exited" ? 0 : 1,
          signal: null,
        });
      return Promise.reject(
        new ExecError(
          "DISCONNECTED",
          "pipe lost",
          phase !== "unsent",
          phase !== "unsent",
        ),
      );
    };
    const input = { command: "pwd" };
    const result = await execute(phase, "bash", input);
    const messages = serializeHistoryMessages([
      {
        info: {
          id: "message",
          sessionId: "host",
          role: "assistant",
          agent: "main",
          time: { created: 1 },
          finish: "tool_calls",
        },
        parts: [
          {
            id: "part",
            messageId: "message",
            sessionId: "host",
            orderIndex: 0,
            type: "tool",
            tool: "bash",
            callId: result.callId,
            state: resultToToolState(result, input),
          },
        ],
      },
    ]).filter((m) => m.role === "tool");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      callId: phase,
      ...(phase === "exited" || phase === "failed" ? {} : { isError: true }),
    });
    expect(messages[0].content).toContain("Workspace pi");
    expect(messages[0].content).toContain(
      phase === "exited"
        ? "exit 0"
        : phase === "failed"
          ? "exit 1"
          : phase === "unsent"
            ? "not sent"
            : "outcome unknown",
    );
    if (phase !== "unsent")
      expect(messages[0].content).toContain("known output");
    expect(result.status).toBe(
      phase === "exited" || phase === "failed" ? "success" : "error",
    );
    if (phase === "failed") expect(result.executionOutcome).toBe("error");
    expect(calls.filter((op) => op === "exec")).toHaveLength(1);
    await expect.poll(() => leases).toBe(0);
    expect(store.listByOwner("host", null)[0]).toMatchObject({
      status:
        phase === "exited"
          ? "completed"
          : phase === "unsent" || phase === "failed"
            ? "failed"
            : "lost",
      outputComplete: false,
      cleanup: phase === "unsent" ? "confirmed" : "unconfirmed",
    });
    expect((await execute("verify", "read", note)).status).toBe("success");
  },
);
it.each([
  ["rejected", "failed", null, false, "confirmed"],
  ["not-sent", "failed", null, false, "confirmed"],
  ["unknown", "lost", null, false, "unconfirmed"],
  ["disconnected", "completed", 0, false, "unconfirmed"],
  ["disconnected", "failed", 1, true, "unconfirmed"],
] as const)(
  "S1 keeps a single background job after %s (%s, exit %s)",
  async (delivery, status, exitCode, outputComplete, cleanup) => {
    const { execute, manager, store, registry } = createToolHost(host, {
      defaultId: "pi",
      list: () => selected,
    });
    manager.state.setLevel("full-access");
    const pending = deferred();
    fault = async (_op, _params, options): Promise<never> => {
      await pending.promise;
      if (exitCode !== null)
        options?.onEvent?.("exit", { exitCode, signal: null });
      if (outputComplete)
        options?.onEvent?.("outputClosed", { outputComplete });
      throw new ExecError(
        delivery === "rejected" ? "EACCES" : "DISCONNECTED",
        "SECRET",
        delivery !== "not-sent",
        cleanup === "unconfirmed",
        "/SECRET",
        "SECRET",
        undefined,
        "os",
      );
    };
    const result = await execute("job", "bash", {
      command: "pwd",
      run_in_background: true,
    });
    pending.resolve();
    const jobId = String(result.metadata?.jobId);
    expect(result.status, result.error?.message).toBe("success");
    await expect.poll(() => store.get(jobId)?.status).toBe(status);
    await expect.poll(() => leases).toBe(0);
    const record = store.get(jobId);
    expect(record).toMatchObject({
      remoteDelivery: delivery,
      status,
      exitCode,
      outputComplete,
      cleanup,
    });
    const snapshot = registry.get(jobId, "host");
    if (delivery === "rejected") expect(snapshot.output).toContain("EACCES");
    expect(JSON.stringify({ result, record, snapshot })).not.toContain(
      "SECRET",
    );
    expect(calls.filter((op) => op === "exec")).toHaveLength(1);
  },
);

it("S1 sanitizes a launch refusal before job persistence and foreground delivery", async () => {
  const { execute, manager, store } = createToolHost(host, {
    defaultId: "pi",
    list: () => selected,
  });
  manager.state.setLevel("full-access");
  fault = (): Promise<never> =>
    Promise.reject(
      new ExecError(
        "EACCES",
        "SECRET",
        true,
        false,
        "/SECRET",
        "SECRET",
        undefined,
        "constraint",
      ),
    );
  const result = await execute("rejected", "bash", { command: "pwd" });
  const jobs = store.listByOwner("host", null);
  expect(result.status).toBe("error");
  expect(result.error?.message).toContain("outside the allowed scope");
  expect(result.error?.message).toContain("launch rejected");
  expect(result.metadata?.__hostErrorSummary).toBe(
    result.error?.message.split("\n")[0],
  );
  expect(result.metadata?.sshCode).toBeUndefined();
  expect(jobs).toHaveLength(1);
  expect(jobs[0].error).toContain("EACCES");
  expect(JSON.stringify({ result, jobs })).not.toContain("SECRET");
});

it.skipIf(process.platform === "win32")(
  "S1 preserves program errors and the actual exit of the pipeline",
  async () => {
    const { execute, manager } = createToolHost(host, {
      defaultId: "pi",
      list: () => selected,
    });
    manager.state.setLevel("full-access");
    // Verify fixed PATH and executable probes separately from the two original launches.
    const executableChecks: unknown[] = [];
    const launched: unknown[] = [];
    const probes: unknown[] = [];
    fault = (op, params, options): ReturnType<ExecClient["request"]> => {
      if (params.file === "/usr/bin/printenv") probes.push(params.args);
      else if (params.file === "/bin/test") executableChecks.push(params.args);
      else launched.push([params.file, params.args]);
      return original(op, params, options);
    };
    const failed = await execute("status", "bash", {
      command: "printf 'device permission denied' >&2; exit 1",
    });
    expect(failed).toMatchObject({
      status: "success",
      executionOutcome: "error",
      metadata: { exitCode: 1, outputComplete: true },
    });
    expect(failed.output).toContain("device permission denied");
    const piped = await execute("piped", "bash", {
      command: "ohbaby_missing_s1_command | head",
    });
    expect(piped).toMatchObject({
      status: "success",
      executionOutcome: "success",
      metadata: { exitCode: 0 },
    });
    expect(piped.output).toContain("ohbaby_missing_s1_command");
    for (const args of probes) expect(args).toEqual(["PATH"]);
    for (const args of executableChecks)
      expect(args).toEqual(["-x", expect.stringMatching(/^\/.*\/head$/u)]);
    expect(launched).toEqual([
      [
        client.info.shellPath,
        ["-lc", "printf 'device permission denied' >&2; exit 1"],
      ],
      [client.info.shellPath, ["-lc", "ohbaby_missing_s1_command | head"]],
    ]);
  },
);

it.skipIf(process.platform === "win32")(
  "B4 disconnects only one root session even with a shared client",
  async () => {
    const disconnect = new AbortController();
    selected[1] = { ...selected[1], disconnected: disconnect.signal };
    const a = createToolHost(host, { defaultId: "pi", list: () => selected });
    const b = createToolHost(host, {
      defaultId: "pi",
      list: () => [{ ...selected[1], disconnected: undefined }],
    });
    a.manager.state.setLevel("full-access");
    b.manager.state.setLevel("full-access");
    const job = await a.execute(
      "A",
      "bash",
      { command: "sleep 30", run_in_background: true },
      "a",
    );
    expect(job.status, job.error?.message).toBe("success");
    const id = String(job.metadata?.jobId);
    disconnect.abort();
    const other = await b.execute(
      "B",
      "bash",
      { command: "pwd", run_in_background: true },
      "b",
    );
    expect(other.status, other.error?.message).toBe("success");
    await expect.poll(() => leases).toBe(0);
    expect(a.store.get(id)).toMatchObject({
      status: "cancelled",
      noticeState: "suppressed",
    });
    expect(a.store.listWakeableNoticeSessions()).toEqual([]);
    expect(b.store.listWakeableNoticeSessions()).toEqual(["b"]);
    expect(
      (await a.execute("check", "task", { action: "output", job_id: id }, "a"))
        .status,
    ).toBe("success");
    expect((await a.execute("retry", "read", note, "a")).status).toBe("error");
    selected[1] = {
      ...selected[1],
      disconnected: new AbortController().signal,
    };
    expect((await a.execute("restore", "read", note, "a")).status).toBe(
      "success",
    );
  },
);

it("keeps listening to the selected local grant during execution", async () => {
  const revoke = new AbortController();
  selected[0] = { ...selected[0], revoked: revoke.signal };
  const { scheduler, request } = createToolHost(host, { list: () => selected });
  const call = request("local", "read", { ...note, workspace: "host" });
  if (!call.environment) throw new Error("Missing test environment");
  const started = deferred();
  const page = vi
    .spyOn(call.environment.fs, "readPage")
    .mockImplementation(({ signal }) => {
      started.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(new Error("stopped"));
          },
          { once: true },
        );
      });
    });
  try {
    const reading = scheduler.execute(call);
    await started.promise;
    revoke.abort();
    expect((await reading).status).toBe("error");
    expect(page).toHaveBeenCalledOnce();
  } finally {
    page.mockRestore();
  }
});

const locks: string[] = [];
afterEach(async () => {
  closeDatabase();
  for (const path of locks.splice(0)) await rm(path, { force: true });
});
async function trackCommitLock(
  relative: string,
  directory = root,
): Promise<void> {
  const key = await remoteFiles(client, {
    root: directory,
    fsId: "device-pi",
  }).resourcePath(join(directory, relative));
  const name = createHash("sha256").update(key).digest("hex") + ".lock";
  const path = join(
    userInfo().homedir,
    ".ohbaby",
    "execute",
    "commit-locks",
    name,
  );
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  locks.push(path);
}

it("C1 searches on the target and keeps ordinary results free of restricted text", async () => {
  const { execute } = createToolHost(host, { list: () => selected });
  await writeFile(join(root, ".env"), "needle secret");
  await writeFile(join(root, "test.txt"), "needle public");
  for (const [tool, params] of [
    ["list", {}],
    ["grep", { pattern: "needle" }],
    ["glob", { pattern: "**/*.txt" }],
  ] as const) {
    const result = await execute(tool, tool, { ...params, workspace: "pi" });
    expect(result.status, result.error?.message).toBe("success");
    expect(result.output).toContain("test.txt");
    expect(result.output).not.toContain("secret");
    expect(result.metadata?.workspace).toBe("pi");
  }
  expect(calls).not.toContain("fs.read");
});
it("C1 keeps cursors tied to the original workspace grant", async () => {
  const { execute } = createToolHost(host, { list: () => selected });
  await writeFile(join(root, "note.txt"), "x\r\ny\n");
  const page = await execute("start", "read", {
    ...note,
    workspace: "pi",
    limit: 1,
  });
  const cursor = page.metadata?.nextCursor;
  expect(typeof cursor).toBe("string");
  selected.push({
    ...selected[1],
    id: "alias",
    revoked: new AbortController().signal,
  });
  expect(
    (await execute("wrong", "read", { ...note, workspace: "alias", cursor }))
      .status,
  ).toBe("error");
  expect(
    (await execute("continue", "read", { ...note, workspace: "pi", cursor }))
      .output,
  ).toBe("2: y");
  grant.abort();
  selected[1] = { ...selected[1], revoked: new AbortController().signal };
  const stale = await execute("stale", "read", {
    ...note,
    workspace: "pi",
    cursor,
  });
  expect(stale.status).toBe("error");
});
it("S2 directs a stale Read cursor to restart without the cursor", async () => {
  const { execute } = createToolHost(host, {
    defaultId: "pi",
    list: () => [selected[1]],
  });
  const file = join(root, "note.txt");
  await writeFile(file, "start\nnext");
  const page = await execute("start", "read", { ...note, limit: 1 });
  const cursor = page.metadata?.nextCursor;
  expect(typeof cursor).toBe("string");
  await writeFile(file, "new");
  const stale = await execute("resume", "read", { ...note, cursor });
  expect(stale.status).toBe("error");
  expect(stale.error?.message).toMatch(/without.*cursor/iu);
  expect((await execute("restart", "read", note)).output).toBe("1: new");
});
it("C1/C2 commits the approved version with its BOM, never preparing local history", async () => {
  const db = initDatabase({ dbPath: join(host, "host.db") });
  const prepare = vi.fn();
  const { execute } = createToolHost(
    host,
    { defaultId: "pi", list: () => selected },
    { fileHistory: { prepare } },
  );
  const path = join(root, "note.txt");
  await writeFile(path, "\uFEFFone\r\ntwo\r\n");
  await trackCommitLock("note.txt");
  const edit = await execute("edit", "edit", {
    ...note,
    old_string: "one",
    new_string: "ONE",
  });
  expect(edit.status, edit.error?.message).toBe("success");
  expect(await readFile(path, "utf8")).toBe("\uFEFFONE\r\ntwo\r\n");
  const history = extractFileOps([
    {
      info: {
        id: "message",
        sessionId: "host",
        role: "assistant",
        agent: "main",
        time: { created: 1 },
      },
      parts: [
        {
          id: "part",
          messageId: "message",
          sessionId: "host",
          orderIndex: 0,
          type: "tool",
          tool: "edit",
          callId: "edit",
          state: resultToToolState(edit, note),
        },
      ],
    },
  ]);
  expect(history.fileOps.modified).toEqual(["[device-pi] " + path]);
  const dry = await execute("dry", "write", {
    ...note,
    content: "preview",
    dry_run: true,
  });
  expect(dry.status).toBe("success");
  expect(remoteWriteSummary(db, "host")).toEqual({ retained: 1, pending: 0 });
  expect(prepare).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual(["note.txt"]);
  expect(calls.filter((op) => op === "fs.writeAtomic")).toHaveLength(1);
});
it.each([true, false])(
  "C2 fails a first Write if the approved target changes (exists=%s)",
  async (exists) => {
    initDatabase({ dbPath: join(host, "host.db") });
    const path = join(root, ".env");
    if (exists) await writeFile(path, "original");
    const { execute, manager } = createToolHost(host, {
      defaultId: "pi",
      list: () => selected,
    });
    const waiting = execute("first", "write", {
      file_path: ".env",
      content: "replacement",
    });
    await expect.poll(() => manager.listPending().length).toBe(1);
    await writeFile(path, "editor");
    manager.respond("host", manager.listPending()[0].id, { type: "once" });
    const result = await waiting;
    expect(result.status).toBe("error");
    expect(result.error?.message).toContain("approved version changed");
    expect(await readFile(path, "utf8")).toBe("editor");
    expect(calls).not.toContain("fs.writeAtomic");
  },
);
it("C2 records directory creation separately when registration fails", async () => {
  const db = initDatabase({ dbPath: join(host, "host.db") });
  db.exec("DROP TABLE remote_write");
  const { execute } = createToolHost(host, { list: () => selected });
  const result = await execute("fail", "write", {
    workspace: "pi",
    file_path: "a/b/note.txt",
    content: "x",
  });
  expect(result.error?.message).toContain("Parent directories created");
  expect(await readdir(join(root, "a/b"))).toEqual([]);
  expect(calls).not.toContain("fs.writeAtomic");
});
it("C3 keeps only unknown attempts across restart, verifies complete bytes on explicit read", async () => {
  const dbPath = join(host, "host.db");
  initDatabase({ dbPath });
  const { execute } = createToolHost(host, { list: () => selected });
  await trackCommitLock("note.txt");
  const first = await execute("good", "write", {
    ...note,
    workspace: "pi",
    content: "first",
  });
  expect(first.status, first.error?.message).toBe("success");
  const content = "changed".repeat(175000);
  writeFault = async (op, params, options): Promise<never> => {
    expect(pendingRemoteWrites("host")).toHaveLength(1);
    // The daemon commits, but the host under test never observes the receipt.
    await original(op, params, { ...options, writeProgress: undefined });
    throw new ExecError("DISCONNECTED", "lost", true, true);
  };
  const result = await execute("lost", "write", {
    ...note,
    workspace: "pi",
    content,
  });
  expect(result.status).toBe("error");
  expect(result.output).toContain("Outcome unknown");
  expect(result.output).toContain("Do not replay");
  expect(result.error?.message).not.toContain("Outcome unknown");
  expect(await readFile(join(root, "note.txt"), "utf8")).toBe(content);
  closeDatabase();
  const db = initDatabase({ dbPath });
  expect(remoteWriteSummary(db, "host")).toEqual({ retained: 1, pending: 1 });
  const [row] = pendingRemoteWrites("host");
  expect(result.output).toContain(row.id);
  expect(result.error?.message).not.toContain(row.id);
  const state = resultToToolState(result, note);
  if (state.status !== "error") throw new Error("Expected failed write");
  expect(state.output).toBe(result.output);
  const model = toolResultContent({
    id: "part",
    sessionId: "host",
    messageId: "msg",
    orderIndex: 0,
    type: "tool",
    tool: "write",
    callId: result.callId,
    state,
  });
  expect(model.split(row.id)).toHaveLength(2);
  expect(model).toContain("Do not replay");
  const reminder = createEnvironmentReminderProvider();
  const context = {
    sessionId: "host",
    isSubagent: false,
    history: [],
    protectedInputs: [],
    environment: {
      cwd: host,
      platform: process.platform,
      date: "today",
      isGitRepo: false,
    },
    targets: { defaultId: "pi", list: (): ExecutionTarget[] => selected },
  };
  const active: ReminderContext = {
    ...context,
    runId: "run",
    fullHistory: [
      {
        info: {
          id: "message",
          sessionId: "host",
          runId: "run",
          role: "assistant",
          agent: "main",
          time: { created: 1 },
        },
        parts: [
          {
            id: "part",
            sessionId: "host",
            messageId: "message",
            orderIndex: 0,
            type: "tool",
            tool: "write",
            callId: "lost",
            state: { status: "running", input: {} },
          },
        ],
      },
    ],
  };
  const running = await reminder.collect(active);
  expect(running?.text).not.toContain(row.id);
  // After reopening the database, even a stale running tool in history
  // must not hide the original verification id from a subsequent run.
  const restarted = await reminder.collect({ ...active, runId: "next" });
  expect(restarted?.text).toContain("verify_write=" + row.id);
  const other = await reminder.collect({
    ...context,
    fullHistory: [],
    targets: {
      ssh: () => ({ disconnected: false }),
      list: () => [{ ...selected[1], fsId: "another-fs", root: host }],
    },
  });
  expect(other?.text).toContain(row.id);
  expect(other?.text).not.toContain(row.path);
  expect(other?.text).not.toContain("verify_write=");
  expect(
    JSON.stringify(db.prepare("SELECT * FROM remote_write").all()),
  ).not.toContain("changed");
  const verify = { ...note, verify_write: row.id };
  const reads = calls.filter((op) => op === "fs.read").length;
  const skipped = await execute("wrong", "read", {
    ...verify,
    workspace: "test",
  });
  expect(skipped.status).toBe("error");
  expect(calls.filter((op) => op === "fs.read")).toHaveLength(reads);
  await rename(join(root, "note.txt"), join(root, "moved.txt"));
  const absent = await execute("absent", "read", {
    ...verify,
    workspace: "pi",
  });
  expect(absent.output).toContain("original path does not exist");
  expect(absent.output).toContain("outcome remains unknown");
  expect(absent.output).toContain("Do not replay");
  expect(pendingRemoteWrites("host")).toHaveLength(1);
  expect(calls.filter((op) => op === "fs.read")).toHaveLength(reads);
  await rename(join(root, "moved.txt"), join(root, "note.txt"));
  await writeFile(join(root, "note.txt"), "?" + content.slice(1));
  const mismatch = await execute("wrong-bytes", "read", {
    ...verify,
    workspace: "pi",
  });
  expect(mismatch.output).toContain("differ");
  expect(pendingRemoteWrites("host")).toHaveLength(1);
  await writeFile(join(root, "note.txt"), content);
  const check = await execute("check", "read", { ...verify, workspace: "pi" });
  expect(check.output, check.error?.message).toContain("match exactly");
  const checkedAgain = await execute("checked-again", "read", {
    ...verify,
    workspace: "pi",
  });
  expect(checkedAgain.output).toContain("previously verified");
  expect(calls.filter((op) => op === "fs.read")).toHaveLength(reads + 4);
  expect(remoteWriteSummary(db, "host")).toEqual({ retained: 2, pending: 0 });
  expect(calls.filter((op) => op === "fs.writeAtomic")).toHaveLength(2);
});
it.each([
  "cancel",
  "timeout",
  "revoked",
  "late-success",
  "late-failure",
  "before-send",
  "confirmed",
] as const)(
  "S1 settles one write result with the facts available at %s",
  async (phase) => {
    const db = initDatabase({ dbPath: join(host, "host.db") });
    const targets = {
      defaultId: "pi",
      list: (): ExecutionTarget[] => selected,
    };
    const { request, scheduler } = createToolHost(
      host,
      targets,
      phase === "timeout"
        ? { config: { timeout: { byTool: { write: 500 } } } }
        : {},
    );
    const stop = new AbortController();
    const late = deferred();
    const settled = vi.fn().mockResolvedValue(undefined);
    const input = { file_path: "parent/file.txt", content: "payload" };
    await trackCommitLock(input.file_path);
    writeFault = async (
      op,
      params,
      options,
    ): ReturnType<ExecClient["request"]> => {
      const progress = options?.writeProgress;
      if (!progress) throw new Error("Missing progress");
      if (phase === "confirmed") {
        const receipt = await original(op, params, options);
        progress.metadataWarning =
          "Change committed, post-write metadata unavailable.";
        stop.abort();
        return receipt;
      }
      if (phase !== "before-send") progress.status = "submitted";
      if (phase === "revoked") grant.abort();
      if (phase !== "timeout") stop.abort();
      await late.promise;
      if (phase === "late-success")
        return original(op, params, { ...options, signal: undefined });
      if (phase === "late-failure") {
        progress.status = "rejected";
        throw new ExecError("VERSION_CONFLICT", "SECRET", true, false);
      }
      throw new ExecError(
        "DISCONNECTED",
        "SECRET",
        phase !== "before-send",
        phase !== "before-send",
      );
    };
    const [result] = await scheduler.executeBatch({
      calls: [
        { ...request("interrupted", "write", input), signal: stop.signal },
      ],
      observer: {
        onCallState: vi.fn().mockResolvedValue(undefined),
        onCallSettled: settled,
      },
    });
    const [row] = pendingRemoteWrites("host");
    late.resolve();
    await expect.poll(() => leases).toBe(0);
    expect(result.callId).toBe("interrupted");
    expect(result.error?.type).toBe(
      phase === "timeout" ? "TimeoutError" : "CancelledError",
    );
    expect(result.output).toContain("Parent directories created.");
    expect(result.output).not.toMatch(
      /SECRET|before the run was stopped|disconnected|connection.*closed/i,
    );
    const state = resultToToolState(result, input);
    const model = toolResultContent({
      id: "part",
      messageId: "msg",
      sessionId: "host",
      type: "tool",
      tool: "write",
      orderIndex: 0,
      callId: result.callId,
      state,
    });
    if (phase === "confirmed" || phase === "before-send") {
      expect(result.output).toContain(
        phase === "confirmed" ? "File committed" : "not committed",
      );
      expect(result.metadata?.remoteWriteId).toBeUndefined();
      if (phase === "confirmed") {
        expect(result.output).toContain("post-write metadata unavailable");
        expect(result.metadata?.metadataWarning).toBe(
          "Change committed, post-write metadata unavailable.",
        );
      }
      expect(pendingRemoteWrites("host")).toEqual([]);
    } else {
      expect(result.output).toContain("Outcome unknown");
      expect(result.metadata).toMatchObject({
        remoteWriteId: row.id,
        outcomeUnknown: true,
      });
      expect(model).toContain(row.id);
      expect(model).toContain("Do not replay");
      expect(model.includes("verify_write=")).toBe(phase !== "revoked");
      if (phase === "revoked") expect(model).toContain("cannot be verified");
      if (phase === "late-failure")
        expect(remoteWriteSummary(db, "host")).toBeUndefined();
      else
        expect(remoteWriteSummary(db, "host")?.pending).toBe(
          phase === "late-success" ? 0 : 1,
        );
      const reminder = await createEnvironmentReminderProvider().collect({
        sessionId: "host",
        targets,
        isSubagent: false,
        history: [],
        fullHistory: [],
        protectedInputs: [],
        environment: {
          cwd: host,
          platform: "darwin",
          date: "today",
          isGitRepo: false,
        },
      });
      if (phase === "late-success") {
        expect(reminder?.text).not.toContain(row.id);
        const check = await scheduler.execute(
          request("late-check", "read", {
            workspace: "pi",
            file_path: input.file_path,
            verify_write: row.id,
          }),
        );
        expect(check.status, check.error?.message).toBe("success");
        expect(check.output).toContain("committed");
        await rename(join(root, input.file_path), join(root, "moved.txt"));
        const verify = {
          workspace: "pi",
          file_path: input.file_path,
          verify_write: row.id,
        };
        const missing = await scheduler.execute(
          request("missing", "read", verify),
        );
        expect(missing.output).toContain("committed");
        expect(missing.output).toContain("original path does not exist");
        expect(missing.output).toContain("Do not replay");
        const moved = await scheduler.execute(
          request("moved", "read", { ...verify, file_path: "moved.txt" }),
        );
        expect(moved.status).toBe("error");
        expect(moved.error?.message).toContain("Do not replay");
        expect(moved.error?.message).not.toContain("committed");
        const differentSession = await scheduler.execute(
          request("another-session", "read", verify, "other"),
        );
        expect(differentSession.error?.message).toContain("Cannot verify");
        expect(differentSession.error?.message).not.toContain("committed");
        const plain = await scheduler.execute(
          request("plain", "read", { file_path: input.file_path }),
        );
        expect(plain.error?.message).toContain("ENOENT");
        expect(remoteWriteSummary(db, "host")).toEqual({
          retained: 1,
          pending: 0,
        });
        let checking = false;
        const retry = createToolHost(host, targets, {
          onExecutionFact(fact) {
            if (fact.phase === "started") checking = true;
          },
        });
        let denyPreflight = false;
        vi.spyOn(client, "request").mockImplementation(
          (op, params, options) => {
            calls.push(op);
            if (
              denyPreflight
                ? op === "fs.path" && params.path !== root
                : op === "fs.stat" && checking
            )
              return Promise.reject(
                new ExecError(
                  "EACCES",
                  "SECRET",
                  true,
                  false,
                  undefined,
                  undefined,
                  undefined,
                  "os",
                ),
              );
            return original(op, params, options);
          },
        );
        const denied = await retry.execute("denied", "read", verify);
        expect(denied.status).toBe("error");
        expect(denied.error?.message).toContain("EACCES");
        expect(denied.output).toContain("confirmed committed");
        expect(denied.output).toContain("Do not replay");
        expect(JSON.stringify(denied)).not.toMatch(/SECRET|does not exist/);
        denyPreflight = true;
        const preflight = await retry.execute("denied-before", "read", verify);
        expect(preflight.status).toBe("error");
        expect(preflight.output).toContain("Do not replay");
        expect(JSON.stringify(preflight)).not.toMatch(
          /SECRET|confirmed committed/,
        );
        expect(calls).not.toContain("fs.read");
      } else if (phase === "late-failure") {
        expect(reminder?.text).not.toContain(row.id);
        expect(pendingRemoteWrites("host")).toEqual([]);
        expect(await readdir(join(root, "parent"))).toEqual([]);
      } else {
        expect(reminder?.text).toContain("Unconfirmed remote write " + row.id);
        expect(reminder?.text.includes("verify_write=")).toBe(
          phase !== "revoked",
        );
      }
    }
    expect(settled).toHaveBeenCalledOnce();
    expect(calls.filter((op) => op === "fs.writeAtomic")).toHaveLength(1);
  },
);

it.each(["cancel", "timeout"])(
  "S1 prevents mkdir after %s during write path resolution",
  async (phase) => {
    let started = false;
    const { scheduler, request } = createToolHost(
      host,
      {
        defaultId: "pi",
        list: () => selected,
      },
      {
        onExecutionFact(fact) {
          if (fact.phase === "started") started = true;
        },
        config: {
          timeout: { byTool: { write: phase === "timeout" ? 500 : 5000 } },
        },
      },
    );
    const stop = new AbortController();
    const blocked = deferred();
    const resume = deferred();
    vi.spyOn(client, "request").mockImplementation(
      async (op, params, options) => {
        calls.push(op);
        const pause =
          started && op === "fs.path" && params.mode === "targetPath";
        const reply = await original(op, params, options);
        if (pause) {
          blocked.resolve();
          await resume.promise;
        }
        return reply;
      },
    );
    const pending = scheduler.execute({
      ...request("resolve", "write", {
        file_path: "fresh/new.txt",
        content: "x",
      }),
      signal: stop.signal,
    });
    await blocked.promise;
    if (phase === "cancel") stop.abort();
    const result = await pending;
    resume.resolve();
    await expect.poll(() => leases).toBe(0);
    expect(result.error?.type).toBe(
      phase === "cancel" ? "CancelledError" : "TimeoutError",
    );
    expect(result.output).toContain("not committed");
    expect(result.output).not.toMatch(/directory|directories/i);
    expect(calls).not.toContain("fs.mkdir");
    expect(calls).not.toContain("fs.writeAtomic");
    expect(await readdir(root)).toEqual(["note.txt"]);
  },
);
it("S1 preserves the completed mkdir if the grant is revoked before the write", async () => {
  const { execute } = createToolHost(host, {
    defaultId: "pi",
    list: () => selected,
  });
  vi.spyOn(client, "request").mockImplementation(
    async (op, params, options) => {
      calls.push(op);
      const result = await original(op, params, options);
      if (op === "fs.mkdir") grant.abort();
      return result;
    },
  );
  const result = await execute("withdraw", "write", {
    file_path: "new/file.txt",
    content: "x",
  });
  expect(result.status).toBe("error");
  expect(result.error?.message).toContain("not committed");
  expect(result.error?.message).not.toContain("not sent");
  expect(result.metadata?.__hostErrorSummary).toBe(
    result.error?.message.split("\n")[0],
  );
  expect(result.metadata?.directoriesCreated).toBe(true);
  expect(calls).not.toContain("fs.writeAtomic");
  expect(await readdir(join(root, "new"))).toEqual([]);
});

it("S1 keeps directory uncertainty separate from a file write cancelled during mkdir", async () => {
  const stop = new AbortController();
  const { scheduler, request } = createToolHost(host, {
    defaultId: "pi",
    list: () => selected,
  });
  const pending = deferred();
  vi.spyOn(client, "request").mockImplementation(
    async (op, params, options) => {
      calls.push(op);
      if (op !== "fs.mkdir") return original(op, params, options);
      // Simulate transport handoff without a final receipt.
      if (!options?.writeProgress || !options.signal)
        throw new Error("Missing mkdir controls");
      options.writeProgress.parents = "creating";
      stop.abort();
      expect(options.signal.aborted).toBe(true);
      await pending.promise;
      throw new ExecError("DISCONNECTED", "SECRET", true, true);
    },
  );
  const result = await scheduler.execute({
    ...request("mkdir", "write", { file_path: "new/file.txt", content: "x" }),
    signal: stop.signal,
  });
  pending.resolve();
  await expect.poll(() => leases).toBe(0);
  expect(result.status).toBe("cancelled");
  expect(result.output).toContain("directory creation is unconfirmed");
  expect(result.output).toContain("not committed");
  expect(result.metadata?.remoteWriteId).toBeUndefined();
  expect(calls).not.toContain("fs.writeAtomic");
});

it("C3 clears an attempt known not to have published", async () => {
  initDatabase({ dbPath: join(host, "host.db") });
  const { execute } = createToolHost(host, { list: () => selected });
  writeFault = (): Promise<never> =>
    Promise.reject(new ExecError("DISCONNECTED", "upload cut", true, false));
  const result = await execute("dropped", "write", {
    ...note,
    workspace: "pi",
    content: "new",
  });
  expect(result.status).toBe("error");
  expect(remoteWriteSummary(getDatabase(), "host")).toBeUndefined();
  expect(await readFile(join(root, "note.txt"), "utf8")).toBe("pi");
});

it.skipIf(process.platform === "win32")(
  "A3 reopens local Bash approval if facts change just before spawn",
  async () => {
    await writeFile(join(host, ".env"), "local");
    const { execute, scheduler, manager } = createToolHost(host, {
      list: () => selected,
    });
    const bash = createBashTool({ shell: { acceptable: () => "/bin/bash" } });
    const admission = trustedToolAdmission(bash);
    const prepare = admission?.prepareShell;
    if (!prepare) throw new Error("Missing Bash admission");
    let checks = 0;
    scheduler.unregister("bash");
    scheduler.register(
      withToolAdmission(bash, {
        ...admission,
        prepareShell: async (...args) => {
          const access = await prepare(...args);
          const review = access.shellExecution.review?.bind(
            access.shellExecution,
          );
          if (!review) throw new Error("Missing Bash review");
          access.shellExecution.review = async (): ReturnType<
            typeof review
          > => {
            const result = await review();
            return ++checks === 2
              ? { ...result, changed: [0], valid: false }
              : result;
          };
          return access;
        },
      }),
    );
    const pending = execute("recheck", "bash", {
      command: "cat .env",
      workspace: "host",
    });
    await expect.poll(() => manager.listPending().length).toBe(1);
    const first = manager.listPending()[0].id;
    manager.respond("host", first, { type: "once" });
    await expect
      .poll(() => manager.listPending().some((p) => p.id !== first))
      .toBe(true);
    manager.respond("host", manager.listPending()[0].id, { type: "once" });
    const result = await pending;
    expect(result.status, result.error?.message).toBe("success");
    expect(result.output).toContain("local");
    expect(calls).toEqual([]);
  },
);
it("A3 checks the live identity again after automatic review", async () => {
  await writeFile(join(root, ".env"), "private");
  const reviews: string[] = [];
  const { execute, manager } = createToolHost(
    host,
    { list: () => selected },
    {
      review: (input) => {
        reviews.push(input.summary);
        selected[1] = { ...selected[1], revoked: new AbortController().signal };
        return Promise.resolve(true);
      },
    },
  );
  manager.state.setLevel("auto-review");
  const result = await execute("review", "read", {
    workspace: "pi",
    file_path: ".env",
  });
  expect(reviews).toHaveLength(1);
  expect(reviews[0]).toContain("pi (device-pi)");
  expect(result.status).not.toBe("success");
  expect(calls).not.toContain("fs.read");
});
it("C1 omits an oversized diff without transferring a backup", async () => {
  initDatabase({ dbPath: join(host, "host.db") });
  const prepare = vi.fn();
  const { execute } = createToolHost(
    host,
    { list: () => selected },
    { fileHistory: { prepare } },
  );
  await writeFile(join(root, "note.txt"), "x".repeat(DIFF_INPUT_MAX_BYTES + 1));
  await trackCommitLock("note.txt");
  const result = await execute("large", "write", {
    ...note,
    workspace: "pi",
    content: "short",
  });
  expect(result.status, result.error?.message).toBe("success");
  expect(result.metadata?.diffOmitted).toBe(true);
  expect(prepare).not.toHaveBeenCalled();
  expect(readModes).toEqual(["writeTarget"]);
  expect(await readFile(join(root, "note.txt"), "utf8")).toBe("short");
  expect(await readdir(root)).toEqual(["note.txt"]);
});
it("C3 does not publish a registered attempt when authority expires during registration", async () => {
  initDatabase({ dbPath: join(host, "host.db") });
  const acquire = selected[1].acquire?.bind(selected[1]);
  if (!acquire) throw new Error("Missing grant");
  selected[1] = {
    ...selected[1],
    acquire: async (...args): Promise<ExecutionLease> => {
      const lease = await acquire(...args);
      return {
        ...lease,
        check: (): void => {
          if (pendingRemoteWrites("host").length) grant.abort();
          lease.check();
        },
      };
    },
  };
  const { execute } = createToolHost(host, { list: () => selected });
  const result = await execute("expire", "write", {
    ...note,
    workspace: "pi",
    content: "no",
  });
  expect(result.status).toBe("error");
  expect(grant.signal.aborted).toBe(true);
  expect(pendingRemoteWrites("host")).toEqual([]);
  expect(calls).not.toContain("fs.writeAtomic");
});

it.skipIf(process.platform === "win32").each([false, true])(
  "shares a client across approval, shell and upload (lose pipe=%s)",
  async (losePipe) => {
    const db = initDatabase({ dbPath: join(host, "host.db") });
    const previous = new AbortController();
    const a = createToolHost(host, { defaultId: "pi", list: () => selected });
    const b = createToolHost(host, {
      defaultId: "test",
      list: () => [{ ...selected[2], disconnected: previous.signal }],
    });
    // This is a separate session authorized for the same device as A.
    const other = new AbortController();
    const c = createToolHost(host, {
      defaultId: "pi",
      list: () => [{ ...selected[1], revoked: other.signal }],
    });
    b.manager.state.setLevel("full-access");
    c.manager.state.setLevel("full-access");
    await writeFile(join(root, ".env"), "private");
    await trackCommitLock("note.txt");
    const waiting = a.execute(
      "A",
      "write",
      { file_path: ".env", content: "forbidden" },
      "a",
    );
    await expect.poll(() => a.manager.listPending().length).toBe(1);
    const approval = a.manager.listPending()[0];
    const running = b.execute(
      "B",
      "bash",
      {
        command: "while [ ! -e ready ]; do sleep 0.01; done; printf done",
        timeout: 3000,
      },
      "b",
    );
    await expect.poll(() => calls.includes("exec")).toBe(true);
    const upload = "z".repeat(
      2 * (client.info.writeWindowBytes ?? 0) + 1024 * 1024,
    );
    let progressed = false;
    writeFault = (op, params, options): ReturnType<ExecClient["request"]> =>
      original(op, params, {
        ...options,
        onEvent: (kind, data) => {
          options?.onEvent?.(kind, data);
          if (progressed || kind !== "writeProgress") return;
          progressed = true;
          grant.abort();
          if (losePipe) {
            try {
              client.protocolError("Injected channel loss before final chunk");
            } catch (error) {
              if (!(error instanceof ExecError)) throw error;
            }
          }
        },
      });
    const written = await c.execute(
      "C",
      "write",
      { ...note, content: upload },
      "c",
    );
    expect(progressed).toBe(true);
    if (!losePipe) await writeFile(join(selected[2].root, "ready"), "go");
    const [denied, shell] = await Promise.all([waiting, running]);
    expect(denied.status).toBe("error");
    expect(await readFile(join(root, ".env"), "utf8")).toBe("private");
    expect(written.status, written.error?.message).toBe(
      losePipe ? "error" : "success",
    );
    expect(shell.status, shell.error?.message).toBe(
      losePipe ? "error" : "success",
    );
    if (losePipe) expect(shell.error?.message).toContain("outcome unknown");
    else expect(shell.output).toContain("done");
    expect(await readFile(join(root, "note.txt"), "utf8")).toBe(
      losePipe ? "pi" : upload,
    );
    expect(remoteWriteSummary(db, "c")).toEqual(
      losePipe ? undefined : { retained: 1, pending: 0 },
    );
    expect(calls.filter((op) => op === "fs.writeAtomic")).toHaveLength(1);

    client = await pipes.connect();
    const next = createToolHost(host, {
      defaultId: "test",
      list: () => selected,
    });
    next.manager.state.setLevel("full-access");
    const started = vi.spyOn(client, "request");
    const fresh = next.execute(
      "B",
      "bash",
      { command: "sleep 0.05; printf fresh" },
      "b",
    );
    await expect
      .poll(() => started.mock.calls.some(([op]) => op === "exec"))
      .toBe(true);
    previous.abort();
    expect(a.manager.respond("a", approval.id, { type: "once" })).toBe(
      "revoked",
    );
    expect((await fresh).output).toContain("fresh");
  },
);

it("A3 keeps host-only protected roots, without inheriting the previous workspace's callbacks", async () => {
  const { request } = createToolHost(host, { list: () => selected });
  const env = request("local", "read", note).environment;
  if (!env) throw new Error("Missing local environment");
  const protectedRoots = (
    ["sessions", "session-scratch", "session-storage", "active-skill"] as const
  ).map((kind) => ({ kind, path: join(host, kind) }));
  const binding = new TargetBinding(
    {
      ...env,
      workspaces: (): { fsId: string; path: string }[] => [
        { fsId: "local", path: root },
      ],
      trustedRoots:
        (): import("../../sandbox/trusted-roots.js").TrustedRoot[] => [
          { kind: "workspace", path: root },
          ...protectedRoots,
        ],
      preflight: vi.fn(),
      trustPath: vi.fn(),
    },
    selected[0],
    new AbortController(),
  );
  try {
    const local = await binding.acquire();
    expect(currentRoots(local)).toEqual([
      ...protectedRoots,
      { kind: "workspace", path: host },
    ]);
    expect(local).not.toHaveProperty("preflight");
    expect(local).not.toHaveProperty("trustPath");
    expect(local.outputRoot).toBe(join(host, "session-storage"));
    expect(() => local.resolvePath("session-storage/state.db")).toThrow();
    expect(() => local.resolvePath(join(root, "note.txt"))).toThrow();
    const extraDir = join(pipes.root, "second-local");
    await mkdir(extraDir);
    const extra = new AbortController();
    selected.push({
      ...selected[0],
      root: extraDir,
      revoked: extra.signal,
      id: "local-2",
    });
    const path = join(extraDir, "tool.txt");
    await writeFile(path, "second-local");
    expect(local.resolvePath(path)).toBe(path);
    expect(await local.resolvePathForExisting(path)).toBe(path);
    expect(await local.resolvePathForWrite(path)).toBe(path);
    expect(local.containsTrustedPath?.(path)).toBe(true);
    const { execute } = createToolHost(host, {
      defaultId: "host",
      list: () => selected,
    });
    const read = await execute("extra-local", "read", { file_path: path });
    expect(read.output, read.error?.message).toBe("1: second-local");
    extra.abort();
    expect(() => local.resolvePath(path)).toThrow();
  } finally {
    await binding.release();
  }
});
it("A3 rejects relative roots and root symlinks before reading", async () => {
  const alias = join(pipes.root, "alias");
  await symlink(host, alias, directoryLink);
  const { execute, manager } = createToolHost(host, { list: () => selected });
  manager.state.setLevel("full-access");
  for (const path of ["relative", alias]) {
    selected[0] = { ...selected[0], root: path };
    const result = await execute(path, "read", { ...note, workspace: "host" });
    expect(result.error?.message).toContain("canonical workspace directory");
  }
  expect(calls).toEqual([]);
});

it("C1 transfers a remote image and stores the snapshot only on the host", async () => {
  const { default: sharp } = await import("sharp");
  const bytes = await sharp({
    create: { width: 2, height: 2, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
  const storage = join(host, "storage");
  await mkdir(storage);
  await writeFile(join(root, "pic.png"), bytes);
  await writeFile(join(host, "pic.png"), "not an image");
  const { scheduler, request } = createToolHost(host, { list: () => selected });
  const req = request("image", "view_image", {
    workspace: "pi",
    file_path: "pic.png",
  });
  if (!req.environment) throw new Error("Missing environment");
  const result = await scheduler.execute({
    ...req,
    environment: {
      ...req.environment,
      trustedRoots: () => [{ kind: "session-storage", path: storage }],
    },
  });
  expect(result.status, result.error?.message).toBe("success");
  const image = result.media?.[0];
  if (!image) throw new Error("Missing snapshot");
  expect(image.path.startsWith(storage)).toBe(true);
  expect(await readFile(image.path)).toEqual(bytes);
  expect(await readdir(root)).toEqual(["note.txt", "pic.png"]);
});
it("C2 rechecks new parent directories when they are redirected immediately after mkdir", async () => {
  initDatabase({ dbPath: join(host, "host.db") });
  await mkdir(join(root, "other"));
  const { execute } = createToolHost(host, { list: () => selected });
  vi.spyOn(client, "request").mockImplementation(
    async (op, params, options) => {
      calls.push(op);
      const result = await original(op, params, options);
      if (op === "fs.mkdir") {
        await rm(join(root, "a/b"), { recursive: true });
        await symlink(join(root, "other"), join(root, "a/b"), directoryLink);
      }
      return result;
    },
  );
  const result = await execute("moved", "write", {
    workspace: "pi",
    file_path: "a/b/text.txt",
    content: "incorrect",
  });
  expect(result.status).toBe("error");
  expect(result.error?.message).toContain("Parent directories created");
  expect(calls).not.toContain("fs.writeAtomic");
  expect(await readdir(join(root, "other"))).toEqual([]);
  expect(pendingRemoteWrites("host")).toEqual([]);
});
// PowerShell scripts and project tasks require a fresh decision on every call.
function rejectOneTimeOnly(
  manager: ReturnType<typeof createToolHost>["manager"],
  info: ReturnType<typeof manager.listPending>[number],
): void {
  expect(info.metadata.rememberable).toBe(false);
  expect(
    toUiPermissionRequest({ info }).choices.map((choice) => choice.id),
  ).not.toContain("allow_always");
  expect(() => manager.respond("host", info.id, { type: "always" })).toThrow(
    InvalidPermissionChoiceError,
  );
  manager.respond("host", info.id, { type: "reject" });
}

it("A3 invalidates an outstanding approval after a long pause", async () => {
  const acquire = selected[1].acquire?.bind(selected[1]);
  if (!acquire) throw new Error("Missing grant");
  let paused = false;
  selected[1] = {
    ...selected[1],
    acquire: async (...args): Promise<ExecutionLease> => {
      const lease = await acquire(...args);
      return {
        ...lease,
        check: (): void => {
          if (paused) throw new Error("Executor suspended");
          lease.check();
        },
      };
    },
  };
  const { execute, manager } = createToolHost(host, { list: () => selected });
  const remembered = vi.spyOn(manager.state, "rememberGrant");
  await writeFile(join(root, "download"), "# fixture");
  const waiting = execute("pause", "bash", {
    workspace: "pi",
    command: "./download > report.txt",
  });
  await expect.poll(() => manager.listPending().length).toBe(1);
  const [pending] = manager.listPending();
  const canRemember = process.platform !== "win32";
  expect(pending.metadata.rememberable).toBe(canRemember);
  paused = true;
  expect(
    manager.respond("host", pending.id, {
      type: canRemember ? "always" : "once",
    }),
  ).toBe("revoked");
  expect((await waiting).status).not.toBe("success");
  expect(remembered).not.toHaveBeenCalled();
  expect(calls).not.toContain("exec");
});
it.skipIf(process.platform === "win32")(
  "A1 uses system SSH through local Bash without acquiring Exec",
  async () => {
    const { execute, manager } = createToolHost(host, { list: () => selected });
    manager.state.setLevel("full-access");
    const result = await execute("local-ssh", "bash", {
      workspace: "host",
      command: "ssh -V",
    });
    expect(result.status, result.error?.message).toBe("success");
    expect(result.output).toMatch(/SSH/iu);
    expect(acquired).toEqual([]);
  },
);
it.each([true, false])(
  "A3 checks shell paths before saving an always grant (changed=%s)",
  async (changed) => {
    const { execute, manager } = createToolHost(host, { list: () => selected });
    const remembered = vi.spyOn(manager.state, "rememberGrant");
    const redirect = join(root, "redirect");
    let replaceDirectory = false;
    if (changed) {
      const other = join(root, "other");
      await mkdir(other);
      await writeFile(join(other, "report.txt"), "other");
      replaceDirectory =
        (await makeFileAlias(other, "report.txt", redirect)) === "junction";
      if (replaceDirectory) await mkdir(join(root, "out"));
    }
    const output = replaceDirectory ? "out/report.txt" : "report.txt";
    await writeFile(join(root, "download"), "# fixture");
    const command = `./download > ${output}`;
    fault = (): Promise<never> =>
      Promise.reject(new ExecError("DISCONNECTED", "no network"));
    await writeFile(join(root, output), "original");
    const waiting = execute("moved-grant", "bash", {
      workspace: "pi",
      command,
    });
    await expect.poll(() => manager.listPending().length).toBe(1);
    const [pending] = manager.listPending();
    if (changed) {
      const replaced = join(root, replaceDirectory ? "out" : output);
      await rm(replaced, { recursive: replaceDirectory });
      await rename(redirect, replaced);
    }
    if (process.platform === "win32") {
      rejectOneTimeOnly(manager, pending);
      expect((await waiting).status).toBe("rejected");
      expect(remembered).not.toHaveBeenCalled();
      expect(calls).not.toContain("exec");
      return;
    }
    expect(pending.metadata.rememberable).toBe(true);
    manager.respond("host", pending.id, { type: "always" });
    if (changed) {
      await expect.poll(() => manager.listPending().length).toBe(1);
      const [again] = manager.listPending();
      expect(again.id).not.toBe(pending.id);
      manager.respond("host", again.id, { type: "reject" });
    }
    expect((await waiting).status).not.toBe("success");
    expect(calls.includes("exec")).toBe(!changed);
    expect(remembered).toHaveBeenCalledTimes(changed ? 0 : 1);
    if (changed) return;

    // Fresh invocation and lease, same directory grant.
    const input = { workspace: "pi", command };
    const second = await execute("reused", "bash", input);
    expect(second.status).toBe("error");
    expect(calls.filter((op) => op === "exec")).toHaveLength(2);

    // A directory added again never inherits approval from the previous grant.
    grant.abort();
    selected[1] = { ...selected[1], revoked: new AbortController().signal };
    const next = execute("readded", "bash", input);
    await expect.poll(() => manager.listPending().length).toBe(1);
    manager.respond("host", manager.listPending()[0].id, { type: "reject" });
    expect((await next).status).toBe("rejected");
    expect(calls.filter((op) => op === "exec")).toHaveLength(2);
  },
);

async function connectManagedDevice(): Promise<string> {
  const home = join(pipes.root, "远端 data");
  const install = join(home, "execute");
  const id = "f".repeat(32);
  const file = join(install, "copies", id, basename(binary));
  await mkdir(join(install, "copies", id), { recursive: true });
  await mkdir(join(install, "locks"));
  await writeFile(join(install, "locks", id + ".lock"), "");
  await copyFile(binary, file);
  client = (await pipes.open(file, ["--managed", install, id])).client;
  return home;
}

it("managed SSH tools and Files share only the owning session's scratch", async () => {
  initDatabase({ dbPath: join(pipes.root, "host.db") });
  expect(remoteScratchPath(client.info, "main")).toBeUndefined();
  const home = await connectManagedDevice();
  const scratch = join(home, "sessions", "main", "scratch");
  expect(remoteScratchPath(client.info, "main")).toBe(scratch);
  selected[1] = { ...selected[1], sessionOwnerId: "main" };
  const { execute, manager } = createToolHost(host, { list: () => selected });
  manager.state.setLevel("full-access");
  expect(
    (await execute("project", "read", { workspace: "pi", ...note })).output,
  ).toBe("1: pi");
  await expect(stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
  const file_path = join(scratch, "result.txt");
  const preview = await execute("preview", "write", {
    workspace: "pi",
    file_path,
    content: "hello",
    dry_run: true,
  });
  expect(preview.status, preview.error?.message).toBe("success");
  await expect(stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
  await trackCommitLock(
    join("sessions", "main", "scratch", "result.txt"),
    home,
  );
  const write = await execute("put", "write", {
    workspace: "pi",
    file_path,
    content: "hello",
  });
  expect(write.status, write.error?.message).toBe("success");
  const signal = new AbortController().signal;
  const lease: import("../ssh/index.js").SshLease = {
    client,
    identity: { account: "user", fingerprint: "test-key" },
    check: () => undefined,
    revoked: signal,
    warnings: [],
    retain: () => (): void => undefined,
    release: () => undefined,
  };
  const files = await sshFiles(lease, { sessionId: "main" }, signal);
  expect(files.directory).toBe(scratch);
  // Session pages are created under a new subdirectory and edited in place.
  const page = join(scratch, "visuals", "spring.html");
  await trackCommitLock(
    join("sessions", "main", "scratch", "visuals", "spring.html"),
    home,
  );
  const visual = { workspace: "pi", file_path: page };
  const originalPage =
    "<!doctype html><html><head></head><body>v1</body></html>";
  const created = await execute("create-visual", "write", {
    ...visual,
    content: originalPage,
  });
  expect(created.status, created.error?.message).toBe("success");
  expect((await execute("read-visual", "read", visual)).output).toContain(
    originalPage,
  );
  const updated = await execute("revise-visual", "edit", {
    ...visual,
    old_string: "v1",
    new_string: "v2",
  });
  expect(updated.status, updated.error?.message).toBe("success");
  const revised = await files.files.readBounded({
    filePath: page,
    limit: 1024,
    label: "Preview",
  });
  expect(Buffer.from(revised).toString()).toBe(
    originalPage.replace("v1", "v2"),
  );
  await expect(stat(join(root, "visuals"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    Buffer.from(
      await files.files.readBounded({
        filePath: file_path,
        limit: 10,
        label: "Preview",
      }),
    ).toString(),
  ).toBe("hello");
  if (process.platform !== "win32") {
    manager.state.setLevel("default");
    await writeFile(join(scratch, ".env"), "hello-secret");
    for (const tool of ["list", "glob", "grep"]) {
      const owned = await execute("own-" + tool, tool, {
        workspace: "pi",
        path: scratch,
        ...(tool !== "list" && { pattern: tool === "glob" ? "**" : "hello" }),
      });
      expect(owned.status, owned.error?.message).toBe("success");
      expect(owned.output).toContain("result.txt");
      expect(owned.output).not.toContain("hello-secret");
    }
  }
  if (process.platform !== "win32") {
    const alias = join(root, "scratch-link");
    await symlink(scratch, alias);
    const caps = client.info.capabilities;
    const observed = vi.spyOn(client, "request");
    caps.splice(caps.indexOf("fs.readIdentity"), 1);
    for (const tool of ["list", "glob", "grep"]) {
      const params = {
        workspace: "pi",
        ...(tool !== "list" && { pattern: tool === "glob" ? "**" : "hello" }),
      };
      observed.mockClear();
      const crossed = await execute("old-cross-" + tool, tool, {
        ...params,
        path: alias,
      });
      expect(crossed.error?.message).toContain("fs.readIdentity");
      expect(
        observed.mock.calls.filter(
          ([op]) => op === "fs.readdir" || op.startsWith("search."),
        ),
      ).toHaveLength(0);
      const direct = await execute("old-own-" + tool, tool, {
        ...params,
        path: scratch,
      });
      expect(direct.output, direct.error?.message).toContain("result.txt");
    }
    caps.push("fs.readIdentity");
  }
  const other = await sshFiles(lease, { sessionId: "other" }, signal);
  await expect(other.files.stat(file_path)).rejects.toMatchObject({
    code: "EACCES",
  });
  selected[1] = { ...selected[1], sessionOwnerId: "other" };
  manager.state.setLevel("default");
  const waiting = execute("other", "read", { workspace: "pi", file_path });
  await expect.poll(() => manager.listPending().length).toBe(1);
  manager.respond("host", manager.listPending()[0].id, { type: "reject" });
  expect((await waiting).status).not.toBe("success");
  manager.state.setLevel("full-access");
  expect(
    (await execute("full", "read", { workspace: "pi", file_path })).output,
  ).toBe("1: hello");
  const browse = await sshFiles(lease, { workspace: host }, signal);
  expect((await browse.files.readdir(host)).map((item) => item.name)).toContain(
    "note.txt",
  );
  expect(
    (
      await execute("no-grant", "read", {
        workspace: "pi",
        file_path: join(host, "note.txt"),
      })
    ).output,
  ).toBe("1: host");
  await symlink(
    join(home, "sessions", "main"),
    join(home, "sessions", "redirect"),
    directoryLink,
  );
  await expect(
    sshFiles(lease, { sessionId: "redirect" }, signal),
  ).rejects.toMatchObject({ code: "EACCES" });
});

it.each(["local", "pipe"])(
  "S2 five ordinary tools stay bound to w1 on %s",
  async (transport) => {
    const remote = transport === "pipe";
    const w1 = remote ? root : host;
    const x = join(pipes.root, "x");
    const storage = join(pipes.root, "storage");
    await mkdir(storage);
    await mkdir(x);
    const { default: sharp } = await import("sharp");
    const bytes = await sharp({
      create: { width: 2, height: 2, channels: 3, background: "red" },
    })
      .png()
      .toBuffer();
    for (const dir of [w1, x]) {
      await writeFile(join(dir, "pic.png"), bytes);
      await writeFile(
        join(dir, "marker.txt"),
        dir === w1 ? "inside" : "outside",
      );
    }
    const only = selected[remote ? 1 : 0];
    const review = vi.fn(() => Promise.resolve(false));
    const { scheduler, request, manager } = createToolHost(
      host,
      { defaultId: only.id, list: () => [only] },
      { review },
    );
    const ask = vi.spyOn(manager, "ask");
    const observed = vi.spyOn(client, "request");
    for (const level of ["default", "auto-review", "full-access"] as const) {
      manager.state.setLevel(level);
      for (const dir of [x, w1]) {
        const marker = dir === w1 ? "inside" : "outside";
        const tools: [string, Record<string, unknown>, string][] = [
          [
            "read",
            { file_path: dir === w1 ? "marker.txt" : "../x/marker.txt" },
            marker,
          ],
          ["view_image", { file_path: join(dir, "pic.png") }, "pic.png"],
          ["list", { path: dir }, "marker.txt"],
          ["glob", { path: dir, pattern: "*.txt" }, "marker.txt"],
          ["grep", { path: dir, pattern: marker, include: "*.txt" }, marker],
        ];
        for (const [name, params, expected] of tools) {
          const req = request(level + marker + name, name, params);
          if (!req.environment) throw new Error("Missing environment");
          const first = calls.length;
          const result = await scheduler.execute({
            ...req,
            environment: {
              ...req.environment,
              trustedRoots: () => [{ kind: "session-storage", path: storage }],
            },
          });
          expect(
            result.status,
            name + " " + String(result.error?.message),
          ).toBe("success");
          expect(result.output).toContain(expected);
          if (name === "view_image")
            expect(result.media?.[0]?.path.startsWith(storage)).toBe(true);
          const bodies = observed.mock.calls
            .slice(first)
            .filter(([op]) =>
              ["fs.read", "fs.readdir", "search.glob", "search.grep"].includes(
                op,
              ),
            );
          expect(bodies).toHaveLength(remote ? 1 : 0);
          if (remote) {
            const target =
              name === "view_image"
                ? join(dir, "pic.png")
                : name === "read"
                  ? join(dir, "marker.txt")
                  : dir;
            // On Windows the wire uses the executor's volume serial and
            // file index. Node may use a different representation for dev.
            const actual =
              process.platform === "win32"
                ? await remoteFiles(client, {
                    root: dir,
                    fsId: only.fsId,
                  }).stat(target)
                : await stat(target, { bigint: true });
            const [dev, ino] =
              "version" in actual
                ? actual.version
                : [String(actual.dev), String(actual.ino)];
            expect(bodies[0][1]).toMatchObject({
              root: target,
              expectedDeviceInode: { dev, ino },
            });
            expect(bodies[0][1].target ?? bodies[0][1].path).toBe(target);
          }
        }
      }
    }
    expect(ask).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    expect(calls).not.toContain("fs.mkdir");
    expect(calls).not.toContain("fs.writeAtomic");
    expect(only.root).toBe(w1);
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "S2 distinguishes restricted names, denied descendants and zero matches",
  async () => {
    const x = join(pipes.root, "x"),
      hidden = join(x, "nested", ".ohbaby"),
      locked = join(x, "locked");
    await mkdir(hidden, { recursive: true });
    await mkdir(locked, { mode: 0 });
    await writeFile(join(x, "ok"), "match");
    await writeFile(join(hidden, "secret-marker"), "match");
    await writeFile(join(x, "denied"), "match", { mode: 0 });
    const { execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => [selected[1]],
    });
    try {
      for (const tool of ["glob", "grep"]) {
        for (const hit of [true, false]) {
          const r = await execute(tool + String(hit), tool, {
            path: x,
            pattern: hit ? (tool === "grep" ? "match" : "**") : "absent",
          });
          expect(r.status, r.error?.message).toBe("success");
          expect(r.metadata).toMatchObject({
            restricted: true,
            scanComplete: false,
            displayLimited: false,
          });
          expect(r.output).toContain("Restricted search scope");
          expect(r.output).toContain("incomplete");
          expect(r.output).not.toContain("secret-marker");
          if (hit) expect(r.output).toContain("ok");
        }
        const direct = await execute(tool + "direct", tool, {
          path: locked,
          pattern: "absent",
        });
        expect(direct.status).toBe("error");
      }
      expect(
        (
          await execute("directfile", "grep", {
            path: join(x, "denied"),
            pattern: "match",
          })
        ).status,
      ).toBe("error");
    } finally {
      await chmod(locked, 0o700);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "S2 filters credential aliases before all Grep modes and reviews explicit targets each time",
  async () => {
    const x = join(pipes.root, "x"),
      keys = join(x, "renamed");
    await mkdir(keys, { recursive: true });
    await symlink(keys, join(pipes.root, ".ssh"), "dir");
    await symlink(x, join(root, "link"), "dir");
    for (const [name, content] of [
      [".env", "secret"],
      [".env.example", "example"],
      ["ordinary", "ordinary"],
      ["renamed/.env.example", "key-material"],
    ])
      await writeFile(join(x, name), "token " + content);
    const review = vi.fn((_input: { summary: string }) =>
      Promise.resolve(true),
    );
    const { execute, manager } = createToolHost(
      host,
      { defaultId: "pi", list: () => [selected[1]] },
      { review },
    );
    for (const level of ["default", "auto-review"] as const) {
      manager.state.setLevel(level);
      for (const [tool, params] of [
        ["list", {}],
        ["glob", { pattern: "**", include_ignored: true }],
      ] as const) {
        const result = await execute(level + tool, tool, {
          path: "link",
          ...params,
        });
        expect(result.output, result.error?.message).toContain(".env\n");
        expect(result.output).toContain(".env.example");
        expect(result.output).toContain("ordinary");
        expect(result.output).not.toContain("renamed");
        expect(result.metadata).toMatchObject({
          restricted: true,
          scanComplete: true,
        });
      }
      for (const output_mode of ["content", "files", "count"]) {
        const result = await execute(level + output_mode, "grep", {
          path: "~/x",
          pattern: "token",
          output_mode,
          include: "**",
          ...(output_mode === "content" && { before: 1, after: 1 }),
        });
        expect(result.output, result.error?.message).toContain("ordinary");
        expect(result.output).toContain(".env.example");
        expect(result.output).not.toMatch(
          /secret|renamed|key-material|\.env(?:\n|:|$)/u,
        );
        expect(result.metadata).toMatchObject({
          count: 2,
          restricted: true,
          scanComplete: true,
        });
      }
      for (const num of [1, 2]) {
        const start = calls.length;
        const waiting = execute(level + String(num), "read", {
          file_path: join(x, ".env"),
        });
        if (level === "default") {
          await expect.poll(() => manager.listPending().length).toBe(1);
          manager.respond("host", manager.listPending()[0].id, {
            type: "reject",
          });
          expect((await waiting).status).not.toBe("success");
          expect(calls.slice(start)).not.toContain("fs.read");
        } else expect((await waiting).output).toContain("token secret");
      }
    }
    expect(review).toHaveBeenCalledTimes(2);
    const explicit = await execute("alias", "grep", {
      path: keys,
      pattern: "token",
    });
    expect(explicit.output, explicit.error?.message).toContain("key-material");
    expect(review.mock.calls.at(-1)?.[0].summary).toContain(
      "search recursively " + keys,
    );
    manager.state.setLevel("full-access");
    const all = await execute("all", "grep", { path: x, pattern: "token" });
    expect(all.output).toContain("secret");
    expect(all.output).toContain("key-material");
    expect(review).toHaveBeenCalledTimes(3);
    expect(calls).not.toContain("fs.mkdir");
  },
);

it.each(
  ["read", "view_image", "list", "glob", "grep", "single"].flatMap((tool) =>
    (process.platform === "win32" && !["list", "glob", "grep"].includes(tool)
      ? [false]
      : [false, true]
    ).map((link) => ({
      tool,
      link,
    })),
  ),
)(
  "S2 fails closed when $tool target changes after host review (link=$link)",
  async ({ tool, link }) => {
    const x = join(pipes.root, "x");
    await mkdir(x);
    const target = ["list", "glob", "grep"].includes(tool)
      ? x
      : join(x, "file");
    await writeFile(join(x, "file"), "original");
    const { execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => [selected[1]],
    });
    const observed = vi
      .spyOn(client, "request")
      .mockImplementation(async (op, args, options) => {
        if (
          ["fs.read", "fs.readdir", "search.glob", "search.grep"].includes(op)
        ) {
          expect(args.root).toBe(target);
          await rename(target, target + ".old");
          if (link) {
            const keys = join(pipes.root, ".ssh");
            await mkdir(keys);
            await writeFile(join(keys, "substitute"), "substitute");
            await symlink(
              target === x ? keys : join(keys, "substitute"),
              target,
              target === x ? directoryLink : "file",
            );
          } else if (target === x || tool === "single") {
            await mkdir(target);
            await writeFile(join(target, "substitute"), "substitute");
          } else await writeFile(target, "substitute");
        }
        return original(op, args, options);
      });
    const result = await execute(
      "swap",
      tool === "single" ? "grep" : tool,
      ["read", "view_image"].includes(tool)
        ? { file_path: target }
        : {
            path: target,
            ...(tool !== "list" && {
              pattern: tool === "glob" ? "**" : "substitute",
            }),
          },
    );
    expect(result.status).toBe("error");
    expect(JSON.stringify(result.output ?? "")).not.toContain("substitute");
    expect(
      observed.mock.calls.filter(([op]) =>
        ["fs.read", "fs.readdir", "search.glob", "search.grep"].includes(op),
      ),
    ).toHaveLength(1);
  },
);

it("S2 walks a sibling without following a nested directory link or leaking sensitive matches", async () => {
  const x = join(pipes.root, "sibling");
  const nested = join(x, "nested");
  const outside = join(pipes.root, "elsewhere");
  await mkdir(nested, { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, "other.txt"), "match forbidden");
  await writeFile(join(nested, "可见.txt"), "match visible");
  await writeFile(join(nested, ".env"), "match secret");
  await symlink(outside, join(nested, "link"), directoryLink);
  // The ignore loader must not follow .git/info out of the approved tree.
  await mkdir(join(x, ".git"));
  await writeFile(join(outside, "exclude"), "可见.txt\n");
  await symlink(outside, join(x, ".git", "info"), directoryLink);
  const { execute } = createToolHost(host, {
    defaultId: "pi",
    list: () => [selected[1]],
  });
  expect(client.info.capabilities).toEqual(
    expect.arrayContaining(["fs.readIdentity", "search.partial"]),
  );
  const glob = await execute("glob", "glob", { path: x, pattern: "nested/**" });
  expect(glob.status, glob.error?.message).toBe("success");
  expect(glob.output).toContain("nested/可见.txt");
  expect(glob.output).not.toContain("other.txt");
  for (const output_mode of ["content", "files", "count"]) {
    const result = await execute("grep-" + output_mode, "grep", {
      path: x,
      pattern: "match",
      output_mode,
    });
    expect(result.status, result.error?.message).toBe("success");
    expect(result.output).toContain("可见.txt");
    expect(result.output).not.toMatch(/secret|forbidden|other\.txt|\.env/u);
    expect(result.metadata).toMatchObject({
      restricted: true,
      scanComplete: true,
    });
  }
});

it("S2 distinguishes skipped names and an empty directory", async () => {
  const { execute } = createToolHost(host, {
    defaultId: "pi",
    list: () => [selected[1]],
  });
  vi.spyOn(client, "request").mockImplementation((op, args, options) =>
    op === "fs.readdir"
      ? Promise.resolve({ count: 0, skipped: 1 })
      : original(op, args, options),
  );
  const result = await execute("skipped", "list", { path: "." });
  expect(result.output).not.toContain("Directory is empty");
  expect(result.output).toContain("incomplete");
  expect(result.metadata).toMatchObject({
    count: 0,
    scanComplete: false,
    displayLimited: false,
  });
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "S2 only returns partial results on an explicit request to a capable executor",
  async () => {
    const x = join(pipes.root, "x");
    await mkdir(x);
    await writeFile(join(x, "denied"), "hidden", { mode: 0 });
    const { execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => [selected[1]],
    });
    const normal = await execute("partial", "grep", {
      path: x,
      pattern: "no-hit",
    });
    expect(normal.metadata).toMatchObject({
      restricted: false,
      scanComplete: false,
      displayLimited: false,
    });
    const index = client.info.capabilities.indexOf("search.partial");
    expect(index).toBeGreaterThan(-1);
    client.info.capabilities.splice(index, 1);
    const older = await execute("legacy", "grep", {
      path: x,
      pattern: "no-hit",
    });
    expect(older.error?.message).toContain("EACCES");
  },
);

it("S2 keeps legacy directory reads scoped when fs.readIdentity is absent", async () => {
  const x = join(pipes.root, "x");
  await mkdir(x);
  const { execute } = createToolHost(host, {
    defaultId: "pi",
    list: () => [selected[1]],
  });
  const index = client.info.capabilities.indexOf("fs.readIdentity");
  expect(index).toBeGreaterThan(-1);
  client.info.capabilities.splice(index, 1);
  calls.length = 0;
  for (const name of ["grep", "glob", "list"]) {
    const r = await execute("blocked" + name, name, {
      path: x,
      ...(name !== "list" && { pattern: "no-hit" }),
    });
    expect(r.error?.message).toContain("fs.readIdentity");
  }
  expect(
    calls.filter((op) => op.startsWith("search.") || op === "fs.readdir"),
  ).toEqual([]);
  expect((await execute("old-list", "list", { path: "." })).output).toContain(
    "note.txt",
  );
  await writeFile(join(x, "file"), "ok");
  expect(
    (await execute("old-file", "read", { file_path: join(x, "file") })).output,
  ).toBe("1: ok");
});

const cpu = "/proc/cpuinfo";
const temperature = "/sys/devices/virtual/thermal/thermal_zone2/temp";
const modelPath = "/sys/firmware/devicetree/base/model";

function linuxSnapshots(
  supported: boolean,
  revoke = false,
): MockInstance<ExecClient["request"]> {
  const capabilities = client.info.capabilities.filter(
    (op) => op !== "fs.readSnapshot",
  );
  if (supported) capabilities.push("fs.readSnapshot");
  Object.assign(client.info, { platform: "linux", capabilities });
  const aliases = new Map([
    [join(root, "cpu"), cpu],
    [join(root, "events"), "/sys/kernel/tracing/trace_pipe"],
    ["/sys/class/thermal/thermal_zone2/temp", temperature],
    ["/proc/device-tree/model", modelPath],
    [join(root, "board"), modelPath],
  ]);
  const bytes = new Map([
    [cpu, "processor: 0\n"],
    [temperature, "45000\n"],
    [modelPath, "Test board\0"],
  ]);
  return vi.spyOn(client, "request").mockImplementation((op, args, options) => {
    if (typeof args.path === "string") {
      const path = aliases.get(args.path) ?? args.path;
      if (/^\/(?:proc|sys)\//u.test(path)) {
        if (op === "fs.path") return Promise.resolve({ path });
        if (op === "fs.stat" || op === "fs.pathStat")
          return Promise.resolve({
            ...(op === "fs.pathStat" && { path }),
            kind:
              path === "/sys/firmware/devicetree/base" ? "directory" : "file",
            version: [
              "1",
              "9007199254740993",
              path === temperature ? "4096" : "0",
              "0",
              "0",
            ],
          });
        const text = bytes.get(path);
        if (op === "fs.readSnapshot" && text && supported) {
          options?.onEvent?.("fileChunk", {
            offset: 0,
            base64: Buffer.from(text).toString("base64"),
          });
          if (revoke) grant.abort();
          return Promise.resolve({
            startByte: 0,
            sizeBytes: text.length,
            scannedBytes: text.length,
            stopReason: "eof",
          });
        }
        return Promise.reject(new Error("Unexpected virtual file operation"));
      }
    }
    return original(op, args, options);
  });
}

it.skipIf(process.platform === "win32").each([false, true])(
  "S5 gates Linux Read on explicit snapshot support (%s) without changing List or static Read",
  async (supported) => {
    const intercepted = linuxSnapshots(supported);
    const review = vi.fn(() => Promise.resolve(false));
    const { execute, manager } = createToolHost(
      host,
      { defaultId: "pi", list: () => [selected[1]] },
      { review },
    );
    manager.state.setLevel("auto-review");
    const remember = vi.spyOn(FileVersions.prototype, "remember");
    const cases = [
      [cpu, cpu, "processor: 0"],
      [join(root, "cpu"), cpu, "processor: 0"],
      [temperature, temperature, "45000"],
      ["/sys/class/thermal/thermal_zone2/temp", temperature, "45000"],
      [modelPath, modelPath, "Test board"],
      ["/proc/device-tree/model", modelPath, "Test board"],
      [join(root, "board"), modelPath, "Test board"],
    ];
    for (const [file_path, path, text] of cases) {
      const result = await execute(file_path, "read", { file_path });
      if (supported) {
        expect(result.status, result.error?.message).toBe("success");
        expect(result.output).toBe("1: " + text);
        expect(result.metadata).toMatchObject({
          path,
          snapshot: true,
          returnedBytes: text.length + 1,
        });
        expect(result.metadata?.nextCursor).toBeUndefined();
      } else {
        expect(result.status).toBe("error");
        expect(result.error?.message).toContain(
          "snapshot requires an upgraded executor",
        );
      }
    }
    // These targets are metadata-only fixtures. They must never be opened.
    for (const file_path of [
      "/proc/kmsg",
      "/proc/uptime",
      join(root, "events"),
    ]) {
      const result = await execute(file_path, "read", { file_path });
      expect(result.status).toBe("error");
      expect(result.error?.message).toContain(
        "not supported for bounded text reads",
      );
    }
    for (const dry_run of [true, false]) {
      for (const [tool, input] of [
        ["write", { content: "no" }],
        ["edit", { old_string: "old", new_string: "new" }],
      ] as const) {
        const result = await execute(tool + String(dry_run), tool, {
          ...input,
          dry_run,
          file_path: join(root, "cpu"),
        });
        expect(result.status).toBe("error");
      }
    }
    const verify = await execute("verify", "read", {
      file_path: "/proc/device-tree/model",
      verify_write: "attempt",
    });
    expect(verify.status).toBe("error");
    expect(verify.error?.message).toContain("Snapshots have no stable version");
    expect(remember).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    for (const file_path of [
      "/proc/self/environ",
      "/proc/1/environ",
      "/proc/2/task/3/environ",
    ]) {
      expect((await execute(file_path, "read", { file_path })).status).not.toBe(
        "success",
      );
    }
    expect(review).toHaveBeenCalledTimes(3);
    expect(
      intercepted.mock.calls
        .filter(([op]) => !metadataOps.includes(op))
        .map(([op, args]) => [
          op,
          args.root,
          args.path,
          args.expectedDeviceInode,
        ]),
    ).toEqual(
      supported
        ? cases.map(([, path]) => [
            "fs.readSnapshot",
            path,
            path,
            { dev: "1", ino: "9007199254740993" },
          ])
        : [],
    );
    await symlink(modelPath, join(root, "board"));
    for (const file_path of ["model", "cpuinfo", "temp"]) {
      await writeFile(join(root, file_path), "ordinary");
      const read = await execute(file_path, "read", { file_path });
      expect(read.output).toBe("1: ordinary");
    }
    expect(remember).toHaveBeenCalledTimes(3);
    remember.mockRestore();
    const list = await execute("list", "list", { path: "." });
    expect(list.output).toContain("board");
    expect(list.output).toContain("model");
  },
);

it.skipIf(process.platform === "win32")(
  "S5 blocks even an in-workspace snapshot before write verification or digest",
  async () => {
    const intercepted = linuxSnapshots(true);
    const { execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => [{ ...selected[1], root: "/sys/firmware/devicetree/base" }],
    });
    const result = await execute("verify", "read", {
      file_path: "model",
      verify_write: "attempt",
    });
    expect(result.status).toBe("error");
    expect(result.error?.message).toMatch(/snapshot/i);
    expect(
      intercepted.mock.calls.every(([op]) => metadataOps.includes(op)),
    ).toBe(true);
  },
);

it.runIf(process.platform === "linux")(
  "S5 reads the approved CPU alias on the real pipe and rejects a static cursor",
  async () => {
    await symlink(cpu, join(root, "processor"));
    const { execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => [selected[1]],
    });
    const input = { file_path: "processor", limit: 1 };
    const read = await execute("cpu", "read", input);
    expect(read.status, read.error?.message).toBe("success");
    expect(read.output).toContain(
      "1: " + (await readFile(cpu, "utf8")).split(":")[0],
    );
    expect(read.metadata).toMatchObject({
      snapshot: true,
      path: cpu,
      shownLineCount: 1,
    });
    const cursor = await execute("cursor", "read", {
      ...input,
      cursor: "static",
    });
    expect(cursor.error?.message).toMatch(/cannot resume/i);
    expect(calls.filter((op) => op === "fs.readSnapshot")).toHaveLength(1);
    expect(calls).not.toContain("fs.read");
  },
);

it.skipIf(process.platform === "win32")(
  "S5 discards received snapshot bytes when the grant expires before delivery",
  async () => {
    const intercepted = linuxSnapshots(true, true);
    const { execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => [selected[1]],
    });
    const result = await execute("revoked", "read", { file_path: modelPath });
    expect(
      intercepted.mock.calls.filter(([op]) => op === "fs.readSnapshot"),
    ).toHaveLength(1);
    expect(result.status).not.toBe("success");
    expect(JSON.stringify(result)).not.toContain("Test board");
  },
);

it.skipIf(process.platform === "win32")(
  "S2 discards a read whose workspace grant expired before returning",
  async () => {
    const { execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => [selected[1]],
    });
    vi.spyOn(client, "request").mockImplementation(
      async (op, args, options) => {
        const result = await original(op, args, options);
        if (op === "fs.read") grant.abort();
        return result;
      },
    );
    const result = await execute("revoked", "read", { file_path: "note.txt" });
    expect(result.status).not.toBe("success");
    expect(result.output ?? "").not.toContain("1: pi");
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "S2 lists names without requiring per-entry stat permission",
  async () => {
    const parent = join(pipes.root, "tree");
    const x = join(parent, "x");
    await mkdir(x, { recursive: true });
    await writeFile(join(x, "visible"), "ok");
    await writeFile(join(parent, "sibling"), "ok");
    const { execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => [selected[1]],
    });
    await chmod(x, 0o444);
    try {
      const result = await execute("names", "list", { path: x });
      expect(result.status, result.error?.message).toBe("success");
      expect(result.output).toContain("visible");
      for (const tool of ["glob", "grep"]) {
        const direct = await execute("direct-" + tool, tool, {
          path: x,
          pattern: tool === "glob" ? "**" : "ok",
        });
        expect(direct.status).toBe("error");
        expect(direct.error?.message).toContain("EACCES");
        const recursive = await execute("parent-" + tool, tool, {
          path: parent,
          pattern: tool === "glob" ? "**" : "ok",
        });
        expect(recursive.output, recursive.error?.message).toContain("sibling");
        expect(recursive.metadata).toMatchObject({
          scanComplete: false,
          displayLimited: false,
        });
      }
    } finally {
      await chmod(x, 0o700);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "S2 a looping config alias cannot make an unrelated file unreadable",
  async () => {
    await symlink(".aws", join(pipes.root, ".aws"));
    const { execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => [selected[1]],
    });
    const result = await execute("normal", "read", { file_path: "note.txt" });
    expect(result.status, result.error?.message).toBe("success");
    expect(result.output).toContain("1: pi");
  },
);

it("S2 revocation during image processing prevents media delivery and publication", async () => {
  const storage = join(pipes.root, "session-output");
  await mkdir(storage);
  const { default: sharp } = await import("sharp");
  const file_path = join(pipes.root, "sibling.png");
  await writeFile(
    file_path,
    await sharp({
      create: { width: 1, height: 1, channels: 3, background: "green" },
    })
      .png()
      .toBuffer(),
  );
  const { scheduler, request } = createToolHost(host, {
    defaultId: "pi",
    list: () => [selected[1]],
  });
  const req = request("expired-image", "view_image", { file_path });
  if (!req.environment) throw new Error("Missing environment");
  const prepare = images.prepareImage;
  const spy = vi
    .spyOn(images, "prepareImage")
    .mockImplementationOnce(async (...args) => {
      const image = await prepare(...args);
      grant.abort();
      return image;
    });
  try {
    const result = await scheduler.execute({
      ...req,
      environment: {
        ...req.environment,
        trustedRoots: () => [{ kind: "session-storage", path: storage }],
      },
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.status).not.toBe("success");
    expect(result.media).toBeUndefined();
    expect(await readdir(storage, { recursive: true })).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});

it.each(["list", "glob"])(
  "S2 revocation before %s output spill suppresses the file and result",
  async (tool) => {
    const storage = join(pipes.root, "session-output");
    await mkdir(storage);
    const { scheduler, request } = createToolHost(host, {
      defaultId: "pi",
      list: () => [selected[1]],
    });
    for (let i = 0; i < 340; i++)
      await writeFile(
        join(root, "entry-" + String(i) + "-" + "x".repeat(200)),
        "",
      );
    const req = request("spill-" + tool, tool, {
      path: ".",
      limit: 500,
      ...(tool === "glob" && { pattern: "**" }),
    });
    if (!req.environment) throw new Error("Missing environment");
    const write = sessionStorage.writeToolOutput;
    const spy = vi
      .spyOn(sessionStorage, "writeToolOutput")
      .mockImplementationOnce((input) => {
        grant.abort();
        return write(input);
      });
    try {
      const result = await scheduler.execute({
        ...req,
        environment: {
          ...req.environment,
          trustedRoots: () => [{ kind: "session-storage", path: storage }],
        },
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(result.status).not.toBe("success");
      expect(result.output ?? "").not.toContain("entry-");
      expect(await readdir(storage, { recursive: true })).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  },
);

it("S2 rechecks a workspace grant after the final output guard", async () => {
  const { execute } = createToolHost(host, {
    defaultId: "pi",
    list: () => [selected[1]],
  });
  const guard = outputGuard.guardToolOutput;
  const spy = vi
    .spyOn(outputGuard, "guardToolOutput")
    .mockImplementationOnce(async (...args) => {
      const bounded = await guard(...args);
      grant.abort();
      return bounded;
    });
  try {
    const result = await execute("after-guard", "read", note);
    expect(spy).toHaveBeenCalled();
    expect(result.status).not.toBe("success");
    expect(result.output ?? "").not.toContain("1: pi");
  } finally {
    spy.mockRestore();
  }
});

it.each(["host", "pi"])(
  "S3 rechecks %s script versions before remembering and matches only live grants",
  async (workspace) => {
    vi.stubEnv(
      "PATH",
      process.env.PATH?.split(process.platform === "win32" ? ";" : ":")
        .filter((p) => p !== "./node_modules/.bin")
        .join(process.platform === "win32" ? ";" : ":"),
    );
    try {
      const dir = workspace === "host" ? host : root;
      const file = join(dir, "task.sh");
      await writeFile(file, "# initial");
      const { manager, registry, execute } = createToolHost(host, {
        list: () => selected,
      });
      const remember = vi.spyOn(manager.state, "rememberGrant");
      const launch = vi.fn();
      vi.spyOn(registry, "start").mockImplementation(async (input) => {
        await input.beforeSpawn?.();
        launch();
        throw new Error("Intercepted before spawn");
      });
      let serial = 0;
      const run = (command = "./task.sh"): ReturnType<typeof execute> =>
        execute(String(++serial), "bash", { workspace, command });
      const pending = async (): Promise<
        ReturnType<typeof manager.listPending>[number]
      > => {
        await expect.poll(() => manager.listPending().length).toBe(1);
        return manager.listPending()[0];
      };
      const first = run();
      const request = await pending();
      if (process.platform === "win32") {
        rejectOneTimeOnly(manager, request);
        expect((await first).status).toBe("rejected");
        expect(remember).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
        return;
      }
      expect(request.metadata.rememberable).toBe(true);
      await writeFile(file, "# changed while waiting");
      manager.respond("host", request.id, { type: "always" });
      const again = await pending();
      expect(again.id).not.toBe(request.id);
      expect(remember).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      manager.respond("host", again.id, { type: "once" });
      await first;
      expect(remember).not.toHaveBeenCalled();
      const second = run();
      manager.respond("host", (await pending()).id, { type: "always" });
      await second;
      expect(remember).toHaveBeenCalledOnce();
      await writeFile(file, "# edited between calls");
      await run();
      expect(launch).toHaveBeenCalledTimes(3);
      const different = run("./task.sh --verbose");
      manager.respond("host", (await pending()).id, { type: "reject" });
      expect((await different).status).toBe("rejected");
      selected = selected.map((t) =>
        t.id === workspace
          ? { ...t, revoked: new AbortController().signal }
          : t,
      );
      const replaced = run();
      manager.respond("host", (await pending()).id, { type: "reject" });
      expect((await replaced).status).toBe("rejected");
      expect(launch).toHaveBeenCalledTimes(3);
      expect(calls).not.toContain("exec");
    } finally {
      vi.unstubAllEnvs();
    }
  },
  12000,
);

it.each(["host", "pi"])(
  "S3 tracks %s package programs and manifests across calls",
  async (workspace) => {
    const dir = workspace === "host" ? host : root;
    const manifest = join(dir, "package.json");
    const bin = join(dir, "bin");
    await mkdir(bin);
    const program = join(bin, "pnpm");
    await writeFile(program, "# test program", { mode: 0o755 });
    await writeFile(manifest, '{"scripts":{"test":"initial"}}');
    if (workspace === "host") vi.stubEnv("PATH", bin);
    else
      selected = selected.map((t) =>
        t.id === workspace ? { ...t, env: { PATH: bin } } : t,
      );
    try {
      const { manager, registry, execute } = createToolHost(host, {
        list: () => selected,
      });
      const remember = vi.spyOn(manager.state, "rememberGrant");
      const launch = vi.fn();
      vi.spyOn(registry, "start").mockImplementation(async (input) => {
        await input.beforeSpawn?.();
        launch();
        throw new Error("intercepted");
      });
      let serial = 0;
      const task = program + " test";
      const run = (command = task): ReturnType<typeof execute> =>
        execute(String(++serial), "bash", { workspace, command });
      const pending = async (): Promise<
        ReturnType<typeof manager.listPending>[number]
      > => {
        await expect.poll(() => manager.listPending().length).toBe(1);
        return manager.listPending()[0];
      };
      const first = run();
      const initial = await pending();
      if (process.platform === "win32") {
        rejectOneTimeOnly(manager, initial);
        expect((await first).status).toBe("rejected");
        expect(remember).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
        return;
      }
      expect(initial.metadata.rememberable).toBe(true);
      expect(initial.metadata.summary).toContain(manifest);
      expect(initial.metadata.summary).toContain(program);
      expect(initial.metadata.summary).toContain(
        "Always allow covers this project task",
      );
      const request = toUiPermissionRequest({ info: initial });
      expect(request.command).toBe(task);
      expect(request.description.split("\n")[0]).toBe(task);
      expect(request.description.split("Always allow")).toHaveLength(2);
      expect(request.choices.map((c) => c.id)).toContain("allow_always");
      const review = vi.fn<ReviewHook>(() => Promise.resolve(false));
      const ai = createToolHost(
        host,
        { list: () => selected },
        { review, policyLevel: "auto-review" },
      );
      expect(
        (await ai.execute("review-task", "bash", { workspace, command: task }))
          .status,
      ).toBe("rejected");
      const reviewed = review.mock.calls[0][0];
      expect(reviewed.summary).toBe(
        request.description.split("\nAlways allow")[0],
      );
      expect(JSON.stringify(reviewed.operation)).not.toContain("Always allow");
      expect(ai.manager.listPending()).toHaveLength(0);
      await writeFile(manifest, '{"scripts":{"test":"while waiting"}}');
      manager.respond("host", initial.id, { type: "always" });
      const next = await pending();
      expect(next.id).not.toBe(initial.id);
      expect(remember).not.toHaveBeenCalled();
      await writeFile(program, "# updated program");
      manager.respond("host", next.id, { type: "always" });
      const current = await pending();
      expect(current.id).not.toBe(next.id);
      expect(remember).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      manager.respond("host", current.id, { type: "once" });
      await first;
      const second = run();
      manager.respond("host", (await pending()).id, { type: "always" });
      await second;
      expect(remember).toHaveBeenCalledOnce();
      await writeFile(
        manifest,
        '{"scripts":{"pretest":"changed","test":"updated","posttest":"changed"}}',
      );
      await run();
      expect(launch).toHaveBeenCalledTimes(3);
      for (const command of [
        "pnpm test -- --watch",
        "pnpm test > report",
        "pnpm --filter other test",
        "pnpm test -- ./other",
      ]) {
        const changed = run(command.replace("pnpm", program));
        const request = await pending();
        if (command.includes("other")) {
          expect(request.metadata.rememberable).toBe(false);
          expect(request.metadata.summary).not.toContain("Always allow");
        }
        manager.respond("host", request.id, { type: "reject" });
        await changed;
      }
      const alt = join(dir, "alt");
      await mkdir(alt);
      await writeFile(join(alt, "pnpm"), "# other", { mode: 0o755 });
      const changePath = (path: string): void => {
        if (workspace === "host") vi.stubEnv("PATH", path);
        else
          selected = selected.map((t) =>
            t.id === workspace
              ? { ...t, env: { PATH: path, MARK: "not used for lookup" } }
              : t,
          );
      };
      changePath(bin);
      await run();
      expect(launch).toHaveBeenCalledTimes(4);
      const otherSession = execute(
        String(++serial),
        "bash",
        { workspace, command: task },
        "other",
      );
      manager.respond("other", (await pending()).id, { type: "reject" });
      await otherSession;
      changePath(alt);
      const moved = run("pnpm test");
      const old = await pending();
      expect(old.metadata.rememberable).toBe(false);
      expect(old.metadata.summary).not.toContain("Always allow");
      expect(old.metadata.summary).toContain(join(alt, "pnpm"));
      changePath(dir);
      manager.respond("host", old.id, { type: "once" });
      const unverified = await pending();
      expect(unverified.id).not.toBe(old.id);
      expect(unverified.metadata.rememberable).toBe(false);
      expect(unverified.metadata.summary).not.toContain("Always allow");
      manager.respond("host", unverified.id, { type: "reject" });
      await moved;
      expect(remember).toHaveBeenCalledOnce();
      changePath(bin);
      await rename(program, program + ".previous");
      await writeFile(program, "# replacement program", { mode: 0o755 });
      const replaced = run();
      manager.respond("host", (await pending()).id, { type: "reject" });
      await replaced;
      expect(launch).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllEnvs();
    }
  },
  15000,
);

it.skipIf(process.platform === "win32")(
  "S3 reviews known workspace programs found on the inherited PATH",
  async () => {
    const bin = join(host, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "ls"), "# fake", { mode: 0o755 });
    vi.stubEnv("PATH", bin + ":/usr/bin:/bin");
    try {
      const ask = vi.fn(() => Promise.resolve("reject" as const));
      const h = createToolHost(
        host,
        { list: () => selected },
        { permission: { ask } },
      );
      const launch = vi
        .spyOn(h.registry, "start")
        .mockRejectedValue(new Error("intercepted"));
      const run = (id: string): ReturnType<typeof h.execute> =>
        h.execute(id, "bash", { workspace: "host", command: "ls -l" });
      expect((await run("project")).status).toBe("rejected");
      const alias = join(pipes.root, "alias");
      await symlink(bin, alias);
      vi.stubEnv("PATH", alias + ":/usr/bin:/bin");
      expect((await run("alias")).status).toBe("rejected");
      const first = join(pipes.root, "first");
      await mkdir(first);
      const entry = join(first, "ls");
      vi.stubEnv("PATH", first + ":" + alias + ":/usr/bin:/bin");
      await writeFile(entry, "# no execute bit", { mode: 0o600 });
      expect((await run("file")).status).toBe("rejected");
      await rm(entry);
      await symlink("ls", entry);
      expect((await run("loop")).status).toBe("rejected");
      await rm(entry);
      await mkdir(entry);
      expect((await run("directory")).status).toBe("rejected");
      expect(launch).not.toHaveBeenCalled();
      vi.stubEnv("PATH", first + ":/usr/bin:/bin");
      await run("system");
      expect(launch).toHaveBeenCalledOnce();
      vi.stubEnv("PATH", bin);
      await h.execute("absent", "bash", {
        workspace: "host",
        command: "free -h",
      });
      expect(launch).toHaveBeenCalledTimes(2);
      expect(ask).toHaveBeenCalledTimes(5);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

// Exercise ordinary lookups without pnpm's relative PATH or runner Git overrides.
async function connectShellDevice(search = "/usr/bin:/bin"): Promise<void> {
  try {
    vi.stubEnv("PATH", search);
    for (const key of Object.keys(process.env))
      if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    client = await pipes.connect();
  } finally {
    vi.unstubAllEnvs();
  }
}
it.skipIf(process.platform === "win32").each(["", "/usr/local/bin:"])(
  "S3 checks device-only PATH entries before trusting a simple query (prefix %s)",
  async (prefix) => {
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "ls"), "# fake", { mode: 0o755 });
    try {
      vi.stubEnv("PATH", prefix + bin + ":/usr/bin:/bin");
      client = await pipes.connect();
    } finally {
      vi.unstubAllEnvs();
    }
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const h = createToolHost(
      host,
      { list: () => selected },
      { permission: { ask } },
    );
    const launch = vi
      .spyOn(h.registry, "start")
      .mockRejectedValue(new Error("intercepted"));
    for (const command of ["ls -l", "ls -l | wc -l"]) {
      const result = await h.execute(command, "bash", {
        workspace: "pi",
        command,
      });
      expect(result.status, result.error?.message).toBe("rejected");
    }
    expect(launch).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(2);
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["default", "auto-review", "full-access"] as const)(
  "S3 binds only an approved SSH start to its canonical directory in %s",
  async (level) => {
    await connectShellDevice();
    const x = join(pipes.root, "x");
    await mkdir(x);
    await writeFile(join(x, "plain"), "outside\n");
    await symlink(x, join(root, "link"));
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const review = vi.fn(() => Promise.resolve(false));
    const h = createToolHost(
      host,
      { defaultId: "pi", list: () => [selected[1]] },
      { permission: { ask }, review, policyLevel: level },
    );
    const observed = vi.spyOn(client, "request");
    const lastExec = (): unknown =>
      observed.mock.calls.filter(([op]) => op === "exec").at(-1)?.[1];
    let call = 0;
    const run = async (command: string, cwd?: string): Promise<string> => {
      const r = await h.execute(String(++call), "bash", {
        command,
        ...(cwd && { cwd }),
      });
      expect(r.status, command + " " + String(r.error?.message)).toBe(
        "success",
      );
      return r.output ?? "";
    };
    for (const cwd of [x, "link"]) {
      expect(await run("pwd", cwd)).toContain(x);
      expect(lastExec()).toMatchObject({
        root: x,
        cwd: x,
        file: client.info.shellPath,
      });
    }
    expect(await run("cd ../x && ls -la")).toContain("plain");
    expect(lastExec()).toMatchObject({ root, cwd: root });
    expect(await run("cat ../x/plain | wc -l")).toMatch(/\n\s*1\s*$/u);
    expect(await run("cat plain", x)).toContain("outside");
    expect(await run("df -h /")).toContain("/");
    expect(await run("pwd")).toContain(root);
    expect(lastExec()).toMatchObject({ root, cwd: root });
    expect(ask).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    expect(
      observed.mock.calls.filter(
        ([op]) => op === "fs.read" || op === "fs.writeAtomic",
      ),
    ).toHaveLength(0);
    expect(selected[1].root).toBe(root);
  },
  30000,
);

it
  .skipIf(process.platform === "win32")
  .each(["default", "auto-review"] as const)(
  "S3 only queries metadata until approval for SSH output and sensitive targets in %s",
  async (level) => {
    await connectShellDevice();
    const x = join(pipes.root, "x");
    await mkdir(x);
    for (const name of ["plain", ".env", "task.sh", "package.json"])
      await writeFile(join(x, name), "fixture");
    await symlink(join(x, ".env"), join(root, "linked"));
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const review = vi.fn(() => Promise.resolve(false));
    const h = createToolHost(
      host,
      { defaultId: "pi", list: () => [selected[1]] },
      { permission: { ask }, review, policyLevel: level },
    );
    const observed = vi.spyOn(client, "request");
    let count = 0;
    for (const command of [
      "cat note.txt | wc -l > ../x/count",
      "cat note.txt | wc -l > ../x/plain",
      "cd ../x && pwd > report",
      "cat ../x/.env",
      "cat /proc/self/environ",
      "cat linked",
      "grep -rl item ../x",
      "ls -R ../x",
      "./../x/task.sh",
      "sh ../x/task.sh",
      "pnpm test",
      "git status",
    ]) {
      const result = await h.execute(command, "bash", { command });
      expect(result.status, command + " " + String(result.error?.message)).toBe(
        "rejected",
      );
      expect(ask.mock.calls.length + review.mock.calls.length).toBe(++count);
    }
    const approvals = level === "default" ? ask.mock.calls : review.mock.calls;
    expect(JSON.stringify(approvals[0])).toContain(
      "write " + join(x, "count") + " (new)",
    );
    expect(JSON.stringify(approvals[1])).toContain(
      "write " + join(x, "plain") + " (existing)",
    );
    for (const [op, args] of observed.mock.calls) {
      if (op === "exec")
        expect(["/usr/bin/printenv", "/bin/test"]).toContain(args.file);
      else expect(metadataOps).toContain(op);
    }
    await expect(stat(join(x, "count"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const preview = await h.execute("write", "write", {
      file_path: join(x, "count"),
      content: "no",
      dry_run: true,
    });
    expect(preview.status, preview.error?.message).toBe("success");
    expect(observed.mock.calls.some(([op]) => op === "fs.writeAtomic")).toBe(
      false,
    );
  },
  30000,
);

it.skipIf(process.platform === "win32")(
  "S3 runs explicit Git queries and a concurrent Read over the same SSH binding",
  async () => {
    await connectShellDevice();
    const x = join(pipes.root, "x");
    execFileSync("/usr/bin/git", ["init", "-q", x]);
    await writeFile(join(x, "tracked.txt"), "fixture");
    await symlink(x, join(root, "link"));
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const h = createToolHost(
      host,
      { defaultId: "pi", list: () => [selected[1]] },
      { permission: { ask } },
    );
    const observed = vi.spyOn(client, "request");
    const [first, second, read] = await Promise.all([
      h.execute("cwd", "bash", { cwd: x, command: "/usr/bin/git status" }),
      h.execute("link", "bash", { command: "cd link && /usr/bin/git status" }),
      h.execute("read", "read", note),
    ]);
    for (const result of [first, second]) {
      expect(result.status, result.error?.message).toBe("success");
      expect(result.output).toContain("tracked.txt");
    }
    expect(read.output).toBe("1: pi");
    expect(ask).not.toHaveBeenCalled();
    const metadata = observed.mock.calls.filter(
      ([op, args]) => op === "exec" && args.file === "/usr/bin/git",
    );
    expect(metadata.length).toBeGreaterThan(1);
    for (const [, params] of metadata) {
      expect(params).toMatchObject({ root: x, cwd: x });
      expect(params.args).not.toContain("status");
    }
    expect(observed.mock.calls.filter(([op]) => op === "fs.read")).toHaveLength(
      1,
    );
    expect(
      (await h.execute("bare", "bash", { cwd: x, command: "git status" }))
        .status,
    ).toBe("rejected");
    expect(ask).toHaveBeenCalledOnce();
  },
  30000,
);

it.skipIf(process.platform === "win32")(
  "S3 scopes a remembered script to the additional SSH grant and checks it at dispatch",
  async () => {
    await connectShellDevice();
    const x = join(pipes.root, "w2");
    await mkdir(x);
    await writeFile(join(x, "task.sh"), "# fixture");
    const second = new AbortController();
    selected.push({
      ...selected[1],
      root: x,
      id: "w2",
      revoked: second.signal,
    });
    const { manager, registry, execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => selected,
    });
    const launches = vi.fn();
    const start = vi
      .spyOn(registry, "start")
      .mockImplementation(async (input) => {
        await input.beforeSpawn?.();
        launches();
        throw new Error("Intercepted before launch");
      });
    const run = (id: string): ReturnType<typeof execute> =>
      execute(id, "bash", { cwd: x, command: "./task.sh" });
    const first = run("one");
    await expect.poll(() => manager.listPending().length).toBe(1);
    const ask = manager.listPending()[0];
    expect(ask.metadata.rememberable).toBe(true);
    manager.respond("host", ask.id, { type: "always" });
    await first;
    selected.reverse();
    await run("reordered");
    expect(launches).toHaveBeenCalledTimes(2);
    start.mockRestore();
    const sent = vi.fn();
    const original = client.request.bind(client);
    const queued = vi.fn();
    vi.spyOn(client, "request").mockImplementation(
      async (op, params, options) => {
        if (op !== "exec" || params.file !== client.info.shellPath)
          return original(op, params, options);
        queued();
        second.abort();
        selected = selected.filter((t) => t.id !== "w2");
        options?.check?.();
        sent();
        throw new Error("Intercepted before sending");
      },
    );
    expect((await run("queued")).status).not.toBe("success");
    expect(queued).toHaveBeenCalledOnce();
    expect(sent).not.toHaveBeenCalled();
    const pi = selected.find((t) => t.id === "pi");
    if (!pi) throw new Error("missing starting workspace");
    selected.push({
      ...pi,
      root: x,
      id: "w2",
      revoked: new AbortController().signal,
    });
    const readded = run("readded");
    await expect.poll(() => manager.listPending().length).toBe(1);
    manager.respond("host", manager.listPending()[0].id, { type: "reject" });
    expect((await readded).status).toBe("rejected");
    expect(queued).toHaveBeenCalledOnce();
  },
  15000,
);
it.skipIf(process.platform === "win32")(
  "S3 cancels a second pending approval when the SSH start is revoked",
  async () => {
    await connectShellDevice();
    const file = join(root, "task.sh");
    await writeFile(file, "# initial");
    const { manager, registry, execute } = createToolHost(host, {
      defaultId: "pi",
      list: () => selected,
    });
    const launch = vi.fn();
    vi.spyOn(registry, "start").mockImplementation(async (input) => {
      await writeFile(file, "# changed during reservation");
      await input.beforeSpawn?.();
      launch();
      throw new Error("Intercepted before spawn");
    });
    const remember = vi.spyOn(manager.state, "rememberGrant");
    const pending = execute("revocation", "bash", { command: "./task.sh" });
    await expect.poll(() => manager.listPending().length).toBe(1);
    const prior = manager.listPending()[0];
    manager.respond("host", prior.id, { type: "always" });
    await expect.poll(() => manager.listPending().length).toBe(1);
    expect(manager.listPending()[0].id).not.toBe(prior.id);
    grant.abort();
    try {
      await expect.poll(() => manager.listPending()).toHaveLength(0);
    } finally {
      for (const request of manager.listPending())
        manager.respond("host", request.id, { type: "reject" });
      await pending;
    }
    expect(launch).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();
  },
  15000,
);

it
  .skipIf(process.platform === "win32")
  .each(["default", "auto-review"] as const)(
  "P09 uses the sibling SSH grant only for ordinary Shell outputs in %s",
  async (level) => {
    await connectShellDevice();
    const w2 = join(pipes.root, "w2");
    await mkdir(w2);
    await symlink(host, join(w2, "link"), "dir");
    await writeFile(join(w2, "task.sh"), "# fixture");
    const start = { ...selected[1], sessionOwnerId: "main" };
    const sibling = {
      ...start,
      id: "w2",
      root: w2,
      revoked: new AbortController().signal,
    };
    selected = [start, sibling];
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const review = vi.fn(() => Promise.resolve(false));
    const { execute } = createToolHost(
      host,
      { defaultId: "pi", list: () => selected },
      { permission: { ask }, review, policyLevel: level },
    );
    const observed = vi.spyOn(client, "request");
    const command = "pwd > ../w2/out";
    const result = await execute("ordinary", "bash", { command });
    expect(result.status, result.error?.message).toBe("success");
    expect(result.metadata).toMatchObject({ workspace: "pi", exitCode: 0 });
    expect(await readFile(join(w2, "out"), "utf8")).toBe(root + "\n");
    expect(
      (await execute("copy", "bash", { command: "cp note.txt ../w2/copied" }))
        .status,
    ).toBe("success");
    expect(await readFile(join(w2, "copied"), "utf8")).toBe("pi");
    expect(ask).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    expect(
      observed.mock.calls.find(
        ([op, args]) => op === "exec" && args.file === client.info.shellPath,
      )?.[1],
    ).toMatchObject({ root, cwd: root });
    expect(
      (await execute("next", "bash", { command: "pwd" })).output,
    ).toContain(root);
    for (const denied of [
      "pwd > ../w2/.env",
      "pwd > ../w2/link/out",
      "sh ../w2/task.sh",
    ]) {
      expect((await execute(denied, "bash", { command: denied })).status).toBe(
        "rejected",
      );
    }
    for (const other of [
      { ...sibling, fsId: "another-account" },
      { ...sibling, sessionOwnerId: "another-root" },
    ]) {
      selected = [start, other];
      expect((await execute(other.fsId, "bash", { command })).status).toBe(
        "rejected",
      );
    }
    await expect(stat(join(host, "out"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(level === "default" ? ask : review).toHaveBeenCalledTimes(5);
  },
);

it.skipIf(process.platform === "win32").each(["reservation", "dispatch"])(
  "P09 rechecks the original SSH output grant at Shell %s",
  async (phase) => {
    await connectShellDevice();
    const w2 = join(pipes.root, "w2");
    await mkdir(w2);
    const target = new AbortController();
    const sibling = {
      ...selected[1],
      id: "w2",
      root: w2,
      revoked: target.signal,
    };
    selected.push(sibling);
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const { execute, registry } = createToolHost(
      host,
      { defaultId: "pi", list: () => selected },
      { permission: { ask } },
    );
    const replace = vi.fn(() => {
      selected = selected.filter((t) => t !== sibling);
      target.abort();
      selected.push({ ...sibling, revoked: new AbortController().signal });
    });
    if (phase === "reservation") {
      const start = registry.start.bind(registry);
      vi.spyOn(registry, "start").mockImplementationOnce((input) => {
        replace();
        return start(input);
      });
    } else {
      const request = client.request.bind(client);
      vi.spyOn(client, "request").mockImplementation((op, params, options) => {
        if (
          op === "exec" &&
          params.file === client.info.shellPath &&
          !target.signal.aborted
        )
          replace();
        return request(op, params, options);
      });
    }
    const command = "pwd > ../w2/out";
    expect((await execute("old", "bash", { command })).status).not.toBe(
      "success",
    );
    expect(replace).toHaveBeenCalledOnce();
    await expect(stat(join(w2, "out"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await execute("fresh", "bash", { command })).status).toBe(
      "success",
    );
    expect(await readFile(join(w2, "out"), "utf8")).toBe(root + "\n");
    expect(ask).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === "win32")(
  "S3 checks same-device program roots even with a permitted Shell output",
  async () => {
    const w2 = join(pipes.root, "w2"),
      bin = join(w2, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "ls"), "# fixture", { mode: 0o755 });
    selected.push({
      ...selected[1],
      root: w2,
      id: "w2",
      revoked: new AbortController().signal,
    });
    await connectShellDevice(bin + ":/usr/bin:/bin");
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const { execute, registry } = createToolHost(
      host,
      { defaultId: "pi", list: () => selected },
      { permission: { ask } },
    );
    const launch = vi
      .spyOn(registry, "start")
      .mockRejectedValue(new Error("intercepted"));
    for (const command of ["ls -la", "ls -la > ../w2/out"]) {
      const result = await execute(command, "bash", { command });
      expect(result.status, result.error?.message).toBe("rejected");
    }
    selected[1] = { ...selected[1], env: { PATH: bin + ":/usr/bin:/bin" } };
    expect(
      (await execute("override", "bash", { command: "pwd > ../w2/out" }))
        .status,
    ).toBe("rejected");
    expect(ask).toHaveBeenCalledTimes(3);
    expect(launch).not.toHaveBeenCalled();
    await expect(stat(join(w2, "out"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.skipIf(process.platform === "win32").each(["cwd", "output"])(
  "S3 prepares only the owned scratch on the first explicit Shell %s",
  async (use) => {
    const home = await connectManagedDevice();
    const scratch = join(home, "sessions", "main", "scratch");
    const foreign = join(home, "sessions", "other", "scratch");
    selected[1] = { ...selected[1], sessionOwnerId: "main" };
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const { execute } = createToolHost(
      host,
      { defaultId: "pi", list: () => [selected[1]] },
      { permission: { ask } },
    );
    const trace = vi.spyOn(client, "request");
    const plain = await execute("plain", "bash", { command: "pwd" });
    expect(plain.status, plain.error?.message).toBe("success");
    await expect(stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
    const name = join(scratch, "first.txt");
    const result = await execute(
      "first",
      "bash",
      use === "cwd"
        ? { command: "pwd", cwd: scratch }
        : { command: 'echo fixture > "' + name + '"' },
    );
    expect(result.status, result.error?.message).toBe("success");
    expect(result.metadata?.exitCode, result.output).toBe(0);
    if (use === "cwd") expect(result.output).toContain(scratch);
    else expect(await readFile(name, "utf8")).toBe("fixture\n");
    expect(ask).not.toHaveBeenCalled();
    const next = await execute("next", "bash", { command: "pwd" });
    expect(next.output).toContain(root);
    expect(
      (
        await execute("foreign", "bash", {
          command: 'echo x > "' + join(foreign, "out") + '"',
        })
      ).status,
    ).toBe("rejected");
    await expect(stat(foreign)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      trace.mock.calls
        .filter(([op]) => op === "fs.mkdir")
        .map(([, params]) => params.path),
    ).toEqual([scratch]);
    expect(trace.mock.calls.some(([op]) => op === "fs.writeAtomic")).toBe(
      false,
    );
  },
  20000,
);

// A sibling on the same account supplies a grant, never a replacement cwd.
function siblingWrite(): ReturnType<typeof createToolHost> & {
  db: ReturnType<typeof initDatabase>;
  sibling: AbortController;
  path: string;
} {
  const db = initDatabase({ dbPath: join(host, "host.db") });
  const sibling = new AbortController();
  const path = selected[2].root;
  selected[2] = {
    ...selected[2],
    fsId: selected[1].fsId,
    revoked: sibling.signal,
  };
  const h = createToolHost(host, { defaultId: "pi", list: () => selected });
  return { ...h, db, sibling, path };
}

it("S4 keeps the old one-root protocol for direct and nested writes only", async () => {
  const { execute, manager, path } = siblingWrite();
  const info = client.info;
  expect(info.capabilities).toContain("fs.parentIdentity");
  vi.spyOn(client, "info", "get").mockReturnValue({
    ...info,
    capabilities: info.capabilities.filter((c) => c !== "fs.parentIdentity"),
  });
  const nested = join(root, "child");
  await mkdir(nested);
  selected.push({
    ...selected[2],
    id: "inside",
    root: nested,
    revoked: new AbortController().signal,
  });
  manager.state.setLevel("full-access");
  const observed = vi.spyOn(client, "request");
  for (const dir of [path, host]) {
    const args = { file_path: join(dir, "missing/file"), content: "hello" };
    const result = await execute(dir, "write", args);
    expect(result.error?.message).toContain("fs.parentIdentity");
    expect(
      (await execute("preview" + dir, "write", { ...args, dry_run: true }))
        .status,
    ).toBe("success");
  }
  expect(calls).not.toContain("fs.mkdir");
  expect(calls).not.toContain("fs.writeAtomic");
  for (const [workspace, file_path] of [
    ["pi", "child/note"],
    ["test", "direct/file"],
  ]) {
    const result = await execute(workspace, "write", {
      workspace,
      file_path,
      content: "ok",
    });
    expect(result.status, result.error?.message).toBe("success");
  }
  expect(await readFile(join(nested, "note"), "utf8")).toBe("ok");
  const alias = join(host, "alias");
  await symlink(nested, alias, directoryLink);
  const via = await execute("alias", "write", {
    file_path: join(alias, "note"),
    content: "alias",
  });
  expect(via.status, via.error?.message).toBe("success");
  expect(await readFile(join(nested, "note"), "utf8")).toBe("alias");
  expect(await readFile(join(path, "direct/file"), "utf8")).toBe("ok");
  for (const [op, args] of observed.mock.calls)
    if (op === "fs.writeAtomic" || op === "fs.mkdir")
      expect(args).not.toHaveProperty("parentIdentity");
});

it.each([
  "success",
  "lost",
  "swap",
  "cancel",
  "revoke",
  "ancestor",
  "exists",
] as const)(
  "S4 verifies each directory receipt before advancing (%s)",
  async (phase) => {
    const { path, sibling, scheduler, request, db } = siblingWrite();
    const stop = new AbortController();
    if (phase === "ancestor")
      selected.push({
        ...selected[2],
        id: "ancestor",
        root: join(path, ".."),
        revoked: new AbortController().signal,
      });
    const a = join(path, "a"),
      b = join(a, "b"),
      file = join(b, "note");
    const identity = async (
      dir: string,
    ): Promise<{ dev: string; ino: string }> => {
      const st = await stat(dir, { bigint: true });
      return { dev: String(st.dev), ino: String(st.ino) };
    };
    let parent = path;
    let expected = await identity(path);
    const sent: string[] = [];
    vi.spyOn(client, "request").mockImplementation(
      async (op, args, options) => {
        if (op !== "fs.mkdir" && op !== "fs.writeAtomic")
          return original(op, args, options);
        const child = [a, b, file][sent.length];
        expect(args).toMatchObject({
          path: child,
          root: parent,
          parentIdentity: expected,
        });
        sent.push(child);
        if (op === "fs.writeAtomic") return original(op, args, options);
        expect(args.recursive).toBe(false);
        if (phase === "exists" && child === b) await mkdir(b);
        if (phase === "lost" && child === b) {
          if (!options?.writeProgress) throw new Error("No directory progress");
          options.writeProgress.parents = "creating";
          throw new ExecError("DISCONNECTED", "lost mkdir", true, true);
        }
        const receipt = await original(op, args, options);
        parent = child;
        expected = await identity(child);
        expect(receipt).toEqual({ path: child, identity: expected });
        if (phase === "swap") {
          await rename(a, join(path, "moved"));
          await mkdir(a);
        }
        if (phase === "cancel") stop.abort();
        if (phase === "revoke" || phase === "ancestor") sibling.abort();
        return receipt;
      },
    );
    const result = await scheduler.execute({
      ...request("dirs", "write", { file_path: file, content: "new" }),
      signal: stop.signal,
    });
    expect(await readdir(path)).toContain("a");
    if (phase === "success") {
      expect(result.status, result.error?.message).toBe("success");
      expect(sent).toEqual([a, b, file]);
      expect(await readFile(file, "utf8")).toBe("new");
    } else {
      expect(result.status).not.toBe("success");
      expect(sent).toEqual(
        phase === "lost" || phase === "exists" ? [a, b] : [a],
      );
      expect(result.metadata).toMatchObject({
        directoriesCreated: true,
        directoriesCreatedCount: 1,
      });
      expect(result.metadata?.remoteWriteId).toBeUndefined();
      expect([result.error?.message, result.output].join(" ")).toContain(
        "not committed",
      );
      if (phase === "lost")
        expect(result.error?.message).toContain("unconfirmed");
      expect(remoteWriteSummary(db, "host")).toBeUndefined();
      expect(await readdir(a)).toEqual(phase === "exists" ? ["b"] : []);
    }
  },
);

it.each([false, true])(
  "S4 uses only continuous grants when a nested target is removed during lease acquisition (re-add %s)",
  async (readd) => {
    const { execute, path } = siblingWrite();
    const child = join(path, "nested");
    await mkdir(child);
    const nested = new AbortController();
    selected.push({
      ...selected[2],
      id: "nested",
      root: child,
      revoked: nested.signal,
    });
    const acquire = selected[1].acquire?.bind(selected[1]);
    if (!acquire) throw new Error("Missing lease");
    selected[1] = {
      ...selected[1],
      acquire: (...args): Promise<ExecutionLease> => {
        const removed = selected.pop();
        if (removed?.id !== "nested") throw new Error("Missing nested target");
        nested.abort();
        if (readd)
          selected.push({ ...removed, revoked: new AbortController().signal });
        return acquire(...args);
      },
    };
    const result = await execute("nested", "write", {
      file_path: join(child, "new"),
      content: "ok",
    });
    expect(result.status === "success", result.error?.message).toBe(!readd);
    expect(await readdir(child)).toEqual(readd ? [] : ["new"]);
    expect(calls.includes("fs.writeAtomic")).toBe(!readd);
  },
);

it("S4 recalculates the covering grant before sending when the nested root goes away during resolution", async () => {
  const { execute, path } = siblingWrite();
  const nested = join(path, "nested");
  await mkdir(nested);
  const revoked = new AbortController();
  selected.push({
    ...selected[2],
    id: "nested",
    root: nested,
    revoked: revoked.signal,
  });
  const file = join(nested, "note");
  let lookups = 0;
  vi.spyOn(client, "request").mockImplementation((op, args, options) => {
    if (
      (op === "fs.path" || op === "fs.pathStat") &&
      args.path === file &&
      args.mode === "targetPath" &&
      ++lookups === 3
    )
      revoked.abort();
    return original(op, args, options);
  });
  const result = await execute("covered", "write", {
    file_path: file,
    content: "yes",
  });
  expect(revoked.signal.aborted).toBe(true);
  expect(result.status, result.error?.message).toBe("success");
  expect(await readFile(file, "utf8")).toBe("yes");
});

it("S4 invalidates an outstanding sensitive target approval on removal", async () => {
  const { execute, manager, path, sibling } = siblingWrite();
  const waiting = execute("wait", "write", {
    file_path: join(path, ".env"),
    content: "no",
  });
  await expect.poll(() => manager.listPending().length).toBe(1);
  sibling.abort();
  await expect.poll(() => manager.listPending().length).toBe(0);
  expect((await waiting).status).toBe("error");
  expect(calls).not.toContain("fs.writeAtomic");
  expect((await execute("unaffected", "read", note)).output).toBe("1: pi");
});

it.each(["target", "origin", "unrelated", "added"] as const)(
  "S4 rechecks the selected grants after upload credit (%s)",
  async (phase) => {
    const { execute, path, sibling, db } = siblingWrite();
    const nested = join(path, "more");
    await mkdir(nested);
    const extra = new AbortController();
    selected.push({
      ...selected[2],
      root: host,
      id: "extra",
      revoked: extra.signal,
    });
    const content = "v".repeat(
      2 * (client.info.writeWindowBytes ?? 0) + 1024 * 1024,
    );
    let changed = false;
    writeFault = (op, params, options): ReturnType<ExecClient["request"]> =>
      original(op, params, {
        ...options,
        onEvent(kind) {
          if (kind !== "writeProgress" || changed) return;
          changed = true;
          if (phase === "origin") grant.abort();
          if (phase === "added")
            selected.push({
              ...selected[2],
              root: nested,
              id: "added",
              revoked: new AbortController().signal,
            });
          if (phase === "unrelated") {
            extra.abort();
            selected.reverse();
          }
          if (phase === "target") {
            sibling.abort();
            selected[2] = {
              ...selected[2],
              revoked: new AbortController().signal,
            };
          }
        },
      });
    const target = join(phase === "added" ? nested : path, "note.txt");
    const result = await execute("upload", "write", {
      file_path: target,
      content,
    });
    expect(changed).toBe(true);
    expect(calls.filter((op) => op === "fs.writeAtomic")).toHaveLength(1);
    if (phase === "unrelated" || phase === "added") {
      expect(result.status, result.error?.message).toBe("success");
      expect(await readFile(target, "utf8")).toBe(content);
    } else {
      expect(result.status).toBe("error");
      expect(result.error?.message).toContain("not committed");
      expect(await readFile(target, "utf8")).toBe("test");
      expect(remoteWriteSummary(db, "host")).toBeUndefined();
    }
    expect(
      (
        await execute("other", "read", {
          workspace: "test",
          file_path: "note.txt",
          limit: 1,
        })
      ).status,
    ).toBe("success");
  },
);

it.skipIf(process.platform === "win32")(
  "S4 reports unconfirmed cleanup when the staging directory moves during upload",
  async () => {
    const { path, execute } = siblingWrite();
    const dir = join(path, "active");
    const moved = join(path, "moved");
    await mkdir(dir);
    let changed = false;
    writeFault = (op, params, options): ReturnType<ExecClient["request"]> =>
      original(op, params, {
        ...options,
        onEvent(kind) {
          if (changed || kind !== "writeProgress") return;
          renameSync(dir, moved);
          mkdirSync(dir);
          changed = true;
        },
      });
    const result = await execute("swap-upload", "write", {
      file_path: join(dir, "new"),
      content: "s".repeat(1024 * 1024),
    });
    expect(changed).toBe(true);
    expect(result.status).toBe("error");
    expect(result.error?.message).toContain(
      "Temporary file cleanup is unconfirmed",
    );
    expect(result.error?.message).toContain("not committed");
    expect(result.metadata?.stagingCleanupUnconfirmed).toBe(true);
    expect(await readdir(dir)).toEqual([]);
    expect(await readdir(moved)).toHaveLength(1);
    expect(await readdir(moved)).not.toContain("new");
    expect(pendingRemoteWrites("host")).toEqual([]);
  },
);

it.each(["target", "origin"] as const)(
  "S4 retains the original receipt after losing the %s grant",
  async (removed) => {
    const { path, sibling, execute } = siblingWrite();
    const file_path = join(path, "empty");
    writeFault = async (
      op,
      args,
      options,
    ): ReturnType<ExecClient["request"]> => {
      // The peer really commits. Only the reply to the host is dropped.
      await original(op, args, { ...options, writeProgress: undefined });
      if (removed === "origin") grant.abort();
      else sibling.abort();
      throw new ExecError("DISCONNECTED", "lost", true, true);
    };
    const result = await execute("empty", "write", { file_path, content: "" });
    const [row] = pendingRemoteWrites("host");
    expect(row).toMatchObject({
      workspace: "pi",
      fsId: "device-pi",
      path: file_path,
    });
    expect(result.output).toContain(row.id);
    expect(result.output).toContain("Do not replay");
    expect(result.output?.includes("verify_write=")).toBe(removed === "target");
    expect(result.metadata?.diff).toBeUndefined();
    expect((await stat(file_path)).size).toBe(0);
    closeDatabase();
    initDatabase({ dbPath: join(host, "host.db") });
    const h = createToolHost(host, {
      defaultId: removed === "target" ? "pi" : "test",
      list: () => selected.filter((t) => !t.revoked.aborted),
    });
    calls.length = 0;
    const verified = await h.execute("check", "read", {
      file_path,
      verify_write: row.id,
    });
    if (removed === "target") {
      expect(verified.output, verified.error?.message).toContain(
        "Verified current contents match exactly",
      );
      expect(verified.output).toContain("outcome remains unknown");
      expect(pendingRemoteWrites("host")).toEqual([]);
    } else {
      expect(verified.error?.message).toContain("Cannot verify");
      expect(calls).not.toContain("fs.read");
      expect(pendingRemoteWrites("host")).toEqual([row]);
    }
    expect(calls).not.toContain("fs.writeAtomic");
  },
);

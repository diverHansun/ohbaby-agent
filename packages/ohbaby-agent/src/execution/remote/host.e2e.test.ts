import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExecutionTarget } from "../types.js";
import { createToolHost } from "./host.test-utils.js";
import { PipeFixture } from "./pipe.test-utils.js";

import { ExecError, type ExecClient } from "./client.js";
import { resultToToolState } from "../../core/lifecycle/lifecycle.js";
import { serializeHistoryMessages } from "../../core/context/serializer.js";
let execParams: Record<string, unknown> | undefined;
let client: ExecClient;
let fault: ExecClient["request"] | undefined;
let pipes: PipeFixture;
let host: string, root: string;
let selected: ExecutionTarget[];
let grant: AbortController;
let leases: number;
let acquired: string[];
let calls: string[];
beforeEach(async () => {
  pipes = await PipeFixture.create();
  client = await pipes.connect();
  fault = undefined;
  host = join(pipes.root, "host");
  root = join(pipes.root, "pi");
  grant = new AbortController();
  acquired = [];
  calls = [];
  leases = 0;
  const original = client.request.bind(client);
  vi.spyOn(client, "request").mockImplementation((op, params, options) => {
    calls.push(op);
    if (op === "exec") execParams = params;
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
        acquire: (_signal: AbortSignal, check: () => void) => {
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
it("A1 leaves explicit host calls available while the turn default is offline", async () => {
  selected[1] = { ...selected[1], acquire: undefined };
  const { execute } = createToolHost(host, {
    defaultId: "pi",
    list: () => selected,
  });
  expect((await execute("offline", "read", note)).status).toBe("error");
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
    acquire: async (...args) => {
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
  await symlink("note.txt", join(root, "alias"));
  const { promise, resolve } = deferred();
  const acquire = selected[1].acquire?.bind(selected[1]);
  if (!acquire) throw new Error("Missing test lease");
  let first = true;
  selected[1] = {
    ...selected[1],
    acquire: async (...args) => {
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
        ...note,
        content: "dry",
        dry_run: true,
      }),
      request("alias", "read", { workspace: "pi", file_path: "alias" }),
    ],
  });
  await expect.poll(() => calls.includes("fs.path")).toBe(true);
  expect(calls).not.toContain("fs.read");
  resolve();
  const [a, b] = await batch;
  expect(a.status, a.error?.message).toBe("success");
  expect(b.output, b.error?.message).toBe("1: pi");
});
it("A3 removes an outstanding approval on revocation and cannot read another workspace", async () => {
  const { execute, manager } = createToolHost(host, { list: () => selected });
  await writeFile(join(root, ".env"), "secret");
  expect(
    (
      await execute("escape", "read", {
        workspace: "pi",
        file_path: join(host, "note.txt"),
      })
    ).status,
  ).toBe("error");
  const waiting = execute("sensitive", "read", {
    workspace: "pi",
    file_path: ".env",
  });
  await expect.poll(() => manager.listPending().length).toBe(1);
  const [pending] = manager.listPending();
  expect(pending.metadata.summary).toContain("pi (device-pi)");
  grant.abort();
  expect((await waiting).status).toBe("error");
  expect(manager.respond("host", pending.id, { type: "once" })).toBe("revoked");
  expect(calls).not.toContain("fs.read");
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
  expect(result.error?.message).toContain("not sent");
  expect(calls).not.toContain("exec");
  expect((await execute("read", "read", note)).output).toBe("1: pi");
});

it.each(["unsent", "unknown", "exited"])(
  "B2 projects one original tool message after %s",
  async (phase) => {
    const { execute, manager, store } = createToolHost(host, {
      defaultId: "pi",
      list: () => selected,
    });
    manager.state.setLevel("full-access");
    fault = (_op, _params, options) => {
      if (phase !== "unsent")
        options?.onEvent?.("stdout", {
          base64: Buffer.from("known output").toString("base64"),
        });
      if (phase === "exited")
        options?.onEvent?.("exit", { exitCode: 0, signal: null });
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
      ...(phase === "exited" ? {} : { isError: true }),
    });
    expect(messages[0].content).toContain("Workspace pi");
    expect(messages[0].content).toContain(
      phase === "exited"
        ? "exit 0"
        : phase === "unsent"
          ? "not sent"
          : "outcome unknown",
    );
    if (phase !== "unsent")
      expect(messages[0].content).toContain("known output");
    expect(result.status).toBe(phase === "exited" ? "success" : "error");
    expect(calls.filter((op) => op === "exec")).toHaveLength(1);
    await expect.poll(() => leases).toBe(0);
    expect(store.listByOwner("host", null)[0]).toMatchObject({
      status:
        phase === "exited"
          ? "completed"
          : phase === "unsent"
            ? "failed"
            : "lost",
      outputComplete: false,
      cleanup: phase === "unsent" ? "confirmed" : "unconfirmed",
    });
    expect((await execute("verify", "read", note)).status).toBe("success");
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

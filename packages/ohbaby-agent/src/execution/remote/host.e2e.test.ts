import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExecutionTarget } from "../types.js";
import { createToolHost } from "./host.test-utils.js";
import { PipeFixture } from "./pipe.test-utils.js";

let pipes: PipeFixture;
let host: string, root: string;
let selected: ExecutionTarget[];
let grant: AbortController;
let leases: number;
let acquired: string[];
let calls: string[];
beforeEach(async () => {
  pipes = await PipeFixture.create();
  const client = await pipes.connect();
  host = join(pipes.root, "host");
  root = join(pipes.root, "pi");
  grant = new AbortController();
  acquired = [];
  calls = [];
  leases = 0;
  const original = client.request.bind(client);
  vi.spyOn(client, "request").mockImplementation((op, params, options) => {
    calls.push(op);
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

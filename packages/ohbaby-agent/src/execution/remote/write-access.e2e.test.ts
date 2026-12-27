import fs from "node:fs/promises";
import { renameSync, writeFileSync } from "node:fs";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolSchedulerEvent } from "../../core/tool-scheduler/events.js";
import { createBus } from "../../bus/index.js";
import {
  PermissionEvent,
  type PermissionInfo,
} from "../../permission/index.js";
import { closeDatabase, initDatabase } from "../../services/database/index.js";
import { remoteWriteSummary } from "../../services/remote-writes.js";
import { localFiles } from "../local.js";
import type { ExecutionTarget, ExecutionLease } from "../types.js";
import { createToolHost } from "./host.test-utils.js";
import { PipeFixture } from "./pipe.test-utils.js";

const levels = ["default", "auto-review", "full-access"] as const;
const write = { content: "new" };
const edit = { old_string: "original", new_string: "edited" };

describe.each(["local", "pipe"])("S4 file access via %s", (transport) => {
  let pipes: PipeFixture;
  let w1: string, w2: string, x: string;
  let selected: ExecutionTarget[];
  const targets = { defaultId: "w1", list: (): ExecutionTarget[] => selected };
  const requests: string[] = [];

  beforeEach(async () => {
    pipes = await PipeFixture.create();
    w1 = join(pipes.root, "w1");
    w2 = join(pipes.root, "w2");
    x = join(pipes.root, "x");
    for (const directory of [w1, w2, x]) {
      await mkdir(directory);
      await writeFile(join(directory, "note"), "original");
    }
    requests.length = 0;
    const client = transport === "pipe" ? await pipes.connect() : undefined;
    if (client) {
      const request = client.request.bind(client);
      vi.spyOn(client, "request").mockImplementation((op, ...args) => {
        requests.push(op);
        return request(op, ...args);
      });
    }
    selected = [w1, w2].map((root, index) => ({
      id: "w" + String(index + 1),
      fsId: client ? "account" : "local",
      root,
      sessionOwnerId: "host",
      revoked: new AbortController().signal,
      acquire: client
        ? (_, check): Promise<ExecutionLease> =>
            Promise.resolve({
              client,
              check,
              revoked: new AbortController().signal,
              retain: () => vi.fn(),
              release: vi.fn(),
            })
        : undefined,
    }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    closeDatabase();
    await pipes.close();
  });

  it.each(levels)(
    "previews 8 Write and 5 Edit targets without mutations in %s",
    async (policyLevel) => {
      const db = initDatabase({ dbPath: join(pipes.root, "journal.db") });
      const ask = vi.fn(() => Promise.resolve("reject" as const));
      const review = vi.fn(() => Promise.resolve(false));
      const { execute } = createToolHost(w1, targets, {
        permission: { ask },
        review,
        policyLevel,
      });
      const create = vi
        .spyOn(localFiles, "mkdir")
        .mockRejectedValue(new Error("unexpected mkdir"));
      const publish = vi
        .spyOn(localFiles, "writeAtomic")
        .mockRejectedValue(new Error("unexpected write"));
      const existing = [
        { file_path: "note" },
        { file_path: "note", workspace: "w2" },
        { file_path: "../w2/note" },
        { file_path: join(w2, "note") },
        { file_path: "../x/note" },
      ];
      let call = 0;
      for (const tool of ["write", "edit"]) {
        const cases =
          tool === "write"
            ? [
                ...existing,
                { file_path: "../x/new/deep/file" },
                { file_path: "new/deep/file" },
                { file_path: ".env" },
              ]
            : existing;
        for (const target of cases) {
          const result = await execute(String(++call), tool, {
            ...target,
            ...(tool === "write" ? write : edit),
            dry_run: true,
          });
          const denied =
            target.file_path === ".env" && policyLevel !== "full-access";
          expect
            .soft(
              result.status,
              [tool, target.file_path, result.error?.message].join(" "),
            )
            .toBe(denied ? "rejected" : "success");
          if (!denied && result.status === "success") {
            expect(result.metadata?.dryRun).toBe(true);
            expect(result.metadata?.diff).toContain(
              tool === "write" ? "+new" : "+edited",
            );
            if (target.file_path.endsWith("note"))
              expect(result.metadata?.diff).toContain("-original");
          }
        }
      }
      expect(call).toBe(13);
      expect.soft(ask).toHaveBeenCalledTimes(policyLevel === "default" ? 1 : 0);
      expect
        .soft(review)
        .toHaveBeenCalledTimes(policyLevel === "auto-review" ? 1 : 0);
      expect(
        requests.filter(
          (op) =>
            ![
              "fs.path",
              "fs.targetPaths",
              "fs.stat",
              "fs.pathStat",
              "fs.read",
            ].includes(op),
        ),
      ).toEqual([]);
      expect(create).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(remoteWriteSummary(db, "host")).toBeUndefined();
      for (const dir of [w1, w2, x]) {
        expect(await readdir(dir)).toEqual(["note"]);
        expect(await readFile(join(dir, "note"), "utf8")).toBe("original");
      }
    },
  );

  it.each(levels)(
    "keeps the caller and its grant separate from the write target in %s",
    async (policyLevel) => {
      const db = initDatabase({ dbPath: join(pipes.root, "journal.db") });
      const bus = createBus();
      const manual: PermissionInfo[] = [];
      const automatic: string[] = [];
      const { request, scheduler, manager, execute } = createToolHost(
        w1,
        targets,
        {
          bus,
          policyLevel,
          resolveOwner: (input) => ({
            ...input,
            rootSessionId: "host",
            rootRunId: "run",
          }),
          review: ({ summary }) => {
            automatic.push(summary);
            return Promise.resolve(true);
          },
        },
      );
      bus.subscribe(PermissionEvent.Updated, ({ info }) => {
        manual.push(info);
        manager.respond(info.sessionId, info.id, { type: "once" });
      });

      const file = join(w2, "note");
      const edited = await execute("edit", "edit", {
        file_path: file,
        ...edit,
      });
      expect(edited.status, edited.error?.message).toBe("success");
      expect(await readFile(file, "utf8")).toBe("edited");
      for (const [id, params] of [
        ["relative", { file_path: "../w2/note" }],
        ["direct", { file_path: "note", workspace: "w2" }],
        ["child", { file_path: "../w2/sub" }],
      ] as const) {
        const child = id === "child";
        const result = await scheduler.execute({
          ...request(
            id,
            "write",
            { ...params, content: id },
            child ? "delegate" : "host",
          ),
          runId: child ? "child-run" : "run",
          isSubagent: child,
        });
        expect(result.status, result.error?.message).toBe("success");
        expect(result.metadata?.workspace).toBe(id === "direct" ? "w2" : "w1");
        expect(await readFile(child ? join(w2, "sub") : file, "utf8")).toBe(id);
      }
      expect((await execute("cwd", "read", { file_path: "note" })).output).toBe(
        "1: original",
      );
      if (transport === "pipe") {
        expect(
          db
            .prepare(
              "SELECT session_id,run_id,workspace FROM remote_write WHERE call_id='child'",
            )
            .get(),
        ).toMatchObject({
          session_id: "host",
          run_id: "run",
          workspace: "w1",
        });
      }

      const outside = { file_path: "../x/new/deep/file", ...write };
      expect(
        (await execute("preview", "write", { ...outside, dry_run: true }))
          .status,
      ).toBe("success");
      expect(manual).toEqual([]);
      expect(automatic).toEqual([]);
      for (const id of ["create", "replace"]) {
        const result = await execute(id, "write", { ...outside, content: id });
        expect(result.status, result.error?.message).toBe("success");
        expect(await readFile(join(x, "new/deep/file"), "utf8")).toBe(id);
      }
      const externalEdit = await execute("external-edit", "edit", {
        file_path: "../x/note",
        ...edit,
      });
      expect(externalEdit.status, externalEdit.error?.message).toBe("success");
      expect(await readFile(join(x, "note"), "utf8")).toBe("edited");
      expect(manual).toHaveLength(policyLevel === "default" ? 3 : 0);
      expect(automatic).toHaveLength(policyLevel === "auto-review" ? 3 : 0);
      if (policyLevel === "full-access") return;
      const [create, replace] =
        policyLevel === "default"
          ? manual.map((info) => info.metadata.summary)
          : automatic;
      expect(create).toContain("Workspace w1");
      expect(create).toContain("create");
      expect(replace).toContain("replace");
      expect(create).toContain(join(x, "new/deep/file"));
      for (const dir of [join(x, "new"), join(x, "new/deep")])
        expect(create).toContain("mkdir " + dir);
      expect(replace).not.toContain("mkdir");
    },
  );

  it.each(levels)(
    "stops a stale replacement after execution starts in %s",
    async (policyLevel) => {
      initDatabase({ dbPath: join(pipes.root, "journal.db") });
      const bus = createBus();
      const { execute, manager } = createToolHost(w1, targets, {
        bus,
        policyLevel,
        review: () => Promise.resolve(true),
      });
      bus.subscribe(PermissionEvent.Updated, ({ info }) => {
        manager.respond(info.sessionId, info.id, { type: "once" });
      });
      const file = join(x, "note");
      bus.subscribe(ToolSchedulerEvent.ExecutionStarted, () => {
        writeFileSync(file, "concurrent edit");
      });
      const result = await execute("stale", "write", {
        file_path: file,
        ...write,
      });
      expect(result.status).toBe("error");
      expect(await readFile(file, "utf8")).toBe("concurrent edit");
      expect(requests).not.toContain("fs.writeAtomic");
    },
  );

  it("does not read a new occupant when preview was approved for an absent file", async () => {
    const file_path = join(x, "absent");
    const bus = createBus();
    const { execute } = createToolHost(w1, targets, { bus });
    const body = vi.spyOn(localFiles, "readWriteTarget");
    bus.subscribe(ToolSchedulerEvent.ExecutionStarted, () => {
      writeFileSync(file_path, "unexpected");
    });
    const preview = await execute("appeared", "write", {
      file_path,
      dry_run: true,
      ...write,
    });
    expect(preview.status).toBe("error");
    expect(JSON.stringify(preview)).not.toContain("unexpected");
    expect(requests).not.toContain("fs.read");
    expect(body).not.toHaveBeenCalled();
  });

  it("remembers only this file, tool, session and starting grant, never mkdir", async () => {
    initDatabase({ dbPath: join(pipes.root, "journal.db") });
    const bus = createBus();
    const { execute, manager } = createToolHost(w1, targets, { bus });
    const pending: PermissionInfo[] = [];
    bus.subscribe(PermissionEvent.Updated, ({ info }) => {
      pending.push(info);
      manager.respond(info.sessionId, info.id, {
        type:
          info.callId === "save" && info.metadata.rememberable
            ? "always"
            : "reject",
      });
    });
    const file = { file_path: "../x/note", ...write };
    const grant = await execute("save", "write", file);
    expect(grant.status, grant.error?.message).toBe("success");
    expect(pending[0].metadata.rememberable).toBe(true);
    selected.reverse();
    expect(
      (await execute("same", "write", { ...file, file_path: join(x, "note") }))
        .status,
    ).toBe("success");
    expect(pending).toHaveLength(1);
    expect(
      (
        await execute("edit", "edit", {
          file_path: file.file_path,
          old_string: write.content,
          new_string: "blocked",
        })
      ).status,
    ).toBe("rejected");
    expect(
      (await execute("nearby", "write", { ...file, file_path: "../x/nearby" }))
        .status,
    ).toBe("rejected");
    expect((await execute("other", "write", file, "other")).status).toBe(
      "rejected",
    );
    expect(
      (await execute("start", "write", { ...file, workspace: "w2" })).status,
    ).toBe("rejected");

    const moved = join(pipes.root, "moved");
    await rename(x, moved);
    const missing = await execute("missing", "write", file);
    expect(missing.status, missing.error?.message).toBe("rejected");
    expect(pending.at(-1)?.metadata).toMatchObject({ rememberable: false });
    expect(pending.at(-1)?.metadata.summary).toContain("mkdir " + x);
    expect(await readdir(pipes.root)).not.toContain("x");
    await rename(moved, x);
    selected = selected.map((t) =>
      t.id === "w1" ? { ...t, revoked: new AbortController().signal } : t,
    );
    expect((await execute("re-added", "write", file)).status).toBe("rejected");
    expect(await readdir(x)).toEqual(["note"]);
  });

  it.each(["default", "auto-review"] as const)(
    "retains explicit external write denies on preview in %s",
    async (policyLevel) => {
      const { manager, execute } = createToolHost(w1, targets, { policyLevel });
      manager.state.addSessionRule("host", {
        tool: "external_directory_write",
        scope: "session",
        decision: "deny",
        pattern: join(x, "**"),
      });
      for (const tool of ["write", "edit"]) {
        const preview = await execute(tool, tool, {
          file_path: "../x/note",
          dry_run: true,
          ...(tool === "write" ? write : edit),
        });
        expect(preview.status).toBe("rejected");
        expect(preview.metadata?.diff).toBeUndefined();
      }
      expect(requests).not.toContain("fs.read");
      expect(
        (await execute("read", "read", { file_path: "../x/note" })).status,
      ).toBe("success");
    },
  );

  it.skipIf(process.platform === "win32").each([false, true])(
    "previews a missing file through a directory alias (retarget %s)",
    async (retarget) => {
      const real = join(w1, "real");
      const alias = join(w1, "alias");
      const next = join(w1, "next");
      await mkdir(real);
      await symlink(real, alias);
      await symlink(x, next);
      const bus = createBus();
      const { execute } = createToolHost(w1, targets, { bus });
      if (retarget)
        bus.subscribe(ToolSchedulerEvent.ExecutionStarted, () => {
          renameSync(next, alias);
        });
      const create = vi.spyOn(localFiles, "mkdir");
      const publish = vi.spyOn(localFiles, "writeAtomic");
      const result = await execute("new", "write", {
        file_path: "alias/new.txt",
        content: "new",
        dry_run: true,
      });
      expect(result.status, result.error?.message).toBe(
        retarget ? "error" : "success",
      );
      if (retarget) expect(result.metadata?.diff).toBeUndefined();
      else expect(result.metadata?.diff).toContain("+new");
      expect(await readdir(real)).toEqual([]);
      expect(await readdir(x)).toEqual(["note"]);
      expect(create).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(requests).not.toContain("fs.mkdir");
      expect(requests).not.toContain("fs.writeAtomic");
    },
  );

  if (transport === "local") {
    it.each(["once", "always"] as const)(
      "does not recreate a parent moved during file history preparation (%s)",
      async (choice) => {
        const dir = join(x, "parent");
        await mkdir(dir);
        const file_path = join(dir, "new");
        const bus = createBus();
        let move = false;
        const discard = vi.fn().mockResolvedValue(undefined);
        const { execute, manager } = createToolHost(w1, targets, {
          bus,
          fileHistory: {
            prepare: async () => {
              if (move) await rename(dir, join(x, "moved"));
              return { commit: vi.fn(), discard };
            },
          },
        });
        const ask = vi.fn();
        bus.subscribe(PermissionEvent.Updated, ({ info }) => {
          ask();
          manager.respond(info.sessionId, info.id, { type: choice });
        });
        const params = { file_path, content: "new" };
        if (choice === "always") {
          vi.spyOn(localFiles, "writeAtomic").mockRejectedValueOnce(
            new Error("fixture"),
          );
          expect(
            (await execute("grant", "write", params)).error?.message,
          ).toContain("fixture");
          discard.mockClear();
        }
        move = true;
        const result = await execute("publish", "write", params);
        expect(result.status).toBe("error");
        expect(ask).toHaveBeenCalledOnce();
        expect(discard).toHaveBeenCalledOnce();
        expect(await readdir(x)).not.toContain("parent");
        expect(await readdir(join(x, "moved"))).toEqual([]);
      },
    );

    it.each(["note", "new"])(
      "rechecks the target grant before local publication of %s",
      async (name) => {
        const { execute } = createToolHost(w1, targets);
        const original = fs.stat.bind(fs);
        let revoked = false;
        vi.spyOn(fs, "stat").mockImplementation(async (...args) => {
          const value = await original(...args);
          if (!revoked && String(args[0]).includes(".ohbaby-tmp-")) {
            selected.pop();
            revoked = true;
          }
          return value;
        });
        const result = await execute("publish", "write", {
          file_path: join(w2, name),
          content: "no",
        });
        expect(revoked).toBe(true);
        expect(result.status).toBe("error");
        expect(await readdir(w2)).toEqual(["note"]);
        expect(await readFile(join(w2, "note"), "utf8")).toBe("original");
      },
    );

    it("accepts a sibling write filling a deeper local parent", async () => {
      const next = join(w1, "a", "b");
      const create = localFiles.mkdir.bind(localFiles);
      vi.spyOn(localFiles, "mkdir").mockImplementationOnce(async (...args) => {
        await create(...args);
        await mkdir(next);
        await writeFile(join(next, "two"), "other", { flag: "wx" });
      });
      const { execute } = createToolHost(w1, targets);
      const result = await execute("sibling", "write", {
        file_path: "a/b/one",
        content: "first",
      });
      expect(result.status).toBe("success");
      expect(await readFile(join(next, "one"), "utf8")).toBe("first");
      expect(await readFile(join(next, "two"), "utf8")).toBe("other");
    });

    it("refuses a replacement of the directory just created for an external file", async () => {
      const parent = join(x, "new");
      const discard = vi.fn().mockResolvedValue(undefined);
      const { execute } = createToolHost(w1, targets, {
        permission: { ask: () => Promise.resolve("once" as const) },
        fileHistory: {
          prepare: async () => {
            await rename(parent, join(x, "moved"));
            await mkdir(parent);
            return { commit: vi.fn(), discard };
          },
        },
      });
      const result = await execute("replacement", "write", {
        file_path: join(parent, "note"),
        content: "no",
      });
      expect(result.status).toBe("error");
      expect(discard).toHaveBeenCalledOnce();
      expect(result.metadata?.directoriesCreatedCount).toBe(1);
      expect(await readdir(parent)).toEqual([]);
      expect(await readdir(join(x, "moved"))).toEqual([]);
    });

    it.each(["cancel", "revoke"])(
      "keeps a local commit if %s arrives during history recording",
      async (phase) => {
        const stop = new AbortController();
        if (phase === "revoke")
          selected[0] = { ...selected[0], revoked: stop.signal };
        const { scheduler, request } = createToolHost(w1, targets, {
          fileHistory: {
            prepare: () =>
              Promise.resolve({
                commit: (): Promise<void> => {
                  stop.abort();
                  return Promise.resolve();
                },
                discard: vi.fn(),
              }),
          },
        });
        const result = await scheduler.execute({
          ...request("late", "write", {
            file_path: "note",
            content: "written",
          }),
          signal: phase === "cancel" ? stop.signal : undefined,
        });
        expect(result.output).toContain("File committed");
        expect(result.output).not.toContain("not committed");
        expect(await readFile(join(w1, "note"), "utf8")).toBe("written");
      },
    );

    it.each(["mkdir", "rename"])(
      "retains local facts without a workspace ID when cancellation races %s",
      async (phase) => {
        const { request, scheduler } = createToolHost(w1, targets);
        const stop = new AbortController();
        const file_path = phase === "mkdir" ? "new/more/file" : "note";
        const input = request("cancel", "write", { file_path, content: "new" });
        if (!input.environment) throw new Error("Missing local environment");
        if (phase === "mkdir") {
          const stat = localFiles.stat.bind(localFiles);
          vi.spyOn(localFiles, "stat").mockImplementation(
            async (path, opts) => {
              const info = await stat(path, opts);
              if (path === join(w1, "new") && info.isDirectory()) stop.abort();
              return info;
            },
          );
        } else {
          const rename = fs.rename.bind(fs);
          vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
            await rename(...args);
            stop.abort();
            // Let cancellation settle before the publication promise resolves.
            await new Promise<void>((resolve) => setImmediate(resolve));
          });
        }
        const result = await scheduler.execute({
          ...input,
          environment: { ...input.environment, targets: undefined },
          signal: stop.signal,
        });
        expect(result.status).toBe("cancelled");
        expect(result.metadata?.remoteWriteId).toBeUndefined();
        if (phase === "mkdir") {
          expect(result.metadata?.directoriesCreatedCount).toBe(1);
          expect(result.output).toContain("not committed");
          expect(await readdir(join(w1, "new"))).toEqual([]);
        } else {
          expect(result.output).toContain("Outcome unknown");
          expect(result.output).not.toContain("verify_write");
          expect(await readFile(join(w1, "note"), "utf8")).toBe("new");
        }
      },
    );

    it.each(["revoked", "blocked"])(
      "reports a partial local mkdir without publishing after %s",
      async (change) => {
        const nested = join(w2, "nested");
        await mkdir(nested);
        const revoked = new AbortController();
        selected.push({
          ...selected[1],
          id: "nested",
          root: nested,
          revoked: revoked.signal,
        });
        const { execute } = createToolHost(w1, targets);
        const first = join(nested, "a");
        const dir = join(first, "b");
        const original = localFiles.mkdir.bind(localFiles);
        vi.spyOn(localFiles, "mkdir").mockImplementation(
          async (path, opts): Promise<void> => {
            if (path === dir && change === "blocked") {
              if (opts?.recursive) await mkdir(first);
              throw Object.assign(new Error("blocked"), { code: "EACCES" });
            }
            await original(path, opts);
            if (change === "revoked") revoked.abort();
          },
        );
        const result = await execute("partial", "write", {
          file_path: join(dir, "file"),
          content: "no",
        });
        expect(result.status).toBe("error");
        expect(result.metadata).toMatchObject({
          directoriesCreated: true,
          directoriesCreatedCount: 1,
        });
        expect(result.error?.message).toContain("Parent directories created");
        expect(await readdir(first)).toEqual([]);
      },
    );
    it.each([
      "origin",
      "target",
      "remove",
      "unrelated",
      "batch plan",
      "single lock",
      "nested origin",
      "nested target",
      "added",
      "fallback",
    ])(
      "checks the original local grants through the first lookup (%s)",
      async (change) => {
        const ask = vi.fn(() => Promise.resolve("reject" as const));
        const { request, scheduler } = createToolHost(w1, targets, {
          permission: { ask },
        });
        if (change === "added") {
          await mkdir(join(w2, "more"));
          await writeFile(join(w2, "more/note"), "original");
        }
        const file = join(w2, change === "added" ? "more/note" : "note");
        const call = request("lookup", "write", { file_path: file, ...write });
        if (!call.environment) throw new Error("Missing local environment");
        const dirs = [w1, w2, x].map((path) => ({
          path,
          fsId: "local",
          grant: path,
        }));
        if (change.startsWith("nested") || change === "fallback")
          dirs.push({ path: pipes.root, fsId: "local", grant: "ancestor" });
        const { fs } = call.environment;
        const lookup =
          change === "batch plan" || change === "single lock"
            ? "resourcePath"
            : "targetPath";
        let changed = false;
        const environment = {
          ...call.environment,
          targets: undefined,
          workspaces: (): typeof dirs => dirs,
          fs: {
            ...fs,
            async [lookup](path: string): Promise<string> {
              const actual = await fs[lookup](path);
              if (!changed && path === file) {
                changed = true;
                if (change === "remove" || change === "fallback")
                  dirs.splice(1, 1);
                else if (change === "nested origin") dirs.splice(0, 1);
                else if (change === "added")
                  dirs.push({
                    path: join(w2, "more"),
                    fsId: "local",
                    grant: "new",
                  });
                else if (change === "origin") dirs[0].grant = "replacement";
                else if (change === "unrelated") dirs[2].grant = "replacement";
                else dirs[1].grant = "replacement";
              }
              return actual;
            },
          },
        };
        const input = { ...call, environment };
        const calls = [input];
        if (change === "batch plan") {
          // A single call skips conflict planning and first queries the lock.
          const sibling = request("sibling", "read", {
            file_path: join(w1, "note"),
          });
          calls.push({ ...sibling, environment });
        }
        const result =
          lookup === "resourcePath"
            ? (await scheduler.executeBatch({ calls }))[0]
            : await scheduler.execute(input);
        expect(changed).toBe(true);
        expect(ask).not.toHaveBeenCalled();
        const allowed =
          change === "unrelated" || change === "fallback" || change === "added";
        expect(result.status === "success", result.error?.message).toBe(
          allowed,
        );
        expect(await readFile(file, "utf8")).toBe(allowed ? "new" : "original");
      },
    );

    it("tracks local workspace grants without explicit execution targets", async () => {
      const bus = createBus();
      const { request, scheduler, manager } = createToolHost(w1, targets, {
        bus,
      });
      const prompts: string[] = [];
      bus.subscribe(PermissionEvent.Updated, ({ info }) => {
        prompts.push(info.callId);
        manager.respond(info.sessionId, info.id, {
          type:
            info.callId === "first" && info.metadata.rememberable
              ? "always"
              : "reject",
        });
      });
      const input = request("first", "write", {
        file_path: "../x/note",
        ...write,
      });
      if (!input.environment) throw new Error("Missing local environment");
      const workspaces = selected.map(({ fsId, root, id }) => ({
        fsId,
        path: root,
        grant: id,
      }));
      const environment = {
        ...input.environment,
        targets: undefined,
        workspaces: (): typeof workspaces => workspaces,
      };
      const run = (callId: string): ReturnType<typeof scheduler.execute> =>
        scheduler.execute({ ...input, callId, environment });
      expect((await run("first")).status).toBe("success");
      workspaces[1].grant = "replacement-w2";
      expect((await run("unrelated")).status).toBe("success");
      workspaces[0].grant = "replacement-w1";
      expect((await run("re-added")).status).toBe("rejected");
      expect(prompts).toEqual(["first", "re-added"]);
    });
  }

  it("rejects grants on an identically named path for another owner or filesystem", async () => {
    const ask = vi.fn(() => Promise.resolve("reject" as const));
    const { execute } = createToolHost(w1, targets, { permission: { ask } });
    const [first, second] = selected;
    for (const target of [
      { ...second, sessionOwnerId: "foreign" },
      { ...second, fsId: "other-account" },
    ]) {
      selected = [first, target];
      const result = await execute(target.fsId, "write", {
        file_path: "../w2/note",
        ...write,
      });
      expect(result.status, result.error?.message).toBe("rejected");
    }
    expect(ask).toHaveBeenCalledTimes(2);
    expect(await readFile(join(w2, "note"), "utf8")).toBe("original");
    expect(requests).not.toContain("fs.writeAtomic");
  });

  it.skipIf(process.platform === "win32")(
    "discards the preview if the requested alias changes during execution",
    async () => {
      const alias = join(w1, "alias");
      const next = join(w1, "next");
      await symlink(join(x, "note"), alias);
      await writeFile(join(w1, ".env"), "fixture-private");
      await symlink(join(w1, ".env"), next);
      const bus = createBus();
      const { execute } = createToolHost(w1, targets, { bus });
      bus.subscribe(ToolSchedulerEvent.ExecutionStarted, () => {
        renameSync(next, alias);
      });
      const result = await execute("changed", "write", {
        file_path: "alias",
        dry_run: true,
        ...write,
      });
      expect(await readFile(alias, "utf8")).toBe("fixture-private");
      expect(result.status).not.toBe("success");
      expect(result.metadata?.diff).toBeUndefined();
      expect(result.output ?? "").not.toMatch(/original|fixture-private/);
    },
  );

  it.skipIf(process.platform === "win32").each(levels)(
    "checks both ends of a sensitive alias before reading any body in %s",
    async (policyLevel) => {
      initDatabase({ dbPath: join(pipes.root, "journal.db") });
      await writeFile(join(w1, ".env"), "fixture-private");
      await writeFile(join(w1, "note"), "fixture-private");
      await symlink(join(w1, ".env"), join(w1, "alias"));
      await symlink(join(w1, "note"), join(w2, ".env"));
      const ask = vi.fn(() => Promise.resolve("reject" as const));
      const review = vi.fn(() => Promise.resolve(false));
      const { execute } = createToolHost(w1, targets, {
        permission: { ask },
        review,
        policyLevel,
      });
      const read = vi.spyOn(localFiles, "readWriteTarget");
      let call = 0;
      for (const file_path of ["alias", "../w2/.env"]) {
        for (const dry_run of [true, true, false]) {
          const result = await execute(String(++call), "write", {
            file_path,
            dry_run,
            ...write,
          });
          expect(result.status, result.error?.message).toBe(
            policyLevel === "full-access" ? "success" : "rejected",
          );
          if (policyLevel !== "full-access")
            expect(JSON.stringify(result)).not.toContain("fixture-private");
        }
      }
      expect(ask).toHaveBeenCalledTimes(policyLevel === "default" ? 6 : 0);
      expect(review).toHaveBeenCalledTimes(
        policyLevel === "auto-review" ? 6 : 0,
      );
      if (policyLevel !== "full-access") {
        expect(read).not.toHaveBeenCalled();
        expect(requests).not.toContain("fs.read");
        expect(requests).not.toContain("fs.writeAtomic");
      }
    },
  );
});

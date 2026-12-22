import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { closeDatabase, initDatabase } from "../../services/database/index.js";
import { remoteWriteSummary } from "../../services/remote-writes.js";
import { createToolHost } from "../remote/host.test-utils.js";
import type { ExecutionTarget } from "../types.js";
import { withDevice } from "./live.test-utils.js";

it.runIf(process.env.OHBABY_SSH_EXEC_TEST_HOST)(
  "runs real tools across two sessions without crossing the device, cancellation or write boundary",
  async () => {
    const host = await realpath(await mkdtemp(join(tmpdir(), "ohbaby-host-")));
    const db = initDatabase({ dbPath: join(host, "db.sqlite") });
    try {
      await writeFile(join(host, "note.txt"), "local");
      await withDevice(async ({ pool, target, root, uploads, disconnect }) => {
        const session = (
          controller: AbortController,
          automatic = true,
        ): ReturnType<typeof createToolHost> => {
          const grant: ExecutionTarget = {
            id: "device",
            fsId: "ssh-1",
            root,
            revoked: controller.signal,
            disconnected: controller.signal,
            acquire: (signal, checkAccess) =>
              pool.acquire(target, signal, checkAccess),
          };
          const h = createToolHost(host, {
            list: (): ExecutionTarget[] => [grant],
          });
          if (automatic) h.manager.state.setLevel("full-access");
          return h;
        };
        const one = new AbortController();
        const a = session(one),
          b = session(new AbortController());
        const note = { file_path: "note.txt" };
        const workspace = "device";
        const remote = { ...note, workspace };
        const local = await a.execute("local", "read", note, "a");
        expect(local.output).toBe("1: local");
        expect(uploads()).toBe(0);
        const [read, find] = await Promise.all([
          a.execute("remote", "read", remote, "a"),
          b.execute("find", "grep", { workspace, pattern: "remote" }, "b"),
        ]);
        expect(read.output, read.error?.message).toBe("1: remote");
        expect(find.output, find.error?.message).toContain("note.txt");
        expect(uploads()).toBe(1);
        // Commit locks are account-wide by design. Exercise writes only on
        // explicitly disposable accounts such as an isolated CI runner.
        const writes = process.env.OHBABY_SSH_WRITE_FIXTURE === "1";
        const output = writes
          ? "remote update\n" + "x".repeat(160_000)
          : "remote";
        if (writes) {
          const write = await b.execute(
            "put",
            "write",
            { ...remote, content: output },
            "b",
          );
          expect(write.status, write.error?.message).toBe("success");
          expect(remoteWriteSummary(db, "b")).toEqual({
            retained: 1,
            pending: 0,
          });
          const conflict = await a.execute(
            "stale",
            "write",
            { ...remote, content: "stale" },
            "a",
          );
          expect(conflict.status).toBe("error");
        }
        const command = await a.execute(
          "long",
          "bash",
          { workspace, command: "sleep 45", run_in_background: true },
          "a",
        );
        expect(command.status, command.error?.message).toBe("success");
        one.abort();
        const check = await b.execute(
          "check",
          "bash",
          { workspace, command: "wc -c < note.txt" },
          "b",
        );
        expect(check.output, check.error?.message).toContain(
          String(Buffer.byteLength(output)),
        );
        await expect
          .poll(() => a.store.get(String(command.metadata?.jobId))?.status, {
            timeout: 10_000,
          })
          .toBe("cancelled");
        expect((await a.execute("denied", "read", remote, "a")).status).toBe(
          "error",
        );
        const review = session(new AbortController(), false);
        const decision = review.execute(
          "pending",
          "write",
          { workspace, file_path: ".env", content: "must not be sent" },
          "review",
        );
        await expect
          .poll(() => review.manager.listPending().length, { timeout: 10000 })
          .toBe(1);
        const [pending] = review.manager.listPending();
        await disconnect();
        expect((await decision).status).not.toBe("success");
        expect(
          review.manager.respond("review", pending.id, { type: "once" }),
        ).toBe("revoked");
        const repeat = await b.execute(
          "again",
          "read",
          { ...remote, limit: 1 },
          "b",
        );
        expect(repeat.output, repeat.error?.message).toContain(
          writes ? "remote update" : "remote",
        );
        expect(uploads()).toBe(1);
        expect(await readFile(join(host, "note.txt"), "utf8")).toBe("local");
      });
    } finally {
      closeDatabase();
      await rm(host, { recursive: true, force: true });
    }
  },
  180_000,
);

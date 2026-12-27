import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
          (op) => !["fs.path", "fs.stat", "fs.read"].includes(op),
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
});

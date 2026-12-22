import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createTestEnvironment } from "../testing.js";
import { searchFilter } from "../../sandbox/search.js";
import type { ExecClient } from "./client.js";
import { remoteExecution } from "./environment.js";
import { PipeFixture } from "./pipe.test-utils.js";

let pipes: PipeFixture;
let client: ExecClient;
let root: string;
const fsId = "device:test";
const signal = new AbortController().signal;
beforeEach(async () => {
  pipes = await PipeFixture.create();
  client = await pipes.connect();
  root = join(pipes.root, "project");
  await mkdir(root);
});
afterEach(async () => {
  await pipes.close();
});

it("applies the host scope on the target and reports late binary files before releasing results", async () => {
  const privateDir = join(root, "private");
  await mkdir(privateDir);
  await writeFile(
    join(root, "visible.txt"),
    "match here\nother\nmatch twice match\n",
  );
  await writeFile(join(root, "hidden.txt"), "match" + "x".repeat(90000) + "\0");
  await writeFile(join(privateDir, "private.txt"), "match");
  await writeFile(join(root, ".env"), "match");
  const env = createTestEnvironment({
    ...remoteExecution(client, { root, fsId }),
    workdir: root,
    searchScope: { fsId, root, exclude: [privateDir] },
  });
  const filter = await searchFilter(env, root);
  const seen: string[] = [];
  const result = await env.search.grep({
    cwd: root,
    target: root,
    filter,
    pattern: "match",
    signal,
    onMatch(match) {
      seen.push(match.path);
      return undefined;
    },
  });
  expect(result).toMatchObject({ binaryFileCount: 1, restricted: true });
  expect(seen).toHaveLength(2);
  expect(seen.every((name) => name.endsWith("visible.txt"))).toBe(true);
  const paths: string[] = [];
  await env.search.glob({
    cwd: root,
    pattern: "**/*.txt",
    filter,
    signal,
    onPath(path) {
      paths.push(path);
      return undefined;
    },
  });
  expect(paths.sort()).toEqual(["hidden.txt", "visible.txt"]);
  const totals: number[] = [];
  await env.search.grep({
    cwd: root,
    target: root,
    filter,
    pattern: "match",
    signal,
    onFileEnd(_path, lines, hits) {
      totals.push(lines, hits);
      return undefined;
    },
    onMatch() {
      throw new Error("Unexpected match");
    },
  });
  expect(totals).toEqual([2, 3]);
});

it("binds separate roots to one client without inheriting a revoked grant", async () => {
  const extra = join(pipes.root, "other");
  await mkdir(extra);
  const file = join(extra, "shared");
  await writeFile(file, "a\n".repeat(4000));
  const revoke = new AbortController();
  const a = remoteExecution(client, { root, fsId, revoked: revoke.signal });
  const b = remoteExecution(client, { root: extra, fsId });
  await expect(a.fs.realpath(file)).rejects.toMatchObject({ code: "EACCES" });
  revoke.abort();
  await expect(a.fs.stat(root)).rejects.toMatchObject({ code: "CANCELLED" });
  let calls = 0;
  const result = await b.search.grep({
    cwd: extra,
    target: file,
    fileOnly: true,
    pattern: "a",
    signal,
    onMatch() {
      calls++;
      return "match-limit";
    },
  });
  expect(result.stopReason).toBe("match-limit");
  expect(calls).toBe(1);
  expect((await b.fs.stat(file)).size).toBe(8000);
  expect(b.workspaces?.()).toEqual([{ path: extra, fsId }]);
});

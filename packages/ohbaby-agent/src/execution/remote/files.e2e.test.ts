import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  symlink,
  writeFile,
  stat,
  rm,
} from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createWriteTool } from "../../tools/write.js";
import { DIFF_INPUT_MAX_BYTES } from "../../tools/utils/mutation-budgets.js";
import { readFilePage } from "../../tools/utils/read-file-page.js";
import { BinaryTextFileError } from "../../tools/utils/text-files.js";
import { createTestEnvironment } from "../testing.js";
import type { WorkspaceFiles } from "../types.js";
import type { ExecClient } from "./client.js";
import { remoteFiles } from "./files.js";
import { PipeFixture } from "./pipe.test-utils.js";

let pipes: PipeFixture;
let root: string;
let filePath: string;
let client: ExecClient;
let files: WorkspaceFiles;
let lock: string | undefined;

beforeEach(async () => {
  pipes = await PipeFixture.create();
  root = join(pipes.root, "workspace");
  await mkdir(root);
  filePath = join(root, "note.txt");
  client = await pipes.connect();
  files = remoteFiles(client, { root, fsId: "ssh:test" });
  lock = undefined;
});

// Commit locks use the OS account home, independently of the child's HOME.
// Only successful publication tests need a lock, for their random scratch path.
async function trackLock(): Promise<void> {
  const key = await files.resourcePath(filePath);
  const name = createHash("sha256").update(key).digest("hex") + ".lock";
  const path = join(
    userInfo().homedir,
    ".ohbaby",
    "execute",
    "commit-locks",
    name,
  );
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  lock = path;
}

afterEach(async () => {
  await pipes.close();
  if (lock) await rm(lock, { force: true });
});

it("matches local UTF-8 pages across a long CRLF line and rejects stale or foreign cursors", async () => {
  const text = "\uFEFFfirst\r\n" + "🍃".repeat(20_000) + "\r\nlast\n";
  await writeFile(filePath, text);
  const input = {
    filePath,
    offset: 1,
    limit: 2,
    signal: new AbortController().signal,
  };
  const first = await files.readPage(input);
  const local = await readFilePage(input);
  expect(first.output.split("cursor: ")[0]).toBe(
    local.output.split("cursor: ")[0],
  );
  expect(first.metadata).toMatchObject({
    hasMore: true,
    nextOffset: 2,
    lineEnding: "CRLF",
  });
  const resume = { ...input, cursor: first.metadata.nextCursor as string };
  const foreign = remoteFiles(client, { root, fsId: "ssh:other" });
  await expect(foreign.readPage(resume)).rejects.toThrow(
    /Invalid Read cursor/u,
  );
  const second = await files.readPage(resume);
  const localNext = await readFilePage({
    ...input,
    cursor: local.metadata.nextCursor as string,
  });
  expect(second.output).toBe(localNext.output);
  expect(second.metadata).toMatchObject({
    hasMore: false,
    lineCount: 3,
    shownLineCount: 2,
  });
  const skipped = await files.readPage({ ...input, offset: 99 });
  expect(skipped.metadata).toMatchObject({ lineCount: 3, shownLineCount: 0 });
  expect(skipped.version).toBeUndefined();
  await writeFile(filePath, "changed");
  await expect(files.readPage(resume)).rejects.toMatchObject({
    code: "VERSION_CONFLICT",
  });
});

it("skips complete lines before charging the byte budget, including a final line without LF", async () => {
  const input = {
    filePath,
    offset: 3,
    limit: 1,
    signal: new AbortController().signal,
  };
  for (const text of [
    "head\nlast\n",
    "head\r\nlast",
    "head\r\nlast\n",
    "\uFEFF",
  ]) {
    await writeFile(filePath, text);
    const remote = await files.readPage(input);
    const local = await readFilePage(input);
    expect(remote.output).toBe(local.output);
    expect(remote.metadata.lineCount).toBe(local.metadata.lineCount);
    expect(remote.metadata.lineEnding).toBe(local.metadata.lineEnding);
    expect(remote.metadata.hasMore).toBe(false);
    expect(remote.version).toBeUndefined();
  }
  await writeFile(filePath, "long heading\nlast");
  await expect(
    client.request("fs.read", {
      root,
      path: filePath,
      mode: "lines",
      startLine: 2,
      byteLimit: 2,
      lineLimit: 1,
    }),
  ).resolves.toMatchObject({ startByte: 13, sizeBytes: 2, eof: false });
});

it("counts skipped line endings only in the scan that skipped them", async () => {
  // Split the skipped CRLF across the executor's 32 KiB input blocks.
  await writeFile(filePath, "x".repeat(32767) + "\r\nsecond\nthird\n");
  const input = {
    filePath,
    offset: 2,
    limit: 1,
    signal: new AbortController().signal,
  };
  const page = await files.readPage(input);
  expect(page.metadata.lineEnding).toBe("mixed");
  expect(page.output.split("cursor: ")[0]).toBe(
    (await readFilePage(input)).output.split("cursor: ")[0],
  );
  expect(page.metadata.hasMore).toBe(true);
  const next = await files.readPage({
    ...input,
    cursor: page.metadata.nextCursor as string,
  });
  expect(next.output).toBe("3: third");
  expect(next.metadata.lineEnding).toBe("LF");
});

it("validates UTF-8 and CRLF byte boundaries on the executor before resuming", async () => {
  await writeFile(filePath, "a\r\n字\n");
  const expected = (await files.stat(filePath)).version;
  for (const [offset, partial] of [
    [2, true],
    [4, true],
    [3, true],
    [1, false],
  ]) {
    await expect(
      client.request("fs.read", {
        root,
        path: filePath,
        expected,
        mode: "lines",
        offset,
        partial,
        lineLimit: 1,
        byteLimit: 512,
      }),
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });
  }
  expect(
    (
      await files.readPage({
        filePath,
        offset: 2,
        limit: 1,
        signal: new AbortController().signal,
      })
    ).output,
  ).toBe("2: 字");
});

it.each([DIFF_INPUT_MAX_BYTES, DIFF_INPUT_MAX_BYTES + 1])(
  "previews and overwrites an existing file with %i bytes",
  async (size) => {
    await writeFile(filePath, "old");
    await trackLock();
    const tool = createWriteTool();
    const context = {
      callId: "write",
      messageId: "message",
      sessionId: "test",
      signal: new AbortController().signal,
      environment: createTestEnvironment({ workdir: root, fs: files }),
    };
    const params = { file_path: filePath, content: "x".repeat(size) };
    const preview = await tool.execute({ ...params, dry_run: true }, context);
    expect(preview.metadata).toMatchObject({ diffOmitted: true, dryRun: true });
    expect(await readFile(filePath, "utf8")).toBe("old");
    await tool.execute(params, context);
    expect(await readFile(filePath, "utf8")).toBe(params.content);
  },
);

it("scans the entire old text even when no preview is requested", async () => {
  const text = "\uFEFF" + "v".repeat(96 * 1024);
  await writeFile(filePath, text);
  expect(
    await files.readWriteTarget({ filePath, previewBudget: 20 }),
  ).toMatchObject({ bom: true, previewText: undefined });
  expect(
    (
      await files.readWriteTarget({
        filePath,
        previewBudget: Buffer.byteLength(text),
      })
    ).previewText,
  ).toBe(text);
  await writeFile(filePath, text + "\0");
  await expect(
    files.readWriteTarget({ filePath, previewBudget: -1 }),
  ).rejects.toBeInstanceOf(BinaryTextFileError);
  await writeFile(
    filePath,
    Buffer.concat([Buffer.from(text), Buffer.from([0xff])]),
  );
  await expect(
    files.readWriteTarget({ filePath, previewBudget: 0 }),
  ).rejects.toThrow();
});

it("resolves missing parents, creates them recursively and rejects other workspaces", async () => {
  const nested = join(root, "missing", "nested");
  expect(await files.targetPath(nested)).toBe(
    join(await files.realpath(root), "missing", "nested"),
  );
  await files.mkdir(nested, { recursive: true });
  const entries = await files.readdir(root);
  expect(entries.map((entry) => entry.name)).toEqual(["missing"]);
  expect(entries[0].isDirectory()).toBe(true);
  await expect(files.stat(filePath)).rejects.toMatchObject({
    code: "ENOENT",
    origin: "os",
  });
  await expect(files.readdir(pipes.root)).rejects.toMatchObject({
    code: "EACCES",
  });
});

it.skipIf(process.platform === "win32")(
  "checks symlink targets and opened file identity",
  async () => {
    const outside = join(pipes.root, "outside.txt");
    await writeFile(outside, "outside");
    const link = join(root, "link");
    await symlink(outside, link);
    expect((await files.stat(link, { noFollow: true })).isSymbolicLink()).toBe(
      true,
    );
    await expect(files.realpath(link)).rejects.toMatchObject({
      code: "EACCES",
      origin: "constraint",
      sent: true,
    });
    await expect(
      files.readBounded({ filePath: link, limit: 20, label: "Read" }),
    ).rejects.toMatchObject({ code: "EACCES" });
    await expect(
      files.writeAtomic({ filePath: link, content: "no", previous: undefined }),
    ).rejects.toMatchObject({ code: "EACCES" });
    expect(await readFile(outside, "utf8")).toBe("outside");
    await writeFile(filePath, "inside");
    const info = await files.stat(filePath);
    const input = { filePath, limit: 20, label: "Read", noFollow: true };
    await expect(
      files.readBounded({
        ...input,
        expectedDeviceInode: { dev: info.dev, ino: 0 },
      }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(
      await files.readBounded({
        ...input,
        expected: info.version,
        expectedDeviceInode: info,
      }),
    ).toEqual(Buffer.from("inside"));
  },
);

it("publishes empty files exclusively and streams exact bytes across several windows", async () => {
  await trackLock();
  const empty = { filePath, content: "", previous: undefined };
  const created = await files.writeAtomic(empty);
  expect(created.sizeBytes).toBe(0);
  await expect(files.writeAtomic(empty)).rejects.toMatchObject({
    code: "EEXIST",
  });
  const data = Buffer.alloc(1024 * 1024 + 37, "🎯\0");
  const written = await files.writeAtomic({
    filePath,
    content: data,
    previous: created.version,
  });
  expect(written.sizeBytes).toBe(data.length);
  const bytes = await files.readBounded({
    filePath,
    expected: written.version,
    limit: data.length,
    label: "Read",
  });
  expect(Buffer.from(bytes).equals(data)).toBe(true);
  await expect(
    files.readBounded({ filePath, limit: 2048, label: "Edit" }),
  ).rejects.toThrow(/budget exceeded/u);
  await expect(
    files.writeAtomic({ ...empty, previous: created.version }),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  expect((await readFile(filePath)).equals(data)).toBe(true);
});

it("allows only one executor to commit from the same version", async () => {
  await trackLock();
  await writeFile(filePath, "old");
  const peer = remoteFiles(await pipes.connect(), { root, fsId: files.id });
  const previous = (await files.stat(filePath)).version;
  const outcomes = await Promise.allSettled(
    [files, peer].map((fs, index) =>
      fs.writeAtomic({
        filePath,
        previous,
        content: `winner-${String(index)}`,
      }),
    ),
  );
  const winner = outcomes.findIndex((o) => o.status === "fulfilled");
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(outcomes[1 - winner]).toMatchObject({
    status: "rejected",
    reason: { code: "VERSION_CONFLICT" },
  });
  expect(await readFile(filePath, "utf8")).toBe(`winner-${String(winner)}`);
  expect(await readdir(root)).toEqual(["note.txt"]);
});

it("cancels after the first write progress receipt without publishing or leaving a temp file", async () => {
  await writeFile(filePath, "original");
  const previous = (await files.stat(filePath)).version;
  const controller = new AbortController();
  const upload = Buffer.alloc(2 * (client.info.writeWindowBytes ?? 0) + 1, 42);
  await expect(
    client.request(
      "fs.writeAtomic",
      {
        root,
        path: filePath,
        previous,
        sizeBytes: upload.length,
      },
      {
        signal: controller.signal,
        upload,
        onEvent(kind): void {
          if (kind === "writeProgress") controller.abort();
        },
      },
    ),
  ).rejects.toMatchObject({ code: "CANCELLED" });
  expect(controller.signal.aborted).toBe(true);
  expect((await files.stat(filePath)).version).toEqual(previous);
  expect(await readFile(filePath, "utf8")).toBe("original");
  expect(await readdir(root)).toEqual(["note.txt"]);
});

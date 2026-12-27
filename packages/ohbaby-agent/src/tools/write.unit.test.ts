import * as diffOutput from "./utils/output.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileTestContext as createTestContext } from "../execution/testing.js";
import { createEditTool } from "./edit.js";
import { createWriteTool } from "./write.js";

async function writeFile(
  root: string,
  relativePath: string,
  content: string,
): Promise<string> {
  const target = path.join(root, relativePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content, "utf8");
  return target;
}

describe("write file tool", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-write-tool-")),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  it("resolves pure previews without write access, including missing parents", async () => {
    await writeFile(tempRoot, "note", "old");
    const context = createTestContext(tempRoot);
    const env = context.environment;
    const write = vi
      .spyOn(env, "resolvePathForWrite")
      .mockRejectedValue(new Error("write access"));
    const edit = createEditTool();
    const params = {
      file_path: "note",
      dry_run: true,
      old_string: "old",
      new_string: "new",
    };
    await expect(edit.execute(params, context)).resolves.toMatchObject({
      metadata: { dryRun: true },
    });
    await expect(
      edit.execute({ ...params, file_path: "missing" }, context),
    ).rejects.toThrow();
    await expect(
      createWriteTool().execute(
        { file_path: "missing/file", content: "new", dry_run: true },
        context,
      ),
    ).resolves.toMatchObject({ metadata: { dryRun: true } });
    expect(write).not.toHaveBeenCalled();
    expect(await fs.readdir(tempRoot)).toEqual(["note"]);
  });

  it("commits successfully when the optional diff calculation fails", async () => {
    await writeFile(tempRoot, "note.txt", "old\n");
    vi.spyOn(diffOutput, "renderUnifiedDiff").mockImplementation(() => {
      throw new Error("diff failed");
    });
    const result = await createWriteTool().execute(
      {
        file_path: "note.txt",
        content: "new\n",
      },
      createTestContext(tempRoot),
    );
    expect(result.metadata).toMatchObject({
      created: false,
      diffOmitted: true,
      diffOmissionReason: "diff calculation unavailable",
    });
    expect(await fs.readFile(path.join(tempRoot, "note.txt"), "utf8")).toBe(
      "new\n",
    );
  });

  it("creates parent directories and writes new files without an mtime precondition", async () => {
    const context = createTestContext(tempRoot);

    const result = await createWriteTool().execute(
      { content: "hello\n", file_path: "drafts/note.txt" },
      context,
    );

    await expect(
      fs.readFile(path.join(tempRoot, "drafts", "note.txt"), "utf8"),
    ).resolves.toBe("hello\n");
    expect(result.output).toContain("Wrote");
    expect(result.metadata).toMatchObject({
      bytes: Buffer.byteLength("hello\n"),
      created: true,
      diffOmitted: false,
      encoding: "utf8",
      lineEnding: "LF",
    });
    expect(result.metadata?.diff).toContain("+hello");
    expect(result.metadata?.mtimeMs).toEqual(expect.any(Number));
  });

  it("previews new files with dry_run unified diff without writing to disk", async () => {
    const context = createTestContext(tempRoot);

    const result = await createWriteTool().execute(
      {
        content: "hello\nworld\n",
        dry_run: true,
        file_path: "drafts/preview.txt",
      },
      context,
    );

    await expect(fs.readdir(tempRoot)).resolves.toEqual([]);
    expect(result.output).toContain("Dry run: no changes written.");
    expect(result.output).toContain("--- before");
    expect(result.output).toContain("+++ after");
    expect(result.output).toContain("@@ -0,0 +1,2 @@");
    expect(result.output).toContain("+hello");
    expect(result.metadata).toMatchObject({
      created: true,
      dryRun: true,
      wouldCreate: true,
    });
    expect(result.metadata?.diff).toEqual(
      expect.stringContaining("@@ -0,0 +1,2 @@"),
    );
  });

  it("supports absolute paths inside the workspace and creates missing directories", async () => {
    const context = createTestContext(tempRoot);
    const absolutePath = path.join(tempRoot, "absolute", "note.txt");

    await createWriteTool().execute(
      { content: "absolute\n", file_path: absolutePath },
      context,
    );

    await expect(fs.readFile(absolutePath, "utf8")).resolves.toBe("absolute\n");
  });

  it("allows a full text rewrite without a timestamp or previous read", async () => {
    const target = await writeFile(tempRoot, "note.txt", "old");
    const write = createWriteTool();
    expect(write.parametersJsonSchema.properties).not.toHaveProperty(
      "expected_mtime_ms",
    );
    await write.execute(
      { file_path: "note.txt", content: "new" },
      createTestContext(tempRoot),
    );
    expect(await fs.readFile(target, "utf8")).toBe("new");
  });

  it("overwrites while preserving an existing UTF-8 BOM", async () => {
    const target = await writeFile(tempRoot, "note.txt", "\uFEFFold\n");
    const context = createTestContext(tempRoot);

    const result = await createWriteTool().execute(
      {
        content: "new\r\ntext\n",
        file_path: "note.txt",
      },
      context,
    );

    await expect(fs.readFile(target, "utf8")).resolves.toBe(
      "\uFEFFnew\r\ntext\n",
    );
    expect(result.metadata).toMatchObject({
      created: false,
      diffOmitted: false,
      encoding: "utf8",
    });
    expect(result.metadata?.diff).toContain("-old");
  });

  it("previews overwrites with dry_run without modifying content", async () => {
    const target = await writeFile(tempRoot, "note.txt", "old\n");
    const context = createTestContext(tempRoot);

    const result = await createWriteTool().execute(
      {
        content: "new\n",
        dry_run: true,
        file_path: "note.txt",
      },
      context,
    );

    await expect(fs.readFile(target, "utf8")).resolves.toBe("old\n");
    expect(result.output).toContain("Dry run: no changes written.");
    expect(result.output).toContain("@@ -1,1 +1,1 @@");
    expect(result.output).toContain("-old");
    expect(result.output).toContain("+new");
    expect(result.metadata).toMatchObject({
      created: false,
      dryRun: true,
      wouldCreate: false,
    });
  });

  it("serializes consecutive complete rewrites by the same session", async () => {
    const target = await writeFile(tempRoot, "note.txt", "old\n");
    const context = createTestContext(tempRoot);
    const write = createWriteTool();
    const actualRename = fs.rename.bind(fs);
    let releaseFirstRename!: () => void;
    let firstRenameStarted!: () => void;
    const releaseFirstRenamePromise = new Promise<void>((resolve) => {
      releaseFirstRename = resolve;
    });
    const firstRenameStartedPromise = new Promise<void>((resolve) => {
      firstRenameStarted = resolve;
    });
    let renameCount = 0;
    vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
      renameCount += 1;
      if (renameCount === 1) {
        firstRenameStarted();
        await releaseFirstRenamePromise;
      }
      await actualRename(...args);
    });

    const first = write.execute(
      {
        content: "first\n",
        file_path: "note.txt",
      },
      context,
    );
    await firstRenameStartedPromise;
    const second = write.execute(
      {
        content: "second\n",
        file_path: "note.txt",
      },
      context,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseFirstRename();
    const results = await Promise.allSettled([first, second]);

    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("fulfilled");
    await expect(fs.readFile(target, "utf8")).resolves.toBe("second\n");
  });

  it("cleans up the same-directory temporary file when publishing fails", async () => {
    const context = createTestContext(tempRoot);
    vi.spyOn(fs, "link").mockRejectedValueOnce(new Error("link failed"));

    await expect(
      createWriteTool().execute(
        { content: "hello\n", file_path: "note.txt" },
        context,
      ),
    ).rejects.toThrow("link failed");

    await expect(fs.readdir(tempRoot)).resolves.toEqual([]);
  });
  it.each([
    ["old.bin", Buffer.from("text")],
    ["old.txt", Buffer.from([97, 0, 98])],
    ["old.txt", Buffer.concat([Buffer.alloc(300_000, 97), Buffer.from([255])])],
  ] as const)(
    "keeps unreadable old bytes at %s, even beyond the diff budget",
    async (name, bytes) => {
      const target = path.join(tempRoot, name);
      await fs.writeFile(target, bytes);
      for (const dry_run of [true, false]) {
        await expect(
          createWriteTool().execute(
            { file_path: name, content: "new", dry_run },
            createTestContext(tempRoot),
          ),
        ).rejects.toThrow();
        expect((await fs.readFile(target)).equals(bytes)).toBe(true);
      }
    },
  );

  it("preserves a file created by another writer during a new write", async () => {
    const target = path.join(tempRoot, "race.txt");
    const link = fs.link.bind(fs);
    vi.spyOn(fs, "link").mockImplementationOnce(async (from, to) => {
      await fs.writeFile(target, "someone else");
      return link(from, to);
    });
    await expect(
      createWriteTool().execute(
        { file_path: target, content: "ours" },
        createTestContext(tempRoot),
      ),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(target, "utf8")).toBe("someone else");
  });

  it.each([false, true])(
    "rejects oversized write content before creating or changing target (existing=%s)",
    async (existing) => {
      const target = path.join(tempRoot, "budget.txt");
      if (existing) await fs.writeFile(target, "old");
      await expect(
        createWriteTool().execute(
          {
            file_path: "budget.txt",
            content: "x".repeat(20 * 1024 * 1024 + 1),
          },
          createTestContext(tempRoot),
        ),
      ).rejects.toThrow("Write content budget");
      if (existing) expect(await fs.readFile(target, "utf8")).toBe("old");
      else
        await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("honors cancellation before rename and removes temporary files", async () => {
    const target = await writeFile(tempRoot, "cancel.txt", "old");
    const controller = new AbortController();
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[1] === "wx") {
        const chmod = handle.chmod.bind(handle);
        vi.spyOn(handle, "chmod").mockImplementation(async (mode) => {
          await chmod(mode);
          controller.abort();
        });
      }
      return handle;
    });
    await expect(
      createWriteTool().execute(
        {
          file_path: "cancel.txt",
          content: "new",
        },
        { ...createTestContext(tempRoot), signal: controller.signal },
      ),
    ).rejects.toThrow();
    expect(await fs.readFile(target, "utf8")).toBe("old");
    expect(await fs.readdir(tempRoot)).toEqual(["cancel.txt"]);
  });

  it("still requires write access on submission after a successful preview", async () => {
    const context = createTestContext(tempRoot);
    context.environment.resolvePathForWrite = (): Promise<string> =>
      Promise.reject(new Error("write denied"));
    await expect(
      createWriteTool().execute(
        { file_path: "new.txt", content: "x", dry_run: true },
        context,
      ),
    ).resolves.toMatchObject({ metadata: { dryRun: true } });
    await expect(
      createWriteTool().execute(
        { file_path: "new.txt", content: "x" },
        context,
      ),
    ).rejects.toThrow("write denied");
    expect(await fs.readdir(tempRoot)).toEqual([]);
  });
  it("includes an existing BOM in the write limit", async () => {
    const target = await writeFile(tempRoot, "bom.txt", "\uFEFFold");
    await expect(
      createWriteTool().execute(
        {
          file_path: "bom.txt",
          content: "x".repeat(20 * 1024 * 1024),
        },
        createTestContext(tempRoot),
      ),
    ).rejects.toThrow("Write content budget");
    expect(await fs.readFile(target, "utf8")).toBe("\uFEFFold");
  });

  it("validates a large old text file without buffering the whole input", async () => {
    const target = await writeFile(
      tempRoot,
      "large.txt",
      "a".repeat(21 * 1024 * 1024),
    );
    const readFile = vi.spyOn(fs, "readFile");
    const result = await createWriteTool().execute(
      {
        file_path: "large.txt",
        content: "new",
      },
      createTestContext(tempRoot),
    );
    expect(readFile).not.toHaveBeenCalled();
    expect(result.metadata).toMatchObject({ created: false, bytes: 3 });
    expect(await fs.readFile(target, "utf8")).toBe("new");
  });

  it("reports success when cancellation arrives after atomic rename", async () => {
    const target = await writeFile(tempRoot, "committed.txt", "old");
    const controller = new AbortController();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
      await rename(...args);
      controller.abort();
    });
    const result = await createWriteTool().execute(
      {
        file_path: "committed.txt",
        content: "new",
      },
      { ...createTestContext(tempRoot), signal: controller.signal },
    );
    expect(result.output).toContain("Wrote");
    expect(await fs.readFile(target, "utf8")).toBe("new");
  });

  it("does not modify a pre-aborted request", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      createWriteTool().execute(
        { file_path: "new.txt", content: "new" },
        { ...createTestContext(tempRoot), signal: controller.signal },
      ),
    ).rejects.toThrow();
    expect(await fs.readdir(tempRoot)).toEqual([]);
  });
  it("reports a committed change when post-rename metadata cannot be read", async () => {
    const target = await writeFile(tempRoot, "metadata.txt", "old");
    let committed = false;
    const rename = fs.rename.bind(fs);
    const stat = fs.stat.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
      await rename(...args);
      committed = true;
    });
    vi.spyOn(fs, "stat").mockImplementation((...args) => {
      if (committed) return Promise.reject(new Error("metadata unavailable"));
      return stat(...args);
    });
    const result = await createWriteTool().execute(
      { file_path: "metadata.txt", content: "new" },
      createTestContext(tempRoot),
    );
    expect(result.output).toContain("metadata unavailable");
    expect(result.metadata).toMatchObject({
      sizeBytes: 3,
    });
    expect(typeof result.metadata?.metadataWarning).toBe("string");
    expect(result.metadata?.mtimeMs).toBeUndefined();
    expect(await fs.readFile(target, "utf8")).toBe("new");
  });
  it("does not adopt another writer's version between rename and metadata collection", async () => {
    const target = await writeFile(tempRoot, "race.txt", "original");
    const replacement = await writeFile(tempRoot, "external.txt", "external");
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
      await rename(from, to);
      await rename(replacement, target);
    });
    const tool = createWriteTool();
    const context = createTestContext(tempRoot);
    const write = () =>
      tool.execute({ file_path: target, content: "ours" }, context);
    expect((await write()).metadata?.metadataWarning).toBeDefined();
    await expect(write()).rejects.toThrow("has changed");
    expect(await fs.readFile(target, "utf8")).toBe("external");
  });

  it("reports an external deletion before recreating a previously observed target", async () => {
    const target = path.join(tempRoot, "removed.txt");
    const tool = createWriteTool();
    const context = createTestContext(tempRoot);
    const write = () =>
      tool.execute({ file_path: target, content: "ours" }, context);
    await write();
    await fs.unlink(target);
    await expect(write()).rejects.toThrow("removed");
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    await write();
    expect(await fs.readFile(target, "utf8")).toBe("ours");
  });

  it.each(["\uD83D", "\uDE00"])(
    "rejects malformed Unicode content %j without creating a target",
    async (content) => {
      await expect(
        createWriteTool().execute(
          { file_path: "invalid.txt", content },
          createTestContext(tempRoot),
        ),
      ).rejects.toThrow("well-formed Unicode");
      expect(await fs.readdir(tempRoot)).toEqual([]);
    },
  );
});

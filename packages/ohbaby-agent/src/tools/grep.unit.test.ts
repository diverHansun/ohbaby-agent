import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileTestContext as createTestContext } from "../execution/testing.js";
import { createGlobTool } from "./glob.js";
import { createGrepTool } from "./grep.js";

async function writeFile(
  root: string,
  relativePath: string,
  content: string | Buffer,
): Promise<void> {
  const target = path.join(root, relativePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

describe("grep file tool", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-grep-tool-")),
    );
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  it("S2 checks the actual file passed to ripgrep in every output mode", async () => {
    const file = path.join(tempRoot, "note");
    await writeFile(tempRoot, "note", "match\n");
    const stat = await fs.stat(file, { bigint: true });
    const context = createTestContext(tempRoot);
    context.environment = {
      ...context.environment,
      approvedRead: {
        path: file,
        kind: "file",
        identity: { dev: String(stat.dev), ino: String(stat.ino) },
        external: true,
      },
    };
    for (const output_mode of ["files", "count", "content"]) {
      const result = await createGrepTool().execute(
        { path: file, pattern: "match", output_mode },
        context,
      );
      expect(result.output).toContain(file);
      expect(result.output).not.toContain("<stdin>");
    }
    await fs.rename(file, file + ".original");
    await writeFile(tempRoot, "note", "replacement match");
    await expect(
      createGrepTool().execute({ path: file, pattern: "match" }, context),
    ).rejects.toThrow("changed");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "S2 keeps local hits on confirmed descendant refusals and fails on direct targets",
    async () => {
      const dir = path.join(tempRoot, "private");
      const locked = path.join(tempRoot, "locked");
      await fs.mkdir(dir, { mode: 0 });
      await fs.writeFile(locked, "match", { mode: 0 });
      await writeFile(tempRoot, "ok", "match");
      try {
        const context = createTestContext(tempRoot);
        const tool = createGrepTool();
        for (const pattern of ["match", "absent"]) {
          const result = await tool.execute({ pattern }, context);
          expect(result.output).toContain("incomplete");
          expect(result.metadata).toMatchObject({
            count: pattern === "match" ? 1 : 0,
            scanComplete: false,
            displayLimited: false,
            restricted: false,
          });
        }
        for (const value of [dir, locked])
          await expect(
            tool.execute({ path: value, pattern: "match" }, context),
          ).rejects.toThrow();
        await fs.chmod(dir, 0o700);
        expect(
          (await tool.execute({ pattern: "absent" }, context)).metadata,
        ).toMatchObject({ scanComplete: false, displayLimited: false });
      } finally {
        await fs.chmod(dir, 0o700);
      }
    },
  );

  it
    .skipIf(process.platform === "win32" || process.getuid?.() === 0)
    .each(["glob", "grep"])(
    "S2 %s keeps matches when a readable descendant lacks search permission",
    async (name) => {
      await writeFile(tempRoot, "visible", "match");
      await writeFile(tempRoot, "restricted/folder/inside", "match");
      await writeFile(tempRoot, "restricted/leaf", "match");
      const blocked = path.join(tempRoot, "restricted");
      await fs.chmod(blocked, 0o444);
      try {
        const context = createTestContext(tempRoot);
        const tool = name === "glob" ? createGlobTool() : createGrepTool();
        const pattern = name === "glob" ? "**" : "match";
        const result = await tool.execute({ pattern }, context);
        expect(result.metadata).toMatchObject({
          scanComplete: false,
          displayLimited: false,
        });
        expect(result.output).toContain("visible");
        expect(result.output).not.toContain("inside");
        const empty = await tool.execute({ pattern: "absent" }, context);
        expect(empty.metadata).toMatchObject({
          count: 0,
          scanComplete: false,
          displayLimited: false,
        });
        await expect(
          tool.execute({ pattern, path: blocked }, context),
        ).rejects.toThrow();
      } finally {
        await fs.chmod(blocked, 0o700);
      }
    },
  );

  it("rejects a directory when admission restricted the search to one regular file", async () => {
    const context = { ...createTestContext(tempRoot), singleFileSearch: true };
    await expect(
      createGrepTool().execute({ path: tempRoot, pattern: "example" }, context),
    ).rejects.toThrow("no longer a regular file");
  });
  it("counts pattern occurrences separately from matching output locations", async () => {
    await writeFile(tempRoot, "a.txt", "foo foo\nfoo\n");
    const result = await createGrepTool().execute(
      { pattern: "foo" },
      createTestContext(tempRoot),
    );
    expect(result.metadata).toMatchObject({
      count: 2,
      matchCount: 3,
      scanComplete: true,
      displayLimited: false,
    });
  });

  it("searches included text files with line numbers", async () => {
    await writeFile(tempRoot, "src/a.ts", "export const alpha = 1;\n");
    await writeFile(tempRoot, path.join("src", "b.js"), "const alpha = 2;\n");
    const context = createTestContext(tempRoot);

    const result = await createGrepTool().execute(
      { include: "**/*.ts", pattern: "alpha" },
      context,
    );

    expect(result.output).toContain(
      `${path.join("src", "a.ts")}:1: export const alpha = 1;`,
    );
    expect(result.output).not.toContain(path.join("src", "b.js"));
    expect(result.metadata).toMatchObject({ count: 1, truncated: false });
  });

  it("searches large files and previews a late match on a long UTF-8 line", async () => {
    await writeFile(tempRoot, "large.txt", `${"界".repeat(400_000)}needle尾\n`);
    const result = await createGrepTool().execute(
      { pattern: "needle" },
      createTestContext(tempRoot),
    );
    expect(result.output).toContain("large.txt:1:");
    expect(result.output).toContain("needle尾");
    expect(result.output).toContain("preview omitted");
    expect(Buffer.byteLength(result.output ?? "")).toBeLessThan(2500);
    expect(result.output).not.toContain("�");
    expect(result.metadata).toMatchObject({
      count: 1,
      scanComplete: true,
      displayLimited: true,
    });
  });

  it("only reports no matches after completing the scoped search", async () => {
    await writeFile(tempRoot, "a.txt", "nothing here\n");
    const result = await createGrepTool().execute(
      { pattern: "needle" },
      createTestContext(tempRoot),
    );
    expect(result.output).toContain("No matches found");
    expect(result.metadata).toMatchObject({ count: 0, scanComplete: true });
  });

  it("honors project ignores, hidden files, include overrides and .git exclusion", async () => {
    await writeFile(tempRoot, ".gitignore", "ignored.txt\n");
    await writeFile(tempRoot, ".git/config", "needle\n");
    await writeFile(tempRoot, "ignored.txt", "needle\n");
    await writeFile(tempRoot, ".hidden", "needle\n");
    await writeFile(tempRoot, "dist/out.txt", "needle\n");
    const tool = createGrepTool();
    const context = createTestContext(tempRoot);
    const result = await tool.execute({ pattern: "needle" }, context);
    expect(result.output).toContain(".hidden:1:");
    expect(result.output).toContain(`${path.join("dist", "out.txt")}:1:`);
    expect(result.output).not.toContain("ignored.txt:1:");
    expect(result.output).not.toContain(`${path.join(".git", "config")}:1:`);
    const included = await tool.execute(
      { pattern: "needle", include: "**/*" },
      context,
    );
    expect(included.output).toContain("ignored.txt:1:");
    expect(included.output).not.toContain(`${path.join(".git", "config")}:1:`);
    const explicit = await tool.execute(
      { pattern: "needle", path: "ignored.txt", include: "*.ts" },
      context,
    );
    expect(explicit.output).toContain("ignored.txt:1:");
    const gitFile = await tool.execute(
      { pattern: "needle", path: ".git/config" },
      context,
    );
    expect(gitFile.output).toContain("config:1:");
  });

  it.each(["(?<=a)b", "(a)\\1", "["])(
    "rejects unsupported or invalid rg expression %s",
    async (pattern) => {
      await writeFile(tempRoot, "a.txt", "aab\n");
      await expect(
        createGrepTool().execute({ pattern }, createTestContext(tempRoot)),
      ).rejects.toThrow(/search failed/i);
    },
  );

  it("treats pattern and include as argv and rejects invalid globs", async () => {
    await writeFile(tempRoot, "a.txt", "--hello;$(touch nope)\n");
    const result = await createGrepTool().execute(
      { pattern: "--hello" },
      createTestContext(tempRoot),
    );
    expect(result.output).toContain("--hello");
    await expect(
      createGrepTool().execute(
        { pattern: "hello", include: "[" },
        createTestContext(tempRoot),
      ),
    ).rejects.toThrow(/search failed/i);
    await expect(fs.stat(path.join(tempRoot, "nope"))).rejects.toThrow();
  });

  it("counts matching lines, stops at limit without claiming more exist", async () => {
    await writeFile(tempRoot, "a.txt", "needle needle\nneedle\nneedle\n");
    const result = await createGrepTool().execute(
      { pattern: "needle", limit: 1 },
      createTestContext(tempRoot),
    );
    expect(result.metadata).toMatchObject({
      count: 1,
      scanComplete: false,
      displayLimited: false,
      stopReason: "match-limit",
    });
    expect(result.output).toContain("Search incomplete");
    expect(result.output).toContain("not confirmed");
    expect(result.output).toContain("output_mode=files");
    expect(result.output).not.toContain("a.txt:2:");
  });

  it("caps the full output including limitation notice", async () => {
    await writeFile(
      tempRoot,
      "a.txt",
      `${"needle" + "界".repeat(1000)}\n`.repeat(100),
    );
    const result = await createGrepTool().execute(
      { pattern: "needle" },
      createTestContext(tempRoot),
    );
    expect(Buffer.byteLength(result.output ?? "")).toBeLessThanOrEqual(51_200);
    expect(result.output).toContain("Search incomplete");
    expect(result.metadata).toMatchObject({
      scanComplete: false,
      displayLimited: true,
      stopReason: "output-limit",
    });
  });

  it("does not turn a pre-aborted execution into a successful empty search", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Search cancelled by caller"));
    await expect(
      createGrepTool().execute(
        { pattern: "x" },
        { ...createTestContext(tempRoot), signal: controller.signal },
      ),
    ).rejects.toThrow(/cancel/i);
  });
  it("reports binary suppression and keeps invalid UTF-8 match locations", async () => {
    await writeFile(tempRoot, "binary.txt", Buffer.from("needle\0tail\n"));
    const binary = await createGrepTool().execute(
      { pattern: "needle", path: "binary.txt" },
      createTestContext(tempRoot),
    );
    expect(binary.output).toContain("binary detection");
    expect(binary.metadata).toMatchObject({ scanComplete: false });
    await writeFile(
      tempRoot,
      "bad.txt",
      Buffer.concat([
        Buffer.from("needle"),
        Buffer.from([255]),
        Buffer.from("\n"),
      ]),
    );
    const invalid = await createGrepTool().execute(
      { pattern: "needle", path: "bad.txt" },
      createTestContext(tempRoot),
    );
    expect(invalid.output).toContain(
      "bad.txt:1: Preview unavailable: matched line is not valid UTF-8.",
    );
    expect(invalid.output).not.toContain("�");
    expect(invalid.metadata).toMatchObject({
      count: 1,
      scanComplete: true,
      displayLimited: true,
    });
  });

  it("uses rg native UTF-16 BOM decoding", async () => {
    await writeFile(
      tempRoot,
      "utf16.txt",
      Buffer.concat([
        Buffer.from([255, 254]),
        Buffer.from("needle\n", "utf16le"),
      ]),
    );
    const result = await createGrepTool().execute(
      { pattern: "needle" },
      createTestContext(tempRoot),
    );
    expect(result.output).toContain("utf16.txt:1: needle");
  });

  it("reports a raw record budget stop even when no match could be delivered", async () => {
    await writeFile(
      tempRoot,
      "huge.txt",
      `${"a".repeat(5 * 1024 * 1024)}needle\n`,
    );
    const result = await createGrepTool().execute(
      { pattern: "needle" },
      createTestContext(tempRoot),
    );
    expect(result.output).toContain("Search incomplete");
    expect(result.output).toContain("record");
    expect(result.output).toContain(
      "No matching locations were returned from the scanned portion",
    );
    expect(result.metadata).toMatchObject({
      count: 0,
      scanComplete: false,
      stopReason: "record-limit",
    });
  });

  it("honors .gitignore even in a project without a git repository", async () => {
    await writeFile(tempRoot, ".gitignore", "ignored.txt\n");
    await writeFile(tempRoot, "ignored.txt", "needle\n");
    await writeFile(tempRoot, "plain.txt", "nothing\n");
    const result = await createGrepTool().execute(
      { pattern: "needle" },
      createTestContext(tempRoot),
    );
    expect(result.output).not.toContain("ignored.txt:1:");
    expect(result.metadata).toMatchObject({ count: 0, scanComplete: true });
  });
  it("defaults to 100 matching lines and treats an exact limit as unconfirmed completeness", async () => {
    await writeFile(tempRoot, "a.txt", "needle\n".repeat(100));
    const result = await createGrepTool().execute(
      { pattern: "needle" },
      createTestContext(tempRoot),
    );
    expect(result.metadata).toMatchObject({
      count: 100,
      scanComplete: false,
      stopReason: "match-limit",
      processExited: true,
    });
    expect(result.output).toContain("not confirmed");
    expect(result.output).not.toContain("more matches exist");
  });

  it("isolates an explicit directory from parent ignores and external rg configuration", async () => {
    await writeFile(tempRoot, ".ignore", "child/\n");
    await writeFile(tempRoot, "child/needle.txt", "needle\n");
    await writeFile(tempRoot, "config", "--glob=!*.txt\n--pcre2\n");
    const previous = process.env.RIPGREP_CONFIG_PATH;
    process.env.RIPGREP_CONFIG_PATH = path.join(tempRoot, "config");
    try {
      const result = await createGrepTool().execute(
        { pattern: "needle", path: "child" },
        createTestContext(tempRoot),
      );
      expect(result.output).toContain(`${path.join("child", "needle.txt")}:1:`);
      await expect(
        createGrepTool().execute(
          { pattern: "(?<=n)eedle", path: "child" },
          createTestContext(tempRoot),
        ),
      ).rejects.toThrow(/search failed/i);
    } finally {
      if (previous === undefined) delete process.env.RIPGREP_CONFIG_PATH;
      else process.env.RIPGREP_CONFIG_PATH = previous;
    }
  });

  it("retains path permission enforcement before starting rg", async () => {
    await expect(
      createGrepTool().execute(
        { pattern: "x", path: ".." },
        createTestContext(tempRoot),
      ),
    ).rejects.toThrow(/escapes workspace/);
  });

  it("searches UTF-8 BOM text and reports directory binary suppression", async () => {
    await writeFile(tempRoot, "bom.txt", "\ufeffneedle\n");
    await writeFile(
      tempRoot,
      "binary.txt",
      Buffer.from("needle\n" + "a\n".repeat(40_000) + "\0tail\n"),
    );
    const result = await createGrepTool().execute(
      { pattern: "needle" },
      createTestContext(tempRoot),
    );
    expect(result.output).toContain("bom.txt:1: needle");
    expect(result.output).not.toContain("binary.txt");
    expect(result.output).toContain("binary detection");
    expect(result.metadata).toMatchObject({
      count: 1,
      matchCount: 1,
      scanComplete: false,
      binaryFileCount: 1,
    });
  });

  it.each(["files", "count"])(
    "excludes late binary matches from directory %s results",
    async (output_mode) => {
      await writeFile(tempRoot, "text.txt", "needle\n");
      await writeFile(
        tempRoot,
        "binary.txt",
        "needle\n" + "a\n".repeat(40_000) + "\0tail\n",
      );
      const result = await createGrepTool().execute(
        { pattern: "needle", output_mode },
        createTestContext(tempRoot),
      );
      expect(result.output).toContain("text.txt");
      expect(result.output).not.toContain("binary.txt");
      expect(result.output).toContain("binary detection");
      expect(result.metadata).toMatchObject({
        count: 1,
        binaryFileCount: 1,
        scanComplete: false,
      });
    },
  );
  it("merges overlapping context, marks matching lines and separates distant groups", async () => {
    const lines = [
      "one",
      "two",
      "Hit",
      "middle",
      "hit",
      "six",
      "seven",
      "gap",
      "nine",
      "ten",
      "hit",
      "twelve",
      "thirteen",
    ];
    await writeFile(tempRoot, "context.txt", lines.join("\n") + "\n");
    const result = await createGrepTool().execute(
      { pattern: "hit", ignore_case: true, before: 2, after: 2 },
      createTestContext(tempRoot),
    );
    const file = path.join(tempRoot, "context.txt");
    expect(result.output?.split("\n")).toEqual([
      `${file}-1- one`,
      `${file}-2- two`,
      `${file}:3: Hit`,
      `${file}-4- middle`,
      `${file}:5: hit`,
      `${file}-6- six`,
      `${file}-7- seven`,
      "--",
      `${file}-9- nine`,
      `${file}-10- ten`,
      `${file}:11: hit`,
      `${file}-12- twelve`,
      `${file}-13- thirteen`,
    ]);
    expect(result.metadata).toMatchObject({
      count: 3,
      matchCount: 3,
      scanComplete: true,
    });
  });

  it("keeps the last accepted match's trailing context without charging context to the match limit", async () => {
    await writeFile(
      tempRoot,
      "tail.txt",
      "before\nhit\na1\na2\na3\na4\na5\na6\nhit again\n",
    );
    const result = await createGrepTool().execute(
      { pattern: "hit", after: 5, limit: 1 },
      createTestContext(tempRoot),
    );
    expect(result.output).toContain("tail.txt:2: hit");
    for (let i = 1; i <= 5; i++)
      expect(result.output).toContain(
        `tail.txt-${String(2 + i)}- a${String(i)}`,
      );
    expect(result.output).not.toMatch(/tail\.txt[-:](1|8|9)[-:]/);
    expect(result.metadata).toMatchObject({
      count: 1,
      scanComplete: false,
      stopReason: "match-limit",
    });
  });

  it.each([
    { before: 21 },
    { after: -1 },
    { after: 1.5 },
    { output_mode: "files", before: 0 },
    { output_mode: "count", after: 1 },
    { output_mode: "unknown" },
  ])(
    "rejects invalid search options before resolving the target: %j",
    async (options) => {
      const tool = createGrepTool();
      await expect(
        tool.execute(
          { pattern: "hit", path: "missing", ...options },
          createTestContext(tempRoot),
        ),
      ).rejects.toMatchObject({ name: "ToolParameterError" });
    },
  );

  it("returns one path per matching file and counts lines separately from occurrences", async () => {
    await writeFile(tempRoot, "a.txt", "hit hit\n".repeat(130));
    await writeFile(tempRoot, "b.txt", "hit\nmiss\nhit\n");
    await writeFile(tempRoot, "c.txt", "miss\n");
    const tool = createGrepTool();
    const ctx = createTestContext(tempRoot);
    const files = await tool.execute(
      { pattern: "hit", output_mode: "files" },
      ctx,
    );
    expect(files.output?.split("\n").sort()).toEqual(
      ["a.txt", "b.txt"].map((name) => path.join(tempRoot, name)),
    );
    expect(files.metadata?.count).toBe(2);
    expect(files.metadata).not.toHaveProperty("matchCount");
    const counts = await tool.execute(
      { pattern: "hit", output_mode: "count" },
      ctx,
    );
    expect(counts.output?.split("\n").sort()).toEqual([
      `${path.join(tempRoot, "a.txt")}: 130`,
      `${path.join(tempRoot, "b.txt")}: 2`,
    ]);
    expect(counts.metadata).toMatchObject({ count: 2, matchCount: 262 });
    for (const output_mode of ["files", "count"]) {
      const limited = await tool.execute(
        { pattern: "hit", output_mode, limit: 1 },
        ctx,
      );
      expect(limited.metadata).toMatchObject({
        count: 1,
        scanComplete: false,
        stopReason: "match-limit",
      });
      expect(limited.output).toContain("matching-file limit");
      expect(limited.output).not.toContain("output_mode=files");
      const rows =
        limited.output
          ?.split("\n")
          .filter((line) => line.startsWith(tempRoot)) ?? [];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatch(
        output_mode === "files" ? /[ab]\.txt$/ : /(?:a\.txt: 130|b\.txt: 2)$/,
      );
    }
  });

  it("charges surrounding lines and separators to the display byte budget", async () => {
    const lines = [
      "hit",
      ...Array<string>(5).fill("界".repeat(550)),
      "outside",
    ];
    await writeFile(
      tempRoot,
      "budget.txt",
      (lines.join("\n") + "\n").repeat(30),
    );
    const result = await createGrepTool().execute(
      { pattern: "hit", after: 5 },
      createTestContext(tempRoot),
    );
    expect(result.metadata).toMatchObject({
      scanComplete: false,
      stopReason: "output-limit",
      truncated: true,
    });
    expect(Buffer.byteLength(result.output ?? "")).toBeLessThanOrEqual(
      50 * 1024,
    );
    expect(result.output).toContain("Search incomplete");
  });
});

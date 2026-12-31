import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  listSessionFiles,
  listSessionScratchManifest,
  readLinkedImage,
  readSessionFile,
  writeToolOutput,
} from "./session-storage.js";

let home: string;
let scratch: string;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "session-files-"));
  vi.stubEnv("OHBABY_HOME", home);
  scratch = path.join(home, "sessions", "root", "scratch");
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});
async function put(name: string, content: string | Buffer): Promise<void> {
  const target = path.join(scratch, name);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

describe("session scratch files", () => {
  it("lists only sorted nested regular scratch files with metadata", async () => {
    await put("z.txt", "last");
    await put("nested/a.txt", "first");
    await fs.mkdir(path.join(home, "sessions", "other", "scratch"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(home, "sessions", "other", "scratch", "secret"),
      "private",
    );
    await fs.mkdir(path.join(home, "sessions", "root", "tool-results"));
    await fs.writeFile(
      path.join(home, "sessions", "root", "tool-results", "hidden"),
      "system",
    );
    await fs.symlink(
      path.join(home, "sessions", "other", "scratch"),
      path.join(scratch, "linked-dir"),
      "junction",
    );
    await fs.symlink(
      path.join(scratch, "z.txt"),
      path.join(scratch, "linked-file"),
    );
    const files = await listSessionFiles("root");
    expect(files.map(({ path, size }) => ({ path, size }))).toEqual([
      { path: "nested/a.txt", size: 5 },
      { path: "z.txt", size: 4 },
    ]);
    expect(Number.isFinite(Date.parse(files[0].modifiedAt))).toBe(true);
  });

  it("returns an empty list without creating missing storage", async () => {
    expect(await listSessionFiles("root")).toEqual([]);
    await expect(fs.stat(path.join(home, "sessions"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readSessionFile("root", "missing.txt")).rejects.toMatchObject({
      code: "FILE_NOT_FOUND",
    });
  });

  it("keeps a non-directory tool-results file unchanged and reports unavailable output", async () => {
    await put("file", "safe");
    const root = await fs.realpath(path.dirname(scratch));
    const target = path.join(root, "tool-results");
    await fs.writeFile(target, "preserve me", { mode: 0o600 });
    const before = await fs.stat(target);
    const result = await writeToolOutput({
      environment: {
        trustedRoots: () => [{ kind: "session-storage", path: root }],
      },
      callId: "call",
      text: "new output",
    });
    expect(result.status).toBe("unavailable");
    expect(await fs.readFile(target, "utf8")).toBe("preserve me");
    expect((await fs.stat(target)).mode).toBe(before.mode);
  });

  it.each([
    "hello 中文 👋",
    "",
    "<html><script>alert(1)</script></html>",
    "<svg></svg>",
  ])("reads valid UTF-8 text %j", async (text) => {
    await put("text.svg", text);
    expect(await readSessionFile("root", "text.svg")).toEqual({
      kind: "text",
      text,
    });
  });

  it.each([
    ["png", "89504e470d0a1a0a", "image/png"],
    ["jpeg", "ffd8ffe0", "image/jpeg"],
    ["gif87", "474946383761", "image/gif"],
    ["gif89", "474946383961", "image/gif"],
    ["webp", "524946460400000057454250", "image/webp"],
  ])(
    "detects %s from bytes regardless of extension",
    async (_name, hex, contentType) => {
      const bytes = Buffer.from(hex, "hex");
      await put("image.data", bytes);
      expect(await readSessionFile("root", "image.data")).toEqual({
        kind: "image",
        contentType,
        bytes,
      });
    },
  );

  it.each([
    Buffer.from([0, 1, 2]),
    Buffer.from([0xc3, 0x28]),
    Buffer.from("BM\0bad"),
  ])("rejects unsupported or malformed UTF-8 bytes %j", async (bytes) => {
    await put("invalid.txt", bytes);
    await expect(readSessionFile("root", "invalid.txt")).rejects.toMatchObject({
      code: "UNSUPPORTED_FILE_TYPE",
    });
  });

  it("does not trust an image extension", async () => {
    await put("fake.png", "not an image");
    await expect(readSessionFile("root", "fake.png")).rejects.toMatchObject({
      code: "UNSUPPORTED_FILE_TYPE",
    });
  });

  it("requires exact image signatures without masking high bits", async () => {
    await put("fake", Buffer.from([0xc7, 0xc9, 0xc6, 0xb8, 0xb9, 0xe1]));
    await expect(readSessionFile("root", "fake")).rejects.toMatchObject({
      code: "UNSUPPORTED_FILE_TYPE",
    });
  });

  it("recognizes image signatures even when the first handle read is short", async () => {
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    await put("image", png);
    const original = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await original(...args);
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementationOnce(
        async (...readArgs: Parameters<typeof handle.read>) => {
          if (!Buffer.isBuffer(readArgs[0]))
            throw new Error("Expected buffer read");
          return read({
            buffer: readArgs[0],
            offset: 0,
            length: 3,
            position: 0,
          });
        },
      );
      return handle;
    });
    expect(await readSessionFile("root", "image")).toEqual({
      kind: "image",
      contentType: "image/png",
      bytes: png,
    });
  });

  it.each([
    ["text", 1024 * 1024],
    ["image", 10 * 1024 * 1024],
  ])(
    "accepts exactly the %s limit and rejects one more byte",
    async (kind, limit) => {
      const content = Buffer.alloc(limit, 0x61);
      if (kind === "image")
        Buffer.from("89504e470d0a1a0a", "hex").copy(content);
      await put("limit", content);
      expect((await readSessionFile("root", "limit")).kind).toBe(kind);
      await fs.appendFile(path.join(scratch, "limit"), "a");
      await expect(readSessionFile("root", "limit")).rejects.toMatchObject({
        code: "FILE_TOO_LARGE",
      });
    },
  );

  it.each([
    "",
    "../secret",
    "nested/../../secret",
    "/etc/passwd",
    "a\0b",
    "C:\\secret",
    "..\\secret",
  ])("rejects unsafe relative path %j", async (name) => {
    await put("normal", "safe");
    await expect(readSessionFile("root", name)).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
  });

  it("rejects invalid owner identifiers", async () => {
    await expect(listSessionFiles("../root")).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
    await expect(readSessionFile("../root", "file")).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
  });

  it("reads a legitimate double-dot filename prefix without allowing traversal", async () => {
    await put("..notes", "legitimate");
    expect(await readSessionFile("root", "..notes")).toEqual({
      kind: "text",
      text: "legitimate",
    });
  });

  it("rejects missing files, directories, FIFOs and parent/final symlinks", async () => {
    await put("nested/file", "safe");
    await fs.symlink(
      path.join(scratch, "nested"),
      path.join(scratch, "parent-link"),
      "junction",
    );
    await fs.symlink(
      path.join(scratch, "nested", "file"),
      path.join(scratch, "file-link"),
    );
    for (const name of ["nested", "parent-link/file", "file-link"])
      await expect(readSessionFile("root", name)).rejects.toMatchObject({
        code: "INVALID_PATH",
      });
    await expect(readSessionFile("root", "missing")).rejects.toMatchObject({
      code: "FILE_NOT_FOUND",
    });
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [path.join(scratch, "pipe")]);
      await expect(readSessionFile("root", "pipe")).rejects.toMatchObject({
        code: "INVALID_PATH",
      });
    }
  });

  it.each(["sessions", "owner", "scratch"])(
    "rejects redirected %s subtrees",
    async (level) => {
      await put("file", "safe");
      const target =
        level === "sessions"
          ? path.join(home, "sessions")
          : level === "owner"
            ? path.dirname(scratch)
            : scratch;
      const moved = path.join(home, "redirected");
      await fs.rename(target, moved);
      await fs.symlink(moved, target, "junction");
      await expect(listSessionFiles("root")).rejects.toMatchObject({
        code: "INVALID_PATH",
      });
      await expect(readSessionFile("root", "file")).rejects.toMatchObject({
        code: "INVALID_PATH",
      });
    },
  );

  it("allows a canonical home alias without allowing redirected session components", async () => {
    await put("file", "safe");
    const alias = `${home}-alias`;
    await fs.symlink(home, alias, "junction");
    vi.stubEnv("OHBABY_HOME", alias);
    try {
      expect(await readSessionFile("root", "file")).toEqual({
        kind: "text",
        text: "safe",
      });
    } finally {
      await fs.rm(alias, { force: true });
    }
  });

  it("does not hide unexpected listing failures as empty success", async () => {
    await put("file", "safe");
    vi.spyOn(fs, "readdir").mockRejectedValueOnce(
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    );
    await expect(listSessionFiles("root")).rejects.toMatchObject({
      code: "EACCES",
    });
  });

  it("rejects a parent swapped between validation and open even if restored before delivery", async () => {
    await put("nested/file", "safe");
    const outside = path.join(home, "outside");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "file"), "secret");
    const original = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const nested = path.join(scratch, "nested");
      await fs.rename(nested, `${nested}-saved`);
      await fs.symlink(outside, nested, "junction");
      const handle = await original(...args);
      await fs.unlink(nested);
      await fs.rename(`${nested}-saved`, nested);
      return handle;
    });
    await expect(readSessionFile("root", "nested/file")).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
  });

  it("rejects file replacement during a read and closes the handle", async () => {
    await put("file", "safe");
    const original = fs.open.bind(fs);
    let closed = false;
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await original(...args);
      const read = handle.read.bind(handle);
      const close = handle.close.bind(handle);
      vi.spyOn(handle, "read").mockImplementationOnce(
        async (...readArgs: Parameters<typeof handle.read>) => {
          await fs.rename(
            path.join(scratch, "file"),
            path.join(scratch, "saved"),
          );
          await fs.writeFile(path.join(scratch, "file"), "replacement");
          return read(...readArgs);
        },
      );
      vi.spyOn(handle, "close").mockImplementation(async () => {
        closed = true;
        await close();
      });
      return handle;
    });
    await expect(readSessionFile("root", "file")).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
    expect(closed).toBe(true);
  });

  it("closes the file handle and preserves an unexpected read error", async () => {
    await put("file", "safe");
    const original = fs.open.bind(fs);
    let closed = false;
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await original(...args);
      const close = handle.close.bind(handle);
      vi.spyOn(handle, "read").mockRejectedValueOnce(
        Object.assign(new Error("disk read failed"), { code: "EIO" }),
      );
      vi.spyOn(handle, "close").mockImplementation(async () => {
        closed = true;
        await close();
      });
      return handle;
    });
    await expect(readSessionFile("root", "file")).rejects.toMatchObject({
      code: "EIO",
    });
    expect(closed).toBe(true);
  });

  it("bounds an actual read when the file grows after fstat", async () => {
    await put("growing", "small");
    const original = fs.open.bind(fs);
    let largestRead = 0;
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await original(...args);
      const read = handle.read.bind(handle);
      let grown = false;
      vi.spyOn(handle, "read").mockImplementation(
        async (...readArgs: Parameters<typeof handle.read>) => {
          if (!grown) {
            grown = true;
            await fs.writeFile(
              path.join(scratch, "growing"),
              Buffer.alloc(2 * 1024 * 1024, 0x61),
            );
          }
          const result = await read(...readArgs);
          if (Buffer.isBuffer(readArgs[0]))
            largestRead = Math.max(largestRead, readArgs[0].length);
          return result;
        },
      );
      return handle;
    });
    await expect(readSessionFile("root", "growing")).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
    });
    expect(largestRead).toBeGreaterThan(0);
    expect(largestRead).toBeLessThanOrEqual(1024 * 1024 + 1);
  });
});

describe("bounded scratch manifest", () => {
  const scan = (
    options: Omit<
      Parameters<typeof listSessionScratchManifest>[0],
      "ownerSessionId"
    > = {},
  ): ReturnType<typeof listSessionScratchManifest> =>
    listSessionScratchManifest({ ownerSessionId: "root", ...options });

  it("samples a 10,001-file directory within a shared 128-entry budget, including priority probes", async () => {
    await put("keep.md", "priority");
    for (let batch = 0; batch < 100; batch++) {
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          fs.writeFile(
            path.join(scratch, `file-${String(batch)}-${String(i)}`),
            "",
          ),
        ),
      );
    }
    const times: number[] = [];
    const readdir = vi.spyOn(fs, "readdir");
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      const result = await scan({
        scratchIsWorkingDirectory: false,
        priorityRelativePaths: ["missing", "keep.md"],
      });
      times.push(performance.now() - start);
      expect(result.entries[0].path).toBe("keep.md");
      expect(result.entries.length).toBeLessThanOrEqual(20);
      expect(result.scannedCount).toBeLessThanOrEqual(128);
      expect(result).toMatchObject({
        truncated: true,
        partialFailure: false,
        aborted: false,
      });
    }
    expect(readdir).not.toHaveBeenCalled();
    const p95 = times.sort((a, b) => a - b)[18];
    expect(Number.isFinite(p95)).toBe(true);
    expect(p95).toBeLessThanOrEqual(50);
  }, 30000);
  it("restricts unknown, aliased and unbound cwd to handoffs and explicit paths, skipping ancestor and leaf symlinks", async () => {
    await put("source.ts", "private");
    await put("docs/note.md", "note");
    await put("handoffs/child/note.md", "handoff");
    const alias = path.join(home, "work-alias");
    await fs.symlink(scratch, alias, "junction");
    await fs.symlink(
      path.join(scratch, "docs"),
      path.join(scratch, "handoffs", "link"),
      "junction",
    );
    await fs.symlink(
      path.join(scratch, "source.ts"),
      path.join(scratch, "handoffs", "leaf"),
    );
    const opendir = vi.spyOn(fs, "opendir");
    for (const options of [
      { scratchIsWorkingDirectory: true, cwd: home },
      { cwd: alias },
      {},
    ]) {
      const result = await scan({
        ...options,
        priorityRelativePaths: [
          "docs/note.md",
          "handoffs/link/note.md",
          "../source.ts",
        ],
      });
      expect(result.entries.map((e) => e.path)).toEqual([
        "docs/note.md",
        "handoffs/child/note.md",
      ]);
    }
    const root = await fs.realpath(scratch);
    expect(opendir.mock.calls.some(([dir]) => dir === root)).toBe(false);
    expect((await scan({ cwd: home })).entries.map((e) => e.path)).toContain(
      "source.ts",
    );
  });
  it.each(["abort", "timeout"])(
    "stops deep default cwd identity checks at the first %s",
    async (mode) => {
      const deepHome = path.join(home, ...Array<string>(40).fill("d"));
      vi.stubEnv("OHBABY_HOME", deepHome);
      const root = path.join(deepHome, "sessions", "root", "scratch");
      await fs.mkdir(root, { recursive: true });
      const cwd = path.join(home, "cwd-alias");
      await fs.symlink(root, cwd, "junction");
      const ctrl = new AbortController();
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const stop = (): void => {
        if (mode === "abort") ctrl.abort();
        else now = 50;
      };
      // Darwin walks the volume's ancestors. Other platforms only need realpath.
      const ancestor = path.dirname(path.dirname(await fs.realpath(root)));
      const stat = fs.stat;
      const realpath = fs.realpath;
      const afterStop: string[] = [];
      vi.spyOn(fs, "stat").mockImplementation((target) => {
        if (ctrl.signal.aborted || now >= 50) afterStop.push(String(target));
        if (target === ancestor) stop();
        return stat(target);
      });
      vi.spyOn(fs, "realpath").mockImplementation((target) => {
        if (ctrl.signal.aborted || now >= 50) afterStop.push(String(target));
        if (process.platform !== "darwin" && target === cwd) stop();
        return realpath(target);
      });
      const result = await scan({ cwd, signal: ctrl.signal });
      expect(result).toMatchObject({
        aborted: mode === "abort",
        truncated: mode === "timeout",
        partialFailure: false,
        scannedCount: 0,
      });
      expect(afterStop).toEqual([]);
    },
  );
  it("completes an empty sample when its last entry exactly fills the visit budget", async () => {
    const handoffs = path.join(scratch, "handoffs");
    await fs.mkdir(handoffs, { recursive: true });
    const names = Array.from({ length: 127 }, (_, i) => String(i));
    await Promise.all(
      names.map((name) =>
        fs.symlink(scratch, path.join(handoffs, name), "junction"),
      ),
    );
    expect(await scan()).toMatchObject({
      entries: [],
      scannedCount: 128,
      partialFailure: false,
      truncated: false,
    });
    await fs.symlink(scratch, path.join(handoffs, "extra"), "junction");
    expect(await scan()).toMatchObject({ scannedCount: 128, truncated: true });
  });
  it("keeps an empty handoffs probe complete when its final lookup reaches the deadline", async () => {
    await fs.mkdir(scratch, { recursive: true });
    const handoffs = path.join(await fs.realpath(scratch), "handoffs");
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const lstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation((target) => {
      if (target === handoffs) now = 50;
      return lstat(target);
    });
    expect(await scan()).toMatchObject({
      entries: [],
      scannedCount: 1,
      partialFailure: false,
      truncated: false,
    });
    expect(now).toBe(50);
  });
  it("marks depth, deadline and shared visit cuts, and sorts sampled files by modification time", async () => {
    await put("a/b/c/d/deep", "no");
    await put("old", "old");
    await fs.utimes(path.join(scratch, "old"), 1, 1);
    await put("new", "new");
    const result = await scan({ scratchIsWorkingDirectory: false });
    expect(result.truncated).toBe(true);
    expect(result.entries.map((e) => e.path)).toEqual(["new", "old"]);
    expect(await scan({ timeoutMs: 0 })).toMatchObject({
      scannedCount: 0,
      truncated: true,
    });
    const budget = await scan({
      priorityRelativePaths: ["a/b/c/d", "missing", "new"],
      maxVisited: 2,
    });
    expect(budget).toMatchObject({
      entries: [],
      scannedCount: 2,
      truncated: true,
    });
  });
  it("distinguishes missing scratch, a failed directory read, and cancellation during iteration; closes the directory", async () => {
    expect(await scan()).toMatchObject({
      entries: [],
      truncated: false,
      partialFailure: false,
      aborted: false,
    });
    await put("handoffs/file", "x");
    vi.spyOn(fs, "opendir").mockRejectedValueOnce(new Error("read failed"));
    expect(await scan()).toMatchObject({
      entries: [],
      partialFailure: true,
      aborted: false,
    });
    vi.restoreAllMocks();
    const ctrl = new AbortController();
    const dir = await fs.opendir(path.join(scratch, "handoffs"));
    const closed = vi.spyOn(dir, "close");
    vi.spyOn(fs, "opendir").mockImplementationOnce(() => {
      ctrl.abort();
      return Promise.resolve(dir);
    });
    expect(await scan({ signal: ctrl.signal })).toMatchObject({
      aborted: true,
    });
    expect(closed).toHaveBeenCalledOnce();
  });
});

describe("images linked from an answer", () => {
  const png = Buffer.from("89504e470d0a1a0a00", "hex");
  let workspace: string;
  beforeEach(async () => {
    workspace = path.join(home, "workspace");
    await fs.mkdir(workspace);
    await put("图 1.png", png);
    await fs.writeFile(path.join(workspace, "w.png"), png);
    await fs.writeFile(path.join(home, "outside.png"), png);
  });

  it("reads the session's own files and its workspace", async () => {
    const image = { mimeType: "image/png", bytes: png };
    const own = encodeURI(path.join(scratch, "图 1.png"));
    expect(await readLinkedImage(own, "root", [])).toEqual(image);
    expect(await readLinkedImage("图%201.png", "root", [])).toEqual(image);
    expect(await readLinkedImage("./w.png", "root", [workspace])).toEqual(
      image,
    );
  });

  it("refuses files outside, links to them and anything not an image", async () => {
    await fs.symlink(
      path.join(home, "outside.png"),
      path.join(workspace, "link.png"),
    );
    await fs.writeFile(path.join(workspace, "secret.png"), "API_KEY=1");
    await fs.mkdir(path.join(workspace, "dir.png"));
    for (const href of [
      path.join(home, "outside.png"),
      "../outside.png",
      "link.png",
      "secret.png",
      "dir.png",
      "gone.png",
      "https://example.com/w.png",
      `file://${path.join(workspace, "w.png")}`,
      "//host/w.png",
      "%E0%A4%A",
    ])
      await expect(
        readLinkedImage(href, "root", [workspace]),
        href,
      ).rejects.toThrow();
    // Another session's files are outside too, and so is an unlisted workspace.
    await expect(
      readLinkedImage(path.join(scratch, "图 1.png"), "other", []),
    ).rejects.toThrow();
    await expect(
      readLinkedImage(path.join(workspace, "w.png"), "root", []),
    ).rejects.toThrow();
  });
});

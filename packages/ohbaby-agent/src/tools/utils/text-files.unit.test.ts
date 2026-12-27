import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteFileIfUnchanged,
  filePathKind,
  hashFile,
  readBackupBytes,
  readBoundedFile,
  readWriteTarget,
  writeTextFileAtomic,
} from "./text-files.js";

const readers = [
  {
    name: "Edit bounded reader",
    read: (target: string, signal: AbortSignal): Promise<unknown> =>
      readBoundedFile(target, 1024, "test", signal),
  },
  {
    name: "Write target reader",
    read: (target: string, signal: AbortSignal): Promise<unknown> =>
      readWriteTarget(target, 0, signal),
  },
];

describe("mutation regular-file readers", () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "mutation-regular-file-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each(["parent", "file"])(
    "never publishes or cleans up a substitute after a %s swap",
    async (swap) => {
      const dir = path.join(root, "dir");
      await fs.mkdir(dir);
      let replacement = "";
      const write = writeTextFileAtomic(
        path.join(dir, "new"),
        "original",
        undefined,
        undefined,
        undefined,
        async () => {
          const [name] = await fs.readdir(dir);
          replacement = path.join(dir, name);
          if (swap === "parent") {
            await fs.rename(dir, path.join(root, "moved"));
            await fs.mkdir(dir);
          } else await fs.rename(replacement, path.join(root, "moved"));
          await fs.writeFile(replacement, "substitute", { flag: "wx" });
          if (swap === "parent") throw new Error("parent changed");
        },
      );
      await expect(write).rejects.toThrow(/cleanup is unconfirmed/u);
      expect(await fs.readFile(replacement, "utf8")).toBe("substitute");
      await expect(fs.stat(path.join(dir, "new"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("hashes raw bytes with a reusable buffer and checks the version for reads and deletes", async () => {
    const file = path.join(root, "target");
    const content = Buffer.alloc(154321, 0xff);
    const buffer = Buffer.alloc(64 * 1024);
    expect(await filePathKind(file)).toBe("absent");
    expect(await filePathKind(root)).toBe("other");
    const written = await writeTextFileAtomic(
      file,
      content,
      undefined,
      undefined,
      0o7751,
    );
    expect(await filePathKind(file)).toBe("file");
    expect(written.sizeBytes).toBe(content.length);
    if (process.platform !== "win32")
      expect((await fs.stat(file)).mode & 0o7777).toBe(0o751);
    const result = await hashFile(file, buffer);
    expect(result.version).toEqual(written.version);
    expect(result.hash).toBe(
      createHash("sha256").update(content).digest("hex"),
    );
    expect(await readBackupBytes(file, result.version)).toEqual(content);
    await fs.writeFile(file, "");
    await expect(readBackupBytes(file, result.version)).rejects.toThrow(
      /changed/u,
    );
    await expect(deleteFileIfUnchanged(file, result.version)).rejects.toThrow(
      /changed/u,
    );
    const empty = await hashFile(file, buffer);
    expect(empty.hash).toBe(createHash("sha256").digest("hex"));
    await deleteFileIfUnchanged(file, empty.version);
    expect(await filePathKind(file)).toBe("absent");
  });

  it.skipIf(process.platform === "win32")(
    "does not follow a link for path inspection or deletion",
    async () => {
      const target = path.join(root, "target");
      const link = path.join(root, "link");
      await fs.writeFile(target, "keep");
      const { version } = await hashFile(target);
      await fs.symlink(target, link);
      expect(await filePathKind(link)).toBe("other");
      await expect(hashFile(link)).rejects.toThrow();
      await expect(deleteFileIfUnchanged(link, version)).rejects.toThrow();
      expect(await fs.readFile(link, "utf8")).toBe("keep");
    },
  );

  for (const reader of readers) {
    it.skipIf(process.platform === "win32").each(["existing", "replacement"])(
      `${reader.name} rejects FIFO %s without waiting for a writer`,
      async (kind) => {
        const target = path.join(root, "target");
        const fifo =
          kind === "existing" ? target : path.join(root, "replacement");
        await promisify(execFile)("mkfifo", [fifo]);
        const originalOpen = fs.open.bind(fs);
        if (kind === "replacement") {
          await fs.writeFile(target, "original");
          vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
            await fs.rename(fifo, target);
            return originalOpen(...args);
          });
        }
        const controller = new AbortController();
        const operation = reader.read(target, controller.signal).then(
          () => ({ kind: "success", message: "" }),
          (error: unknown) => ({
            kind: "error",
            message: error instanceof Error ? error.message : String(error),
          }),
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        const outcome = await Promise.race([
          operation,
          new Promise<{ kind: string; message: string }>((resolve) => {
            timer = setTimeout(() => {
              controller.abort();
              resolve({ kind: "timeout", message: "blocked on FIFO" });
            }, 150);
          }),
        ]);
        clearTimeout(timer);
        // Rescue the intentionally failing RED run without leaving blocked opens.
        if (outcome.kind === "timeout") {
          const rescue = await originalOpen(
            target,
            constants.O_RDWR | constants.O_NONBLOCK,
          );
          try {
            await operation;
          } finally {
            await rescue.close();
          }
        }
        expect(outcome.kind, outcome.message).toBe("error");
        expect(outcome.message).toMatch(/not a file/iu);
        expect((await fs.stat(target)).isFIFO()).toBe(true);
      },
    );

    it(`${reader.name} closes its handle if cancelled during open`, async () => {
      const target = path.join(root, "target");
      await fs.writeFile(target, "original");
      const controller = new AbortController();
      const originalOpen = fs.open.bind(fs);
      let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
      vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
        handle = await originalOpen(...args);
        controller.abort();
        return handle;
      });
      await expect(reader.read(target, controller.signal)).rejects.toThrow();
      await expect(handle?.stat()).rejects.toMatchObject({ code: "EBADF" });
      expect(await fs.readFile(target, "utf8")).toBe("original");
    });
  }
});

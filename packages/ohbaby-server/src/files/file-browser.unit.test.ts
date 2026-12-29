import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  FILE_DOWNLOAD_MAX_BYTES,
  FILE_IMAGE_PREVIEW_MAX_BYTES,
  FILE_LIST_MAX_ENTRIES,
  FILE_TEXT_PREVIEW_MAX_BYTES,
} from "ohbaby-sdk";
import {
  compareEntries,
  listDirectory,
  openDownload,
  readPreview,
} from "./file-browser.js";
import {
  parseRelativePath,
  resolveDirectory,
  resolveScratchRoot,
  resolveWorkspaceRoot,
  type ResolvedRoot,
} from "./path-guard.js";

let root: ResolvedRoot;
beforeEach(async () => {
  root = await resolveWorkspaceRoot(
    await fs.mkdtemp(path.join(tmpdir(), "ohbaby-browser-")),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root.path, { recursive: true, force: true });
});

it("lists one level, retaining the first 2,000 naturally sorted entries with directories first", async () => {
  // If this times out, the loop must not follow `root` into the next test.
  const testRoot = root;
  await fs.mkdir(path.join(testRoot.path, "z-folder"));
  for (let i = FILE_LIST_MAX_ENTRIES; i > 0; --i) {
    await fs.writeFile(path.join(testRoot.path, "report" + String(i)), "");
  }
  const result = await listDirectory(testRoot, "");
  expect(result.truncated).toBe(true);
  expect(result.entries).toHaveLength(FILE_LIST_MAX_ENTRIES);
  expect(result.entries.slice(0, 3).map(({ name }) => name)).toEqual([
    "z-folder",
    "report1",
    "report2",
  ]);
  expect(result.entries.at(-1)?.name).toBe(
    "report" + String(FILE_LIST_MAX_ENTRIES - 1),
  );
  expect(
    compareEntries(
      { name: "A", directory: false },
      { name: "a", directory: false },
    ),
  ).toBeLessThan(0);
}, 60_000); // Writing 2,000 files can take over 20 seconds on Windows CI.

it("round trips nested names with literal percent escapes and leading dots", async () => {
  const dir = "..notes";
  const name = "progress%2F100%.txt";
  await fs.mkdir(path.join(root.path, dir));
  await fs.writeFile(path.join(root.path, dir, name), "进度 100%");
  const relative = parseRelativePath(dir + "/" + name, false);
  expect(await listDirectory(root, dir)).toMatchObject({
    truncated: false,
    entries: [{ name, path: relative, kind: "file" }],
  });
  expect(await readPreview(root, relative)).toMatchObject({
    kind: "text",
    text: "进度 100%",
  });
});

it("leaves a fresh session untouched and locates its scratch after first use", async () => {
  vi.stubEnv("OHBABY_HOME", root.path);
  expect(await resolveScratchRoot("chat-a")).toBeUndefined();
  expect(await fs.readdir(root.path)).toEqual([]);
  const scratch = path.join(root.path, "sessions", "chat-a", "scratch");
  await fs.mkdir(path.join(scratch, "reports"), { recursive: true });
  await fs.writeFile(path.join(scratch, "reports", "result.csv"), "total\n3");
  const session = await resolveScratchRoot("chat-a");
  if (!session) throw new Error("Session scratch was not found");
  expect(session).toMatchObject({
    kind: "session",
    followLinks: false,
    path: scratch,
  });
  expect(await readPreview(session, "reports/result.csv")).toMatchObject({
    kind: "text",
    text: "total\n3",
  });
});

it("renders HTML and SVG as text and classifies binary and raster files by bytes", async () => {
  for (const [name, source] of [
    ["figure.svg", "<svg/>"],
    ["page.html", "<title>example</title>"],
  ]) {
    await fs.writeFile(path.join(root.path, name), source);
    expect(await readPreview(root, name)).toMatchObject({
      kind: "text",
      text: source,
    });
  }
  for (const bytes of [Buffer.from([116, 0, 120]), Buffer.from([0xff, 0xfe])]) {
    await fs.writeFile(path.join(root.path, "data.png"), bytes);
    expect(await readPreview(root, "data.png")).toMatchObject({
      kind: "binary",
    });
  }
  const images = [
    ["image/png", Buffer.from("89504e470d0a1a0a", "hex")],
    ["image/gif", Buffer.from("GIF89a")],
    ["image/jpeg", Buffer.from([0xff, 0xd8, 0xff])],
    ["image/webp", Buffer.from("RIFF0000WEBP")],
  ] as const;
  for (const [mimeType, bytes] of images) {
    await fs.writeFile(path.join(root.path, "figure.dat"), bytes);
    const result = await readPreview(root, "figure.dat");
    expect(result).toMatchObject({
      kind: "image",
      mimeType,
      size: bytes.length,
    });
    if (result.kind !== "image") throw new Error("Expected image preview");
    expect(Buffer.from(result.bytes)).toEqual(bytes);
  }
});

it("applies the text, image and download limits independently", async () => {
  const name = "asset";
  const file = path.join(root.path, name);
  await fs.writeFile(file, Buffer.alloc(FILE_TEXT_PREVIEW_MAX_BYTES, 0x61));
  const text = await readPreview(root, name);
  expect(text.kind).toBe("text");
  expect(text.size).toBe(FILE_TEXT_PREVIEW_MAX_BYTES);
  await fs.appendFile(file, "b");
  expect((await readPreview(root, name)).kind).toBe("too-large");
  await fs.writeFile(file, Buffer.from("GIF87a"));
  await fs.truncate(file, FILE_IMAGE_PREVIEW_MAX_BYTES);
  expect((await readPreview(root, name)).kind).toBe("image");
  await fs.truncate(file, FILE_IMAGE_PREVIEW_MAX_BYTES + 1);
  expect((await readPreview(root, name)).kind).toBe("too-large");
  await fs.truncate(file, FILE_DOWNLOAD_MAX_BYTES);
  const download = await openDownload(root, name, () => undefined);
  expect(download.size).toBe(FILE_DOWNLOAD_MAX_BYTES);
  await download.stream.cancel();
  await fs.truncate(file, FILE_DOWNLOAD_MAX_BYTES + 1);
  await expect(openDownload(root, name, () => undefined)).rejects.toMatchObject(
    {
      status: 413,
      code: "DOWNLOAD_TOO_LARGE",
    },
  );
});

it("sizes a tiny preview from the file and detects growth beyond the preview limit", async () => {
  const name = "small";
  const file = path.join(root.path, name);
  await fs.writeFile(file, "ok");
  const handle = await fs.open(file);
  const reads = vi.spyOn(handle, "read");
  const open = vi.spyOn(fs, "open").mockResolvedValueOnce(handle);
  expect(await readPreview(root, name)).toMatchObject({
    kind: "text",
    text: "ok",
  });
  for (const [buffer] of reads.mock.calls) {
    if (!ArrayBuffer.isView(buffer))
      throw new Error("Expected a bounded read buffer");
    expect(buffer.byteLength).toBeLessThan(1024);
  }

  const growing = await fs.open(file);
  const initial = await growing.stat();
  await fs.truncate(file, FILE_TEXT_PREVIEW_MAX_BYTES + 20);
  // Model a writer appending just after the initial fstat of the opened handle.
  vi.spyOn(growing, "stat").mockResolvedValueOnce(initial);
  open.mockResolvedValueOnce(growing);
  expect(await readPreview(root, name)).toMatchObject({
    kind: "too-large",
    size: FILE_TEXT_PREVIEW_MAX_BYTES + 20,
  });
});

it("sends the opened length, closes on its last byte and releases cancelled or empty files", async () => {
  const opened = vi.spyOn(fs, "open");
  const name = "report";
  const file = path.join(root.path, name);
  await fs.writeFile(file, "one");
  const handle = await fs.open(file);
  opened.mockResolvedValueOnce(handle);
  const download = await openDownload(root, name, () => undefined);
  await fs.appendFile(file, "-two");
  const reader = download.stream.getReader();
  expect(Buffer.from((await reader.read()).value ?? []).toString()).toBe("one");
  await vi.waitFor(() => {
    expect(handle.fd).toBe(-1);
  });
  expect((await reader.read()).done).toBe(true);

  const cancelledHandle = await fs.open(file);
  opened.mockResolvedValueOnce(cancelledHandle);
  const cancelled = await openDownload(root, name, () => undefined);
  await cancelled.stream.cancel();
  expect(cancelledHandle.fd).toBe(-1);
  await fs.truncate(file, 0);
  const emptyHandle = await fs.open(file);
  opened.mockResolvedValueOnce(emptyHandle);
  const empty = await openDownload(root, name, () => undefined);
  await vi.waitFor(() => {
    expect(emptyHandle.fd).toBe(-1);
  });
  expect((await empty.stream.getReader().read()).done).toBe(true);
});

it("checks scope when the consumer asks for bytes and reports an unexpected EOF", async () => {
  const name = "pending.txt";
  const file = path.join(root.path, name);
  await fs.writeFile(file, "pending");
  let valid = true;
  const pending = await openDownload(root, name, () => {
    if (!valid) throw new Error("scope changed");
  });
  await fs.stat(file);
  valid = false;
  await expect(pending.stream.getReader().read()).rejects.toThrow(
    "scope changed",
  );

  const handle = await fs.open(file);
  const reads = vi.spyOn(handle, "read");
  vi.spyOn(fs, "open").mockResolvedValueOnce(handle);
  const revokedDuringRead = await openDownload(root, name, () => {
    if (reads.mock.calls.length > 0)
      throw new Error("scope changed during read");
  });
  await expect(revokedDuringRead.stream.getReader().read()).rejects.toThrow(
    "scope changed during read",
  );

  const shrinking = await openDownload(root, name, () => undefined);
  await fs.truncate(file, 0);
  await expect(shrinking.stream.getReader().read()).rejects.toThrow(
    "ended before its opened size",
  );
});

it("preserves the download rejection if cleanup also reports an error", async () => {
  const file = path.join(root.path, "large");
  await fs.writeFile(file, "");
  await fs.truncate(file, FILE_DOWNLOAD_MAX_BYTES + 1);
  const handle = await fs.open(file);
  const close = handle.close.bind(handle);
  vi.spyOn(handle, "close").mockImplementationOnce(async () => {
    await close();
    throw new Error("close failed");
  });
  vi.spyOn(fs, "open").mockResolvedValueOnce(handle);
  await expect(
    openDownload(root, "large", () => undefined),
  ).rejects.toMatchObject({
    status: 413,
    code: "DOWNLOAD_TOO_LARGE",
  });
});

it("closes an unconsumed download when its request aborts", async () => {
  const file = path.join(root.path, "idle");
  await fs.writeFile(file, "three");
  const handle = await fs.open(file);
  vi.spyOn(fs, "open").mockResolvedValueOnce(handle);
  const request = new AbortController();
  const download = await openDownload(
    root,
    "idle",
    () => undefined,
    request.signal,
  );
  request.abort();
  await vi.waitFor(() => {
    expect(handle.fd).toBe(-1);
  });
  await expect(download.stream.getReader().read()).rejects.toMatchObject({
    name: "AbortError",
  });
});

it("uses the volume's spelling for scratch paths and watch targets", async () => {
  vi.stubEnv("OHBABY_HOME", root.path);
  const actual = path.join(root.path, "sessions", "chat", "scratch", "Reports");
  await fs.mkdir(actual, { recursive: true });
  await fs.writeFile(path.join(actual, "result.csv"), "result");
  const scratch = await resolveScratchRoot("chat");
  if (!scratch) throw new Error("Missing scratch directory");
  const alias = path.join(path.dirname(actual), "REPORTS");
  if (
    await fs.stat(alias).then(
      () => true,
      () => false,
    )
  ) {
    expect((await resolveDirectory(scratch, "REPORTS")).physical).toBe(actual);
    expect(await readPreview(scratch, "REPORTS/RESULT.csv")).toMatchObject({
      text: "result",
    });
  } else {
    await expect(resolveDirectory(scratch, "REPORTS")).rejects.toMatchObject({
      code: "FILE_NOT_FOUND",
    });
  }
});

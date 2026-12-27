import { describe, expect, it, vi } from "vitest";
import { MAX_READ_OUTPUT_BYTES } from "../../tools/utils/read-file-page.js";
import { BinaryTextFileError } from "../../tools/utils/text-files.js";
import type { FileVersion } from "../types.js";
import { ExecError, type ExecClient } from "./client.js";
import { remoteSearch } from "./search.js";
import { remoteFiles } from "./files.js";

const filePath = "/srv/project/file.txt";
const binding = { root: "/srv/project", fsId: "ssh:pi" };
const input = {
  filePath,
  offset: 1,
  limit: 2,
  signal: new AbortController().signal,
};
const version = (size: number): FileVersion => [
  "1",
  "42",
  String(size),
  "2200000",
  "3000000",
];

class Fixture {
  readonly request = vi.fn<ExecClient["request"]>();
  readonly client = {
    info: { platform: "linux", home: "/home/pi", caseSensitive: true } as const,
    request: this.request,
    protocolError(message: string): never {
      throw new ExecError("PROTOCOL_ERROR", message);
    },
  };
  readonly files = remoteFiles(this.client, binding);

  reply(text: string, start = 0, end?: number, extra = {}): void {
    const file = Buffer.from(text);
    const slice = file.subarray(start, end);
    this.request.mockImplementationOnce((_op, _args, options) => {
      if (slice.length)
        options?.onEvent?.("fileChunk", {
          offset: start,
          base64: slice.toString("base64"),
        });
      return Promise.resolve({
        version: version(file.length),
        startByte: start,
        sizeBytes: slice.length,
        eof: start + slice.length === file.length,
        ...extra,
      });
    });
  }
}

it("binds paths to each caller and uses the target's path rules", async () => {
  const f = new Fixture();
  const other = remoteFiles(f.client, { ...binding, root: "/srv/other" });
  f.request.mockResolvedValue({ path: "/srv/project/target" });
  expect(await f.files.realpath(filePath)).toBe("/srv/project/target");
  await other.targetPath("/srv/other/missing");
  await f.files.resourcePath(filePath);
  await f.files.mkdir("/srv/project/sub", { recursive: true });
  expect(
    f.request.mock.calls.map(([op, args]) => [
      op,
      args.root,
      args.mode,
      args.recursive,
    ]),
  ).toEqual([
    ["fs.path", binding.root, "realpath", undefined],
    ["fs.path", "/srv/other", "targetPath", undefined],
    ["fs.path", binding.root, "resourcePath", undefined],
    ["fs.mkdir", binding.root, undefined, true],
  ]);
  expect(f.files.id).toBe(binding.fsId);
  expect(f.files.paths).toEqual({
    platform: "posix",
    home: "/home/pi",
    caseSensitive: true,
  });
  await expect(f.files.stat("relative")).rejects.toMatchObject({
    code: "EINVAL",
  });
  expect(() => remoteFiles(f.client, { ...binding, fsId: "local" })).toThrow();
  expect(f.request).toHaveBeenCalledTimes(4);
});

it("keeps Node error codes, file versions, and directory entries across batches", async () => {
  const f = new Fixture();
  f.request.mockRejectedValueOnce(
    new ExecError("ENOENT", "missing", true, false, filePath, "stat"),
  );
  await expect(f.files.stat(filePath)).rejects.toMatchObject({
    code: "ENOENT",
    path: filePath,
    syscall: "stat",
  });
  f.request.mockResolvedValueOnce({ kind: "symlink", version: version(3) });
  const info = await f.files.stat(filePath, { noFollow: true });
  expect(f.request.mock.calls[1][1]).toMatchObject({ noFollow: true });
  expect(info).toMatchObject({
    dev: 1,
    ino: 42,
    size: 3,
    mtimeMs: 2.2,
    version: version(3),
  });
  expect(info.isSymbolicLink()).toBe(true);
  f.request.mockImplementationOnce((_op, _params, options) => {
    for (const kind of ["directory", "file"])
      options?.onEvent?.("entries", { entries: [{ kind, name: kind }] });
    return Promise.resolve({ count: 2 });
  });
  const [dir, file] = await f.files.readdir(binding.root);
  expect(dir.isDirectory()).toBe(true);
  expect(file.isFile()).toBe(true);
});

it("resumes CRLF pages only on the same target, canonical key and version", async () => {
  const f = new Fixture();
  const text = "\uFEFFalpha\r\nbeta\r\ngamma";
  const offset = Buffer.byteLength("\uFEFFalpha\r\nbeta\r\n");
  f.reply(text, 0, offset);
  const first = await f.files.readPage(input);
  expect(first.output).toContain("1: alpha\n2: beta\n");
  expect(first.metadata).toMatchObject({
    nextOffset: 3,
    lineEnding: "CRLF",
    hasMore: true,
  });
  const resume = { ...input, cursor: first.metadata.nextCursor as string };
  const other = remoteFiles(f.client, { ...binding, fsId: "ssh:desktop" });
  await expect(other.readPage(resume)).rejects.toThrow(/Invalid Read cursor/u);
  await expect(
    f.files.readPage({ ...resume, filePath: "/srv/project/other" }),
  ).rejects.toThrow(/Invalid Read cursor/u);
  await expect(
    f.files.readPage({ ...resume, cursor: resume.cursor + "=" }),
  ).rejects.toThrow(/Invalid Read cursor/u);
  expect(f.request).toHaveBeenCalledOnce();
  f.reply(text, offset);
  const next = await remoteFiles(f.client, binding).readPage(resume);
  expect(f.request.mock.calls[1][1]).toMatchObject({
    offset,
    partial: false,
    expected: first.version,
  });
  expect(next.output).toBe("3: gamma");
  expect(next.metadata).toMatchObject({ lineCount: 3, hasMore: false });
  f.reply(text + "!", offset);
  await expect(f.files.readPage(resume)).rejects.toMatchObject({
    code: "VERSION_CONFLICT",
  });
});

it("charges line labels against the byte budget without splitting UTF-8 or skipping bytes", async () => {
  const f = new Fixture();
  const long = "🧪".repeat(15_000);
  const text = long + "\r\n尾";
  f.reply(text, 0, MAX_READ_OUTPUT_BYTES);
  const first = await f.files.readPage(input);
  const shown = first.output.split("\n")[0].slice(3);
  const offset = Buffer.byteLength(shown);
  expect(Buffer.byteLength(first.output)).toBeLessThanOrEqual(
    MAX_READ_OUTPUT_BYTES,
  );
  expect(first.metadata.nextOffset).toBe(1);
  f.reply(text, offset);
  const rest = await f.files.readPage({
    ...input,
    cursor: first.metadata.nextCursor as string,
  });
  expect(f.request.mock.calls[1][1]).toMatchObject({ offset, partial: true });
  expect(rest.output).toBe(`1 [continued]: ${long.slice(shown.length)}\n2: 尾`);
  expect(rest.metadata).toMatchObject({ shownLineCount: 2, lineCount: 2 });
});

it("records empty and BOM-only files but not a skipped range beyond EOF", async () => {
  const f = new Fixture();
  for (const text of ["", "\uFEFF"]) {
    f.reply(text);
    const page = await f.files.readPage(input);
    expect(page.output).toBe("");
    expect(page.version).toEqual(version(Buffer.byteLength(text)));
    expect(page.metadata.lineCount).toBe(0);
  }
  f.reply("hi", 2, 2, { lineCount: 1 });
  const page = await f.files.readPage({ ...input, offset: 10 });
  expect(page.version).toBeUndefined();
  expect(page.metadata.lineCount).toBe(1);
});

it("checks size, identity and completeness before delivering a bounded read", async () => {
  const f = new Fixture();
  const request = {
    filePath,
    limit: 3,
    label: "Edit original",
    noFollow: true,
    expectedDeviceInode: { dev: 1, ino: 42 },
  };
  f.reply("a\0b");
  expect(
    await f.files.readBounded({ ...request, expected: version(3) }),
  ).toEqual(Buffer.from("a\0b"));
  expect(f.request.mock.calls[0][1]).toMatchObject({
    mode: "bytes",
    noFollow: true,
    expected: version(3),
    expectedDeviceInode: { dev: "1", ino: "42" },
  });
  f.reply("abcd", 0, 3);
  await expect(f.files.readBounded(request)).rejects.toThrow(
    /Edit original budget exceeded/u,
  );
  f.reply("abc", 0, 2);
  await expect(f.files.readBounded(request)).rejects.toMatchObject({
    code: "PROTOCOL_ERROR",
  });
  await expect(
    f.files.readBounded({
      ...request,
      expectedDeviceInode: { dev: 1, ino: 2 ** 54 },
    }),
  ).rejects.toMatchObject({ code: "EINVAL" });
});

it("keeps BOM bytes in a write preview and honors a fully scanned omitted preview", async () => {
  const f = new Fixture();
  const text = "\uFEFFtext";
  f.reply(text, 0, undefined, { bom: true });
  expect(
    await f.files.readWriteTarget({ filePath, previewBudget: 7 }),
  ).toMatchObject({
    bom: true,
    previewText: text,
    version: version(7),
  });
  f.reply(text, 0, 0, { bom: true, eof: true });
  const target = await f.files.readWriteTarget({ filePath, previewBudget: 6 });
  expect(target.previewText).toBeUndefined();
  expect(target.bom).toBe(true);
  f.request.mockRejectedValueOnce(new ExecError("BINARY_FILE", "binary"));
  await expect(
    f.files.readWriteTarget({ filePath, previewBudget: 0 }),
  ).rejects.toBeInstanceOf(BinaryTextFileError);
});

it("sends exact bytes and approval version, retaining commit warnings and ambiguous outcomes", async () => {
  const f = new Fixture();
  const previous = version(9);
  f.request.mockResolvedValueOnce({
    version: version(3),
    sizeBytes: 3,
    metadataWarning: "SECRET_FROM_EXECUTOR",
  });
  const result = await f.files.writeAtomic({
    filePath,
    content: "字",
    previous,
    mode: 0o600,
  });
  expect(f.request.mock.calls[0][1]).toMatchObject({
    path: filePath,
    previous,
    mode: 0o600,
    sizeBytes: 3,
  });
  expect(f.request.mock.calls[0][2]?.upload).toEqual(Buffer.from("字"));
  expect(result).toEqual({
    version: version(3),
    sizeBytes: 3,
    metadataWarning: "Change committed, post-write metadata unavailable.",
  });
  const lost = new ExecError("DISCONNECTED", "no receipt", true, true);
  f.request.mockRejectedValueOnce(lost);
  await expect(
    f.files.writeAtomic({
      filePath,
      content: Buffer.alloc(0),
      previous: undefined,
    }),
  ).rejects.toBe(lost);
  expect(f.request).toHaveBeenCalledTimes(2);
});

it("S2 sends exact decimal identities and rejects a mismatched receipt", async () => {
  const f = new Fixture();
  const exact = { dev: "12345678901234567890", ino: "9007199254740993" };
  f.reply("x", 0, undefined, {
    version: [exact.dev, exact.ino, ...version(1).slice(2)],
  });
  await f.files.readPage({ ...input, expectedDeviceInode: exact });
  expect(f.request.mock.calls[0][1]).toMatchObject({
    noFollow: true,
    expectedDeviceInode: exact,
  });
  f.reply("x", 0, undefined, {
    version: [exact.dev, "9007199254740992", ...version(1).slice(2)],
  });
  await expect(
    f.files.readPage({ ...input, expectedDeviceInode: exact }),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
});

it("S2 limits Windows metadata to local drives and keeps an approved file distinct from write roots", async () => {
  const fixture = new Fixture();
  const client = {
    ...fixture.client,
    info: {
      platform: "win32" as const,
      home: "C:\\Users\\test",
      caseSensitive: false,
    },
  };
  const base = { ...binding, root: "C:\\w1", read: "metadata" as const };
  const path = "D:\\images\\foo.txt";
  const fs = remoteFiles(client, base);
  fixture.request.mockResolvedValueOnce({ path });
  expect(await fs.targetPath(path)).toBe(path);
  expect(fixture.request.mock.calls[0][1].root).toBe("D:\\");
  await expect(fs.realpath("\\\\host\\share\\file")).rejects.toMatchObject({
    code: "EINVAL",
  });
  await expect(fs.readPage({ ...input, filePath: path })).rejects.toMatchObject(
    { code: "EACCES" },
  );
  await expect(fs.mkdir(path)).rejects.toMatchObject({ code: "EACCES" });
  expect(fixture.request).toHaveBeenCalledOnce();
  fixture.request.mockResolvedValueOnce({ path: "C:\\other" });
  await expect(fs.realpath(path)).rejects.toMatchObject({ code: "EINVAL" });
  const read = {
    path,
    kind: "file" as const,
    identity: { dev: "1", ino: "42" },
    external: true,
  };
  const approved = remoteFiles(client, { ...base, read });
  fixture.reply("x");
  await approved.readBounded({
    filePath: path,
    expectedDeviceInode: read.identity,
    noFollow: true,
    label: "image",
    limit: 10,
  });
  expect(fixture.request.mock.calls.at(-1)?.[1]).toMatchObject({
    root: path,
    path,
    noFollow: true,
    expectedDeviceInode: read.identity,
  });
  await expect(approved.mkdir(path)).rejects.toMatchObject({ code: "EACCES" });
  const directory = remoteFiles(client, {
    ...base,
    read: { ...read, kind: "directory" },
  });
  await expect(directory.readdir(path)).rejects.toMatchObject({
    code: "READ_IDENTITY_UNSUPPORTED",
  });
  expect(fixture.request).toHaveBeenCalledTimes(3);
});

it("S2 Windows marks only previously scoped reads and never resends an identity failure", async () => {
  const f = new Fixture();
  const root = "E:\\project";
  const scratch = "E:\\scratch";
  const client = {
    ...f.client,
    info: {
      platform: "win32" as const,
      home: "C:\\home",
      caseSensitive: false,
      capabilities: ["fs.readIdentity"],
    },
  };
  const identity = { dev: "123", ino: "9007199254740993" };
  const scope = { ...binding, root, rootFor: (): string => scratch };
  for (const external of [false, true]) {
    // A junction from the workspace into scratch is external even though
    // its resolved target is inside one of the caller's roots.
    const path = scratch + "\\sub";
    const read = { path, kind: "directory" as const, identity, external };
    const expected = external ? identity : { ...identity, withinRoot: true };
    f.request.mockClear();
    const failure = new ExecError(
      external ? "READ_IDENTITY_UNSUPPORTED" : "VERSION_CONFLICT",
      "changed",
    );
    f.request.mockRejectedValue(failure);
    await expect(
      remoteFiles(client, { ...scope, read }).readdir(path),
    ).rejects.toBe(failure);
    const single = {
      ...read,
      kind: "file" as const,
      path: path + "\\note.txt",
    };
    await expect(
      remoteSearch(client, { ...scope, read: single }).grep({
        cwd: path,
        target: single.path,
        fileOnly: true,
        pattern: "hello",
        signal: input.signal,
        onMatch: () => undefined,
      }),
    ).rejects.toBe(failure);
    expect(
      f.request.mock.calls.map(([op, params]) => [
        op,
        params.root,
        params.expectedDeviceInode,
      ]),
    ).toEqual([
      ["fs.readdir", path, expected],
      ["search.grep", single.path, expected],
    ]);
  }
  f.request.mockClear();
  f.request.mockResolvedValue({ count: 0, skipped: 0 });
  const files = remoteFiles(client, { ...binding, root });
  await files.readdir(root);
  expect(f.request.mock.calls[0][1]).toEqual({ root, path: root });
  await expect(files.readdir(scratch)).rejects.toMatchObject({
    code: "EACCES",
  });
  expect(f.request).toHaveBeenCalledOnce();
});

it("S5 only dispatches a snapshot for the bound file and its exact identity", async () => {
  const f = new Fixture();
  const path = "/proc/cpuinfo";
  const identity = { dev: "7", ino: "9007199254740993" };
  const file = { path, identity, kind: "file" as const, external: true };
  const page = { ...input, filePath: path };
  for (const read of [
    undefined,
    "metadata" as const,
    { ...file, kind: "directory" as const },
    { ...file, path: "/other" },
    { ...file, identity: { ...identity, ino: "9007199254740992" } },
  ]) {
    const fs = remoteFiles(f.client, { ...binding, read });
    await expect(fs.readSnapshot?.(page, identity)).rejects.toMatchObject({
      code: "EACCES",
    });
  }
  const fs = remoteFiles(f.client, { ...binding, read: file });
  await expect(fs.readSnapshot?.(page, identity)).rejects.toMatchObject({
    code: "UNSUPPORTED",
    sent: false,
  });
  expect(f.request).not.toHaveBeenCalled();
});

describe("P2 batched target paths", () => {
  const answers = (
    params: Record<string, unknown>,
  ): { results: { path: string }[] } => ({
    results: (params.items as { path: string }[]).map(({ path }) => ({ path })),
  });
  function batching(
    info: Partial<ExecClient["info"]> = {},
    extra: Partial<Parameters<typeof remoteFiles>[1]> = {},
  ): { f: Fixture; files: ReturnType<typeof remoteFiles> } {
    const f = new Fixture();
    const client = {
      ...f.client,
      info: { ...f.client.info, capabilities: ["fs.targetPaths"], ...info },
    };
    const files = remoteFiles(client, {
      ...binding,
      read: "metadata",
      ...extra,
    });
    return { f, files };
  }

  it("is offered only with the capability and metadata access", () => {
    expect(batching().files.targetPaths).toBeDefined();
    expect(batching({ capabilities: [] }).files.targetPaths).toBeUndefined();
    expect(batching({}, { read: undefined }).files.targetPaths).toBeUndefined();
  });

  it("keeps a separate Windows root, drive check and failure per item", async () => {
    const { f, files } = batching({
      platform: "win32",
      home: "C:\\Users\\test",
      caseSensitive: false,
    });
    const paths = ["C:\\a", "D:\\b", "C:\\c", "C:\\d", "C:\\a"];
    f.request.mockResolvedValueOnce({
      results: [
        { path: "C:\\a" },
        { path: "D:\\real" },
        { path: "D:\\moved" },
        { error: { code: "EACCES", message: "denied", origin: "constraint" } },
        { path: "C:\\a" },
      ],
    });
    const results = await files.targetPaths?.(paths);
    expect(results?.map((r) => ("path" in r ? r.path : r.error))).toEqual([
      "C:\\a",
      "D:\\real",
      expect.objectContaining({ code: "EINVAL" }),
      expect.objectContaining({
        code: "EACCES",
        message: "denied",
        origin: "constraint",
        sent: true,
      }),
      "C:\\a",
    ]);
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.request.mock.calls[0].slice(0, 2)).toEqual([
      "fs.targetPaths",
      { items: paths.map((path) => ({ root: path.slice(0, 3), path })) },
    ]);
    await expect(
      files.targetPaths?.(["C:\\a", "\\\\host\\share"]),
    ).rejects.toMatchObject({ code: "EINVAL" });
    expect(f.request).toHaveBeenCalledOnce();
  });

  it("splits at 16 items and after an oversized frame, ending in the original query", async () => {
    const { f, files } = batching();
    const paths = Array.from({ length: 20 }, (_, i) => "/p" + String(i));
    f.request.mockImplementation((_op, params) =>
      Promise.resolve(answers(params)),
    );
    expect(await files.targetPaths?.(paths)).toEqual(
      paths.map((path) => ({ path })),
    );
    expect(
      f.request.mock.calls.map(([, p]) => (p.items as unknown[]).length),
    ).toEqual([16, 4]);
    f.request.mockReset();
    f.request.mockImplementation((op, params) => {
      if (op === "fs.targetPaths")
        return Promise.reject(new ExecError("LIMIT_EXCEEDED", "large", true));
      return params.path === "/p1"
        ? Promise.reject(new ExecError("ELOOP", "loop", true))
        : Promise.resolve({ path: params.path });
    });
    expect(await files.targetPaths?.(paths.slice(0, 3))).toEqual([
      { path: "/p0" },
      { error: expect.objectContaining({ code: "ELOOP" }) as unknown },
      { path: "/p2" },
    ]);
    expect(f.request.mock.calls.map(([op, p]) => [op, p.mode, p.root])).toEqual(
      [
        ["fs.targetPaths", undefined, undefined],
        ["fs.targetPaths", undefined, undefined],
        ["fs.path", "targetPath", "/"],
        ["fs.path", "targetPath", "/"],
        ["fs.path", "targetPath", "/"],
      ],
    );
  });

  it.each(["CANCELLED", "DISCONNECTED", "PROTOCOL_ERROR", "BUSY", "EACCES"])(
    "never replaces a failed batch with separate queries (%s)",
    async (code) => {
      const { f, files } = batching();
      const failure = new ExecError(code, "failed", true);
      f.request.mockRejectedValue(failure);
      await expect(files.targetPaths?.(["/a", "/b"])).rejects.toBe(failure);
      expect(f.request).toHaveBeenCalledOnce();
    },
  );

  it("withholds a finished batch if the grant ended before delivery", async () => {
    const revoked = new AbortController();
    const { f, files } = batching({}, { revoked: revoked.signal });
    f.request.mockImplementation((_op, params) => {
      revoked.abort(new Error("revoked"));
      return Promise.resolve(answers(params));
    });
    await expect(files.targetPaths?.(["/a", "/b"])).rejects.toThrow("revoked");
    expect(f.request).toHaveBeenCalledOnce();
  });
});

describe("P3 combined path and state", () => {
  function combined(
    info: Partial<ExecClient["info"]> = {},
    extra: Partial<Parameters<typeof remoteFiles>[1]> = {},
  ): { request: Fixture["request"]; files: ReturnType<typeof remoteFiles> } {
    const f = new Fixture();
    const client = {
      ...f.client,
      info: { ...f.client.info, capabilities: ["fs.pathStat"], ...info },
    };
    return {
      request: f.request,
      files: remoteFiles(client, { ...binding, read: "metadata", ...extra }),
    };
  }

  it("is offered only with the capability and metadata access", () => {
    expect(combined().files).toHaveProperty("pathStat");
    for (const { files } of [
      combined({ capabilities: [] }),
      combined({}, { read: undefined }),
    ])
      expect(files).not.toHaveProperty("pathStat");
  });

  it("returns the same state as a separate query, or the reported failure", async () => {
    const { request, files } = combined();
    const state = { kind: "file", version: version(5) };
    request.mockResolvedValueOnce({ path: "/real", ...state });
    const found = await files.pathStat?.("/alias", "targetPath");
    request.mockResolvedValueOnce(state);
    const separate = await files.stat("/real", { noFollow: true });
    expect(found?.path).toBe("/real");
    expect(found?.info?.isFile()).toBe(true);
    expect(JSON.stringify(found?.info)).toBe(JSON.stringify(separate));
    request.mockResolvedValueOnce({
      path: "/real",
      error: { code: "EACCES", message: "denied", origin: "os" },
    });
    expect(await files.pathStat?.("/alias", "realpath")).toEqual({
      path: "/real",
      error: expect.objectContaining({
        code: "EACCES",
        origin: "os",
        sent: true,
      }) as unknown,
    });
    expect(request.mock.calls.map(([op, params]) => [op, params])).toEqual([
      ["fs.pathStat", { mode: "targetPath", root: "/", path: "/alias" }],
      ["fs.stat", { noFollow: true, root: "/", path: "/real" }],
      ["fs.pathStat", { mode: "realpath", root: "/", path: "/alias" }],
    ]);
  });

  it("keeps the Windows drive checks before and after the request", async () => {
    const { request, files } = combined({
      platform: "win32",
      home: "C:\\Users\\test",
      caseSensitive: false,
    });
    await expect(
      files.pathStat?.("\\\\host\\share", "targetPath"),
    ).rejects.toMatchObject({ code: "EINVAL" });
    expect(request).not.toHaveBeenCalled();
    // Even a failed state must not reveal a path on another drive.
    request.mockResolvedValue({
      path: "D:\\moved",
      error: { code: "ENOENT", message: "gone" },
    });
    await expect(files.pathStat?.("C:\\a", "targetPath")).rejects.toMatchObject(
      { code: "EINVAL" },
    );
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][1]).toMatchObject({ root: "C:\\" });
  });

  it.each(["ENOENT", "EACCES", "CANCELLED", "DISCONNECTED", "PROTOCOL_ERROR"])(
    "never replaces a failed request with separate queries (%s)",
    async (code) => {
      const { request, files } = combined();
      const failure = new ExecError(code, "failed", true);
      request.mockRejectedValue(failure);
      await expect(files.pathStat?.("/a", "targetPath")).rejects.toBe(failure);
      expect(request).toHaveBeenCalledOnce();
    },
  );

  it("withholds the state if the grant ended before delivery", async () => {
    const revoked = new AbortController();
    const { request, files } = combined({}, { revoked: revoked.signal });
    request.mockImplementation(() => {
      revoked.abort(new Error("revoked"));
      return Promise.resolve({ path: "/a", kind: "file", version: version(1) });
    });
    await expect(files.pathStat?.("/a", "targetPath")).rejects.toThrow(
      "revoked",
    );
  });
});

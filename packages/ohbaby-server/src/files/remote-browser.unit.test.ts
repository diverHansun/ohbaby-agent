import { afterEach, expect, it, vi } from "vitest";
import { createRemoteWorkspace, Ssh } from "ohbaby-agent";
import {
  listRemote,
  previewRemote,
  type RemoteFileAccess,
} from "./remote-browser.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function remoteFixture(bytes: Buffer): {
  input: RemoteFileAccess;
  folder: string;
  request: ReturnType<typeof vi.fn<Ssh.SshLease["client"]["request"]>>;
  release: ReturnType<typeof vi.fn>;
} {
  const identity = { account: "pi", fingerprint: "key" };
  const remote = createRemoteWorkspace(
    { host: "box", expectedIdentity: identity },
    [{ path: "C:\\work", key: "c:\\work" }],
  );
  const signal = new AbortController().signal;
  const input: RemoteFileAccess = {
    remote,
    signal,
    check: vi.fn(),
    sessionId: "a",
  };
  const release = vi.fn();
  const version = ["1", "2", String(bytes.length), "4000000", "5"];
  const request = vi
    .fn<Ssh.SshLease["client"]["request"]>()
    .mockImplementation((op, params, options) => {
      if (op === "fs.readdir") {
        options?.onEvent?.("entries", {
          entries: [
            { kind: "file", name: "猫.txt" },
            { kind: "directory", name: "src" },
          ],
        });
        return Promise.resolve({ count: 2 });
      }
      if (op === "fs.stat") return Promise.resolve({ kind: "file", version });
      if (op === "fs.read") {
        expect(params.expected).toBe(version);
        const chunk = 32 * 1024;
        for (let pos = 0; pos < bytes.length; pos += chunk) {
          options?.onEvent?.("fileChunk", {
            base64: bytes.subarray(pos, pos + chunk).toString("base64"),
          });
        }
        return Promise.resolve({ version, eof: true, startByte: 0 });
      }
      throw new Error("Unexpected request");
    });
  const client = {
    request,
    info: { platform: "win32", caseSensitive: false, home: "C:\\User" },
  } as unknown as Ssh.SshLease["client"];
  vi.spyOn(Ssh.connections, "acquire").mockResolvedValue({
    client,
    identity,
    release,
    check: input.check,
    revoked: signal,
    warnings: [],
    retain: () => vi.fn(),
  });
  const folder = "D:\\共享 文件";
  return { input, folder, request, release };
}

it.each([
  [5 * 1024 * 1024, "text"],
  [5 * 1024 * 1024 + 1, "too-large"],
] as const)(
  "classifies a %i-byte SSH text preview as %s",
  async (size, kind) => {
    const { input, folder } = remoteFixture(Buffer.alloc(size, 0x61));
    const { preview } = await previewRemote(
      input,
      "workspace",
      folder,
      "notes.md",
    );
    expect(preview.kind).toBe(kind);
    if (preview.kind === "text") expect(preview.text).toHaveLength(size);
  },
);

it("uses remote drive paths without per-entry stats, validates preview versions and always releases", async () => {
  const { input, folder, request, release } = remoteFixture(Buffer.from("猫"));
  const listing = await listRemote(input, "workspace", folder, "a/b", "gen");
  expect(listing.rootPath).toBe(folder);
  expect(listing.entries.map((item) => item.path)).toEqual([
    "a/b/src",
    "a/b/猫.txt",
  ]);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]?.[1]).toMatchObject({
    root: "D:\\",
    path: "D:\\共享 文件\\a\\b",
  });
  const result = await previewRemote(input, "workspace", folder, "a/b/猫.txt");
  expect(result.preview).toEqual({
    kind: "text",
    text: "猫",
    size: 3,
    modifiedAt: 4,
  });
  expect(request.mock.calls[2]?.[1].path).toBe("D:\\共享 文件\\a\\b\\猫.txt");
  await expect(
    listRemote(input, "session", undefined, "", "gen"),
  ).rejects.toMatchObject({ code: "SESSION_FILES_UNAVAILABLE" });
  await expect(
    listRemote(input, "workspace", "\\\\box\\share", "", "gen"),
  ).rejects.toMatchObject({ code: "INVALID_FILE_PATH" });
  expect(request).toHaveBeenCalledTimes(3);
  expect(release).toHaveBeenCalledTimes(4);
  const denied = {
    code: "FILE_ACCESS_DENIED",
    status: 403,
    message: "File access denied",
  };
  request
    .mockRejectedValueOnce({ code: "EACCES", message: "private path" })
    .mockRejectedValueOnce({ code: "EACCES", message: "private path" });
  await expect(
    listRemote(input, "workspace", folder, "private", "gen"),
  ).rejects.toMatchObject(denied);
  await expect(
    previewRemote(input, "workspace", folder, "private/a.txt"),
  ).rejects.toMatchObject(denied);
  expect(release).toHaveBeenCalledTimes(6);
});

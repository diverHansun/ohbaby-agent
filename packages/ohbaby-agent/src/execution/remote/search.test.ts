import { describe, expect, it, vi } from "vitest";
import { remoteSearch } from "./search.js";
import { searchFilter, type SearchFilter } from "../../sandbox/search.js";
import { createTestEnvironment } from "../testing.js";
import { localFiles } from "../local.js";
import { ExecError, type ExecClient } from "./client.js";

const root = "/srv/app";
const binding = { root, fsId: "pi" };
const signal = new AbortController().signal;
const path = root + "/test.ts";
const grep = {
  cwd: root,
  target: root,
  signal,
  pattern: "hello",
  onMatch: (): undefined => undefined,
};

function filter(): Promise<SearchFilter> {
  const env = createTestEnvironment({
    workdir: root,
    fs: {
      ...localFiles,
      id: "pi",
      paths: { platform: "posix", caseSensitive: true, home: "/home/pi" },
      sensitiveLocations: () => ({ credentials: [root + "/secret"] }),
      targetPath: (p) => Promise.resolve(p),
      realpath: (p) => Promise.resolve(p),
      stat: () =>
        Promise.reject(Object.assign(new Error(), { code: "ENOENT" })),
    },
    searchScope: { fsId: "pi", root, exclude: [root + "/deny"] },
  });
  return searchFilter(env, root);
}

function channel(
  request: ExecClient["request"],
): Parameters<typeof remoteSearch>[0] {
  return {
    request,
    info: { platform: "linux" },
    protocolError(message): never {
      throw new ExecError("PROTOCOL_ERROR", message);
    },
  };
}

describe("remote search", () => {
  it("only sends rules issued for the current filesystem and directory", async () => {
    const generated = await filter();
    const request = vi
      .fn<ExecClient["request"]>()
      .mockResolvedValue({ binaryFileCount: 0 });
    const client = channel(request);
    const search = remoteSearch(client, binding);
    for (const changed of [
      undefined,
      { ...generated },
      {
        ...generated,
        allowFile: (): Promise<boolean> => Promise.resolve(true),
      },
    ]) {
      await expect(
        search.grep({ ...grep, filter: changed }),
      ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    }
    await expect(
      search.grep({ ...grep, filter: generated, target: root + "/nested" }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(
      remoteSearch(client, { ...binding, fsId: "other" }).grep({
        ...grep,
        filter: generated,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(request).not.toHaveBeenCalled();
    await search.grep({ ...grep, filter: generated });
    const sent = request.mock.calls[0][1];
    expect(sent.filter).not.toHaveProperty("allowFile");
    expect(sent.filter).toMatchObject({
      excludeFiles: [root + "/secret"],
      excludeTrees: [root + "/deny", root + "/.ohbaby"],
      allowSensitive: false,
      excludeNames: [".ohbaby"],
    });
    Object.defineProperty(generated, "allowFile", {
      value: () => Promise.resolve(false),
    });
    await expect(
      search.grep({ ...grep, filter: generated }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(request).toHaveBeenCalledOnce();
  });

  it.each(["CANCELLED", "LIMIT_EXCEEDED"])(
    "retains the callback's stop reason after %s",
    async (code) => {
      const client = channel((_op, _params, options) => {
        const match = {
          path,
          line: 1,
          text: "hello",
          matchStart: 0,
          matchCount: 1,
        };
        options?.onEvent?.("matches", {
          binaryFileCount: 3,
          restricted: true,
          matches: [
            match,
            { ...match, line: 2, text: "context", matchCount: 0 },
            { ...match, line: 3 },
          ],
        });
        expect(options?.signal?.aborted).toBe(true);
        return Promise.reject(new ExecError(code, "stopped", true));
      });
      const seen: number[] = [];
      const result = await remoteSearch(client, binding).grep({
        ...grep,
        filter: await filter(),
        after: 1,
        onMatch(match) {
          seen.push(match.line);
          return match.line === 2 ? "match-limit" : undefined;
        },
      });
      expect(seen).toEqual([1, 2]);
      expect(result).toMatchObject({
        stopReason: "match-limit",
        binaryFileCount: 3,
        restricted: true,
      });
    },
  );

  it("does not hide channel loss after hitting the host limit", async () => {
    const client = channel((_op, _params, options) => {
      options?.onEvent?.("paths", { paths: ["a.txt"] });
      return Promise.reject(new ExecError("DISCONNECTED", "lost", true));
    });
    await expect(
      remoteSearch(client, binding).glob({
        cwd: root,
        signal,
        filter: await filter(),
        pattern: "**",
        onPath: () => "match-limit",
      }),
    ).rejects.toMatchObject({ code: "DISCONNECTED" });
  });

  it("delivers per-file counts and rejects malformed event payloads", async () => {
    const onFileEnd = vi.fn(() => undefined);
    const client = channel((_op, _params, options) => {
      options?.onEvent?.("fileCounts", {
        fileCounts: [{ path, lines: 2, occurrences: 4 }],
      });
      return Promise.resolve({ binaryFileCount: 0 });
    });
    const search = remoteSearch(client, binding);
    await search.grep({ ...grep, fileOnly: true, target: path, onFileEnd });
    expect(onFileEnd).toHaveBeenCalledWith(path, 2, 4);
    await expect(
      search.grep({ ...grep, fileOnly: true, target: path }),
    ).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
  });

  it("rejects results for a different grep target before delivery", async () => {
    const onFileEnd = vi.fn(() => undefined);
    const client = channel((_op, _params, options) => {
      options?.onEvent?.("fileCounts", {
        fileCounts: [{ path: root + "-other/x", lines: 1, occurrences: 1 }],
      });
      return Promise.resolve({ binaryFileCount: 0 });
    });
    await expect(
      remoteSearch(client, binding).grep({
        ...grep,
        filter: await filter(),
        onFileEnd,
      }),
    ).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
    expect(onFileEnd).not.toHaveBeenCalled();
  });

  it("rejects a relative glob result that escapes the selected directory", async () => {
    const onPath = vi.fn(() => undefined);
    const client = channel((_op, _params, options) => {
      options?.onEvent?.("paths", { paths: ["../private"] });
      return Promise.resolve({ binaryFileCount: 0 });
    });
    await expect(
      remoteSearch(client, binding).glob({
        cwd: root,
        signal,
        filter: await filter(),
        pattern: "**",
        onPath,
      }),
    ).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
    expect(onPath).not.toHaveBeenCalled();
  });
});

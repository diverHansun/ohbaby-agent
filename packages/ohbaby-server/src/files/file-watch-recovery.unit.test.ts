import { EventEmitter } from "node:events";
import fs, { type FSWatcher } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  symlink,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { FilesChangedEvent, WatchTarget } from "ohbaby-sdk";
import { FileWatchManager, type WatchSyncInput } from "./file-watch-manager.js";

const target: WatchTarget = { root: "workspace", dir: "src" };
let directory: string;
let offline: boolean;
let manager: FileWatchManager;
const sent =
  vi.fn<(client: string, binding: number, event: FilesChangedEvent) => void>();
class Handle extends EventEmitter {
  readonly close = vi.fn();
}
let handles: Handle[];
let attempts: number;
beforeEach(async () => {
  directory = await realpath(
    await mkdtemp(join(tmpdir(), "ohbaby-watch-recovery-")),
  );
  await mkdir(join(directory, "src"));
  offline = false;
  handles = [];
  attempts = 0;
  sent.mockClear();
  vi.useFakeTimers();
  manager = new FileWatchManager({
    send: sent,
    retryDelaysMs: [10, 20],
    debounceMs: 50,
    watch(_directory, listener): FSWatcher {
      attempts++;
      if (offline) throw new Error("temporary handle exhaustion");
      const handle = new Handle();
      handle.on("change", listener);
      handles.push(handle);
      return handle as unknown as FSWatcher;
    },
  });
});
afterEach(async () => {
  manager.dispose();
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function sync(
  clientId: string,
  revision: number,
  overrides: Partial<WatchSyncInput> = {},
): ReturnType<FileWatchManager["sync"]> {
  return manager.sync({
    clientId,
    revision,
    sessionId: "session-" + clientId,
    bindingGeneration: 1,
    fileGeneration: "gen-" + clientId,
    watches: [target],
    resolve: ({ dir }) => Promise.resolve(join(directory, dir)),
    assertLive: () => undefined,
    ...overrides,
  });
}

it("retains two subscribers while watching fails, then tells each to reread the only save", async () => {
  const file = join(directory, "src", "note");
  await writeFile(file, "before");
  offline = true;
  expect((await sync("a", 1)).activeCount).toBe(1);
  expect((await sync("b", 1)).activeCount).toBe(1);
  expect(manager.openHandleCount).toBe(0);
  expect(await readFile(file, "utf8")).toBe("before");
  await writeFile(file, "one save in the gap");
  await vi.advanceTimersByTimeAsync(10);
  expect(sent).not.toHaveBeenCalled();
  offline = false;
  await vi.advanceTimersByTimeAsync(200);
  expect(manager.openHandleCount).toBe(1);
  expect(
    sent.mock.calls.map(([id, , event]) => [
      id,
      event.fileGeneration,
      event.dir,
    ]),
  ).toEqual([
    ["a", "gen-a", "src"],
    ["b", "gen-b", "src"],
  ]);
  expect(await readFile(file, "utf8")).toBe("one save in the gap");
});

it("shares one in-flight child recovery across a burst of parent events", async () => {
  const hold = deferred<string>();
  const resolveChild = vi
    .fn<WatchSyncInput["resolve"]>()
    .mockResolvedValueOnce(join(directory, "src"))
    .mockImplementation(() => hold.promise);
  await sync("parent", 1, { watches: [{ root: "workspace", dir: "" }] });
  await sync("child", 1, { resolve: resolveChild });
  handles[1].emit("error", new Error("temporary failure"));
  await vi.advanceTimersByTimeAsync(10);
  for (let i = 0; i < 20; ++i) handles[0].emit("change", "rename", "src");
  expect(resolveChild).toHaveBeenCalledTimes(2);
  hold.resolve(join(directory, "src"));
  await vi.advanceTimersByTimeAsync(200);
  expect(manager.openHandleCount).toBe(2);
  expect(sent.mock.calls.filter(([client]) => client === "child")).toHaveLength(
    1,
  );
});

it("coalesces parent wake-ups during the last in-flight attempt into one delayed retry", async () => {
  const hold = deferred<string>();
  const physical = join(directory, "src");
  const resolveChild = vi
    .fn<WatchSyncInput["resolve"]>()
    .mockResolvedValueOnce(physical)
    .mockResolvedValueOnce("missing")
    .mockImplementationOnce(() => hold.promise)
    .mockResolvedValue(physical);
  await sync("parent", 1, { watches: [{ root: "workspace", dir: "" }] });
  offline = true;
  await sync("child", 1, { resolve: resolveChild });
  await vi.advanceTimersByTimeAsync(30);
  expect(resolveChild).toHaveBeenCalledTimes(3);
  offline = false;
  for (let i = 0; i < 8; i++) handles[0].emit("change", "rename", "src");
  hold.resolve("missing");
  await vi.advanceTimersByTimeAsync(19);
  expect(resolveChild).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(resolveChild).toHaveBeenCalledTimes(4);
  expect(manager.openHandleCount).toBe(2);
  expect(sent.mock.calls.filter(([client]) => client === "child")).toHaveLength(
    1,
  );
});

it("re-arms an exhausted child from its parent even when the OS spells its name differently", async () => {
  await sync("parent", 1, { watches: [{ root: "workspace", dir: "" }] });
  offline = true;
  await sync("child", 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(manager.openHandleCount).toBe(1);
  offline = false;
  handles[0].emit("change", "rename", "SRC");
  await vi.advanceTimersByTimeAsync(100);
  expect(manager.openHandleCount).toBe(2);
  expect(sent.mock.calls.filter(([client]) => client === "child")).toHaveLength(
    1,
  );
});

it("coalesces the pending error notification with a faster successful recovery", async () => {
  await sync("a", 1);
  await sync("b", 1);
  expect(handles).toHaveLength(1);
  handles[0].emit("error", new Error("system watcher stopped"));
  await vi.advanceTimersByTimeAsync(100);
  expect(handles[0].close).toHaveBeenCalledOnce();
  expect(handles).toHaveLength(2);
  expect(sent.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
});

it("bounds retries and notifies existing subscribers when another client re-arms an exhausted watch", async () => {
  offline = true;
  await sync("a", 1);
  await vi.advanceTimersByTimeAsync(3000);
  expect(attempts).toBe(3);
  await sync("a", 1);
  expect(attempts).toBe(3);
  offline = false;
  await sync("b", 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(sent.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
});

it.each(["expired", "moved"] as const)(
  "revokes a first in-flight PUT and its queued successor when %s",
  async (why) => {
    const gate = deferred<string>();
    const entered = deferred<undefined>();
    const first = sync("a", 1, {
      resolve: () => {
        entered.resolve(undefined);
        return gate.promise;
      },
    });
    const queued = sync("a", 2);
    await entered.promise;
    if (why === "expired") manager.releaseClient("a");
    else manager.invalidateSession("session-a");
    gate.resolve(join(directory, "src"));
    const results = await Promise.allSettled([first, queued]);
    expect(
      results.map((result) =>
        result.status === "rejected"
          ? (result.reason as Error & { code: string }).code
          : "installed",
      ),
    ).toEqual(["FILE_SCOPE_CHANGED", "FILE_SCOPE_CHANGED"]);
    expect(manager.openHandleCount).toBe(0);
    expect(manager.pathCount).toBe(0);
  },
);

it("rechecks the physical directory before delivering a debounced change", async () => {
  await sync("a", 1);
  handles[0].emit("change", "change", "note.txt");
  const lookup = vi
    .spyOn(fs.realpathSync, "native")
    .mockImplementationOnce(() => {
      throw new Error("directory identity temporarily unavailable");
    });
  try {
    await vi.advanceTimersByTimeAsync(50);
    expect(handles[0].close).toHaveBeenCalledOnce();
    expect(sent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toHaveBeenCalledOnce();
  } finally {
    lookup.mockRestore();
  }
});

it("recovers a watched directory under the volume's new case spelling", async () => {
  const resolve = ({ dir }: WatchTarget): Promise<string> =>
    Promise.resolve().then(() => fs.realpathSync.native(join(directory, dir)));
  await sync("a", 1, { resolve });
  const before = join(directory, "src");
  await rename(before, join(directory, "Src"));
  handles[0].emit("change", "rename", null);
  const after = await realpath(before).catch(() => undefined);
  // On a case-sensitive volume the original spelling no longer exists.
  await vi.advanceTimersByTimeAsync(100);
  await vi.waitFor(() => {
    if (after) {
      expect(manager.openHandleCount).toBe(1);
      expect(manager.pathCount).toBe(1);
      expect(sent).toHaveBeenCalledOnce();
    } else expect(manager.openHandleCount).toBe(0);
  });
  if (after) {
    await sync("b", 1, {
      watches: [{ root: "workspace", dir: "Src" }],
      resolve,
    });
    expect(manager.openHandleCount).toBe(1);
  }
});

it("replaces a watched inode on refresh even without a native rename event", async () => {
  await sync("a", 1);
  await rename(join(directory, "src"), join(directory, "previous"));
  await mkdir(join(directory, "src"));
  await sync("a", 2);
  await vi.advanceTimersByTimeAsync(100);
  expect(handles[0].close).toHaveBeenCalledOnce();
  expect(handles).toHaveLength(2);
  expect(sent).toHaveBeenCalledOnce();
});

it("keeps revision retries idempotent and prevents a stale PUT or timer from repopulating a cleared list", async () => {
  const active = await sync("a", 3);
  expect(await sync("a", 3)).toEqual(active);
  expect(handles).toHaveLength(1);
  for (const revision of [2, 3])
    await expect(sync("a", revision, { watches: [] })).rejects.toMatchObject({
      code: "WATCH_REVISION_CONFLICT",
      details: { lastRevision: 3 },
    });
  handles[0].emit("error", new Error("dead handle"));
  expect((await sync("a", 4, { watches: [] })).activeCount).toBe(0);
  await expect(sync("a", 3)).rejects.toMatchObject({
    code: "WATCH_REVISION_CONFLICT",
  });
  await vi.advanceTimersByTimeAsync(3000);
  expect(manager.pathCount).toBe(0);
  expect(handles).toHaveLength(1);
  expect(sent).not.toHaveBeenCalled();
});

it.each(["expired", "moved", "cleared"] as const)(
  "does not resurrect a recovery already waiting on directory resolution when %s",
  async (reason) => {
    const gate = deferred<string>();
    const entered = deferred<undefined>();
    let initial = true;
    await sync("a", 1, {
      resolve: () => {
        if (initial) {
          initial = false;
          return Promise.resolve(join(directory, "src"));
        }
        entered.resolve(undefined);
        return gate.promise;
      },
    });
    handles[0].emit("error", new Error("lost handle"));
    await vi.advanceTimersByTimeAsync(10);
    await entered.promise;
    if (reason === "expired") manager.releaseClient("a");
    if (reason === "moved") manager.invalidateSession("session-a");
    if (reason === "cleared") await sync("a", 2, { watches: [] });
    gate.resolve(join(directory, "src"));
    await vi.advanceTimersByTimeAsync(200);
    expect(manager.pathCount).toBe(0);
    expect(handles).toHaveLength(1);
    expect(sent).not.toHaveBeenCalled();
  },
);

it("can rearm from the surviving subscriber when a different client loses its logical path", async () => {
  let stale = false;
  await sync("a", 1, {
    resolve: () => Promise.resolve(stale ? "missing" : join(directory, "src")),
  });
  await sync("b", 1);
  stale = true;
  handles[0].emit("error", new Error("handle lost"));
  await vi.advanceTimersByTimeAsync(200);
  expect(manager.openHandleCount).toBe(1);
  expect(sent.mock.calls.some(([client]) => client === "b")).toBe(true);
});

it("includes entry-level rejects in payload identity and in the whole-request limit", async () => {
  const invalid = (dir: string): WatchTarget => ({ root: "workspace", dir });
  const resolve = (entry: WatchTarget): Promise<string> =>
    entry.dir === target.dir
      ? Promise.resolve(join(directory, entry.dir))
      : Promise.reject(
          Object.assign(new Error("Invalid directory"), {
            code: "INVALID_FILE_PATH",
          }),
        );
  const result = await sync("a", 1, {
    watches: [target, invalid("../old")],
    resolve,
  });
  expect(result.rejected).toHaveLength(1);
  await expect(
    sync("a", 1, { watches: [target, invalid("../different")], resolve }),
  ).rejects.toMatchObject({ code: "WATCH_REVISION_CONFLICT" });
  await expect(
    sync("a", 2, {
      watches: [
        target,
        ...Array.from({ length: 64 }, (_, i) => invalid("../" + String(i))),
      ],
      resolve,
    }),
  ).rejects.toMatchObject({ code: "WATCH_LIMIT_EXCEEDED" });
  expect(manager.openHandleCount).toBe(1);
});

it("revokes only the moved session while the same client is switching to a different session", async () => {
  await sync("a", 1);
  const entered = deferred<undefined>();
  const gate = deferred<string>();
  const switched = sync("a", 1, {
    sessionId: "other",
    fileGeneration: "other-files",
    bindingGeneration: 2,
    resolve: () => {
      entered.resolve(undefined);
      return gate.promise;
    },
  });
  await entered.promise;
  manager.invalidateSession("session-a");
  gate.resolve(join(directory, "src"));
  await expect(switched).resolves.toMatchObject({ activeCount: 1 });
  expect(manager.openHandleCount).toBe(1);
});

it("never hands the OS an already redirected path while recovering", async () => {
  await sync("a", 1);
  handles[0].emit("error", new Error("handle lost"));
  const src = join(directory, "src");
  await rename(src, join(directory, "original"));
  await mkdir(join(directory, "new-directory"));
  // The canonical entry observed by the resolver was replaced before handoff.
  await symlink(join(directory, "new-directory"), src, "junction");
  await vi.advanceTimersByTimeAsync(100);
  expect(handles).toHaveLength(1);
  expect(manager.openHandleCount).toBe(0);
});

it("installs the next binding while a revoked watch request for the old one is still resolving", async () => {
  const entered = deferred<undefined>();
  const oldDirectory = deferred<string>();
  const previous = sync("tab", 1, {
    resolve: () => {
      entered.resolve(undefined);
      return oldDirectory.promise;
    },
  });
  await entered.promise;
  manager.releaseClient("tab");
  const next = await sync("tab", 1, {
    bindingGeneration: 2,
    sessionId: "next",
    fileGeneration: "next-files",
  });
  expect(next.activeCount).toBe(1);
  oldDirectory.resolve(join(directory, "src"));
  await expect(previous).rejects.toMatchObject({ code: "FILE_SCOPE_CHANGED" });
  expect(manager.openHandleCount).toBe(1);
  handles[0].emit("error", new Error("reconnect"));
  await vi.advanceTimersByTimeAsync(200);
  expect(sent).toHaveBeenCalledTimes(1);
  expect(sent).toHaveBeenCalledWith(
    "tab",
    2,
    expect.objectContaining({ sessionId: "next" }),
  );
});

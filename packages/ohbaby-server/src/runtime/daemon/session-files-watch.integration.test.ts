import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import {
  parseFilesSseEvent,
  type FilesSseEvent,
  type UiSessionActiveOwner,
  type WatchSyncResult,
  type WatchTarget,
} from "ohbaby-sdk";
import { FileWatchManager } from "../../files/file-watch-manager.js";
import { startDaemonServer, type RunningDaemonServer } from "./main.js";

interface FileFrame {
  readonly event: FilesSseEvent;
  readonly id?: string;
}

/** Keep the original HTTP connection open across the move and inspect its wire-level SSE IDs. */
async function readFileEvents(
  response: Response,
  out: FileFrame[],
): Promise<void> {
  if (!response.body) throw new Error("No SSE body");
  const lines = createInterface({
    input: Readable.fromWeb(response.body),
    crlfDelay: Infinity,
  });
  let id: string | undefined;
  for await (const line of lines) {
    if (!line) id = undefined;
    if (line.startsWith("id: ")) id = line.slice(4);
    if (line.startsWith("data: ")) {
      const event = parseFilesSseEvent(JSON.parse(line.slice(6)) as unknown);
      if (event) out.push({ event, id });
    }
  }
}

it("delivers project and unbound scratch changes to the original SSE connection across moves and chat switches", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "ohbaby-files-watch-")),
  );
  const source = join(root, "A");
  const target = join(root, "B");
  const profile = join(root, "profile");
  vi.stubEnv("OHBABY_HOME", profile);
  vi.stubEnv("OHBABY_STORAGE_ROOT", join(root, "storage"));
  const connection = new AbortController();
  const watchRequests = vi.spyOn(FileWatchManager.prototype, "sync");
  let daemon: RunningDaemonServer | undefined;
  let reader: Promise<void> | undefined;
  let readError: Error | undefined;
  try {
    await Promise.all([mkdir(source), mkdir(target)]);
    await Promise.all([
      writeFile(join(source, "result.csv"), "old A"),
      writeFile(join(target, "result.csv"), "old B"),
    ]);
    daemon = await startDaemonServer({
      workdir: source,
      defaultPort: 0,
      authToken: "watch-e2e",
      dbPath: join(root, "agent.db"),
      homeDirectory: join(root, "os-home"),
      packageVersion: "test",
    });
    expect(daemon.reused).toBe(false);
    const origin = new URL(daemon.url).origin;
    const globalHeaders = {
      authorization: "Bearer watch-e2e",
      "content-type": "application/json",
    };
    const headers = {
      ...globalHeaders,
      "x-ohbaby-directory": source,
      "x-ohbaby-client-id": "open-chat-in-A",
    };
    const register = await fetch(`${origin}/v1/clients`, {
      method: "POST",
      headers,
      body: JSON.stringify({ clientId: "open-chat-in-A" }),
    });
    expect(register.status, await register.clone().text()).toBe(200);
    const created = await fetch(`${origin}/v1/sessions`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(created.status, await created.clone().text()).toBe(200);
    const {
      session: { id: sessionId },
      bindingGeneration,
      runtimeEpoch,
    } = (await created.json()) as {
      session: { id: string };
      bindingGeneration: number;
      runtimeEpoch: string;
    };
    const sessionUrl = `${origin}/v1/sessions/${sessionId}`;
    const meta = await fetch(`${sessionUrl}/active-owner`, {
      headers: globalHeaders,
    });
    expect(meta.status).toBe(200);
    const initial = (await meta.json()) as UiSessionActiveOwner;
    expect(initial.workspaceDirectory).toBe(source);
    const stream = await fetch(`${origin}/v1/events`, {
      headers,
      signal: connection.signal,
    });
    expect(stream.status).toBe(200);
    const frames: FileFrame[] = [];
    reader = readFileEvents(stream, frames).catch((error: unknown) => {
      readError = error instanceof Error ? error : new Error(String(error));
    });
    const nextFrame = async (
      type: FilesSseEvent["type"],
      generation: string,
    ): Promise<FileFrame> => {
      return vi.waitUntil(
        () => {
          if (readError) throw readError;
          return frames.find(
            ({ event }) =>
              event.type === type && event.fileGeneration === generation,
          );
        },
        { timeout: 5000 },
      );
    };
    const query = (generation: string): URLSearchParams =>
      new URLSearchParams({
        runtimeEpoch,
        bindingGeneration: String(bindingGeneration),
        fileGeneration: generation,
      });
    const readResult = async (
      generation: string,
      expected: string,
    ): Promise<void> => {
      const contentQuery = query(generation);
      contentQuery.set("root", "workspace");
      contentQuery.set("path", "result.csv");
      const current = await fetch(
        `${sessionUrl}/files/content?${contentQuery.toString()}`,
        { headers },
      );
      expect(current.status, await current.clone().text()).toBe(200);
      expect(current.headers.get("x-ohbaby-file-generation")).toBe(generation);
      expect(await current.json()).toMatchObject({
        kind: "text",
        text: expected,
        fileGeneration: generation,
      });
    };
    const setWatch = (
      generation: string,
      revision: number,
      watches: readonly WatchTarget[] = [{ root: "workspace", dir: "" }],
    ): Promise<Response> =>
      fetch(`${sessionUrl}/files/watch?${query(generation).toString()}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ revision, watches }),
      });
    const install = async (
      generation: string,
      revision: number,
    ): Promise<void> => {
      const res = await setWatch(generation, revision);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toMatchObject({
        activeCount: 1,
        skippedMissing: [],
        rejected: [],
      } satisfies WatchSyncResult);
    };

    await install(initial.fileGeneration, 1);
    await writeFile(join(source, "result.csv"), "new A");
    const changedA = await nextFrame("files.changed", initial.fileGeneration);
    expect(changedA.id).toBeUndefined();
    expect(changedA.event).toMatchObject({
      sessionId,
      root: "workspace",
      dir: "",
    });
    const moved = await fetch(`${sessionUrl}/workspace`, {
      method: "POST",
      headers: globalHeaders,
      body: JSON.stringify({ workspaceDirectory: target }),
    });
    expect(moved.status, await moved.clone().text()).toBe(200);
    const {
      session: { fileGeneration: generationB },
    } = (await moved.json()) as { session: { fileGeneration: string } };
    expect(generationB).not.toBe(initial.fileGeneration);
    const changedScope = await nextFrame("files.scope-changed", generationB);
    expect(changedScope.id).toBeUndefined();
    expect(changedScope.event).toMatchObject({
      sessionId,
      workspaceDirectory: target,
    });
    const stale = await setWatch(initial.fileGeneration, 2);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: { code: "FILE_SCOPE_CHANGED" },
    });
    // No watcher exists for B yet. One atomic replacement in this gap has no later save to replay.
    await readResult(generationB, "old B");
    const output = join(target, "result.csv");
    const temp = join(target, "replacement.csv");
    const before = await stat(output);
    await writeFile(temp, "gap B");
    await utimes(temp, before.atime, before.mtime);
    await rename(temp, output);
    await install(generationB, 2);
    await readResult(generationB, "gap B");
    await install(generationB, 2);
    const conflict = await setWatch(generationB, 2, []);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: { code: "WATCH_REVISION_CONFLICT" },
    });
    await writeFile(join(target, "result.csv"), "new B");
    const changedB = await nextFrame("files.changed", generationB);
    expect(changedB.id).toBeUndefined();
    expect(changedB.event).toMatchObject({
      sessionId,
      root: "workspace",
      dir: "",
    });
    await readResult(generationB, "new B");

    const watchers = watchRequests.mock.contexts.at(-1);
    if (!(watchers instanceof FileWatchManager))
      throw new Error("No active directory watcher");
    expect(watchers.openHandleCount).toBe(1);
    const secondConnection = await fetch(`${origin}/v1/events`, {
      headers,
      signal: connection.signal,
    });
    expect(secondConnection.status).toBe(200);
    await secondConnection.body?.cancel();
    expect(watchers.openHandleCount).toBe(1);
    const peerHeaders = { ...headers, "x-ohbaby-client-id": "peer" };
    const peer = await fetch(`${origin}/v1/clients`, {
      method: "POST",
      headers: peerHeaders,
      body: JSON.stringify({
        clientId: "peer",
        startupIntent: { resumeSessionId: sessionId },
      }),
    });
    expect(peer.status).toBe(200);
    const peerBinding = (await peer.json()) as {
      bindingGeneration: number;
      runtimeEpoch: string;
    };
    const peerWatchQuery = new URLSearchParams({
      bindingGeneration: String(peerBinding.bindingGeneration),
      runtimeEpoch: peerBinding.runtimeEpoch,
      fileGeneration: generationB,
    });
    const subscribed = await fetch(
      `${sessionUrl}/files/watch?${peerWatchQuery.toString()}`,
      {
        method: "PUT",
        headers: peerHeaders,
        body: JSON.stringify({
          revision: 1,
          watches: [{ root: "workspace", dir: "" }],
        }),
      },
    );
    expect(subscribed.status, await subscribed.clone().text()).toBe(200);
    expect(watchers.openHandleCount).toBe(1);

    const switched = await fetch(`${origin}/v1/sessions`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(switched.status).toBe(200);
    const selected = (await switched.json()) as {
      rootSessionId: string;
      runtimeEpoch: string;
      bindingGeneration: number;
    };
    expect(selected.rootSessionId).not.toBe(sessionId);
    expect(watchers.openHandleCount).toBe(1);

    // Return to A while the original tab now displays another chat.
    const movedBack = await fetch(sessionUrl + "/workspace", {
      method: "POST",
      headers: globalHeaders,
      body: JSON.stringify({ workspaceDirectory: source }),
    });
    expect(movedBack.status).toBe(200);
    const currentA = (
      (await movedBack.json()) as { session: { fileGeneration: string } }
    ).session.fileGeneration;
    expect(currentA).not.toBe(initial.fileGeneration);
    expect(currentA).not.toBe(generationB);
    peerWatchQuery.set("root", "workspace");
    peerWatchQuery.set("path", "result.csv");
    for (const stale of [initial.fileGeneration, generationB]) {
      peerWatchQuery.set("fileGeneration", stale);
      const rejected = await fetch(
        sessionUrl + "/files/content?" + peerWatchQuery.toString(),
        { headers: peerHeaders },
      );
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({
        error: { code: "FILE_SCOPE_CHANGED" },
      });
    }
    peerWatchQuery.set("fileGeneration", currentA);
    const returned = await fetch(
      sessionUrl + "/files/content?" + peerWatchQuery.toString(),
      { headers: peerHeaders },
    );
    expect(await returned.json()).toMatchObject({
      text: "new A",
      fileGeneration: currentA,
    });
    expect(
      frames.some(
        ({ event }) =>
          event.type === "files.scope-changed" &&
          event.fileGeneration === currentA,
      ),
    ).toBe(false);

    // Re-registering the remaining tab with a different intent changes its binding too.
    const fresh = await fetch(`${origin}/v1/clients`, {
      method: "POST",
      headers: peerHeaders,
      body: JSON.stringify({
        clientId: "peer",
        startupIntent: { startupSessionMode: { type: "fresh" } },
      }),
    });
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toMatchObject({ rootSessionId: null });
    expect(watchers.openHandleCount).toBe(0);

    // The original connection is still displaying the second chat in A.
    const selectedUrl = `${origin}/v1/sessions/${selected.rootSessionId}`;
    const beforeRemove = await fetch(selectedUrl + "/active-owner", {
      headers: globalHeaders,
    });
    expect(beforeRemove.status).toBe(200);
    const project = (await beforeRemove.json()) as UiSessionActiveOwner;
    expect(project.workspaceDirectory).toBe(source);
    const removed = await fetch(selectedUrl + "/workspace", {
      method: "POST",
      headers: globalHeaders,
      body: JSON.stringify({ workspaceDirectory: null }),
    });
    expect(removed.status).toBe(200);
    const { session: unbound } = (await removed.json()) as {
      session: { fileGeneration: string; workspaceDirectory: string | null };
    };
    expect(unbound.workspaceDirectory).toBeNull();
    expect(unbound.fileGeneration).not.toBe(project.fileGeneration);
    const removal = await nextFrame(
      "files.scope-changed",
      unbound.fileGeneration,
    );
    expect(removal.id).toBeUndefined();
    expect(removal.event).toMatchObject({
      sessionId: selected.rootSessionId,
      workspaceDirectory: null,
    });

    const files = new URLSearchParams({
      runtimeEpoch: selected.runtimeEpoch,
      bindingGeneration: String(selected.bindingGeneration),
      fileGeneration: project.fileGeneration,
    });
    const content = (): Promise<Response> =>
      fetch(
        `${selectedUrl}/files/content?${files.toString()}&root=session&path=result.csv`,
        { headers },
      );
    const obsolete = await content();
    expect(obsolete.status).toBe(409);
    expect(await obsolete.json()).toMatchObject({
      error: { code: "FILE_SCOPE_CHANGED" },
    });

    // Arm a real watch in the now-unbound chat's own scratch directory.
    const scratch = join(
      profile,
      "sessions",
      selected.rootSessionId,
      "scratch",
    );
    await mkdir(scratch, { recursive: true });
    files.set("fileGeneration", removal.event.fileGeneration);
    const watch = await fetch(
      `${selectedUrl}/files/watch?${files.toString()}`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({
          revision: 1,
          watches: [{ root: "session", dir: "" }],
        }),
      },
    );
    expect(watch.status, await watch.clone().text()).toBe(200);
    expect(await watch.json()).toMatchObject({
      activeCount: 1,
      rejected: [],
      skippedMissing: [],
    });
    await writeFile(join(scratch, "result.csv"), "unbound result");
    const change = await nextFrame("files.changed", unbound.fileGeneration);
    expect(change.id).toBeUndefined();
    expect(change.event).toMatchObject({
      sessionId: selected.rootSessionId,
      root: "session",
      dir: "",
    });
    const updated = await content();
    expect(updated.status).toBe(200);
    expect(updated.headers.get("x-ohbaby-file-generation")).toBe(
      change.event.fileGeneration,
    );
    expect(await updated.json()).toMatchObject({
      fileGeneration: change.event.fileGeneration,
      kind: "text",
      text: "unbound result",
    });
  } finally {
    connection.abort();
    await reader;
    await daemon?.stop();
    watchRequests.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

import type {
  FilesScopeChangedEvent,
  UiGlobalSession,
  UiSessionActiveOwner,
  UiWorkspaceSelection,
} from "ohbaby-sdk";
import { describe, expect, it, vi } from "vitest";
import { SessionWorkspaces } from "./session-workspaces.js";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const flush = (): Promise<unknown> =>
  new Promise((resolve) => setTimeout(resolve, 0));

function pick(
  primary: string | null,
  ...additional: string[]
): UiWorkspaceSelection {
  return {
    workspaceDirectory: primary,
    additionalWorkspaceDirectories: additional,
  };
}

const owner = (
  fileGeneration: string,
  selection: UiWorkspaceSelection,
  unavailable: readonly string[] = [],
): UiSessionActiveOwner => ({
  sessionId: "s",
  activeRun: null,
  workingDirectory: "/a",
  nextDirectory: "/a",
  unavailableWorkspaceDirectories: unavailable,
  fileGeneration,
  ...selection,
});

const saved = (
  fileGeneration: string,
  selection: UiWorkspaceSelection,
): UiGlobalSession => ({
  id: "s",
  title: "s",
  status: "active",
  createdAt: "",
  updatedAt: "",
  messageCount: 0,
  workingDirectory: "/a",
  fileGeneration,
  ...selection,
});

const event = (
  fileGeneration: string,
  selection: UiWorkspaceSelection,
  sessionId = "s",
): FilesScopeChangedEvent => ({
  type: "files.scope-changed",
  sessionId,
  fileGeneration,
  timestamp: 0,
  ...selection,
});

interface World {
  readonly workspaces: SessionWorkspaces;
  readonly owners: Deferred<UiSessionActiveOwner>[];
  readonly saves: Deferred<UiGlobalSession>[];
  readonly refreshCatalog: ReturnType<typeof vi.fn>;
}

/** A daemon whose owner reads and saves wait until the test answers them. */
function setup(seed: UiWorkspaceSelection): World {
  const owners: Deferred<UiSessionActiveOwner>[] = [];
  const saves: Deferred<UiGlobalSession>[] = [];
  const refreshCatalog = vi.fn(() => Promise.resolve());
  const workspaces = new SessionWorkspaces(
    {
      sessionOwner: (): Promise<UiSessionActiveOwner> => {
        const answer = deferred<UiSessionActiveOwner>();
        owners.push(answer);
        return answer.promise;
      },
      updateSessionWorkspaces: (): Promise<UiGlobalSession> => {
        const answer = deferred<UiGlobalSession>();
        saves.push(answer);
        return answer.promise;
      },
      refreshCatalog,
    },
    "s",
    seed,
  );
  return { workspaces, owners, saves, refreshCatalog };
}

/** Opened and read once at generation g0: A primary, B additional. */
async function ready(): Promise<World> {
  const t = setup(pick("/a", "/b"));
  void t.workspaces.refresh();
  t.owners[0]?.resolve(owner("g0", pick("/a", "/b")));
  await flush();
  return t;
}

describe("SessionWorkspaces", () => {
  it("shows the seed, then the saved folders and which are unavailable", async () => {
    const t = setup(pick("/a"));
    expect(t.workspaces.getSnapshot().selection).toEqual(pick("/a"));
    void t.workspaces.refresh();
    t.owners[0]?.resolve(owner("g0", pick("/a", "/b"), ["/b"]));
    await flush();
    expect(t.workspaces.getSnapshot()).toEqual({
      selection: pick("/a", "/b"),
      unavailable: ["/b"],
      fileGeneration: "g0",
    });
  });

  it("applies another page's change at once and checks it", async () => {
    const t = await ready();
    t.workspaces.receive(event("g1", pick("/x"), "other-chat"));
    expect(t.owners).toHaveLength(1);
    t.workspaces.receive(event("g1", pick("/a")));
    expect(t.workspaces.getSnapshot().selection).toEqual(pick("/a"));
    expect(t.owners).toHaveLength(2);
    expect(t.refreshCatalog).not.toHaveBeenCalled();
    t.workspaces.receive(event("g2", pick("/b")));
    expect(t.refreshCatalog).toHaveBeenCalledOnce();
  });

  it("keeps the selection's identity when a reread finds nothing new", async () => {
    const t = await ready();
    const before = t.workspaces.getSnapshot().selection;
    void t.workspaces.refresh();
    t.owners[1]?.resolve(owner("g0", pick("/a", "/b")));
    await flush();
    expect(t.workspaces.getSnapshot().selection).toBe(before);
  });

  it("drops a read that a newer one replaced", async () => {
    const t = await ready();
    void t.workspaces.refresh();
    t.workspaces.receive(event("g1", pick("/a")));
    t.owners[2]?.resolve(owner("g1", pick("/a")));
    t.owners[1]?.resolve(owner("g0", pick("/a", "/b")));
    await flush();
    expect(t.workspaces.getSnapshot().selection).toEqual(pick("/a"));
  });

  it.each(["event first", "reply first"])(
    "treats its own save as one change: %s",
    async (order) => {
      const t = await ready();
      const result = t.workspaces.save(pick("/a", "/c"));
      const notify = (): void => {
        t.workspaces.receive(event("g1", pick("/a", "/c")));
      };
      if (order === "event first") notify();
      t.saves[0]?.resolve(saved("g1", pick("/a", "/c")));
      expect(await result).toEqual({ status: "saved" });
      if (order === "reply first") notify();
      expect(t.workspaces.getSnapshot()).toMatchObject({
        selection: pick("/a", "/c"),
        fileGeneration: "g1",
      });
    },
  );

  it("asks the server when a late reply disagrees with a newer change", async () => {
    const t = await ready();
    const result = t.workspaces.save(pick("/a", "/c"));
    t.workspaces.receive(event("g1", pick("/a", "/c")));
    t.workspaces.receive(event("g2", pick("/a")));
    t.saves[0]?.resolve(saved("g1", pick("/a", "/c")));
    await flush();
    t.owners.at(-1)?.resolve(owner("g2", pick("/a")));
    expect(await result).toEqual({ status: "changed", selection: pick("/a") });
    expect(t.workspaces.getSnapshot().selection).toEqual(pick("/a"));
  });

  it("stands by its save when it came after the other page's", async () => {
    const t = await ready();
    const result = t.workspaces.save(pick("/a", "/c"));
    t.workspaces.receive(event("g1", pick("/a")));
    t.saves[0]?.resolve(saved("g2", pick("/a", "/c")));
    await flush();
    t.owners.at(-1)?.resolve(owner("g2", pick("/a", "/c")));
    expect(await result).toEqual({ status: "saved" });
    expect(t.workspaces.getSnapshot().selection).toEqual(pick("/a", "/c"));
  });

  it("reports a refused save, or the other page's change if there was one", async () => {
    const t = await ready();
    const error = new Error("Directory is unavailable: /c");
    const refused = t.workspaces.save(pick("/a", "/c"));
    t.saves[0]?.reject(error);
    await flush();
    t.owners[1]?.resolve(owner("g0", pick("/a", "/b")));
    expect(await refused).toEqual({ status: "failed", error });

    const raced = t.workspaces.save(pick("/a", "/b", "/c"));
    t.workspaces.receive(event("g1", pick("/a")));
    t.saves[1]?.reject(error);
    await flush();
    t.owners.at(-1)?.resolve(owner("g1", pick("/a")));
    expect(await raced).toEqual({ status: "changed", selection: pick("/a") });
  });

  it("recognises a save whose reply was lost", async () => {
    const t = await ready();
    const result = t.workspaces.save(pick("/a", "/c"));
    t.saves[0]?.reject(new Error("Failed to fetch"));
    await flush();
    t.owners[1]?.resolve(owner("g1", pick("/a", "/c")));
    expect(await result).toEqual({ status: "saved" });
  });
});

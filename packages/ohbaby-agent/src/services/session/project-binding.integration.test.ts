import { createSessionWorkspaces } from "../../adapters/ui-runtime/session-workspaces.js";
import { createTestEnvironment } from "../../execution/testing.js";
import { inspectBoundary, recheckBoundary } from "../../sandbox/facts.js";
import { exactGrantKey } from "../../permission/matcher.js";
import { createSqliteGoalPersistence } from "../../goals/persistence.js";
import { createToolHost } from "../../execution/remote/host.test-utils.js";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBus } from "../../bus/index.js";
import { ensureDefaultDirectory } from "../../paths/index.js";
import { DatabasePromptSubmissionStore } from "../../runtime/prompt-scheduler/database-store.js";
import { closeDatabase, getDatabase, initDatabase } from "../database/index.js";
import { INITIAL_MIGRATIONS } from "../database/migrations.js";
import {
  createDatabaseSessionStore,
  clearDefaultDirectoryWorkspaceBindings,
  listKnownSessionWorkingDirectories,
  readSessionRow,
  writeSessionWorkspaceBinding,
} from "./database-store.js";
import { createSessionManager } from "./manager.js";
import {
  applySessionWorkspaceMove,
  commitSessionWorkspaceMove,
  planSessionWorkspaceMove,
  SessionWorkspaceMoveError,
} from "./workspace-move.js";
import type { SessionManager } from "./types.js";

let root: string;
let manager: SessionManager;

function createManager(): SessionManager {
  let clock = 1_000;
  return createSessionManager({
    bus: createBus(),
    store: createDatabaseSessionStore(),
    messageCleaner: { removeMessages: () => Promise.resolve() },
    projectResolver: {
      fromDirectory: (directory) => ({ id: "global", rootPath: directory }),
    },
    now: () => (clock += 10),
  });
}

beforeEach(async () => {
  root = await realpath(
    await mkdtemp(join(tmpdir(), "ohbaby-project-binding-")),
  );
  vi.stubEnv("OHBABY_HOME", join(root, ".ohbaby"));
  initDatabase({ dbPath: join(root, "agent.db") });
  manager = createManager();
});

afterEach(async () => {
  closeDatabase();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function queuePrompt(input: {
  readonly promptId: string;
  readonly sessionId: string;
  readonly scopeKey: string;
  readonly status?: string;
  readonly createdAt: number;
}): void {
  getDatabase()
    .prepare(
      `INSERT INTO prompt_submission
        (prompt_id, client_request_id, scope_key, session_id, user_message_id,
         text, status, created_at, updated_at, owner_id, owner_pid,
         accepted_at, admission_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'owner_a', ?, ?, ?)`,
    )
    .run(
      input.promptId,
      `request_${input.promptId}`,
      input.scopeKey,
      input.sessionId,
      `message_${input.promptId}`,
      `text ${input.promptId}`,
      input.status ?? "queued",
      input.createdAt,
      input.createdAt,
      process.pid,
      input.createdAt,
      input.createdAt,
    );
}

function moveErrorCode(operation: () => unknown): string | undefined {
  try {
    operation();
  } catch (error) {
    return error instanceof SessionWorkspaceMoveError ? error.code : undefined;
  }
  return undefined;
}

describe("session project binding", () => {
  it("leaves default-workspace sessions without a project and keeps subagents with their parent", async () => {
    const defaultDirectory = await ensureDefaultDirectory();
    const chat = await manager.create(defaultDirectory);
    const project = await manager.create("/repo/a");
    const child = await manager.create("/repo/a", { parentId: project.id });

    expect(chat.workspaceDirectory).toBeUndefined();
    expect(project.workspaceDirectory).toBe("/repo/a");
    expect(child.workspaceDirectory).toBe("/repo/a");
    expect(readSessionRow(getDatabase(), chat.id)?.workspaceDirectory).toBe(
      undefined,
    );
  });

  it("persists additional directories without indexing them or copying grants to children", async () => {
    const db = getDatabase();
    const root = await manager.create("/repo/a", {
      additionalWorkspaceDirectories: ["/repo/b", "/repo/c"],
    });
    await manager.update(root.id, { title: "edited" });
    await manager.recordWorkingDirectory(root.id, "/repo/a");
    expect(
      (await manager.get(root.id))?.additionalWorkspaceDirectories,
    ).toEqual(["/repo/b", "/repo/c"]);
    const child = await manager.create("/repo/a", { parentId: root.id });
    expect(child.additionalWorkspaceDirectories).toBeUndefined();
    expect(listKnownSessionWorkingDirectories(db)).toEqual(["/repo/a"]);
    expect(clearDefaultDirectoryWorkspaceBindings(db, ["/repo/a"])).toBe(2);
    expect(
      db
        .prepare(
          "SELECT workspace_directory, additional_workspace_directories FROM session WHERE id = ?",
        )
        .get(root.id),
    ).toEqual({
      workspace_directory: null,
      additional_workspace_directories: null,
    });
  });

  it("opens pre-037 sessions without inventing extra directories", () => {
    closeDatabase();
    const dbPath = join(root, "036.db");
    initDatabase({
      dbPath,
      migrations: INITIAL_MIGRATIONS.filter((m) => m.version < "037"),
    });
    getDatabase()
      .prepare(
        `INSERT INTO session
      (id, project_id, working_directory, workspace_directory, status, created_at, updated_at)
      VALUES ('legacy','global','/repo/a','/repo/a','active',1,1)`,
      )
      .run();
    closeDatabase();
    initDatabase({ dbPath });
    const session = readSessionRow(getDatabase(), "legacy");
    expect(session?.workspaceDirectory).toBe("/repo/a");
    expect(session?.additionalWorkspaceDirectories ?? []).toEqual([]);
  });

  it("backfills existing sessions once and keeps a later removal", () => {
    closeDatabase();
    const dbPath = join(root, "legacy.db");
    initDatabase({
      dbPath,
      migrations: INITIAL_MIGRATIONS.filter(
        (migration) => migration.version < "025",
      ),
    });
    getDatabase()
      .prepare(
        `INSERT INTO session (id, project_id, project_root, status, created_at, updated_at)
         VALUES ('legacy', 'global', '/repo/legacy', 'active', 1, 1)`,
      )
      .run();
    closeDatabase();

    initDatabase({ dbPath });
    const migrated = readSessionRow(getDatabase(), "legacy");
    expect(migrated?.workingDirectory).toBe("/repo/legacy");
    expect(migrated?.workspaceDirectory).toBe("/repo/legacy");

    writeSessionWorkspaceBinding(getDatabase(), "legacy", {}, 2);
    closeDatabase();
    initDatabase({ dbPath });
    expect(readSessionRow(getDatabase(), "legacy")?.workspaceDirectory).toBe(
      undefined,
    );
  });

  it("leaves a project for a named directory at the next turn", async () => {
    const session = await manager.create("/repo/a");

    const db = getDatabase();
    const leave = planSessionWorkspaceMove(session.id, null, db, "/default");
    expect(leave).toMatchObject({
      change: null,
      leaveTo: "/default",
      queueRoot: "/default",
    });
    const removed = await commitSessionWorkspaceMove(leave);
    expect(removed).toMatchObject({
      workingDirectory: "/repo/a",
      pendingWorkingDirectory: "/default",
    });
    expect(removed.workspaceDirectory).toBeUndefined();
    // Naming the directory it already runs in leaves nothing pending.
    const reset = await commitSessionWorkspaceMove(
      planSessionWorkspaceMove(session.id, null, db, "/repo/a"),
    );
    expect(reset.pendingWorkingDirectory).toBeUndefined();
    expect(planSessionWorkspaceMove(session.id, null, db).queueRoot).toBe(
      "/repo/a",
    );
  });

  it("moves to another project at the next turn and leaves a project keeping the directory", async () => {
    const session = await manager.create("/repo/a");

    const toB = planSessionWorkspaceMove(session.id, "/repo/b");
    expect(toB).toMatchObject({
      change: "/repo/b",
      queueRoot: "/repo/b",
      needsQueueHandover: false,
    });
    const moved = await commitSessionWorkspaceMove(toB);
    expect(moved).toMatchObject({
      id: session.id,
      workingDirectory: "/repo/a",
      workspaceDirectory: "/repo/b",
      pendingWorkingDirectory: "/repo/b",
    });

    // Leaving cancels the change that has not started and keeps /repo/a.
    const removed = await commitSessionWorkspaceMove(
      planSessionWorkspaceMove(session.id, null),
    );
    expect(removed.workingDirectory).toBe("/repo/a");
    expect(removed.workspaceDirectory).toBeUndefined();
    expect(removed.pendingWorkingDirectory).toBeUndefined();

    // Moving back to the directory it runs in needs no pending change.
    const back = planSessionWorkspaceMove(session.id, "/repo/a");
    const returned = await commitSessionWorkspaceMove(back);
    expect(returned.workspaceDirectory).toBe("/repo/a");
    expect(returned.pendingWorkingDirectory).toBeUndefined();
  });

  it("applies a pending directory only for the turn that runs there", async () => {
    const session = await manager.create("/repo/a");
    await commitSessionWorkspaceMove(
      planSessionWorkspaceMove(session.id, "/repo/b"),
    );

    const started = await manager.recordWorkingDirectory(session.id, "/repo/b");
    expect(started.workingDirectory).toBe("/repo/b");
    expect(started.pendingWorkingDirectory).toBeUndefined();
    expect(started.workspaceDirectory).toBe("/repo/b");

    // A newer target chosen while a turn starts elsewhere is kept.
    await commitSessionWorkspaceMove(
      planSessionWorkspaceMove(session.id, "/repo/c"),
    );
    const other = await manager.recordWorkingDirectory(session.id, "/repo/b");
    expect(other.pendingWorkingDirectory).toBe("/repo/c");
  });

  it("lists a moving session in both its current and target workspace", async () => {
    const session = await manager.create("/repo/a");
    await commitSessionWorkspaceMove(
      planSessionWorkspaceMove(session.id, "/repo/b"),
    );

    const inA = await manager.listByWorkingDirectory("/repo/a");
    const inB = await manager.listByWorkingDirectory("/repo/b");
    expect(inA.map((item) => item.id)).toEqual([session.id]);
    expect(inB.map((item) => item.id)).toEqual([session.id]);

    await manager.recordWorkingDirectory(session.id, "/repo/b");
    await expect(manager.listByWorkingDirectory("/repo/a")).resolves.toEqual(
      [],
    );
  });

  it("hands queued prompts to the target workspace in order and leaves started prompts alone", async () => {
    const session = await manager.create("/repo/a");
    queuePrompt({
      promptId: "p1",
      sessionId: session.id,
      scopeKey: "/repo/a",
      createdAt: 10,
    });
    queuePrompt({
      promptId: "p2",
      sessionId: session.id,
      scopeKey: "/repo/a",
      createdAt: 20,
    });
    queuePrompt({
      promptId: "running",
      sessionId: session.id,
      scopeKey: "/repo/a",
      status: "running",
      createdAt: 5,
    });

    const goals = createSqliteGoalPersistence(
      getDatabase(),
      Date.now,
      "source-owner",
    );
    await goals.append(session.id, {
      type: "create",
      goalId: "pending-goal",
      objective: "finish",
    });
    const plan = planSessionWorkspaceMove(session.id, "/repo/b");
    expect(plan.needsQueueHandover).toBe(true);

    const target = new DatabasePromptSubmissionStore({
      ownerId: "owner_b",
      ownerPid: process.pid,
    });
    await target.adoptQueuedSession({
      sessionId: session.id,
      scopeKey: "/repo/b",
      beforeAdopt: () => {
        applySessionWorkspaceMove(getDatabase(), plan, 99, "/repo/b");
      },
    });

    expect(goals.activeOwner?.(session.id)).toBeUndefined();
    const queued = await target.listQueued("/repo/b");
    expect(queued.map((prompt) => prompt.promptId)).toEqual(["p1", "p2"]);
    await expect(target.get("running")).resolves.toMatchObject({
      scopeKey: "/repo/a",
      status: "running",
    });
    expect(
      readSessionRow(getDatabase(), session.id)?.pendingWorkingDirectory,
    ).toBe("/repo/b");
  });

  describe.each([false, true])(
    "workspace selection with pending prompts=%s",
    (queued) => {
      const a = "/repo/a";
      const b = "/repo/b";
      const c = "/repo/c";
      const d = "/repo/d";
      it("refuses additional directories without a primary before any write", async () => {
        const chat = await manager.create(a);
        if (queued)
          queuePrompt({
            promptId: "p",
            sessionId: chat.id,
            scopeKey: a,
            createdAt: 10,
          });
        expect(() =>
          planSessionWorkspaceMove(chat.id, {
            workspaceDirectory: null,
            additionalWorkspaceDirectories: [b],
          }),
        ).toThrow("require a primary");
        expect(await manager.get(chat.id)).toEqual(chat);
      });

      it.each([
        [
          { workspaceDirectory: b, additionalWorkspaceDirectories: [a, c] },
          b,
          [a, c],
        ],
        [
          { workspaceDirectory: b, additionalWorkspaceDirectories: [c] },
          b,
          [c],
        ],
        [
          { workspaceDirectory: null, additionalWorkspaceDirectories: [] },
          undefined,
          [],
        ],
        [
          { workspaceDirectory: a, additionalWorkspaceDirectories: [d] },
          a,
          [d],
        ],
        [a, a, [b, c]],
        [b, b, [a, c]],
        [d, d, [b, c]],
        [null, undefined, []],
      ] as const)(
        "applies %j against the current selection",
        async (change, primary, extra) => {
          const session = await manager.create("/running");
          const db = getDatabase();
          writeSessionWorkspaceBinding(
            db,
            session.id,
            {
              workspaceDirectory: a,
              additionalWorkspaceDirectories: [b, c],
              pendingWorkingDirectory: a,
            },
            50,
          );
          if (queued)
            queuePrompt({
              promptId: "p",
              sessionId: session.id,
              scopeKey: a,
              createdAt: 51,
            });
          const plan = planSessionWorkspaceMove(session.id, change);
          expect(plan.needsQueueHandover).toBe(queued && primary !== a);
          const prompts = new DatabasePromptSubmissionStore({
            ownerId: "target",
            ownerPid: process.pid,
          });
          if (plan.needsQueueHandover) {
            await prompts.adoptQueuedSession({
              sessionId: session.id,
              scopeKey: plan.queueRoot,
              beforeAdopt: () => {
                applySessionWorkspaceMove(db, plan, 52, plan.queueRoot);
              },
            });
          } else await commitSessionWorkspaceMove(plan);
          const moved = readSessionRow(db, session.id);
          expect(moved?.workspaceDirectory).toEqual(primary);
          expect(moved?.additionalWorkspaceDirectories ?? []).toEqual(extra);
          expect(moved?.pendingWorkingDirectory).toBe(primary);
          if (queued)
            expect((await prompts.get("p"))?.scopeKey).toBe(
              primary ?? "/running",
            );
        },
      );
    },
  );

  it("recalculates legacy selection and pending directory after concurrent changes", async () => {
    const session = await manager.create("/repo/a");
    const db = getDatabase();
    const change = planSessionWorkspaceMove(session.id, "/repo/a");
    writeSessionWorkspaceBinding(
      db,
      session.id,
      {
        workspaceDirectory: "/repo/b",
        pendingWorkingDirectory: "/repo/b",
        additionalWorkspaceDirectories: ["/repo/c"],
      },
      55,
    );
    await manager.recordWorkingDirectory(session.id, "/repo/b");
    const moved = await commitSessionWorkspaceMove(change);
    expect(moved).toMatchObject({
      workspaceDirectory: "/repo/a",
      additionalWorkspaceDirectories: ["/repo/c"],
      workingDirectory: "/repo/b",
      pendingWorkingDirectory: "/repo/a",
    });
    const remove = planSessionWorkspaceMove(session.id, null);
    await manager.recordWorkingDirectory(session.id, "/repo/a");
    await expect(commitSessionWorkspaceMove(remove)).rejects.toMatchObject({
      code: "WORKSPACE_MOVE_STALE",
    });
    expect(readSessionRow(db, session.id)?.workspaceDirectory).toBe("/repo/a");
  });

  it("rolls back a stale direct commit and a mismatched queue owner without losing a newly queued message", async () => {
    const session = await manager.create("/repo/a");
    const db = getDatabase();
    const plan = planSessionWorkspaceMove(session.id, "/repo/b");
    queuePrompt({
      promptId: "p",
      sessionId: session.id,
      scopeKey: "/repo/a",
      createdAt: 10,
    });
    await expect(commitSessionWorkspaceMove(plan)).rejects.toMatchObject({
      code: "WORKSPACE_MOVE_STALE",
    });
    const nowQueued = planSessionWorkspaceMove(session.id, "/repo/b");
    const prompts = new DatabasePromptSubmissionStore({
      ownerId: "target",
      ownerPid: process.pid,
    });
    await expect(
      prompts.adoptQueuedSession({
        sessionId: session.id,
        scopeKey: "/wrong",
        beforeAdopt: () => {
          applySessionWorkspaceMove(db, nowQueued, 99, "/wrong");
        },
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_MOVE_STALE" });
    expect((await prompts.get("p"))?.scopeKey).toBe("/repo/a");
    expect(readSessionRow(db, session.id)).toEqual(session);
  });

  it("returns queued prompts to the kept directory when leaving before the change starts", async () => {
    const session = await manager.create("/repo/a");
    writeSessionWorkspaceBinding(
      getDatabase(),
      session.id,
      { workspaceDirectory: "/repo/b", pendingWorkingDirectory: "/repo/b" },
      50,
    );
    queuePrompt({
      promptId: "p1",
      sessionId: session.id,
      scopeKey: "/repo/b",
      createdAt: 60,
    });

    const leave = planSessionWorkspaceMove(session.id, null);
    expect(leave).toMatchObject({
      change: null,
      queueRoot: "/repo/a",
      needsQueueHandover: true,
    });
  });

  it("rejects moving subagent and archived sessions", async () => {
    const parent = await manager.create("/repo/a");
    const child = await manager.create("/repo/a", { parentId: parent.id });
    expect(() => planSessionWorkspaceMove(child.id, "/repo/b")).toThrow(
      SessionWorkspaceMoveError,
    );
    await manager.update(parent.id, { status: "archived" });
    expect(
      moveErrorCode(() => planSessionWorkspaceMove(parent.id, "/repo/b")),
    ).toBe("SESSION_ARCHIVED");
    expect(moveErrorCode(() => planSessionWorkspaceMove("missing", null))).toBe(
      "SESSION_NOT_FOUND",
    );
  });
});

it("S3 invalidates only removed directory grants, including remove/add between reads", async () => {
  const { id } = await manager.create(root);
  const w2 = join(root, "w2"),
    other = join(root, "other");
  const move = (
    ...dirs: string[]
  ): ReturnType<typeof commitSessionWorkspaceMove> =>
    commitSessionWorkspaceMove(
      planSessionWorkspaceMove(id, {
        workspaceDirectory: root,
        additionalWorkspaceDirectories: dirs,
      }),
    );
  await move(w2, other);
  const workspaces = await createSessionWorkspaces((key) =>
    readSessionRow(getDatabase(), key),
  ).bind(id);
  const env = createTestEnvironment({ workdir: root, workspaces });
  const inspect = (): ReturnType<typeof inspectBoundary> =>
    inspectBoundary(env, [
      { operation: "execute", original: join(w2, "s.sh") },
    ]);
  const first = await inspect();
  const key = (facts: typeof first): string | undefined =>
    exactGrantKey("bash", facts, env.fs.paths, "./w2/s.sh");
  expect(key(first)).toBeTruthy();
  await move(other, w2);
  expect(key(await inspect())).toEqual(key(first));
  await move(w2);
  expect((await recheckBoundary(env, first)).valid).toBe(true);
  await move();
  await move(w2);
  expect(key(await inspect())).not.toEqual(key(first));
  expect((await recheckBoundary(env, first)).valid).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "S3 forgets an approved additional workspace script after a real remove and re-add",
  async () => {
    const { id } = await manager.create(root);
    const scriptDir = join(root, "w2"),
      other = join(root, "unrelated");
    await mkdir(scriptDir);
    await mkdir(other);
    await writeFile(join(scriptDir, "task.sh"), "# fixture");
    const move = (
      ...dirs: string[]
    ): ReturnType<typeof commitSessionWorkspaceMove> =>
      commitSessionWorkspaceMove(
        planSessionWorkspaceMove(id, {
          workspaceDirectory: root,
          additionalWorkspaceDirectories: dirs,
        }),
      );
    await move(scriptDir, other);
    const workspaces = await createSessionWorkspaces((key) =>
      readSessionRow(getDatabase(), key),
    ).bind(id);
    const environment = createTestEnvironment({ workdir: root, workspaces });
    const h = createToolHost(root, { list: () => [] });
    const launched = vi.fn();
    vi.spyOn(h.registry, "start").mockImplementation(async (input) => {
      await input.beforeSpawn?.();
      launched();
      throw new Error("Intercepted before spawn");
    });
    const run = (call: string): ReturnType<typeof h.scheduler.execute> =>
      h.scheduler.execute({
        ...h.request(call, "bash", { command: "./w2/task.sh" }, id),
        environment,
      });
    const first = run("first");
    await expect.poll(() => h.manager.listPending().length).toBe(1);
    const approval = h.manager.listPending()[0];
    expect(approval.metadata.rememberable).toBe(true);
    h.manager.respond(id, approval.id, { type: "always" });
    await first;
    await move(other, scriptDir);
    await run("reordered");
    await move(scriptDir);
    await run("unrelated");
    expect(launched).toHaveBeenCalledTimes(3);
    await move();
    await move(scriptDir);
    const next = run("readded");
    await expect.poll(() => h.manager.listPending().length).toBe(1);
    h.manager.respond(id, h.manager.listPending()[0].id, { type: "reject" });
    expect((await next).status).toBe("rejected");
    expect(launched).toHaveBeenCalledTimes(3);
  },
  15000,
);

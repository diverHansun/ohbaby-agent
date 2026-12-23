import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
} from "../../services/database/index.js";
import { DatabasePromptSubmissionStore } from "./database-store.js";
import {
  PromptEditLeaseHeldError,
  PromptEditLeaseLostError,
  PromptNotQueuedError,
  PromptQueueFullError,
} from "./errors.js";

describe("DatabasePromptSubmissionStore", () => {
  let directory: string;
  let now: number;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "ohbaby-prompt-store-"));
    now = 100;
    initDatabase({
      dbPath: join(directory, "agent.db"),
      now: (): number => ++now,
    });
    getDatabase()
      .prepare(
        `INSERT INTO session
          (id, project_id, working_directory, title, status, created_at, updated_at, data)
         VALUES (?, ?, ?, ?, 'active', ?, ?, '{}')`,
      )
      .run("session_1", "project_1", "/workspace", "Test", now, now);
  });

  afterEach(async () => {
    closeDatabase();
    await rm(directory, { recursive: true, force: true });
  });

  it("keeps a queued prompt exclusive between turns until its process exits", async () => {
    const owner = new DatabasePromptSubmissionStore({ ownerPid: 1234 });
    let alive = true;
    const next = new DatabasePromptSubmissionStore({
      ownerPid: 5678,
      isOwnerAlive: (): boolean => alive,
    });
    const input = {
      promptId: "queued",
      clientRequestId: "request-a",
      scopeKey: "/workspace",
      sessionId: "session_1",
      userMessageId: "message-a",
      text: "first",
      maxQueuedPrompts: 100,
    };
    await owner.accept(input);
    const followUp = {
      ...input,
      promptId: "second",
      clientRequestId: "request-b",
      userMessageId: "message-b",
    };
    const occupied = {
      code: "SESSION_OCCUPIED",
      message: "This session is running in another window.",
    };
    await expect(next.accept(followUp)).rejects.toMatchObject(occupied);
    await expect(next.cancelQueued(input.promptId)).rejects.toMatchObject(
      occupied,
    );
    await expect(
      next.acquireEditLease(input.promptId, "other", 100),
    ).rejects.toMatchObject(occupied);
    expect(await next.get("second")).toBeUndefined();
    alive = false;
    expect(await next.recoverAllInterrupted()).toBe(1);
    expect((await next.get(input.promptId))?.status).toBe("retained");
    expect((await next.accept(followUp)).inserted).toBe(true);
  });

  it.each([
    "queued",
    "starting",
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "interrupted",
  ] as const)(
    "detects %s receipt existence only in its exact scope and session",
    async (status) => {
      const store = new DatabasePromptSubmissionStore();
      expect(await store.hasForSession("/workspace", "session_1")).toBe(false);
      await store.accept({
        promptId: "receipt",
        clientRequestId: "receipt-request",
        scopeKey: "/workspace",
        sessionId: "session_1",
        userMessageId: "future-message",
        text: "hello",
        maxQueuedPrompts: 100,
      });
      if (status === "cancelled") await store.cancelQueued("receipt");
      else if (status !== "queued") {
        await store.claim("receipt");
        if (status === "running") await store.markRunning("receipt", "run_1");
        else if (status === "interrupted")
          await store.recoverAllInterrupted({
            scopeKey: "/workspace",
            includeCurrentOwner: true,
          });
        else if (status === "succeeded")
          await store.finish("receipt", { status });
        else if (status === "failed")
          await store.finish("receipt", {
            status,
            error: {
              code: "FIXTURE",
              message: "failed",
              source: "runtime",
              retryable: false,
            },
          });
      }
      expect((await store.get("receipt"))?.status).toBe(status);
      expect(await store.hasUnfinishedForSession("session_1")).toBe(
        ["queued", "starting", "running"].includes(status),
      );
      expect(await store.hasUnfinishedForSession("other-session")).toBe(false);
      expect(await store.hasForSession("/workspace", "session_1")).toBe(true);
      expect(await store.hasForSession("/other", "session_1")).toBe(false);
      expect(await store.hasForSession("/workspace", "other-session")).toBe(
        false,
      );
    },
  );

  it("selects only session active prompts and bounded history associations", async () => {
    const store = new DatabasePromptSubmissionStore({
      now: (): number => ++now,
    });
    for (const id of ["active", "run", "message", "old", "other-scope"]) {
      await store.accept({
        clientRequestId: id,
        promptId: id,
        sessionId: "session_1",
        scopeKey: id === "other-scope" ? "/other" : "/workspace",
        text: id,
        userMessageId: `message_${id}`,
        maxQueuedPrompts: 100,
      });
      if (id !== "active") {
        await store.claim(id);
        await store.markRunning(id, `run_${id}`);
        await store.finish(id, {
          status: "succeeded",
          expectedRunId: `run_${id}`,
        });
      }
    }
    expect(
      (await store.listForSession("/workspace", "session_1")).map(
        (p) => p.promptId,
      ),
    ).toEqual(["active"]);
    expect(
      (
        await store.listForSession("/workspace", "session_1", {
          messageIds: ["message_message", "message_other-scope"],
          runIds: ["run_run"],
        })
      ).map((p) => p.promptId),
    ).toEqual(["active", "run", "message"]);
    expect(
      await store.listForSession("/workspace", "missing", {
        runIds: ["run_run"],
      }),
    ).toEqual([]);
    expect(
      (
        await store.listForSession("/workspace", "session_1", {
          messageIds: [
            ...Array.from(
              { length: 40_000 },
              (_, index) => `unknown_${String(index)}`,
            ),
            "message_message",
          ],
        })
      ).map((p) => p.promptId),
    ).toEqual(["active", "message"]);
  });

  it("persists edit, cancel, claim and recovery transitions", async () => {
    const store = new DatabasePromptSubmissionStore({
      now: (): number => ++now,
    });
    const first = await store.accept({
      clientRequestId: "request_1",
      maxQueuedPrompts: 100,
      promptId: "prompt_1",
      scopeKey: "/workspace",
      sessionId: "session_1",
      text: "before",
      userMessageId: "message_1",
    });
    const lease = await store.acquireEditLease(
      first.record.promptId,
      "client_1",
      60_000,
    );
    const edited = await store.commitEdit(
      first.record.promptId,
      lease.editLeaseId,
      "after",
    );
    expect(edited).toMatchObject({ text: "after", status: "queued" });
    const claimed = await store.claim(first.record.promptId);
    expect(claimed?.status).toBe("starting");
    await expect(
      store.cancelQueued(first.record.promptId),
    ).rejects.toBeInstanceOf(PromptNotQueuedError);
    await store.markRunning(first.record.promptId, "run_1");

    expect(
      await store.recoverAllInterrupted({
        scopeKey: "/workspace",
        includeCurrentOwner: true,
      }),
    ).toBe(1);
    expect(await store.get(first.record.promptId)).toMatchObject({
      runId: "run_1",
      status: "interrupted",
      text: "after",
    });
  });

  it("recovers all active submissions once at daemon startup and reports queued scopes", async () => {
    getDatabase()
      .prepare(
        `INSERT INTO session
          (id, project_id, working_directory, title, status, created_at, updated_at, data)
         VALUES (?, ?, ?, ?, 'active', ?, ?, '{}')`,
      )
      .run("session_2", "project_2", "/workspace-2", "Test 2", now, now);
    const store = new DatabasePromptSubmissionStore({
      now: (): number => ++now,
    });
    const running = await store.accept({
      clientRequestId: "request_running",
      maxQueuedPrompts: 100,
      promptId: "prompt_running",
      scopeKey: "/workspace",
      sessionId: "session_1",
      text: "running",
      userMessageId: "message_running",
    });
    await store.claim(running.record.promptId);
    await store.markRunning(running.record.promptId, "run_running");
    await store.accept({
      clientRequestId: "request_queued",
      maxQueuedPrompts: 100,
      promptId: "prompt_queued",
      scopeKey: "/workspace-2",
      sessionId: "session_2",
      text: "queued",
      userMessageId: "message_queued",
    });

    const liveStore = new DatabasePromptSubmissionStore({
      isOwnerAlive: (pid): boolean => pid === 42,
      now: (): number => ++now,
      ownerId: "live-owner",
      ownerPid: 42,
    });
    const live = await liveStore.accept({
      clientRequestId: "request_live",
      maxQueuedPrompts: 100,
      promptId: "prompt_live",
      scopeKey: "/workspace-2",
      sessionId: "session_2",
      text: "live",
      userMessageId: "message_live",
    });
    await liveStore.claim(live.record.promptId);

    expect(await liveStore.recoverAllInterrupted()).toBe(2);
    expect(await store.get(running.record.promptId)).toMatchObject({
      status: "interrupted",
    });
    expect(await store.get(live.record.promptId)).toMatchObject({
      ownerId: "live-owner",
      ownerPid: 42,
      status: "starting",
    });
    expect(await store.get("prompt_queued")).toMatchObject({
      status: "retained",
    });
    await expect(store.listScopesWithQueued()).resolves.toEqual([]);
  });

  it("enforces the durable queued-record limit inside the acceptance transaction", async () => {
    const store = new DatabasePromptSubmissionStore({
      now: (): number => ++now,
    });
    for (let index = 0; index < 100; index += 1) {
      await store.accept({
        clientRequestId: `request_${String(index)}`,
        maxQueuedPrompts: 100,
        promptId: `prompt_${String(index)}`,
        scopeKey: "/workspace",
        sessionId: "session_1",
        text: `queued ${String(index)}`,
        userMessageId: `message_${String(index)}`,
      });
    }
    await expect(
      store.accept({
        clientRequestId: "request_overflow",
        maxQueuedPrompts: 100,
        promptId: "prompt_overflow",
        scopeKey: "/workspace",
        sessionId: "session_1",
        text: "overflow",
        userMessageId: "message_overflow",
      }),
    ).rejects.toBeInstanceOf(PromptQueueFullError);
  });

  it("terminally fails queued records when their recovered workspace is unavailable", async () => {
    const store = new DatabasePromptSubmissionStore({
      now: (): number => ++now,
    });
    const queued = await store.accept({
      clientRequestId: "request_unavailable",
      maxQueuedPrompts: 100,
      promptId: "prompt_unavailable",
      scopeKey: "/missing-workspace",
      sessionId: "session_1",
      text: "queued",
      userMessageId: "message_unavailable",
    });
    await expect(
      store.failQueuedScope("/missing-workspace", {
        code: "WORKSPACE_UNAVAILABLE",
        message: "workspace unavailable",
        retryable: true,
        source: "runtime",
      }),
    ).resolves.toBe(1);
    await expect(store.get(queued.record.promptId)).resolves.toMatchObject({
      error: { code: "WORKSPACE_UNAVAILABLE" },
      status: "failed",
    });
  });

  it("deduplicates requests and persists a renewable edit lease", async () => {
    const store = new DatabasePromptSubmissionStore({ now: (): number => now });
    const input = {
      clientRequestId: "request_idempotent",
      maxQueuedPrompts: 100,
      promptId: "prompt_idempotent",
      scopeKey: "/workspace",
      sessionId: "session_1",
      text: "before",
      userMessageId: "message_idempotent",
    } as const;
    const first = await store.accept(input);
    const duplicate = await store.accept({
      ...input,
      promptId: "prompt_duplicate",
      userMessageId: "message_duplicate",
    });
    expect(first.inserted).toBe(true);
    expect(duplicate).toMatchObject({
      inserted: false,
      record: { promptId: "prompt_idempotent" },
    });

    const lease = await store.acquireEditLease(
      "prompt_idempotent",
      "client_1",
      60,
    );
    await expect(store.claim("prompt_idempotent")).resolves.toBeNull();
    await expect(
      store.acquireEditLease("prompt_idempotent", "client_2", 60),
    ).rejects.toBeInstanceOf(PromptEditLeaseHeldError);
    await expect(
      store.cancelQueued("prompt_idempotent"),
    ).rejects.toBeInstanceOf(PromptEditLeaseHeldError);
    await expect(
      store.releaseEditLease("prompt_idempotent", "wrong_lease"),
    ).rejects.toBeInstanceOf(PromptEditLeaseLostError);
    await expect(
      store.renewEditLease(
        "prompt_idempotent",
        lease.editLeaseId,
        "client_2",
        60,
      ),
    ).rejects.toBeInstanceOf(PromptEditLeaseLostError);
    await expect(
      store.releaseEditLease(
        "prompt_idempotent",
        lease.editLeaseId,
        "client_2",
      ),
    ).rejects.toBeInstanceOf(PromptEditLeaseLostError);
    const renewed = await store.renewEditLease(
      "prompt_idempotent",
      lease.editLeaseId,
      "client_1",
      60,
    );
    expect(renewed.ownerClientId).toBe("client_1");
    const edited = await store.commitEdit(
      "prompt_idempotent",
      lease.editLeaseId,
      "after",
      "client_1",
    );
    expect(edited).toMatchObject({ text: "after", editLeaseId: undefined });
    const expiring = await store.acquireEditLease(
      "prompt_idempotent",
      "client_1",
      60,
    );
    now = expiring.expiresAt;
    await expect(
      store.commitEdit("prompt_idempotent", expiring.editLeaseId, "too late"),
    ).rejects.toBeInstanceOf(PromptEditLeaseLostError);
  });
});

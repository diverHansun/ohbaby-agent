import type { Message, MessageWithParts } from "../../core/message/types.js";
import { subscribeRunSteer } from "./steer-subscription.js";
import { buildRuntimeInputMessage } from "../../core/message/index.js";
import { WorkspacePromptScheduler } from "./scheduler.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  initDatabase,
  getDatabase,
  closeDatabase,
  schema,
} from "../../services/database/index.js";
import {
  createDatabaseRunLedger,
  createInMemoryRunLedger,
} from "../run-ledger/index.js";
import {
  createDatabaseMessageStore,
  createInMemoryMessageStore,
  createMessageManager,
} from "../../core/message/index.js";
import { createBus } from "../../bus/index.js";
import { DatabasePromptSubmissionStore } from "./database-store.js";
import { InMemoryPromptSubmissionStore } from "./in-memory-store.js";
import {
  DatabaseCurrentRunInputStore,
  InMemoryCurrentRunInputStore,
  type CurrentRunInputRecord,
  type SteerQueuedPromptOutcome,
  type SteerQueuedPromptResult,
} from "./current-run-inputs.js";
function requireSteered(
  result: SteerQueuedPromptOutcome,
): SteerQueuedPromptResult {
  if (result.status !== "steered")
    throw new Error(`Unexpected steer result: ${result.reason}`);
  return result;
}
const dirs: string[] = [];
afterEach(async () => {
  closeDatabase();
  await Promise.all(
    dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
for (const backend of ["memory", "sqlite"] as const)
  describe(`${backend} current-run inputs`, () => {
    // Fixture return shape follows the selected persistence implementation.
    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async function fixture(skillName?: string) {
      if (backend === "sqlite") {
        const dir = await mkdtemp(join(tmpdir(), "run-inputs-"));
        dirs.push(dir);
        initDatabase({ dbPath: join(dir, "agent.db") });
        getDatabase()
          .prepare(
            `INSERT INTO ${schema.session.tableName} (id,project_id,working_directory,agent,title,status,created_at,updated_at,message_count,data) VALUES ('session','project','/repo','default','test','active',1,1,0,'{}')`,
          )
          .run();
      }
      const ledger =
        backend === "sqlite"
          ? createDatabaseRunLedger({ db: getDatabase() })
          : createInMemoryRunLedger();
      const queue =
        backend === "sqlite"
          ? new DatabasePromptSubmissionStore({ db: getDatabase() })
          : new InMemoryPromptSubmissionStore();
      const messageStore =
        backend === "sqlite"
          ? createDatabaseMessageStore({ db: getDatabase() })
          : createInMemoryMessageStore();
      const messages = createMessageManager({
        bus: createBus(),
        store: messageStore,
      });
      const inputs =
        backend === "sqlite"
          ? new DatabaseCurrentRunInputStore({ db: getDatabase() })
          : new InMemoryCurrentRunInputStore({
              runLedger: ledger,
              promptStore: queue as InMemoryPromptSubmissionStore,
              messageManager: messages,
            });
      await ledger.createPending({
        runId: "run-a",
        sessionId: "session",
        triggerSource: "user",
      });
      await ledger.markRunning("run-a");
      await queue.accept({
        promptId: "queued",
        clientRequestId: "submit",
        scopeKey: "workspace",
        sessionId: "session",
        userMessageId: "reserved-message",
        text: "Change the plan",
        namingSource: skillName
          ? { skillName, request: "change", ...{ skillBodyExpanded: true } }
          : undefined,
        maxQueuedPrompts: 10,
      });
      const steer = {
        promptId: "queued",
        expectedRunId: "run-a",
        clientRequestId: "steer-request",
        sessionId: "session",
        scopeKey: "workspace",
      };
      return { ledger, queue, messages, messageStore, inputs, steer };
    }
    it("interrupts a wait only for new user steer, not task results or input bookkeeping", async () => {
      const f = await fixture();
      const wake = vi.fn();
      const dispose = await subscribeRunSteer(f.inputs, "run-a", wake);
      try {
        await f.inputs.acceptRuntimeInput({
          inputId: "bg",
          runId: "run-a",
          sessionId: "session",
          source: "background-task-result",
          sourceId: "batch",
          message: buildRuntimeInputMessage({
            messageId: "bg-message",
            sessionId: "session",
            agent: "default",
            createdAt: 1,
            origin: {
              kind: "background-task-result",
              inputId: "bg",
              targetRunId: "run-a",
              sourceId: "batch",
            },
            text: "result",
          }),
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(wake).not.toHaveBeenCalled();
        await f.inputs.steerQueued(f.steer);
        await vi.waitFor(() => {
          expect(wake).toHaveBeenCalledTimes(1);
        });
        await f.inputs.close("run-a", "done");
        expect(wake).toHaveBeenCalledTimes(1);
      } finally {
        dispose();
      }
    });
    it("ignores old steers and closes the read/subscription registration race", async () => {
      const f = await fixture();
      const wake = vi.fn();
      const original = f.inputs.subscribe.bind(f.inputs);
      let accepting: Promise<unknown> | undefined;
      vi.spyOn(f.inputs, "subscribe").mockImplementationOnce(
        (runId, listener) => {
          accepting = f.inputs.steerQueued(f.steer);
          return original(runId, listener);
        },
      );
      const dispose = await subscribeRunSteer(f.inputs, "run-a", wake);
      await accepting;
      await vi.waitFor(() => {
        expect(wake).toHaveBeenCalledTimes(1);
      });
      dispose();
      const oldWake = vi.fn();
      const controller = new AbortController();
      const disposeOld = await subscribeRunSteer(
        f.inputs,
        "run-a",
        oldWake,
        controller.signal,
      );
      controller.abort();
      await f.inputs.close("run-a", "done");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(oldWake).not.toHaveBeenCalled();
      disposeOld();
    });
    it("recovers confirmation from a later successful attempt after the input was closed", async () => {
      const f = await fixture();
      const { receipt } = requireSteered(await f.inputs.steerQueued(f.steer));
      for (const [index, outcome] of ["error", "success"].entries()) {
        const id = `attempt-${String(index)}`;
        await f.messages.createMessage({
          id,
          sessionId: "session",
          runId: "run-a",
          role: "assistant",
          agent: "default",
        });
        const request = {
          requestId: id,
          messageId: id,
          runId: "run-a",
          purpose: "agent-step" as const,
          step: 1,
          attempt: index + 1,
          startedAt: index + 1,
          outcome: "running" as const,
          inputIds: [receipt.inputId],
        };
        await f.inputs.admitRequestAttempt(request);
        await f.messages.updateMessage(id, {
          modelRequests: [
            {
              ...request,
              outcome: outcome as "error" | "success",
              endedAt: index + 2,
            },
          ],
        });
      }
      await f.inputs.close("run-a", "process-interrupted");
      const reader =
        backend === "sqlite"
          ? new DatabaseCurrentRunInputStore({ db: getDatabase() })
          : f.inputs;
      expect(
        (await reader.getInput(receipt.inputId))?.processedRequestId,
      ).toBeUndefined();
      expect(
        await reader.reconcileRequestSuccess(receipt.inputId),
      ).toMatchObject({
        firstAttemptRequestId: "attempt-0",
        processedRequestId: "attempt-1",
      });
      expect(
        await reader.reconcileRequestSuccess(receipt.inputId),
      ).toMatchObject({ processedRequestId: "attempt-1" });
    });
    it("persists slash provenance on the actual steer body across store reopen", async () => {
      const f = await fixture("review");
      const result = requireSteered(await f.inputs.steerQueued(f.steer));
      expect(result.message.parts[0]?.metadata?.skillUsage).toEqual({
        name: "review",
        source: "slash",
      });
      const reopened =
        backend === "sqlite"
          ? createMessageManager({
              bus: createBus(),
              store: createDatabaseMessageStore({ db: getDatabase() }),
            })
          : f.messages;
      const messages = await reopened.listByIds("session", [
        result.message.info.id,
      ]);
      expect(messages[0]?.parts[0]?.metadata?.skillUsage).toEqual({
        name: "review",
        source: "slash",
      });
      expect(
        requireSteered(await f.inputs.steerQueued(f.steer)).message.parts,
      ).toEqual(messages[0]?.parts);
    });
    it("keeps a public naming hint separate from trusted slash body provenance", async () => {
      const f = await fixture();
      await f.queue.accept({
        promptId: "hint",
        clientRequestId: "hint",
        scopeKey: "workspace",
        sessionId: "session",
        userMessageId: "hint-message",
        text: "ordinary",
        namingSource: { skillName: "review", request: "ordinary" },
        maxQueuedPrompts: 10,
      });
      const result = requireSteered(
        await f.inputs.steerQueued({
          ...f.steer,
          promptId: "hint",
          clientRequestId: "hint-steer",
        }),
      );
      expect(result.message.parts[0]?.metadata?.skillUsage).toBeUndefined();
    });
    it("clears slash provenance when queued body is edited before steering", async () => {
      const f = await fixture("review");
      const lease = await f.queue.acquireEditLease("queued", "editor", 10000);
      await f.queue.commitEdit(
        "queued",
        lease.editLeaseId,
        "replacement",
        "editor",
      );
      const result = requireSteered(await f.inputs.steerQueued(f.steer));
      expect(result.message.parts[0]?.metadata?.skillUsage).toBeUndefined();
    });
    it("reads pending and closed Steer candidates without mutating records or waking execution", async () => {
      const f = await fixture();
      const { receipt } = requireSteered(await f.inputs.steerQueued(f.steer));
      expect(await f.inputs.listUnconsumedSteers("session")).toMatchObject([
        { inputId: receipt.inputId },
      ]);
      const wake = vi.fn();
      const unsubscribe = f.inputs.subscribe("run-a", wake);
      await f.inputs.close("run-a", "user-stop");
      wake.mockClear();
      const before = await f.inputs.getInput(receipt.inputId);
      const reader =
        backend === "sqlite"
          ? new DatabaseCurrentRunInputStore({ db: getDatabase() })
          : f.inputs;
      expect(await reader.listUnconsumedSteers("session")).toMatchObject([
        { inputId: receipt.inputId },
      ]);
      expect(await reader.listUnconsumedSteers("other")).toEqual([]);
      expect(await reader.listUnconsumedSteers("session")).toMatchObject([
        { inputId: receipt.inputId },
      ]);
      expect(await reader.getInput(receipt.inputId)).toEqual(before);
      expect(wake).not.toHaveBeenCalled();
      unsubscribe();
    });
    it.each(["error", "aborted"] as const)(
      "retains attempted unconfirmed Steer after a request ended with %s",
      async (outcome) => {
        const f = await fixture();
        const { receipt } = requireSteered(await f.inputs.steerQueued(f.steer));
        await f.messages.createMessage({
          id: "assistant-unsent",
          role: "assistant",
          agent: "default",
          runId: "run-a",
          sessionId: "session",
        });
        const request = {
          requestId: "failed-transport",
          runId: "run-a",
          messageId: "assistant-unsent",
          step: 1,
          attempt: 1,
          purpose: "agent-step" as const,
          startedAt: 1,
          outcome: "running" as const,
          inputIds: [receipt.inputId],
        };
        await f.inputs.admitRequestAttempt(request);
        await f.messages.updateMessage("assistant-unsent", {
          modelRequests: [{ ...request, outcome, endedAt: 2 }],
        });
        await f.inputs.close("run-a", "user-stop");
        expect(
          (await f.inputs.getInput(receipt.inputId))?.processedRequestId,
        ).toBeUndefined();
        expect(
          (await f.inputs.getInput(receipt.inputId))?.firstAttemptRequestId,
        ).toBe(request.requestId);
        expect(await f.inputs.listUnconsumedSteers("session")).toMatchObject([
          { inputId: receipt.inputId },
        ]);
      },
    );

    it("atomically converts the queued receipt with original message identity and idempotent receipt", async () => {
      const f = await fixture();
      const first = requireSteered(await f.inputs.steerQueued(f.steer));
      expect(first.receipt).toMatchObject({
        acceptedTargetRunId: "run-a",
        userMessageId: "reserved-message",
      });
      expect(await f.inputs.steerQueued(f.steer)).toEqual(first);
      const exported = await f.queue.get("queued");
      Object.assign(exported?.steerReceipt ?? {}, {
        acceptedTargetRunId: "foreign-run",
      });
      expect(
        (await f.queue.get("queued"))?.steerReceipt?.acceptedTargetRunId,
      ).toBe("run-a");
      expect(await f.inputs.steerQueued(f.steer)).toEqual(first);
      expect((await f.queue.get("queued"))?.status).toBe("steered");
      expect(await f.queue.claim("queued")).toBeNull();
      const messages = await f.messages.listBySession("session");
      expect(messages).toHaveLength(1);
      expect(messages[0].info.runtimeInput?.inputId).toBe(
        first.receipt.inputId,
      );
      expect(messages[0].parts).toMatchObject([{ text: "Change the plan" }]);
      await expect(
        f.inputs.steerQueued({ ...f.steer, expectedRunId: "run-b" }),
      ).rejects.toThrow(/conflict/i);
      expect(await f.inputs.tryCloseForCompletion("run-a")).toBe(false);
    });
    it("positions only newly admitted inputs in acceptance order across attempts on a frozen clock", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
      try {
        const f = await fixture();
        const { receipt } = requireSteered(await f.inputs.steerQueued(f.steer));
        const appendReply = (id: string): Promise<Message> =>
          f.messages.createMessage({
            id,
            appendToHistory: true,
            sessionId: "session",
            runId: "run-a",
            role: "assistant",
            agent: "default",
          });
        const acceptTask = (id: string): Promise<CurrentRunInputRecord> =>
          f.inputs.acceptRuntimeInput({
            inputId: id,
            runId: "run-a",
            sessionId: "session",
            source: "background-task-result",
            sourceId: id,
            message: buildRuntimeInputMessage({
              messageId: id,
              sessionId: "session",
              agent: "default",
              createdAt: 1,
              origin: {
                kind: "background-task-result",
                inputId: id,
                targetRunId: "run-a",
                sourceId: id,
              },
              text: "ready",
            }),
          });
        await acceptTask("task-1");
        await f.queue.accept({
          promptId: "second",
          clientRequestId: "submit-2",
          scopeKey: "workspace",
          sessionId: "session",
          userMessageId: "steer-2",
          text: "more",
          maxQueuedPrompts: 10,
        });
        const second = requireSteered(
          await f.inputs.steerQueued({
            ...f.steer,
            promptId: "second",
            clientRequestId: "steer-2",
          }),
        );
        const request = {
          runId: "run-a",
          step: 1,
          attempt: 1,
          purpose: "agent-step" as const,
          startedAt: 1000,
          outcome: "running" as const,
          inputIds: [receipt.inputId, "task-1", second.receipt.inputId],
          requestId: "attempt-1",
          messageId: "reply-1",
        };
        const observer =
          vi.fn<(messages: readonly MessageWithParts[]) => void>();
        f.inputs.setRequestCommitObserver(observer);
        await appendReply("previous");
        await appendReply("reply-1");
        await f.inputs.admitRequestAttempt(request);
        const history = (): Promise<readonly [string, number][]> =>
          f.messages
            .listBySession("session")
            .then((rows) =>
              rows.map(({ info }) => [info.id, info.time.created]),
            );
        const first = await history();
        expect(first.map(([id]) => id)).toEqual([
          "previous",
          "reserved-message",
          "task-1",
          "steer-2",
          "reply-1",
        ]);
        expect(observer.mock.calls[0]?.[0].map(({ info }) => info.id)).toEqual([
          "reserved-message",
          "task-1",
          "steer-2",
          "reply-1",
        ]);
        clock.mockReturnValue(999);
        await acceptTask("task-2");
        await appendReply("reply-2");
        await f.inputs.admitRequestAttempt({
          ...request,
          requestId: "attempt-2",
          messageId: "reply-2",
          inputIds: [...request.inputIds, "task-2"],
        });
        await f.messages.updateMessage("reply-2", {
          time: { completed: 1001 },
        });
        await f.messages.createMessage({
          id: "next-turn",
          appendToHistory: true,
          sessionId: "session",
          role: "user",
          agent: "default",
        });
        const next = await history();
        expect(next.slice(0, first.length)).toEqual(first);
        expect(next.slice(first.length).map(([id]) => id)).toEqual([
          "task-2",
          "reply-2",
          "next-turn",
        ]);
        for (let i = 1; i < next.length; i++)
          expect(next[i][1]).toBeGreaterThan(next[i - 1][1]);
        if (backend === "sqlite")
          expect(
            getDatabase()
              .prepare<{ id: string; created_at: number }>(
                "SELECT id,created_at FROM message ORDER BY created_at",
              )
              .all()
              .map((row) => [row.id, row.created_at]),
          ).toEqual(next);
      } finally {
        clock.mockRestore();
      }
    });
    if (backend === "sqlite")
      it("rolls back positions, membership and notification together when the second position write fails", async () => {
        const f = await fixture();
        const { receipt } = requireSteered(await f.inputs.steerQueued(f.steer));
        await f.inputs.acceptRuntimeInput({
          inputId: "result",
          runId: "run-a",
          sessionId: "session",
          source: "subagent-result",
          sourceId: "result",
          message: buildRuntimeInputMessage({
            messageId: "result",
            sessionId: "session",
            agent: "default",
            createdAt: 1,
            text: "child done",
            origin: {
              kind: "subagent-result",
              sourceId: "result",
              inputId: "result",
              targetRunId: "run-a",
            },
          }),
        });
        await f.messages.createMessage({
          id: "reply",
          role: "assistant",
          runId: "run-a",
          sessionId: "session",
          agent: "default",
        });
        const request = {
          runId: "run-a",
          messageId: "reply",
          requestId: "request",
          step: 1,
          attempt: 1,
          purpose: "agent-step" as const,
          outcome: "running" as const,
          startedAt: 1,
          inputIds: [receipt.inputId, "result"],
        };
        const db = getDatabase();
        const original = await f.messages.listBySession("session");
        db.exec(
          "CREATE TRIGGER fail_second_position BEFORE UPDATE OF created_at ON message WHEN NEW.id='result' BEGIN SELECT RAISE(ABORT,'second position'); END",
        );
        const observer = vi.fn();
        f.inputs.setRequestCommitObserver(observer);
        await expect(f.inputs.admitRequestAttempt(request)).rejects.toThrow(
          "second position",
        );
        expect(observer).not.toHaveBeenCalled();
        expect(await f.messages.listBySession("session")).toEqual(original);
        expect(
          (await f.inputs.listByRun("run-a")).map(
            (r) => r.firstAttemptRequestId,
          ),
        ).toEqual([undefined, undefined]);
        expect(
          db.prepare("SELECT 1 FROM current_run_request_owner").get(),
        ).toBeUndefined();
        db.exec("DROP TRIGGER fail_second_position");
        await f.inputs.admitRequestAttempt(request);
        expect(observer).toHaveBeenCalledOnce();
        expect(
          (await f.messages.listBySession("session")).map((m) => m.info.id),
        ).toEqual(["reserved-message", "result", "reply"]);
      });
    it("makes normal finish and acceptance mutually exclusive and rejects active leases", async () => {
      const f = await fixture();
      const lease = await f.queue.acquireEditLease("queued", "editor", 60000);
      await expect(f.inputs.steerQueued(f.steer)).rejects.toThrow(/lease/i);
      await f.queue.releaseEditLease("queued", lease.editLeaseId, "editor");
      expect(await f.inputs.tryCloseForCompletion("run-a")).toBe(true);
      await expect(f.inputs.steerQueued(f.steer)).resolves.toMatchObject({
        status: "not-steered",
        reason: "target-unavailable",
      });
      expect((await f.queue.get("queued"))?.status).toBe("queued");
      expect(await f.messages.listBySession("session")).toHaveLength(0);
    });
    it("seals final-step Steer admission without closing already accepted inputs or request delivery", async () => {
      const f = await fixture();
      const first = requireSteered(await f.inputs.steerQueued(f.steer));
      await f.queue.accept({
        promptId: "late",
        clientRequestId: "late-submit",
        scopeKey: "workspace",
        sessionId: "session",
        userMessageId: "late-message",
        text: "too late",
        maxQueuedPrompts: 10,
      });
      await f.inputs.sealSteer("run-a");
      const reader =
        backend === "sqlite"
          ? new DatabaseCurrentRunInputStore({ db: getDatabase() })
          : f.inputs;
      await expect(
        reader.steerQueued({
          ...f.steer,
          promptId: "late",
          clientRequestId: "late-steer",
        }),
      ).resolves.toMatchObject({
        status: "not-steered",
        reason: "target-sealed",
      });
      expect((await f.queue.get("late"))?.status).toBe("queued");
      expect(await reader.listPending("run-a")).toMatchObject([
        { inputId: first.receipt.inputId },
      ]);
      expect(await reader.steerQueued(f.steer)).toEqual(first);
      expect((await f.ledger.get("run-a"))?.status).toBe("running");
      expect(await reader.getMessages("run-a")).toHaveLength(1);
    });
    it("freezes attempt membership, excludes late input, preserves unsent input after stop and filters it from later history", async () => {
      const f = await fixture();
      const { receipt } = requireSteered(await f.inputs.steerQueued(f.steer));
      await f.messages.createMessage({
        id: "assistant",
        role: "assistant",
        agent: "default",
        runId: "run-a",
        sessionId: "session",
      });
      const attempt = {
        requestId: "request-a",
        runId: "run-a",
        messageId: "assistant",
        step: 1,
        attempt: 1,
        purpose: "agent-step" as const,
        startedAt: 0,
        outcome: "running" as const,
        inputIds: [receipt.inputId],
      };
      await f.inputs.admitRequestAttempt(attempt);
      await f.queue.accept({
        promptId: "later",
        clientRequestId: "submit-later",
        scopeKey: "workspace",
        sessionId: "session",
        userMessageId: "later-message",
        text: "Later instruction",
        maxQueuedPrompts: 10,
      });
      const later = requireSteered(
        await f.inputs.steerQueued({
          ...f.steer,
          promptId: "later",
          clientRequestId: "steer-later",
        }),
      );
      expect(
        await f.inputs.filterModelHistory(
          await f.messages.listBySession("session"),
        ),
      ).toMatchObject([{ info: { id: "assistant" } }]);
      await expect(f.inputs.confirmRequestSuccess("request-a")).rejects.toThrow(
        /success/i,
      );
      await f.messages.updateMessage("assistant", {
        modelRequests: [
          { ...attempt, outcome: "success", endedAt: Date.now() },
        ],
      });
      expect(await f.inputs.confirmRequestSuccess("request-a")).toEqual([
        receipt.inputId,
      ]);
      expect(
        (await f.inputs.listPending("run-a")).map((r) => r.inputId),
      ).toEqual([later.receipt.inputId]);
      await f.inputs.close("run-a", "stopped");
      await expect(
        f.inputs.admitRequestAttempt({
          ...attempt,
          requestId: "empty-after-stop",
          inputIds: [],
        }),
      ).rejects.toThrow(/closed|active/i);
      expect(
        (
          await f.inputs.filterModelHistory(
            await f.messages.listBySession("session"),
          )
        ).map((m) => m.info.id),
      ).toEqual(["reserved-message", "assistant"]);
      expect(await f.messages.listBySession("session")).toHaveLength(3);
    });
    it.each(["subagent-result", "subagent-message"] as const)(
      "retains failed %s attempts for audit without replaying them after close",
      async (source) => {
        const f = await fixture();
        await f.inputs.acceptRuntimeInput({
          inputId: "failed-input",
          source,
          sourceId: "source",
          runId: "run-a",
          sessionId: "session",
          message: {
            info: {
              id: "input-message",
              role: "user",
              agent: "default",
              runId: "run-a",
              sessionId: "session",
              time: { created: 1 },
            },
            parts: [
              {
                id: "input-part",
                messageId: "input-message",
                sessionId: "session",
                orderIndex: 0,
                type: "text",
                text: "Unprocessed prior input",
              },
            ],
          },
        });
        await f.messages.createMessage({
          id: "assistant",
          role: "assistant",
          agent: "default",
          runId: "run-a",
          sessionId: "session",
        });
        const request = {
          requestId: "failed-attempt",
          runId: "run-a",
          messageId: "assistant",
          step: 1,
          attempt: 1,
          purpose: "agent-step" as const,
          startedAt: 1,
          outcome: "running" as const,
          inputIds: ["failed-input"],
        };
        await f.inputs.admitRequestAttempt(request);
        await f.messages.updateMessage("assistant", {
          modelRequests: [{ ...request, outcome: "error", endedAt: 2 }],
        });
        await f.inputs.close("run-a", "stopped");
        const reader =
          backend === "sqlite"
            ? new DatabaseCurrentRunInputStore({ db: getDatabase() })
            : f.inputs;
        const input = await reader.getInput("failed-input");
        expect(input).toMatchObject({
          firstAttemptRequestId: "failed-attempt",
        });
        expect(typeof input?.closedAt).toBe("number");
        const stored = await f.messages.listBySession("session");
        expect(stored.map((message) => message.info.id)).toContain(
          "input-message",
        );
        expect(
          (await reader.filterModelHistory(stored)).map(
            (message) => message.info.id,
          ),
        ).toEqual(["assistant"]);
      },
    );
    it("serializes Steer against normal claim and does not admit foreign scope or duplicate changed request membership", async () => {
      const f = await fixture();
      await expect(
        f.inputs.steerQueued({ ...f.steer, scopeKey: "foreign" }),
      ).rejects.toThrow();
      const results = await Promise.allSettled([
        f.inputs.steerQueued(f.steer),
        f.queue.claim("queued"),
      ]);
      const current = await f.queue.get("queued");
      expect(["steered", "starting"]).toContain(current?.status);
      if (current?.status === "steered") {
        expect(results[1]).toMatchObject({ status: "fulfilled", value: null });
        expect(await f.messages.listBySession("session")).toHaveLength(1);
      } else {
        expect(results[0]).toMatchObject({
          status: "fulfilled",
          value: { status: "not-steered", reason: "prompt-not-queued" },
        });
        expect(await f.messages.listBySession("session")).toHaveLength(0);
      }
    });
    it("keeps request membership immutable, rejects foreign owner IDs, and expires only unattempted observations", async () => {
      const f = await fixture();
      let wakes = 0;
      f.inputs.subscribe("run-a", () => {
        wakes++;
      });
      const message = {
        info: {
          id: "status-message",
          sessionId: "session",
          role: "user" as const,
          agent: "default",
          time: { created: 1 },
        },
        parts: [
          {
            id: "status-text",
            messageId: "status-message",
            sessionId: "session",
            orderIndex: 0,
            type: "text" as const,
            text: "Still waiting",
          },
        ],
      };
      const input = {
        inputId: "status",
        runId: "run-a",
        sessionId: "session",
        source: "subagent-status" as const,
        sourceId: "wait-1",
        message,
        observation: {
          waitGeneration: 1,
          reason: "deadline" as const,
          observedAt: 1,
        },
      };
      await f.inputs.acceptRuntimeInput(input);
      await f.inputs.acceptRuntimeInput(input);
      expect(wakes).toBe(1);
      await f.messages.createMessage({
        id: "assistant",
        role: "assistant",
        agent: "default",
        runId: "run-a",
        sessionId: "session",
      });
      const request = {
        requestId: "r1",
        runId: "run-a",
        messageId: "assistant",
        step: 1,
        attempt: 1,
        purpose: "agent-step" as const,
        startedAt: 1,
        outcome: "running" as const,
        inputIds: ["status"],
      };
      await f.inputs.admitRequestAttempt(request);
      await expect(
        f.inputs.admitRequestAttempt({ ...request, inputIds: [] }),
      ).rejects.toThrow(/membership/i);
      await f.messages.createMessage({
        id: "assistant-2",
        role: "assistant",
        agent: "default",
        runId: "run-a",
        sessionId: "session",
      });
      await expect(
        f.inputs.admitRequestAttempt({ ...request, messageId: "assistant-2" }),
      ).rejects.toThrow(/owner/i);
      await f.inputs.dismissObservations("run-a", "expired");
      expect(wakes).toBe(1);
      expect((await f.inputs.getInput("status"))?.closedAt).toBeUndefined();
      const next = {
        ...input,
        inputId: "status-2",
        sourceId: "wait-2",
        message: {
          ...message,
          info: { ...message.info, id: "status-message-2" },
          parts: [
            {
              ...message.parts[0],
              id: "status-text-2",
              messageId: "status-message-2",
            },
          ],
        },
      };
      await f.inputs.acceptRuntimeInput(next);
      await f.inputs.dismissObservations("run-a", "expired");
      await f.inputs.dismissObservations("run-a", "expired");
      expect(wakes).toBe(3);
      expect(await f.inputs.getInput("status-2")).toMatchObject({
        closeReason: "expired",
      });
      expect(
        (await f.inputs.getInput("status-2"))?.processedRequestId,
      ).toBeUndefined();
    });
    it("rolls back message collisions without consuming the queued prompt", async () => {
      const f = await fixture();
      const existing = await f.messages.createMessage({
        id: "existing",
        sessionId: "session",
        role: "user",
        agent: "default",
      });
      await f.messageStore.appendPart({
        message: existing,
        partId: "reserved-message:steer-text",
        data: { type: "text", text: "Existing" },
        updatedAt: 1,
      });
      await expect(f.inputs.steerQueued(f.steer)).rejects.toThrow();
      expect((await f.queue.get("queued"))?.status).toBe("queued");
      expect(await f.inputs.getInput("steer:queued")).toBeUndefined();
      expect(
        await f.messageStore.getMessage("reserved-message"),
      ).toBeUndefined();
    });

    it("settles a converted queued waiter without executing another run and closes inputs on ledger recovery", async () => {
      const f = await fixture();
      const execute = vi.fn(() =>
        Promise.resolve({ status: "succeeded" as const }),
      );
      const scheduler = new WorkspacePromptScheduler({
        scopeKey: "workspace",
        store: f.queue,
        currentRunInputs: f.inputs,
        execute,
      });
      try {
        const waiting = scheduler.waitForCompletion("queued");
        await scheduler.steerQueued(f.steer);
        expect(await waiting).toMatchObject({
          status: "steered",
          userMessageId: "reserved-message",
        });
        expect(execute).not.toHaveBeenCalled();
        await f.ledger.markInterrupted({ recoverUnknownOwner: true });
        expect(await f.inputs.listPending("run-a")).toEqual([]);
        expect(await f.inputs.getInput("steer:queued")).toMatchObject({
          closeReason: "process-interrupted",
        });
        expect(
          await f.inputs.filterModelHistory(
            await f.messages.listBySession("session"),
          ),
        ).toEqual([]);
      } finally {
        scheduler.close();
      }
    });
    it("reprepares an unattempted observation when a concurrent real input is omitted", async () => {
      const f = await fixture();
      const message = {
        info: {
          id: "observation",
          sessionId: "session",
          role: "user" as const,
          agent: "default",
          time: { created: 1 },
        },
        parts: [
          {
            id: "observation-text",
            messageId: "observation",
            sessionId: "session",
            orderIndex: 0,
            type: "text" as const,
            text: "Wait timed out",
          },
        ],
      };
      await f.inputs.acceptRuntimeInput({
        inputId: "observation",
        runId: "run-a",
        sessionId: "session",
        source: "subagent-status",
        sourceId: "wait",
        message,
      });
      await f.messages.createMessage({
        id: "assistant",
        role: "assistant",
        agent: "default",
        runId: "run-a",
        sessionId: "session",
      });
      const request = {
        requestId: "observation-request",
        runId: "run-a",
        messageId: "assistant",
        step: 1,
        attempt: 1,
        purpose: "agent-step" as const,
        startedAt: 1,
        outcome: "running" as const,
        inputIds: ["observation"],
      };
      const accepted = requireSteered(await f.inputs.steerQueued(f.steer));
      const unpositioned = await f.messages.listBySession("session");
      await expect(f.inputs.admitRequestAttempt(request)).rejects.toMatchObject(
        { name: "RuntimeInputSnapshotChangedError" },
      );
      expect(await f.messages.listBySession("session")).toEqual(unpositioned);
      expect(
        (await f.inputs.getInput("observation"))?.firstAttemptRequestId,
      ).toBeUndefined();
      await f.messages.createMessage({
        id: "reprepared",
        agent: "default",
        role: "assistant",
        sessionId: "session",
        runId: "run-a",
        appendToHistory: true,
      });
      const nextRequest = {
        ...request,
        messageId: "reprepared",
        requestId: "fresh-request",
        inputIds: ["observation", accepted.receipt.inputId],
      };
      await f.inputs.admitRequestAttempt(nextRequest);
      const history = await f.messages.listBySession("session");
      expect(history.map((row) => row.info.id)).toEqual([
        "assistant",
        "observation",
        "reserved-message",
        "reprepared",
      ]);
      expect(history[0].info).not.toHaveProperty(
        "modelRequests",
        expect.any(Array),
      );
      expect(history[3].info).toMatchObject({
        modelRequests: [{ inputIds: nextRequest.inputIds }],
      });
      await f.queue.accept({
        promptId: "later",
        clientRequestId: "submit-later",
        scopeKey: "workspace",
        sessionId: "session",
        userMessageId: "later-message",
        text: "Later real input",
        maxQueuedPrompts: 10,
      });
      await f.inputs.steerQueued({
        ...f.steer,
        promptId: "later",
        clientRequestId: "steer-later",
      });
      await expect(
        f.inputs.admitRequestAttempt({
          ...nextRequest,
          requestId: "retry",
          attempt: 2,
          inputIds: ["observation", accepted.receipt.inputId],
        }),
      ).resolves.toBeUndefined();
    });

    if (backend === "sqlite")
      it("reopens immutable input membership and receipts after database restart", async () => {
        const f = await fixture();
        const accepted = requireSteered(await f.inputs.steerQueued(f.steer));
        await f.messages.createMessage({
          id: "assistant",
          role: "assistant",
          agent: "default",
          runId: "run-a",
          sessionId: "session",
        });
        await f.inputs.admitRequestAttempt({
          requestId: "persisted",
          runId: "run-a",
          messageId: "assistant",
          step: 1,
          attempt: 1,
          purpose: "agent-step",
          startedAt: 1,
          outcome: "running",
          inputIds: [accepted.receipt.inputId],
        });
        const path = join(dirs[dirs.length - 1], "agent.db");
        closeDatabase();
        initDatabase({ dbPath: path });
        const reopened = new DatabaseCurrentRunInputStore({
          db: getDatabase(),
        });
        expect(
          requireSteered(await reopened.steerQueued(f.steer)).receipt,
        ).toEqual(accepted.receipt);
        expect(await reopened.getInput(accepted.receipt.inputId)).toMatchObject(
          { firstAttemptRequestId: "persisted" },
        );
        await reopened.close("run-a", "recovered");
        expect(
          (
            await reopened.filterModelHistory(
              await createDatabaseMessageStore({
                db: getDatabase(),
              }).listBySession("session"),
            )
          ).map((m) => m.info.id),
        ).toContain("reserved-message");
      });
  });

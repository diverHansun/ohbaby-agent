import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DatabaseSubagentExecutionStore,
  InMemorySubagentExecutionStore,
  type SubagentExecutionRecord,
  type SubagentExecutionStore,
} from "../../agents/subagents/execution-store.js";
import { renderReminderText } from "../../core/message/origin.js";
import { shellJobFixture } from "../../shell-jobs/fixtures/shell-job.js";
import { ShellJobRegistry } from "../../shell-jobs/registry.js";
import { InMemoryShellJobStore } from "../../shell-jobs/store.js";
import { closeDatabase, getDatabase, initDatabase } from "../database/index.js";
import {
  DatabaseReminderEmptySampleStore,
  InMemoryReminderEmptySampleStore,
} from "./empty-sample-store.js";
import {
  compactedScope as ctx,
  anchor,
  summary,
} from "./fixtures/compacted-scope.js";
import { createActiveWorkReminderProvider } from "./active-work.js";

async function accept(
  store: SubagentExecutionStore,
  id: string,
  time: number,
  scope = "primary",
  parent = "s",
): Promise<SubagentExecutionRecord> {
  return (
    await store.accept({
      executionId: id,
      requestId: id,
      parentSessionId: parent,
      requesterScopeId: scope,
      requesterRunId: "run",
      rootSessionId: "s",
      rootRunId: "run",
      subagentId: "agent" + id,
      mode: "background",
      prompt: "work",
      createdAt: time,
    })
  ).record;
}
const scope = { parentSessionId: "s", requesterScopeId: "primary", limit: 10 };
function shellRegistry(): {
  store: InMemoryShellJobStore;
  registry: ShellJobRegistry;
} {
  const store = new InMemoryShellJobStore();
  return {
    store,
    registry: new ShellJobRegistry({ killTree: (): void => undefined, store }),
  };
}
describe("active work", () => {
  it.each(["memory", "database"])(
    "%s filters before limiting, sorts running first, and isolates sibling/side chat executions",
    async (backend) => {
      const tmp = await fs.mkdtemp(
        path.join(os.tmpdir(), "active-executions-"),
      );
      try {
        initDatabase({ dbPath: path.join(tmp, "db") });
        const store =
          backend === "database"
            ? new DatabaseSubagentExecutionStore()
            : new InMemorySubagentExecutionStore();
        for (const id of ["old1", "old2"]) {
          const r = await accept(store, id, 1);
          await store.bindChild(
            r,
            { sessionId: "child", contextScopeId: id },
            1,
          );
          await store.start(r, id + "run", 2);
        }
        for (let i = 0; i < 15; i++) {
          const r = await accept(store, "new" + String(i), 3 + i);
          await store.finish(r, { status: "completed", completedAt: 5 + i });
        }
        await accept(store, "queued", 22);
        await accept(store, "sibling", 23, "other");
        await accept(store, "side", 24, "primary", "side-chat");
        if (backend === "database") {
          await accept(store, "rewound", 25);
          getDatabase()
            .prepare(
              "UPDATE subagent_execution SET rewound_at='then' WHERE execution_id='rewound'",
            )
            .run();
        }
        const page = await store.listActiveByRequester({ ...scope, limit: 2 });
        expect(page.hasMore).toBe(true);
        expect(page.executions.map((r) => r.executionId)).toEqual([
          "old1",
          "old2",
        ]);
        expect(
          (await store.listActiveByRequester(scope)).executions.map(
            (r) => r.executionId,
          ),
        ).toEqual(["old1", "old2", "queued"]);
      } finally {
        closeDatabase();
        await fs.rm(tmp, { recursive: true, force: true });
      }
    },
  );
  it("excludes rewound in-memory executions before counting the active page", async () => {
    class MemoryFixture extends InMemorySubagentExecutionStore {
      rewind(record: SubagentExecutionRecord): void {
        this.persist({ ...record, rewoundAt: "then" });
      }
    }
    const store = new MemoryFixture();
    await accept(store, "active", 1);
    store.rewind(await accept(store, "rewound", 2));
    const page = await store.listActiveByRequester({ ...scope, limit: 1 });
    expect(page.executions.map((r) => r.executionId)).toEqual(["active"]);
    expect(page.hasMore).toBe(false);
  });
  it("uses the scoped registry page, including terminal cleanup and unique pending registrations", async () => {
    const { store, registry } = shellRegistry();
    const list = vi.spyOn(registry, "list");
    const agents = new InMemorySubagentExecutionStore();
    const query = vi.spyOn(agents, "listActiveByRequester");
    const provider = createActiveWorkReminderProvider(
      new InMemoryReminderEmptySampleStore(),
      agents,
      registry,
    );
    for (const patch of [
      { jobId: "launching", status: null },
      { jobId: "live" },
      { jobId: "gc", status: "completed", cleanup: "in-progress" },
      {
        jobId: "finished",
        status: "completed",
        cleanup: "confirmed",
        settledAt: 4,
      },
      { jobId: "sibling", contextScopeId: "other" },
      { jobId: "side", sessionId: "side-chat" },
    ] as const)
      await store.insert(
        shellJobFixture({
          contextScopeId: "child",
          ...patch,
        }),
      );
    const d = await provider.collect({
      ...ctx,
      contextScopeId: "child",
      isSubagent: true,
    });
    expect(list).toHaveBeenCalledWith("s", { includeFinished: false }, "child");
    expect(query).toHaveBeenCalledWith({ ...scope, requesterScopeId: "child" });
    expect(d?.text).toContain("[completed, cleanup=pending] job=gc");
    expect(d?.text).toContain("[running] job=live");
    expect(d?.text).toContain("- 1 more shell job starting.");
    expect(d?.text).not.toMatch(
      /job=(launching|finished|sibling|side)|Subagents:/u,
    );
    expect(d?.text).toContain(
      "Shell job completions are reported automatically",
    );
  });
  it("uses a SQLite receipt across five turns and a restart, including work started later; retries after an invisible anchor", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "active-receipt-"));
    const dbPath = path.join(tmp, "db");
    const agents = new InMemorySubagentExecutionStore();
    const { registry } = shellRegistry();
    const query = vi.spyOn(agents, "listActiveByRequester");
    const list = vi.spyOn(registry, "list");
    const make = (): ReturnType<typeof createActiveWorkReminderProvider> =>
      createActiveWorkReminderProvider(
        new DatabaseReminderEmptySampleStore(getDatabase()),
        agents,
        registry,
      );
    try {
      initDatabase({ dbPath });
      let provider = make();
      expect(await provider.collect({ ...ctx, history: [] })).toBeUndefined();
      expect(query).not.toHaveBeenCalled();
      expect(await provider.collect(ctx)).toBeUndefined();
      expect(query).toHaveBeenCalledWith(scope);
      const visible = {
        ...ctx,
        history: [summary, anchor],
        fullHistory: [summary, anchor],
      };
      await accept(agents, "later", 20);
      for (let i = 0; i < 5; i++)
        expect(await provider.collect(visible)).toBeUndefined();
      closeDatabase();
      initDatabase({ dbPath });
      provider = make();
      expect(await provider.collect(visible)).toBeUndefined();
      expect(list).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(1);
      const d = await provider.collect({
        ...ctx,
        fullHistory: visible.fullHistory,
      });
      expect(d?.text).toContain("execution=later");
      expect(d?.text).not.toContain("Shell jobs:");
      expect(await provider.collect(ctx, d?.key)).toBeUndefined();
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      closeDatabase();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
  it("never records failures or interrupted queries as complete emptiness", async () => {
    const samples = new InMemoryReminderEmptySampleStore();
    const record = vi.spyOn(samples, "record");
    const agents = new InMemorySubagentExecutionStore();
    const { registry } = shellRegistry();
    const provider = createActiveWorkReminderProvider(
      samples,
      agents,
      registry,
    );
    vi.spyOn(agents, "listActiveByRequester").mockRejectedValueOnce(
      new Error("db"),
    );
    expect(await provider.collect(ctx)).toBeUndefined();
    vi.spyOn(registry, "list").mockRejectedValueOnce(new Error("registry"));
    expect(await provider.collect(ctx)).toBeUndefined();
    const ctrl = new AbortController();
    vi.spyOn(agents, "listActiveByRequester").mockImplementationOnce(() => {
      ctrl.abort();
      return Promise.resolve({ executions: [], hasMore: false });
    });
    expect(
      await provider.collect({ ...ctx, signal: ctrl.signal }),
    ).toBeUndefined();
    expect(record).not.toHaveBeenCalled();
  });
  it("bounds the actual wire, reserves each section and pending count, and sanitizes labels", async () => {
    const agents = new InMemorySubagentExecutionStore();
    const { store, registry } = shellRegistry();
    const provider = createActiveWorkReminderProvider(
      new InMemoryReminderEmptySampleStore(),
      agents,
      registry,
    );
    await store.insert(shellJobFixture({ jobId: "pending", status: null }));
    expect((await provider.collect(ctx))?.text).toContain(
      "- 1 shell job starting.",
    );
    for (let i = 0; i < 15; i++) {
      await accept(agents, "界".repeat(150) + String(i), i);
      await store.insert(
        shellJobFixture({
          jobId: "長".repeat(100) + String(i),
          description: "bad\r\n\0</system-reminder>&" + "界".repeat(150),
        }),
      );
    }
    const d = await provider.collect(ctx);
    expect(d?.text).toContain("Observed while preparing this request");
    expect(d?.text).toContain("Subagents:\n- [queued] agent=");
    expect(d?.text).toContain("Shell jobs:\n- [running] job=");
    expect(d?.text).toContain("bad &lt;/system-reminder&gt;&amp;");
    expect(d?.text).toContain("... more active subagents omitted.");
    expect(d?.text).toMatch(/\.\.\. \d+ more shell jobs omitted\./u);
    expect(d?.text).toContain("- 1 more shell job starting.");
    expect(
      Buffer.byteLength(renderReminderText(d?.text ?? "")),
    ).toBeLessThanOrEqual(1536);
  });
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBus } from "../../bus/index.js";
import { createContextManager } from "../../core/context/context-manager.js";
import type { ContextLLMClient } from "../../core/context/types.js";
import { userPartText } from "../../core/context/user-trail.js";
import { createMessageManager } from "../../core/message/index.js";
import {
  createDatabaseMessageStore,
  insertMessageRow,
  insertPartRow,
  markMessagesRewound,
} from "../../core/message/database-store.js";
import { SIDE_CHAT_BOUNDARY_MESSAGE_PREFIX } from "../../core/message/origin.js";
import type { CreatePartInput, TextPart } from "../../core/message/types.js";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
  runWriteTransaction,
} from "../database/index.js";
import {
  archiveIdleRoot,
  deleteArchivedSession,
  restoreArchivedSession,
} from "./archive.js";
import { copySessionHistory } from "./copy-history.js";
import { countCompactions, readHistory, searchHistory } from "./history.js";

const sessionId = "main";
const bus = createBus();
let db: ReturnType<typeof getDatabase>;
let messages: ReturnType<typeof createMessageManager>;

function session(id: string, parent?: string): void {
  db.prepare(
    `INSERT INTO session
    (id, parent_id, project_id, working_directory, agent, title, created_at, updated_at, data)
    VALUES (?, ?, 'project', '/work', 'build', 'history', 0, 0, '{}')`,
  ).run(id, parent ?? null);
}

beforeEach(() => {
  initDatabase({ dbPath: ":memory:" });
  db = getDatabase();
  messages = createMessageManager({
    bus,
    store: createDatabaseMessageStore({ db }),
  });
  session(sessionId);
});
afterEach(closeDatabase);

function text(text: string): CreatePartInput {
  return { type: "text", text };
}

function seed(input: {
  id: string;
  at: number;
  parts: readonly CreatePartInput[];
  sid?: string;
  compacted?: boolean;
  role?: "assistant" | "user";
  contextScopeId?: string;
  runId?: string;
}): void {
  const {
    id,
    at,
    parts,
    sid = sessionId,
    compacted = true,
    role = "assistant",
    contextScopeId,
    runId,
  } = input;
  insertMessageRow(db, {
    id,
    sessionId: sid,
    agent: "build",
    role,
    time: { created: at, completed: at },
    contextScopeId,
    runId,
  });
  for (const [orderIndex, part] of parts.entries()) {
    insertPartRow(
      db,
      {
        ...part,
        id: id + "." + String(orderIndex),
        orderIndex,
        messageId: id,
        sessionId: sid,
        contextScopeId,
        time: compacted ? { compacted: at + 1 } : undefined,
      },
      at,
    );
  }
}

function search(
  query: string,
  sid = sessionId,
  signal?: AbortSignal,
): ReturnType<typeof searchHistory> {
  return searchHistory(db, { sessionId: sid, query, signal });
}

function read(
  anchor?: string,
  direction?: "around" | "before" | "after",
  limit = 3,
): ReturnType<typeof readHistory> {
  return readHistory(db, { sessionId, anchor, direction, limit });
}

const summary = (body: string): CreatePartInput => ({
  type: "text",
  text: body,
  synthetic: true,
  metadata: { kind: "context-summary" },
});
const reminder: CreatePartInput = {
  type: "text",
  text: "secretreminder",
  synthetic: true,
  metadata: { kind: "system-reminder:v1" },
};

function compactionFixture(): () => Promise<void> {
  const context = createContextManager({
    bus,
    messageManager: messages,
    systemPromptProvider: { build: () => Promise.resolve("SYSTEM") },
  });
  let compacted = 0;
  const generateSummary = vi.fn<ContextLLMClient["generateSummary"]>(
    ({ summaryMessageId }) =>
      Promise.resolve({
        text: `Checkpoint ${String(++compacted)}`,
        summaryMessageId,
        requests: [],
      }),
  );
  return async () => {
    const result = await context.compact(sessionId, {
      directory: "/work",
      modelId: "m",
      toolNames: [],
      tools: undefined,
      force: true,
      requestSettings: { model: "m", maxTokens: 4096 },
      runModel: {
        entryId: "fixture",
        tokenCounter: {
          estimateTokens: (s) => s.length,
          getLimit: () => 128000,
        },
        summaryClient: { generateSummary },
      },
    });
    expect(result.status, result.error).toBe("compacted");
  };
}

it("T1/T2 uses real compactions, excludes incomplete and hidden messages, and counts only live main summaries", async () => {
  const compact = compactionFixture();
  const append = async (
    id: string,
    role: "user" | "assistant",
    ...parts: CreatePartInput[]
  ): Promise<void> => {
    const message = await messages.createMessage({
      sessionId,
      id,
      agent: "build",
      role,
      appendToHistory: true,
    });
    for (const part of parts) await messages.appendPart(message.id, part);
  };
  await append("skill", "user", {
    type: "text",
    text: "onlyarguments",
    metadata: { skillMarker: true, displayText: "/diagnose original request" },
  });
  await append("image", "user", {
    type: "text",
    text: "generated image explanation",
    media: [{ path: "old.png", mimeType: "image/png", byteLength: 1 }],
    metadata: { displayText: "original caption" },
  });
  await append("old", "assistant", text("old ".repeat(6500)));
  await append("tail1", "assistant", text("tail ".repeat(4800)));
  await compact();
  expect(countCompactions(db, sessionId)).toBe(1);
  await append("new", "assistant", text("new ".repeat(6500)));
  await append("tail2", "assistant", text("retainedtail ".repeat(1800)));
  await compact();
  expect(countCompactions(db, sessionId)).toBe(2);

  seed({
    id: "partial",
    at: 1,
    parts: [text("partialtoken"), text("still active")],
    compacted: false,
  });
  const partial = (await messages.listByIds(sessionId, ["partial"]))[0];
  expect(
    await messages.commitCompaction({
      sessionId,
      compactedAt: 10,
      expectedParts: partial.parts.slice(0, 1),
    }),
  ).toBeDefined();
  seed({
    id: "scoped",
    at: 2,
    contextScopeId: "child",
    parts: [text("scopedtoken"), summary("scoped summary")],
  });
  seed({
    id: SIDE_CHAT_BOUNDARY_MESSAGE_PREFIX + "test",
    at: 3,
    parts: [text("boundarytoken")],
  });
  seed({ id: "reminder", at: 4, parts: [reminder] });
  seed({
    id: "rewound",
    at: Date.now() + 60_000,
    parts: [text("rewoundtoken 撤回")],
  });
  expect((await search("rewoundtoken")).hits.map(({ id }) => id)).toEqual([
    "rewound",
  ]);
  const cached = docCount();
  await runWriteTransaction(db, (tx) =>
    markMessagesRewound(tx, sessionId, "rewound", "now"),
  );
  expect((await search("撤回")).hits).toEqual([]);
  expect((await search("rewoundtoken absent")).message).toContain(
    "rewoundtoken 0, absent 0",
  );
  expect(docCount()).toBe(cached);

  const old = await search("Checkpoint 1");
  expect(old.hits).toHaveLength(1);
  expect(old.hits[0].type).toBe("summary #1");
  expect(old.hits[0].snippet).toContain("Checkpoint 1");
  expect(
    (await read(old.hits[0].id)).messages.some(
      ({ message }) => message.info.id === old.hits[0].id,
    ),
  ).toBe(true);
  expect((await search("/diagnose")).hits.map(({ id }) => id)).toEqual([
    "skill",
  ]);
  expect((await search("original caption")).hits.map(({ id }) => id)).toEqual([
    "image",
  ]);
  for (const query of [
    "Checkpoint 2",
    "partialtoken",
    "scopedtoken",
    "boundarytoken",
    "secretreminder",
    "rewoundtoken",
    "retainedtail",
    "onlyarguments",
    "generated image explanation",
  ]) {
    expect((await search(query)).hits, query).toEqual([]);
  }
  for (const anchor of [
    "partial",
    "scoped",
    SIDE_CHAT_BOUNDARY_MESSAGE_PREFIX + "test",
    "reminder",
    "rewound",
    "tail2",
  ]) {
    expect((await read(anchor)).invalidAnchor, anchor).toBe(true);
  }
  expect(countCompactions(db, sessionId)).toBe(2);
  const latest = db
    .prepare<{
      id: string;
    }>(
      `SELECT id FROM message WHERE agent = 'context' ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get();
  if (!latest) throw new Error("Missing latest summary");
  expect((await read(latest.id)).invalidAnchor).toBe(true);
  await runWriteTransaction(db, (tx) =>
    markMessagesRewound(tx, sessionId, latest.id, "now"),
  );
  expect(countCompactions(db, sessionId)).toBe(1);
});

it("T3 searches literal trigrams and short LIKE terms, across columns with strict AND", async () => {
  seed({
    id: "source",
    at: 1,
    role: "user",
    parts: [text('记忆丢失 alpha "quote" a_b% _%')],
  });
  seed({
    id: "assistant",
    at: 2,
    parts: [
      text("压缩 beta"),
      { type: "reasoning", text: "private reasoningtoken" },
      {
        type: "tool",
        tool: "bash",
        callId: "call",
        metadata: {
          execution: {
            outcome: "error",
            phase: "ended",
            phaseStartedAt: 1,
            createdAt: 1,
          },
        },
        state: {
          status: "completed",
          input: { command: "Manager.rev" },
          output: "old\noutputtoken\n",
          metadata: {
            exitCode: 1,
            outputFile: { path: "saved", status: "full" },
          },
        },
      },
      {
        type: "tool",
        tool: "history",
        callId: "self",
        state: {
          status: "completed",
          input: { query: "selftoken" },
          output: "selfoutput",
        },
      },
    ],
  });
  seed({ id: "sum", at: 3, parts: [summary("previous summarytoken")] });
  seed({ id: "early", at: 4, parts: [text("identical")] });
  seed({ id: "later", at: 5, parts: [text("identical")] });
  session("other");
  seed({ sid: "other", id: "other-words", at: 1, parts: [text("alpha beta")] });
  await search("alpha", "other");

  const ids = async (q: string): Promise<string[]> =>
    (await search(q)).hits.map(({ id }) => id);
  for (const query of ["记忆丢失", '"quote"', "a_b%", "_%"])
    expect(await ids(query), query).toEqual(["source"]);
  expect(await ids('"')).toEqual(["assistant", "source"]);
  for (const query of [
    "压缩",
    "Manager.rev",
    "压缩 Manager.rev",
    "beta Manager.rev",
  ])
    expect(await ids(query)).toEqual(["assistant"]);
  for (const query of [
    "%x",
    "aXb%",
    "outputtoken",
    "reasoningtoken",
    "selftoken",
    "history",
  ])
    expect(await ids(query)).toEqual([]);
  expect(await ids("identical")).toEqual(["later", "early"]);
  expect((await search("summarytoken")).hits[0].type).toBe("summary #1");
  expect((await search("Manager.rev")).hits[0].failedTools).toEqual([
    '  bash({"command":"Manager.rev"}) → error: exit 1 · outputtoken [saved]',
  ]);
  expect((await search("alpha beta missing")).message).toBe(
    "No message matches all 3 words. Matches per word: alpha 1, beta 1, missing 0. (Tool outputs are not searchable.)",
  );
  expect((await search("1 2 3 4 5 6 7 8 9")).message).toMatch(/8/);
});

it("T5a pages only displayable retired messages and exposes chronological boundary anchors", async () => {
  for (let i = 1; i <= 8; i++)
    seed({
      id: "m" + String(i),
      at: i,
      parts: i === 4 ? [reminder] : [text("visible")],
    });
  seed({ id: "active", at: 9, parts: [text("active")], compacted: false });
  seed({ id: "blank", at: 4, parts: [text(" \t\n　")] });
  seed({
    id: "captionless",
    at: 5,
    role: "user",
    parts: [
      {
        type: "text",
        text: "host-only image note",
        media: [{ path: "old.png", mimeType: "image/png", byteLength: 1 }],
        metadata: { displayText: "" },
      },
    ],
  });
  const ids = (page: Awaited<ReturnType<typeof read>>): string[] =>
    page.messages.map(({ message }) => message.info.id);
  for (const direction of ["around", "before"] as const) {
    const tail = await read(undefined, direction);
    expect(ids(tail)).toEqual(["m6", "m7", "m8"]);
    expect(tail).toMatchObject({
      start: 5,
      end: 7,
      total: 7,
      older: "m6",
      newer: undefined,
    });
  }
  const head = await read(undefined, "after");
  expect(ids(head)).toEqual(["m1", "m2", "m3"]);
  expect(head).toMatchObject({
    start: 1,
    end: 3,
    total: 7,
    older: undefined,
    newer: "m3",
  });
  const around = await read("m5", "around");
  expect(ids(around)).toEqual(["m3", "m5", "m6"]);
  expect(around).toMatchObject({
    start: 3,
    end: 5,
    total: 7,
    older: "m3",
    newer: "m6",
  });
  expect(ids(await read("m5", "before"))).toEqual(["m1", "m2", "m3"]);
  expect(ids(await read("m5", "after"))).toEqual(["m6", "m7", "m8"]);
  expect(await read("m8", "after")).toMatchObject({
    messages: [],
    invalidAnchor: false,
    total: 7,
  });
  expect((await read("missing")).invalidAnchor).toBe(true);
  expect((await read("active")).invalidAnchor).toBe(true);
  expect((await read("m4")).invalidAnchor).toBe(true);
  expect((await read("blank")).invalidAnchor).toBe(true);
  expect((await read("captionless")).invalidAnchor).toBe(true);
  expect(docCount()).toBe(0);
});

function docCount(): number {
  return (
    db.prepare<{ n: number }>("SELECT count(*) AS n FROM history_doc").get()
      ?.n ?? 0
  );
}

it("T4 catches up once, resumes after cancellation, and converges across concurrent searches", async () => {
  for (let i = 0; i < 250; i++)
    seed({ id: String(i), at: i, parts: [text("catchup")] });
  seed({
    id: "history-only",
    at: 250,
    parts: [
      {
        type: "tool",
        tool: "history",
        callId: "prior",
        state: {
          status: "completed",
          input: { query: "historyonly" },
          output: "not indexed",
        },
      },
    ],
  });
  const controller = new AbortController();
  const timer = setImmediate(() => {
    controller.abort();
  });
  try {
    await expect(
      search("catchup", sessionId, controller.signal),
    ).rejects.toThrow();
  } finally {
    clearImmediate(timer);
  }
  expect(docCount()).toBeGreaterThan(0);
  expect(docCount()).toBeLessThan(250);
  await Promise.all([search("catchup"), search("catchup")]);
  expect(docCount()).toBe(251);
  expect(
    db
      .prepare(
        "SELECT user_text, assistant_text, tool_text, summary_text FROM history_doc WHERE message_id = ?",
      )
      .get("history-only"),
  ).toEqual({
    user_text: "",
    assistant_text: "",
    tool_text: "",
    summary_text: "",
  });
  expect(
    db
      .prepare(
        "SELECT rowid FROM history_fts WHERE history_fts MATCH 'catchup'",
      )
      .all(),
  ).toHaveLength(250);
  db.exec(
    `CREATE TRIGGER no_reinsertion BEFORE INSERT ON history_doc BEGIN SELECT raise(ABORT, 'unexpected insert'); END;`,
  );
  expect((await search("catchup")).hits).toHaveLength(5);
  expect((await search("historyonly")).hits).toEqual([]);
});

it("T4 meets the cold-search and warm search/read P95 budgets with other indexed sessions", async () => {
  await runWriteTransaction(db, () => {
    for (let j = 0; j < 4; j++) {
      const sid = "other-" + String(j);
      session(sid);
      for (let i = 0; i < 1000; i++)
        seed({
          id: sid + "-" + String(i),
          at: i,
          sid,
          parts: [text("common Manager.rev unrelated")],
        });
    }
  });
  for (let j = 0; j < 4; j++) await search("Manager.rev", "other-" + String(j));
  const compact = compactionFixture();
  const created = Date.now();
  for (let round = 0; round < 5; round++) {
    await runWriteTransaction(db, () => {
      for (let i = round * 800; i < (round + 1) * 800; i++)
        seed({
          id: "target-" + String(i),
          at: created + i,
          compacted: false,
          parts: Array.from({ length: 5 }, (_, p) =>
            text(
              "common payload " +
                String(p) +
                (i % 5 === 0 ? " 压缩 Manager.rev" : " ordinary"),
            ),
          ),
        });
    });
    await compact();
  }
  expect(docCount()).toBe(4000);
  expect(countCompactions(db, sessionId)).toBe(5);
  const coldAt = performance.now();
  expect((await search("Manager.rev")).hits).toHaveLength(5);
  const cold = performance.now() - coldAt;
  const fts: number[] = [],
    like: number[] = [],
    pages: number[] = [];
  for (let i = 0; i < 30; i++) {
    for (const [query, times] of [
      ["Manager.rev", fts],
      ["压缩 Manager.rev", like],
    ] as const) {
      const start = performance.now();
      const result = await search(query);
      times.push(performance.now() - start);
      expect(result.hits).toHaveLength(5);
    }
    const readAt = performance.now();
    const page = await read("target-2000", "around", 50);
    pages.push(performance.now() - readAt);
    expect(page.messages).toHaveLength(50);
  }
  const p95 = (times: number[]): number =>
    times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];
  process.stdout.write(
    `T4 cold=${cold.toFixed(1)} ms, FTS P95=${p95(fts).toFixed(1)} ms, LIKE P95=${p95(like).toFixed(1)} ms, read P95=${p95(pages).toFixed(1)} ms\n`,
  );
  expect(cold).toBeLessThan(3000);
  for (const times of [fts, like, pages]) expect(p95(times)).toBeLessThan(100);
}, 20_000);

it("T6 keeps the FTS cache complete across fork, archive/restore, message deletion and tree deletion", async () => {
  for (const [id, at] of [
    ["cut", 1],
    ["later", 3],
  ] as const) {
    db.prepare(
      `INSERT INTO run_ledger(run_id,session_id,trigger,status,created_at,started_at,ended_at,owner_pid,owner_id)
      VALUES(?,?,'user','succeeded',?,?,?,42,'test')`,
    ).run(id, sessionId, at, at, at);
    seed({ id, at, runId: id, parts: [text(id + " common")] });
  }
  seed({
    id: "cut-summary",
    at: 2,
    runId: "cut",
    parts: [summary("fork checkpoint")],
    compacted: false,
  });
  expect((await search("common")).hits).toHaveLength(2);
  const fork = await runWriteTransaction(db, (tx) =>
    copySessionHistory(tx, {
      sourceSessionId: sessionId,
      cutRunId: "cut",
      promptScopeKey: "/work",
      title: "fork",
    }),
  );
  expect((await search("common", fork.sessionId)).hits).toHaveLength(1);
  expect((await search("later", fork.sessionId)).hits).toEqual([]);
  session("child", sessionId);
  seed({ id: "child-message", sid: "child", at: 1, parts: [text("common")] });
  await search("common", "child");
  const integrity = (): void => {
    db.exec("INSERT INTO history_fts(history_fts) VALUES('integrity-check')");
    db.exec(
      "INSERT INTO history_fts(history_fts, rank) VALUES('integrity-check', 1)",
    );
  };
  await messages.removeMessage("cut");
  expect(docCount()).toBe(3);
  expect(
    db
      .prepare("SELECT rowid FROM history_fts WHERE history_fts MATCH 'common'")
      .all(),
  ).toHaveLength(3);
  integrity();
  await archiveIdleRoot(db, sessionId, 10);
  await restoreArchivedSession(
    sessionId,
    {
      workspaceAvailable: true,
      nextDirectoryExists: true,
      defaultDirectory: "/work",
      now: 11,
    },
    db,
  );
  expect((await search("later")).hits).toHaveLength(1);
  await archiveIdleRoot(db, sessionId, 12);
  expect(
    [...(await deleteArchivedSession(sessionId, db)).sessionIds].sort(),
  ).toEqual(["child", sessionId]);
  expect(docCount()).toBe(1);
  integrity();
  await archiveIdleRoot(db, fork.sessionId, 13);
  await deleteArchivedSession(fork.sessionId, db);
  expect(docCount()).toBe(0);
  expect(
    db
      .prepare("SELECT rowid FROM history_fts WHERE history_fts MATCH 'common'")
      .all(),
  ).toEqual([]);
  integrity();
});

it("uses the same user text eligibility in the SQL read scope and JS projection", async () => {
  const media = [
    { path: "archived.png", mimeType: "image/png", byteLength: 1 },
  ];
  const cases: [
    string,
    Omit<TextPart, "id" | "messageId" | "sessionId" | "orderIndex">,
  ][] = [
    ["ordinary", { type: "text", text: "original words" }],
    [
      "skill-marker",
      {
        type: "text",
        text: "host expansion",
        metadata: {
          skillMarker: { name: "learn" },
          displayText: "/learn original phrasing",
        },
      },
    ],
    [
      "skill-no-original",
      { type: "text", text: "host expansion", metadata: { skillMarker: true } },
    ],
    [
      "legacy-skill",
      {
        type: "text",
        text: "legacy expansion",
        metadata: { skillUsage: { source: "slash", name: "learn" } },
      },
    ],
    [
      "blank-legacy-skill",
      {
        type: "text",
        text: "　\u2028 ",
        metadata: { skillUsage: { source: "slash", name: "learn" } },
      },
    ],
    [
      "caption",
      {
        type: "text",
        text: "host-generated image note",
        media,
        metadata: { displayText: "original caption" },
      },
    ],
    [
      "empty-caption",
      {
        type: "text",
        text: "host-generated image note",
        media,
        metadata: { displayText: "" },
      },
    ],
    [
      "host-label",
      {
        type: "text",
        text: "internal words",
        metadata: { displayText: "Goal label" },
      },
    ],
    ["blank", { type: "text", text: "\uFEFF　\u2029" }],
  ];
  const expected = [];
  for (const [at, [id, part]] of cases.entries()) {
    seed({ id, at, role: "user", parts: [part] });
    const original = userPartText({
      ...part,
      id: id + ".0",
      messageId: id,
      sessionId,
      orderIndex: 0,
    });
    if (original?.trim())
      expected.push({ message_id: id, user_text: original });
  }
  const page = await read(undefined, "after", cases.length);
  expect(page.messages.map(({ message }) => message.info.id)).toEqual(
    expected.map(({ message_id }) => message_id),
  );
  expect(page.total).toBe(expected.length);
  expect((await search("no_fixture_match")).hits).toEqual([]);
  expect(
    db
      .prepare("SELECT message_id, user_text FROM history_doc ORDER BY id")
      .all(),
  ).toEqual(expected);
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createRPC, type UiBackendClient } from "ohbaby-sdk";
import { createBus } from "../../bus/index.js";
import {
  createMessageManager,
  createDatabaseMessageStore,
} from "../../core/message/index.js";
import {
  createPersistentUiBackendClient,
  type PersistentUiBackendClient,
} from "../../adapters/ui-persistent.js";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
  schema,
} from "../database/index.js";
import { createDatabaseSessionStore } from "../session/database-store.js";
import { getAgentPackageVersion } from "../../package-version.js";
import type { Session } from "../session/types.js";
import { SYSTEM_REMINDER_KIND } from "../../core/message/origin.js";
import type { SessionMediaRef } from "../../core/message/types.js";
import { readSessionMedia, writeSessionMedia } from "../session-media.js";
import { ensureSessionStorage } from "../../paths/session-storage.js";
import type { ExportHeader, ExportMessage } from "./types.js";
import type { ReaderDocument } from "./html/reader.js";

let directory: string;
let dbPath: string;
let backend: PersistentUiBackendClient | undefined;
const now = new Date("2026-10-17T07:30:12Z");
const session: Session = {
  id: "session_archived",
  projectId: "p",
  workingDirectory: "/archived-project",
  title: "中文历史",
  agentName: "build",
  status: "archived",
  createdAt: 1000,
  updatedAt: 2000,
  stats: { messageCount: 5 },
  childrenIds: [],
  isSubagent: false,
};
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ohbaby-export-"));
  dbPath = join(directory, "agent.db");
  initDatabase({ dbPath });
  await createDatabaseSessionStore().insert(session);
});
afterEach(async () => {
  await backend?.dispose();
  backend = undefined;
  closeDatabase();
  await rm(directory, { recursive: true, force: true });
});
function databaseSnapshot(): unknown {
  const db = getDatabase();
  return [
    schema.session.tableName,
    schema.message.tableName,
    schema.part.tableName,
  ].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}
async function client(): Promise<{
  direct: PersistentUiBackendClient;
  proxy: UiBackendClient;
}> {
  backend = createPersistentUiBackendClient({
    dbPath,
    workdir: directory,
    now: () => now,
    startupSessionMode: { type: "fresh" },
  });
  await backend.getSessionIndex();
  const rpc = createRPC<UiBackendClient>();
  rpc.connectImpl(backend);
  return { direct: backend, proxy: rpc.createProxy({}) };
}
describe("persistent session export", () => {
  it("exports compacted primary history from an unselected archived session without writes or events", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createDatabaseMessageStore(),
      now: () => 3000,
    });
    const user = await manager.createMessage({
      sessionId: session.id,
      role: "user",
      agent: "build",
    });
    const old = await manager.appendPart(user.id, {
      type: "text",
      text: "压缩前正文 👋 $&",
    });
    const compacted = await manager.commitCompaction({
      sessionId: session.id,
      compactedAt: 4000,
      expectedParts: [old],
      summary: { agent: "context", text: "压缩摘要" },
    });
    expect(compacted).toBeDefined();
    const scoped = await manager.createMessage({
      sessionId: session.id,
      role: "assistant",
      agent: "child",
      contextScopeId: "child_scope",
    });
    await manager.appendPart(scoped.id, {
      type: "text",
      text: "__CHILD_CONTEXT_SECRET__",
    });
    const latest = await manager.createMessage({
      sessionId: session.id,
      role: "assistant",
      agent: "build",
      providerId: "test",
      modelId: "model",
    });
    await manager.appendPart(latest.id, {
      type: "tool",
      tool: "bash",
      callId: "call",
      state: {
        status: "aborted",
        input: { command: "demo" },
        output: "partial output",
        error: "Tool execution aborted by user",
      },
    });
    await manager.updateMessage(latest.id, {
      error: { name: "MessageAbortedError", message: "stopped" },
      time: { created: latest.time.created, completed: 5000 },
    });
    const { direct, proxy } = await client();
    const event = vi.fn();
    const unsubscribe = direct.subscribeEvents(event);
    const snapshot = databaseSnapshot();
    const selected = await direct.getSelectedSessionId();
    const input = { sessionId: session.id, format: "jsonl" as const };
    const output = await direct.exportSession(input);
    expect(await proxy.exportSession(input)).toEqual(output);
    const [header, ...messages] = output.content
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as ExportHeader | ExportMessage) as [
      ExportHeader,
      ...ExportMessage[],
    ];
    expect(header.session.status).toBe("archived");
    expect(header.app.version).toBe(getAgentPackageVersion());
    expect(messages.flatMap((message) => message.parts)).toContainEqual({
      type: "text",
      text: "压缩前正文 👋 $&",
      compacted: true,
    });
    const summary = messages.find(
      (message) => message.kind === "compaction-summary",
    );
    expect(summary).toMatchObject({
      status: "completed",
      parts: [{ text: "压缩摘要" }],
    });
    expect(summary?.time).not.toHaveProperty("completed");
    expect(messages.find((message) => message.id === latest.id)).toMatchObject({
      status: "aborted",
      parts: [
        {
          type: "tool",
          status: "aborted",
          output: "partial output",
          error: "Tool execution aborted by user",
        },
      ],
    });
    expect(output.content).not.toContain("__CHILD_CONTEXT_SECRET__");
    expect(output.messageCount).toBe(3);
    expect(databaseSnapshot()).toEqual(snapshot);
    expect(await direct.getSelectedSessionId()).toBe(selected);
    expect(event).not.toHaveBeenCalled();
    unsubscribe();
  });
  it("exports the visible conversation and omits hidden reminders in HTML and JSONL", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createDatabaseMessageStore(),
    });
    const visible = "<system-reminder>Quoted in conversation</system-reminder>";
    const user = await manager.createMessage({
      sessionId: session.id,
      role: "user",
      agent: "build",
    });
    await manager.appendPart(user.id, { type: "text", text: visible });
    const assistant = await manager.createMessage({
      sessionId: session.id,
      role: "assistant",
      agent: "build",
    });
    await manager.appendPart(assistant.id, { type: "text", text: visible });
    const hidden = await manager.createMessage({
      sessionId: session.id,
      role: "user",
      agent: "build",
    });
    for (const reminderType of ["instructions", "environment"]) {
      await manager.appendPart(hidden.id, {
        type: "text",
        text: `<system-reminder>Hidden ${reminderType}</system-reminder>`,
        synthetic: true,
        metadata: {
          kind: SYSTEM_REMINDER_KIND,
          reminderType,
          key: reminderType,
          anchorAssistantId: assistant.id,
        },
      });
    }
    const { direct } = await client();
    const jsonl = await direct.exportSession({
      sessionId: session.id,
      format: "jsonl",
    });
    const [header, ...messages] = jsonl.content
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as ExportHeader | ExportMessage) as [
      ExportHeader,
      ...ExportMessage[],
    ];
    const html = await direct.exportSession({
      sessionId: session.id,
      format: "html",
    });
    const embedded =
      /<script id="session-data" type="application\/json">\s*([A-Za-z0-9+/=]+)\s*<\/script>/.exec(
        html.content,
      );
    assert(embedded?.[1], "HTML export must include the session payload");
    const document = JSON.parse(
      Buffer.from(embedded[1], "base64").toString("utf8"),
    ) as ReaderDocument;
    expect(document.header).toEqual(header);
    expect(document.messages).toEqual(
      messages.map((message) =>
        message.role === "assistant" ? { ...message, segment: 1 } : message,
      ),
    );
    expect([
      jsonl.messageCount,
      html.messageCount,
      header.stats.messageCount,
    ]).toEqual([2, 2, 2]);
    expect(messages.map(({ role, parts }) => ({ role, parts }))).toEqual([
      { role: "user", parts: [{ type: "text", text: visible }] },
      { role: "assistant", parts: [{ type: "text", text: visible }] },
    ]);
  });

  it("embeds images the session owns and only names the ones it may not read", async () => {
    vi.stubEnv("OHBABY_HOME", directory);
    try {
      const store = async (
        id: string,
        content: string,
      ): Promise<SessionMediaRef> => {
        const path = await ensureSessionStorage(id);
        const ref = await writeSessionMedia(
          { trustedRoots: () => [{ kind: "session-storage", path }] },
          Buffer.from(content),
          "image/png",
        );
        return { ...ref, name: `${content}.png` };
      };
      const own = await store(session.id, "own");
      const inherited = await store("session_origin", "inherited");
      await expect(readSessionMedia(inherited, session.id)).rejects.toThrow();
      const manager = createMessageManager({
        bus: createBus(),
        store: createDatabaseMessageStore(),
      });
      const user = await manager.createMessage({
        sessionId: session.id,
        role: "user",
        agent: "build",
      });
      await manager.appendPart(user.id, {
        type: "text",
        text: "look",
        media: [inherited, own],
      });
      const { direct } = await client();
      const html = await direct.exportSession({
        sessionId: session.id,
        format: "html",
      });
      const images =
        /<script id="session-images" type="application\/json">([^<]*)<\/script>/.exec(
          html.content,
        )?.[1];
      expect(JSON.parse(images ?? "null")).toEqual([
        Buffer.from("own").toString("base64"),
      ]);
      const jsonl = await direct.exportSession({
        sessionId: session.id,
        format: "jsonl",
      });
      expect(jsonl.content).toContain(
        '"media":[{"name":"inherited.png","mimeType":"image/png","byteLength":9},{"name":"own.png","mimeType":"image/png","byteLength":3}]',
      );
      for (const { content } of [html, jsonl])
        expect(content).not.toContain(own.path);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("embeds images an answer links to from the session or its workspace", async () => {
    vi.stubEnv("OHBABY_HOME", join(directory, "home"));
    try {
      const png = Buffer.from("89504e470d0a1a0a", "hex");
      const image = async (folder: string, extra: string): Promise<string> => {
        await mkdir(folder, { recursive: true });
        const path = join(folder, "图 1.png");
        await writeFile(path, Buffer.concat([png, Buffer.from(extra)]));
        return path;
      };
      const workspaceDirectory = join(directory, "workspace");
      const own = await image(
        join(await ensureSessionStorage(session.id), "scratch"),
        "own",
      );
      await image(workspaceDirectory, "workspace");
      const outside = await image(join(directory, "elsewhere"), "outside");
      await createDatabaseSessionStore().update(session.id, {
        workspaceDirectory,
      });
      const manager = createMessageManager({
        bus: createBus(),
        store: createDatabaseMessageStore(),
      });
      const answer = await manager.createMessage({
        sessionId: session.id,
        role: "assistant",
        agent: "build",
      });
      const text = `![a](<${own}>) ![b](<图 1.png>) ![c](<${outside}>)`;
      await manager.appendPart(answer.id, { type: "text", text });
      const { direct } = await client();
      const html = await direct.exportSession({
        sessionId: session.id,
        format: "html",
      });
      const images =
        /<script id="session-images" type="application\/json">([^<]*)<\/script>/.exec(
          html.content,
        )?.[1];
      expect(
        (JSON.parse(images ?? "null") as string[]).map((data) =>
          Buffer.from(data, "base64").subarray(png.length).toString(),
        ),
      ).toEqual(["own", "workspace"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("exports queued input only once the run has used it or ended", async () => {
    const { direct } = await client();
    const manager = createMessageManager({
      bus: createBus(),
      store: createDatabaseMessageStore(),
    });
    const db = getDatabase();
    db.prepare(
      "INSERT INTO run_ledger(run_id,session_id,trigger,status,created_at) VALUES ('run',?,'user','running',1)",
    ).run(session.id);
    for (const source of ["user-steer", "subagent-result"] as const) {
      const queued = await manager.createMessage({
        sessionId: session.id,
        role: "user",
        agent: "build",
        runtimeInput: {
          kind: source,
          inputId: source,
          targetRunId: "run",
          sourceId: source,
        },
      });
      await manager.appendPart(queued.id, { type: "text", text: source });
      db.prepare(
        "INSERT INTO current_run_input(input_id,run_id,session_id,source,source_id,message_id,accepted_at,data) VALUES (?,'run',?,?,?,?,1,?)",
      ).run(
        source,
        session.id,
        source,
        source,
        queued.id,
        JSON.stringify({
          inputId: source,
          runId: "run",
          sessionId: session.id,
          source,
          sourceId: source,
          messageId: queued.id,
          acceptedAt: 1,
        }),
      );
    }
    const sent = await manager.createMessage({
      sessionId: session.id,
      role: "user",
      agent: "build",
    });
    await manager.appendPart(sent.id, { type: "text", text: "sent" });
    const texts = async (): Promise<unknown[]> => {
      const { content } = await direct.exportSession({
        sessionId: session.id,
        format: "jsonl",
      });
      return content
        .trimEnd()
        .split("\n")
        .slice(1)
        .flatMap((line) => (JSON.parse(line) as ExportMessage).parts)
        .map((part) => ("text" in part ? part.text : part.type));
    };
    expect(await texts()).toEqual(["sent"]);
    db.prepare(
      "UPDATE run_ledger SET status='succeeded', ended_at=2 WHERE run_id='run'",
    ).run();
    expect(await texts()).toEqual(["user-steer", "sent"]);
  });

  it("keeps stable failures across the in-process RPC boundary", async () => {
    await createDatabaseSessionStore().insert({
      ...session,
      id: "child",
      isSubagent: true,
      parentId: session.id,
    });
    const { direct, proxy } = await client();
    for (const target of [direct, proxy]) {
      await expect(
        target.exportSession({ sessionId: "absent", format: "html" }),
      ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
      await expect(
        target.exportSession({ sessionId: "child", format: "html" }),
      ).rejects.toMatchObject({ code: "SUBAGENT_SESSION" });
      await expect(
        target.exportSession({ sessionId: session.id, format: "html" }),
      ).rejects.toMatchObject({ code: "EMPTY_SESSION" });
    }
  });
});

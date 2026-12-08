import { mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import sharp from "sharp";
import type { ModelOrigin } from "ohbaby-llm";
import { createBus } from "../../bus/index.js";
import { ensureSessionStorage } from "../../paths/session-storage.js";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
  schema,
} from "../../services/database/index.js";
import {
  readSessionMedia,
  writeSessionMedia,
} from "../../services/session-media.js";
import {
  createDatabaseMessageStore,
  createMessageManager,
} from "../message/index.js";
import type {
  ContextManager,
  PreparedStep,
  SummaryRequestResult,
} from "./types.js";
import type { MessageManager } from "../message/index.js";
import type { ContextModel } from "../run-model.js";
import { createContextManager } from "./context-manager.js";

let home: string;
const id = "media-session";
const omitted = (kind: string): string =>
  `[Saved media omitted: the current model does not support ${kind} input.]`;
const config = {
  entryId: "vision",
  tokenCounter: {
    estimateTokens: (text: string): number => Math.ceil(text.length / 4),
    getLimit: (): number => 131072,
  },
  summaryClient: { generateSummary: vi.fn() },
} satisfies ContextModel;
function openSession(): {
  messages: MessageManager;
  context: ContextManager;
  turn(
    runModel?: ContextModel,
    modelOrigin?: ModelOrigin,
  ): Promise<PreparedStep>;
} {
  const bus = createBus();
  const messages = createMessageManager({
    bus,
    store: createDatabaseMessageStore(),
  });
  const context = createContextManager({
    bus,
    messageManager: messages,
    systemPromptProvider: {
      build: (): Promise<string> => Promise.resolve("stable system"),
    },
  });
  return {
    messages,
    context,
    turn: (runModel: ContextModel = config, modelOrigin?: ModelOrigin) =>
      context.prepareStep({
        sessionId: id,
        modelId: "fixture",
        directory: home,
        runModel,
        modelOrigin,
        toolNames: [],
        tools: [],
      }),
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ohbaby-media-context-"));
  vi.stubEnv("OHBABY_HOME", home);
  initDatabase({ dbPath: join(home, "state.db") });
  getDatabase()
    .prepare(
      `INSERT INTO ${schema.session.tableName}
    (id,project_id,working_directory,agent,title,status,created_at,updated_at,message_count,data)
    VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(id, "project", home, "default", "session", "active", 1, 1, 0, "{}");
});
afterEach(async () => {
  closeDatabase();
  vi.unstubAllEnvs();
  await rm(home, { force: true, recursive: true });
});

it("reopens actual SQLite media references and preserves the prefix, tool ID and snapshot across model switches", async () => {
  const root = await ensureSessionStorage(id);
  const environment = {
    trustedRoots: (): { kind: "session-storage"; path: string }[] => [
      { kind: "session-storage", path: root },
    ],
  };
  const bytes = Buffer.alloc(128000, 0x5a);
  const ref = await writeSessionMedia(environment, bytes, "image/png");
  const db = openSession();
  const user = await db.messages.createMessage({
    role: "user",
    agent: "default",
    sessionId: id,
  });
  await db.messages.appendPart(user.id, {
    type: "text",
    text: "",
    media: [ref],
  });
  const assistant = await db.messages.createMessage({
    role: "assistant",
    agent: "default",
    sessionId: id,
  });
  await db.messages.appendPart(assistant.id, {
    type: "tool",
    callId: "tool_123",
    tool: "view_image",
    state: {
      status: "completed",
      input: { file_path: "original.png" },
      output: "leftright",
      media: [{ ...ref, afterText: 4 }],
    },
  });
  const first = await db.turn();
  const image = {
    type: "image_url",
    image_url: { url: "data:image/png;base64," + bytes.toString("base64") },
  };
  expect(first.request.messages).toMatchObject([
    { role: "system" },
    { role: "user", content: [image] },
    { role: "assistant", toolCalls: [{ callId: "tool_123" }] },
    {
      role: "tool",
      callId: "tool_123",
      content: [{ text: "left" }, image, { text: "right" }],
    },
  ]);
  expect(first.sentHeuristic).toBeLessThan(bytes.length / 10);
  expect(first.composition?.conversation).toBeGreaterThanOrEqual(2048);
  const history = JSON.stringify(await db.messages.listBySession(id));
  expect(history).toContain(JSON.stringify(ref.path));
  expect(history).not.toContain("base64,");

  closeDatabase();
  initDatabase({ dbPath: join(home, "state.db") });
  const reopened = openSession();
  const followup = await reopened.messages.createMessage({
    role: "user",
    agent: "default",
    sessionId: id,
  });
  await reopened.messages.appendPart(followup.id, {
    type: "text",
    text: "Again?",
  });
  expect((await reopened.turn()).request.messages.slice(0, -1)).toEqual(
    first.request.messages,
  );
  const textOnly = await reopened.turn({
    ...config,
    entryId: "text",
    mediaCapabilities: {
      image: "unsupported",
      audio: "unknown",
      video: "unknown",
    },
  });
  expect(textOnly.request.messages).toMatchObject([
    { role: "system" },
    {
      role: "user",
      content: `[Saved media ${ref.path} omitted: the current model does not support image input.]`,
    },
    { role: "assistant", toolCalls: [{ callId: "tool_123" }] },
    {
      role: "tool",
      callId: "tool_123",
      content: `left\n${omitted("image")}\nright`,
    },
    { role: "user", content: "Again?" },
  ]);
  expect(await readSessionMedia(ref, id)).toEqual(bytes);
  expect((await reopened.turn()).request.messages.slice(0, -1)).toEqual(
    first.request.messages,
  );

  // A new attachment was explicitly supplied by the user, even when the current route declares text only.
  // Reuse the exact same reference to check that this exception applies to this message's part only.
  const newImage = await reopened.messages.createMessage({
    role: "user",
    agent: "default",
    sessionId: id,
  });
  await reopened.messages.appendPart(newImage.id, {
    type: "text",
    text: "Try this",
    media: [ref],
  });
  const explicit = await reopened.context.prepareStep({
    runModel: {
      ...config,
      entryId: "text",
      mediaCapabilities: {
        image: "unsupported",
        audio: "unknown",
        video: "unknown",
      },
    },
    promptSnapshot: {
      systemPrompt: "stable system",
      initiatingUserMessageId: newImage.id,
    },
    sessionId: id,
    directory: home,
    modelId: "fixture",
    toolNames: [],
    tools: [],
  });
  expect(explicit.request.messages.at(-1)).toMatchObject({
    role: "user",
    content: [{ text: "Try this" }, image],
  });
  expect(JSON.stringify(explicit.request.messages.slice(0, -1))).not.toContain(
    "data:image",
  );

  await expect(readSessionMedia(ref, "unrelated")).rejects.toThrow(/outside/);
  if (process.platform !== "win32") {
    const outside = join(home, "private");
    await writeFile(outside, "other bytes");
    await unlink(ref.path);
    await symlink(outside, ref.path);
    await expect(readSessionMedia(ref, id)).rejects.toThrow(/outside/);
  }
});

it("filters historical MCP audio and video independently and restores them from SQLite", async () => {
  const root = await ensureSessionStorage(id);
  const environment = {
    trustedRoots: (): { kind: "session-storage"; path: string }[] => [
      { kind: "session-storage", path: root },
    ],
  };
  const media = await Promise.all(
    ["audio/wav", "video/mp4"].map((mime) =>
      writeSessionMedia(environment, Buffer.from(mime), mime),
    ),
  );
  const db = openSession();
  const assistant = await db.messages.createMessage({
    role: "assistant",
    agent: "default",
    sessionId: id,
  });
  await db.messages.appendPart(assistant.id, {
    type: "tool",
    callId: "mcp_1",
    tool: "mcp_media",
    state: {
      status: "completed",
      input: {},
      output: "Two clips",
      media,
    },
  });
  closeDatabase();
  initDatabase({ dbPath: join(home, "state.db") });
  const reopened = openSession();
  const base = await reopened.turn();
  const text = { type: "text", text: "Two clips" };
  expect(base.request.messages.at(-1)).toMatchObject({
    role: "tool",
    callId: "mcp_1",
    content: [text, { type: "input_audio" }, { type: "video_url" }],
  });
  const cases = [
    [
      "unknown",
      "unsupported",
      [text, { type: "input_audio" }, { text: omitted("video") }],
    ],
    [
      "unsupported",
      "supported",
      [text, { text: omitted("audio") }, { type: "video_url" }],
    ],
    [
      "unsupported",
      "unsupported",
      `Two clips\n${omitted("audio")}\n${omitted("video")}`,
    ],
  ] as const;
  for (const [audio, video, content] of cases) {
    const model: ContextModel = {
      ...config,
      mediaCapabilities: { image: "supported", audio, video },
    };
    const turn = await reopened.turn(model);
    expect(turn.request.messages.at(-1)).toMatchObject({
      role: "tool",
      callId: "mcp_1",
      content,
    });
  }
  expect((await reopened.turn()).request.messages).toEqual(
    base.request.messages,
  );
  const fresh = await reopened.messages.createMessage({
    role: "user",
    agent: "default",
    sessionId: id,
  });
  await reopened.messages.appendPart(fresh.id, {
    type: "text",
    text: "Send both",
    media,
  });
  const explicit = await reopened.context.prepareStep({
    runModel: {
      ...config,
      mediaCapabilities: {
        image: "supported",
        audio: "unsupported",
        video: "unsupported",
      },
    },
    promptSnapshot: {
      systemPrompt: "stable system",
      initiatingUserMessageId: fresh.id,
    },
    sessionId: id,
    directory: home,
    modelId: "fixture",
    toolNames: [],
    tools: [],
  });
  expect(explicit.request.messages.slice(-2)).toMatchObject([
    {
      role: "tool",
      callId: "mcp_1",
      content: `Two clips\n${omitted("audio")}\n${omitted("video")}`,
    },
    {
      role: "user",
      content: [
        { text: "Send both" },
        { type: "input_audio" },
        { type: "video_url" },
      ],
    },
  ]);
});

it("keeps the original joining semantics across parts of a user message with omitted media", async () => {
  const root = await ensureSessionStorage(id);
  const ref = await writeSessionMedia(
    { trustedRoots: () => [{ kind: "session-storage", path: root }] },
    Buffer.from("snapshot"),
    "image/png",
  );
  const db = openSession();
  const user = await db.messages.createMessage({
    role: "user",
    sessionId: id,
    agent: "default",
  });
  await db.messages.appendPart(user.id, { type: "text", text: "Before " });
  await db.messages.appendPart(user.id, {
    type: "text",
    text: "",
    media: [ref],
  });
  await db.messages.appendPart(user.id, { type: "text", text: " after" });
  const result = await db.turn({
    ...config,
    mediaCapabilities: {
      image: "unsupported",
      audio: "unknown",
      video: "unknown",
    },
  });
  expect(result.request.messages.at(-1)).toEqual({
    role: "user",
    content: `Before [Saved media ${ref.path} omitted: the current model does not support image input.] after`,
  });
});

it.each(["bytes", "JPEG edge"] as const)(
  "resizes a historical image over the %s limit only for the lower-limit protocol",
  async (limit) => {
    const root = await ensureSessionStorage(id);
    const width = limit === "bytes" ? 1600 : 8100;
    const height = limit === "bytes" ? 1600 : 10;
    const pixels = Buffer.alloc(width * height * 3, 0x96);
    const source = sharp(pixels, { raw: { width, height, channels: 3 } });
    const format = limit === "bytes" ? "png" : "jpeg";
    const bytes = await (
      format === "png" ? source.png({ compressionLevel: 0 }) : source.jpeg()
    ).toBuffer();
    if (limit === "bytes") expect(bytes.length).toBeGreaterThan(7_500_000);
    else expect(bytes.length).toBeLessThan(7_500_000);
    const ref = await writeSessionMedia(
      { trustedRoots: () => [{ kind: "session-storage", path: root }] },
      bytes,
      `image/${format}`,
    );
    const db = openSession();
    const user = await db.messages.createMessage({
      role: "user",
      sessionId: id,
      agent: "default",
    });
    await db.messages.appendPart(user.id, {
      type: "text",
      text: "",
      media: [ref],
    });
    async function projectedImage(
      protocol: "openai-responses" | "anthropic",
    ): Promise<Buffer> {
      const { request } = await db.turn(config, {
        model: "fixture",
        provider: "fixture",
        endpoint: "https://fixture.invalid/v1",
        protocol,
      });
      const content = request.messages.at(-1)?.content;
      const image =
        typeof content === "object" && content !== null
          ? content.find((block) => block.type === "image_url")
          : undefined;
      if (image?.type !== "image_url")
        throw new Error("Expected an image block");
      return Buffer.from(image.image_url.url.split(",")[1], "base64");
    }
    expect(
      Buffer.compare(await projectedImage("openai-responses"), bytes),
    ).toBe(0);
    const smaller = await projectedImage("anthropic");
    expect(smaller.length).toBeLessThanOrEqual(7_500_000);
    const metadata = await sharp(smaller).metadata();
    expect(metadata.format).toBe(format);
    if (limit === "JPEG edge") expect(metadata.width).toBe(8000);
    expect(
      Buffer.compare(await projectedImage("openai-responses"), bytes),
    ).toBe(0);
    expect(Buffer.compare(await readSessionMedia(ref, id), bytes)).toBe(0);
  },
);

it.each([
  ["audio/ogg", ".ogg"],
  ["audio/flac", ".flac"],
  ["audio/webm", ".webm"],
  ["audio/mp4", ".m4a"],
  ["audio/aac", ".aac"],
  ["video/quicktime", ".mov"],
  ["video/x-matroska", ".mkv"],
])("saves %s snapshots with the %s extension", async (mime, extension) => {
  const root = await ensureSessionStorage(id);
  const ref = await writeSessionMedia(
    { trustedRoots: () => [{ kind: "session-storage", path: root }] },
    Buffer.from(mime),
    mime,
  );
  expect(ref.path.endsWith(extension)).toBe(true);
  expect(await readSessionMedia(ref, id)).toEqual(Buffer.from(mime));
});

it("sends the snapshot to the existing summary client and durably retains its path through repeated compaction", async () => {
  const root = await ensureSessionStorage(id);
  const ref = await writeSessionMedia(
    { trustedRoots: () => [{ kind: "session-storage", path: root }] },
    Buffer.from("snapshot"),
    "image/png",
  );
  const { messages, context } = openSession();
  const old = await messages.createMessage({
    role: "user",
    agent: "default",
    sessionId: id,
  });
  await messages.appendPart(old.id, {
    type: "text",
    text: "Earlier image",
    media: [ref],
  });
  const requests: string[] = [];
  const model: ContextModel = {
    ...config,
    summaryClient: {
      generateSummary(input): Promise<SummaryRequestResult> {
        requests.push(JSON.stringify(input.request.messages));
        return Promise.resolve({
          summaryMessageId: input.summaryMessageId,
          text: "The diagram has two columns.",
          requests: [],
        });
      },
    },
  };
  async function compact(): Promise<void> {
    const large = await messages.createMessage({
      role: "user",
      agent: "default",
      sessionId: id,
    });
    await messages.appendPart(large.id, {
      type: "text",
      text: "a".repeat(85000),
    });
    const newest = await messages.createMessage({
      role: "user",
      agent: "default",
      sessionId: id,
    });
    await messages.appendPart(newest.id, {
      type: "text",
      text: "Keep this recent request.",
    });
    const result = await context.compact(id, {
      force: true,
      runModel: model,
      modelId: "fixture",
      directory: home,
      toolNames: [],
      tools: [],
    });
    expect(result.status, result.error).toBe("compacted");
    const live = await openSession().turn(model);
    expect(JSON.stringify(live.request.messages)).toContain(
      JSON.stringify(ref.path).slice(1, -1),
    );
    expect(JSON.stringify(live.request.messages)).not.toContain("data:image");
  }
  await compact();
  expect(requests[0]).toContain("data:image/png;base64,");
  await compact();
  expect(requests[1]).not.toContain("data:image");
});

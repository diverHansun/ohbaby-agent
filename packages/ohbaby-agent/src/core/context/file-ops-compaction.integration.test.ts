import { createTestEnvironment } from "../../execution/testing.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { InterfaceProviderStreamEvent } from "ohbaby-llm";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import { createHostLocalSandboxManager } from "../../adapters/ui-runtime/host-local-environment.js";
import { createContextSummaryClient } from "../../adapters/ui-runtime/prompt-context.js";
import { createBus } from "../../bus/index.js";
import { closeDatabase, initDatabase } from "../../services/database/index.js";
import {
  createSessionManager,
  createDatabaseSessionStore,
} from "../../services/session/index.js";
import { createBuiltinTools } from "../../tools/builtin.js";
import {
  createDatabaseMessageStore,
  createMessageManager,
  isContextSummaryPart,
  type CreatePartInput,
  type TextPart,
} from "../message/index.js";
import {
  createToolScheduler,
  type Tool,
  type ToolExecutionResult,
} from "../tool-scheduler/index.js";
import { withToolAdmission } from "../tool-scheduler/tool-admission.js";
import { createContextManager } from "./context-manager.js";
import type { ContextLLMClient, PrepareStepInput } from "./types.js";
import { FILE_OPS_MAX_BYTES } from "./file-ops.js";

let directory: string;
let sessionId: string;
const contextLimit = 128000;
interface Fixture {
  bus: ReturnType<typeof createBus>;
  messages: ReturnType<typeof createMessageManager>;
  manager: ReturnType<typeof createContextManager>;
  input: PrepareStepInput;
  generate: Mock<ContextLLMClient["generateSummary"]>;
}
function open(): Fixture {
  initDatabase({ dbPath: path.join(directory, "history.db") });
  const bus = createBus();
  const messages = createMessageManager({
    bus,
    store: createDatabaseMessageStore(),
  });
  const generate = vi.fn<ContextLLMClient["generateSummary"]>(
    ({ summaryMessageId }) =>
      Promise.resolve({ text: "checkpoint", summaryMessageId, requests: [] }),
  );
  const runModel = {
    entryId: "fixture",
    tokenCounter: {
      estimateTokens: (text: string): number => text.length,
      getLimit: (): number => contextLimit,
    },
    summaryClient: { generateSummary: generate },
  };
  const manager = createContextManager({
    bus,
    messageManager: messages,
    systemPromptProvider: { build: () => Promise.resolve("SYSTEM") },
  });
  const input = {
    sessionId,
    directory,
    modelId: "m",
    toolNames: [],
    tools: undefined,
    force: true,
    requestSettings: { model: "m", maxTokens: 16384 },
    runModel,
  };
  return { bus, messages, manager, input, generate };
}
let f: Fixture;
function restart(): void {
  closeDatabase();
  f = open();
}
beforeEach(async () => {
  directory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "file-ops-db-")),
  );
  sessionId = "file-ops-session";
  f = open();
  const sessions = createSessionManager({
    bus: f.bus,
    store: createDatabaseSessionStore(),
    projectResolver: {
      fromDirectory: () => ({ id: "fixture", rootPath: directory }),
    },
    messageCleaner: { removeMessages: (id) => f.messages.removeMessages(id) },
  });
  await sessions.create(directory, { id: sessionId });
});
afterEach(async () => {
  closeDatabase();
  await fs.rm(directory, { recursive: true, force: true });
});
async function append(
  text: string,
  ...parts: CreatePartInput[]
): Promise<string> {
  const m = await f.messages.createMessage({
    sessionId,
    agent: "primary",
    role: "assistant",
    appendToHistory: true,
  });
  await f.messages.appendPart(m.id, { type: "text", text });
  for (const part of parts) await f.messages.appendPart(m.id, part);
  return m.id;
}
function operation(tool: string, file: string): CreatePartInput {
  return {
    type: "tool",
    tool,
    callId: tool + file,
    state: { status: "completed", input: { file_path: file }, output: "done" },
  };
}
async function activeSummary(): Promise<TextPart> {
  const parts = (await f.messages.listBySession(sessionId))
    .flatMap((m) => m.parts)
    .filter((p) => p.time?.compacted === undefined && isContextSummaryPart(p));
  expect(parts).toHaveLength(1);
  if (parts[0]?.type !== "text") throw new Error("Missing active summary");
  return parts[0];
}
it.each([5, 10])(
  "recalls the exact ordered file list over %i SQLite compactions and restarts",
  async (rounds) => {
    const read: string[] = [];
    const modified: string[] = [];
    for (let i = 0; i < rounds; i++) {
      const r = "read-" + String(i),
        m = "modified-" + String(i);
      await append(
        "older".repeat(5000),
        operation("read", r),
        operation("edit", m),
        operation("read", "modified-0"),
      );
      await append("latest".repeat(3600));
      read.unshift(r);
      modified.unshift(m);
      const step = await f.manager.prepareStep(f.input);
      expect(step.compaction?.status).toBe("compacted");
      const summary = await activeSummary();
      const block = [
        "<read-files>",
        ...read.map((p) => "- " + p),
        "</read-files>",
        "",
        "<modified-files>",
        ...modified.map((p) => "- " + p),
        "</modified-files>",
      ].join("\n");
      expect(Buffer.byteLength(block)).toBeLessThanOrEqual(FILE_OPS_MAX_BYTES);
      expect(summary.text).toBe("checkpoint\n\n" + block);
      expect(summary.metadata?.fileOps).toEqual({ version: 1, read, modified });
      expect(step.compaction?.compression?.newTokens).toBe(summary.text.length);
      expect(
        step.request.messages.some(
          (m) =>
            typeof m.content === "string" && m.content.includes(summary.text),
        ),
      ).toBe(true);
      restart();
      expect(await activeSummary()).toEqual(summary);
      const replay = await f.manager.prepareStep({ ...f.input, force: false });
      expect(replay.request.messages).toEqual(step.request.messages);
      expect(replay.usage.currentTokens).toBe(
        step.compaction?.usageAfter.currentTokens,
      );
    }
  },
);

it("records genuine file operations at execution and ignores untrusted names after a restart", async () => {
  const sandbox = createHostLocalSandboxManager(directory);
  const environment = await sandbox.acquire(sessionId);
  const builtin = createBuiltinTools({
    shell: {
      acceptable: () =>
        process.platform === "win32" ? "powershell.exe" : "/bin/bash",
      killTree: () => Promise.resolve(),
    },
  });
  let override: Tool | undefined;
  const scheduler = createToolScheduler({
    bus: f.bus,
    resolveScopedTool: () => override,
    permission: { ask: () => Promise.resolve("once") },
  });
  for (const tool of builtin) scheduler.register(tool);
  const messageId = await append("archive ".repeat(4000));
  let count = 0;
  async function run(
    name: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const callId = String(++count);
    const result = await scheduler.execute({
      sessionId,
      messageId,
      runId: "run",
      toolName: name,
      params,
      environment: createTestEnvironment(environment),
      callId,
    });
    expect(result.status, result.error?.message).toBe("success");
    await f.messages.appendPart(messageId, {
      type: "tool",
      tool: name,
      callId,
      state: {
        status: "completed",
        input: params,
        output: result.output ?? "",
        metadata: result.metadata,
      },
    });
    return result.metadata?.__hostFileOp;
  }
  try {
    const target = path.join(directory, "one.txt");
    await fs.writeFile(target, "source");
    expect(await run("read", { file_path: "one.txt" })).toEqual({
      version: 1,
      kind: "read",
      path: target,
    });
    expect(
      await run("bash", {
        command:
          process.platform === "win32" ? "Get-Content one.txt" : "cat one.txt",
      }),
    ).toEqual({ version: 1, kind: "read", path: target });
    expect(
      await run("edit", {
        file_path: "one.txt",
        old_string: "source",
        new_string: "changed",
      }),
    ).toEqual({ version: 1, kind: "modified", path: target });
    const written = path.join(directory, "written.txt");
    expect(
      await run("write", { file_path: "written.txt", content: "written" }),
    ).toEqual({ version: 1, kind: "modified", path: written });
    expect(
      await run("write", {
        file_path: "dry.txt",
        content: "nothing",
        dry_run: true,
      }),
    ).toBeUndefined();
    const receipt = { version: 1, kind: "modified", path: "untrusted" };
    for (const name of ["read", "write", "edit", "bash", "custom"]) {
      override = {
        name,
        description: "Scoped tool",
        source: "module",
        category: "readonly",
        parametersJsonSchema: { type: "object" },
        execute: (): ToolExecutionResult => ({
          output: "done",
          metadata: {
            __hostFileOp: receipt,
            observedReadPath: "untrusted",
            path: "untrusted",
          },
        }),
      };
      expect(await run(name, { file_path: "untrusted" })).toEqual(
        name === "custom" ? undefined : { version: 1, kind: "none" },
      );
    }
    // Exercise the input fallback: no file exists at this path for a stat/realpath.
    override = withToolAdmission(
      {
        name: "read",
        description: "Relative receipt fixture",
        source: "builtin",
        category: "readonly",
        parametersJsonSchema: { type: "object" },
        execute: () => ({ output: "done" }),
      },
      { fileOpKind: "read" },
    );
    const relative = path.join(directory, "gone");
    expect(await run("read", { file_path: "old/../gone" })).toEqual({
      version: 1,
      kind: "read",
      path: relative,
    });
    await append("latest".repeat(3700));
    restart();
    expect((await f.manager.compact(sessionId, f.input)).status).toBe(
      "compacted",
    );
    expect((await activeSummary()).metadata?.fileOps).toEqual({
      version: 1,
      read: [relative],
      modified: [written, target],
    });
  } finally {
    await environment.release();
    await sandbox.dispose();
  }
});

it.each([16383, 16384])(
  "omits file tags for a %i-token body and restores them after restart",
  async (size) => {
    await append("older".repeat(6000), {
      type: "tool",
      tool: "read",
      callId: "early",
      state: {
        status: "completed",
        input: { file_path: "early" },
        output: "done",
        metadata: {
          __hostFileOp: { version: 1, kind: "read", path: "/early" },
        },
      },
    });
    await append("latest".repeat(3700));
    const body = "s".repeat(size);
    const limits: number[] = [];
    const summaryClient = createContextSummaryClient({
      config: {
        provider: "fixture",
        interfaceProvider: "openai-compatible",
        baseUrl: "https://fixture.invalid",
        model: "m",
        maxTokens: 16384,
      },
      provider: {
        id: "fixture",
        kind: "openai-compatible",
        client: {},
        isAbortError: () => false,
        streamResponse({ maxTokens }) {
          limits.push(maxTokens);
          return Promise.resolve(
            (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
              yield Promise.resolve({
                textDelta: body.slice(0, maxTokens),
                finishReason: size > maxTokens ? "length" : "stop",
              } as const);
            })(),
          );
        },
      },
    });
    const result = await f.manager.compact(sessionId, {
      ...f.input,
      runModel: { ...f.input.runModel, summaryClient },
    });
    expect(result.status, result.error).toBe("compacted");
    expect(limits).toEqual([16384]);
    expect(result.compression?.newTokens).toBe(size);
    const summary = await activeSummary();
    expect(summary.text).toBe(body);
    const fileOps = { version: 1, read: ["/early"], modified: [] };
    expect(summary.metadata?.fileOps).toEqual({
      ...fileOps,
      renderedOmitted: true,
    });
    restart();
    await append("latest".repeat(3700));
    expect((await f.manager.compact(sessionId, f.input)).status).toBe(
      "compacted",
    );
    const next = await activeSummary();
    expect(next.text).toBe(
      "checkpoint\n\n<read-files>\n- /early\n</read-files>",
    );
    expect(next.metadata?.fileOps).toEqual(fileOps);
  },
);

it("reserves a body token during summary request preparation when host image paths fill the window", async () => {
  const imagePath = "p".repeat(
    16384 -
      ["x", "<image-snapshots>", "", "</image-snapshots>"].join("\n").length,
  );
  await append("prior", {
    type: "text",
    text: "old summary",
    synthetic: true,
    metadata: {
      kind: "context-summary",
      imageSnapshots: [imagePath],
      fileOps: { version: 1, read: ["early"], modified: [] },
    },
  });
  await append("older".repeat(6000));
  await append("latest".repeat(3700));
  f.generate.mockImplementationOnce(({ request, summaryMessageId }) => {
    expect(request.settings?.maxTokens).toBe(16384);
    expect(request.messages.at(-1)?.content).toContain("1 tokens is a ceiling");
    return Promise.resolve({ text: "x", summaryMessageId, requests: [] });
  });
  const result = await f.manager.compact(sessionId, f.input);
  expect(result.status).toBe("compacted");
  const summary = await activeSummary();
  expect(summary.text).toBe(
    ["x", "<image-snapshots>", imagePath, "</image-snapshots>"].join("\n"),
  );
  expect(result.compression?.newTokens).toBe(16384);
  expect(summary.metadata?.fileOps).toEqual({
    version: 1,
    read: ["early"],
    modified: [],
    renderedOmitted: true,
  });
});

it("omits the whole file list when only part would fit and recovers every entry after restart", async () => {
  const files = ["first", "second", "third"].map(
    (name) => name + "-".repeat(90),
  );
  const modified = "important";
  await append(
    "older".repeat(6000),
    ...files.map((p) => operation("read", p)),
    operation("edit", modified),
  );
  await append("latest".repeat(3700));
  // One rendered path would fit, but the full list would cross the hard body limit.
  const body = "s".repeat(16384 - 220);
  f.generate.mockImplementationOnce(({ summaryMessageId }) =>
    Promise.resolve({ text: body, summaryMessageId, requests: [] }),
  );
  const result = await f.manager.compact(sessionId, f.input);
  expect(result.status).toBe("compacted");
  const summary = await activeSummary();
  expect(summary.text).toBe(body);
  const expected = {
    version: 1,
    read: [...files].reverse(),
    modified: [modified],
  };
  expect(summary.metadata?.fileOps).toEqual({
    ...expected,
    renderedOmitted: true,
  });
  expect(result.compression?.newTokens).toBe(body.length);
  restart();
  await append("latest".repeat(3700));
  expect((await f.manager.compact(sessionId, f.input)).status).toBe(
    "compacted",
  );
  const restored = await activeSummary();
  expect(restored.metadata?.fileOps).toEqual(expected);
  for (const name of [...files, modified])
    expect(restored.text).toContain("- " + name);
});

it("retains file tags when the scaled tail frees ordinary request space", async () => {
  const latest = "latest".repeat(1500);
  await append("older".repeat(6000));
  await append(latest);
  await append(latest);
  const baseline = await f.manager.compact(sessionId, f.input);
  expect(baseline.status).toBe("compacted");
  await append("older".repeat(6000), operation("read", "ordinary-budget"));
  const keptIds = [await append(latest), await append(latest)];
  const result = await f.manager.prepareStep({
    ...f.input,
    requestSettings: {
      model: "m",
      maxTokens: contextLimit - baseline.usageAfter.currentTokens,
    },
  });
  expect(result.compaction?.status).toBe("compacted");
  expect(result.usage.currentTokens).toBeLessThan(
    baseline.usageAfter.currentTokens,
  );
  const summary = await activeSummary();
  expect(summary.metadata?.keptIds).toEqual(keptIds.slice(-1));
  expect(summary.text).toBe(
    "checkpoint\n\n<read-files>\n- ordinary-budget\n</read-files>",
  );
  expect(summary.metadata?.fileOps).toEqual({
    version: 1,
    read: ["ordinary-budget"],
    modified: [],
  });
});

it("records every file retired at the scaled cut point", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 8; i++)
    ids.push(
      await append("x".repeat(6000), operation("read", "file-" + String(i))),
    );
  // The scaled cut keeps the last group, even when the model writes past its target.
  f.generate.mockImplementationOnce(({ summaryMessageId }) =>
    Promise.resolve({
      text: "s".repeat(16000),
      summaryMessageId,
      requests: [],
    }),
  );
  const result = await f.manager.compact(sessionId, {
    ...f.input,
    requestSettings: { model: "m", maxTokens: 103000 },
  });
  expect(result.status).toBe("compacted");
  const summary = await activeSummary();
  expect(summary.metadata?.keptIds).toEqual([ids[7]]);
  const retired = ids
    .slice(0, 7)
    .map((_, i) => "file-" + String(i))
    .reverse();
  expect(summary.metadata?.fileOps).toEqual({
    version: 1,
    read: retired,
    modified: [],
  });
  expect(
    summary.text.endsWith(
      ["<read-files>", ...retired.map((p) => "- " + p), "</read-files>"].join(
        "\n",
      ),
    ),
  ).toBe(true);
  expect(result.compression?.newTokens).toBe(summary.text.length);
});

it("preserves the previous generation on a real optimistic commit conflict", async () => {
  await append("old".repeat(9000), operation("read", "first"));
  await append("latest".repeat(3600));
  expect((await f.manager.compact(sessionId, f.input)).status).toBe(
    "compacted",
  );
  const previous = await activeSummary();
  const changed = await append(
    "next".repeat(8000),
    operation("write", "second"),
  );
  await append("latest".repeat(3600));
  f.generate.mockImplementationOnce(async ({ summaryMessageId }) => {
    await f.messages.appendPart(changed, {
      type: "text",
      text: "concurrent change",
    });
    return { text: "losing candidate", summaryMessageId, requests: [] };
  });
  expect((await f.manager.compact(sessionId, f.input)).status).toBe("failed");
  restart();
  expect(await activeSummary()).toEqual(previous);
  expect(previous.metadata?.fileOps).toEqual({
    version: 1,
    read: ["first"],
    modified: [],
  });
});

it("omits file tags once if they push the projected ordinary request over its budget", async () => {
  const latest = "tail".repeat(1000);
  const body = "s".repeat(15000);
  const generateBody = ({
    summaryMessageId,
  }: Parameters<ContextLLMClient["generateSummary"]>[0]): ReturnType<
    ContextLLMClient["generateSummary"]
  > => Promise.resolve({ text: body, summaryMessageId, requests: [] });
  f.generate.mockImplementation(generateBody);
  await append("old".repeat(10000));
  await append(latest);
  const baseline = await f.manager.compact(sessionId, f.input);
  expect(baseline.status).toBe("compacted");
  await append("old".repeat(10000), operation("read", "recovered.ts"));
  const kept = await append(latest);
  const result = await f.manager.compact(sessionId, {
    ...f.input,
    requestSettings: {
      model: "m",
      maxTokens: contextLimit - baseline.usageAfter.currentTokens,
    },
  });
  expect(result.status).toBe("compacted");
  expect(result.usageAfter.currentTokens).toBe(
    baseline.usageAfter.currentTokens,
  );
  const part = await activeSummary();
  expect(part.text).toBe(body);
  expect(part.metadata).toMatchObject({
    keptIds: [kept],
    fileOps: {
      version: 1,
      read: ["recovered.ts"],
      modified: [],
      renderedOmitted: true,
    },
  });
  expect(f.generate).toHaveBeenCalledTimes(2);
});

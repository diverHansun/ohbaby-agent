import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
  LLMClientInstance,
  ModelMessage,
} from "ohbaby-llm";
import { createPersistentUiBackendClient } from "../../adapters/ui-persistent.js";
import { closeDatabase, getDatabase } from "../database/index.js";

function textOf(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content;
  return (
    message.content?.flatMap((p) => ("text" in p ? [p.text] : [])).join("\n") ??
    ""
  );
}
function response(textDelta: string): InterfaceProviderStreamEvent {
  return { textDelta, finishReason: "stop" };
}

it("recovers two parallel writers after five compactions and SQLite reopen, keeps two explorers read-only, and appends a reused instance's new handoff", async () => {
  const tmp = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "scratch-handoff-")),
  );
  const project = path.join(tmp, "project");
  await fs.mkdir(project);
  vi.stubEnv("OHBABY_HOME", path.join(tmp, "home"));
  const childRequests = new Map<string, ModelMessage[][]>();
  const reads = new Map<string, string[]>();
  const recovered = new Map<string, string>();
  const dispatched = new Set<string>();
  let parentAgentId = "";
  let serial = 0;
  function calls(
    name: string,
    inputs: Record<string, unknown>[],
  ): InterfaceProviderStreamEvent {
    return {
      finishReason: "tool_calls",
      toolCallDeltas: inputs.map((input, index) => ({
        index,
        id: "tool-" + String(++serial),
        name,
        argumentsDelta: JSON.stringify(input),
      })),
    };
  }
  function answer(
    request: InterfaceProviderRequest,
  ): InterfaceProviderStreamEvent {
    if (request.purpose === "context-summary")
      return response(
        "<state_snapshot>Resume the current assignment.</state_snapshot>",
      );
    if (request.purpose !== "agent-step") return response("Parallel notes");
    const messages = request.messages;
    const user = messages.filter((m) => m.role === "user").map(textOf);
    if (
      user.findLast((s) => !s.startsWith("<system-reminder>")) ===
      "Fail before output"
    )
      throw Object.assign(
        new Error("Fixture rejected request before any output"),
        { status: 400 },
      );
    const task = user.findLast((s) =>
      /^(Writer|Explorer|Reuse|Delegate|Recover)/u.test(s),
    );
    const isChild = messages.some(
      (m) => m.role === "system" && textOf(m).includes("<subagent_base>"),
    );
    if (isChild) {
      const dir = user
        .flatMap((s) =>
          [...s.matchAll(/^Subagent handoff directory: (.+)$/gmu)].map(
            (m) => m[1],
          ),
        )
        .at(-1);
      if (!dir) throw new Error("Missing handoff on first child request");
      const requests = childRequests.get(dir) ?? [];
      requests.push(JSON.parse(JSON.stringify(messages)) as ModelMessage[]);
      childRequests.set(dir, requests);
      const writable = request.tools?.some((t) => t.name === "write") ?? false;
      if (task?.startsWith("Explorer")) {
        assert(
          messages.some(
            (m) =>
              m.role === "system" &&
              textOf(m).includes(
                "including the handoff directory. Return your conclusions directly as concise text.",
              ),
          ),
        );
      }
      if (requests.length === 1 && task?.startsWith("Writer") && writable)
        return calls("write", [
          {
            file_path: path.join(dir, "note.md"),
            content: "note for " + task,
          },
        ]);
      return response("Child finished");
    }
    if (!task) return response("Done");
    if (dispatched.has(task)) {
      if (task.startsWith("Recover"))
        recovered.set(
          task,
          messages
            .filter((m) => m.role === "tool")
            .map(textOf)
            .slice(-2)
            .join("\n"),
        );
      return response("Done");
    }
    dispatched.add(task);
    if (task === "Delegate")
      return calls(
        "agent",
        ["Writer A", "Writer B", "Explorer A", "Explorer B"].map((name) => ({
          action: "spawn",
          name,
          role: name.startsWith("Writer") ? "generic" : "explore",
          prompt: name,
          mode: "background",
        })),
      );
    if (task === "Reuse")
      return calls("agent", [
        { action: "send", agent_id: parentAgentId, message: "Writer A again" },
      ]);
    if (task.startsWith("Recover")) {
      const manifest = user.findLast((s) =>
        s.includes("Session scratch files (under "),
      );
      const root = manifest?.match(
        /Session scratch files \(under (.+)\):/u,
      )?.[1];
      if (!root || !manifest)
        throw new Error("Missing post-compaction manifest");
      const listed = [
        ...manifest.matchAll(/^- (handoffs\/[^/]+\/note\.md) \(/gmu),
      ].map((m) => path.join(root, m[1]));
      reads.set(task, listed);
      return calls(
        "read",
        listed.map((file_path) => ({ file_path })),
      );
    }
    return response("Done");
  }
  const llmClient: LLMClientInstance = {
    config: {
      provider: "fixture",
      model: "fixture",
      apiKeyEnv: "UNSET",
      baseUrl: "https://fixture.invalid",
      interfaceProvider: "openai-compatible",
      temperature: 0,
      maxTokens: 1024,
    },
    provider: {
      id: "fixture",
      kind: "openai-compatible",
      client: {},
      isAbortError: () => false,
      streamResponse(
        request,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        const event = answer(request);
        return Promise.resolve(
          (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
            yield await Promise.resolve(event);
          })(),
        );
      },
    },
  };
  const options = {
    workdir: project,
    dbPath: path.join(tmp, "test.db"),
    enableSnapshots: false,
    llmClient,
  };
  function openClient(): ReturnType<typeof createPersistentUiBackendClient> {
    const backend = createPersistentUiBackendClient(options);
    backend.subscribeEvents((event) => {
      if (event.type === "permission.requested")
        void backend.respondPermission(event.request.id, {
          choiceId: "allow_once",
        });
    });
    return backend;
  }
  let client = openClient();
  try {
    const sessionId = (await client.createSession()).id;
    await client.setPermission({ sessionId, level: "full-access" });
    async function turn(prompt: string): Promise<void> {
      const result = await client.submitPromptAndWait(prompt, { sessionId });
      expect(result.prompt.status, prompt).toBe("succeeded");
    }
    await turn("Delegate");
    const children = await vi.waitFor(
      async () => {
        const { instances } = await client.listSubagentInstances({
          rootSessionId: sessionId,
        });
        expect(instances).toHaveLength(4);
        expect(instances.map((i) => i.status)).toEqual([
          "completed",
          "completed",
          "completed",
          "completed",
        ]);
        return instances;
      },
      { timeout: 10000 },
    );
    const scratch = path.join(tmp, "home", "sessions", sessionId, "scratch");
    const writerDirs: string[] = [];
    for (const child of children) {
      const id = child.latestExecutionId;
      assert(id, "Missing execution id");
      const dir = path.join(scratch, "handoffs", id) + path.sep;
      expect(Buffer.byteLength(id)).toBeLessThanOrEqual(120);
      const steps = childRequests.get(dir);
      assert(steps, "No requests observed for " + dir);
      expect(
        steps[0].some((m) =>
          textOf(m).includes("Subagent handoff directory: " + dir),
        ),
      ).toBe(true);
      const writer = child.displayName.startsWith("Writer");
      if (writer) {
        expect(steps.length).toBe(2);
        expect(
          steps[1]
            .flatMap((m) => textOf(m).split("\n"))
            .filter((l) => l.startsWith("Subagent handoff directory: ")),
        ).toHaveLength(1);
        writerDirs.push(dir);
        expect(await fs.readFile(path.join(dir, "note.md"), "utf8")).toBe(
          "note for " + child.displayName,
        );
      } else
        await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    }
    function latestIdleReceipt(): string | undefined {
      return getDatabase()
        .prepare<{
          anchor: string;
        }>(
          "SELECT json_extract(value,'$.anchorAssistantId') AS anchor FROM app_state WHERE scope='reminder-empty-sample' AND json_extract(key,'$[0]')=? AND json_extract(key,'$[3]')='active-work' ORDER BY updated_at DESC LIMIT 1",
        )
        .get(sessionId)?.anchor;
    }
    for (let generation = 1; generation <= 5; generation++) {
      // Give the real compactor enough eligible history to exceed its retained-tail budget.
      await turn("Historical observation one. ".repeat(2000));
      await turn("Historical observation two. ".repeat(2000));
      const result = await vi.waitFor(
        () => client.compactSession({ sessionId, force: true }),
        { timeout: 5000 },
      );
      expect(result.status).toBe("compacted");
      if (generation === 3) {
        await client.dispose();
        closeDatabase();
        client = openClient();
        await client.initializeSession(sessionId);
      }
      let failedAnchor: string | undefined;
      if (generation === 3) {
        const failed = await client.submitPromptAndWait("Fail before output", {
          sessionId,
        });
        expect(failed.prompt.status).toBe("failed");
        failedAnchor = latestIdleReceipt();
        expect(failedAnchor).toBeDefined();
      }
      const task = "Recover " + String(generation);
      await turn(task);
      if (failedAnchor) {
        const retryAnchor = latestIdleReceipt();
        expect(retryAnchor).toBeDefined();
        expect(retryAnchor).not.toBe(failedAnchor);
      }
      expect(reads.get(task)?.sort()).toEqual(
        writerDirs.map((d) => path.join(d, "note.md")).sort(),
      );
      expect(recovered.get(task)).toContain("note for Writer A");
      expect(recovered.get(task)).toContain("note for Writer B");
    }
    const first = children.find((i) => i.displayName === "Writer A");
    assert(first?.latestExecutionId);
    parentAgentId = first.subagentId;
    await turn("Reuse");
    const second = await vi.waitFor(
      async () => {
        const instance = (
          await client.listSubagentInstances({ rootSessionId: sessionId })
        ).instances.find((i) => i.subagentId === parentAgentId);
        assert(instance?.latestExecutionId);
        expect(instance.latestExecutionId).not.toBe(first.latestExecutionId);
        expect(instance.status).toBe("completed");
        return instance;
      },
      { timeout: 10000 },
    );
    assert(second.latestExecutionId);
    const dirFor = (id: string): string =>
      path.join(scratch, "handoffs", id) + path.sep;
    expect(
      new Set([first.latestExecutionId, second.latestExecutionId]).size,
    ).toBe(2);
    const firstDir = dirFor(first.latestExecutionId);
    const secondDir = dirFor(second.latestExecutionId);
    const before = childRequests.get(firstDir)?.at(-1);
    const next = childRequests.get(secondDir)?.[0];
    assert(before && next);
    expect(JSON.stringify(next.slice(0, before.length))).toBe(
      JSON.stringify(before),
    );
    expect(
      next.slice(before.length).some((m) => textOf(m).includes(secondDir)),
    ).toBe(true);
    expect(await fs.readFile(path.join(firstDir, "note.md"), "utf8")).toBe(
      "note for Writer A",
    );
  } finally {
    await client.dispose();
    closeDatabase();
    vi.unstubAllEnvs();
    await fs.rm(tmp, { recursive: true, force: true });
  }
}, 60000);

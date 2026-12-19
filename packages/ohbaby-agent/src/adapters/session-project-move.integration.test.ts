import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LLMClientInstance } from "ohbaby-llm";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import { ensureDefaultDirectory } from "../paths/index.js";
import { resolveSessionStorageDir } from "../paths/session-storage.js";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
} from "../services/database/index.js";
import { INITIAL_MIGRATIONS } from "../services/database/migrations.js";
import {
  commitSessionWorkspaceMove,
  getGlobalSession,
  planSessionWorkspaceMove,
} from "../services/session/index.js";
import {
  createPersistentUiBackendClient,
  type PersistentUiBackendClient,
} from "./ui-persistent.js";

const TITLE_MARKER =
  "Write a short conversation title that identifies the user's task.";

interface ProviderLog {
  readonly turns: string[];
  readonly tools?: string[][];
}

interface ToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

/** Records each non-title turn; turns mentioning `blockOn` wait for `release`. */
function createLLM(input: {
  readonly log: ProviderLog;
  readonly blockOn?: string;
  readonly release?: Promise<void>;
  readonly nextTool?: (content: string) => ToolCall | undefined;
}): LLMClientInstance<{ readonly kind: "fake" }> {
  return {
    provider: {
      id: "fake",
      kind: "openai-compatible",
      client: { kind: "fake" },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        const all = request.messages
          .flatMap(({ content }) =>
            typeof content === "string"
              ? [content]
              : (content?.map((part) =>
                  part.type === "text" ? part.text : JSON.stringify(part),
                ) ?? []),
          )
          .join("\n");
        const isTitle = all.includes(TITLE_MARKER);
        if (!isTitle) input.log.turns.push(all);
        if (request.purpose === "agent-step")
          input.log.tools?.push(request.tools?.map((tool) => tool.name) ?? []);
        const block =
          !isTitle &&
          input.blockOn !== undefined &&
          all.includes(input.blockOn);
        return Promise.resolve(
          (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
            if (block) await input.release;
            const tool =
              request.purpose === "agent-step"
                ? input.nextTool?.(all)
                : undefined;
            if (tool) {
              yield {
                finishReason: "tool_calls",
                toolCallDeltas: [
                  {
                    index: 0,
                    id: crypto.randomUUID(),
                    name: tool.name,
                    argumentsDelta: JSON.stringify(tool.args),
                  },
                ],
              };
            } else {
              yield {
                textDelta: isTitle ? "Title" : "ok",
                finishReason: "stop",
              };
            }
          })(),
        );
      },
      isAbortError: () => false,
    },
    config: {
      provider: "fake",
      model: "fake-model",
      modelProfiles: [
        {
          model: "fake-model",
          contextWindowTokens: 128000,
          reasoningCapabilities: {
            mode: "none",
            wire: "none",
            supportsDisabled: true,
          },
        },
      ],
      apiKeyEnv: "FAKE_API_KEY",
      baseUrl: "https://example.invalid/v1",
      interfaceProvider: "openai-compatible",
      temperature: 0,
      maxTokens: 128,
    },
  };
}

let root: string;
let workspaceA: string;
let workspaceB: string;
const clients: PersistentUiBackendClient[] = [];

function createClient(
  workdir: string,
  llm: LLMClientInstance<{ readonly kind: "fake" }>,
): PersistentUiBackendClient {
  const client = createPersistentUiBackendClient({
    dbPath: join(root, "agent.db"),
    llmClient: llm,
    workdir,
  });
  clients.push(client);
  return client;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ohbaby-session-move-")));
  vi.stubEnv("OHBABY_HOME", join(root, ".ohbaby"));
  workspaceA = join(root, "a");
  workspaceB = join(root, "b");
  await mkdir(workspaceA);
  await mkdir(workspaceB);
});

afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.dispose()));
  closeDatabase();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("moving a session between workspaces", () => {
  it("rejects a mismatched primary before creation and ignores initial workspaces on existing sessions", async () => {
    const client = createClient(workspaceA, createLLM({ log: { turns: [] } }));
    const mismatch = {
      workspaceDirectory: workspaceB,
      additionalWorkspaceDirectories: [],
    };
    const sessionId = "initial_workspaces";
    await expect(
      client.submitPromptAccepted("wrong", {
        sessionId,
        initialWorkspaces: mismatch,
      }),
    ).rejects.toMatchObject({
      code: "PROMPT_SUBMISSION_REJECTED",
      message: expect.stringContaining(workspaceB) as unknown,
    });
    expect(getGlobalSession(sessionId)).toBeNull();
    await client.submitPromptAndWait("start", {
      sessionId,
      initialWorkspaces: {
        workspaceDirectory: workspaceA,
        additionalWorkspaceDirectories: [workspaceB],
      },
    });
    await client.submitPromptAndWait("keep selection", {
      sessionId,
      initialWorkspaces: mismatch,
    });
    expect(getGlobalSession(sessionId)).toMatchObject({
      workspaceDirectory: workspaceA,
      additionalWorkspaceDirectories: [workspaceB],
    });
  });

  it.each(["createSession", "new"])(
    "does not reuse empty sessions with extra grants via %s",
    async (entry) => {
      const client = createClient(
        workspaceA,
        createLLM({ log: { turns: [] } }),
      );
      const { id } = await client.createSession();
      await commitSessionWorkspaceMove(
        planSessionWorkspaceMove(id, {
          workspaceDirectory: workspaceA,
          additionalWorkspaceDirectories: [workspaceB],
        }),
      );
      let next: string | null;
      if (entry === "createSession") {
        next = (await client.createSession({ reuseSessionId: id })).id;
      } else {
        await client.executeCommand({
          argv: [],
          clientInvocationId: "new",
          commandId: "new",
          path: ["new"],
          raw: "/new",
          rawArgs: "",
          surface: "tui",
        });
        next = (await client.getSnapshot()).activeSessionId;
      }
      if (!next) throw new Error("Expected a new session");
      expect(next).not.toBe(id);
      expect(
        getGlobalSession(next)?.additionalWorkspaceDirectories ?? [],
      ).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "S3-4 preserves scratch writes and npm test without approvals in a no-workspace chat",
    async () => {
      const log: ProviderLog = { turns: [] };
      const tools = [
        { name: "write", args: { file_path: "note.txt", content: "scratch" } },
        { name: "bash", args: { command: "npm test", auto_background: false } },
      ];
      const client = createClient(
        await ensureDefaultDirectory(),
        createLLM({ log, nextTool: () => tools.shift() }),
      );
      const { id: sessionId } = await client.createSession();
      const scratch = join(resolveSessionStorageDir(sessionId), "scratch");
      await mkdir(scratch, { recursive: true });
      await writeFile(
        join(scratch, "package.json"),
        JSON.stringify({ scripts: { test: "echo scratch-npm-passed" } }),
      );
      let approvals = 0;
      client.subscribePermissionEvents((event) => {
        if (event.type !== "permission.requested") return;
        approvals++;
        void client.respondPermission(event.request.id, { choiceId: "reject" });
      });
      const { prompt } = await client.submitPromptAndWait("scratch check", {
        sessionId,
      });
      expect(approvals).toBe(0);
      expect(await readFile(join(scratch, "note.txt"), "utf8")).toBe("scratch");
      expect(log.turns.at(-1)).toContain("scratch-npm-passed");
      const target = { sessionId, promptId: prompt.promptId };
      const preview = await client.previewRewind(target);
      expect(preview.unavailable).toEqual([]);
      await client.rewindSession({
        ...target,
        files: "restore",
        planHash: preview.planHash,
      });
      await expect(readFile(join(scratch, "note.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(approvals).toBe(0);
    },
  );

  it.skipIf(process.platform === "win32")(
    "S3-12/13/15 keeps additional directories out of instructions and checks current grants at rewind",
    async () => {
      const log: ProviderLog = { turns: [], tools: [] };
      await writeFile(
        join(workspaceA, "AGENTS.md"),
        "instructions-for-primary-A",
      );
      await writeFile(
        join(workspaceB, "AGENTS.md"),
        "instructions-for-secondary-B",
      );
      const note = join(workspaceB, "note.txt");
      await writeFile(note, "original");
      const outside = join(root, "outside.txt");
      const tools: ToolCall[] = [];
      const client = createClient(
        workspaceA,
        createLLM({ log, nextTool: () => tools.shift() }),
      );
      const secondLog: ProviderLog = { turns: [] };
      const second = createClient(workspaceB, createLLM({ log: secondLog }));
      const other = await second.createSession();
      const { id: sessionId } = await client.createSession();
      const select = (
        additional: string[],
      ): ReturnType<typeof commitSessionWorkspaceMove> =>
        commitSessionWorkspaceMove(
          planSessionWorkspaceMove(sessionId, {
            workspaceDirectory: workspaceA,
            additionalWorkspaceDirectories: additional,
          }),
        );
      await client.submitPromptAndWait("before adding B", { sessionId });
      expect(log.turns[0]).toContain("instructions-for-primary-A");
      expect(log.turns[0]).not.toContain(workspaceB + " (additional)");
      await select([workspaceB]);
      const approvals: string[] = [];
      second.subscribePermissionEvents((event) => {
        if (event.type === "permission.requested") approvals.push("B");
      });
      client.subscribePermissionEvents((event) => {
        if (event.type !== "permission.requested") return;
        approvals.push("A");
        void client.respondPermission(event.request.id, {
          choiceId: "reject",
        });
      });
      tools.push(
        { name: "bash", args: { command: "pwd", cwd: workspaceB } },
        { name: "write", args: { file_path: note, content: "revised" } },
        {
          name: "bash",
          args: { command: "echo review > ../outside.txt", cwd: workspaceB },
        },
      );
      const { prompt } = await client.submitPromptAndWait(
        "check both directories",
        { sessionId },
      );
      expect(log.tools?.[0]).toContain("bash");
      expect(log.tools?.[1]).toEqual(log.tools?.[0]);
      expect(log.turns[1]).toContain(workspaceB + " (additional)");
      expect(approvals).toEqual(["A"]);
      await expect(readFile(outside)).rejects.toMatchObject({ code: "ENOENT" });
      expect(log.turns.join("\n")).not.toContain(
        "instructions-for-secondary-B",
      );
      expect(secondLog.turns).toHaveLength(0);
      expect(await readFile(note, "utf8")).toBe("revised");
      const target = { sessionId, promptId: prompt.promptId };
      const preview = await client.previewRewind(target);
      expect(preview.unavailable).toEqual([]);
      const result = await client.rewindSession({
        ...target,
        files: "restore",
        planHash: preview.planHash,
      });
      expect(await readFile(note, "utf8")).toBe("original");
      if (result.undoRewindRevision === undefined)
        throw new Error("missing undo");
      await client.undoRewind({
        sessionId,
        revision: result.undoRewindRevision,
      });
      await select([]);
      expect((await client.previewRewind(target)).unavailable).toMatchObject([
        { path: note, reason: "unreadable" },
      ]);
      expect(await readFile(note, "utf8")).toBe("revised");
      expect(getGlobalSession(other.id)?.workspaceDirectory).toBe(workspaceB);
      await commitSessionWorkspaceMove(
        planSessionWorkspaceMove(sessionId, workspaceB),
      );
      await second.submitPromptAndWait("now in B", { sessionId });
      expect(secondLog.turns.at(-1)).toContain("instructions-for-secondary-B");
    },
  );

  it("S3-3 revokes writes in the original cwd before the running turn ends", async () => {
    const sessionId = "revoked_mid_turn";
    const log: ProviderLog = { turns: [] };
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tools = [
      {
        name: "write",
        args: { file_path: join(workspaceB, "new.txt"), content: "allowed" },
      },
      {
        name: "write",
        args: { file_path: "revoked.txt", content: "forbidden" },
      },
    ];
    const client = createClient(
      workspaceA,
      createLLM({
        log,
        blockOn: "change the workspace",
        release: released,
        nextTool: () => tools.shift(),
      }),
    );
    let asked = 0;
    client.subscribePermissionEvents((event) => {
      if (event.type !== "permission.requested") return;
      asked++;
      void client.respondPermission(
        event.request.id,
        { choiceId: "reject" },
        {
          rootSessionId: event.rootSessionId,
          permissionEpoch: event.permissionEpoch,
        },
      );
    });
    try {
      const receipt = await client.submitPromptAccepted(
        "change the workspace",
        { sessionId },
      );
      await vi.waitFor(() => {
        expect(log.turns).toHaveLength(1);
      });
      expect(log.turns[0]).toContain(workspaceA + " (primary)");
      await commitSessionWorkspaceMove(
        planSessionWorkspaceMove(sessionId, workspaceB),
      );
      release();
      await client.waitForPrompt(receipt.promptId);
      expect(await readFile(join(workspaceB, "new.txt"), "utf8")).toBe(
        "allowed",
      );
      expect(asked).toBe(1);
      for (const root of [workspaceA, workspaceB])
        await expect(readFile(join(root, "revoked.txt"))).rejects.toMatchObject(
          { code: "ENOENT" },
        );
      expect(log.turns[1]).toContain(workspaceA + " (this turn only)");
      expect(log.turns[1]).toContain(workspaceB + " (default next turn)");
    } finally {
      release();
    }
  });

  it("lets the original turn delegate after a move and the next turn reuse that child in the new directory", async () => {
    const sessionId = "moved_parent_and_child";
    const scratch = join(resolveSessionStorageDir(sessionId), "scratch");
    const write = (file: string, content: string): ToolCall => ({
      name: "write",
      args: { file_path: file, content },
    });
    const oldParentTools = [
      {
        name: "agent",
        args: {
          action: "spawn",
          role: "generic",
          prompt: "write an old result",
        },
      },
      write("parent.txt", "original turn"),
    ];
    const oldChildTools = [write("child.txt", "original child")];
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const logA: ProviderLog = { turns: [] };
    function approveChildWrites(client: ReturnType<typeof createClient>): void {
      client.subscribePermissionEvents((event) => {
        if (
          event.type === "permission.requested" &&
          event.request.sessionId !== sessionId
        ) {
          void client.respondPermission(
            event.request.id,
            { choiceId: "allow_once" },
            {
              rootSessionId: event.rootSessionId,
              permissionEpoch: event.permissionEpoch,
            },
          );
        }
      });
    }
    const clientA = createClient(
      await ensureDefaultDirectory(),
      createLLM({
        log: logA,
        blockOn: "delegate after the move",
        release: released,
        nextTool: (content) =>
          (content.includes("<subagent_base>")
            ? oldChildTools
            : oldParentTools
          ).shift(),
      }),
    );
    approveChildWrites(clientA);
    try {
      const first = await clientA.submitPromptAccepted(
        "delegate after the move",
        { sessionId, initialPermission: { level: "full-access" } },
      );
      await vi.waitFor(() => {
        expect(logA.turns).toHaveLength(1);
      });
      await commitSessionWorkspaceMove(
        planSessionWorkspaceMove(sessionId, workspaceB),
      );
      release();
      await expect(
        clientA.waitForPrompt(first.promptId),
      ).resolves.toMatchObject({ prompt: { status: "succeeded" } });
      const child = await vi.waitFor(async () => {
        const { instances } = await clientA.listSubagentInstances({
          rootSessionId: sessionId,
        });
        expect(instances[0]?.status).toBe("completed");
        return instances[0];
      });
      expect(await readFile(join(scratch, "parent.txt"), "utf8")).toBe(
        "original turn",
      );
      expect(await readFile(join(scratch, "child.txt"), "utf8")).toBe(
        "original child",
      );

      const parentTools = [
        {
          name: "agent",
          args: {
            action: "send",
            agent_id: child.subagentId,
            message: "write a new result",
          },
        },
      ];
      const childTools = [write("child.txt", "new child turn")];
      const logB: ProviderLog = { turns: [] };
      const clientB = createClient(
        workspaceB,
        createLLM({
          log: logB,
          nextTool: (content) => {
            if (content.includes("<subagent_base>")) return childTools.shift();
            return content.includes("delegate in the target")
              ? parentTools.shift()
              : undefined;
          },
        }),
      );
      approveChildWrites(clientB);
      const second = await clientB.submitPromptAndWait(
        "delegate in the target",
        { sessionId },
      );
      expect(second.prompt.status).toBe("succeeded");
      await vi.waitFor(async () => {
        const { instances } = await clientB.listSubagentInstances({
          rootSessionId: sessionId,
        });
        expect(instances[0]?.latestExecutionId).not.toBe(
          child.latestExecutionId,
        );
        expect(instances[0]?.status).toBe("completed");
      });
      expect(await readFile(join(workspaceB, "child.txt"), "utf8")).toBe(
        "new child turn",
      );
      expect(await readFile(join(scratch, "child.txt"), "utf8")).toBe(
        "original child",
      );
    } finally {
      release();
    }
  });

  it("rejects the old workspace and continues the same session in the target", async () => {
    await mkdir(join(root, ".git"));
    const logA: ProviderLog = { turns: [] };
    const logB: ProviderLog = { turns: [] };
    const clientA = createClient(workspaceA, createLLM({ log: logA }));
    const clientB = createClient(workspaceB, createLLM({ log: logB }));

    const first = await clientA.submitPromptAccepted("hello from a", {
      sessionId: "session_move",
    });
    await clientA.waitForPrompt(first.promptId);
    await commitSessionWorkspaceMove(
      planSessionWorkspaceMove("session_move", workspaceB),
    );

    await expect(
      clientA.submitPromptAccepted("still a?", { sessionId: "session_move" }),
    ).rejects.toMatchObject({
      code: "SESSION_MOVED",
      targetDirectory: workspaceB,
    });

    const second = await clientB.submitPromptAccepted("hello from b", {
      sessionId: "session_move",
    });
    await expect(clientB.waitForPrompt(second.promptId)).resolves.toMatchObject(
      {
        prompt: { status: "succeeded" },
      },
    );

    expect(getGlobalSession("session_move")).toMatchObject({
      id: "session_move",
      workingDirectory: workspaceB,
      workspaceDirectory: workspaceB,
    });
    expect(
      getGlobalSession("session_move")?.pendingWorkingDirectory,
    ).toBeUndefined();
    const turnInB = logB.turns.at(-1) ?? "";
    expect(turnInB).toContain("hello from a");
    expect(turnInB).toContain(`Current working directory: ${workspaceB}`);
    // After the change took effect the old workspace still reports where to go.
    await expect(
      clientA.submitPromptAccepted("late", { sessionId: "session_move" }),
    ).rejects.toMatchObject({ targetDirectory: workspaceB });
  });

  it("finishes the running turn in place and runs queued prompts in the target afterwards", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const logA: ProviderLog = { turns: [] };
    const logB: ProviderLog = { turns: [] };
    const clientA = createClient(
      workspaceA,
      createLLM({ log: logA, blockOn: "long turn", release: released }),
    );
    const clientB = createClient(workspaceB, createLLM({ log: logB }));

    try {
      const running = await clientA.submitPromptAccepted("long turn", {
        sessionId: "session_queue",
      });
      await vi.waitFor(() => {
        expect(logA.turns).toHaveLength(1);
      });
      const queued = await clientA.submitPromptAccepted("queued turn", {
        sessionId: "session_queue",
      });

      const plan = planSessionWorkspaceMove("session_queue", workspaceB);
      expect(plan.needsQueueHandover).toBe(true);
      await clientB.adoptSessionWorkspaceMove(plan);
      expect(getGlobalSession("session_queue")).toMatchObject({
        workingDirectory: workspaceA,
        pendingWorkingDirectory: workspaceB,
      });

      // The target must not start while the original turn still runs.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(logB.turns).toHaveLength(0);
      expect(getGlobalSession("session_queue")?.workingDirectory).toBe(
        workspaceA,
      );
      // Viewing follows membership: the running workspace and the target
      // both open the session; only new turns are routed to the target.
      await expect(
        clientA.selectSession("session_queue"),
      ).resolves.toBeUndefined();
      await expect(
        clientB.selectSession("session_queue"),
      ).resolves.toBeUndefined();
      await expect(
        clientB.initializeSession("session_queue"),
      ).resolves.toBeUndefined();

      release();
      await expect(
        clientA.waitForPrompt(running.promptId),
      ).resolves.toMatchObject({ prompt: { status: "succeeded" } });
      await vi.waitFor(
        () => {
          expect(logB.turns).toHaveLength(1);
        },
        { timeout: 10_000 },
      );
      await expect(
        clientB.waitForPrompt(queued.promptId),
      ).resolves.toMatchObject({ prompt: { status: "succeeded" } });
      expect(logA.turns).toHaveLength(1);
      expect(getGlobalSession("session_queue")).toMatchObject({
        workingDirectory: workspaceB,
      });
      // The target re-read the turn that finished in A before running its own.
      if (!clientB.getSessionView)
        throw new Error("session views are required");
      const view = await clientB.getSessionView({ sessionId: "session_queue" });
      const assistantReplies = view.session.messages.filter(
        (message) => message.role === "assistant",
      );
      expect(assistantReplies).toHaveLength(2);
      for (const reply of assistantReplies) {
        expect(reply.parts.length).toBeGreaterThan(0);
      }
      expect(JSON.stringify(view)).not.toContain('"outcome":"running"');
      // Once the target ran a turn, the old workspace no longer shows it.
      await expect(clientA.selectSession("session_queue")).rejects.toThrow();
      expect(logB.turns[0]).toContain(
        `Current working directory: ${workspaceB}`,
      );
    } finally {
      release();
    }
  });

  it("upgrades sessions that ran in the default workspace before the binding existed", async () => {
    const defaultDirectory = await ensureDefaultDirectory();
    initDatabase({
      dbPath: join(root, "agent.db"),
      migrations: INITIAL_MIGRATIONS.filter(
        (migration) => migration.version < "025",
      ),
    });
    const insert = getDatabase().prepare(
      `INSERT INTO session (id, project_id, project_root, status, created_at, updated_at)
       VALUES (?, 'global', ?, 'active', 1, 1)`,
    );
    insert.run("legacy_chat", defaultDirectory);
    insert.run("legacy_project", workspaceA);
    closeDatabase();

    createClient(workspaceA, createLLM({ log: { turns: [] } }));

    expect(getGlobalSession("legacy_chat")).toMatchObject({
      workingDirectory: defaultDirectory,
    });
    expect(getGlobalSession("legacy_chat")?.workspaceDirectory).toBeUndefined();
    expect(getGlobalSession("legacy_project")?.workspaceDirectory).toBe(
      workspaceA,
    );
  });
});

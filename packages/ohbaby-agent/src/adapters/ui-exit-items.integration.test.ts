import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
  LLMClientInstance,
} from "ohbaby-llm";
import { McpManager } from "../mcp/index.js";
import { closeDatabase, getDatabase } from "../services/database/index.js";
import { createInProcessUiBackendClient } from "./ui-inprocess.js";
import type { ExitItem } from "./ui-inprocess/exit-items.js";
import { createHostLocalSandboxManager } from "./ui-runtime/host-local-environment.js";
import {
  createPersistentUiBackendClient,
  type PersistentUiBackendClient,
} from "./ui-persistent.js";

interface Call {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

function gate(): { readonly opened: Promise<undefined>; open(): void } {
  let resolve!: (value: undefined) => void;
  const opened = new Promise<undefined>((done) => {
    resolve = done;
  });
  return {
    opened,
    open: (): void => {
      resolve(undefined);
    },
  };
}

let directory: string;
let steps: number;
let hold: ReturnType<typeof gate>;
let client: PersistentUiBackendClient | undefined;
/** A tool call, or undefined for a plain final answer. */
let reply: (
  request: InterfaceProviderRequest,
) => Call | undefined | Promise<undefined>;

function model(): LLMClientInstance {
  let serial = 0;
  return {
    config: {
      provider: "stub",
      model: "stub",
      interfaceProvider: "openai-compatible",
      // Never contacted: the provider below answers in process.
      baseUrl: "http://127.0.0.1",
      maxTokens: 128,
      contextWindowTokens: 128000,
    },
    provider: {
      id: "stub",
      kind: "openai-compatible",
      client: {},
      isAbortError: () => false,
      streamResponse(request) {
        const isStep = request.purpose === "agent-step";
        if (isStep) steps += 1;
        return Promise.resolve(
          (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
            const call = isStep ? await reply(request) : undefined;
            yield call
              ? {
                  finishReason: "tool_calls",
                  toolCallDeltas: [
                    {
                      id: `call-${String(++serial)}`,
                      index: 0,
                      name: call.name,
                      argumentsDelta: JSON.stringify(call.args),
                    },
                  ],
                }
              : { textDelta: "Done.", finishReason: "stop" };
          })(),
        );
      },
    },
  };
}

function open(resumeSessionId?: string): PersistentUiBackendClient {
  client = createPersistentUiBackendClient({
    dbPath: join(directory, "agent.db"),
    workdir: join(directory, "work"),
    enableSnapshots: false,
    resumeSessionId,
    llmClient: model(),
  });
  return client;
}

async function exitItems(
  backend: Pick<PersistentUiBackendClient, "prepareExitItems">,
): Promise<readonly ExitItem[] | undefined> {
  return (await backend.prepareExitItems())();
}

async function runIdOf(
  backend: PersistentUiBackendClient,
  promptId: string,
): Promise<string> {
  const runId = (await backend.getSnapshot()).prompts?.find(
    (prompt) => prompt.promptId === promptId,
  )?.runId;
  if (!runId) throw new Error("Missing active run");
  return runId;
}

const background: Call = {
  name: "bash",
  args: { command: "sleep 30", run_in_background: true },
};
const spawn: Call = {
  name: "agent",
  args: { action: "spawn", role: "generic", name: "A", prompt: "Wait." },
};

beforeEach(async () => {
  directory = await realpath(
    await mkdtemp(join(tmpdir(), "ohbaby-exit-items-")),
  );
  await mkdir(join(directory, "work"));
  // OHBABY_DB_PATH wins over the dbPath option, so isolate every location.
  vi.stubEnv("OHBABY_HOME", join(directory, "home"));
  vi.stubEnv("OHBABY_DB_PATH", join(directory, "agent.db"));
  vi.stubEnv("OHBABY_STORAGE_ROOT", join(directory, "storage"));
  vi.stubEnv("OHBABY_LOG_DIR", join(directory, "logs"));
  vi.stubEnv("OHBABY_NO_UPDATE_CHECK", "1");
  vi.spyOn(McpManager.prototype, "getAllTools").mockResolvedValue([]);
  steps = 0;
  hold = gate();
});

afterEach(async () => {
  hold.open();
  await client?.dispose();
  client = undefined;
  closeDatabase();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { force: true, recursive: true });
});

it("turns a queued prompt into a run once it starts, and keeps the rest unsent across a restart", async () => {
  reply = (): Promise<undefined> => hold.opened;
  const backend = open();
  expect(await exitItems(backend)).toEqual([]);
  const options = { sessionId: "session" };
  const first = await backend.submitPromptAccepted("first", options);
  await vi.waitFor(() => {
    expect(steps).toBe(1);
  });
  const second = await backend.submitPromptAccepted("second", options);
  const third = await backend.submitPromptAccepted("third", options);
  expect(await exitItems(backend)).toEqual([
    { id: `prompt:${first.promptId}`, category: "runs" },
    { id: `prompt:${second.promptId}`, category: "queued" },
    { id: `prompt:${third.promptId}`, category: "queued" },
  ]);

  // The next prompt starts by itself while another workspace is still loading.
  const read = await backend.prepareExitItems();
  await backend.abortRun(await runIdOf(backend, first.promptId));
  await vi.waitFor(() => {
    expect(steps).toBe(2);
  });
  expect(read()).toEqual([
    { id: `prompt:${second.promptId}`, category: "runs" },
    { id: `prompt:${third.promptId}`, category: "queued" },
  ]);

  await backend.dispose();
  closeDatabase();
  const reopened = open();
  await reopened.initialize();
  expect(await exitItems(reopened)).toEqual([]);
  expect(
    getDatabase()
      .prepare<{ status: string }>(
        "SELECT status FROM prompt_submission ORDER BY admission_order",
      )
      .all()
      .map(({ status }) => status),
  ).toEqual(["interrupted", "interrupted", "retained"]);
  expect(steps).toBe(2);
});

it("counts a run waiting for approval once, and renames it when it absorbs a queued message", async () => {
  reply = (): Call => ({
    name: "write",
    args: { file_path: ".env.exit", content: "x" },
  });
  const backend = open();
  const approval = new Promise<string>((resolve) => {
    backend.subscribePermissionEvents((event) => {
      if (event.type === "permission.requested") resolve(event.request.id);
    });
  });
  const options = { sessionId: "session" };
  const running = await backend.submitPromptAccepted("write it", options);
  const waiting = {
    id: `approval:${await approval}`,
    category: "interactions",
  };
  expect(await exitItems(backend)).toEqual([
    { id: `prompt:${running.promptId}`, category: "runs" },
    waiting,
  ]);

  const queued = await backend.submitPromptAccepted("also this", options);
  expect(
    await backend.steerQueuedPrompt({
      promptId: queued.promptId,
      expectedRunId: await runIdOf(backend, running.promptId),
      clientRequestId: "steer",
    }),
  ).toMatchObject({ status: "steered" });
  expect(await exitItems(backend)).toEqual([
    { id: `prompt:${running.promptId}:${queued.promptId}`, category: "runs" },
    waiting,
  ]);
});

it.skipIf(process.platform === "win32")(
  "lists independent work beside its run and keeps those identities after the run ends",
  async () => {
    const main = gate();
    const calls = [background, spawn];
    let childSteps = 0;
    reply = (request): Call | Promise<undefined> => {
      if (!request.contextScopeId) return calls.shift() ?? main.opened;
      return ++childSteps === 1 ? background : hold.opened;
    };
    const backend = open();
    const prompt = await backend.submitPromptAccepted("start both", {
      initialPermission: { level: "full-access" },
    });
    await vi.waitFor(
      () => {
        expect(childSteps).toBe(2);
      },
      { timeout: 8_000 },
    );
    const during = (await exitItems(backend)) ?? [];
    expect(during).toEqual([
      { id: `prompt:${prompt.promptId}`, category: "runs" },
      {
        id: expect.stringMatching(/^subagent:/u) as string,
        category: "backgroundJobs",
      },
      {
        id: expect.stringMatching(/^shell:/u) as string,
        category: "backgroundJobs",
      },
      {
        id: expect.stringMatching(/^shell:/u) as string,
        category: "backgroundJobs",
      },
    ]);
    main.open();
    await backend.waitForPrompt(prompt.promptId);
    await vi.waitFor(async () => {
      expect(await exitItems(backend)).toEqual(during.slice(1));
    });
    // A child takes its own command with it. The main one keeps running.
    hold.open();
    await vi.waitFor(
      async () => {
        expect(await exitItems(backend)).toEqual([during[2]]);
      },
      { timeout: 8_000 },
    );
  },
  20_000,
);

it("keeps one goal identity while it waits for its subagent and then continues", async () => {
  const nextTurn = gate();
  let mainSteps = 0;
  let childStarted = false;
  reply = (request): Call | undefined | Promise<undefined> => {
    if (request.contextScopeId) {
      childStarted = true;
      return hold.opened;
    }
    mainSteps += 1;
    if (mainSteps === 1) return spawn;
    return mainSteps === 2 ? undefined : nextTurn.opened;
  };
  const backend = open();
  const { id: sessionId } = await backend.createSession();
  await backend.executeCommand({
    argv: ["finish it"],
    clientInvocationId: "goal",
    commandId: "goal",
    path: ["goal"],
    raw: "/goal finish it",
    rawArgs: "finish it",
    sessionId,
    surface: "tui",
  });
  // The first turn has ended. Only the child keeps this goal open.
  await vi.waitFor(async () => {
    expect(childStarted).toBe(true);
    expect(mainSteps).toBe(2);
    expect(
      (await backend.getActivityReasons()).filter((reason) =>
        reason.startsWith("Active "),
      ),
    ).toEqual([]);
  });
  const waiting = await exitItems(backend);
  expect(waiting).toEqual([
    { id: expect.stringMatching(/^goal:/u) as string, category: "runs" },
  ]);
  hold.open();
  await vi.waitFor(() => {
    expect(mainSteps).toBe(3);
  });
  await vi.waitFor(async () => {
    expect(await exitItems(backend)).toEqual(waiting);
  });
  await backend.dispose();
  nextTurn.open();
});

it("cannot verify a finished run whose environment is still being released", async () => {
  const release = gate();
  const sandbox = createHostLocalSandboxManager(directory);
  const backend = createInProcessUiBackendClient({
    llmClient: model(),
    workdir: join(directory, "work"),
    sandboxManager: {
      ...sandbox,
      async prepare(input): ReturnType<typeof sandbox.prepare> {
        const environment = await sandbox.prepare(input);
        return { ...environment, retain: () => () => release.opened };
      },
    },
  });
  reply = (): undefined => undefined;
  try {
    await backend.submitPromptAndWait("answer");
    await vi.waitFor(() => {
      expect(
        backend.getActivityReasons().filter((r) => r.startsWith("Active ")),
      ).toEqual([]);
    });
    expect(await exitItems(backend)).toBeUndefined();
    release.open();
    await vi.waitFor(async () => {
      expect(await exitItems(backend)).toEqual([]);
    });
  } finally {
    release.open();
    await backend.dispose();
  }
});

it("reports a failed startup as unverifiable without hiding it from disposal", async () => {
  const backend = open("missing");
  expect(await exitItems(backend)).toBeUndefined();
  expect((await backend.dispose()).status).toBe("unconfirmed");
  client = undefined;
});

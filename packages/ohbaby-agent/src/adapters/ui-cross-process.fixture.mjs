// One real persistent backend per process. Only the model and synchronization
// barriers are simulated. Keep both clients alive across several user turns.
import { createPersistentUiBackendClient } from "./ui-persistent.ts";
import { DatabasePromptSubmissionStore } from "../runtime/prompt-scheduler/database-store.ts";
import { closeDatabase } from "../services/database/index.ts";

const gates = new Map();
const calls = [];
function pause(name) {
  return new Promise((resolve) => gates.set(name, resolve));
}

// Pause after one run finishes but before the next queued run is claimed.
// This gap is too short to hit deterministically with a sleep.
let pauseBeforeClaim;
const claim = DatabasePromptSubmissionStore.prototype.claim;
DatabasePromptSubmissionStore.prototype.claim = async function (promptId) {
  if (promptId === pauseBeforeClaim) await pause("gap");
  return claim.call(this, promptId);
};

function markers(messages) {
  return messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .flatMap(
      (m) => JSON.stringify(m.parts ?? m.content).match(/cross-\w+-\w+/g) ?? [],
    );
}

const llmClient = {
  provider: {
    id: "fake",
    kind: "openai-compatible",
    client: { kind: "fake" },
    isAbortError: () => false,
    async streamResponse(request) {
      return (async function* () {
        if (
          JSON.stringify(request.messages).includes(
            "Write a short conversation title",
          )
        ) {
          yield { textDelta: "Shared session", finishReason: "stop" };
          return;
        }
        const context = markers(request.messages);
        calls.push(context);
        const last = context.at(-1);
        if (last?.startsWith("cross-hold-")) await pause(last);
        if (
          last?.startsWith("cross-approve-") &&
          request.messages.at(-1).role === "user"
        ) {
          yield {
            finishReason: "tool_calls",
            toolCallDeltas: [
              {
                argumentsDelta: JSON.stringify({
                  file_path: ".env.permission-one",
                  content: "fixture",
                }),
                id: "call_permission_one",
                index: 0,
                name: "write",
              },
            ],
          };
          return;
        }
        yield {
          textDelta: "cross-reply-" + last?.split("-").at(-1),
          finishReason: "stop",
        };
      })();
    },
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

const client = createPersistentUiBackendClient({
  workdir: process.cwd(),
  dbPath: process.env.OHBABY_DB_PATH,
  llmClient,
});

const commands = {
  create: async () => (await client.createSession()).id,
  select: (id) => client.selectSession(id),
  initialize: (id) => client.initializeSession(id),
  active: async () => (await client.getSnapshot()).activeSessionId,
  accept: (sessionId, text) => client.submitPromptAccepted(text, { sessionId }),
  wait: async (id) => {
    const { prompt } = await client.waitForPrompt(id);
    if (prompt.status === "failed") throw new Error(JSON.stringify(prompt));
    return prompt.status;
  },
  history: async (sessionId) => ({
    view: markers(
      (await client.getSessionView({ sessionId })).session.messages,
    ),
    history: markers((await client.getSessionHistory({ sessionId })).messages),
    calls,
  }),
  shared: () => client.getSharedActivityReasons(),
  gates: () => [...gates.keys()],
  pauseBefore: (id) => {
    pauseBeforeClaim = id;
  },
  release: (name) => {
    gates.get(name)();
    gates.delete(name);
  },
  runId: async (id) =>
    (await client.getSnapshot()).prompts.find((p) => p.promptId === id)?.runId,
  steer: (promptId, expectedRunId) =>
    client.steerQueuedPrompt({
      promptId,
      expectedRunId,
      clientRequestId: "steer-" + process.pid,
    }),
  permission: async () => (await client.getSnapshot()).permissions[0]?.id,
  reject: (id) => client.respondPermission(id, { choiceId: "reject" }),
  close: async () => {
    await client.dispose();
    closeDatabase();
  },
};

process.on("message", async ({ command, args }) => {
  try {
    const value = await commands[command](...args);
    process.send({ value }, () => {
      if (command === "close") process.exit(0);
    });
  } catch (error) {
    process.send({
      error: { message: error.message, code: error.code, stack: error.stack },
    });
  }
});
process.send({ value: "ready" });

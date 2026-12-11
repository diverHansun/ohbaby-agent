import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import type { UiCompactSessionResult } from "ohbaby-sdk";
import { createInProcessUiBackendClient } from "../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.js";
import { createBus } from "../../../../packages/ohbaby-agent/src/bus/index.js";
import { loadModelEntryConfig } from "../../../../packages/ohbaby-agent/src/config/llm/manager.js";
import { readModelDocument } from "../../../../packages/ohbaby-agent/src/config/llm/model-document.js";
import { probeModelEntry } from "../../../../packages/ohbaby-agent/src/config/llm/writer.js";
import {
  createInMemoryMessageStore,
  createMessageManager,
} from "../../../../packages/ohbaby-agent/src/core/message/index.js";

const outputLimit = 4096;

interface CatalogConversation {
  ordinary: InterfaceProviderRequest[];
  summaries(): InterfaceProviderRequest[];
  compact(): Promise<UiCompactSessionResult>;
}

async function catalogConversation(
  budgetTokens?: number,
): Promise<CatalogConversation> {
  const directory = await mkdtemp(join(tmpdir(), "ohbaby-catalog-compaction-"));
  onTestFinished(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });
  vi.stubEnv("OHBABY_HOME", directory);
  // Keep the discovery input separate from the adapter's global model store.
  const paths = {
    modelJsonPath: join(directory, "catalog-model.json"),
    envPath: join(directory, ".env"),
  };
  const model = "catalog-fixture";
  const interfaceProvider =
    budgetTokens === undefined ? "openai-compatible" : "anthropic";
  await writeFile(
    paths.modelJsonPath,
    JSON.stringify({
      schemaVersion: 2,
      activeProfileId: model,
      models: [
        {
          id: model,
          provider: "fixture",
          model,
          baseUrl: "https://fixture.invalid/v1",
          interfaceProvider,
          reasoningCapabilities:
            budgetTokens === undefined
              ? { mode: "none", wire: "none", supportsDisabled: true }
              : {
                  mode: "effort",
                  wire: "anthropic-budget",
                  supportsDisabled: true,
                  efforts: ["low"],
                  defaultEffort: "low",
                  budgets: { low: budgetTokens },
                },
        },
      ],
    }),
  );
  const fetchCatalog = vi.fn((url: string) => {
    expect(url).toBe("https://fixture.invalid/v1/models");
    return Promise.resolve(
      Response.json({
        data: [
          {
            id: model,
            context_length: 65536,
            // Gateways can use a different field than the protocol's first choice.
            ...(interfaceProvider === "anthropic"
              ? { max_output_tokens: outputLimit }
              : { max_tokens: outputLimit }),
          },
        ],
      }),
    );
  });
  vi.stubGlobal("fetch", fetchCatalog);
  await probeModelEntry(model, paths);
  expect(fetchCatalog).toHaveBeenCalledOnce();
  const entry = (await readModelDocument(paths)).models[0];
  expect(entry).not.toHaveProperty("maxOutputTokens");
  expect(entry.detectedMaxOutputTokens).toBe(outputLimit);
  const config = await loadModelEntryConfig(paths, model);

  const bus = createBus();
  const messages = createMessageManager({
    bus,
    store: createInMemoryMessageStore(),
  });
  const requests: InterfaceProviderRequest[] = [];
  const sessionId = "catalog-compaction";
  const client = createInProcessUiBackendClient({
    bus,
    messageManager: messages,
    workdir: directory,
    projectDirectory: directory,
    llmClient: {
      config,
      provider: {
        id: config.provider,
        kind: interfaceProvider,
        client: {},
        isAbortError: () => false,
        streamResponse(request) {
          requests.push(request);
          return Promise.resolve(
            (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
              yield Promise.resolve<InterfaceProviderStreamEvent>({
                textDelta:
                  request.purpose === "context-summary"
                    ? "Summary of the earlier exchanges."
                    : "Ordinary reply.",
                finishReason: "stop",
              });
            })(),
          );
        },
      },
    },
  });
  onTestFinished(async () => {
    await client.dispose();
  });
  expect(
    (await client.submitPromptAndWait("Reply briefly.", { sessionId })).prompt
      .status,
  ).toBe("succeeded");
  // Seed a compressible prefix with multiple turns while keeping the
  // successful ordinary request independent of compaction.
  for (let turn = 0; turn < 6; turn++) {
    for (const role of ["user", "assistant"] as const) {
      const message = await messages.createMessage({
        sessionId,
        agent: "primary",
        role,
      });
      await messages.appendPart(message.id, {
        type: "text",
        text: `Turn ${String(turn)} ${role}: ${"word".repeat(2500)}`,
      });
    }
  }
  return {
    ordinary: requests.filter((request) => request.purpose === "agent-step"),
    summaries: (): InterfaceProviderRequest[] =>
      requests.filter((request) => request.purpose === "context-summary"),
    compact: (): Promise<UiCompactSessionResult> =>
      client.compactSession({ sessionId }),
  };
}

it.each([
  { route: "OpenAI-compatible", budgetTokens: undefined },
  { route: "Anthropic with 1024 body tokens", budgetTokens: 3072 },
])(
  "T20 sends ordinary and summary requests within the catalog limit ($route)",
  async ({ budgetTokens }) => {
    const conversation = await catalogConversation(budgetTokens);
    const budget = {
      maxTokens: outputLimit,
      ...(budgetTokens === undefined ? {} : { reasoning: { budgetTokens } }),
    };
    expect(conversation.ordinary).toMatchObject([budget]);
    expect(await conversation.compact()).toMatchObject({ status: "compacted" });
    expect(conversation.summaries()).toMatchObject([budget]);
  },
);

it("T20 rejects compaction before sending when the fixed Anthropic budget leaves only 1023 body tokens", async () => {
  const conversation = await catalogConversation(3073);
  expect(conversation.ordinary).toMatchObject([
    { maxTokens: outputLimit, reasoning: { budgetTokens: 3073 } },
  ]);
  expect(await conversation.compact()).toMatchObject({
    status: "failed",
    error:
      "Summary output limit of 4096 tokens cannot fit the fixed thinking budget of 3073 tokens and at least 1,024 body tokens",
  });
  expect(conversation.summaries()).toEqual([]);
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LLMConfigManager } from "../manager.js";
import {
  readModelSettings,
  setActiveLLMConfig,
  updateModelEntry,
} from "../writer.js";
import { capabilitiesFor } from "ohbaby-llm";
import * as discovery from "../apply-active-model-config.js";
import { removeManagedRuntimeEnv } from "../../../utils/managed-runtime-env.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "model-document-"));
  LLMConfigManager.resetInstance();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const route = {
  provider: "custom",
  model: "shared",
  baseUrl: "http://localhost:1/v1",
  interfaceProvider: "openai-compatible" as const,
};
const none = {
  mode: "none",
  wire: "none",
  supportsDisabled: true,
  temperature: "allowed",
} as const;
async function load(value: unknown): Promise<import("ohbaby-llm").LLMConfig> {
  const modelJsonPath = join(dir, "model.json");
  await writeFile(modelJsonPath, JSON.stringify(value));
  return LLMConfigManager.getInstance().reload({
    modelJsonPath,
    envPath: join(dir, ".env"),
    env: {},
  });
}
describe("agent model document boundary", () => {
  it("persists conversation updates only for the selected profile without probing the service", async () => {
    const options = {
      modelJsonPath: join(dir, "model.json"),
      envPath: join(dir, ".env"),
    };
    const shared = { ...route, interfaceProvider: "openai-responses" };
    await writeFile(
      options.modelJsonPath,
      JSON.stringify({
        schemaVersion: 2,
        activeProfileId: "a",
        models: [
          { ...shared, id: "a" },
          { ...shared, id: "b" },
        ],
      }),
    );
    const request = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => Promise.resolve(Response.json({ data: [] })));
    try {
      await updateModelEntry("b", { conversationUpdates: true }, options);
      const saved = (await readModelSettings(options)).models;
      expect(saved.find(({ id }) => id === "b")?.conversationUpdates).toBe(
        true,
      );
      expect(
        saved.find(({ id }) => id === "a")?.conversationUpdates,
      ).toBeUndefined();
      LLMConfigManager.resetInstance();
      const manager = LLMConfigManager.getInstance();
      expect((await manager.load(options)).conversationUpdates).toBeUndefined();
      expect((await manager.loadEntry(options, "b")).conversationUpdates).toBe(
        true,
      );
      await updateModelEntry("b", { conversationUpdates: false }, options);
      expect((await manager.loadEntry(options, "b")).conversationUpdates).toBe(
        false,
      );
      expect(request).not.toHaveBeenCalled();
    } finally {
      request.mockRestore();
    }
  });

  it.each(["settings", "connect"] as const)(
    "clears old credential verification on %s while preserving explicitly confirmed updates",
    async (entryPoint) => {
      const options = {
        modelJsonPath: join(dir, "model.json"),
        envPath: join(dir, ".env"),
      };
      const connection = {
        ...route,
        interfaceProvider: "openai-responses" as const,
      };
      const original = "OHBABY_TEST_ORIGINAL_UPDATE_ACCOUNT";
      const changed = "OHBABY_TEST_CHANGED_UPDATE_ACCOUNT";
      const detect = vi
        .spyOn(discovery, "startModelEntryDiscovery")
        .mockResolvedValue({});
      const manager = LLMConfigManager.getInstance();
      async function edit(fields: {
        apiKeyEnv?: string;
        apiKey?: string;
        conversationUpdates?: boolean;
        maxOutputTokens?: number;
      }): Promise<boolean | undefined> {
        if (entryPoint === "settings")
          await updateModelEntry("verified", fields, options);
        else await setActiveLLMConfig({ ...options, ...connection, ...fields });
        return (await manager.loadEntry(options, "verified"))
          .conversationUpdates;
      }
      try {
        await writeFile(
          options.modelJsonPath,
          JSON.stringify({
            schemaVersion: 2,
            activeProfileId: "verified",
            models: [
              {
                ...connection,
                id: "verified",
                apiKeyEnv: original,
                conversationUpdates: true,
              },
            ],
          }),
        );
        expect(await edit({ apiKeyEnv: original })).toBe(true);
        expect(await edit({ maxOutputTokens: 999 })).toBe(true);
        expect(await edit({ apiKeyEnv: changed })).toBeUndefined();
        expect(
          await edit({ apiKeyEnv: original, conversationUpdates: true }),
        ).toBe(true);
        expect(await edit({ apiKey: "sample-credential" })).toBeUndefined();
        expect(
          await edit({ apiKey: "next-sample", conversationUpdates: true }),
        ).toBe(true);
        expect(await edit({ apiKey: "" })).toBeUndefined();
      } finally {
        detect.mockRestore();
        removeManagedRuntimeEnv(original);
      }
    },
  );

  it("drops a saved verification when reconnecting an entry through a different protocol", async () => {
    const options = {
      modelJsonPath: join(dir, "model.json"),
      envPath: join(dir, ".env"),
    };
    await writeFile(
      options.modelJsonPath,
      JSON.stringify({
        schemaVersion: 2,
        activeProfileId: "verified",
        models: [
          {
            ...route,
            interfaceProvider: "openai-responses",
            id: "verified",
            conversationUpdates: true,
          },
        ],
      }),
    );
    await setActiveLLMConfig({ ...options, ...route });
    const current = await LLMConfigManager.getInstance().load(options);
    expect(current.interfaceProvider).toBe("openai-compatible");
    expect(current.conversationUpdates).toBeUndefined();
  });
  it("rejects malformed conversation update flags on inactive profiles", async () => {
    await expect(
      load({
        schemaVersion: 2,
        activeProfileId: "a",
        models: [
          { ...route, id: "a" },
          { ...route, id: "b", conversationUpdates: "true" },
        ],
      }),
    ).rejects.toMatchObject({ code: "INVALID_FIELD" });
  });
  it("projects only the selected independent entry, never its same-route sibling capability", async () => {
    const config = await load({
      activeProfileId: "a",
      provider: "custom",
      defaultModel: "shared",
      apiConfig: route,
      llmParams: { maxTokens: 8192 },
      models: [
        { ...route, id: "a", apiKeyEnv: "A_KEY", contextWindowTokens: 123000 },
        {
          ...route,
          id: "b",
          apiKeyEnv: "B_KEY",
          contextWindowTokens: 456000,
          reasoningCapabilities: none,
        },
      ],
    });
    expect(config.apiKeyEnv).toBe("A_KEY");
    expect(config.modelProfiles).toHaveLength(1);
    expect(config.modelProfiles?.[0].id).toBe("a");
    // Legacy context values are dropped; the default applies.
    expect(config.contextWindowTokens).toBe(1_000_000);
    expect(capabilitiesFor(config).capability).toBeUndefined();
  });
  it("migrates the most-specific budget and effective wildcard explicit capability together", async () => {
    const config = await load({
      provider: "custom",
      defaultModel: "shared",
      apiConfig: route,
      llmParams: { maxTokens: 7000, contextWindowTokens: 11000 },
      models: [
        {
          model: "shared",
          contextWindowTokens: 22000,
          reasoningCapabilities: none,
        },
        { ...route, id: "budget", contextWindowTokens: 33000 },
      ],
    });
    expect(config.modelProfiles).toHaveLength(1);
    expect(config.modelProfiles?.[0].id).toBe("budget");
    expect(config.contextWindowTokens).toBe(1_000_000);
    expect(capabilitiesFor(config).capability).toEqual(none);
    expect(config.maxTokens).toBe(7000);
  });
});

it("preserves original matcher specificity before filling missing provider fields", async () => {
  const config = await load({
    provider: "custom",
    defaultModel: "shared",
    apiConfig: route,
    llmParams: { maxTokens: 7000 },
    models: [
      {
        id: "first",
        model: "shared",
        baseUrl: route.baseUrl,
        interfaceProvider: route.interfaceProvider,
        contextWindowTokens: 10000,
        reasoningCapabilities: none,
      },
      {
        id: "last",
        provider: "custom",
        model: "shared",
        baseUrl: route.baseUrl,
        contextWindowTokens: 20000,
        reasoningCapabilities: {
          mode: "binary",
          wire: "thinking",
          supportsDisabled: false,
        },
      },
    ],
  });
  expect(config.modelProfiles?.[0].id).toBe("last");
  expect(config.contextWindowTokens).toBe(1_000_000);
  expect(capabilitiesFor(config).capability?.mode).toBe("binary");
});

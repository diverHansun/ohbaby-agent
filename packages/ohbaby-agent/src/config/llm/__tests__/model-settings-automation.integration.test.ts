import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { modelProfileRouteKey } from "ohbaby-llm";
import { automaticTokenLimitText } from "ohbaby-sdk";
import {
  probeActiveModelContextWindow,
  startModelEntryDiscovery,
} from "../apply-active-model-config.js";
import {
  readModelDocument,
  projectModelDocument,
  type ModelDocument,
} from "../model-document.js";
import {
  createModelEntry,
  probeModelEntry,
  readModelSettings,
  setActiveLLMConfig,
  updateModelEntry,
  writeModelEntryMetadata,
  modelEntryGeneration,
} from "../writer.js";
let dir: string;
let options: { modelJsonPath: string; envPath: string };
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "model-settings-automation-"));
  options = {
    modelJsonPath: join(dir, "model.json"),
    envPath: join(dir, ".env"),
  };
  vi.stubEnv("OHBABY_HOME", dir);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(new Response("{}", { status: 404 }))),
  );
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
const route = {
  id: "one",
  provider: "custom",
  model: "unknown",
  baseUrl: "https://model.example/v1",
  interfaceProvider: "openai-compatible" as const,
};

async function seedCatalogRoute(): Promise<string> {
  const entry = {
    ...route,
    reasoningCapabilities: {
      mode: "none",
      wire: "none",
      supportsDisabled: true,
    },
  };
  const raw = JSON.stringify({
    schemaVersion: 2,
    activeProfileId: "one",
    models: [entry],
  });
  await writeFile(options.modelJsonPath, raw);
  return raw;
}

function mockCatalog(data: Record<string, unknown>[]): void {
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ data })));
}

it("writes output-only metadata and retains the context fallback", async () => {
  await seedCatalogRoute();
  mockCatalog([{ id: route.model, max_output_tokens: 16_384 }]);
  await probeModelEntry(route.id, options);
  const saved = (await readModelSettings(options)).models[0];
  expect(saved).toMatchObject({
    detectedMaxOutputTokens: 16_384,
    effectiveMaxOutputTokens: 16_384,
    effectiveContextWindowTokens: 1_000_000,
    contextDiscovery: { status: "unknown" },
  });
  expect(saved).not.toHaveProperty("detectedContextWindowTokens");
});

it.each(["missing", "invalid"] as const)(
  "refreshes output evidence and clears it when the matching row reports a %s limit",
  async (kind) => {
    await seedCatalogRoute();
    mockCatalog([
      { id: route.model, context_length: 128_000, max_output_tokens: 16_384 },
    ]);
    await probeModelEntry(route.id, options);
    mockCatalog([{ id: route.model, max_output_tokens: 8_192 }]);
    await probeModelEntry(route.id, options);
    expect((await readModelSettings(options)).models[0]).toMatchObject({
      detectedMaxOutputTokens: 8_192,
      effectiveMaxOutputTokens: 8_192,
    });
    mockCatalog([
      {
        id: route.model,
        ...(kind === "invalid" ? { max_output_tokens: 0 } : {}),
      },
    ]);
    await probeModelEntry(route.id, options);
    const settings = (await readModelSettings(options)).models[0];
    expect(settings).not.toHaveProperty("detectedMaxOutputTokens");
    expect(settings).toMatchObject({
      detectedContextWindowTokens: 128_000,
      effectiveMaxOutputTokens: 32_000,
    });
    expect((await readModelDocument(options)).models[0]).not.toHaveProperty(
      "detectedMaxOutputTokens",
    );
  },
);

it.each([401, 429, "no matching row", "timeout"] as const)(
  "preserves current evidence after a refresh returns %s",
  async (failure) => {
    await seedCatalogRoute();
    mockCatalog([
      { id: route.model, context_length: 128_000, max_output_tokens: 16_384 },
    ]);
    await probeModelEntry(route.id, options);
    const raw = await readFile(options.modelJsonPath, "utf8");

    if (typeof failure === "number") {
      vi.stubGlobal("fetch", () =>
        Promise.resolve(new Response(null, { status: failure })),
      );
      await probeModelEntry(route.id, options);
    } else if (failure === "no matching row") {
      mockCatalog([{ id: `other/${route.model}`, max_output_tokens: 4_096 }]);
      await probeModelEntry(route.id, options);
    } else {
      vi.useFakeTimers();
      try {
        let started!: () => void;
        const requested = new Promise<void>((resolve) => {
          started = resolve;
        });
        vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) => {
          started();
          const signal = init?.signal;
          if (!signal) throw new Error("Expected the probe timeout signal");
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                reject(new Error("Probe timed out"));
              },
              { once: true },
            );
          });
        });
        const refresh = startModelEntryDiscovery(route.id, {
          ...options,
          forceActiveProbe: true,
        });
        await requested;
        await vi.advanceTimersByTimeAsync(15_000);
        await refresh;
        expect(
          (await readModelSettings(options)).models[0].contextDiscovery.reason,
        ).toBe("timeout");
      } finally {
        vi.useRealTimers();
      }
    }
    expect((await readModelSettings(options)).models[0]).toMatchObject({
      detectedMaxOutputTokens: 16_384,
      effectiveMaxOutputTokens: 16_384,
    });
    expect(await readFile(options.modelJsonPath, "utf8")).toBe(raw);
  },
);

it.each([
  ["provider", { provider: "another" }],
  ["model", { model: "another" }],
  ["base URL", { baseUrl: "https://other.example/v1" }],
  ["protocol", { interfaceProvider: "openai-responses" as const }],
  ["protocol via connect", { interfaceProvider: "anthropic" as const }],
] as const)(
  "clears both detected limits on a %s change",
  async (change, patch) => {
    await seedCatalogRoute();
    mockCatalog([
      { id: route.model, context_length: 128_000, max_output_tokens: 16_384 },
    ]);
    await probeModelEntry(route.id, options);
    expect((await readModelDocument(options)).models[0]).toMatchObject({
      detectedContextWindowTokens: 128_000,
      detectedMaxOutputTokens: 16_384,
      detectedRouteKey: modelProfileRouteKey(route, route.provider),
    });
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(null, { status: 401 })),
    );
    if (change === "protocol via connect") {
      await setActiveLLMConfig({ ...options, ...route, ...patch });
    } else {
      await updateModelEntry(route.id, patch, options);
    }
    const entry = (await readModelDocument(options)).models[0];
    expect(entry).not.toHaveProperty("detectedContextWindowTokens");
    expect(entry).not.toHaveProperty("detectedMaxOutputTokens");
    expect(entry).not.toHaveProperty("detectedRouteKey");
  },
);

it("returns the raw output limit for a non-current draft without writing it back", async () => {
  const raw = await seedCatalogRoute();
  mockCatalog([
    { id: "draft", context_length: 128_000, max_output_tokens: 65_536 },
  ]);
  const probe = await probeActiveModelContextWindow({
    ...options,
    ...route,
    model: "draft",
    maxOutputTokens: 4_096,
    contextWindowTokens: 16_384,
  });
  expect(probe).toMatchObject({
    maxOutputTokens: 65_536,
    contextWindowTokens: 16_384,
    contextWindowSource: "user",
  });
  expect(await readFile(options.modelJsonPath, "utf8")).toBe(raw);
});

it("keeps the Basalt fixture's automatic output when the catalog ceiling does not bind", async () => {
  await seedCatalogRoute();
  mockCatalog([
    { id: route.model, context_length: 1_048_576, max_output_tokens: 65_536 },
  ]);
  await probeModelEntry(route.id, options);
  const automatic = (await readModelSettings(options)).models[0];
  expect(automatic).toMatchObject({
    detectedMaxOutputTokens: 65_536,
    effectiveMaxOutputTokens: 32_768,
  });
  expect(automaticTokenLimitText("maxOutputTokens", automatic)).toBe(
    "32,768 (default)",
  );
  const manualWindow = (
    await updateModelEntry(route.id, { contextWindowTokens: 16_384 }, options)
  ).models[0];
  expect(manualWindow.effectiveMaxOutputTokens).toBe(4_096);
  expect(automaticTokenLimitText("maxOutputTokens", manualWindow)).toBe(
    "4,096 (default)",
  );
});
it("keeps new numeric intent empty while projecting usable runtime limits", async () => {
  const settings = await createModelEntry(
    {
      provider: "custom",
      model: "unknown",
      baseUrl: route.baseUrl,
      interfaceProvider: "openai-compatible",
      apiKeyEnv: "MISSING_AUTOMATION_KEY",
    },
    options,
  );
  expect(settings.models[0]).toMatchObject({
    effectiveContextWindowTokens: 1000000,
    effectiveMaxOutputTokens: 32768,
  });
  expect(settings.models[0].contextWindowTokens).toBeUndefined();
  expect(settings.models[0].maxOutputTokens).toBeUndefined();
  const raw = JSON.parse(
    await readFile(options.modelJsonPath, "utf8"),
  ) as ModelDocument;
  expect(raw.schemaVersion).toBe(2);
  expect(raw.models[0].mediaCapabilities).toEqual({
    image: "unknown",
    audio: "unknown",
    video: "unknown",
  });
  expect(raw.models[0].contextWindowTokens).toBeUndefined();
  expect(raw.models[0].maxOutputTokens).toBeUndefined();
  expect(
    projectModelDocument(await readModelDocument(options))?.llmParams,
  ).toMatchObject({ maxTokens: 32768, contextWindowTokens: 1000000 });
});
it("migrates old defaults once and preserves a later intentional 8192 override", async () => {
  await writeFile(
    options.modelJsonPath,
    JSON.stringify({
      activeProfileId: "one",
      models: [
        { ...route, contextWindowTokens: 128000, maxOutputTokens: 8192 },
      ],
    }),
  );
  const migrated = await readModelSettings(options);
  // Legacy context is dropped: neither an override nor a detected value.
  expect(migrated.models[0]).toMatchObject({
    effectiveContextWindowTokens: 1000000,
    effectiveMaxOutputTokens: 32768,
  });
  expect(migrated.models[0].contextWindowTokens).toBeUndefined();
  expect(migrated.models[0].detectedContextWindowTokens).toBeUndefined();
  await updateModelEntry("one", { maxOutputTokens: 8192 }, options);
  expect((await readModelSettings(options)).models[0].maxOutputTokens).toBe(
    8192,
  );
  const raw = JSON.parse(
    await readFile(options.modelJsonPath, "utf8"),
  ) as ModelDocument;
  expect(raw.schemaVersion).toBe(2);
  expect(raw.models[0].detectedContextWindowTokens).toBeUndefined();
  expect(raw.models[0].detectedRouteKey).toBeUndefined();
});
it("clears overrides durably without promoting detected values into user intent", async () => {
  await writeFile(
    options.modelJsonPath,
    JSON.stringify({
      schemaVersion: 2,
      activeProfileId: "one",
      models: [
        {
          ...route,
          contextWindowTokens: 200000,
          maxOutputTokens: 64000,
          detectedContextWindowTokens: 100000,
          detectedRouteKey: JSON.stringify([
            route.provider,
            route.model,
            route.interfaceProvider,
            route.baseUrl,
          ]),
        },
      ],
    }),
  );
  const saved = await updateModelEntry(
    "one",
    { contextWindowTokens: null, maxOutputTokens: null },
    options,
  );
  expect(saved.models[0]).toMatchObject({
    effectiveContextWindowTokens: 100000,
    effectiveMaxOutputTokens: 25000,
  });
  const reloaded = (await readModelSettings(options)).models[0];
  expect(reloaded.contextWindowTokens).toBeUndefined();
  expect(reloaded.maxOutputTokens).toBeUndefined();
});
it("projects a usable default output for a manually set small window", async () => {
  await writeFile(
    options.modelJsonPath,
    JSON.stringify({
      schemaVersion: 2,
      activeProfileId: "one",
      models: [{ ...route, contextWindowTokens: 16384 }],
    }),
  );
  const entry = (await readModelSettings(options)).models[0];
  expect(entry).toMatchObject({
    effectiveContextWindowTokens: 16_384,
    effectiveMaxOutputTokens: 4_096,
  });
  expect(entry).not.toHaveProperty("tokenBudgetIssue");
  expect(
    projectModelDocument(await readModelDocument(options))?.llmParams,
  ).toMatchObject({ contextWindowTokens: 16_384, maxTokens: 4_096 });
});
it("does not reinterpret or overwrite future document versions", async () => {
  const raw = JSON.stringify({
    schemaVersion: 3,
    activeProfileId: "one",
    models: [{ ...route, contextWindowTokens: 128000, maxOutputTokens: 8192 }],
  });
  await writeFile(options.modelJsonPath, raw);
  await expect(readModelDocument(options)).rejects.toThrow(/version/i);
  expect(await readFile(options.modelJsonPath, "utf8")).toBe(raw);
});
it("expands legacy top-level data before migrating 8192 and context", async () => {
  await writeFile(
    options.modelJsonPath,
    JSON.stringify({
      provider: "custom",
      defaultModel: "unknown",
      apiConfig: {
        baseUrl: route.baseUrl,
        interfaceProvider: route.interfaceProvider,
      },
      llmParams: { maxTokens: 8192, contextWindowTokens: 128000 },
    }),
  );
  const entry = (await readModelSettings(options)).models[0];
  expect(entry).toMatchObject({
    effectiveContextWindowTokens: 1000000,
    effectiveMaxOutputTokens: 32768,
  });
  expect(entry.contextWindowTokens).toBeUndefined();
  expect(entry.detectedContextWindowTokens).toBeUndefined();
  expect(entry.maxOutputTokens).toBeUndefined();
});
it("automatically discovers effort after Save and publishes terminal state without replacing an override", async () => {
  let posts = 0;
  let notifications = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: unknown, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts++;
        if (typeof init.body !== "string")
          throw new Error("Expected JSON request body");
        const body = JSON.parse(init.body) as Record<string, unknown>;
        return Promise.resolve(
          new Response("{}", {
            status: body.reasoning_effort === "high" ? 200 : 400,
          }),
        );
      }
      return Promise.resolve(
        Response.json({
          data: [{ id: "unknown", context_length: 100000 }],
        }),
      );
    }),
  );
  const saved = await createModelEntry(
    {
      provider: "custom",
      model: "unknown",
      baseUrl: route.baseUrl,
      interfaceProvider: "openai-compatible",
      contextWindowTokens: 200000,
    },
    {
      ...options,
      onDiscovery: () => {
        notifications++;
      },
    },
  );
  await vi.waitFor(async () => {
    expect((await readModelSettings(options)).models[0].reasoning.status).toBe(
      "identified",
    );
  });
  const view = (await readModelSettings(options)).models[0];
  expect(saved.models[0].contextDiscovery.status).toBe("detecting");
  expect(saved.models[0].reasoning.status).toBe("detecting");
  expect(posts).toBeGreaterThan(0);
  expect(notifications).toBeGreaterThan(1);
  expect(view).toMatchObject({
    contextWindowTokens: 200000,
    detectedContextWindowTokens: 100000,
    effectiveContextWindowTokens: 200000,
    reasoning: { efforts: ["high"] },
  });
  expect(view.id).toBe(saved.models[0].id);
});
it("does not use a placeholder to probe a missing credential reference", async () => {
  await createModelEntry(
    {
      provider: "custom",
      model: "unknown",
      baseUrl: route.baseUrl,
      interfaceProvider: "openai-compatible",
      apiKeyEnv: "MISSING_AUTOMATION_KEY",
    },
    options,
  );
  await vi.waitFor(async () => {
    expect((await readModelSettings(options)).models[0].reasoning.status).toBe(
      "unknown",
    );
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("does not probe on read or an unchanged patch but retries an actual edit", async () => {
  await writeFile(
    options.modelJsonPath,
    JSON.stringify({
      schemaVersion: 2,
      activeProfileId: "one",
      models: [route],
    }),
  );
  await readModelSettings(options);
  await updateModelEntry("one", {}, options);
  await updateModelEntry("one", { model: undefined }, options);
  expect(fetch).not.toHaveBeenCalled();
  const saved = await updateModelEntry(
    "one",
    { label: "Retry discovery" },
    options,
  );
  expect(saved.models[0].reasoning.status).toBe("detecting");
  await vi.waitFor(async () => {
    expect((await readModelSettings(options)).models[0].reasoning.status).toBe(
      "unknown",
    );
  });
  expect(fetch).toHaveBeenCalled();
});
it.each(["context", "reasoning"] as const)(
  "does not relabel stale evidence when only %s discovery succeeds after manual route edits",
  async (phase) => {
    const oldRouteKey = JSON.stringify([
      route.provider,
      route.model,
      route.interfaceProvider,
      route.baseUrl,
    ]);
    const changed = {
      ...route,
      model: "new-route",
      detectedContextWindowTokens: 200000,
      detectedRouteKey: oldRouteKey,
      reasoningCapabilities: {
        mode: "effort",
        wire: "openai",
        efforts: ["high"],
        supportsDisabled: false,
      },
      reasoningCapabilitySource: "active-probe",
    };
    await writeFile(
      options.modelJsonPath,
      JSON.stringify({
        schemaVersion: 2,
        activeProfileId: "one",
        models: [changed],
      }),
    );
    const before = (await readModelSettings(options)).models[0];
    expect(before.effectiveContextWindowTokens).toBe(1000000);
    expect(before.reasoning.status).toBe("unknown");
    const currentRouteKey = JSON.stringify([
      route.provider,
      changed.model,
      route.interfaceProvider,
      route.baseUrl,
    ]);
    await writeModelEntryMetadata(
      "one",
      {
        generation: modelEntryGeneration("one", options),
        routeKey: currentRouteKey,
      },
      phase === "context"
        ? { contextWindowTokens: 16384 }
        : {
            reasoningCapabilities: {
              mode: "effort",
              wire: "openai",
              efforts: ["low"],
              supportsDisabled: false,
            },
            reasoningCapabilitySource: "active-probe",
          },
      options,
    );
    const after = (await readModelSettings(options)).models[0];
    if (phase === "context") {
      expect(after).toMatchObject({
        detectedContextWindowTokens: 16384,
        contextDiscovery: { status: "identified" },
        effectiveContextWindowTokens: 16_384,
        effectiveMaxOutputTokens: 4_096,
      });
      expect(after).not.toHaveProperty("tokenBudgetIssue");
      expect(after.reasoning.status).toBe("unknown");
    } else {
      expect(after.effectiveContextWindowTokens).toBe(1000000);
      expect(after.detectedContextWindowTokens).toBeUndefined();
      expect(after.reasoning.efforts).toEqual(["low"]);
    }
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("persists declared input modalities and refreshes them on protocol changes", async () => {
  const catalog = vi
    .fn()
    .mockImplementationOnce(() =>
      Promise.resolve(
        Response.json({
          data: [
            {
              id: route.model,
              modalities: { input: ["text", "image"] },
              reasoning: false,
            },
          ],
        }),
      ),
    )
    .mockImplementation(() =>
      Promise.resolve(
        Response.json({ data: [{ id: route.model, reasoning: false }] }),
      ),
    );
  vi.stubGlobal("fetch", catalog);
  const saved = await createModelEntry(
    {
      provider: route.provider,
      model: route.model,
      baseUrl: route.baseUrl,
      interfaceProvider: "openai-compatible",
    },
    options,
  );
  const id = saved.models[0].id;
  await vi.waitFor(async () => {
    expect(
      (await readModelDocument(options)).models[0].mediaCapabilities,
    ).toEqual({
      image: "supported",
      audio: "unsupported",
      video: "unsupported",
    });
  });
  await updateModelEntry(
    id,
    { interfaceProvider: "openai-responses" },
    options,
  );
  await vi.waitFor(async () => {
    expect(
      (await readModelDocument(options)).models[0].mediaCapabilities,
    ).toEqual({ image: "unknown", audio: "unknown", video: "unknown" });
  });
  expect(catalog).toHaveBeenCalledTimes(2);
  expect((await readModelSettings(options)).models[0]).not.toHaveProperty(
    "mediaCapabilities",
  );
});

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelProfileRouteKey } from "ohbaby-llm";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { coordinateModelConfig } from "../config-coordination.js";
import { startModelEntryDiscovery } from "../apply-active-model-config.js";
import * as discovery from "../apply-active-model-config.js";
import * as catalogProbe from "../context-window-probe.js";
import type { ModelEntry } from "../model-document.js";
import {
  disposeSilentModelMetadataRefreshes,
  refreshModelEntryMetadataIfStale,
  refreshStaleModelMetadata,
} from "../metadata-refresh.js";
import * as writer from "../writer.js";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let root: string;
let options: { modelJsonPath: string; envPath: string };
const fetchMock = vi.fn<typeof fetch>();

function entry(id: string, extra: Partial<ModelEntry> = {}): ModelEntry {
  const model: ModelEntry = {
    id,
    model: id,
    baseUrl: "https://catalog.invalid/v1",
    provider: "custom",
    interfaceProvider: "openai-compatible",
    detectedContextWindowTokens: 1_048_576,
    detectedMaxOutputTokens: 16_384,
    reasoningCapabilities: {
      mode: "none",
      wire: "none",
      supportsDisabled: true,
    },
    ...extra,
  };
  return {
    ...model,
    detectedRouteKey: modelProfileRouteKey(model, model.provider),
  };
}
async function seed(...models: ModelEntry[]): Promise<void> {
  await writeFile(
    options.modelJsonPath,
    JSON.stringify({
      schemaVersion: 2,
      activeProfileId: models[0]?.id,
      models,
    }),
  );
}
function catalog(window: number, ...models: string[]): Response {
  return Response.json({
    data: models.map((id) => ({
      id,
      context_length: window,
      reasoning: false,
    })),
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "metadata-refresh-race-"));
  vi.stubEnv("OHBABY_HOME", root);
  options = {
    modelJsonPath: join(root, "model.json"),
    envPath: join(root, "fixture-env"),
  };
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(async () => {
  disposeSilentModelMetadataRefreshes(options.modelJsonPath);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("T7 skips while explicit detection is in flight and respects its Phase 1 TTL", async () => {
  await seed(entry("one"));
  const onDiscovery = vi.fn();
  const response = deferred<Response>();
  fetchMock.mockReturnValueOnce(response.promise);
  const explicit = startModelEntryDiscovery("one", { ...options, onDiscovery });
  await vi.waitFor(() => {
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  await refreshStaleModelMetadata(options);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  response.resolve(catalog(65_536, "one"));
  await explicit;
  await refreshModelEntryMetadataIfStale("one", options);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(
    (await writer.readModelSettings(options)).models[0]
      ?.detectedContextWindowTokens,
  ).toBe(65_536);
});

it.each(["delete", "route", "key"] as const)(
  "T7 isolates the other group target when a pending entry changes by %s",
  async (action) => {
    await seed(entry("one"), entry("two"));
    const old = deferred<Response>();
    fetchMock.mockReturnValueOnce(old.promise);
    fetchMock.mockImplementation(() => Promise.resolve(catalog(32_768, "one")));
    const pending = refreshStaleModelMetadata(options);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    if (action === "delete") await writer.deleteModelEntry("one", options);
    else {
      await writer.updateModelEntry(
        "one",
        action === "route"
          ? { baseUrl: "https://replacement.invalid/v1" }
          : { apiKey: "replacement-key" },
        options,
      );
      await vi.waitFor(async () => {
        expect(
          (await writer.readModelSettings(options)).models[0]
            ?.detectedContextWindowTokens,
        ).toBe(32_768);
      });
    }
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    old.resolve(catalog(131_072, "one", "two"));
    await pending;
    const models = (await writer.readModelSettings(options)).models;
    expect(
      models.find(({ id }) => id === "two")?.detectedContextWindowTokens,
    ).toBe(131_072);
    expect(
      models.find(({ id }) => id === "one")?.detectedContextWindowTokens,
    ).toBe(action === "delete" ? undefined : 32_768);
  },
);

it("T7b rejects a same-route silent response already waiting for the coordination lock", async () => {
  await seed(entry("one"));
  const old = deferred<Response>();
  const fresh = deferred<Response>();
  fetchMock.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  const onChange = vi.fn();
  const pending = refreshModelEntryMetadataIfStale("one", {
    ...options,
    onChange,
  });
  await vi.waitFor(() => {
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  const lockHeld = deferred<undefined>();
  const releaseLock = deferred<undefined>();
  const lock = coordinateModelConfig(options.modelJsonPath, async () => {
    lockHeld.resolve(undefined);
    await releaseLock.promise;
  });
  await lockHeld.promise;
  const generation = writer.modelEntryGeneration("one", options);
  const explicit = startModelEntryDiscovery("one", options);
  const bodyRead = deferred<undefined>();
  old.resolve(
    Response.json({ data: [{ id: "one", context_length: 131_072 }] }),
  );
  // Flush the response continuations with the publication lock still held.
  setImmediate(() => {
    bodyRead.resolve(undefined);
  });
  await bodyRead.promise;
  releaseLock.resolve(undefined);
  await lock;
  await vi.waitFor(() => {
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  fresh.resolve(catalog(32_768, "one"));
  await Promise.all([explicit, pending]);
  expect(writer.modelEntryGeneration("one", options)).toBe(generation);
  expect(
    (await writer.readModelSettings(options)).models[0]
      ?.detectedContextWindowTokens,
  ).toBe(32_768);
  expect(onChange).not.toHaveBeenCalled();
  await refreshStaleModelMetadata(options);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("T14c does not save an Anthropic shrink that would invalidate a saved thinking budget", async () => {
  await seed(
    entry("claude-budget", {
      interfaceProvider: "anthropic",
      reasoning: { enabled: true, effort: "high" },
      reasoningCapabilities: {
        mode: "effort",
        wire: "anthropic-budget",
        supportsDisabled: true,
        efforts: ["high"],
        defaultEffort: "high",
        budgets: { high: 12_000 },
      },
    }),
  );
  const original = await readFile(options.modelJsonPath, "utf8");
  const onChange = vi.fn();
  fetchMock.mockImplementation(() =>
    Promise.resolve(
      Response.json({
        data: [
          { id: "claude-budget", context_length: 16_384, max_tokens: 8192 },
        ],
      }),
    ),
  );
  await refreshStaleModelMetadata({ ...options, onChange });
  expect(await readFile(options.modelJsonPath, "utf8")).toBe(original);
  expect(onChange).not.toHaveBeenCalled();
  await refreshStaleModelMetadata(options);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("T15b clears a previous same-route failure without setting detecting", async () => {
  await seed(entry("one"));
  vi.useFakeTimers({ toFake: ["Date"] });
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }));
  await startModelEntryDiscovery("one", options);
  expect(
    (await writer.readModelSettings(options)).models[0]?.contextDiscovery,
  ).toMatchObject({ reason: "rate-limit" });
  vi.setSystemTime(Date.now() + 60_000);
  fetchMock.mockImplementationOnce(async () => {
    expect(
      (await writer.readModelSettings(options)).models[0]?.contextDiscovery
        .status,
    ).toBe("identified");
    return catalog(65_536, "one");
  });
  const onChange = vi.fn(async () => {
    const settings = await writer.readModelSettings(options);
    expect(settings.models[0]?.contextDiscovery).toEqual({
      status: "identified",
    });
  });
  await refreshStaleModelMetadata({ ...options, onChange });
  expect(
    (await writer.readModelSettings(options)).models[0]?.contextDiscovery,
  ).toEqual({ status: "identified" });
  expect(onChange).toHaveBeenCalledTimes(1);
});

it("notifies once when identical catalog values clear a previous failure without writing", async () => {
  await seed(entry("one"));
  vi.useFakeTimers({ toFake: ["Date"] });
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }));
  await startModelEntryDiscovery("one", options);
  expect(
    (await writer.readModelSettings(options)).models[0]?.contextDiscovery,
  ).toMatchObject({ reason: "rate-limit" });
  const original = await readFile(options.modelJsonPath, "utf8");
  vi.setSystemTime(Date.now() + 60_000);
  fetchMock.mockImplementation(() =>
    Promise.resolve(
      Response.json({
        data: [
          { id: "one", context_length: 1_048_576, max_output_tokens: 16_384 },
        ],
      }),
    ),
  );
  const onChange = vi.fn();
  await refreshStaleModelMetadata({ ...options, onChange });
  expect(await readFile(options.modelJsonPath, "utf8")).toBe(original);
  expect(
    (await writer.readModelSettings(options)).models[0]?.contextDiscovery,
  ).toEqual({ status: "identified" });
  expect(onChange).toHaveBeenCalledOnce();
  await refreshStaleModelMetadata({ ...options, onChange });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 60_000);
  await refreshStaleModelMetadata({ ...options, onChange });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(onChange).toHaveBeenCalledOnce();
});

it.each(["registration", "catalog"] as const)(
  "settles registered targets after an unexpected %s error so a later attempt can refresh them",
  async (failure) => {
    await seed(entry("one"), entry("two"));
    if (failure === "registration") {
      const real = discovery.isModelEntryDetecting;
      vi.spyOn(discovery, "isModelEntryDetecting").mockImplementation(
        (id, ...args) => {
          if (id === "two") throw new Error("unexpected registration error");
          return real(id, ...args);
        },
      );
    } else {
      vi.spyOn(catalogProbe, "fetchModelMetadataPages").mockRejectedValueOnce(
        new Error("unexpected catalog error"),
      );
    }
    await refreshStaleModelMetadata(options);
    vi.restoreAllMocks();
    fetchMock.mockImplementation(() =>
      Promise.resolve(catalog(65_536, "one", "two")),
    );
    await refreshStaleModelMetadata(options);
    expect(
      (await writer.readModelSettings(options)).models.map(
        (model) => model.detectedContextWindowTokens,
      ),
    ).toEqual([65_536, 65_536]);
  },
);

it("does not re-certify reasoning or media from a manually changed route", async () => {
  const oldRoute = entry("one", {
    reasoningCapabilities: {
      mode: "effort",
      wire: "openai",
      supportsDisabled: true,
      efforts: ["low", "high"],
    },
    reasoningCapabilitySource: "model-metadata",
    reasoning: { effort: "high" },
    mediaCapabilities: {
      image: "supported",
      audio: "unknown",
      video: "unknown",
    },
  });
  await seed({ ...oldRoute, baseUrl: "https://replacement.invalid/v1" });
  const original = await readFile(options.modelJsonPath, "utf8");
  const onChange = vi.fn();
  fetchMock.mockResolvedValueOnce(catalog(65_536, "one"));
  await refreshStaleModelMetadata({ ...options, onChange });
  expect(await readFile(options.modelJsonPath, "utf8")).toBe(original);
  expect(onChange).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledOnce();
});

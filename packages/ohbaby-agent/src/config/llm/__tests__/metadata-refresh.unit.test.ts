import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelProfileRouteKey } from "ohbaby-llm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LLMConfigManager } from "../manager.js";
import { probeContextWindow } from "../context-window-probe.js";
import { modelEntryDiscoveryState } from "../apply-active-model-config.js";
import type { ModelEntry } from "../model-document.js";
import { readModelSettings, writeModelEntryMetadata } from "../writer.js";
import {
  disposeSilentModelMetadataRefreshes,
  refreshModelEntryMetadataIfStale,
  refreshStaleModelMetadata,
} from "../metadata-refresh.js";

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
const reason = {
  mode: "none",
  wire: "none",
  supportsDisabled: true,
} as const;
const media = {
  image: "supported",
  audio: "unknown",
  video: "unknown",
} as const;
function model(id: string, overrides: Partial<ModelEntry> = {}): ModelEntry {
  const entry: ModelEntry = {
    id,
    provider: "custom",
    model: id,
    baseUrl: "https://catalog.invalid/v1",
    interfaceProvider: "openai-compatible",
    reasoningCapabilities: reason,
    reasoningCapabilitySource: "model-metadata",
    mediaCapabilities: media,
    detectedContextWindowTokens: 1_048_576,
    detectedMaxOutputTokens: 16_384,
    ...overrides,
  };
  return {
    ...entry,
    detectedRouteKey: modelProfileRouteKey(entry, entry.provider),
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
async function settings(): ReturnType<typeof readModelSettings> {
  return readModelSettings(options);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "metadata-refresh-unit-"));
  options = {
    modelJsonPath: join(root, "model.json"),
    envPath: join(root, "credentials"),
  };
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(async () => {
  disposeSilentModelMetadataRefreshes(options.modelJsonPath);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(root, { force: true, recursive: true });
});

it("T1/T2 skips semantically equal metadata and writes only real changes", async () => {
  const entry = model("one");
  await seed(entry);
  const expected = {
    generation: 0,
    routeKey: modelProfileRouteKey(entry, entry.provider),
  };
  const manager = vi.spyOn(LLMConfigManager.getInstance(), "invalidate");
  const file = await readFile(options.modelJsonPath, "utf8");
  const { ino } = await stat(options.modelJsonPath);
  expect(
    await writeModelEntryMetadata(
      "one",
      expected,
      {
        contextWindowTokens: 1_048_576,
        maxOutputTokens: 16_384,
        reasoningCapabilities: {
          supportsDisabled: true,
          wire: "none",
          mode: "none",
        },
      },
      options,
    ),
  ).toBe(false);
  expect(await readFile(options.modelJsonPath, "utf8")).toBe(file);
  expect((await stat(options.modelJsonPath)).ino).toBe(ino);
  expect(manager).not.toHaveBeenCalled();
  for (const [contextWindowTokens, maxOutputTokens] of [
    [65_536, 4_096],
    [262_144, null],
  ] as const) {
    expect(
      await writeModelEntryMetadata(
        "one",
        expected,
        { contextWindowTokens, maxOutputTokens },
        options,
      ),
    ).toBe(true);
    expect((await settings()).models[0]).toMatchObject({
      detectedContextWindowTokens: contextWindowTokens,
    });
  }
  expect((await settings()).models[0]?.detectedMaxOutputTokens).toBeUndefined();
  expect(manager).toHaveBeenCalledTimes(2);

  delete entry.detectedRouteKey;
  await seed(entry);
  expect(
    await writeModelEntryMetadata(
      "one",
      expected,
      {
        contextWindowTokens: 1_048_576,
        maxOutputTokens: 16_384,
      },
      options,
    ),
  ).toBe(true);
  expect(await readFile(options.modelJsonPath, "utf8")).toContain(
    '"detectedRouteKey"',
  );
});

it("T3/T4 uses GET only, keeps capability evidence, clears missing output and backs off for 60 seconds", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await seed(model("one"));
  const onChange = vi.fn();
  fetchMock.mockImplementation(() => {
    expect(modelEntryDiscoveryState("one", options)).toBeUndefined();
    return Promise.resolve(
      Response.json({
        data: [
          { id: "one", max_model_len: 65_536, reasoning_levels: ["high"] },
        ],
      }),
    );
  });
  await refreshModelEntryMetadataIfStale("one", { ...options, onChange });
  vi.setSystemTime(Date.now() + 59_999);
  await refreshStaleModelMetadata({ ...options, onChange });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[0]).toBe(
    "https://catalog.invalid/v1/models",
  );
  expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
    method: "GET",
    headers: { Authorization: "Bearer not-needed" },
  });
  expect((await settings()).models[0]?.detectedMaxOutputTokens).toBeUndefined();
  const stored = await readFile(options.modelJsonPath, "utf8");
  expect(JSON.parse(stored)).toMatchObject({
    models: [
      {
        detectedContextWindowTokens: 65_536,
        mediaCapabilities: media,
        reasoningCapabilities: reason,
        reasoningCapabilitySource: "model-metadata",
      },
    ],
  });
  expect(onChange).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 1);
  await refreshModelEntryMetadataIfStale("one", { ...options, onChange });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(onChange).toHaveBeenCalledTimes(1);
});

it.each([500, 429, "network", "timeout", "not-found"] as const)(
  "T5 preserves evidence and avoids repeated attempts after %s",
  async (failure) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await seed(model("one"));
    const onChange = vi.fn();
    const started = deferred<undefined>();
    fetchMock.mockImplementation(() => {
      started.resolve(undefined);
      if (failure === "network") return Promise.reject(new Error("offline"));
      if (failure === "timeout")
        return new Promise<Response>(() => {
          /* Withhold the response until timeout. */
        });
      if (failure === "not-found")
        return Promise.resolve(Response.json({ data: [{ id: "elsewhere" }] }));
      return Promise.resolve(new Response(null, { status: failure }));
    });
    const refresh = refreshModelEntryMetadataIfStale("one", {
      ...options,
      onChange,
    });
    await started.promise;
    if (failure === "timeout") await vi.advanceTimersByTimeAsync(15_000);
    await refresh;
    await refreshStaleModelMetadata({ ...options, onChange });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await settings()).models[0]).toMatchObject({
      detectedContextWindowTokens: 1_048_576,
      detectedMaxOutputTokens: 16_384,
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([1, 2])(
  "T6 joins four normalized endpoints over %i page(s), stopping as soon as all are found",
  async (pages) => {
    await seed(
      ...["one", "two", "three", "four"].map((id, index) =>
        model(id, {
          baseUrl:
            index % 2
              ? "https://catalog.invalid/v1/chat/completions"
              : "https://catalog.invalid/v1/",
        }),
      ),
    );
    const rows = ["one", "two", "three", "four"].map((id) => ({
      id,
      max_model_len: 65_536,
    }));
    fetchMock.mockResolvedValueOnce(
      Response.json({
        data: pages === 1 ? rows : rows.slice(0, 2),
        has_more: true,
        last_id: "two",
      }),
    );
    if (pages === 2)
      fetchMock.mockResolvedValueOnce(
        Response.json({ data: rows.slice(2), has_more: true, last_id: "four" }),
      );
    await refreshStaleModelMetadata(options);
    expect(fetchMock).toHaveBeenCalledTimes(pages);
    if (pages === 2)
      expect(fetchMock.mock.calls[1]?.[0]).toBe(
        "https://catalog.invalid/v1/models?after=two",
      );
    expect(
      (await settings()).models.map(
        (entry) => entry.detectedContextWindowTokens,
      ),
    ).toEqual([65_536, 65_536, 65_536, 65_536]);
  },
);

it("T6 groups by the resolved credential, not the env variable name", async () => {
  await writeFile(
    options.envPath,
    "FIXTURE_A=same\nFIXTURE_B=same\nFIXTURE_C=other\n",
  );
  await seed(
    ...["A", "B", "C"].map((id) => model(id, { apiKeyEnv: `FIXTURE_${id}` })),
  );
  fetchMock.mockImplementation((_url, init) => {
    const shared =
      new Headers(init?.headers).get("Authorization") === "Bearer same";
    return Promise.resolve(
      Response.json({
        data: (shared ? ["A", "B"] : ["C"]).map((id) => ({
          id,
          max_model_len: shared ? 65_536 : 32_768,
        })),
      }),
    );
  });
  await refreshStaleModelMetadata(options);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(
    (await settings()).models.map((entry) => entry.detectedContextWindowTokens),
  ).toEqual([65_536, 65_536, 32_768]);
});

it.each(["limit", "failure"])(
  "T6 writes early matches and backs off even when the remaining pages hit %s",
  async (end) => {
    await seed(model("one"), model("two"));
    let page = 0;
    fetchMock.mockImplementation(() => {
      page++;
      if (end === "failure" && page === 2)
        return Promise.resolve(new Response(null, { status: 500 }));
      return Promise.resolve(
        Response.json({
          data: page === 1 ? [{ id: "one", context_length: 65_536 }] : [],
          has_more: true,
          last_id: String(page),
        }),
      );
    });
    await refreshStaleModelMetadata(options);
    await refreshStaleModelMetadata(options);
    expect(page).toBe(end === "limit" ? 20 : 2);
    expect(
      (await settings()).models.map(
        (entry) => entry.detectedContextWindowTokens,
      ),
    ).toEqual([65_536, 1_048_576]);
  },
);

it("T6 leaves explicit discovery uncapped after twenty pages", async () => {
  let page = 0;
  fetchMock.mockImplementation(() => {
    page++;
    return Promise.resolve(
      Response.json({
        data: page === 21 ? [{ id: "one", context_length: 65_536 }] : [],
        has_more: true,
        last_id: String(page),
      }),
    );
  });
  await expect(
    probeContextWindow({
      model: "one",
      apiKey: "fixture",
      baseUrl: "https://catalog.invalid/v1",
      interfaceProvider: "openai-compatible",
    }),
  ).resolves.toMatchObject({ contextWindowTokens: 65_536 });
  expect(page).toBe(21);
});

it("T11 ends the wait at 500 ms, or on Stop, without aborting a shared request or leaking a timer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await seed(model("one"));
  const started = deferred<undefined>();
  const response = deferred<Response>();
  fetchMock.mockImplementation(() => {
    started.resolve(undefined);
    return response.promise;
  });
  const abort = new AbortController();
  const onChange = vi.fn();
  const pending = refreshStaleModelMetadata({ ...options, onChange });
  await started.promise;
  const released = vi.fn();
  const budgeted = refreshModelEntryMetadataIfStale("one", {
    ...options,
    waitBudgetMs: 500,
  }).then(released);
  const stopped = refreshModelEntryMetadataIfStale("one", {
    ...options,
    waitBudgetMs: 500,
    waitSignal: abort.signal,
  });
  abort.abort();
  await stopped;
  await vi.advanceTimersByTimeAsync(499);
  expect(released).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await budgeted;
  expect(released).toHaveBeenCalledOnce();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  expect(vi.getTimerCount()).toBe(1); // Just the catalog's 15s timeout remains.
  response.resolve(
    Response.json({ data: [{ id: "one", context_length: 65_536 }] }),
  );
  await pending;
  expect(vi.getTimerCount()).toBe(0);
  expect(onChange).toHaveBeenCalledOnce();
});

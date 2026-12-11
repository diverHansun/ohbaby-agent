import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UiEvent } from "ohbaby-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildCoreAPIImpl, type CoreApiHost } from "./core-api-factory.js";
import { refreshStaleModelMetadata } from "../config/llm/metadata-refresh.js";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let home: string;
let path: string;
let host: CoreApiHost | undefined;
const catalog = vi.fn<typeof fetch>();

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "metadata-refresh-tui-"));
  path = join(home, "model.json");
  vi.stubEnv("OHBABY_HOME", home);
  vi.stubEnv("OHBABY_STORAGE_ROOT", home);
  vi.stubEnv("OHBABY_DB_PATH", ":memory:");
  catalog.mockReset();
  vi.stubGlobal("fetch", catalog);
  await writeFile(
    path,
    JSON.stringify({
      schemaVersion: 2,
      activeProfileId: "one",
      subagentModel: { entryId: "two" },
      models: ["one", "two"].map((id) => ({
        id,
        model: id,
        provider: "fixture",
        baseUrl: "https://catalog.invalid/v1",
        interfaceProvider: "openai-compatible",
      })),
    }),
  );
});

afterEach(async () => {
  await host?.dispose();
  host = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

it("T13 enables only the standalone watch host and lets watchFile issue the single model invalidation", async () => {
  host = await buildCoreAPIImpl();
  expect((await host.core.getCurrentModel())?.model).toBe("one");
  expect(catalog).not.toHaveBeenCalled();
  await host.dispose();
  const response = deferred<Response>();
  catalog.mockReturnValue(response.promise);
  host = await buildCoreAPIImpl({ watchModelConfig: true });
  const events: UiEvent[] = [];
  host.callbacks.subscribeEvents((event) => events.push(event));
  await vi.waitFor(() => {
    expect(catalog).toHaveBeenCalledTimes(1);
  });
  // Only one entry changes so any second notification is a duplicated broadcast.
  response.resolve(
    Response.json({ data: [{ id: "one", context_length: 65_536 }] }),
  );
  await refreshStaleModelMetadata();
  await vi.waitFor(() => {
    expect(
      events.filter(({ type }) => type === "model.invalidated"),
    ).toHaveLength(1);
  });
  expect(events.filter(({ type }) => type === "settings.changed")).toHaveLength(
    1,
  );
  expect(catalog).toHaveBeenCalledTimes(1);
});

it("T13b aborts the standalone catalog fetch on dispose before a late reply can write", async () => {
  const response = deferred<Response>();
  catalog.mockReturnValue(response.promise);
  const original = await readFile(path, "utf8");
  host = await buildCoreAPIImpl({ watchModelConfig: true });
  await vi.waitFor(() => {
    expect(catalog).toHaveBeenCalledTimes(1);
  });
  await host.dispose();
  expect(catalog.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  response.resolve(
    Response.json({ data: [{ id: "one", context_length: 65_536 }] }),
  );
  expect(await readFile(path, "utf8")).toBe(original);
});

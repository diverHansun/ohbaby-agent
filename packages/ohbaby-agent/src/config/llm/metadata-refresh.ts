import { resolve } from "node:path";
import { modelProfileRouteKey } from "ohbaby-llm";
import { getGlobalEnvPath } from "../../utils/project-env.js";
import {
  clearModelEntryContextDiscoveryReason,
  isModelEntryDetecting,
  resolveApiKey,
} from "./apply-active-model-config.js";
import {
  coordinateModelConfig,
  outsideModelConfigCoordination,
} from "./config-coordination.js";
import {
  buildModelMetadataUrl,
  extractContextWindowTokens,
  extractMaxOutputTokens,
  fetchModelMetadataPages,
} from "./context-window-probe.js";
import { getModelJsonPath } from "./loaders.js";
import {
  configurationComplete,
  readModelDocument,
  resolveModelEntry,
} from "./model-document.js";
import { modelEntryGeneration, writeModelEntryMetadata } from "./writer.js";

const REFRESH_TTL_MS = 60_000;
export const MODEL_METADATA_WAIT_MS = 500;

export interface SilentModelMetadataRefreshOptions {
  readonly modelJsonPath?: string;
  readonly envPath?: string;
  readonly signal?: AbortSignal;
  readonly onChange?: () => void | Promise<void>;
}

type ModelPath = Pick<SilentModelMetadataRefreshOptions, "modelJsonPath">;
interface Route {
  readonly generation: number;
  readonly routeKey: string;
}
interface Slot extends Route {
  checkedAt?: number;
  inFlight?: Promise<void>;
  readonly cancelToken: AbortController;
}
interface Target {
  readonly id: string;
  readonly model: string;
  readonly slot: Slot;
  readonly promise: Promise<void>;
  readonly done: () => void;
}
type CatalogEndpoint = Pick<
  Parameters<typeof fetchModelMetadataPages>[0],
  "interfaceProvider" | "baseUrl" | "apiKey"
>;
interface Group {
  readonly endpoint: CatalogEndpoint;
  readonly targets: Target[];
}

const slots = new Map<string, Slot>();
const activeGroups = new Map<AbortController, string>();

function slotKey(id: string, options: ModelPath): string {
  return `${resolve(options.modelJsonPath ?? getModelJsonPath())}\0${id}`;
}

/** Call under model config coordination when superseding an entry. */
export function cancelSilentModelMetadataRefresh(
  id: string,
  options: ModelPath = {},
): void {
  const key = slotKey(id, options);
  slots.get(key)?.cancelToken.abort();
  slots.delete(key);
}

/** Explicit Phase 1 shares the same freshness window, including failed attempts. */
export function markModelEntryMetadataChecked(
  id: string,
  route: Route,
  options: ModelPath,
): void {
  slots.set(slotKey(id, options), {
    ...route,
    checkedAt: Date.now(),
    cancelToken: new AbortController(),
  });
}

export function disposeSilentModelMetadataRefreshes(
  modelJsonPath?: string,
): void {
  const path = modelJsonPath === undefined ? undefined : resolve(modelJsonPath);
  for (const [controller, groupPath] of activeGroups) {
    if (path === undefined || path === groupPath) controller.abort();
  }
  for (const [key, slot] of slots) {
    if (path !== undefined && !key.startsWith(`${path}\0`)) continue;
    slot.cancelToken.abort();
    slots.delete(key);
  }
}

type RefreshSelection =
  | { readonly entryIds?: readonly string[]; readonly selectedOnly?: false }
  | { readonly entryIds?: never; readonly selectedOnly: true };
type RefreshTarget =
  | RefreshSelection
  | { readonly selection: "run" | "subagent"; readonly id: string | undefined };

export function refreshStaleModelMetadata(
  input: SilentModelMetadataRefreshOptions & RefreshSelection = {},
): Promise<void> {
  return refresh(input, 20);
}

export function refreshModelEntryMetadataIfStale(
  id: string | undefined,
  input: SilentModelMetadataRefreshOptions & {
    readonly selection?: "run" | "subagent";
    readonly waitBudgetMs?: number;
    readonly waitSignal?: AbortSignal;
  } = {},
): Promise<void> {
  if (input.waitSignal?.aborted || input.signal?.aborted)
    return Promise.resolve();
  const task =
    input.selection === undefined
      ? id === undefined
        ? Promise.resolve()
        : refresh({ ...input, entryIds: [id] })
      : refresh({ ...input, selection: input.selection, id });
  if (input.waitBudgetMs === undefined && !input.waitSignal) return task;
  const signals = [input.waitSignal, input.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  return waitForRefresh(task, input.waitBudgetMs, AbortSignal.any(signals));
}

function clearTargetFlight(target: Target): void {
  if (target.slot.inFlight === target.promise) delete target.slot.inFlight;
}

function settleGroup(group: Group): void {
  for (const target of group.targets) {
    clearTargetFlight(target);
    target.done();
  }
}

async function refresh(
  input: SilentModelMetadataRefreshOptions & RefreshTarget,
  maxPages?: number,
): Promise<void> {
  const options = {
    ...input,
    modelJsonPath: resolve(input.modelJsonPath ?? getModelJsonPath()),
  };
  const groups = new Map<string, Group>();
  try {
    const pending = await coordinateModelConfig(
      options.modelJsonPath,
      async () => {
        const pending: Promise<void>[] = [];
        if (options.signal?.aborted) return pending;
        const document = await readModelDocument(options);
        const entryIds =
          "selection" in options
            ? [
                options.selection === "run"
                  ? resolveModelEntry(document, options.id).entry.id
                  : document.subagentModel?.entryId,
              ]
            : options.selectedOnly
              ? [document.activeProfileId, document.subagentModel?.entryId]
              : options.entryIds;
        for (const entry of document.models) {
          if (entryIds && !entryIds.includes(entry.id)) continue;
          if (!configurationComplete(entry)) continue;
          const id = entry.id;
          const routeKey = modelProfileRouteKey(entry, entry.provider);
          const generation = modelEntryGeneration(id, options);
          if (isModelEntryDetecting(id, options, routeKey)) continue;
          const key = slotKey(id, options);
          const previous = slots.get(key);
          const slot: Slot =
            previous?.routeKey === routeKey &&
            previous.generation === generation
              ? previous
              : { routeKey, generation, cancelToken: new AbortController() };
          if (slot.inFlight) {
            pending.push(slot.inFlight);
            continue;
          }
          if (
            slot.checkedAt !== undefined &&
            Date.now() - slot.checkedAt < REFRESH_TTL_MS
          )
            continue;

          const endpoint = await resolveApiKey({
            apiKeyEnv: entry.apiKeyEnv,
            envPath: options.envPath ?? getGlobalEnvPath(),
          })
            .then(({ value, warning }): CatalogEndpoint | undefined =>
              warning
                ? undefined
                : {
                    apiKey: value,
                    interfaceProvider: entry.interfaceProvider,
                    baseUrl: buildModelMetadataUrl(entry),
                  },
            )
            .catch(() => undefined);
          if (options.signal?.aborted) break;
          if (previous && previous !== slot) previous.cancelToken.abort();
          slots.set(key, slot);
          if (!endpoint) {
            slot.checkedAt = Date.now();
            continue;
          }

          const groupKey = JSON.stringify([
            endpoint.interfaceProvider,
            endpoint.baseUrl,
            endpoint.apiKey,
          ]);
          let group = groups.get(groupKey);
          if (!group) {
            group = { endpoint, targets: [] };
            groups.set(groupKey, group);
          }
          let done!: () => void;
          const promise = new Promise<void>((resolve) => {
            done = resolve;
          });
          group.targets.push({ id, model: entry.model, slot, promise, done });
          slot.inFlight = promise;
          pending.push(promise);
        }
        return pending;
      },
    );

    // All target promises are registered before any network request starts.
    for (const group of groups.values()) {
      void outsideModelConfigCoordination(() =>
        runGroup(group, options, maxPages),
      ).catch(() => {
        settleGroup(group);
      });
    }
    await Promise.all(pending);
  } catch {
    // Registration may fail after earlier targets have been published to joiners.
    for (const group of groups.values()) settleGroup(group);
  }
}

async function runGroup(
  group: Group,
  options: SilentModelMetadataRefreshOptions & { modelJsonPath: string },
  maxPages: number | undefined,
): Promise<void> {
  const controller = new AbortController();
  try {
    activeGroups.set(controller, options.modelJsonPath);
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    const { rows } = await fetchModelMetadataPages({
      ...group.endpoint,
      models: new Set(group.targets.map(({ model }) => model)),
      signal,
      maxPages,
    });
    await Promise.allSettled(
      group.targets.map(async (target) => {
        const { id, model, slot } = target;
        const key = slotKey(id, options);
        const writeSignal = AbortSignal.any([signal, slot.cancelToken.signal]);
        const current = (): boolean =>
          slots.get(key) === slot && !writeSignal.aborted;
        const changed = await coordinateModelConfig(
          options.modelJsonPath,
          async () => {
            try {
              if (!current()) return false;
              const entry = (await readModelDocument(options)).models.find(
                (entry) => entry.id === id,
              );
              if (
                !current() ||
                !entry ||
                modelEntryGeneration(id, options) !== slot.generation ||
                modelProfileRouteKey(entry, entry.provider) !== slot.routeKey
              )
                return false;

              let changed = false;
              const row = rows.get(model);
              if (row) {
                const contextWindowTokens = extractContextWindowTokens(row);
                try {
                  changed = await writeModelEntryMetadata(
                    id,
                    {
                      generation: slot.generation,
                      routeKey: slot.routeKey,
                      signal: writeSignal,
                    },
                    {
                      contextWindowTokens,
                      maxOutputTokens:
                        extractMaxOutputTokens(
                          row,
                          group.endpoint.interfaceProvider,
                        ) ?? null,
                    },
                    { ...options, preserveUserReasoning: true },
                  );
                  if (
                    current() &&
                    contextWindowTokens !== undefined &&
                    clearModelEntryContextDiscoveryReason(id, options, slot)
                  )
                    changed = true;
                } catch {
                  // Retain the last good values and apply the same backoff.
                }
              }
              if (!current()) return false;
              slot.checkedAt = Date.now();
              return changed;
            } finally {
              clearTargetFlight(target);
            }
          },
        ).catch(() => false);
        if (changed && !writeSignal.aborted && options.onChange)
          void Promise.resolve()
            .then(options.onChange)
            .catch(() => undefined);
        target.done();
      }),
    );
  } catch {
    // An unexpected catalog error must not leave a target permanently joined.
  } finally {
    activeGroups.delete(controller);
    settleGroup(group);
  }
}

async function waitForRefresh(
  task: Promise<void>,
  budget: number | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  let stopWaiting!: () => void;
  const promise = new Promise<void>((resolve) => {
    stopWaiting = resolve;
  });
  const timer =
    budget === undefined ? undefined : setTimeout(stopWaiting, budget);
  signal.addEventListener("abort", stopWaiting, { once: true });
  try {
    await Promise.race([task, promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stopWaiting);
  }
}

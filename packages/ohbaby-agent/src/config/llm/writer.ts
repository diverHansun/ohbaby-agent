import { LLMConfigManager } from "./manager.js";
import {
  startModelEntryDiscovery,
  modelEntryDiscoveryState,
} from "./apply-active-model-config.js";
import * as fs from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { cancelSilentModelMetadataRefresh } from "./metadata-refresh.js";
import { randomUUID } from "node:crypto";
import { resolve, dirname, join } from "node:path";
import { z } from "zod";
import {
  UNKNOWN_MEDIA_CAPABILITIES,
  capabilitiesFor,
  hasUnsupportedAnthropicEffortPreference,
  ConfigError,
  compatibleReasoningPreference,
  modelProfileRouteKey,
  normalizedEndpoint,
  validateReasoningConfig,
  resolveRequestReasoning,
  type InterfaceProviderKind,
  type PromptCachePolicy,
  type ReasoningConfig,
  type ReasoningCapabilities,
} from "ohbaby-llm";
import type {
  UiReasoningCapabilityView,
  UiSettingsModelCreate,
  UiSettingsModelPatch,
  UiSettingsModels,
} from "ohbaby-sdk";
import { reasoningCapabilityView } from "../../services/llm-model/reasoning-view.js";
import {
  runtimeEnvValue,
  setManagedRuntimeEnv,
} from "../../utils/managed-runtime-env.js";
import {
  coordinateModelConfig,
  markModelConfigConsistent,
  markModelConfigInconsistent,
  readOptionalConfigFile,
} from "./config-coordination.js";
import { getModelJsonPath, loadEnvFile } from "./loaders.js";
import { writeFileAtomically } from "../secrets/atomic-file.js";
import { writeEnvSecret } from "../secrets/env-secrets.js";
import { collectCredentialReferences } from "../secrets/references.js";
import { redactSettingsUrl } from "../secrets/redaction.js";
import { getGlobalEnvPath } from "../../utils/project-env.js";
import { firstNonEmptyApiKey } from "./api-key.js";
import { loadSearchJson } from "../tools/search/loaders.js";
import { validateSearchJson } from "../tools/search/validation.js";
import {
  configurationComplete,
  entryReasoningOptions,
  modelEntryNumericView,
  clearModelReasoningNotice,
  clearUnsupportedAnthropicEffortPreference,
  normalizeModelDocument,
  readModelDocument,
  subagentModelSummary,
  ModelSettingsError,
  type ModelDocument,
  type ModelEntry,
} from "./model-document.js";
import { resolveSubagentReasoning } from "./subagent-reasoning.js";
export { ModelSettingsError } from "./model-document.js";
const DEFAULT_INTERFACE_PROVIDER: InterfaceProviderKind = "openai-compatible";

export interface SetActiveLLMConfigInput {
  readonly provider: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
  readonly interfaceProvider?: InterfaceProviderKind;
  readonly promptCache?: PromptCachePolicy;
  readonly conversationUpdates?: boolean;
  readonly temperature?: number;
  readonly clearTemperature?: boolean;
  readonly reasoning?: ReasoningConfig;
  readonly clearReasoning?: boolean;
  readonly maxTokens?: number | null;
  readonly contextWindowTokens?: number | null;
  readonly maxOutputTokens?: number | null;
  readonly modelJsonPath?: string;
  readonly envPath?: string;
}

export interface SetActiveLLMConfigResult {
  /** Internal identity captured in the same publication as the saved entry. */
  readonly profileId: string;
  readonly provider: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKeyEnv?: string;
  readonly interfaceProvider: InterfaceProviderKind;
  readonly promptCache: PromptCachePolicy;
  readonly modelJsonPath: string;
  readonly envPath?: string;
}

export interface ModelSettingsOptions {
  readonly modelJsonPath?: string;
  readonly envPath?: string;
  readonly onDiscovery?: () => void | Promise<void>;
}
const fields = {
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  baseUrl: z
    .string()
    .trim()
    .url()
    .refine((value) => /^https?:/u.test(value)),
  interfaceProvider: z.enum([
    "openai-compatible",
    "openai-responses",
    "anthropic",
  ]),
  promptCache: z.enum(["auto", "enabled", "disabled"]).optional(),
  conversationUpdates: z.boolean().optional(),
  label: z.string().optional(),
  apiKeyEnv: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/u)
    .nullable()
    .optional(),
  apiKey: z.string().optional(),
  autoCompactWindowTokens: z.number().int().positive().safe().optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  reasoning: z
    .object({
      enabled: z.boolean().optional(),
      effort: z.string().min(1).optional(),
    })
    .strict()
    .optional(),
};
export const ModelEntryCreateSchema = z.object(fields).strict();
export const ModelEntryPatchSchema = z
  .object(fields)
  .partial()
  .extend({
    label: z.string().nullable().optional(),
    reasoning: fields.reasoning.nullable(),
    autoCompactWindowTokens: fields.autoCompactWindowTokens.nullable(),
    contextWindowTokens: fields.contextWindowTokens.nullable(),
    maxOutputTokens: fields.maxOutputTokens.nullable(),
  })
  .strict();
export const ModelEntrySelectSchema = z
  .object({ id: z.string().min(1) })
  .strict();
export const ModelEntrySubagentSelectSchema = z
  .object({ id: z.string().min(1).nullable(), reasoning: fields.reasoning })
  .strict();
const generations = new Map<string, number>();
function generationKey(id: string, options: ModelSettingsOptions): string {
  return `${resolve(options.modelJsonPath ?? getModelJsonPath())}\0${id}`;
}
export function modelEntryGeneration(
  id: string,
  options: ModelSettingsOptions = {},
): number {
  return generations.get(generationKey(id, options)) ?? 0;
}
function bumpGeneration(id: string, options: ModelSettingsOptions): void {
  cancelSilentModelMetadataRefresh(id, options);
  generations.set(
    generationKey(id, options),
    modelEntryGeneration(id, options) + 1,
  );
}
function requireEntry(document: ModelDocument, id: string): ModelEntry {
  const entry = document.models.find((e) => e.id === id);
  if (!entry) throw new ModelSettingsError("MODEL_NOT_FOUND");
  return entry;
}
function clearAutomaticCapabilities(entry: ModelEntry): void {
  entry.mediaCapabilities = UNKNOWN_MEDIA_CAPABILITIES;
  if (
    entry.reasoningCapabilitySource === "model-metadata" ||
    entry.reasoningCapabilitySource === "active-probe"
  ) {
    delete entry.reasoningCapabilities;
    delete entry.reasoningCapabilitySource;
  }
}
function clearIncompatibleReasoningPreference(
  entry: ModelEntry | undefined,
  modelJsonPath?: string,
): void {
  if (!entry || !configurationComplete(entry)) return;
  clearUnsupportedAnthropicEffortPreference(entry, modelJsonPath);
  const capability = capabilitiesFor(entryReasoningOptions(entry)).capability;
  if (!compatibleReasoningPreference(entry.reasoning, capability))
    delete entry.reasoning;
}
async function projectSettings(
  document: ModelDocument,
  options: ModelSettingsOptions,
): Promise<UiSettingsModels> {
  const values = await loadEnvFile(options.envPath ?? getGlobalEnvPath());
  const active = document.models.find(
    (entry) => entry.id === document.activeProfileId,
  );
  // Only keys the entries actually reference; unrelated env values are not secrets here.
  const secrets = document.models.flatMap((entry) => {
    const value = entry.apiKeyEnv ? values[entry.apiKeyEnv] : undefined;
    return value ? [value] : [];
  });
  return {
    active: active
      ? { id: active.id, provider: active.provider, model: active.model }
      : null,
    subagent: subagentModelSummary(document),
    models: document.models.map((entry) => ({
      id: entry.id,
      provider: entry.provider,
      model: entry.model,
      ...(entry.label === undefined ? {} : { label: entry.label }),
      ...(entry.baseUrl === undefined
        ? {}
        : { baseUrl: redactSettingsUrl(entry.baseUrl, secrets) }),
      ...(entry.interfaceProvider === undefined
        ? {}
        : { interfaceProvider: entry.interfaceProvider }),
      ...(entry.promptCache === undefined
        ? {}
        : { promptCache: entry.promptCache }),
      ...(entry.conversationUpdates === undefined
        ? {}
        : { conversationUpdates: entry.conversationUpdates }),
      ...(entry.apiKeyEnv === undefined ? {} : { apiKeyEnv: entry.apiKeyEnv }),
      apiKeyConfigured:
        entry.apiKeyEnv !== undefined &&
        firstNonEmptyApiKey(
          runtimeEnvValue(entry.apiKeyEnv, process.env),
          values[entry.apiKeyEnv],
        ) !== undefined,
      configurationComplete: configurationComplete(entry),
      ...(entry.autoCompactWindowTokens === undefined
        ? {}
        : { autoCompactWindowTokens: entry.autoCompactWindowTokens }),
      ...modelEntryNumericView(
        entry,
        options.modelJsonPath,
        modelEntryDiscoveryState(
          entry.id,
          options,
          modelProfileRouteKey(entry, entry.provider),
        )?.context,
      ),
      ...(entry.reasoning === undefined
        ? {}
        : { reasoningDefault: entry.reasoning }),
      reasoning: reasoningCapabilityView(
        entryReasoningOptions(entry),
        modelEntryDiscoveryState(
          entry.id,
          options,
          modelProfileRouteKey(entry, entry.provider),
        )?.reasoning,
      ),
    })),
  };
}
export function readModelSettings(
  options: ModelSettingsOptions = {},
): Promise<UiSettingsModels> {
  return coordinateModelConfig(options.modelJsonPath, async () =>
    projectSettings(await readModelDocument(options), options),
  );
}
interface SecretWrite {
  apiKeyEnv: string;
  apiKey: string;
}
async function patchEntry(
  document: ModelDocument,
  entry: ModelEntry,
  patch: UiSettingsModelPatch,
  options: ModelSettingsOptions,
): Promise<SecretWrite | undefined> {
  entry.mediaCapabilities ??= UNKNOWN_MEDIA_CAPABILITIES;
  const {
    apiKey,
    apiKeyEnv,
    label,
    reasoning,
    autoCompactWindowTokens,
    contextWindowTokens,
    maxOutputTokens,
    ...ordinary
  } = patch;
  const updates: Record<string, unknown> = ordinary;
  Object.assign(
    entry,
    Object.fromEntries(
      Object.entries(updates).filter(([, value]) => value !== undefined),
    ),
  );
  if (autoCompactWindowTokens === null) delete entry.autoCompactWindowTokens;
  else if (autoCompactWindowTokens !== undefined)
    entry.autoCompactWindowTokens = autoCompactWindowTokens;
  if (contextWindowTokens === null) delete entry.contextWindowTokens;
  else if (contextWindowTokens !== undefined)
    entry.contextWindowTokens = contextWindowTokens;
  if (maxOutputTokens === null) delete entry.maxOutputTokens;
  else if (maxOutputTokens !== undefined)
    entry.maxOutputTokens = maxOutputTokens;
  if (reasoning === null) delete entry.reasoning;
  else if (reasoning !== undefined) entry.reasoning = reasoning;
  if (label === null) delete entry.label;
  else if (label !== undefined) entry.label = label;
  const previousKeyEnv = entry.apiKeyEnv;
  if (apiKeyEnv === null || apiKey === "") delete entry.apiKeyEnv;
  else if (apiKeyEnv !== undefined) entry.apiKeyEnv = apiKeyEnv;
  let secret: SecretWrite | undefined;
  if (apiKey !== undefined && apiKey !== "") {
    const searchPath =
      options.envPath !== undefined &&
      resolve(options.envPath) !== resolve(getGlobalEnvPath())
        ? join(dirname(options.envPath), "tools", "search.json")
        : undefined;
    const search = validateSearchJson((await loadSearchJson(searchPath)) ?? {});
    const references = collectCredentialReferences(
      { models: document.models.filter((e) => e.id !== entry.id) },
      search,
    );
    let reference =
      entry.apiKeyEnv ??
      `OHBABY_MODEL_${entry.id.replace(/[^A-Za-z0-9]/gu, "_").toUpperCase()}_API_KEY`;
    if (references.has(reference)) {
      const base = `OHBABY_MODEL_${entry.id.replace(/[^A-Za-z0-9]/gu, "_").toUpperCase()}_API_KEY`;
      reference = base;
      let suffix = 2;
      const values: Partial<Record<string, string>> = await loadEnvFile(
        options.envPath ?? getGlobalEnvPath(),
      );
      while (
        references.has(reference) ||
        (values[reference] !== undefined && reference !== entry.apiKeyEnv)
      )
        reference = `${base}_${String(suffix++)}`;
    }
    entry.apiKeyEnv = reference;
    secret = { apiKeyEnv: reference, apiKey };
  }
  if (
    patch.conversationUpdates === undefined &&
    (previousKeyEnv !== entry.apiKeyEnv || secret !== undefined)
  )
    delete entry.conversationUpdates;
  if (entry.needsConfiguration && entry.baseUrl && entry.interfaceProvider)
    delete entry.needsConfiguration;
  return secret;
}
async function persistDocument(
  document: ModelDocument,
  options: ModelSettingsOptions,
  secret?: SecretWrite,
  signal?: AbortSignal,
): Promise<void> {
  const normalized = normalizeModelDocument(document);
  const modelJsonPath = options.modelJsonPath ?? getModelJsonPath();
  const envPath = options.envPath ?? getGlobalEnvPath();
  const originalModel = await readOptionalConfigFile(modelJsonPath);
  const originalEnv = secret
    ? await readOptionalConfigFile(envPath)
    : undefined;
  await backupLegacyModelDocument(modelJsonPath, originalModel);
  try {
    await writeFileAtomically(
      modelJsonPath,
      `${JSON.stringify(normalized, null, 2)}\n`,
      signal,
    );
    if (secret) await writeEnvSecret(envPath, secret.apiKeyEnv, secret.apiKey);
  } catch (error) {
    if (signal?.aborted && error === signal.reason) throw error;
    try {
      if (originalModel === undefined)
        await fs.rm(modelJsonPath, { force: true });
      else await writeFileAtomically(modelJsonPath, originalModel);
      if (secret) {
        if (originalEnv === undefined) await fs.rm(envPath, { force: true });
        else await writeFileAtomically(envPath, originalEnv);
      }
    } catch (rollbackError) {
      markModelConfigInconsistent(modelJsonPath);
      throw new Error(
        "Model configuration partially saved; rollback failed and new runs are blocked until configuration is repaired.",
        { cause: rollbackError },
      );
    }
    throw error;
  }
  markModelConfigConsistent(modelJsonPath);
  LLMConfigManager.getInstance().invalidate();
  if (secret) setManagedRuntimeEnv(secret.apiKeyEnv, secret.apiKey);
}
export function createModelEntry(
  input: UiSettingsModelCreate,
  options: ModelSettingsOptions = {},
): Promise<UiSettingsModels> {
  return coordinateModelConfig(options.modelJsonPath, async () => {
    const patch = ModelEntryCreateSchema.parse(input);
    const document = await readModelDocument(options);
    const entry: ModelEntry = {
      id: `profile-${randomUUID()}`,
      provider: patch.provider,
      model: patch.model,
    };
    document.models.push(entry);
    const secret = await patchEntry(document, entry, patch, options);
    validateEntryReasoning(entry);
    selectFirstCompleteEntry(document, entry);
    await persistDocument(document, options, secret);
    bumpGeneration(entry.id, options);
    await startModelEntryDiscovery(entry.id, {
      ...options,
      background: true,
    });
    return projectSettings(document, options);
  });
}
export function updateModelEntry(
  id: string,
  input: UiSettingsModelPatch,
  options: ModelSettingsOptions = {},
): Promise<UiSettingsModels> {
  return coordinateModelConfig(options.modelJsonPath, async () => {
    const patch = ModelEntryPatchSchema.parse(input);
    const document = await readModelDocument(options);
    const entry = requireEntry(document, id);
    const connectionValues: Record<string, unknown> = patch;
    const connectionChanged = [
      "provider",
      "model",
      "baseUrl",
      "interfaceProvider",
      "apiKeyEnv",
      "apiKey",
      "promptCache",
    ].some((key) => connectionValues[key] !== undefined);
    const previousEntry = JSON.stringify(entry);
    const previousRoute = modelProfileRouteKey(entry, entry.provider);
    const secret = await patchEntry(document, entry, patch, options);
    if (connectionChanged) clearAutomaticCapabilities(entry);
    if (previousRoute !== modelProfileRouteKey(entry, entry.provider)) {
      delete entry.detectedContextWindowTokens;
      delete entry.detectedMaxOutputTokens;
      delete entry.detectedRouteKey;
      if (patch.conversationUpdates === undefined)
        delete entry.conversationUpdates;
    }
    if (patch.reasoning === undefined)
      clearIncompatibleReasoningPreference(entry, options.modelJsonPath);
    validateEntryReasoning(entry);
    selectFirstCompleteEntry(document, entry);
    await persistDocument(document, options, secret);
    if (connectionChanged) bumpGeneration(id, options);
    // Budget/label edits keep their value and must not replace a running task,
    // such as the active probe started when this entry was selected.
    if (patch.reasoning !== undefined)
      clearModelReasoningNotice(id, options.modelJsonPath);
    const discovery = modelEntryDiscoveryState(
      id,
      options,
      modelProfileRouteKey(entry, entry.provider),
    );
    const inFlight =
      discovery?.context.status === "detecting" ||
      discovery?.reasoning.status === "detecting";
    const unknownContext = !modelEntryNumericView(entry, options.modelJsonPath)
      .detectedContextWindowTokens;
    const unknownReasoning = !capabilitiesFor(entryReasoningOptions(entry))
      .capability;
    if (
      configurationComplete(entry) &&
      (connectionChanged ||
        (Object.keys(patch).some((key) => key !== "conversationUpdates") &&
          previousEntry !== JSON.stringify(entry) &&
          !inFlight &&
          (unknownContext || unknownReasoning)))
    )
      await startModelEntryDiscovery(id, {
        ...options,
        background: true,
      });
    return projectSettings(document, options);
  });
}
export function selectModelEntry(
  id: string,
  options: ModelSettingsOptions = {},
): Promise<UiSettingsModels> {
  return coordinateModelConfig(options.modelJsonPath, async () => {
    const document = await readModelDocument(options);
    const entry = requireEntry(document, id);
    if (!configurationComplete(entry))
      throw new ModelSettingsError("MODEL_CONFIG_INCOMPLETE");
    document.activeProfileId = id;
    await persistDocument(document, options);
    await startModelEntryDiscovery(id, {
      ...options,
      background: true,
    });
    return projectSettings(document, options);
  });
}

export function selectSubagentModel(
  id: string | null,
  reasoning: ReasoningConfig | undefined,
  options: ModelSettingsOptions = {},
): Promise<UiSettingsModels> {
  return coordinateModelConfig(options.modelJsonPath, async () => {
    const document = await readModelDocument(options);
    if (id === null) {
      if (document.subagentModel) {
        delete document.subagentModel;
        await persistDocument(document, options);
      }
      return projectSettings(document, options);
    }
    const entry = requireEntry(document, id);
    if (!configurationComplete(entry))
      throw new ModelSettingsError("MODEL_CONFIG_INCOMPLETE");
    try {
      validateReasoningConfig(reasoning);
      if (reasoning?.enabled !== undefined || reasoning?.effort !== undefined) {
        resolveSubagentReasoning(entryReasoningOptions(entry), reasoning);
      } else {
        reasoning = undefined;
      }
    } catch (error) {
      if (!(error instanceof ConfigError) || error.code !== "INVALID_FIELD")
        throw error;
      throw Object.assign(new Error(error.message, { cause: error }), {
        code: "VALIDATION_FAILED",
        issues: [
          {
            code: "custom",
            path:
              reasoning?.effort === undefined
                ? ["reasoning"]
                : ["reasoning", "effort"],
          },
        ],
      });
    }
    document.subagentModel = { entryId: id, ...(reasoning && { reasoning }) };
    await persistDocument(document, options);
    await startModelEntryDiscovery(id, { ...options, background: true });
    return projectSettings(document, options);
  });
}
/** Refresh one saved entry without changing the active selection. */
export async function probeModelEntry(
  id: string,
  options: ModelSettingsOptions = {},
): Promise<UiReasoningCapabilityView> {
  await coordinateModelConfig(options.modelJsonPath, async () => {
    const entry = requireEntry(await readModelDocument(options), id);
    if (!configurationComplete(entry))
      throw new ModelSettingsError("MODEL_CONFIG_INCOMPLETE");
  });
  await startModelEntryDiscovery(id, {
    ...options,
    forceActiveProbe: true,
  });
  const result = await readModelSettings(options);
  const entry = result.models.find((model) => model.id === id);
  if (!entry) throw new ModelSettingsError("MODEL_NOT_FOUND");
  return entry.reasoning;
}

async function deleteEntries(
  predicate: (entry: ModelEntry) => boolean,
  options: ModelSettingsOptions,
): Promise<UiSettingsModels> {
  return coordinateModelConfig(options.modelJsonPath, async () => {
    const document = await readModelDocument(options);
    const removed = document.models.filter(predicate);
    if (!removed.length) throw new ModelSettingsError("MODEL_NOT_FOUND");
    const activeRemoved = removed.some(
      (entry) => entry.id === document.activeProfileId,
    );
    if (activeRemoved) {
      const index = document.models.findIndex(
        (entry) => entry.id === document.activeProfileId,
      );
      const ordered = [
        ...document.models.slice(index + 1),
        ...document.models.slice(0, index),
      ];
      document.activeProfileId = ordered.find(
        (entry) => !predicate(entry) && configurationComplete(entry),
      )?.id;
    }
    if (removed.some((entry) => entry.id === document.subagentModel?.entryId))
      delete document.subagentModel;
    document.models = document.models.filter((entry) => !predicate(entry));
    await persistDocument(document, options);
    for (const entry of removed) bumpGeneration(entry.id, options);
    return projectSettings(document, options);
  });
}
export function deleteModelEntry(
  id: string,
  options: ModelSettingsOptions = {},
): Promise<UiSettingsModels> {
  return deleteEntries((entry) => entry.id === id, options);
}
export function deleteModelProvider(
  provider: string,
  options: ModelSettingsOptions = {},
): Promise<UiSettingsModels> {
  return deleteEntries((entry) => entry.provider === provider, options);
}

export async function setActiveLLMConfig(
  input: SetActiveLLMConfigInput,
): Promise<SetActiveLLMConfigResult> {
  return coordinateModelConfig(input.modelJsonPath, async () => {
    validateReasoningConfig(input.reasoning);
    const document = await readModelDocument(input);
    let entry = document.models.find(
      (e) =>
        e.provider === input.provider &&
        e.model === input.model &&
        e.baseUrl !== undefined &&
        normalizedEndpoint(e.baseUrl) === normalizedEndpoint(input.baseUrl),
    );
    if (!entry) {
      entry = {
        id: `profile-${randomUUID()}`,
        provider: input.provider,
        model: input.model,
      };
      document.models.push(entry);
    }
    const patch: UiSettingsModelPatch = {
      provider: input.provider,
      model: input.model,
      baseUrl: input.baseUrl,
      interfaceProvider: input.interfaceProvider ?? DEFAULT_INTERFACE_PROVIDER,
      ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
      ...(input.apiKeyEnv === undefined ? {} : { apiKeyEnv: input.apiKeyEnv }),
      ...(input.promptCache === undefined
        ? {}
        : { promptCache: input.promptCache }),
      ...(input.conversationUpdates === undefined
        ? {}
        : { conversationUpdates: input.conversationUpdates }),
      ...(input.contextWindowTokens === undefined
        ? {}
        : { contextWindowTokens: input.contextWindowTokens }),
      ...(input.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: input.maxOutputTokens }),
    };
    ModelEntryPatchSchema.parse(patch);
    const previousRoute = modelProfileRouteKey(entry, entry.provider);
    const previous = JSON.stringify([
      entry.provider,
      entry.model,
      entry.baseUrl,
      entry.interfaceProvider,
      entry.apiKeyEnv,
      entry.promptCache,
    ]);
    const secret = await patchEntry(document, entry, patch, input);
    delete entry.needsConfiguration;
    const changed =
      previous !==
        JSON.stringify([
          entry.provider,
          entry.model,
          entry.baseUrl,
          entry.interfaceProvider,
          entry.apiKeyEnv,
          entry.promptCache,
        ]) || input.apiKey !== undefined;
    if (changed) clearAutomaticCapabilities(entry);
    if (previousRoute !== modelProfileRouteKey(entry, entry.provider)) {
      delete entry.detectedContextWindowTokens;
      delete entry.detectedMaxOutputTokens;
      delete entry.detectedRouteKey;
      if (patch.conversationUpdates === undefined)
        delete entry.conversationUpdates;
    }
    document.activeProfileId = entry.id;
    const output =
      input.maxOutputTokens !== undefined
        ? input.maxOutputTokens
        : input.maxTokens;
    if (output === null) delete entry.maxOutputTokens;
    else if (output !== undefined) entry.maxOutputTokens = output;
    if (input.clearTemperature) delete entry.temperature;
    else if (input.temperature !== undefined)
      entry.temperature = input.temperature;
    if (input.clearReasoning) delete entry.reasoning;
    else if (input.reasoning !== undefined)
      entry.reasoning = { ...entry.reasoning, ...input.reasoning };
    if (!configurationComplete(entry))
      throw new ModelSettingsError("MODEL_CONFIG_INCOMPLETE");
    if (input.reasoning === undefined)
      clearIncompatibleReasoningPreference(entry, input.modelJsonPath);
    else if (
      input.reasoning.enabled === true &&
      input.reasoning.effort === undefined &&
      entry.reasoning?.effort !== undefined &&
      !compatibleReasoningPreference(
        entry.reasoning,
        capabilitiesFor(entryReasoningOptions(entry)).capability,
      )
    )
      entry.reasoning = { enabled: true };
    validateEntryReasoning(entry);
    await persistDocument(document, input, secret);
    if (changed) bumpGeneration(entry.id, input);
    if (input.reasoning !== undefined || input.clearReasoning)
      clearModelReasoningNotice(entry.id, input.modelJsonPath);
    return {
      profileId: entry.id,
      provider: entry.provider,
      model: entry.model,
      baseUrl: entry.baseUrl,
      interfaceProvider: entry.interfaceProvider,
      promptCache: entry.promptCache ?? "auto",
      ...(entry.apiKeyEnv === undefined ? {} : { apiKeyEnv: entry.apiKeyEnv }),
      modelJsonPath: input.modelJsonPath ?? getModelJsonPath(),
      ...(input.envPath === undefined && !secret
        ? {}
        : { envPath: input.envPath ?? getGlobalEnvPath() }),
    };
  });
}

/** Conditional metadata writeback; never selects/recreates the target or changes other entries. */
export function writeModelEntryMetadata(
  id: string,
  expected: {
    generation: number;
    routeKey: string;
    signal?: AbortSignal;
  },
  metadata: {
    contextWindowTokens?: number;
    /** A matched row without a valid output limit clears it; omission preserves it. */
    maxOutputTokens?: number | null;
    mediaCapabilities?: ModelEntry["mediaCapabilities"];
    reasoningCapabilities?: ReasoningCapabilities;
    reasoningCapabilitySource?: "model-metadata" | "active-probe";
  },
  options: ModelSettingsOptions & {
    readonly preserveUserReasoning?: boolean;
  } = {},
): Promise<boolean> {
  return coordinateModelConfig(options.modelJsonPath, async () => {
    // A replacement refresh can cancel this task while its write awaits the lock.
    if (expected.signal?.aborted) return false;
    const document = await readModelDocument(options);
    const original = document.models.find((e) => e.id === id);
    if (
      expected.signal?.aborted ||
      !original ||
      !configurationComplete(original) ||
      modelEntryGeneration(id, options) !== expected.generation ||
      modelProfileRouteKey(original, original.provider) !== expected.routeKey
    )
      return false;
    const entry = structuredClone(original);
    if (entry.detectedRouteKey !== expected.routeKey) {
      // The marker also certifies reasoning/media evidence. A token-only update
      // must not certify capabilities from a route edited outside the writer.
      if (
        options.preserveUserReasoning &&
        ((entry.reasoningCapabilities !== undefined &&
          (entry.reasoningCapabilitySource === "model-metadata" ||
            entry.reasoningCapabilitySource === "active-probe")) ||
          Object.values(
            entry.mediaCapabilities ?? UNKNOWN_MEDIA_CAPABILITIES,
          ).some((value) => value !== "unknown"))
      )
        return false;
      delete entry.detectedContextWindowTokens;
      delete entry.detectedMaxOutputTokens;
      if (!options.preserveUserReasoning) clearAutomaticCapabilities(entry);
    }
    if (metadata.contextWindowTokens !== undefined)
      entry.detectedContextWindowTokens = metadata.contextWindowTokens;
    if (metadata.maxOutputTokens === null) delete entry.detectedMaxOutputTokens;
    else if (metadata.maxOutputTokens !== undefined)
      entry.detectedMaxOutputTokens = metadata.maxOutputTokens;
    if (metadata.mediaCapabilities)
      entry.mediaCapabilities = metadata.mediaCapabilities;
    entry.detectedRouteKey = expected.routeKey;
    if (
      metadata.reasoningCapabilities &&
      (!entry.reasoningCapabilities || entry.reasoningCapabilitySource)
    ) {
      entry.reasoningCapabilities = metadata.reasoningCapabilities;
      entry.reasoningCapabilitySource =
        metadata.reasoningCapabilitySource ?? "model-metadata";
    }
    if (!options.preserveUserReasoning)
      clearIncompatibleReasoningPreference(entry, options.modelJsonPath);
    // Discovery can reveal a supported effort whose budget exceeds this entry's
    // output ceiling. Keep the capability evidence, but discard that stale default.
    try {
      validateEntryReasoning(entry);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      if (options.preserveUserReasoning) return false;
      delete entry.reasoning;
    }
    if (isDeepStrictEqual(original, entry)) return false;
    document.models[document.models.indexOf(original)] = entry;
    await persistDocument(
      document,
      options,
      undefined,
      options.preserveUserReasoning ? expected.signal : undefined,
    );
    return true;
  });
}

function selectFirstCompleteEntry(
  document: ModelDocument,
  entry: ModelEntry,
): void {
  if (
    !document.models.some((model) => model.id === document.activeProfileId) &&
    configurationComplete(entry)
  )
    document.activeProfileId = entry.id;
}

function validateEntryReasoning(entry: ModelEntry): void {
  validateReasoningConfig(entry.reasoning);
  if (!entry.reasoning || !configurationComplete(entry)) return;
  const config = entryReasoningOptions(entry);
  if (hasUnsupportedAnthropicEffortPreference(config))
    throw new ConfigError(
      "Anthropic minimal effort is unsupported",
      "INVALID_FIELD",
    );
  if (capabilitiesFor(config).capability) resolveRequestReasoning(config);
}

async function backupLegacyModelDocument(
  modelJsonPath: string,
  original: string | undefined,
): Promise<void> {
  if (original === undefined) return;
  const raw = JSON.parse(original) as Record<string, unknown>;
  if (Object.hasOwn(raw, "schemaVersion")) return;
  const directory = join(
    dirname(modelJsonPath),
    "backups",
    `model-json-${new Date().toISOString().replaceAll(":", "-")}`,
  );
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.writeFile(join(directory, "model.json"), original, {
    flag: "wx",
    mode: 0o600,
  });
}

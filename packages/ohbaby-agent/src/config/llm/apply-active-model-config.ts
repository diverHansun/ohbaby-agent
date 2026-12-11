import {
  cancelSilentModelMetadataRefresh,
  markModelEntryMetadataChecked,
} from "./metadata-refresh.js";
import {
  readModelDocument,
  loadProjectedModelJson,
  configurationComplete,
  hasCurrentDetection,
  entryReasoningOptions,
  resolveEntryTokenLimits,
} from "./model-document.js";
import {
  modelEntryGeneration,
  writeModelEntryMetadata,
  type ModelSettingsOptions,
} from "./writer.js";
import { capabilitiesFor, rawCapabilitiesFor } from "ohbaby-llm";
import { reasoningCapabilityView } from "../../services/llm-model/reasoning-view.js";
import type { UiReasoningCapabilityView } from "ohbaby-sdk";
import { modelProfileRouteKey, normalizedEndpoint } from "ohbaby-llm";
import {
  coordinateModelConfig,
  outsideModelConfigCoordination,
} from "./config-coordination.js";
import { getModelJsonPath } from "./loaders.js";
import { resolve } from "node:path";
import { runtimeEnvValue } from "../../utils/managed-runtime-env.js";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
} from "../../services/llm-model/modelProfiles.js";
import { getGlobalEnvPath } from "../../utils/project-env.js";
import type { InterfaceProviderKind, ReasoningConfig } from "ohbaby-llm";
import { ConfigError } from "ohbaby-llm";
import { validateReasoningConfig } from "ohbaby-llm";
import {
  probeContextWindow,
  type ContextWindowSource,
  type ProbeContextWindowResult,
} from "./context-window-probe.js";
import { probeReasoningCapabilities } from "./reasoning-active-probe.js";
import { loadEnvFile } from "./loaders.js";
import { reloadLLMConfig, setActiveLLMConfig } from "./index.js";
import {
  firstNonEmptyApiKey,
  nonEmptyApiKey,
  OPTIONAL_API_KEY_PLACEHOLDER,
} from "./api-key.js";

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const INTERFACE_PROVIDER_KINDS = new Set<InterfaceProviderKind>([
  "openai-compatible",
  "openai-responses",
  "anthropic",
]);

interface ResolvedApiKey {
  readonly value: string;
  readonly warning?: string;
}

export interface ApplyActiveModelConfigInput {
  readonly reasoning?: ReasoningConfig;
  readonly onDiscovery?: () => void | Promise<void>;
  readonly provider?: string;
  readonly baseUrl: string;
  readonly interfaceProvider: InterfaceProviderKind;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly contextWindowTokens?: number | null;
  readonly maxOutputTokens?: number | null;
  readonly projectRoot: string;
  readonly modelJsonPath?: string;
  readonly envPath?: string;
}

export interface ApplyActiveModelConfigResult {
  readonly provider: string;
  readonly baseUrl: string;
  readonly interfaceProvider: InterfaceProviderKind;
  readonly apiKeyEnv?: string;
  readonly model: string;
  readonly contextWindowTokens: number;
  readonly contextWindowSource: ContextWindowSource;
  readonly maxOutputTokens?: number;
  readonly modelJsonPath: string;
  readonly envPath: string;
  readonly saved: true;
  readonly warning?: string;
}

export interface ProbeActiveModelContextWindowInput {
  readonly modelJsonPath?: string;
  readonly projectRoot?: string;
  readonly onDiscovery?: () => void | Promise<void>;
  readonly provider?: string;
  readonly baseUrl: string;
  readonly interfaceProvider: InterfaceProviderKind;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly envPath?: string;
}

export interface ProbeActiveModelContextWindowResult {
  readonly reasoning?: UiReasoningCapabilityView;
  readonly contextWindowTokens: number;
  readonly contextWindowSource: ContextWindowSource;
  readonly maxOutputTokens?: number;
  readonly warning?: string;
}

export async function probeActiveModelContextWindow(
  input: ProbeActiveModelContextWindowInput,
): Promise<ProbeActiveModelContextWindowResult> {
  const model = requireNonEmpty(input.model, "Model name required");
  const baseUrl = validateBaseUrl(input.baseUrl);
  const apiKeyEnv = validateOptionalApiKeyEnv(input.apiKeyEnv);
  const interfaceProvider = validateInterfaceProvider(input.interfaceProvider);
  const contextWindowTokens = validateOptionalPositiveInteger(
    input.contextWindowTokens,
    "Context window must be a positive integer",
  );
  validateOptionalPositiveInteger(
    input.maxOutputTokens,
    "Max output tokens must be a positive integer",
  );
  const envPath = input.envPath ?? getGlobalEnvPath();

  const apiKey = await resolveApiKey({
    apiKey: input.apiKey,
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    envPath,
  });
  if (apiKey.warning)
    return {
      ...resolveContextWindow({ userContextWindowTokens: contextWindowTokens }),
      warning: "Configured API key was not found; model detection was skipped.",
      reasoning: {
        status: "unknown",
        efforts: [],
        reason: "missing-credential",
      },
    };
  let current;
  try {
    const raw = await loadProjectedModelJson({
      modelJsonPath: input.modelJsonPath,
    });
    current = raw;
  } catch {
    /* A draft can be probed before any model is saved. */
  }
  const currentKey = current
    ? await resolveApiKey({ apiKeyEnv: current.apiConfig.apiKeyEnv, envPath })
    : undefined;
  const matches =
    // eslint-disable-next-line @typescript-eslint/prefer-optional-chain -- Explicit guard preserves narrowing across all route fields.
    current !== undefined &&
    (input.provider ?? current.provider) === current.provider &&
    current.defaultModel === model &&
    normalizedEndpoint(current.apiConfig.baseUrl) ===
      normalizedEndpoint(baseUrl) &&
    (current.apiConfig.interfaceProvider ?? "openai-compatible") ===
      interfaceProvider &&
    currentKey?.value === apiKey.value;
  const currentId = current?.models?.at(0)?.id;
  const probe =
    matches && current && currentId
      ? await startModelEntryDiscovery(currentId, {
          modelJsonPath: input.modelJsonPath,
          envPath,
          onDiscovery: input.onDiscovery,
          forceActiveProbe: true,
        })
      : await probeContextWindow({
          apiKey: apiKey.value,
          baseUrl,
          interfaceProvider,
          model,
        });
  const hasExplicitProfile =
    matches &&
    current &&
    capabilitiesFor({
      provider: current.provider,
      model,
      baseUrl,
      interfaceProvider,
      maxTokens: current.llmParams.maxTokens,
      modelProfiles: current.models,
    }).source === "local-model-profile";
  const reasoning = reasoningCapabilityView(
    {
      provider: input.provider ?? current?.provider ?? "custom",
      baseUrl,
      model,
      interfaceProvider,
      maxTokens:
        input.maxOutputTokens ??
        current?.llmParams.maxTokens ??
        DEFAULT_MAX_OUTPUT_TOKENS,
      modelProfiles: hasExplicitProfile
        ? current?.models
        : probe.reasoningCapabilities
          ? [
              {
                model,
                contextWindowTokens:
                  probe.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
                reasoningCapabilities: probe.reasoningCapabilities,
                reasoningCapabilitySource: "model-metadata",
              },
            ]
          : matches && current
            ? current.models
            : undefined,
    },
    {
      status: probe.reasoningReason
        ? "unknown"
        : probe.reasoningCapabilities
          ? "identified"
          : "unknown",
      reason: probe.reasoningReason,
    },
  );

  return {
    ...withWarning(
      resolveContextWindow({
        detectedContextWindowTokens: probe.contextWindowTokens,
        probeWarning: probe.warning,
        userContextWindowTokens: contextWindowTokens,
      }),
      apiKey.warning,
    ),
    ...(probe.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: probe.maxOutputTokens }),
    reasoning,
  };
}

function withWarning<T extends { readonly warning?: string }>(
  result: T,
  warning: string | undefined,
): T {
  const combinedWarning = combineWarnings(warning, result.warning);
  return combinedWarning === undefined
    ? result
    : { ...result, warning: combinedWarning };
}

function combineWarnings(
  ...warnings: readonly (string | undefined)[]
): string | undefined {
  const parts = warnings.filter(
    (warning): warning is string => warning !== undefined && warning !== "",
  );
  return parts.length === 0 ? undefined : parts.join(" ");
}

function missingApiKeyEnvWarning(apiKeyEnv: string): string {
  return `API key env ${apiKeyEnv} is configured but no value was found; using a placeholder so the upstream endpoint can decide whether authentication is required.`;
}

export async function applyActiveModelConfig(
  input: ApplyActiveModelConfigInput,
): Promise<ApplyActiveModelConfigResult> {
  validateReasoningConfig(input.reasoning);
  const provider = requireNonEmpty(input.provider, "Provider required");
  const model = requireNonEmpty(input.model, "Model name required");
  const baseUrl = validateBaseUrl(input.baseUrl);
  const apiKeyEnv = validateOptionalApiKeyEnv(input.apiKeyEnv);
  const interfaceProvider = validateInterfaceProvider(input.interfaceProvider);
  const contextWindowTokens =
    input.contextWindowTokens === null
      ? null
      : validateOptionalPositiveInteger(
          input.contextWindowTokens,
          "Context window must be a positive integer",
        );
  const maxOutputTokens =
    input.maxOutputTokens === null
      ? null
      : validateOptionalPositiveInteger(
          input.maxOutputTokens,
          "Max output tokens must be a positive integer",
        );
  const envPath = input.envPath ?? getGlobalEnvPath();
  const writeResult = await setActiveLLMConfig({
    provider,
    model,
    baseUrl,
    interfaceProvider,
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    clearTemperature: true,
    ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
    modelJsonPath: input.modelJsonPath,
    envPath,
  });
  const entry = await coordinateModelConfig(
    writeResult.modelJsonPath,
    async () => {
      const document = await readModelDocument({
        modelJsonPath: writeResult.modelJsonPath,
      });
      const entry = document.models.find((e) => e.id === writeResult.profileId);
      if (!entry)
        throw new ConfigError("Saved model was removed", "FILE_NOT_FOUND");
      const discoveryOptions = {
        modelJsonPath: writeResult.modelJsonPath,
        envPath,
        onDiscovery: input.onDiscovery,
      };
      const discovery = modelEntryDiscoveryState(
        entry.id,
        discoveryOptions,
        modelProfileRouteKey(entry, entry.provider),
      );
      const inFlight =
        discovery?.context.status === "detecting" ||
        discovery?.reasoning.status === "detecting";
      // Check and claim under the same lock so concurrent Connect saves cannot
      // both replace a task. Connection changes already invalidate its generation.
      if (!inFlight)
        await startModelEntryDiscovery(entry.id, {
          ...discoveryOptions,
          background: true,
        });
      return entry;
    },
  );
  const limits = resolveEntryTokenLimits(entry);
  let warning: string | undefined;
  try {
    await reloadLLMConfig({
      envPath,
      modelJsonPath: writeResult.modelJsonPath,
      projectDirectory: input.projectRoot,
    });
  } catch {
    warning =
      "Configuration saved, but reload failed; it is temporarily unavailable for new runs.";
  }
  return {
    provider,
    model,
    baseUrl,
    interfaceProvider,
    ...(writeResult.apiKeyEnv === undefined
      ? {}
      : { apiKeyEnv: writeResult.apiKeyEnv }),
    contextWindowTokens: limits.effectiveContextWindowTokens,
    contextWindowSource:
      entry.contextWindowTokens !== undefined
        ? "user"
        : hasCurrentDetection(entry) &&
            entry.detectedContextWindowTokens !== undefined
          ? "detected"
          : "default",
    ...(entry.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: entry.maxOutputTokens }),
    modelJsonPath: writeResult.modelJsonPath,
    envPath,
    saved: true,
    ...(warning ? { warning } : {}),
  };
}

function resolveContextWindow(input: {
  readonly detectedContextWindowTokens?: number;
  readonly probeWarning?: string;
  readonly userContextWindowTokens?: number;
}): {
  readonly contextWindowTokens: number;
  readonly contextWindowSource: ContextWindowSource;
  readonly warning?: string;
} {
  if (input.userContextWindowTokens !== undefined)
    return {
      contextWindowSource: "user",
      contextWindowTokens: input.userContextWindowTokens,
      ...(input.probeWarning ? { warning: input.probeWarning } : {}),
    };
  if (input.detectedContextWindowTokens !== undefined)
    return {
      contextWindowSource: "detected",
      contextWindowTokens: input.detectedContextWindowTokens,
    };
  return {
    contextWindowSource: "default",
    contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
    ...(input.probeWarning === undefined
      ? {}
      : { warning: input.probeWarning }),
  };
}

function requireNonEmpty(value: string | undefined, message: string): string {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") {
    throw new ConfigError(message, "INVALID_FIELD");
  }
  return trimmed;
}

function validateBaseUrl(value: string): string {
  const trimmed = requireNonEmpty(value, "Invalid base URL");
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("unsupported protocol");
    }
  } catch {
    throw new ConfigError("Invalid base URL", "INVALID_FIELD", {
      baseUrl: value,
    });
  }
  return normalizedEndpoint(trimmed);
}

function validateApiKeyEnv(value: string): string {
  const trimmed = requireNonEmpty(value, "Invalid API key env");
  if (!ENV_VAR_NAME_PATTERN.test(trimmed)) {
    throw new ConfigError("Invalid API key env", "INVALID_FIELD", {
      apiKeyEnv: value,
    });
  }
  return trimmed;
}

function validateOptionalApiKeyEnv(
  value: string | undefined,
): string | undefined {
  if (value === undefined || value.trim() === "") {
    return undefined;
  }
  return validateApiKeyEnv(value);
}

function validateInterfaceProvider(
  value: InterfaceProviderKind,
): InterfaceProviderKind {
  if (!INTERFACE_PROVIDER_KINDS.has(value)) {
    throw new ConfigError("Invalid interface provider", "INVALID_FIELD", {
      interfaceProvider: value,
    });
  }
  return value;
}

function validateOptionalPositiveInteger(
  value: number | undefined,
  message: string,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(message, "INVALID_MAX_TOKENS", { value });
  }
  return value;
}

export async function resolveApiKey(input: {
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
  readonly envPath: string;
}): Promise<ResolvedApiKey> {
  const explicitApiKey = nonEmptyApiKey(input.apiKey);
  if (explicitApiKey !== undefined) {
    return { value: explicitApiKey };
  }
  if (input.apiKeyEnv === undefined) {
    return { value: OPTIONAL_API_KEY_PLACEHOLDER };
  }
  const envFile: Partial<Record<string, string>> = await loadEnvFile(
    input.envPath,
  );
  const existing = firstNonEmptyApiKey(
    runtimeEnvValue(input.apiKeyEnv, process.env),
    envFile[input.apiKeyEnv],
  );
  if (existing === undefined) {
    return {
      value: OPTIONAL_API_KEY_PLACEHOLDER,
      warning: missingApiKeyEnvWarning(input.apiKeyEnv),
    };
  }
  return { value: existing };
}

interface DiscoveryState {
  status: "detecting" | "identified" | "unknown";
  reason?: string;
}
interface ActiveDiscovery {
  readonly controller: AbortController;
  readonly generation: number;
  readonly routeKey: string;
  context: DiscoveryState;
  reasoning: DiscoveryState;
}
const activeDiscoveries = new Map<string, ActiveDiscovery>();
function discoveryKey(id: string, options: ModelSettingsOptions): string {
  return `${resolve(options.modelJsonPath ?? getModelJsonPath())}\0${id}`;
}
export function modelEntryDiscoveryState(
  id: string,
  options: ModelSettingsOptions = {},
  routeKey?: string,
): { context: DiscoveryState; reasoning: DiscoveryState } | undefined {
  const state = activeDiscoveries.get(discoveryKey(id, options));
  if (
    state?.generation !== modelEntryGeneration(id, options) ||
    (routeKey !== undefined && state.routeKey !== routeKey)
  )
    return undefined;
  return { context: { ...state.context }, reasoning: { ...state.reasoning } };
}
export function isModelEntryDetecting(
  id: string,
  options: ModelSettingsOptions,
  routeKey: string,
): boolean {
  const state = modelEntryDiscoveryState(id, options, routeKey);
  return (
    state?.context.status === "detecting" ||
    state?.reasoning.status === "detecting"
  );
}

export function clearModelEntryContextDiscoveryReason(
  id: string,
  options: ModelSettingsOptions,
  expected: { generation: number; routeKey: string },
): boolean {
  const state = activeDiscoveries.get(discoveryKey(id, options));
  if (
    state?.generation === expected.generation &&
    state.routeKey === expected.routeKey &&
    state.context.status !== "detecting" &&
    state.reasoning.status !== "detecting" &&
    state.context.reason !== undefined
  ) {
    state.context = { status: "identified" };
    return true;
  }
  return false;
}

export async function currentDiscoveryState(
  modelPath?: string,
  _envPath?: string,
  entryId?: string,
): Promise<DiscoveryState | undefined> {
  const document = await readModelDocument({ modelJsonPath: modelPath });
  const entry = document.models.find(
    (e) => e.id === (entryId ?? document.activeProfileId),
  );
  return entry
    ? modelEntryDiscoveryState(
        entry.id,
        { modelJsonPath: modelPath },
        modelProfileRouteKey(entry, entry.provider),
      )?.reasoning
    : undefined;
}
/** Save and explicit refresh share one cancelable task; network never owns publication lock. */
export async function startModelEntryDiscovery(
  id: string,
  options: ModelSettingsOptions & {
    forceActiveProbe?: boolean;
    background?: boolean;
  } = {},
): Promise<ProbeContextWindowResult> {
  const snapshot = await coordinateModelConfig(
    options.modelJsonPath,
    async () => {
      const document = await readModelDocument(options);
      const entry = document.models.find((e) => e.id === id);
      if (!entry || !configurationComplete(entry)) return undefined;
      const credential = await resolveApiKey({
        apiKeyEnv: entry.apiKeyEnv,
        envPath: options.envPath ?? getGlobalEnvPath(),
      });
      cancelSilentModelMetadataRefresh(id, options);
      const key = discoveryKey(id, options);
      activeDiscoveries.get(key)?.controller.abort();
      const state: ActiveDiscovery = {
        controller: new AbortController(),
        generation: modelEntryGeneration(id, options),
        routeKey: modelProfileRouteKey(entry, entry.provider),
        context: { status: "detecting" },
        reasoning: { status: "detecting" },
      };
      activeDiscoveries.set(key, state);
      return { entry, key, state, credential };
    },
  ).catch(() => null);
  if (snapshot === null) return { reasoningReason: "network-error" };
  if (!snapshot) return {};
  const { entry, key, state, credential } = snapshot;
  const current = (): boolean =>
    activeDiscoveries.get(key) === state &&
    !state.controller.signal.aborted &&
    modelEntryGeneration(id, options) === state.generation;
  const markPhaseOneChecked = (): Promise<void> =>
    coordinateModelConfig(options.modelJsonPath, () => {
      if (current())
        markModelEntryMetadataChecked(
          id,
          {
            generation: state.generation,
            routeKey: state.routeKey,
          },
          options,
        );
      return Promise.resolve();
    });
  const notify = async (): Promise<void> => {
    if (current()) {
      try {
        await options.onDiscovery?.();
      } catch {
        /* Subscriber failure cannot strand discovery. */
      }
    }
  };
  const previousContext = hasCurrentDetection(entry)
    ? entry.detectedContextWindowTokens
    : undefined;
  const previousReasoning = capabilitiesFor(entryReasoningOptions(entry));
  const finish = (hasValue: boolean, reason?: string): DiscoveryState => ({
    status: hasValue ? "identified" : "unknown",
    ...(reason ? { reason } : {}),
  });
  const execution = outsideModelConfigCoordination(
    async (): Promise<ProbeContextWindowResult> => {
      await notify();
      if (credential.warning) {
        await markPhaseOneChecked();
        state.context = finish(
          previousContext !== undefined,
          "missing-credential",
        );
        state.reasoning = finish(
          !!previousReasoning.capability,
          "missing-credential",
        );
        await notify();
        return { reasoningReason: "authentication" };
      }
      const input = {
        provider: entry.provider,
        model: entry.model,
        baseUrl: entry.baseUrl,
        interfaceProvider: entry.interfaceProvider,
        apiKey: credential.value,
        signal: state.controller.signal,
      };
      try {
        const metadata = await probeContextWindow({
          ...input,
          previousReasoning: previousReasoning.capability,
        });
        if (!current()) return { reasoningReason: "cancelled" };
        const write = async (
          data: Parameters<typeof writeModelEntryMetadata>[2],
        ): Promise<boolean> =>
          writeModelEntryMetadata(
            id,
            {
              generation: state.generation,
              routeKey: state.routeKey,
              signal: state.controller.signal,
            },
            data,
            options,
          );
        if (metadata.matchedModel)
          await write({
            contextWindowTokens: metadata.contextWindowTokens,
            maxOutputTokens: metadata.maxOutputTokens ?? null,
            mediaCapabilities: metadata.mediaCapabilities,
          });
        if (!current()) return { reasoningReason: "cancelled" };
        await markPhaseOneChecked();
        if (!current()) return { reasoningReason: "cancelled" };
        state.context = finish(
          metadata.contextWindowTokens !== undefined ||
            previousContext !== undefined,
          metadata.contextWindowTokens === undefined
            ? (metadata.reasoningReason ?? "missing-fields")
            : undefined,
        );
        await notify();
        const selected = rawCapabilitiesFor(entryReasoningOptions(entry));
        const manualOrBuiltin =
          selected.capability &&
          selected.source !== "model-metadata" &&
          selected.source !== "active-probe";
        const effectiveEvidence = (
          evidence: typeof metadata.reasoningCapabilities,
        ): typeof metadata.reasoningCapabilities =>
          evidence &&
          capabilitiesFor(
            entryReasoningOptions({
              ...entry,
              reasoningCapabilities: evidence,
              reasoningCapabilitySource: "model-metadata",
              detectedRouteKey: state.routeKey,
            }),
          ).capability;
        const cached = options.forceActiveProbe
          ? undefined
          : previousReasoning.capability;
        let fresh = manualOrBuiltin
          ? undefined
          : metadata.reasoningCapabilities;
        let source: "model-metadata" | "active-probe" = "model-metadata";
        let reason: ProbeContextWindowResult["reasoningReason"] =
          metadata.reasoningReason;
        const blocked =
          reason === "authentication" ||
          reason === "rate-limit" ||
          reason === "cancelled";
        if (
          !manualOrBuiltin &&
          !effectiveEvidence(fresh) &&
          !cached &&
          !blocked
        ) {
          const active = await probeReasoningCapabilities(input);
          if (active.reasoningCapabilities) {
            fresh = active.reasoningCapabilities;
            source = "active-probe";
          }
          reason = active.reasoningReason;
        }
        if (!current()) return { reasoningReason: "cancelled" };
        const usableFresh = effectiveEvidence(fresh);
        if (fresh && (usableFresh || !previousReasoning.capability))
          await write({
            reasoningCapabilities: fresh,
            reasoningCapabilitySource: source,
          });
        if (!current()) return { reasoningReason: "cancelled" };
        // Re-read the written evidence: protocol filtering may make a raw capability unknown.
        const latest = (await readModelDocument(options)).models.find(
          (e) => e.id === id,
        );
        const capability = latest
          ? capabilitiesFor(entryReasoningOptions(latest)).capability
          : undefined;
        const failedReason =
          usableFresh ||
          manualOrBuiltin ||
          (cached && !options.forceActiveProbe)
            ? undefined
            : (reason ?? "missing-fields");
        state.reasoning = finish(!!capability, failedReason);
        await notify();
        return {
          ...metadata,
          reasoningCapabilities: capability,
          reasoningReason: failedReason,
        };
      } catch {
        if (current()) {
          if (state.context.status === "detecting") {
            await markPhaseOneChecked();
            state.context = finish(
              previousContext !== undefined,
              "discovery-failed",
            );
          }
          state.reasoning = finish(
            !!previousReasoning.capability,
            "discovery-failed",
          );
          await notify();
        }
        return { reasoningReason: "network-error" };
      }
    },
  );
  return options.background ? {} : execution;
}

import type { ReasoningProbeReason } from "./reasoning-active-probe.js";
import {
  isReasoningEffort,
  validateReasoningCapabilities,
  type MediaCapabilities,
} from "ohbaby-llm";
import type { InterfaceProviderKind, ReasoningCapabilities } from "ohbaby-llm";

const ANTHROPIC_VERSION = "2023-06-01";
const CONTEXT_WINDOW_FIELDS = [
  "context_length",
  "contextWindow",
  "context_window",
  "context_window_tokens",
  "contextWindowTokens",
  "max_input_tokens",
  "max_context_tokens",
  "max_model_len",
] as const;
const PROBE_TIMEOUT_MS = 15_000;

export type ContextWindowSource = "detected" | "user" | "default";

export interface ProbeContextWindowInput {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly interfaceProvider: InterfaceProviderKind;
  readonly model: string;
  /** Off support previously confirmed for this exact route, used if the catalog omits it. */
  readonly previousReasoning?: ReasoningCapabilities;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ProbeContextWindowResult {
  readonly matchedModel?: true;
  readonly mediaCapabilities?: MediaCapabilities;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly warning?: string;
  readonly reasoningCapabilities?: ReasoningCapabilities;
  readonly reasoningReason?:
    | "missing-fields"
    | "model-not-found"
    | "authentication"
    | "rate-limit"
    | "http-error"
    | "timeout"
    | "cancelled"
    | "invalid-json"
    | "network-error"
    | ReasoningProbeReason;
}

export async function probeContextWindow(
  input: ProbeContextWindowInput,
): Promise<ProbeContextWindowResult> {
  const { rows, reason } = await fetchModelMetadataPages({
    ...input,
    models: new Set([input.model]),
  });
  const exact = rows.get(input.model);
  if (!exact) return { warning: detectionWarning(), reasoningReason: reason };
  const contextWindowTokens = extractContextWindowTokens(exact);
  const maxOutputTokens = extractMaxOutputTokens(
    exact,
    input.interfaceProvider,
  );
  const reasoningCapabilities = catalogReasoning(exact, input);
  return {
    matchedModel: true,
    mediaCapabilities: catalogMediaInputs(exact),
    ...(contextWindowTokens === undefined
      ? { warning: detectionWarning() }
      : { contextWindowTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(reasoningCapabilities
      ? { reasoningCapabilities }
      : { reasoningReason: "missing-fields" }),
  };
}

export async function fetchModelMetadataPages(
  input: Omit<ProbeContextWindowInput, "model" | "previousReasoning"> & {
    readonly models: ReadonlySet<string>;
    readonly maxPages?: number;
  },
): Promise<{
  rows: ReadonlyMap<string, Record<string, unknown>>;
  reason?: ProbeContextWindowResult["reasoningReason"];
}> {
  const rows = new Map<string, Record<string, unknown>>();
  if (input.models.size === 0) return { rows };
  const controller = new AbortController();
  const cancel = (): void => {
    controller.abort(input.signal?.reason);
  };
  input.signal?.addEventListener("abort", cancel, { once: true });
  if (input.signal?.aborted) cancel();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, input.timeoutMs ?? PROBE_TIMEOUT_MS);
  const headers: Record<string, string> =
    input.interfaceProvider === "anthropic"
      ? { "anthropic-version": ANTHROPIC_VERSION, "x-api-key": input.apiKey }
      : { Authorization: `Bearer ${input.apiKey}` };
  try {
    let url = buildModelMetadataUrl(input);
    const visited = new Set<string>();
    while (!visited.has(url) && visited.size < (input.maxPages ?? Infinity)) {
      visited.add(url);
      const response = await abortable(
        () => fetch(url, { headers, method: "GET", signal: controller.signal }),
        controller.signal,
      );
      if (!response.ok)
        return {
          rows,
          reason:
            response.status === 401 || response.status === 403
              ? "authentication"
              : response.status === 429
                ? "rate-limit"
                : "http-error",
        };
      let payload: unknown;
      try {
        payload = await abortable(() => response.json(), controller.signal);
      } catch (error) {
        if (controller.signal.aborted) throw error;
        return { rows, reason: "invalid-json" };
      }
      const entries = modelEntriesFromPayload(payload);
      for (const entry of entries) {
        if (!isRecord(entry)) continue;
        const id = entry.id ?? entry.model ?? entry.name;
        if (typeof id !== "string" || !input.models.has(id) || rows.has(id))
          continue;
        rows.set(id, entry);
        if (rows.size === input.models.size) return { rows };
      }
      if (!isRecord(payload) || payload.has_more !== true) break;
      const cursor =
        payload.last_id ??
        (isRecord(entries.at(-1))
          ? (entries.at(-1) as Record<string, unknown>).id
          : undefined);
      if (typeof cursor !== "string") break;
      const next = new URL(url);
      next.searchParams.set(
        input.interfaceProvider === "anthropic" ? "after_id" : "after",
        cursor,
      );
      url = next.toString();
    }
    return { rows, reason: "model-not-found" };
  } catch {
    return {
      rows,
      reason:
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- The timer can run during network/body reads.
        timedOut
          ? "timeout"
          : input.signal?.aborted
            ? "cancelled"
            : "network-error",
    };
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", cancel);
  }
}

export function catalogMediaInputs(
  entry: Record<string, unknown>,
): MediaCapabilities {
  const modalities = isRecord(entry.modalities)
    ? entry.modalities.input
    : undefined;
  const architecture = isRecord(entry.architecture)
    ? entry.architecture.input_modalities
    : undefined;
  const inputs = modalities ?? entry.input_modalities ?? architecture;
  const inputList =
    Array.isArray(inputs) &&
    inputs.length &&
    inputs.every((value) => typeof value === "string")
      ? inputs
      : undefined;
  const capabilities = isRecord(entry.capabilities) ? entry.capabilities : {};
  const support = (kind: string): MediaCapabilities["image"] => {
    // Anthropic Models lists individual declarations, whereas Magpie and
    // OpenRouter-style catalogs enumerate the supported inputs.
    const declaration = capabilities[kind + "_input"];
    if (isRecord(declaration) && typeof declaration.supported === "boolean")
      return declaration.supported ? "supported" : "unsupported";
    if (!inputList) return "unknown";
    return inputList.includes(kind) ? "supported" : "unsupported";
  };
  return {
    image: support("image"),
    audio: support("audio"),
    video: support("video"),
  };
}

function catalogReasoning(
  entry: Record<string, unknown>,
  input: ProbeContextWindowInput,
): ReasoningCapabilities | undefined {
  for (const candidate of [
    entry.reasoningCapabilities,
    entry.reasoning_capabilities,
  ]) {
    if (candidate === undefined) continue;
    try {
      validateReasoningCapabilities(candidate);
      return candidate;
    } catch {
      // A partial declaration can still have a usable short-form list.
    }
  }
  if (entry.reasoning === false)
    return { mode: "none", wire: "none", supportsDisabled: true };

  const flat = catalogEfforts(entry.reasoning_levels, false);
  const { efforts, supportsDisabled } = flat.efforts.length
    ? flat
    : catalogEfforts(entry.supported_reasoning_levels, true);
  if (!efforts.length) return undefined;
  const wire =
    input.interfaceProvider === "anthropic" ? "anthropic-adaptive" : "openai";
  const previous = input.previousReasoning;
  return {
    mode: "effort",
    wire,
    efforts,
    effortOrder: efforts,
    supportsDisabled:
      supportsDisabled ||
      (previous?.wire === wire && previous.supportsDisabled),
  };
}

function catalogEfforts(
  raw: unknown,
  objects: boolean,
): { efforts: string[]; supportsDisabled: boolean } {
  if (!Array.isArray(raw)) return { efforts: [], supportsDisabled: false };
  const efforts = new Set<string>();
  let supportsDisabled = false;
  for (let value of raw as unknown[]) {
    if (objects) {
      if (!isRecord(value)) continue;
      value = value.effort;
    }
    const label = typeof value === "string" ? value.trim() : undefined;
    if (label && ["none", "off", "disabled"].includes(label.toLowerCase()))
      supportsDisabled = true;
    else if (isReasoningEffort(label)) efforts.add(label);
  }
  return { efforts: [...efforts], supportsDisabled };
}

async function abortable<T>(
  work: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = (): void => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Metadata request aborted"),
      );
    };
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([work(), cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function buildModelMetadataUrl(input: {
  readonly baseUrl: string;
  readonly interfaceProvider: InterfaceProviderKind;
}): string {
  const url = new URL(input.baseUrl);
  const path = normalizePath(url.pathname);
  url.search = "";
  url.hash = "";

  if (input.interfaceProvider === "anthropic") {
    url.pathname = anthropicModelsPath(path);
    return url.toString();
  }

  url.pathname = openAiModelsPath(path);
  return url.toString();
}

export function extractContextWindowTokens(
  metadata: unknown,
): number | undefined {
  if (!isRecord(metadata)) {
    return undefined;
  }
  const { meta } = metadata;
  if (isRecord(meta) && !Array.isArray(meta)) {
    const runningContext = parsePositiveInteger(meta.n_ctx);
    if (runningContext !== undefined) return runningContext;
  }
  for (const field of CONTEXT_WINDOW_FIELDS) {
    const value = metadata[field];
    const parsed = parsePositiveInteger(value);
    if (parsed !== undefined) {
      return parsed;
    }
  }
  return undefined;
}

export function extractMaxOutputTokens(
  metadata: Record<string, unknown>,
  interfaceProvider: InterfaceProviderKind,
): number | undefined {
  return interfaceProvider === "anthropic"
    ? (parsePositiveInteger(metadata.max_tokens) ??
        parsePositiveInteger(metadata.max_output_tokens) ??
        parsePositiveInteger(metadata.max_completion_tokens))
    : (parsePositiveInteger(metadata.max_output_tokens) ??
        parsePositiveInteger(metadata.max_completion_tokens) ??
        parsePositiveInteger(metadata.max_tokens));
}

function anthropicModelsPath(path: string): string {
  if (path.endsWith("/v1/models")) {
    return path;
  }
  if (path.endsWith("/v1/messages")) {
    return `${path.slice(0, -"/messages".length)}/models`;
  }
  if (path.endsWith("/v1")) {
    return `${path}/models`;
  }
  return `${path}/v1/models`;
}

function openAiModelsPath(path: string): string {
  if (path.endsWith("/models")) {
    return path;
  }
  if (path.endsWith("/chat/completions")) {
    return `${path.slice(0, -"/chat/completions".length)}/models`;
  }
  if (path.endsWith("/responses")) {
    return `${path.slice(0, -"/responses".length)}/models`;
  }
  return `${path}/models`;
}

function normalizePath(pathname: string): string {
  const path = pathname.replace(/\/+$/u, "");
  return path === "" ? "" : path;
}

function modelEntriesFromPayload(payload: unknown): readonly unknown[] {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (!isRecord(payload)) {
    return [];
  }
  if (Array.isArray(payload.data)) {
    return payload.data;
  }
  if (Array.isArray(payload.models)) {
    return payload.models;
  }
  return [];
}

function parsePositiveInteger(value: unknown): number | undefined {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : Number.NaN;
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function detectionWarning(): string {
  return "Unable to detect model context window from metadata; using the configured fallback.";
}

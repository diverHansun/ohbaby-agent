import { getLocale, t } from "../../i18n/index.js";
import type {
  UiReasoningConfig,
  UiSettingsFieldError,
  UiSettingsModel,
  UiSettingsModelCreate,
  UiSettingsModelPatch,
} from "ohbaby-sdk";
import { secretChanged, secretPatch, type SecretChange } from "./secret.js";

export type ModelProtocol = UiSettingsModelCreate["interfaceProvider"];
export type PromptCacheChoice = "" | "auto" | "enabled" | "disabled";

export const PROTOCOLS: readonly { value: ModelProtocol; label: string }[] = [
  { value: "openai-compatible", label: "OpenAI-compatible" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic", label: "Anthropic" },
];

/**
 * Field values as typed; numbers stay text until submit (06 §2.2). The
 * token fields hold only the user's overrides: empty means automatic.
 */
export interface ModelForm {
  readonly provider: string;
  readonly model: string;
  readonly baseUrl: string;
  /** Empty only for a Needs setup entry saved without one. */
  readonly interfaceProvider: ModelProtocol | "";
  readonly label: string;
  readonly secret: SecretChange;
  readonly apiKeyEnv: string;
  readonly contextWindowTokens: string;
  readonly autoCompactWindowTokens: string;
  /** Custom is chosen or being typed: empty is then an error, not Auto. */
  readonly autoCompactCustom: boolean;
  readonly maxOutputTokens: string;
  readonly promptCache: PromptCacheChoice;
}

export type ModelField = Exclude<keyof ModelForm, "secret"> | "apiKey";
export type FieldErrors = Partial<Record<ModelField | "form", string>>;

export const EMPTY_MODEL_FORM: ModelForm = {
  provider: "",
  model: "",
  baseUrl: "",
  interfaceProvider: "openai-compatible",
  label: "",
  secret: "keep",
  apiKeyEnv: "",
  contextWindowTokens: "",
  autoCompactWindowTokens: "",
  autoCompactCustom: false,
  maxOutputTokens: "",
  promptCache: "",
};

export function modelFormFrom(entry: UiSettingsModel): ModelForm {
  return {
    provider: entry.provider,
    model: entry.model,
    baseUrl: entry.baseUrl ?? "",
    interfaceProvider: entry.interfaceProvider ?? "",
    label: entry.label ?? "",
    secret: "keep",
    apiKeyEnv: entry.apiKeyEnv ?? "",
    contextWindowTokens: override(entry.contextWindowTokens),
    autoCompactWindowTokens: override(entry.autoCompactWindowTokens),
    autoCompactCustom: false,
    maxOutputTokens: override(entry.maxOutputTokens),
    promptCache: entry.promptCache ?? "",
  };
}

function override(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

/** Fields with no clear protocol: an emptied saved value cannot be sent. */
export const UNCLEARABLE = [
  "apiKeyEnv",
  "promptCache",
] as const satisfies readonly (keyof ModelForm)[];

/** Token overrides: empty means automatic, otherwise a positive integer. */
export const TOKEN_FIELDS = [
  "contextWindowTokens",
  "autoCompactWindowTokens",
  "maxOutputTokens",
] as const satisfies readonly (keyof ModelForm)[];

const POSITIVE_INTEGER = /^[1-9]\d*$/u;

/** Why a token override can't be sent, or undefined when it can. */
function tokenError(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (!POSITIVE_INTEGER.test(trimmed)) return t("settings.validation.positive");
  // Digits beyond this lose precision or become Infinity as a number.
  return Number.isSafeInteger(Number(trimmed))
    ? undefined
    : t("settings.validation.large");
}

/** Fixed auto compact windows, offered below a known context window. */
const AUTO_COMPACT_PRESETS = [300_000, 600_000] as const;
/** Mirrors the server's summary threshold; used for the preview only. */
const AUTO_COMPACT_PERCENT = 90;

/** The presets smaller than the context window; none while it is unknown. */
export function autoCompactPresets(
  contextWindowTokens: number | undefined,
): readonly number[] {
  return AUTO_COMPACT_PRESETS.filter(
    (preset) => preset < (contextWindowTokens ?? 0),
  );
}

/** The select value: a preset's number, `auto` or `custom`. */
export function autoCompactChoice(
  form: Pick<ModelForm, "autoCompactWindowTokens" | "autoCompactCustom">,
  presets: readonly number[],
): string {
  const value = form.autoCompactWindowTokens.trim();
  if (form.autoCompactCustom) return "custom";
  if (value === "") return "auto";
  return presets.some((preset) => String(preset) === value) ? value : "custom";
}

/** The first whole token count that reaches the auto compact threshold. */
export function autoCompactTrigger(windowTokens: number): number {
  return Math.ceil((windowTokens * AUTO_COMPACT_PERCENT) / 100);
}

/**
 * Format checks only; the server validates the rest (D19). Returns the
 * errors that block Save, keyed by field. A changed auto compact window must
 * be below `contextWindowTokens` when that is known; a saved one may exceed
 * it, since detection can shrink the window later.
 */
export function validateModelForm(
  form: ModelForm,
  saved: ModelForm | null,
  contextWindowTokens?: number,
): FieldErrors {
  const errors: FieldErrors = {};
  if (form.provider.trim() === "")
    errors.provider = t("settings.validation.required");
  if (form.model.trim() === "")
    errors.model = t("settings.validation.required");
  if (form.baseUrl.trim() === "")
    errors.baseUrl = t("settings.validation.required");
  else if (!/^https?:\/\//iu.test(form.baseUrl.trim()))
    errors.baseUrl = t("settings.validation.url");
  else if (
    form.baseUrl.trim() !== saved?.baseUrl &&
    /\[REDACTED\]|%5BREDACTED%5D/iu.test(form.baseUrl)
  )
    errors.baseUrl = t("settings.validation.credentials");
  if (form.interfaceProvider === "")
    errors.interfaceProvider = t("settings.validation.required");
  for (const field of TOKEN_FIELDS) {
    const error = tokenError(form[field]);
    if (error) errors[field] = error;
  }
  const autoCompact = form.autoCompactWindowTokens.trim();
  if (form.autoCompactCustom && autoCompact === "")
    errors.autoCompactWindowTokens = t("settings.validation.required");
  else if (
    contextWindowTokens !== undefined &&
    autoCompact !== (saved?.autoCompactWindowTokens ?? "") &&
    Number(autoCompact) >= contextWindowTokens
  )
    errors.autoCompactWindowTokens ??= t("settings.validation.autoCompact", {
      amount: contextWindowTokens.toLocaleString(getLocale()),
    });
  if (
    form.apiKeyEnv.trim() !== "" &&
    !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(form.apiKeyEnv.trim())
  )
    errors.apiKeyEnv = t("settings.validation.variable");
  if (saved)
    for (const field of UNCLEARABLE)
      if (saved[field] !== "" && form[field].trim() === "")
        errors[field] = t("settings.validation.restore");
  return errors;
}

/** A typed token override as the number it sends, or undefined when it can't. */
export function tokenOverride(value: string): number | undefined {
  return tokenError(value) === undefined ? count(value) : undefined;
}

function text(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function count(value: string): number | undefined {
  const trimmed = value.trim();
  return trimmed === "" ? undefined : Number(trimmed);
}

/** A new entry: empty optional fields are left out, never sent as "". */
export function modelCreateRequest(form: ModelForm): UiSettingsModelCreate {
  const apiKey = secretPatch(form.secret);
  const label = text(form.label);
  const apiKeyEnv = text(form.apiKeyEnv);
  const contextWindowTokens = count(form.contextWindowTokens);
  const autoCompactWindowTokens = count(form.autoCompactWindowTokens);
  const maxOutputTokens = count(form.maxOutputTokens);
  return {
    provider: form.provider.trim(),
    model: form.model.trim(),
    baseUrl: form.baseUrl.trim(),
    interfaceProvider:
      form.interfaceProvider === ""
        ? "openai-compatible"
        : form.interfaceProvider,
    ...(label === undefined ? {} : { label }),
    ...(apiKey ? { apiKey } : {}),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(autoCompactWindowTokens === undefined
      ? {}
      : { autoCompactWindowTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(form.promptCache === "" ? {} : { promptCache: form.promptCache }),
  };
}

/**
 * Only the fields that differ from `saved`. An emptied label or token
 * override is `null`; a cleared key is `apiKey: ""`. Unclearable fields
 * never reach here empty because validation blocks them.
 */
export function modelPatchRequest(
  form: ModelForm,
  saved: ModelForm,
  needsSetup = false,
): UiSettingsModelPatch {
  const patch: {
    -readonly [K in keyof UiSettingsModelPatch]: UiSettingsModelPatch[K];
  } = {};
  for (const field of ["provider", "model", "baseUrl"] as const)
    if (form[field].trim() !== saved[field]) patch[field] = form[field].trim();
  if (
    form.interfaceProvider !== saved.interfaceProvider &&
    form.interfaceProvider !== ""
  )
    patch.interfaceProvider = form.interfaceProvider;
  if (form.label.trim() !== saved.label)
    patch.label = form.label.trim() === "" ? null : form.label.trim();
  if (secretChanged(form.secret)) patch.apiKey = secretPatch(form.secret);
  if (form.apiKeyEnv.trim() !== saved.apiKeyEnv && form.apiKeyEnv.trim() !== "")
    patch.apiKeyEnv = form.apiKeyEnv.trim();
  // Legacy entries require an explicit credential choice to finish setup.
  // Confirm keyless only when neither a saved reference nor a new key exists.
  if (
    needsSetup &&
    saved.apiKeyEnv === "" &&
    form.apiKeyEnv.trim() === "" &&
    !secretChanged(form.secret)
  )
    patch.apiKeyEnv = null;
  for (const field of TOKEN_FIELDS)
    if (form[field].trim() !== saved[field])
      patch[field] = count(form[field]) ?? null;
  if (form.promptCache !== saved.promptCache && form.promptCache !== "")
    patch.promptCache = form.promptCache;
  return patch;
}

/**
 * Save is offered when something changed, or when a Needs setup entry now
 * has everything it was missing (04 §2.6).
 */
export function modelFormSavable(
  form: ModelForm,
  saved: ModelForm | null,
  needsSetup: boolean,
  contextWindowTokens?: number,
): boolean {
  const errors = validateModelForm(form, saved, contextWindowTokens);
  if (Object.keys(errors).length > 0) return false;
  if (saved === null) return true;
  return (
    needsSetup ||
    Object.keys(modelPatchRequest(form, saved, needsSetup)).length > 0
  );
}

const FIELD_NAMES: ReadonlySet<string> = new Set<ModelField>([
  "provider",
  "model",
  "baseUrl",
  "interfaceProvider",
  "label",
  "apiKey",
  "apiKeyEnv",
  "contextWindowTokens",
  "autoCompactWindowTokens",
  "maxOutputTokens",
  "promptCache",
]);

/** Server field errors under their inputs; anything else goes beside Save. */
export function fieldErrorsFrom(
  fields: readonly UiSettingsFieldError[] | undefined,
  fallback: string,
): FieldErrors {
  const errors: FieldErrors = {};
  for (const field of fields ?? []) {
    const name = field.path.map(String).join(".");
    if (FIELD_NAMES.has(name)) errors[name as ModelField] ??= field.message;
    else
      errors.form ??= name === "" ? field.message : `${name}: ${field.message}`;
  }
  if (Object.keys(errors).length === 0) errors.form = fallback;
  return errors;
}

/** What deleting `entry` changes, said before it happens (session-model D13). */
export function modelDeleteDescription(
  entry: UiSettingsModel,
  models: readonly UiSettingsModel[],
  defaultId: string | undefined,
  subagentId?: string,
): string {
  const chats = t("settings.models.switchOne");
  const description =
    entry.id !== defaultId
      ? chats
      : models.some(
            (model) => model.id !== entry.id && model.configurationComplete,
          )
        ? t("settings.models.nextDefault", { chats })
        : t("settings.models.noDefault");
  return entry.id === subagentId
    ? `${description} ${t("settings.models.subagentNote")}`
    : description;
}

export interface SettingsModelGroup {
  readonly provider: string;
  readonly models: readonly UiSettingsModel[];
}

/** Provider groups in first-seen order; rows keep the server order (06 §2.2). */
export function groupModels(
  models: readonly UiSettingsModel[],
): SettingsModelGroup[] {
  const groups = new Map<string, UiSettingsModel[]>();
  for (const model of models) {
    const group = groups.get(model.provider);
    if (group) group.push(model);
    else groups.set(model.provider, [model]);
  }
  return [...groups].map(([provider, rows]) => ({ provider, models: rows }));
}

/** Context or reasoning discovery is running for this entry. */
export function modelDetecting(model: UiSettingsModel): boolean {
  return (
    model.contextDiscovery.status === "detecting" ||
    model.reasoning.status === "detecting"
  );
}

/** "model-x · Work", or the model name alone without a label. */
export function modelTitle(
  model: Pick<UiSettingsModel, "model" | "label">,
): string {
  return model.label ? `${model.model} · ${model.label}` : model.model;
}

/** What a model's Thinking switch and Reasoning Effort show (D5). */
export interface ReasoningControlState {
  readonly showSwitch: boolean;
  readonly thinkingOn: boolean;
  /** The effort select is offered: known levels, and Thinking on or fixed. */
  readonly showEffort: boolean;
  readonly efforts: readonly string[];
  /** A chosen effort the identified capability no longer offers. */
  readonly unavailableEffort?: string;
}

/**
 * One source for the Thinking switch and the effort levels. `saved` is the
 * entry's stored preference; `draft` is what is shown now, `null` when it
 * follows the model. Levels already
 * found stay usable while detection runs again. A saved `enabled: false`
 * keeps the switch even where the model can't turn thinking off, so it can
 * be turned back on (T24).
 */
export function reasoningControlState(
  view: UiSettingsModel["reasoning"],
  saved: UiReasoningConfig | undefined,
  draft: UiReasoningConfig | null | undefined = saved,
): ReasoningControlState {
  const known =
    view.status !== "unknown" &&
    view.mode !== undefined &&
    view.mode !== "none";
  const showSwitch =
    known && (view.supportsDisabled === true || saved?.enabled === false);
  const thinkingOn = { ...view.default, ...draft }.enabled !== false;
  const efforts = known && view.mode === "effort" ? view.efforts : [];
  const effort = draft?.effort;
  const unavailable =
    view.status === "identified" &&
    thinkingOn &&
    effort !== undefined &&
    !efforts.includes(effort);
  return {
    showSwitch,
    thinkingOn,
    showEffort: efforts.length > 0 && (thinkingOn || !showSwitch),
    efforts,
    ...(unavailable ? { unavailableEffort: effort } : {}),
  };
}

/** Same effect when saved: an explicit `enabled: true` is the default. */
export function sameReasoning(
  a: UiReasoningConfig | null | undefined,
  b: UiReasoningConfig | null | undefined,
): boolean {
  return (
    (a?.enabled !== false) === (b?.enabled !== false) && a?.effort === b?.effort
  );
}

/**
 * The draft after the Thinking switch flips (D2). Off remembers the effort;
 * On brings it back. An effort the model no longer offers is dropped so
 * Save is not rejected (T8). `null` follows the model's default.
 */
export function toggleThinking(
  draft: UiReasoningConfig | null,
  on: boolean,
  efforts: readonly string[],
): UiReasoningConfig | null {
  const effort =
    draft?.effort !== undefined && efforts.includes(draft.effort)
      ? draft.effort
      : undefined;
  if (!on) return { enabled: false, ...(effort ? { effort } : {}) };
  return effort ? { enabled: true, effort } : null;
}

/**
 * What the subagent Thinking switch saves (subagent-reasoning-config D3): the
 * whole preference, since an explicit choice replaces the entry's as a unit.
 * Binary models take no effort. An effort the model no longer offers falls
 * back to the capability default, so the save is not rejected (T12).
 */
export function subagentThinking(
  view: UiSettingsModel["reasoning"],
  effort: string | undefined,
  on: boolean,
): UiReasoningConfig {
  if (view.mode !== "effort") return { enabled: on };
  const kept = [effort, view.default?.effort].find(
    (level) => level !== undefined && view.efforts.includes(level),
  );
  return kept ? { enabled: on, effort: kept } : { enabled: on };
}

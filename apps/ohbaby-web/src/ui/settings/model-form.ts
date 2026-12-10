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
 * Field values as typed; numbers stay text until submit (06 §2.2). The two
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
  "maxOutputTokens",
] as const satisfies readonly (keyof ModelForm)[];

const POSITIVE_INTEGER = /^[1-9]\d*$/u;

/** Why a token override can't be sent, or undefined when it can. */
function tokenError(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (!POSITIVE_INTEGER.test(trimmed))
    return "Must be a whole number greater than 0";
  // Digits beyond this lose precision or become Infinity as a number.
  return Number.isSafeInteger(Number(trimmed))
    ? undefined
    : "Number is too large";
}

/**
 * Format checks only; the server validates the rest (D19). Returns the
 * errors that block Save, keyed by field.
 */
export function validateModelForm(
  form: ModelForm,
  saved: ModelForm | null,
): FieldErrors {
  const errors: FieldErrors = {};
  if (form.provider.trim() === "") errors.provider = "Required";
  if (form.model.trim() === "") errors.model = "Required";
  if (form.baseUrl.trim() === "") errors.baseUrl = "Required";
  else if (!/^https?:\/\//iu.test(form.baseUrl.trim()))
    errors.baseUrl = "Must be an http or https URL";
  else if (
    form.baseUrl.trim() !== saved?.baseUrl &&
    /\[REDACTED\]|%5BREDACTED%5D/iu.test(form.baseUrl)
  )
    errors.baseUrl =
      "Replace the entire URL; hidden credentials cannot be reused.";
  if (form.interfaceProvider === "") errors.interfaceProvider = "Required";
  for (const field of TOKEN_FIELDS) {
    const error = tokenError(form[field]);
    if (error) errors[field] = error;
  }
  if (
    form.apiKeyEnv.trim() !== "" &&
    !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(form.apiKeyEnv.trim())
  )
    errors.apiKeyEnv =
      "Letters, digits and underscores; not starting with a digit";
  if (saved)
    for (const field of UNCLEARABLE)
      if (saved[field] !== "" && form[field].trim() === "")
        errors[field] =
          "This can't be cleared. Restore the saved value to save.";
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
): boolean {
  if (Object.keys(validateModelForm(form, saved)).length > 0) return false;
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
  const chats = "Chats using this model will switch to the default model.";
  const description =
    entry.id !== defaultId
      ? chats
      : models.some(
            (model) => model.id !== entry.id && model.configurationComplete,
          )
        ? `The next available model becomes the default. ${chats}`
        : "No model will be the default, so chats can't send until you add one.";
  return entry.id === subagentId
    ? `${description} ${SUBAGENT_DELETE_NOTE}`
    : description;
}

/** Deleting the subagent model returns subagents to the chat's model (D10). */
export const SUBAGENT_DELETE_NOTE = "Subagents will follow the chat's model.";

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
 * Temporary: the subagent row keeps its Off and On choices until
 * 2026-12-10-subagent-reasoning-config moves it to the Thinking switch (R11).
 * `""` keeps the model's own default.
 */
export function subagentReasoningValue(
  reasoning: UiReasoningConfig | undefined,
): string {
  if (!reasoning) return "";
  if (reasoning.enabled === false) return "off";
  return reasoning.effort ?? "on";
}

/** Temporary subagent choices, Off included (R11); `null` until known. */
export function subagentThinkingOptions(
  view: UiSettingsModel["reasoning"],
): readonly { readonly value: string; readonly label: string }[] | null {
  if (
    view.status === "unknown" ||
    view.mode === undefined ||
    view.mode === "none"
  )
    return null;
  return [
    ...(view.supportsDisabled ? [{ value: "off", label: "Off" }] : []),
    ...(view.mode === "binary"
      ? [{ value: "on", label: "On" }]
      : view.efforts.map((effort) => ({ value: effort, label: effort }))),
  ];
}

/** Temporary subagent choice as the preference it saves (R11). */
export function subagentReasoningFrom(value: string): UiReasoningConfig | null {
  if (value === "") return null;
  if (value === "off") return { enabled: false };
  if (value === "on") return { enabled: true };
  return { enabled: true, effort: value };
}

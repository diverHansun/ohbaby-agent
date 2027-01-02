import { t as translate, useI18n, getLocale } from "../../i18n/index.js";
import { ArrowLeft } from "lucide-react";
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  defaultMaxOutputTokens,
  type UiReasoningConfig,
  type UiSettingsModel,
  type UiSettingsModels,
} from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useId, useMemo, useRef, useState } from "react";
import { isDaemonRequestError } from "../../api/daemon/http.js";
import type { SettingsLayer } from "../../runtime/settings-layer.js";
import { ConfirmDialog } from "../shared/ConfirmDialog.js";
import { IconButton } from "../shared/IconButton.js";
import { Spinner } from "../shared/Spinner.js";
import { AutoCompactField } from "./AutoCompactField.js";
import { FieldRow, fieldErrorId, MoreOptions } from "./FieldRow.js";
import {
  EMPTY_MODEL_FORM,
  fieldErrorsFrom,
  modelCreateRequest,
  modelFormFrom,
  modelFormSavable,
  modelDeleteDescription,
  modelPatchRequest,
  PROTOCOLS,
  reasoningControlState,
  sameReasoning,
  toggleThinking,
  tokenOverride,
  UNCLEARABLE,
  TOKEN_FIELDS,
  validateModelForm,
  type FieldErrors,
  type ModelField,
  type ModelForm,
  type ReasoningControlState,
} from "./model-form.js";
import { SecretField } from "./SecretField.js";
import { errorText } from "./useSettingsResource.js";

/** The More options fields. */
const MORE_OPTIONS_FIELDS = [
  "apiKeyEnv",
  "contextWindowTokens",
  "autoCompactWindowTokens",
  "maxOutputTokens",
  "promptCache",
] as const;
type UnclearableField = (typeof UNCLEARABLE)[number];

function isUnclearable(field: ModelField): field is UnclearableField {
  return (UNCLEARABLE as readonly string[]).includes(field);
}

function tokens(value: number): string {
  return translate("settings.model.tokens", {
    value: value.toLocaleString(getLocale()),
  });
}

function limitPlaceholder(value: number, detected: number | undefined): string {
  return translate(
    value === detected
      ? "settings.model.detectedLimit"
      : "settings.model.defaultLimit",
    { amount: value.toLocaleString(getLocale()) },
  );
}

function normalizedEndpoint(value: string): string {
  return /[?#]/u.test(value) ? value : value.replace(/\/+$/u, "");
}

function detectionFailure(reason: string | undefined): string | undefined {
  if (
    !reason ||
    [
      "missing-fields",
      "model-not-found",
      "ignored-reasoning",
      "unsupported-efforts",
    ].includes(reason)
  )
    return undefined;
  if (reason === "authentication" || reason === "missing-credential")
    return translate("settings.model.keyError");
  if (reason === "rate-limit") return translate("settings.model.rateLimit");
  return translate("settings.model.detectFailed");
}

/** Repairable problems with this entry; Settings stays usable. */
function ModelWarnings(props: {
  readonly entry: UiSettingsModel;
}): ReactElement {
  const { t } = useI18n();
  const { reasoningNotice, tokenBudgetIssue: issue } = props.entry;
  return (
    <>
      {reasoningNotice ? (
        <p className="ohb-settings-warning" role="status">
          {t(REASONING_NOTICE[reasoningNotice])}
        </p>
      ) : null}
      {issue ? (
        <p className="ohb-settings-warning" role="status">
          {t("settings.model.budget", {
            output: tokens(issue.maxOutputTokens),
            context: tokens(issue.contextWindowTokens),
          })}
        </p>
      ) : null}
    </>
  );
}

const REASONING_NOTICE = {
  "unsupported-anthropic-effort-cleared": "settings.model.unsupportedEffort",
} as const;

/**
 * The add and edit sub-page of Models (03 §4.7). Common fields are listed;
 * Key variable, Context window, Auto compact window, Max output and Prompt
 * cache sit under More options. Only changed fields are sent. The server makes the first complete
 * entry the default when there is none (session-model 02 P16). Editing a
 * complete entry also shows its Thinking switch and Reasoning Effort levels,
 * with Detect again and the level its chats start from (D13). The token fields hold the
 * user's overrides only. Detection is shown as a placeholder.
 */
export function ModelEditor(props: {
  readonly settings: SettingsLayer;
  /** Absent for Add model. */
  readonly entry?: UiSettingsModel;
  readonly models: UiSettingsModels;
  readonly onBack: () => void;
  readonly onSaved: () => void;
  /** The entry was deleted elsewhere (`MODEL_NOT_FOUND`). */
  readonly onMissing: () => void;
}): ReactElement {
  const { t } = useI18n();
  const { entry, settings } = props;
  const baseId = useId();
  // Keep the edit's baseline: a reread must not turn untouched old values
  // into changes that overwrite another window's settings.
  const [baseline] = useState(() => (entry ? modelFormFrom(entry) : null));
  const [form, setForm] = useState<ModelForm>(
    () => baseline ?? EMPTY_MODEL_FORM,
  );
  const contextEvidence =
    form.provider.trim() === entry?.provider &&
    form.model.trim() === entry.model &&
    normalizedEndpoint(form.baseUrl.trim()) ===
      normalizedEndpoint(entry.baseUrl ?? "") &&
    form.interfaceProvider === (entry.interfaceProvider ?? "")
      ? entry
      : undefined;
  // The context typed here, else what was detected for this route.
  const knownContextWindowTokens =
    tokenOverride(form.contextWindowTokens) ??
    contextEvidence?.detectedContextWindowTokens;
  // What an empty Max output and Auto compact window fall back to.
  const effectiveContextWindowTokens =
    knownContextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const [touched, setTouched] = useState<ReadonlySet<ModelField>>(new Set());
  const [serverErrors, setServerErrors] = useState<FieldErrors>({});
  const [moreOpen, setMoreOpen] = useState(
    () => entry?.tokenBudgetIssue !== undefined,
  );
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // The entry's preference as `{ enabled, effort }`; `null` follows the model.
  const [baselineReasoning] = useState(() => entry?.reasoningDefault ?? null);
  const [draft, setDraft] = useState<UiReasoningConfig | null>(
    baselineReasoning,
  );
  // Display compatibility does not change the user's draft or its baseline.
  const control = entry
    ? reasoningControlState(entry.reasoning, entry.reasoningDefault, draft)
    : null;
  const reasoningChanged = !sameReasoning(draft, baselineReasoning);
  const invalidReasoningDraft =
    reasoningChanged && control?.unavailableEffort !== undefined;
  const effort =
    control?.unavailableEffort !== undefined && !reasoningChanged
      ? ""
      : (draft?.effort ?? "");
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  // Detect again may be pressed again; the server cancels the older task,
  // and only the latest press settles this page.
  const probeRun = useRef(0);
  const needsSetup = entry?.configurationComplete === false;
  const busy = saving || deleting;
  const localErrors = validateModelForm(
    form,
    baseline,
    knownContextWindowTokens,
  );
  const savable =
    !busy &&
    !invalidReasoningDraft &&
    (modelFormSavable(form, baseline, needsSetup, knownContextWindowTokens) ||
      (reasoningChanged && Object.keys(localErrors).length === 0));
  const providers = useMemo(
    () => [...new Set(props.models.models.map((model) => model.provider))],
    [props.models.models],
  );

  // An emptied saved value blocks Save, so say why at once (06 §2.2).
  const cleared = (field: ModelField): boolean =>
    baseline !== null &&
    isUnclearable(field) &&
    baseline[field] !== "" &&
    form[field].trim() === "";
  const errorFor = (field: ModelField): string | undefined =>
    serverErrors[field] ??
    (touched.has(field) || cleared(field) ? localErrors[field] : undefined);
  const restore = (field: UnclearableField): ReactElement | undefined =>
    cleared(field) && baseline ? (
      <button
        type="button"
        className="ohb-text-button"
        onClick={() => {
          set(field, baseline[field]);
        }}
      >
        {t("settings.restore")}
      </button>
    ) : undefined;
  const set = <F extends keyof ModelForm>(
    field: F,
    value: ModelForm[F],
  ): void => {
    setForm((current) => ({ ...current, [field]: value }));
    setServerErrors((current) => {
      const key = field === "secret" ? "apiKey" : field;
      if (!(key in current) && !current.form) return current;
      const { [key]: _removed, form: _form, ...rest } = current;
      return rest;
    });
  };
  const touch = (field: ModelField): void => {
    setTouched((current) => new Set(current).add(field));
  };

  const save = async (): Promise<void> => {
    if (!savable) return;
    setSaving(true);
    setServerErrors({});
    try {
      if (!entry || !baseline) {
        await settings.createModel(modelCreateRequest(form));
      } else {
        await settings.updateModel(entry.id, {
          ...modelPatchRequest(
            form,
            baseline,
            // A refresh may have supplied a key reference during this edit.
            needsSetup && entry.apiKeyEnv === undefined,
          ),
          ...(reasoningChanged ? { reasoning: draft } : {}),
        });
      }
      props.onSaved();
    } catch (error) {
      setSaving(false);
      if (isDaemonRequestError(error) && error.code === "MODEL_NOT_FOUND") {
        props.onMissing();
        return;
      }
      setServerErrors(
        isDaemonRequestError(error) && error.code === "VALIDATION_FAILED"
          ? fieldErrorsFrom(error.fields, t("settings.fieldsInvalid"))
          : { form: errorText(error) },
      );
    }
  };

  const remove = async (): Promise<void> => {
    if (!entry) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await settings.deleteModel(entry.id);
      props.onSaved();
    } catch (error) {
      setDeleting(false);
      if (isDaemonRequestError(error) && error.code === "MODEL_NOT_FOUND") {
        props.onMissing();
        return;
      }
      setDeleteError(errorText(error));
    }
  };

  const input = (
    field: Exclude<
      ModelField,
      "apiKey" | "interfaceProvider" | "promptCache" | "autoCompactCustom"
    >,
    options: {
      readonly type?: string;
      readonly list?: string;
      readonly placeholder?: string;
    } = {},
  ): ReactElement => {
    const id = `${baseId}-${field}`;
    const error = errorFor(field);
    const tokenField = TOKEN_FIELDS.some((token) => token === field);
    return (
      <input
        id={id}
        className="ohb-settings-input"
        type={tokenField ? "text" : (options.type ?? "text")}
        inputMode={tokenField ? "numeric" : undefined}
        pattern={tokenField ? "[1-9][0-9]*" : undefined}
        list={options.list}
        placeholder={options.placeholder}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? fieldErrorId(id) : undefined}
        value={form[field]}
        onChange={(event) => {
          set(field, event.target.value);
          if (tokenField) touch(field);
        }}
        onBlur={() => {
          touch(field);
        }}
      />
    );
  };
  const probe = async (): Promise<void> => {
    if (!entry) return;
    const run = ++probeRun.current;
    setProbing(true);
    setProbeError(null);
    try {
      await settings.probeModel(entry.id);
    } catch (error) {
      if (run === probeRun.current) setProbeError(errorText(error));
    } finally {
      if (run === probeRun.current) setProbing(false);
    }
  };
  const id = (field: ModelField): string => `${baseId}-${field}`;
  const title = entry ? entry.model : t("settings.models.add");

  return (
    <div className="ohb-settings-editor">
      <div className="ohb-settings-editor-header">
        <IconButton
          label={t("settings.models.back")}
          onClick={props.onBack}
          disabled={busy}
        >
          <ArrowLeft aria-hidden="true" size={15} />
        </IconButton>
        <h3>
          <button
            type="button"
            className="ohb-settings-crumb"
            onClick={props.onBack}
            disabled={busy}
          >
            {t("settings.models")}
          </button>
          <span aria-hidden="true">/</span>
          <span className="ohb-settings-crumb-current">{title}</span>
        </h3>
      </div>
      <form
        className="ohb-settings-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset className="ohb-settings-form-fields" disabled={busy}>
          <FieldRow
            id={id("provider")}
            label="Provider"
            error={errorFor("provider")}
          >
            {input("provider", { list: `${baseId}-providers` })}
            <datalist id={`${baseId}-providers`}>
              {providers.map((provider) => (
                <option key={provider} value={provider} />
              ))}
            </datalist>
          </FieldRow>
          <FieldRow
            id={id("model")}
            label={t("settings.model.name")}
            error={errorFor("model")}
          >
            {input("model")}
          </FieldRow>
          <FieldRow
            id={id("baseUrl")}
            label={t("settings.baseUrl")}
            error={errorFor("baseUrl")}
          >
            {input("baseUrl", { type: "url" })}
          </FieldRow>
          <FieldRow
            id={id("interfaceProvider")}
            label={t("settings.model.protocol")}
            error={errorFor("interfaceProvider")}
          >
            <select
              id={id("interfaceProvider")}
              className="ohb-settings-select"
              value={form.interfaceProvider}
              onChange={(event) => {
                set(
                  "interfaceProvider",
                  event.target.value as ModelForm["interfaceProvider"],
                );
              }}
            >
              {form.interfaceProvider === "" ? (
                <option value="" disabled>
                  {t("settings.model.chooseProtocol")}
                </option>
              ) : null}
              {PROTOCOLS.map((protocol) => (
                <option key={protocol.value} value={protocol.value}>
                  {protocol.label}
                </option>
              ))}
            </select>
          </FieldRow>
          <FieldRow
            id={id("apiKey")}
            label={t("settings.apiKey")}
            error={errorFor("apiKey")}
          >
            <SecretField
              id={id("apiKey")}
              configured={entry?.apiKeyConfigured ?? false}
              startEditing={!entry}
              value={form.secret}
              invalid={errorFor("apiKey") !== undefined}
              describedBy={
                errorFor("apiKey") ? fieldErrorId(id("apiKey")) : undefined
              }
              onChange={(next) => {
                set("secret", next);
              }}
            />
          </FieldRow>
          <FieldRow
            id={id("label")}
            label={t("settings.model.label")}
            error={errorFor("label")}
          >
            {input("label", { placeholder: t("settings.model.optional") })}
          </FieldRow>
          {entry?.configurationComplete && control ? (
            <ReasoningRows
              id={`${baseId}-reasoning`}
              entry={entry}
              control={control}
              effort={effort}
              unavailable={invalidReasoningDraft}
              onThinking={(on) => {
                setDraft((current) =>
                  toggleThinking(current, on, entry.reasoning.efforts),
                );
              }}
              onEffort={(value) => {
                setDraft(
                  value === "" ? null : { enabled: true, effort: value },
                );
              }}
              probing={probing}
              probeError={probeError}
              onProbe={() => {
                void probe();
              }}
            />
          ) : null}
          {entry ? <ModelWarnings entry={entry} /> : null}
          <MoreOptions
            // It opens by itself while one of its fields has an error.
            open={
              moreOpen ||
              MORE_OPTIONS_FIELDS.some((field) => errorFor(field) !== undefined)
            }
            onToggle={() => {
              setMoreOpen((open) => !open);
            }}
          >
            <FieldRow
              id={id("apiKeyEnv")}
              label={t("settings.keyVariable")}
              error={errorFor("apiKeyEnv")}
              errorAction={restore("apiKeyEnv")}
            >
              {input("apiKeyEnv")}
            </FieldRow>
            <FieldRow
              id={id("contextWindowTokens")}
              label={t("settings.model.context")}
              hint={t("settings.model.unit")}
              error={errorFor("contextWindowTokens")}
            >
              {input("contextWindowTokens", {
                type: "number",
                // Empty means automatic; the placeholder is the value it uses.
                placeholder:
                  contextEvidence?.detectedContextWindowTokens === undefined &&
                  contextEvidence?.contextDiscovery.status === "detecting"
                    ? t("settings.model.detecting")
                    : limitPlaceholder(
                        contextEvidence?.detectedContextWindowTokens ??
                          DEFAULT_CONTEXT_WINDOW_TOKENS,
                        contextEvidence?.detectedContextWindowTokens,
                      ),
              })}
              {form.contextWindowTokens.trim() === "" &&
              contextEvidence &&
              contextEvidence.detectedContextWindowTokens === undefined &&
              contextEvidence.contextDiscovery.status !== "detecting" &&
              detectionFailure(contextEvidence.contextDiscovery.reason) ===
                undefined ? (
                <p className="ohb-field-note">
                  {t("settings.model.noContext")}
                </p>
              ) : null}
            </FieldRow>
            <AutoCompactField
              id={id("autoCompactWindowTokens")}
              form={form}
              knownContextWindowTokens={knownContextWindowTokens}
              valid={localErrors.autoCompactWindowTokens === undefined}
              error={errorFor("autoCompactWindowTokens")}
              onChange={(value, custom) => {
                set("autoCompactWindowTokens", value);
                set("autoCompactCustom", custom);
                touch("autoCompactWindowTokens");
              }}
            />
            <FieldRow
              id={id("maxOutputTokens")}
              label={t("settings.model.maxOutput")}
              hint={t("settings.model.outputHint")}
              error={errorFor("maxOutputTokens")}
            >
              {input("maxOutputTokens", {
                type: "number",
                placeholder: limitPlaceholder(
                  defaultMaxOutputTokens(
                    effectiveContextWindowTokens,
                    contextEvidence?.detectedMaxOutputTokens,
                  ),
                  contextEvidence?.detectedMaxOutputTokens,
                ),
              })}
            </FieldRow>
            <FieldRow
              id={id("promptCache")}
              label={t("settings.model.cache")}
              error={errorFor("promptCache")}
              errorAction={restore("promptCache")}
            >
              <select
                id={id("promptCache")}
                className="ohb-settings-select"
                value={form.promptCache}
                onChange={(event) => {
                  set(
                    "promptCache",
                    event.target.value as ModelForm["promptCache"],
                  );
                  touch("promptCache");
                }}
              >
                <option value="">{t("settings.models.default")}</option>
                <option value="auto">{t("status.auto")}</option>
                <option value="enabled">{t("settings.model.enabled")}</option>
                <option value="disabled">{t("settings.model.disabled")}</option>
              </select>
            </FieldRow>
          </MoreOptions>
          <div className="ohb-settings-form-footer">
            {entry ? (
              <button
                type="button"
                className="ohb-text-button is-danger"
                disabled={saving || deleting}
                onClick={() => {
                  setConfirmDelete(true);
                }}
              >
                {t("common.delete")}
              </button>
            ) : null}
            <span className="ohb-settings-form-status" role="alert">
              {serverErrors.form ?? (confirmDelete ? null : deleteError)}
            </span>
            <button
              type="submit"
              className="ohb-primary-button"
              aria-busy={saving}
              disabled={!savable}
            >
              {saving ? t("settings.saving") : t("common.save")}
            </button>
          </div>
        </fieldset>
      </form>
      {confirmDelete && entry ? (
        <ConfirmDialog
          title={t("settings.models.deleteTitle", { name: entry.model })}
          description={modelDeleteDescription(
            entry,
            props.models.models,
            props.models.active?.id,
            props.models.subagent?.id,
          )}
          confirmLabel={t("common.delete")}
          danger
          busy={deleting}
          error={deleteError}
          onCancel={() => {
            setConfirmDelete(false);
            setDeleteError(null);
          }}
          onConfirm={() => {
            void remove();
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * Thinking and Reasoning Effort for a complete entry (D5): the switch where
 * the model can turn thinking off, the effort select while thinking is on,
 * and a status line until levels are known. Detect again, its spinner and
 * notes sit on the first row shown.
 */
function ReasoningRows(props: {
  readonly id: string;
  readonly entry: UiSettingsModel;
  readonly control: ReasoningControlState;
  /** The effort shown in the select; `""` is Model default. */
  readonly effort: string;
  /** The edited effort is no longer offered; Save waits for another. */
  readonly unavailable: boolean;
  readonly onThinking: (on: boolean) => void;
  readonly onEffort: (value: string) => void;
  readonly probing: boolean;
  readonly probeError: string | null;
  readonly onProbe: () => void;
}): ReactElement {
  const { t } = useI18n();
  const { control, entry } = props;
  const view = entry.reasoning;
  const detecting = props.probing || view.status === "detecting";
  const switchId = `${props.id}-thinking`;
  const select = control.showEffort || props.unavailable;
  const status = detecting
    ? t("settings.model.detecting")
    : view.status === "identified"
      ? view.mode === "none"
        ? t("settings.model.unsupported")
        : t("settings.model.alwaysOn")
      : (detectionFailure(view.reason) ?? t("settings.model.notDetected"));
  // Without known levels a saved effort is kept but not sent (D3).
  const saved = entry.reasoningDefault?.effort;
  const offered =
    view.mode !== undefined &&
    view.mode !== "none" &&
    view.status !== "unknown";
  const note =
    !offered && saved !== undefined
      ? t("settings.model.inactive", { effort: saved })
      : offered && view.reason && !detecting
        ? t("settings.model.refreshFailed")
        : null;
  const contextFailure = detecting
    ? undefined
    : detectionFailure(entry.contextDiscovery.reason);
  const contextNote =
    contextFailure && contextFailure !== status
      ? t("settings.model.contextFailure", { error: contextFailure })
      : undefined;
  const notes = [note, contextNote].filter(Boolean).join(" ");
  const detect = (
    <>
      {detecting ? (
        <Spinner size={12} label={t("settings.model.detectEffort")} />
      ) : null}
      <button type="button" className="ohb-text-button" onClick={props.onProbe}>
        {t("settings.model.again")}
      </button>
    </>
  );
  const notesLine = notes ? <p className="ohb-field-note">{notes}</p> : null;
  const first = control.showSwitch ? "switch" : "effort";
  const effortError = props.unavailable
    ? t("settings.model.chooseEffort")
    : first === "effort"
      ? props.probeError
      : null;
  return (
    <>
      {control.showSwitch ? (
        <FieldRow
          id={switchId}
          label={t("settings.model.thinking")}
          error={props.probeError ?? undefined}
        >
          <div className="ohb-thinking-row">
            <button
              id={switchId}
              type="button"
              role="switch"
              className="ohb-switch"
              aria-checked={control.thinkingOn}
              aria-describedby={
                props.probeError ? fieldErrorId(switchId) : undefined
              }
              onClick={() => {
                props.onThinking(!control.thinkingOn);
              }}
            >
              <span className="ohb-switch-thumb" aria-hidden="true" />
            </button>
            {detect}
          </div>
          {notesLine}
        </FieldRow>
      ) : null}
      {first === "effort" || select ? (
        <FieldRow
          id={props.id}
          label={t("settings.model.effort")}
          error={effortError ?? undefined}
        >
          <div className="ohb-thinking-row">
            {select ? (
              <select
                id={props.id}
                className="ohb-settings-select"
                aria-describedby={
                  effortError ? fieldErrorId(props.id) : undefined
                }
                value={props.effort}
                onChange={(event) => {
                  props.onEffort(event.target.value);
                }}
              >
                <option value="">
                  {view.default?.effort
                    ? t("settings.model.defaultLevel", {
                        level: view.default.effort,
                      })
                    : t("settings.model.default")}
                </option>
                {props.unavailable ? (
                  <option value={props.effort} disabled>
                    {props.effort} {t("settings.model.unavailable")}
                  </option>
                ) : null}
                {control.efforts.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
            ) : (
              <span id={props.id} className="ohb-thinking-status" role="status">
                {status}
              </span>
            )}
            {first === "effort" ? detect : null}
          </div>
          {first === "effort" ? notesLine : null}
        </FieldRow>
      ) : null}
    </>
  );
}

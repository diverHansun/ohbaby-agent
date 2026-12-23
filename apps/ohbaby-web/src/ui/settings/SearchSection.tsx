import { useI18n } from "../../i18n/index.js";
import { ArrowUpRight } from "lucide-react";
import type { UiSettingsSearch } from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useId, useState } from "react";
import { isDaemonRequestError } from "../../api/daemon/http.js";
import type { SettingsLayer } from "../../runtime/settings-layer.js";
import { FieldRow, fieldErrorId, MoreOptions } from "./FieldRow.js";
import {
  searchErrorsFrom,
  searchFormFrom,
  searchUpdateRequest,
  validateSearchForm,
  type SearchErrors,
  type SearchField,
  type SearchForm,
} from "./search-form.js";
import { SecretField } from "./SecretField.js";
import { SectionHeader, SectionStatus } from "./SectionFrame.js";
import { errorText, useSettingsResource } from "./useSettingsResource.js";

const TAVILY_KEY_URL = "https://app.tavily.com";

/**
 * Web search: one form (03 §4.7). A line under the title names Tavily and
 * links to its key page. The API key shows Configured or Not set; search
 * depth, max results and topic sit below it, and More options holds the
 * timeout, Base URL and key variable. Only changed fields are sent, and
 * Save goes back to disabled on success.
 */
export function SearchSection(props: {
  readonly settings: SettingsLayer;
  readonly visible: boolean;
}): ReactElement {
  const { t } = useI18n();
  const resource = useSettingsResource(props.settings, "search", props.visible);
  return (
    <section
      className="ohb-settings-section"
      aria-label={t("settings.webSearch")}
    >
      <SectionHeader title={t("settings.webSearch")} />
      <p className="ohb-settings-intro">
        {t("settings.search.tavily")}{" "}
        <a
          className="ohb-settings-link"
          href={TAVILY_KEY_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("settings.search.getKey")}
          <ArrowUpRight aria-hidden="true" size={13} />
        </a>
      </p>
      <SectionStatus resource={resource} />
      {resource.data ? (
        <SearchFormView settings={props.settings} saved={resource.data} />
      ) : null}
    </section>
  );
}

function SearchFormView(props: {
  readonly settings: SettingsLayer;
  readonly saved: UiSettingsSearch;
}): ReactElement {
  const { t } = useI18n();
  const baseId = useId();
  const saved = searchFormFrom(props.saved);
  // Untouched forms follow rereads. Once editing starts, keep the original
  // baseline so another window's changes never become part of our patch.
  const [draft, setDraft] = useState<{
    readonly form: SearchForm;
    readonly baseline: SearchForm;
  } | null>(null);
  const [serverErrors, setServerErrors] = useState<SearchErrors>({});
  const [moreOpen, setMoreOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const form = draft?.form ?? saved;
  const baseline = draft?.baseline ?? saved;
  const localErrors = validateSearchForm(form, baseline);
  const patch = searchUpdateRequest(form, baseline);
  const savable =
    !saving &&
    Object.keys(localErrors).length === 0 &&
    Object.keys(patch).length > 0;
  const errorFor = (field: SearchField): string | undefined =>
    serverErrors[field] ?? (draft ? localErrors[field] : undefined);
  const id = (field: SearchField): string => `${baseId}-${field}`;
  const set = <F extends keyof SearchForm>(
    field: F,
    value: SearchForm[F],
  ): void => {
    setDraft((current) => ({
      form: { ...(current?.form ?? saved), [field]: value },
      baseline: current?.baseline ?? saved,
    }));
    setServerErrors({});
  };

  const save = async (): Promise<void> => {
    if (!savable) return;
    setSaving(true);
    setServerErrors({});
    try {
      await props.settings.updateSearch(patch);
      setDraft(null);
    } catch (error) {
      setServerErrors(
        isDaemonRequestError(error) && error.code === "VALIDATION_FAILED"
          ? searchErrorsFrom(error.fields, t("settings.fieldsInvalid"))
          : { form: errorText(error) },
      );
    } finally {
      setSaving(false);
    }
  };

  const text = (
    field: "apiKeyEnv" | "baseUrl" | "maxResults" | "timeout",
    type = "text",
  ): ReactElement => {
    const error = errorFor(field);
    return (
      <input
        id={id(field)}
        className="ohb-settings-input"
        type={type}
        inputMode={type === "number" ? "numeric" : undefined}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? fieldErrorId(id(field)) : undefined}
        value={form[field]}
        onChange={(event) => {
          set(field, event.target.value);
        }}
      />
    );
  };

  return (
    <form
      className="ohb-settings-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <fieldset className="ohb-settings-form-fields" disabled={saving}>
        <FieldRow
          id={id("apiKey")}
          label={t("settings.apiKey")}
          error={errorFor("apiKey")}
        >
          <SecretField
            id={id("apiKey")}
            configured={props.saved.apiKeyConfigured}
            value={form.secret}
            onChange={(next) => {
              set("secret", next);
            }}
          />
        </FieldRow>
        <FieldRow
          id={id("searchDepth")}
          label={t("settings.search.depth")}
          error={errorFor("searchDepth")}
        >
          <select
            id={id("searchDepth")}
            className="ohb-settings-select"
            value={form.searchDepth}
            onChange={(event) => {
              set(
                "searchDepth",
                event.target.value as SearchForm["searchDepth"],
              );
            }}
          >
            <option value="basic">{t("settings.search.basic")}</option>
            <option value="advanced">{t("settings.search.advanced")}</option>
          </select>
        </FieldRow>
        <FieldRow
          id={id("maxResults")}
          label={t("settings.search.maxResults")}
          hint="1–20"
          error={errorFor("maxResults")}
        >
          {text("maxResults", "number")}
        </FieldRow>
        <FieldRow
          id={id("topic")}
          label={t("settings.search.topic")}
          error={errorFor("topic")}
        >
          <select
            id={id("topic")}
            className="ohb-settings-select"
            value={form.topic}
            onChange={(event) => {
              set("topic", event.target.value as SearchForm["topic"]);
            }}
          >
            <option value="general">{t("settings.general")}</option>
            <option value="news">{t("settings.search.news")}</option>
            <option value="finance">{t("settings.search.finance")}</option>
          </select>
        </FieldRow>
        <MoreOptions
          open={
            moreOpen ||
            (["timeout", "baseUrl", "apiKeyEnv"] as const).some(
              (field) => errorFor(field) !== undefined,
            )
          }
          onToggle={() => {
            setMoreOpen((open) => !open);
          }}
        >
          <FieldRow
            id={id("timeout")}
            label={t("settings.timeout")}
            hint={t("settings.seconds")}
            error={errorFor("timeout")}
          >
            {text("timeout", "number")}
          </FieldRow>
          <FieldRow
            id={id("baseUrl")}
            label={t("settings.baseUrl")}
            error={errorFor("baseUrl")}
          >
            {text("baseUrl", "url")}
          </FieldRow>
          <FieldRow
            id={id("apiKeyEnv")}
            label={t("settings.keyVariable")}
            error={errorFor("apiKeyEnv")}
          >
            {text("apiKeyEnv")}
          </FieldRow>
        </MoreOptions>
        <div className="ohb-settings-form-footer">
          <span className="ohb-settings-form-status" role="alert">
            {serverErrors.form}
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
  );
}

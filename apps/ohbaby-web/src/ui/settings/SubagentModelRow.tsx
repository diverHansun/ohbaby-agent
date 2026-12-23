import { useI18n } from "../../i18n/index.js";
import type { UiReasoningConfig, UiSettingsModels } from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useId, useState } from "react";
import { isDaemonRequestError } from "../../api/daemon/http.js";
import type { SettingsLayer } from "../../runtime/settings-layer.js";
import { Spinner } from "../shared/Spinner.js";
import {
  modelTitle,
  reasoningControlState,
  subagentThinking,
} from "./model-form.js";
import { errorText } from "./useSettingsResource.js";

interface Choice {
  /** `""` is Follow chat. */
  readonly id: string;
  /** The subagent's own preference; `null` follows the model entry (D2). */
  readonly reasoning: UiReasoningConfig | null;
}

/**
 * The one global subagent model (subagent-model 00 D3, D5): Follow chat or any
 * complete entry, then its Thinking switch and Reasoning Effort, shown by the
 * same rules as the model's own settings (subagent-reasoning-config D1). Each
 * change saves at once, like Set as default.
 */
export function SubagentModelRow(props: {
  readonly settings: SettingsLayer;
  readonly models: UiSettingsModels;
  readonly onSetup: (id: string) => void;
  readonly onMissing: () => void;
}): ReactElement {
  const { t } = useI18n();
  const { models } = props;
  const baseId = useId();
  const subagent = models.subagent;
  const saved: Choice = {
    id: subagent?.id ?? "",
    reasoning: subagent?.reasoning ?? null,
  };
  const [pending, setPending] = useState<Choice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shown = pending ?? saved;
  const needsSetup = subagent !== null && !subagent.configurationComplete;
  const entry = models.models.find(
    (model) => model.id === shown.id && model.configurationComplete,
  );
  const busy = pending !== null;

  const save = async (next: Choice): Promise<void> => {
    setPending(next);
    setError(null);
    try {
      await props.settings.selectSubagentModel({
        id: next.id === "" ? null : next.id,
        ...(next.reasoning ? { reasoning: next.reasoning } : {}),
      });
    } catch (failure) {
      if (isDaemonRequestError(failure)) {
        if (failure.code === "MODEL_CONFIG_INCOMPLETE") {
          props.onSetup(next.id);
          return;
        }
        if (failure.code === "MODEL_NOT_FOUND") {
          props.onMissing();
          return;
        }
      }
      setError(
        t("settings.subagent.saveFailed", { error: errorText(failure) }),
      );
    } finally {
      setPending(null);
    }
  };

  let reasoning: ReactElement | null = null;
  if (entry) {
    const view = entry.reasoning;
    const own = shown.reasoning;
    // "Model default (X)": the entry's preference over the capability default.
    const follow: UiReasoningConfig = {
      ...view.default,
      ...entry.reasoningDefault,
    };
    // An own choice replaces the entry's whole; a missing effort is the
    // capability default, as the server resolves it (D2).
    const effort = own ? (own.effort ?? view.default?.effort) : follow.effort;
    const value: UiReasoningConfig = {
      enabled: (own ?? follow).enabled !== false,
      ...(effort === undefined ? {} : { effort }),
    };
    // A stale Off keeps the switch where the model can't turn thinking off.
    const staleOff =
      entry.reasoningDefault?.enabled === false ||
      (subagent?.id === entry.id && subagent.reasoning?.enabled === false);
    const control = reasoningControlState(
      view,
      staleOff ? { enabled: false } : undefined,
      value,
    );
    // Turned on, it stays on: the server rejects Off there (D8).
    const lockedOn = control.thinkingOn && view.supportsDisabled !== true;
    const selected = own ? (effort ?? "") : "";
    const unavailable = own ? control.unavailableEffort : undefined;
    const switchId = `${baseId}-thinking`;
    if (control.showSwitch || control.showEffort || own) {
      reasoning = (
        <span className="ohb-subagent-reasoning">
          {control.showSwitch ? (
            <>
              <label className="ohb-subagent-thinking" htmlFor={switchId}>
                {t("settings.model.thinking")}
              </label>
              <button
                id={switchId}
                type="button"
                role="switch"
                className="ohb-switch"
                aria-label={t("settings.subagent.thinking")}
                aria-checked={control.thinkingOn}
                aria-disabled={busy ? true : undefined}
                disabled={lockedOn}
                title={
                  lockedOn ? t("settings.subagent.cannotDisable") : undefined
                }
                onClick={() => {
                  if (busy) return;
                  void save({
                    id: shown.id,
                    reasoning: subagentThinking(
                      view,
                      effort,
                      !control.thinkingOn,
                    ),
                  });
                }}
              >
                <span className="ohb-switch-thumb" aria-hidden="true" />
              </button>
            </>
          ) : null}
          {own && !control.showEffort ? (
            <button
              type="button"
              className="ohb-text-button"
              disabled={busy}
              onClick={() => {
                void save({ id: shown.id, reasoning: null });
              }}
            >
              {t("settings.subagent.useDefault")}
            </button>
          ) : null}
          {control.showEffort ? (
            <select
              id={`${baseId}-level`}
              className="ohb-settings-select ohb-ghost-select"
              aria-label={t("settings.subagent.effort")}
              disabled={busy}
              value={selected}
              onChange={(event) => {
                const level = event.target.value;
                void save({
                  id: shown.id,
                  reasoning:
                    level === "" ? null : { enabled: true, effort: level },
                });
              }}
            >
              <option value="">
                {follow.enabled === false
                  ? t("settings.model.defaultLevel", {
                      level: t("settings.off"),
                    })
                  : follow.effort
                    ? t("settings.model.defaultLevel", { level: follow.effort })
                    : t("settings.model.default")}
              </option>
              {unavailable ? (
                <option value={unavailable} disabled>
                  {unavailable} {t("settings.model.unavailable")}
                </option>
              ) : null}
              {control.efforts.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          ) : null}
        </span>
      );
    }
  }

  const titleId = `${baseId}-title`;
  return (
    <section className="ohb-settings-subsection" aria-labelledby={titleId}>
      <h3 id={titleId} className="ohb-settings-subsection-title">
        Subagent
      </h3>
      <p className="ohb-settings-intro">{t("settings.subagent.hint")}</p>
      <div className="ohb-subagent-controls">
        <select
          id={`${baseId}-model`}
          className="ohb-settings-select ohb-ghost-select"
          aria-label={t("settings.subagent.label")}
          disabled={busy}
          value={shown.id}
          onChange={(event) => {
            void save({ id: event.target.value, reasoning: null });
          }}
        >
          <option value="">{t("settings.subagent.follow")}</option>
          {needsSetup ? (
            <option value={subagent.id} disabled>
              {modelTitle(subagent)} {t("settings.subagent.setup")}
            </option>
          ) : null}
          {models.models
            .filter((model) => model.configurationComplete)
            .map((model) => (
              <option key={model.id} value={model.id}>
                {modelTitle(model)}
              </option>
            ))}
        </select>
        {needsSetup && !busy ? (
          <button
            type="button"
            className="ohb-text-button"
            onClick={() => {
              props.onSetup(subagent.id);
            }}
          >
            {t("settings.models.needsSetup")}
          </button>
        ) : null}
        {reasoning}
        {busy ? (
          <Spinner size={12} label={t("settings.subagent.saving")} />
        ) : null}
      </div>
      {error ? (
        <p className="ohb-settings-row-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

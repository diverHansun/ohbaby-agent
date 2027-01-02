import { DEFAULT_CONTEXT_WINDOW_TOKENS } from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useLayoutEffect, useRef } from "react";
import { getLocale, useI18n } from "../../i18n/index.js";
import { FieldRow, fieldErrorId } from "./FieldRow.js";
import {
  autoCompactChoice,
  autoCompactPresets,
  autoCompactTrigger,
  tokenOverride,
  type ModelForm,
} from "./model-form.js";

/**
 * When to compact history, without changing the model's context window: Auto
 * follows that window, the rest is a fixed token count. Presets need a known
 * window, so the built-in default is never presented as a detected one. On
 * Custom the number is typed over the select, whose arrow stays clickable.
 */
export function AutoCompactField(props: {
  readonly id: string;
  readonly form: ModelForm;
  /** Typed or detected; absent when only the built-in default applies. */
  readonly knownContextWindowTokens: number | undefined;
  /** False while the value can't be saved, even before `error` shows. */
  readonly valid: boolean;
  readonly error?: string;
  readonly onChange: (value: string, custom: boolean) => void;
}): ReactElement {
  const { t } = useI18n();
  const { form, id, knownContextWindowTokens: known } = props;
  const value = form.autoCompactWindowTokens;
  const presets = autoCompactPresets(known);
  const choice = autoCompactChoice(form, presets);
  const customInput = useRef<HTMLInputElement>(null);
  // Only choosing Custom moves focus; opening a saved number doesn't.
  const focusCustom = useRef(false);
  useLayoutEffect(() => {
    if (!focusCustom.current) return;
    focusCustom.current = false;
    customInput.current?.focus();
    customInput.current?.select();
  }, [choice]);
  const contextWindow = known ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const chosen = tokenOverride(value) ?? contextWindow;
  const amount = (count: number): { readonly amount: string } => ({
    amount: count.toLocaleString(getLocale()),
  });
  const notes = [
    props.valid &&
      t(
        "settings.model.autoCompactTrigger",
        amount(autoCompactTrigger(Math.min(chosen, contextWindow))),
      ),
    props.valid &&
      chosen > contextWindow &&
      t("settings.model.autoCompactCapped", amount(contextWindow)),
    known === undefined &&
      t("settings.model.autoCompactFallback", amount(contextWindow)),
    choice === "custom" && t("settings.model.autoCompactSmall"),
  ].filter(Boolean);
  const noteId = `${id}-note`;
  const describedBy = props.error ? `${fieldErrorId(id)} ${noteId}` : noteId;
  return (
    <FieldRow
      id={id}
      label={t("settings.model.autoCompact")}
      hint={t("settings.model.unit")}
      error={props.error}
    >
      <div className="ohb-auto-compact">
        {choice === "custom" ? (
          <input
            ref={customInput}
            className="ohb-settings-input"
            type="text"
            inputMode="numeric"
            pattern="[1-9][0-9]*"
            autoComplete="off"
            spellCheck={false}
            aria-label={t("settings.model.autoCompactInput")}
            aria-invalid={props.error ? true : undefined}
            aria-describedby={describedBy}
            value={value}
            onChange={(event) => {
              // Stay on Custom while typing, even through a preset's number.
              props.onChange(event.target.value, true);
            }}
          />
        ) : null}
        <select
          id={id}
          className="ohb-settings-select"
          aria-describedby={describedBy}
          value={choice}
          onChange={(event) => {
            const next = event.target.value;
            focusCustom.current = next === "custom";
            if (next === "custom") props.onChange(value, true);
            else props.onChange(next === "auto" ? "" : next, false);
          }}
        >
          <option value="auto">{t("status.auto")}</option>
          {presets.map((preset) => (
            <option key={preset} value={preset}>
              {preset / 1_000}K
            </option>
          ))}
          <option value="custom">
            {t("settings.model.autoCompactCustom")}
          </option>
        </select>
      </div>
      <p id={noteId} className="ohb-field-note">
        {notes.join(" ")}
      </p>
    </FieldRow>
  );
}

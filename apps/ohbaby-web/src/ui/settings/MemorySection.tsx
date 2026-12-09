import type { ReactElement } from "react";
import { useId, useState } from "react";
import type { SettingsLayer } from "../../runtime/settings-layer.js";
import { fieldErrorId } from "./FieldRow.js";
import { SectionHeader, SectionStatus } from "./SectionFrame.js";
import { errorText, useSettingsResource } from "./useSettingsResource.js";

const RECALL_DESCRIPTION =
  "After a session has been compacted twice, the agent can look back at its earlier work. Takes effect the next time the agent starts working.";

/**
 * Memory: one switch for session recall (history recall display F10-F11).
 * A click saves at once; the switch shows its new state while the save runs
 * and springs back, with the reason below, if it fails.
 */
export function MemorySection(props: {
  readonly settings: SettingsLayer;
  readonly visible: boolean;
}): ReactElement {
  const resource = useSettingsResource(
    props.settings,
    "history",
    props.visible,
  );
  return (
    <section className="ohb-settings-section" aria-label="Memory">
      <SectionHeader title="Memory" />
      <SectionStatus resource={resource} />
      {resource.data ? (
        <SessionRecallRow
          settings={props.settings}
          saved={resource.data.enabled}
        />
      ) : null}
    </section>
  );
}

function SessionRecallRow(props: {
  readonly settings: SettingsLayer;
  readonly saved: boolean;
}): ReactElement {
  const id = useId();
  const labelId = `${id}-label`;
  const descriptionId = `${id}-description`;
  const errorId = fieldErrorId(id);
  // The value being saved, shown until the server answers.
  const [saving, setSaving] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const enabled = saving ?? props.saved;

  const toggle = async (): Promise<void> => {
    if (saving !== null) return;
    const next = !enabled;
    setSaving(next);
    setError(null);
    try {
      await props.settings.updateHistory({ enabled: next });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="ohb-memory-row">
      <div className="ohb-memory-text">
        <span id={labelId} className="ohb-memory-label">
          Session recall
        </span>
        <p id={descriptionId} className="ohb-memory-description">
          {RECALL_DESCRIPTION}
        </p>
        {error ? (
          <p id={errorId} className="ohb-field-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      {/* aria-disabled rather than disabled, so focus stays on the switch. */}
      <button
        type="button"
        role="switch"
        className="ohb-switch"
        aria-checked={enabled}
        aria-labelledby={labelId}
        aria-describedby={error ? `${descriptionId} ${errorId}` : descriptionId}
        aria-disabled={saving === null ? undefined : true}
        onClick={() => {
          void toggle();
        }}
      >
        <span className="ohb-switch-thumb" aria-hidden="true" />
      </button>
    </div>
  );
}

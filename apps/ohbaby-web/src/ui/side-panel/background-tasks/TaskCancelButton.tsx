import { useI18n } from "../../../i18n/index.js";
import type { ReactElement } from "react";

/**
 * A plain text button (README D2): background tasks can only be cancelled, so
 * it says so instead of showing a stop square or a pill. It keeps its width
 * while it reads `Cancelling…`.
 */
export function TaskCancelButton(props: {
  readonly title: string;
  readonly cancelling: boolean;
  readonly onCancel: () => void;
}): ReactElement {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="ohb-bgtask-cancel"
      disabled={props.cancelling}
      aria-label={
        props.cancelling
          ? t("panel.tasks.cancelling", { name: props.title })
          : t("panel.tasks.cancel", { name: props.title })
      }
      onClick={(event) => {
        event.stopPropagation();
        props.onCancel();
      }}
    >
      {/* Both labels share one grid cell, so the width never changes (04 §1.1). */}
      <span className="ohb-bgtask-cancel-labels" aria-hidden="true">
        <span className={props.cancelling ? "is-hidden" : undefined}>
          {t("common.cancel")}
        </span>
        <span className={props.cancelling ? undefined : "is-hidden"}>
          {t("panel.tasks.busy")}
        </span>
      </span>
    </button>
  );
}

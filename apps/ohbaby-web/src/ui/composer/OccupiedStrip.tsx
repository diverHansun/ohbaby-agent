import { useI18n } from "../../i18n/index.js";
import type { ReactElement } from "react";

/**
 * Tucked behind the input card while another window runs this chat. It has no
 * action: the draft stays editable and the strip leaves on its own. `nudge`
 * counts blocked send attempts; each one replays a short shake as the answer.
 */
export function OccupiedStrip(props: {
  readonly occupied: boolean;
  readonly nudge: number;
}): ReactElement | null {
  const { t } = useI18n();
  if (!props.occupied) return null;
  return (
    <div className="ohb-occupied-strip" role="status">
      <span
        className={`ohb-occupied-strip-body${props.nudge > 0 ? " is-nudged" : ""}`}
        key={props.nudge}
      >
        <span aria-hidden="true" className="ohb-occupied-strip-dot" />
        <span>{t("session.occupied")}</span>
      </span>
    </div>
  );
}

import { CircleArrowUp } from "lucide-react";
import type { ReactElement } from "react";
import {
  openUpdateWindow,
  updateLabel,
  updatePercent,
  useDesktopUpdate,
} from "../update/desktop-update.js";

const RADIUS = 6;
const LENGTH = 2 * Math.PI * RADIUS;

/** The desktop update line above Settings; takes no room without an update. */
export function SidebarUpdate(): ReactElement | null {
  const state = useDesktopUpdate();
  const label = state && updateLabel(state);
  if (!label) return null;
  return (
    <button
      type="button"
      className="ohb-sidebar-nav-item ohb-sidebar-update"
      onClick={openUpdateWindow}
    >
      {state.status === "downloading" ? (
        <svg
          className="ohb-update-ring"
          aria-hidden="true"
          width={15}
          height={15}
          viewBox="0 0 15 15"
        >
          <circle
            className="ohb-update-ring-track"
            cx={7.5}
            cy={7.5}
            r={RADIUS}
          />
          <circle
            className="ohb-update-ring-value"
            cx={7.5}
            cy={7.5}
            r={RADIUS}
            strokeDasharray={LENGTH}
            strokeDashoffset={LENGTH * (1 - updatePercent(state) / 100)}
          />
        </svg>
      ) : (
        <CircleArrowUp aria-hidden="true" size={15} />
      )}
      <span>{label}</span>
    </button>
  );
}

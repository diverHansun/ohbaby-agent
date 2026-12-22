import type { ReactElement } from "react";
import { Spinner } from "../shared/Spinner.js";
import {
  SIDE_PAGES,
  type LaunchableKind,
  type ServerPageKind,
} from "./side-pages.js";

/**
 * The page grid (03 §4.9, README D39), shown in a New tab and when the panel
 * has no tabs. Terminals and side chats wait for the server: their tile spins
 * and the others are dimmed until the tab opens or the request fails.
 */
export function SidePanelLauncher(props: {
  readonly kinds: readonly LaunchableKind[];
  readonly creating?: ServerPageKind;
  /** Why a page cannot be opened now. */
  readonly unavailable: (kind: LaunchableKind) => string | undefined;
  readonly onOpen: (kind: LaunchableKind) => void;
}): ReactElement {
  const { creating } = props;
  return (
    <div className="ohb-side-panel-launcher">
      <div className="ohb-side-panel-launcher-grid">
        {props.kinds.map((kind) => {
          const { title, description, icon: Icon } = SIDE_PAGES[kind];
          const reason = props.unavailable(kind);
          const busy = kind === creating;
          return (
            <button
              key={kind}
              type="button"
              title={reason ?? description}
              // The busy tile stays enabled, so it keeps the focus.
              aria-busy={busy || undefined}
              disabled={
                !busy && (creating !== undefined || reason !== undefined)
              }
              onClick={() => {
                if (!busy) props.onOpen(kind);
              }}
            >
              <span className="ohb-side-panel-launcher-top">
                <Icon aria-hidden="true" size={18} strokeWidth={1.75} />
                {busy ? <Spinner label={`Opening ${title}`} /> : null}
              </span>
              <span>{title}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

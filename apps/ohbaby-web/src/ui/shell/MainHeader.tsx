import { t } from "../../i18n/index.js";
import { PanelLeft, PanelRight } from "lucide-react";
import type { ReactElement } from "react";
import {
  type HeaderModel,
  isConnectionAbnormal,
} from "../session/selectors.js";
import { ContextUsageControl } from "../shared/ContextUsage.js";
import { IconButton } from "../shared/IconButton.js";
import { Spinner } from "../shared/Spinner.js";

/**
 * Top bar of the main area: sidebar toggle when the sidebar is closed,
 * the chat title, context usage and the right panel's
 * toggle. Connection state is
 * shown only when a folder's instance exists and is not healthy (D6); with no
 * folder open there is nothing to connect to, so nothing is shown.
 */
export function MainHeader(props: {
  readonly sidebarOpen: boolean;
  readonly onOpenSidebar: () => void;
  readonly title?: string;
  readonly header: HeaderModel;
  readonly hasClient: boolean;
  readonly sessionId: string | null;
  readonly onRequestContextUsage?: () => void;
  /** The right panel's toggle; shown while the panel is closed, like the sidebar's. */
  readonly sidePanelOpen?: boolean;
  readonly onOpenSidePanel?: () => void;
}): ReactElement {
  const CONNECTION_LABELS: Partial<
    Record<HeaderModel["connectionKind"], string>
  > = {
    connecting: t("shell.connecting"),
    reconnecting: t("shell.reconnecting"),
    resyncing: t("shell.syncing"),
    disconnected: t("shell.disconnected"),
  };
  const abnormal =
    props.hasClient && isConnectionAbnormal(props.header.connectionKind);
  return (
    <header className="ohb-main-header">
      {props.sidebarOpen ? null : (
        <IconButton label={t("shell.sidebar")} onClick={props.onOpenSidebar}>
          <PanelLeft aria-hidden="true" size={15} />
        </IconButton>
      )}
      {props.title ? (
        <div className="ohb-main-header-title">
          <span className="ohb-main-header-name">{props.title}</span>
        </div>
      ) : (
        <div className="ohb-main-header-title" />
      )}
      <div className="ohb-main-header-meta">
        {abnormal ? (
          <span
            className={`ohb-connection-state ohb-connection-${props.header.connectionKind}`}
            role="status"
          >
            {props.header.connectionKind === "disconnected" ? null : (
              <Spinner size={11} />
            )}
            {CONNECTION_LABELS[props.header.connectionKind]}
          </span>
        ) : null}
        {props.sessionId ? (
          <ContextUsageControl
            onRequestUsage={props.onRequestContextUsage}
            sessionId={props.sessionId}
            usage={props.header.contextWindowUsage}
          />
        ) : null}
        {props.onOpenSidePanel && !props.sidePanelOpen ? (
          <IconButton
            label={t("shell.panel")}
            data-side-panel-toggle=""
            onClick={props.onOpenSidePanel}
          >
            <PanelRight aria-hidden="true" size={15} />
          </IconButton>
        ) : null}
      </div>
    </header>
  );
}

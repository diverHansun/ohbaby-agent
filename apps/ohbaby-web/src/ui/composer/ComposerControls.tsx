import { useI18n } from "../../i18n/index.js";
import { ArrowUp, LoaderCircle, Square } from "lucide-react";
import type { UiReasoningConfig, UiSession, UiSettingsModel } from "ohbaby-sdk";
import type { ReactElement, ReactNode } from "react";
import {
  useReasoning,
  type ReasoningClient,
  type ReasoningState,
} from "./useReasoning.js";

/**
 * Bottom row inside the composer card: permission control on the left; the
 * model button (which also carries Reasoning Effort, D37) and the round send
 * (or Stop) button on the right (D22). Below 640px CSS swaps the permission
 * control for one More menu (D29).
 */
export function ComposerControls(props: {
  readonly client: ReasoningClient;
  readonly saveReasoning?: ReasoningClient["updateSessionReasoning"];
  readonly session: UiSession | null;
  /** The settings entry this chat's next turn uses, once the list loads. */
  readonly modelEntry?: UiSettingsModel;
  readonly permissionControl: ReactNode;
  /** The model menu, given this chat's Reasoning Effort; absent while no settings are reachable. */
  readonly modelControl?: (reasoning: ReasoningState) => ReactNode;
  readonly onReasoningChange: (
    reasoning: UiReasoningConfig | undefined,
  ) => void;
  readonly showStop: boolean;
  readonly stopLabel?: string;
  readonly canStop: boolean;
  readonly onStop: () => void;
  readonly canSend: boolean;
  readonly sendLabel: string;
  readonly admitting: boolean;
  readonly onSend: () => void;
  /** The attach-images button, first in the row. */
  readonly attachControl?: ReactNode;
}): ReactElement {
  const { t } = useI18n();
  const reasoning = useReasoning(
    props.client,
    props.session,
    props.onReasoningChange,
    props.modelEntry,
    props.saveReasoning,
  );
  return (
    <div className="ohb-composer-bar">
      {props.attachControl}
      {props.permissionControl}
      <div className="ohb-composer-bar-spacer" />
      {props.modelControl?.(reasoning)}
      {props.showStop ? (
        <button
          aria-busy={props.stopLabel !== undefined}
          aria-label={props.stopLabel ?? t("composer.stop")}
          className="ohb-stop-button"
          disabled={props.stopLabel !== undefined || !props.canStop}
          onClick={props.onStop}
          title={props.stopLabel ?? t("composer.stop")}
          type="button"
        >
          {props.stopLabel ? (
            <LoaderCircle
              aria-hidden="true"
              className="ohb-stop-pending"
              size={14}
            />
          ) : (
            <Square size={10} fill="currentColor" />
          )}
        </button>
      ) : (
        <button
          aria-busy={props.admitting}
          aria-label={props.sendLabel}
          className="ohb-send-button"
          disabled={!props.canSend}
          onClick={props.onSend}
          title={props.sendLabel}
          type="button"
        >
          {props.admitting ? (
            <LoaderCircle
              aria-hidden="true"
              className="ohb-send-spinner"
              size={14}
            />
          ) : (
            <ArrowUp size={15} />
          )}
        </button>
      )}
    </div>
  );
}

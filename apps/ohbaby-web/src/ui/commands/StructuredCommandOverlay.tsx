import { useI18n, t } from "../../i18n/index.js";
import { X } from "lucide-react";
import type { UiBackendClient, UiGoal } from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useEffect, useRef } from "react";
import { CompactOverlayBody } from "./CompactOverlay.js";
import {
  DEFAULT_GOAL_PANEL_INTENT,
  GoalOverlayBody,
  type GoalPanelIntent,
  type ExecuteGoalCommand,
} from "./GoalControl.js";
import { type SlashPaletteItem } from "./slashCommands.js";

type StructuredOverlayKind = "compact" | "goal";

export interface StructuredCommandRequest {
  readonly item: SlashPaletteItem;
  readonly text: string;
}

export interface StructuredOverlayState {
  readonly commandLabel: string;
  readonly goalIntent?: GoalPanelIntent;
  readonly kind: StructuredOverlayKind;
}

export function StructuredCommandOverlay(props: {
  readonly client: Pick<UiBackendClient, "getContextWindowUsage">;
  readonly compacting: boolean;
  readonly onClose: () => void;
  readonly onCompact: (sessionId: string, instructions?: string) => void;
  readonly onExecuteSlashCommand: ExecuteGoalCommand;
  readonly overlay: StructuredOverlayState;
  readonly sessionId: string | undefined;
  readonly activeGoal: UiGoal | null;
}): ReactElement {
  const { t } = useI18n();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (dialogRef.current?.contains(document.activeElement)) {
      return;
    }
    closeButtonRef.current?.focus();
  }, [props.overlay.kind]);
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return (): void => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [props.onClose]);

  return (
    <div
      className="ohb-command-modal-layer ohb-structured-overlay"
      onClick={props.onClose}
      role="presentation"
    >
      <section
        aria-label={structuredOverlayTitle(props.overlay.kind)}
        aria-modal="true"
        className="ohb-command-modal ohb-structured-dialog"
        onClick={(event) => {
          event.stopPropagation();
        }}
        ref={dialogRef}
        role="dialog"
      >
        <header className="ohb-command-modal-header">
          <h2>{structuredOverlayTitle(props.overlay.kind)}</h2>
          <button
            aria-label={t("common.close")}
            onClick={props.onClose}
            ref={closeButtonRef}
            title={t("common.close")}
            type="button"
          >
            <X aria-hidden="true" size={16} />
          </button>
        </header>
        {props.overlay.kind === "goal" ? (
          <GoalOverlayBody
            intent={props.overlay.goalIntent ?? DEFAULT_GOAL_PANEL_INTENT}
            onExecuteSlashCommand={props.onExecuteSlashCommand}
            sessionId={props.sessionId}
            activeGoal={props.activeGoal}
          />
        ) : (
          <CompactOverlayBody
            client={props.client}
            compacting={props.compacting}
            onCompact={(sessionId, instructions) => {
              props.onCompact(sessionId, instructions);
              props.onClose();
            }}
            sessionId={props.sessionId}
          />
        )}
      </section>
    </div>
  );
}

export function structuredOverlayKindForAction(
  action: SlashPaletteItem["action"],
): StructuredOverlayKind | null {
  switch (action) {
    case "compactSession":
      return "compact";
    case "executeCommand":
      return null;
    case "openGoalPanel":
      return "goal";
  }
}

function structuredOverlayTitle(kind: StructuredOverlayKind): string {
  switch (kind) {
    case "compact":
      return t("commands.contextCompact");
    case "goal":
      return t("commands.goal");
  }
}

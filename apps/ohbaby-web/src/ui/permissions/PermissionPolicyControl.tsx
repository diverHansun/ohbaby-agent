import { permissionLevelLabel } from "../../api/daemon/status-settings.js";
import {
  Check,
  Ellipsis,
  Hand,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
} from "lucide-react";
import type { UiPermissionLevel } from "ohbaby-sdk";
import type { MouseEvent, ReactElement } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "../shared/IconButton.js";
import { Menu, type MenuAnchor } from "../shared/Menu.js";

function FullAccessConfirmDialog(props: {
  readonly onConfirm: () => void;
  readonly onDismiss: () => void;
}): ReactElement {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  useLayoutEffect(() => {
    confirmRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const app = document.querySelector(".ohb-shell");
    const wasInert = app?.hasAttribute("inert") ?? false;
    app?.setAttribute("inert", "");
    return (): void => {
      if (!wasInert) {
        app?.removeAttribute("inert");
      }
    };
  }, []);

  return createPortal(
    <div
      className="ohb-full-access-layer"
      onClick={props.onDismiss}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          props.onDismiss();
          return;
        }
        if (event.key !== "Tab") {
          return;
        }
        if (event.shiftKey && document.activeElement === cancelRef.current) {
          event.preventDefault();
          confirmRef.current?.focus();
        } else if (
          !event.shiftKey &&
          document.activeElement === confirmRef.current
        ) {
          event.preventDefault();
          cancelRef.current?.focus();
        }
      }}
      role="presentation"
    >
      <section
        aria-describedby="ohb-full-access-description"
        aria-labelledby="ohb-full-access-title"
        aria-modal="true"
        className="ohb-full-access-dialog"
        onClick={(event) => {
          event.stopPropagation();
        }}
        role="dialog"
      >
        <div className="ohb-full-access-heading">
          <span aria-hidden="true" className="ohb-full-access-icon">
            <ShieldAlert size={18} />
          </span>
          <h2 id="ohb-full-access-title">Enable full access?</h2>
        </div>
        <p id="ohb-full-access-description">
          When enabled, the agent skips confirmations for subsequent actions and
          may run commands, access the network, or modify workspace files. You
          can switch back to Ask for approval at any time.
        </p>
        <div className="ohb-full-access-actions">
          <button
            className="ohb-full-access-cancel"
            onClick={props.onDismiss}
            ref={cancelRef}
            title="Not now"
            type="button"
          >
            Not now
          </button>
          <button
            className="ohb-full-access-confirm"
            onClick={props.onConfirm}
            ref={confirmRef}
            title="Use full access"
            type="button"
          >
            <ShieldAlert aria-hidden="true" size={15} />
            Use full access
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}

const PERMISSION_LEVELS = [
  {
    level: "default",
    label: permissionLevelLabel("default"),
    description: "Ask before running commands or editing files",
    Icon: Hand,
    tone: undefined,
  },
  {
    level: "auto-review",
    label: permissionLevelLabel("auto-review"),
    description: "Let AI review actions instead of asking you",
    Icon: ShieldCheck,
    tone: "is-jasmine",
  },
  {
    level: "full-access",
    label: permissionLevelLabel("full-access"),
    description: "Run commands and edit files without asking",
    Icon: ShieldAlert,
    tone: "is-danger",
  },
] as const satisfies readonly {
  readonly level: UiPermissionLevel;
  readonly label: string;
  readonly description: string;
  readonly Icon: typeof Hand;
  readonly tone: "is-jasmine" | "is-danger" | undefined;
}[];

/** The desktop permission button and the phone's More button open the same card. */
export function PermissionPolicyControl(props: {
  readonly level: UiPermissionLevel | undefined;
  readonly unavailable?: string;
  readonly autoReviewSupported?: boolean;
  readonly disabled: boolean;
  readonly onSelectLevel: (level: UiPermissionLevel) => void;
}): ReactElement {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const [fullAccessConfirmOpen, setFullAccessConfirmOpen] = useState(false);
  const permissionButtonRef = useRef<HTMLButtonElement | null>(null);
  const returnPermissionFocusRef = useRef(false);
  const known = PERMISSION_LEVELS.find(
    (option) => option.level === props.level,
  );
  // A level this client doesn't know stays as itself, never as another level.
  const current = known ?? {
    level: undefined,
    label: permissionLevelLabel(props.level),
    description:
      "This chat uses a permission level this app doesn't know. It stays unchanged until you choose one.",
    Icon: ShieldQuestion,
  };

  const closeMenu = useCallback((restoreFocus: boolean): void => {
    setAnchor(null);
    if (restoreFocus) {
      permissionButtonRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const openCard = (event: MouseEvent<HTMLButtonElement>): void => {
    if (anchor) {
      closeMenu(false);
      return;
    }
    const button = event.currentTarget;
    permissionButtonRef.current = button;
    const bounds = button.getBoundingClientRect();
    setAnchor({
      x: bounds.left,
      y: bounds.bottom + 6,
      aboveY: bounds.top - 6,
      alignRight: false,
    });
  };

  const choose = (level: UiPermissionLevel): void => {
    if (level === "full-access" && props.level !== level) {
      closeMenu(false);
      setFullAccessConfirmOpen(true);
      return;
    }
    closeMenu(true);
    if (level !== "full-access") props.onSelectLevel(level);
  };

  const dismissFullAccessConfirm = useCallback((): void => {
    returnPermissionFocusRef.current = true;
    setFullAccessConfirmOpen(false);
  }, []);

  const confirmFullAccess = useCallback((): void => {
    returnPermissionFocusRef.current = true;
    setFullAccessConfirmOpen(false);
    props.onSelectLevel("full-access");
  }, [props.onSelectLevel]);

  useLayoutEffect(() => {
    if (!fullAccessConfirmOpen && returnPermissionFocusRef.current) {
      returnPermissionFocusRef.current = false;
      permissionButtonRef.current?.focus();
    }
  }, [fullAccessConfirmOpen]);

  return (
    <>
      <button
        aria-expanded={anchor !== null}
        aria-haspopup="menu"
        aria-label={props.unavailable ?? `Permissions: ${current.label}`}
        className={`ohb-permission-button ohb-permission-${
          props.level === undefined
            ? "unavailable"
            : (known?.level ?? "unknown")
        }`}
        disabled={props.disabled || !!props.unavailable}
        onClick={openCard}
        title={props.unavailable ?? current.description}
        type="button"
      >
        <current.Icon aria-hidden="true" size={14} strokeWidth={1.75} />
        <span>{props.unavailable ?? current.label}</span>
      </button>
      <IconButton
        label="More controls"
        className="ohb-composer-more"
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        disabled={props.disabled || !!props.unavailable}
        title={props.unavailable ?? "More controls"}
        onClick={openCard}
      >
        <Ellipsis aria-hidden="true" size={17} />
      </IconButton>
      {anchor ? (
        <Menu
          anchor={anchor}
          className="ohb-permission-menu"
          focusSelector="[aria-current='true']"
          triggerRef={permissionButtonRef}
          label="Permissions"
          onClose={closeMenu}
        >
          <div className="ohb-permission-menu-heading" aria-hidden="true">
            Permissions · this chat
          </div>
          {PERMISSION_LEVELS.map((option) => {
            const active = option.level === props.level;
            const unsupported =
              option.level === "auto-review" && !props.autoReviewSupported;
            return (
              <button
                aria-current={active ? "true" : undefined}
                className={option.tone}
                key={option.level}
                disabled={unsupported}
                onClick={() => {
                  choose(option.level);
                }}
                role="menuitem"
                type="button"
              >
                <option.Icon
                  aria-hidden="true"
                  className="ohb-permission-menu-icon"
                  size={15}
                  strokeWidth={1.75}
                />
                <span className="ohb-permission-menu-text">
                  <span className="ohb-permission-menu-label">
                    {option.label}
                  </span>
                  <span className="ohb-permission-menu-description">
                    {unsupported
                      ? "Update the daemon to use Auto-review"
                      : option.description}
                  </span>
                </span>
                {active ? (
                  <Check
                    aria-hidden="true"
                    className="ohb-menu-check"
                    size={14}
                  />
                ) : null}
              </button>
            );
          })}
        </Menu>
      ) : null}
      {fullAccessConfirmOpen ? (
        <FullAccessConfirmDialog
          onConfirm={confirmFullAccess}
          onDismiss={dismissFullAccessConfirm}
        />
      ) : null}
    </>
  );
}

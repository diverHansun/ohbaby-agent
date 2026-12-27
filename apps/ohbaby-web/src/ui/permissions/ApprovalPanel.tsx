import { useI18n } from "../../i18n/index.js";
import type { UiPermissionChoice, UiPermissionRequest } from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  Maximize2,
  Minus,
  ShieldQuestion,
  Square,
  SquareTerminal,
} from "lucide-react";
import { IconButton } from "../shared/IconButton.js";
import { ShellTokens } from "../shared/ShellTokens.js";

const MOD_KEY =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.userAgent)
    ? "⌘"
    : "Ctrl";

/**
 * True while the user has words in a field that is still on screen, such as
 * the other chat's input. The composer this card replaces is inert by now.
 */
function isTypingElsewhere(): boolean {
  const active = document.activeElement;
  return (
    (active instanceof HTMLTextAreaElement ||
      active instanceof HTMLInputElement) &&
    active.value.trim() !== "" &&
    active.closest("[inert]") === null
  );
}

function ShellCommand(props: { readonly command: string }): ReactElement {
  return (
    <pre className="ohb-approval-command">
      <code>
        <ShellTokens command={props.command} />
      </code>
    </pre>
  );
}

/**
 * The backend's summary of what a command touches (repository, remote, refs,
 * paths outside the workspace), without its prefix when that only
 * repeats the command or its `bash(...)` pattern.
 */
function commandTargets(
  command: string,
  description: string,
): string | undefined {
  for (const prefix of [command, `bash(${command})`]) {
    if (description === prefix) return undefined;
    if (description.startsWith(prefix + "\n"))
      return description.slice(prefix.length).trim() || undefined;
  }
  return description.trim() || undefined;
}

/**
 * Tool approval in the composer's place (03 §4.6): the composer is hidden with
 * its draft kept, so nothing can be sent while a request waits. Its header
 * keeps the composer's Stop run, apart from Deny: Deny answers this one tool
 * call, Stop ends the whole turn, even with the card collapsed. Choices come
 * from the backend; several pending requests page with previous/next. The
 * title takes focus so Enter never approves by accident; inside the card Esc
 * rejects and ⌘/Ctrl+Enter allows once, like Claude and Codex. Every choice
 * is a button in the backend's order (Allow once, Always allow, Reject); the
 * card never adds or derives a choice of its own.
 */
export function ApprovalPanel(props: {
  readonly disabled: boolean;
  readonly error?: string;
  readonly syncing: boolean;
  readonly onRetry: () => void;
  readonly onRespond: (
    request: UiPermissionRequest,
    choice: UiPermissionChoice,
  ) => Promise<boolean>;
  readonly permissions: readonly UiPermissionRequest[];
  /** The composer's Stop run while this card hides it; `label` while stopping. */
  readonly stop?: {
    readonly canStop: boolean;
    readonly label?: string | undefined;
    readonly onStop: () => void;
  };
}): ReactElement | null {
  const { t } = useI18n();
  const titleId = useId();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const selectedIndex = Math.max(
    0,
    props.permissions.findIndex((request) => request.id === selectedId),
  );
  const request = props.permissions.at(selectedIndex);
  const heading = useRef<HTMLHeadingElement>(null);
  const pending = useRef(new Set<string>());
  const [, update] = useState(0);
  useLayoutEffect(() => {
    for (const id of pending.current)
      if (!props.permissions.some((item) => item.id === id))
        pending.current.delete(id);
    if (!isTypingElsewhere()) heading.current?.focus({ preventScroll: true });
  }, [request?.id]);
  const responding = request ? pending.current.has(request.id) : false;
  if (!request) {
    return props.error ? (
      <div className="ohb-permission-sync" role="status">
        {props.error}
        <button onClick={props.onRetry} type="button">
          {t("approval.retry")}
        </button>
      </div>
    ) : null;
  }
  const multiple = props.permissions.length > 1;
  const { command } = request;
  const targets = command
    ? commandTargets(command, request.description)
    : undefined;
  const allows = request.choices.filter((choice) => choice.intent === "allow");
  const primary =
    allows.find((choice) => choice.id === "allow_once") ?? allows.at(0);
  const reject = request.choices.find((choice) => choice.intent === "deny");
  const blocked = props.disabled || responding;
  const respond = (choice: UiPermissionChoice): void => {
    if (pending.current.has(request.id) || props.disabled) return;
    pending.current.add(request.id);
    update((value) => value + 1);
    const settle = (): void => {
      pending.current.delete(request.id);
      update((value) => value + 1);
    };
    void props.onRespond(request, choice).then((success) => {
      if (!success) settle();
    }, settle);
  };
  // Only whether a subagent asks; its name and role stay in the subagent view.
  const fromRoot = request.sessionId === request.rootSessionId;
  const source = fromRoot ? t("approval.main") : t("approval.sub");
  return (
    <div className="ohb-approval-layer">
      <section
        className={`ohb-approval-panel${collapsed ? " is-collapsed" : ""}`}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        // Clicking the command text must not drop the card's shortcuts.
        tabIndex={-1}
        onKeyDown={(event) => {
          if (collapsed || event.defaultPrevented) return;
          // Holding a key must not answer the next request as well.
          if (event.repeat) return;
          const choice =
            event.key === "Escape"
              ? reject
              : event.key === "Enter" && (event.metaKey || event.ctrlKey)
                ? primary
                : undefined;
          if (!choice) return;
          event.preventDefault();
          event.stopPropagation();
          respond(choice);
        }}
      >
        <header className="ohb-approval-kicker">
          {command ? (
            <SquareTerminal aria-hidden="true" size={14} />
          ) : (
            <ShieldQuestion aria-hidden="true" size={14} />
          )}
          <span className="ohb-approval-source">
            {command ? t("approval.terminal") : t("approval.permission")} ·{" "}
            {source}
          </span>
          {multiple ? (
            <nav
              className="ohb-approval-pager"
              aria-label={t("approval.pending")}
            >
              <IconButton
                label={t("approval.prev")}
                disabled={responding || selectedIndex === 0}
                onClick={() => {
                  setSelectedId(props.permissions[selectedIndex - 1].id);
                }}
              >
                <ChevronLeft aria-hidden="true" size={14} />
              </IconButton>
              <span>
                {selectedIndex + 1} / {props.permissions.length}
              </span>
              <IconButton
                label={t("approval.next")}
                disabled={
                  responding || selectedIndex === props.permissions.length - 1
                }
                onClick={() => {
                  setSelectedId(props.permissions[selectedIndex + 1].id);
                }}
              >
                <ChevronRight aria-hidden="true" size={14} />
              </IconButton>
            </nav>
          ) : null}
          {props.stop ? (
            <IconButton
              aria-busy={props.stop.label !== undefined}
              className="ohb-approval-stop"
              disabled={props.stop.label !== undefined || !props.stop.canStop}
              label={props.stop.label ?? t("composer.stop")}
              onClick={props.stop.onStop}
            >
              {props.stop.label ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="ohb-stop-pending"
                  size={13}
                />
              ) : (
                <Square aria-hidden="true" size={9} fill="currentColor" />
              )}
            </IconButton>
          ) : null}
          <IconButton
            label={collapsed ? t("approval.expand") : t("approval.collapse")}
            aria-expanded={!collapsed}
            onClick={() => {
              setCollapsed((value) => !value);
            }}
          >
            {collapsed ? (
              <Maximize2 aria-hidden="true" size={12} />
            ) : (
              <Minus aria-hidden="true" size={14} />
            )}
          </IconButton>
        </header>
        <h2 id={titleId} ref={heading} tabIndex={-1}>
          {command
            ? (request.commandDescription ?? t("approval.run"))
            : request.title}
        </h2>
        {collapsed ? null : (
          <>
            {command ? (
              <>
                <ShellCommand command={command} />
                {targets ? (
                  <pre className="ohb-approval-command ohb-approval-detail ohb-approval-targets">
                    {targets}
                  </pre>
                ) : null}
              </>
            ) : request.description ? (
              <pre className="ohb-approval-command ohb-approval-detail">
                {request.description}
              </pre>
            ) : null}
            {props.syncing || props.error ? (
              <div className="ohb-approval-status" role="status">
                {props.syncing ? t("approval.sync") : props.error}
                {props.error ? (
                  <button onClick={props.onRetry} type="button">
                    {t("approval.retry")}
                  </button>
                ) : null}
              </div>
            ) : null}
            <footer className="ohb-permission-actions">
              {request.choices.map((choice) => (
                <button
                  className={`ohb-perm-btn ${
                    choice.intent === "deny"
                      ? "ohb-perm-deny"
                      : choice === primary
                        ? "ohb-perm-allow"
                        : "ohb-perm-secondary"
                  }`}
                  disabled={blocked}
                  key={`${request.id}:${choice.id}`}
                  onClick={(event) => {
                    if (event.detail > 1) return;
                    respond(choice);
                  }}
                  title={
                    choice.id === "allow_always"
                      ? t("approval.scope")
                      : undefined
                  }
                  type="button"
                >
                  {choice.id === "allow_once" && choice.intent === "allow"
                    ? t("approval.once")
                    : choice.id === "allow_always" && choice.intent === "allow"
                      ? t("approval.always")
                      : choice.id === "reject" && choice.intent === "deny"
                        ? t("approval.reject")
                        : choice.label}
                  {choice === reject || choice === primary ? (
                    <kbd className="ohb-perm-kbd" aria-hidden="true">
                      {choice === reject ? "Esc" : `${MOD_KEY}↵`}
                    </kbd>
                  ) : null}
                </button>
              ))}
            </footer>
          </>
        )}
      </section>
    </div>
  );
}

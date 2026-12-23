import { t } from "../../i18n/index.js";
import { X } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { trapTab } from "./focus-trap.js";
import { IconButton } from "./IconButton.js";
import { Spinner } from "./Spinner.js";

/**
 * A small modal question with Cancel and a confirm button. Focus starts on
 * Cancel (04 §3); Escape and Cancel dismiss; focus returns to whatever was
 * focused before it opened. It sits above menus and the settings dialog.
 */
export function ConfirmDialog(props: {
  readonly title: string;
  /** The name of what the question is about, on its own above the description. */
  readonly subject?: string;
  readonly description?: string;
  readonly confirmLabel: string;
  /** A destructive action shows its confirm button as danger text. */
  readonly danger?: boolean;
  readonly busy?: boolean;
  /** Nothing to confirm yet, e.g. a form without changes. */
  readonly confirmDisabled?: boolean;
  /** An editing dialog rather than a question: adds a close button. */
  readonly form?: boolean;
  /** The work is over and there is nothing to cancel: one closing button. */
  readonly finished?: boolean;
  readonly error?: string | null;
  /** Controls or details between the description and the buttons. */
  readonly children?: ReactNode;
  /** A second way to go ahead, shown between Cancel and the confirm button. */
  readonly secondary?: { readonly label: string; readonly onClick: () => void };
  /** Wider, for file paths and three buttons. */
  readonly wide?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): ReactElement {
  const titleId = useId();
  const subjectId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    cancelRef.current?.focus();
    return (): void => {
      previous?.focus({ preventScroll: true });
    };
  }, []);
  const describedBy = [
    ...(props.subject ? [subjectId] : []),
    ...(props.description ? [descriptionId] : []),
  ].join(" ");
  // Going busy disables the focused button: keep the keyboard in the dialog.
  const busy = props.busy === true;
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (busy) dialog?.focus({ preventScroll: true });
    else if (active === dialog || active === document.body)
      cancelRef.current?.focus();
  }, [busy]);
  // So does a step that takes the focused control away.
  useLayoutEffect(() => {
    if (document.activeElement === document.body)
      dialogRef.current?.focus({ preventScroll: true });
  });
  const finished = props.finished === true;
  useLayoutEffect(() => {
    if (finished) confirmRef.current?.focus();
  }, [finished]);
  return createPortal(
    <div className="ohb-confirm-layer" role="presentation">
      <section
        ref={dialogRef}
        className={`ohb-confirm-dialog${props.wide ? " is-wide" : ""}${
          props.form ? " is-form" : ""
        }`}
        role={props.form ? "dialog" : "alertdialog"}
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={describedBy || undefined}
        onKeyDown={(event) => {
          // Portaled, but React still bubbles keys to the dialog underneath.
          event.stopPropagation();
          if (event.key === "Escape") {
            event.preventDefault();
            if (!props.busy) props.onCancel();
            return;
          }
          trapTab(event, dialogRef.current);
        }}
      >
        <h2 id={titleId}>{props.title}</h2>
        {props.form ? (
          <IconButton
            label={t("common.close")}
            className="ohb-confirm-close"
            disabled={props.busy}
            onClick={props.onCancel}
          >
            <X aria-hidden="true" size={16} />
          </IconButton>
        ) : null}
        {props.subject ? (
          <p id={subjectId} className="ohb-confirm-subject">
            {props.subject}
          </p>
        ) : null}
        {props.description ? (
          <p id={descriptionId}>{props.description}</p>
        ) : null}
        {props.children}
        {props.error ? (
          <p className="ohb-confirm-error" role="alert">
            {props.error}
          </p>
        ) : null}
        <div className="ohb-confirm-actions">
          {finished ? null : (
            <button
              ref={cancelRef}
              type="button"
              className="ohb-text-button"
              disabled={props.busy}
              onClick={props.onCancel}
            >
              {t("common.cancel")}
            </button>
          )}
          {props.secondary ? (
            <button
              type="button"
              className="ohb-text-button"
              disabled={props.busy}
              onClick={props.secondary.onClick}
            >
              {props.secondary.label}
            </button>
          ) : null}
          <button
            ref={confirmRef}
            type="button"
            className={
              props.danger ? "ohb-text-button is-danger" : "ohb-primary-button"
            }
            aria-busy={props.busy}
            disabled={props.busy === true || props.confirmDisabled}
            onClick={props.onConfirm}
          >
            {props.form && busy ? <Spinner size={12} /> : null}
            {props.confirmLabel}
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}

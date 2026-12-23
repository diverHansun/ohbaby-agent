import { t } from "../../i18n/index.js";
import { ImageOff, LoaderCircle, RotateCw, X } from "lucide-react";
import type { ReactElement } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { trapTab } from "./focus-trap.js";

/**
 * One square card's picture: a URL, or a state. `loading` is on its way,
 * `failed` may retry, `unavailable` has no bytes in this tab yet.
 */
export interface ImageCardModel {
  readonly key: string;
  readonly name: string;
  readonly url?: string;
  readonly status?: "loading" | "failed" | "unavailable";
}

/**
 * A row of fixed-size square image cards. The picture is contained, never
 * cropped, so the card's size never follows the image's aspect ratio. A click
 * opens the image; `onRemove` adds a remove button; `onRetry` lets a failed
 * load try again.
 */
export function ImageCards(props: {
  readonly images: readonly ImageCardModel[];
  readonly label: string;
  readonly onOpen: (image: ImageCardModel) => void;
  readonly onRemove?: (image: ImageCardModel) => void;
  readonly onRetry?: (image: ImageCardModel) => void;
  readonly className?: string;
}): ReactElement | null {
  if (props.images.length === 0) return null;
  return (
    <ul
      aria-label={props.label}
      className={`ohb-image-cards${props.className ? ` ${props.className}` : ""}`}
    >
      {props.images.map((image) => (
        <li className="ohb-image-card" key={image.key}>
          {image.status === "failed" && props.onRetry ? (
            <button
              aria-label={t("shared.imageRetry", { name: image.name })}
              className="ohb-image-card-open is-failed"
              onClick={() => props.onRetry?.(image)}
              title={t("shared.imageRetry", { name: image.name })}
              type="button"
            >
              <ImageOff aria-hidden="true" size={16} />
              <RotateCw aria-hidden="true" size={11} />
            </button>
          ) : image.status === "failed" || image.status === "unavailable" ? (
            <span
              aria-label={image.name}
              className="ohb-image-card-open is-unavailable"
              role="img"
              title={image.name}
            >
              <ImageOff aria-hidden="true" size={16} />
            </span>
          ) : image.url === undefined ? (
            <span
              aria-label={`${image.name}, loading`}
              className="ohb-image-card-open is-loading"
              role="img"
            >
              <LoaderCircle aria-hidden="true" size={14} />
            </span>
          ) : (
            <button
              aria-label={t("shared.openImage", { name: image.name })}
              className="ohb-image-card-open"
              onClick={() => {
                props.onOpen(image);
              }}
              title={image.name}
              type="button"
            >
              <img alt={image.name} draggable={false} src={image.url} />
            </button>
          )}
          {props.onRemove ? (
            <button
              aria-label={t("shared.removeNamed", { name: image.name })}
              className="ohb-image-card-remove"
              onClick={() => props.onRemove?.(image)}
              title={t("shared.removeImage")}
              type="button"
            >
              <X aria-hidden="true" size={11} strokeWidth={2.5} />
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** `ImageCards` whose open card shows in `ImagePreviewDialog`. */
export function PreviewableImageCards(
  props: Omit<Parameters<typeof ImageCards>[0], "onOpen">,
): ReactElement | null {
  const [openKey, setOpenKey] = useState<string | null>(null);
  // The open card goes away (removed, or its URL revoked): so does the preview.
  const open = props.images.find(
    (image) => image.key === openKey && image.url !== undefined,
  );
  return (
    <>
      <ImageCards
        {...props}
        onOpen={(image) => {
          setOpenKey(image.key);
        }}
      />
      {open?.url === undefined ? null : (
        <ImagePreviewDialog
          name={open.name}
          url={open.url}
          onClose={() => {
            setOpenKey(null);
          }}
        />
      )}
    </>
  );
}

/**
 * The whole image over a scrim. Escape, the close button or a click outside
 * the picture closes it; focus returns where it was.
 */
export function ImagePreviewDialog(props: {
  readonly name: string;
  readonly url: string;
  readonly onClose: () => void;
}): ReactElement {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    closeRef.current?.focus();
    return (): void => {
      previous?.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(
    <div
      className="ohb-image-preview-layer"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <div
        ref={dialogRef}
        aria-label={props.name}
        aria-modal="true"
        className="ohb-image-preview"
        role="dialog"
        onClick={(event) => {
          if (event.target === event.currentTarget) props.onClose();
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") {
            event.preventDefault();
            props.onClose();
            return;
          }
          trapTab(event, dialogRef.current);
        }}
      >
        <img alt={props.name} src={props.url} />
        <div className="ohb-image-preview-bar">
          <span className="ohb-image-preview-name">{props.name}</span>
          <button
            ref={closeRef}
            aria-label={t("shared.closeImage")}
            className="ohb-icon-button ohb-image-preview-close"
            onClick={props.onClose}
            title={t("shared.closeImage")}
            type="button"
          >
            <X aria-hidden="true" size={16} />
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

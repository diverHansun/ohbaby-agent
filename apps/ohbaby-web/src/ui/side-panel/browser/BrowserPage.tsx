import { useI18n } from "../../../i18n/index.js";
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Globe,
  RotateCw,
  X,
} from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactElement } from "react";
import type {
  BrowserRect,
  BrowserState,
  DesktopBrowser,
} from "../../../ohbaby-desktop.js";
import { IconButton } from "../../shared/IconButton.js";
import { Spinner } from "../../shared/Spinner.js";

/** A still of the page, at the size it had when a menu or dialog opened. */
interface Snapshot {
  readonly url: string;
  readonly width: number;
  readonly height: number;
}

/** The longest a menu or dialog waits for the still before the page hides. */
const SNAPSHOT_WAIT_MS = 250;

async function decodeImage(url: string): Promise<void> {
  const image = new Image();
  image.src = url;
  await image.decode();
}

/** The page is drawn by the desktop host over this empty element. */
function attachView(
  browser: DesktopBrowser,
  id: string,
  element: HTMLElement,
  setSnapshot: (snapshot: Snapshot | undefined) => void,
): () => void {
  let previous: BrowserRect | undefined;
  let cancelCover: (() => void) | undefined;
  // Paint a still under the native page, then hide the page. The still stays
  // there afterwards, so showing the page again has no blank frame either.
  const cover = ({ width, height }: BrowserRect): void => {
    let pending = true;
    let painted = false;
    const cancel = (): void => {
      pending = false;
      window.clearTimeout(timer);
    };
    const hide = (): void => {
      if (!pending) return;
      cancel();
      browser.hide(id);
    };
    const timer = window.setTimeout(() => {
      // Frames stop in a minimized window; keep a still that is already set.
      if (!painted) setSnapshot(undefined);
      hide();
    }, SNAPSHOT_WAIT_MS);
    cancelCover = cancel;
    const paint = async (): Promise<void> => {
      const url = await browser.capture(id).catch(() => null);
      const ready =
        url !== null &&
        (await decodeImage(url).then(
          () => true,
          () => false,
        ));
      if (!pending) return;
      painted = true;
      setSnapshot(ready ? { url, width, height } : undefined);
      // The second frame starts after the one with the still was painted.
      requestAnimationFrame(() => {
        requestAnimationFrame(hide);
      });
    };
    void paint();
  };
  const measure = (): void => {
    const { x, y, width, height } = element.getBoundingClientRect();
    if (width <= 0 || height <= 0) {
      if (previous) cover(previous);
      previous = undefined;
      return;
    }
    cancelCover?.();
    if (
      previous?.x === x &&
      previous.y === y &&
      previous.width === width &&
      previous.height === height
    )
      return;
    previous = { x, y, width, height };
    browser.show(id, previous);
  };
  const observer = new ResizeObserver(measure);
  // The observer's first delivery follows the panel's tab synchronization.
  observer.observe(element);
  window.addEventListener("resize", measure);
  window.addEventListener("scroll", measure, true);
  window.visualViewport?.addEventListener("resize", measure);
  window.visualViewport?.addEventListener("scroll", measure);
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", measure);
    window.removeEventListener("scroll", measure, true);
    window.visualViewport?.removeEventListener("resize", measure);
    window.visualViewport?.removeEventListener("scroll", measure);
    cancelCover?.();
    browser.hide(id);
  };
}

export function BrowserPage(props: {
  readonly browser: DesktopBrowser;
  readonly id: string;
  readonly page?: BrowserState;
}): ReactElement {
  const { t } = useI18n();
  const { browser, id, page } = props;
  const viewport = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<string>();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const address = draft ?? page?.url ?? "";
  useLayoutEffect(() => {
    if (viewport.current)
      return attachView(browser, id, viewport.current, setSnapshot);
    return undefined;
  }, [browser, id]);

  return (
    <div className="ohb-browser">
      <form
        className="ohb-browser-bar"
        aria-label={t("panel.navigation")}
        onSubmit={(event) => {
          event.preventDefault();
          if (!address.trim()) return;
          browser.navigate(id, address.trim());
          setDraft(undefined);
        }}
      >
        <IconButton
          label={t("common.back")}
          disabled={!page?.canGoBack}
          onClick={() => {
            browser.action(id, "back");
          }}
        >
          <ArrowLeft aria-hidden="true" size={15} />
        </IconButton>
        <IconButton
          label={t("panel.forward")}
          disabled={!page?.canGoForward}
          onClick={() => {
            browser.action(id, "forward");
          }}
        >
          <ArrowRight aria-hidden="true" size={15} />
        </IconButton>
        <IconButton
          label={page?.loading ? t("panel.stopLoading") : t("panel.reload")}
          disabled={!page?.url && !page?.loading}
          onClick={() => {
            browser.action(id, page?.loading ? "stop" : "reload");
          }}
        >
          {page?.loading ? (
            <X aria-hidden="true" size={15} />
          ) : (
            <RotateCw aria-hidden="true" size={14} />
          )}
        </IconButton>
        <div
          className="ohb-browser-address"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget))
              setDraft(undefined);
          }}
        >
          {page?.loading ? (
            <Spinner label={t("panel.loadingPage")} size={13} />
          ) : null}
          <input
            type="text"
            aria-label={t("panel.address")}
            autoComplete="off"
            autoCapitalize="off"
            autoFocus={!page?.url}
            inputMode="url"
            placeholder={t("panel.url")}
            spellCheck={false}
            value={address}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
            }}
            onFocus={(event) => {
              event.currentTarget.select();
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || draft === undefined) return;
              event.preventDefault();
              setDraft(undefined);
            }}
          />
          {draft?.trim() ? (
            <IconButton label={t("panel.go")} type="submit">
              <ArrowRight aria-hidden="true" size={14} />
            </IconButton>
          ) : null}
        </div>
        <IconButton
          label={t("panel.openExternal")}
          disabled={!page?.url}
          onClick={() => {
            browser.action(id, "external");
          }}
        >
          <ExternalLink aria-hidden="true" size={14} />
        </IconButton>
      </form>
      <div className="ohb-browser-content">
        {snapshot && !page?.error ? (
          <div
            className="ohb-browser-snapshot"
            aria-hidden="true"
            style={{
              backgroundImage: `url("${snapshot.url}")`,
              backgroundSize: `${String(snapshot.width)}px ${String(snapshot.height)}px`,
            }}
          />
        ) : null}
        <div
          className="ohb-browser-viewport"
          ref={viewport}
          aria-hidden="true"
        />
        {page?.error ? (
          <p className="ohb-side-notice" role="alert">
            {page.error}
          </p>
        ) : !page?.url && !page?.loading ? (
          <div className="ohb-browser-empty">
            <Globe aria-hidden="true" size={28} strokeWidth={1.5} />
            <p>{t("panel.enterAddress")}</p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

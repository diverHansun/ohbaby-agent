import { t } from "../../i18n/index.js";
import { ChevronLeft, ChevronRight, Search } from "lucide-react";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  ReactElement,
  ReactNode,
  RefObject,
} from "react";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { isPhoneViewport } from "./viewport.js";

/**
 * Where a menu opens: below `y`, or above `aboveY` when it would overflow the
 * viewport or `above` keeps it on that side (a second level stays where the
 * first one opened).
 */
export interface MenuAnchor {
  readonly x: number;
  readonly y: number;
  readonly aboveY: number;
  readonly alignRight: boolean;
  readonly above?: boolean;
}

const VIEWPORT_MARGIN = 8;
const ITEM_SELECTOR = "[role='menuitem']";
const ACTIVE_ITEM_SELECTOR = `${ITEM_SELECTOR}:not(:disabled):not([hidden])`;
/** Hover waits this long before a submenu opens or closes, so passing over it does nothing. */
const SUBMENU_DELAY_MS = 150;

/** The enabled items of one menu level, leaving out those of nested levels. */
function levelItems(level: HTMLElement): HTMLElement[] {
  return Array.from(
    level.querySelectorAll<HTMLElement>(ACTIVE_ITEM_SELECTOR),
  ).filter((item) => item.parentElement?.closest("[role='menu']") === level);
}

/** Whether `target` is in this menu or one of its submenus (portaled to the body). */
function inAnyMenu(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".ohb-menu") !== null;
}

interface MenuLevels {
  readonly sheet: boolean;
  /** Phone sheet: shows a submenu's items in place, with a way back. */
  readonly enter: (label: string, content: ReactNode) => void;
}

const MenuLevelContext = createContext<MenuLevels>({
  sheet: false,
  enter: () => undefined,
});

/** Keeps a menu of `width`×`height` inside the viewport, flipping above or left when needed. */
export function placeMenu(
  anchor: MenuAnchor,
  size: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
): { readonly left: number; readonly top: number } {
  const left =
    anchor.alignRight ||
    anchor.x + size.width > viewport.width - VIEWPORT_MARGIN
      ? anchor.x - size.width
      : anchor.x;
  const top =
    anchor.above === true ||
    anchor.y + size.height > viewport.height - VIEWPORT_MARGIN
      ? anchor.aboveY - size.height
      : anchor.y;
  return {
    left: Math.max(
      VIEWPORT_MARGIN,
      Math.min(left, viewport.width - size.width - VIEWPORT_MARGIN),
    ),
    top: Math.max(
      VIEWPORT_MARGIN,
      Math.min(top, viewport.height - size.height - VIEWPORT_MARGIN),
    ),
  };
}

/** The tallest menu that still fits beside its anchor without covering it. */
export function menuRoom(anchor: MenuAnchor, viewportHeight: number): number {
  const above = anchor.aboveY - VIEWPORT_MARGIN;
  const below = viewportHeight - VIEWPORT_MARGIN - anchor.y;
  return Math.max(0, anchor.above === true ? above : Math.max(above, below));
}

/**
 * Centres the checked row of a list inside a menu. The popup scrolls its list;
 * the phone sheet scrolls as a whole. Never the page.
 */
export function centerCurrentItem(list: HTMLElement | null): void {
  const row = list?.querySelector<HTMLElement>("[aria-current='true']");
  if (!list || !row) return;
  const box =
    list.scrollHeight > list.clientHeight
      ? list
      : (list.closest<HTMLElement>(".ohb-menu") ?? list);
  const offset =
    row.getBoundingClientRect().top - box.getBoundingClientRect().top;
  box.scrollTop += offset - (box.clientHeight - row.offsetHeight) / 2;
}

/** Anchor below an element, aligned to its right edge. */
export function anchorBelow(element: HTMLElement): MenuAnchor {
  const bounds = element.getBoundingClientRect();
  return {
    x: bounds.right,
    y: bounds.bottom + 4,
    aboveY: bounds.top - 4,
    alignRight: true,
  };
}

/** Case-insensitive substring match used by the filter field. */
export function menuItemMatches(label: string, query: string): boolean {
  const wanted = query.trim().toLowerCase();
  return wanted === "" || label.toLowerCase().includes(wanted);
}

/**
 * A popup menu rendered into `document.body`. On wider screens it is placed at
 * its anchor; below 640px it is a bottom sheet with a backdrop, a title and
 * Cancel (03 §5). It handles arrow-key navigation, Escape, Tab and outside
 * dismissal. Content is plain children: buttons with `role="menuitem"`. A
 * second level is either swapped in place by the caller (with a new `level`,
 * so focus moves to the first item again) or a `MenuSubmenu`, which opens
 * beside the menu on hover or →, and in place on a phone.
 *
 * With `filterable`, a text field above the items hides the ones whose text
 * does not contain the query; callers turn it on for lists longer than 8.
 *
 * A popup gets `--ohb-menu-room`, the height left beside its anchor, for menus
 * that cap themselves with it.
 */
export function Menu(props: {
  readonly anchor: MenuAnchor;
  readonly label: string;
  /** Heading of the phone sheet, naming what the menu acts on (a chat, a
   *  workspace). Without it the sheet has no heading: the rows speak for themselves. */
  readonly title?: string;
  readonly level?: string;
  readonly className?: string;
  readonly filterable?: boolean;
  /** Item to focus when the menu opens or changes level; defaults to the first item. */
  readonly focusSelector?: string;
  /** The trigger handles its own toggle; its pointerdown is not an outside click. */
  readonly triggerRef?: RefObject<HTMLElement | null>;
  /**
   * Dismiss only for document scroll or scroll of an ancestor of this anchor.
   * Defaults to `triggerRef`, so a streaming chat that auto-scrolls beside the
   * composer does not close its menus.
   */
  readonly scrollAnchorRef?: RefObject<HTMLElement | null>;
  /** Escape goes back one level when provided; otherwise it closes the menu. */
  readonly onEscape?: () => void;
  readonly onClose: (restoreFocus: boolean) => void;
  readonly children: ReactNode;
}): ReactElement {
  const [sheet] = useState(isPhoneViewport);
  const menuRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [query, setQuery] = useState("");
  const [noMatches, setNoMatches] = useState(false);
  // A phone sheet's open submenu, shown in place of the children.
  const [nested, setNested] = useState<{
    readonly label: string;
    readonly content: ReactNode;
  }>();
  const [levels] = useState<MenuLevels>(() => ({
    sheet,
    enter: (label, content) => {
      setNested({ label, content });
    },
  }));
  const onCloseRef = useRef(props.onClose);
  useLayoutEffect(() => {
    onCloseRef.current = props.onClose;
  }, [props.onClose]);

  useLayoutEffect(() => {
    setQuery("");
    setNested(undefined);
  }, [props.level]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    if (!sheet) {
      const { width, height } = menu.getBoundingClientRect();
      setPosition(
        placeMenu(
          props.anchor,
          { width, height },
          { width: window.innerWidth, height: window.innerHeight },
        ),
      );
    }
    // On a phone the filter does not take focus: the keyboard would cover the sheet.
    const target =
      (props.filterable && !sheet ? filterRef.current : null) ??
      (props.focusSelector
        ? menu.querySelector<HTMLElement>(props.focusSelector)
        : null) ??
      menu.querySelector<HTMLElement>(ACTIVE_ITEM_SELECTOR);
    target?.focus({ preventScroll: true });
  }, [
    props.anchor,
    props.level,
    props.focusSelector,
    props.filterable,
    sheet,
    nested,
  ]);

  // Filtering hides non-matching items in place, so callers keep plain children.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || !props.filterable) return;
    let visible = 0;
    for (const item of menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR)) {
      if (item.dataset.menuFilter === "false") continue;
      item.hidden = !menuItemMatches(item.textContent, query);
      if (!item.hidden) visible += 1;
    }
    for (const separator of menu.querySelectorAll<HTMLElement>(
      "[role='separator']",
    ))
      separator.hidden = query.trim() !== "";
    setNoMatches(visible === 0);
  }, [query, props.filterable, props.children]);

  const scrollAnchorRef = props.scrollAnchorRef ?? props.triggerRef;
  useEffect(() => {
    const close = (): void => {
      onCloseRef.current(false);
    };
    const outside = (event: PointerEvent): void => {
      if (
        event.target instanceof Node &&
        !inAnyMenu(event.target) &&
        !props.triggerRef?.current?.contains(event.target)
      )
        close();
    };
    const scroll = (event: Event): void => {
      const { target } = event;
      if (inAnyMenu(target)) return;
      if (scrollAnchorRef) {
        // The sheet is viewport-fixed. On desktop only a scroller that owns
        // the anchor can move it, so unrelated auto-scrolls are ignored.
        if (sheet) return;
        if (
          target !== window &&
          target !== document &&
          !(target instanceof Node && target.contains(scrollAnchorRef.current))
        )
          return;
      }
      close();
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("blur", close);
    window.addEventListener("scroll", scroll, true);
    // A phone keyboard resizes the viewport; only an anchored menu loses its place.
    if (!sheet) window.addEventListener("resize", close);
    return (): void => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", close);
    };
  }, [sheet, props.triggerRef, scrollAnchorRef]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const inFilter = event.target === filterRef.current;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (query !== "") setQuery("");
      else if (nested) setNested(undefined);
      else if (props.onEscape) props.onEscape();
      else props.onClose(true);
      return;
    }
    if (event.key === "Tab") {
      // Restore the anchor before the native Tab action advances focus.
      props.onClose(true);
      return;
    }
    if (
      !inFilter &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      event.key.length === 1
    ) {
      const shortcut = Array.from(
        event.currentTarget.querySelectorAll<HTMLButtonElement>(
          ACTIVE_ITEM_SELECTOR,
        ),
      ).find((item) => item.dataset.menuShortcut === event.key.toLowerCase());
      if (shortcut) {
        event.preventDefault();
        event.stopPropagation();
        shortcut.click();
        return;
      }
    }
    if (inFilter && (event.key === "Home" || event.key === "End")) return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    // Arrows move within the level that has focus: this menu or a submenu.
    const focused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement.closest<HTMLElement>("[role='menu']")
        : null;
    const items = levelItems(
      focused && inAnyMenu(focused)
        ? focused
        : (event.currentTarget.querySelector<HTMLElement>("[role='menu']") ??
            event.currentTarget),
    );
    if (items.length === 0) return;
    const index = inFilter
      ? event.key === "ArrowDown"
        ? -1
        : 0
      : items.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
            items.length;
    const item = items.at(next);
    if (!item) return;
    item.focus({ preventScroll: true });
    // Bring a row of a scrolling list into view (jsdom has no scrollIntoView).
    if (typeof item.scrollIntoView === "function")
      item.scrollIntoView({ block: "nearest" });
  };

  const body = (
    <>
      {props.filterable ? (
        <label className="ohb-menu-search">
          <Search aria-hidden="true" size={13} />
          <input
            ref={filterRef}
            className="ohb-menu-filter"
            type="text"
            aria-label={t("shared.filter")}
            placeholder={t("shared.filterHint")}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
          />
        </label>
      ) : null}
      {nested ? (
        <>
          <button
            role="menuitem"
            type="button"
            className="ohb-menu-back"
            data-menu-filter="false"
            onClick={() => {
              setNested(undefined);
            }}
          >
            <ChevronLeft aria-hidden="true" size={13} />
            <span>{nested.label}</span>
          </button>
          {nested.content}
        </>
      ) : (
        <MenuLevelContext.Provider value={levels}>
          {props.children}
        </MenuLevelContext.Provider>
      )}
      {noMatches && props.filterable ? (
        <p className="ohb-menu-empty">{t("shared.noMatches")}</p>
      ) : null}
    </>
  );

  const surface = (
    <div
      ref={menuRef}
      className={`ohb-menu${sheet ? " is-sheet" : ""}${props.className ? ` ${props.className}` : ""}`}
      role={sheet ? "dialog" : "menu"}
      aria-modal={sheet ? true : undefined}
      aria-label={props.label}
      style={
        sheet
          ? undefined
          : ({
              ...position,
              "--ohb-menu-room": `${String(menuRoom(props.anchor, window.innerHeight))}px`,
            } as CSSProperties)
      }
      onContextMenu={(event) => {
        event.preventDefault();
      }}
      onKeyDown={onKeyDown}
    >
      {sheet ? (
        <>
          {props.title ? (
            <div className="ohb-menu-sheet-title">{props.title}</div>
          ) : null}
          <div
            className="ohb-menu-sheet-body"
            role="menu"
            aria-label={props.label}
          >
            {body}
          </div>
          <button
            type="button"
            className="ohb-menu-sheet-cancel"
            onClick={() => {
              props.onClose(true);
            }}
          >
            {t("common.cancel")}
          </button>
        </>
      ) : (
        body
      )}
    </div>
  );

  return createPortal(
    sheet ? (
      <div className="ohb-menu-sheet-layer">
        <div className="ohb-menu-sheet-backdrop" aria-hidden="true" />
        {surface}
      </div>
    ) : (
      surface
    ),
    document.body,
  );
}

/**
 * A menu item that opens a second level (dual-workspace-files 03 §4.3). On a
 * desktop it opens beside the menu after a short hover, on click, or with →
 * / Enter; ← or Escape goes back to it. It flips to the left near the right
 * edge. In a phone sheet it shows its items in place, with a way back.
 */
export function MenuSubmenu(props: {
  readonly label: string;
  readonly icon?: ReactNode;
  readonly children: ReactNode;
}): ReactElement {
  const levels = useContext(MenuLevelContext);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number>(undefined);
  const [open, setOpen] = useState(false);
  const [focusFirst, setFocusFirst] = useState(false);
  const [position, setPosition] = useState<{
    readonly left: number;
    readonly top: number;
  }>();

  useEffect(
    () => (): void => {
      window.clearTimeout(timer.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!open || !trigger || !panel) return;
    const from = trigger.getBoundingClientRect();
    const { width, height } = panel.getBoundingClientRect();
    // Line the first item up with the trigger (the panel's padding plus border).
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(from.top - 5, window.innerHeight - height - VIEWPORT_MARGIN),
    );
    const right = from.right + 4;
    const left =
      right + width > window.innerWidth - VIEWPORT_MARGIN
        ? Math.max(VIEWPORT_MARGIN, from.left - 4 - width)
        : right;
    setPosition({ left, top });
  }, [open]);

  // A hidden panel can't take focus, so this waits until it is placed.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!focusFirst || !position || !panel) return;
    levelItems(panel)[0]?.focus({ preventScroll: true });
    setFocusFirst(false);
  }, [focusFirst, position]);

  const later = (next: boolean): void => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setOpen(next);
    }, SUBMENU_DELAY_MS);
  };
  const show = (focus: boolean): void => {
    window.clearTimeout(timer.current);
    setOpen(true);
    setFocusFirst(focus);
  };
  const back = (): void => {
    window.clearTimeout(timer.current);
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const content = (
    <>
      {props.icon}
      <span className="ohb-menu-item-text">{props.label}</span>
      <ChevronRight className="ohb-menu-arrow" aria-hidden="true" size={13} />
    </>
  );

  if (levels.sheet)
    return (
      <button
        role="menuitem"
        type="button"
        aria-haspopup="menu"
        onClick={() => {
          levels.enter(props.label, props.children);
        }}
      >
        {content}
      </button>
    );

  return (
    <div
      role="none"
      className="ohb-submenu-host"
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") later(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") later(false);
      }}
      onBlur={(event) => {
        // Focus left both the item and its panel (e.g. ↓ to the next item).
        if (
          !triggerRef.current?.contains(event.relatedTarget) &&
          !panelRef.current?.contains(event.relatedTarget)
        )
          setOpen(false);
      }}
    >
      <button
        ref={triggerRef}
        role="menuitem"
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        className={open ? "is-open" : undefined}
        onClick={() => {
          show(true);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowRight") return;
          event.preventDefault();
          event.stopPropagation();
          show(true);
        }}
      >
        {content}
      </button>
      {open
        ? createPortal(
            <div
              ref={panelRef}
              className="ohb-menu ohb-submenu"
              role="menu"
              aria-label={props.label}
              style={position ?? { left: 0, top: 0, visibility: "hidden" }}
              onContextMenu={(event) => {
                event.preventDefault();
              }}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                back();
              }}
            >
              {props.children}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

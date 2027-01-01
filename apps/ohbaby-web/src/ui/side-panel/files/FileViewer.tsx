import { useI18n } from "../../../i18n/index.js";
import {
  ChevronLeft,
  Code,
  Download,
  Ellipsis,
  Eye,
  FileText,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react";
import type { DirectoryEntry } from "ohbaby-sdk";
import { FILE_DOWNLOAD_MAX_BYTES } from "ohbaby-sdk";
import type { ThemedToken } from "shiki";
import {
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { CopyButton } from "../../shared/CopyButton.js";
import { IconButton } from "../../shared/IconButton.js";
import type { MarkdownImageLoader } from "../../shared/markdown-images.js";
import { canAutoRenderMermaid } from "../../shared/markdown-mermaid.js";
import { MarkdownBlock } from "../../shared/MarkdownBlock.js";
import { useDelayed } from "../../shared/use-delayed.js";
import { MermaidPreview, SvgPreview } from "./DrawingPreview.js";
import { fileIcon, formatFileSize, renderedKind } from "./file-format.js";
import {
  absolutePath,
  baseName,
  folderName,
  parentDir,
  resolveAbsoluteLink,
  resolveLink,
} from "./file-paths.js";
import {
  parseFileLinkTarget,
  resolveFileRefTarget,
  type FileRefScope,
} from "./file-ref-target.js";
import type { FilesStore } from "./files-store.js";
import type { FilesTabState, OpenFileRef } from "./files-tab.js";
import { canHighlight, codeLanguage, highlightLines } from "./highlight.js";
import { isDeadLink } from "./FileTree.js";

// Above this size, show the entire text without building a DOM tree per line.
const AUTO_FORMAT_MAX_BYTES = 1024 * 1024;

function splitLines(text: string): string[] {
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

// Only a linked line needs its own element in a large file.
function plainText(
  text: string,
  line?: number,
  className?: string,
): string | ReactElement {
  if (line === undefined || line < 1) return text;
  let start = 0;
  for (let n = 1; n < line; n++) {
    const newline = text.indexOf("\n", start);
    if (newline < 0) return text;
    start = newline + 1;
  }
  if (start === text.length) return text;
  const end = text.indexOf("\n", start) + 1 || text.length;
  return (
    <>
      {text.slice(0, start)}
      <span data-line={line} className={className}>
        {text.slice(start, end)}
      </span>
      {text.slice(end)}
    </>
  );
}

/**
 * Text with a CSS line-number gutter, so a selection copies only the text.
 * Long lines wrap and their continuation has no number (03 §3.1). Colour
 * arrives later without moving anything: same font, same line height.
 */
const LINE_HIGHLIGHT_MS = 2400;

const CodeView = memo(function CodeView(props: {
  readonly text: string;
  readonly path: string;
  readonly size: number;
  /** Highlight as this language instead of the one the name implies. */
  readonly language?: "markdown" | "mermaid";
  /** 1-based line number to scroll to and briefly highlight. */
  readonly line?: number;
  /** Increments on each jump so clicking the same line again replays scroll & flash. */
  readonly jumpToken?: number;
}): ReactElement {
  const { t } = useI18n();
  const lang = props.language ?? codeLanguage(props.path);
  const codeRef = useRef<HTMLPreElement>(null);
  const [colored, setColored] = useState<{
    readonly text: string;
    readonly lines: readonly (readonly ThemedToken[])[];
  }>();
  const [activeJump, setActiveJump] = useState<{
    readonly line: number;
    readonly token: number;
  }>();
  useEffect(() => {
    if (!lang || !canHighlight(props.text, props.size)) return;
    let live = true;
    highlightLines(props.text, lang).then(
      (lines) => {
        if (live) setColored({ text: props.text, lines });
      },
      () => {
        // No colour is fine: the plain text is already on screen.
      },
    );
    return (): void => {
      live = false;
    };
  }, [props.text, props.size, lang]);

  const appliedJump = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (props.line === undefined) {
      appliedJump.current = undefined;
      return;
    }
    if (props.text.length === 0) return;
    const key = `${String(props.jumpToken ?? "none")}:${String(props.line)}`;
    if (appliedJump.current === key) return;
    const target = codeRef.current?.querySelector<HTMLElement>(
      `[data-line="${String(props.line)}"]`,
    );
    if (!target) return;
    appliedJump.current = key;
    if (typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ block: "center" });
    }
    setActiveJump({ line: props.line, token: props.jumpToken ?? 0 });
  }, [props.line, props.jumpToken, props.text]);

  useEffect(() => {
    if (!activeJump) return;
    const timer = window.setTimeout(() => {
      setActiveJump((current) =>
        current === activeJump ? undefined : current,
      );
    }, LINE_HIGHLIGHT_MS);
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [activeJump]);

  if (props.text.length === 0)
    return <p className="ohb-file-note">{t("panel.emptyFile")}</p>;
  const targetClass = activeJump
    ? `is-line-target is-line-target-${activeJump.token % 2 === 0 ? "a" : "b"}`
    : undefined;
  if (props.size > AUTO_FORMAT_MAX_BYTES)
    return (
      <pre ref={codeRef} className="ohb-file-text ohb-file-plain">
        <code>
          {plainText(
            props.text,
            props.line,
            activeJump?.line === props.line ? targetClass : undefined,
          )}
        </code>
      </pre>
    );
  const tokens = colored?.text === props.text ? colored.lines : undefined;
  return (
    <pre ref={codeRef} className="ohb-file-text">
      <code>
        {splitLines(props.text).map((line, index) => {
          const lineNumber = index + 1;
          const lineTokens = tokens?.[index];
          const targeted = targetClass && activeJump?.line === lineNumber;
          const lineClass = targeted
            ? `ohb-file-line ${targetClass}`
            : "ohb-file-line";
          return (
            <span key={index} className={lineClass} data-line={lineNumber}>
              <span>
                {lineTokens
                  ? lineTokens.map((token, part) => (
                      <span
                        key={part}
                        style={{
                          color: token.color,
                          fontStyle:
                            (token.fontStyle ?? 0) & 1 ? "italic" : undefined,
                          fontWeight:
                            (token.fontStyle ?? 0) & 2 ? 600 : undefined,
                        }}
                      >
                        {token.content}
                      </span>
                    ))
                  : line}
                {"\n"}
              </span>
            </span>
          );
        })}
      </code>
    </pre>
  );
});

/** Why a file has nothing to show, with what to do next (04 §2.2). */
function Explanation(props: {
  readonly name: string;
  readonly title: string;
  readonly detail?: string;
  readonly copyPath?: string;
  readonly actions?: readonly {
    readonly label: string;
    readonly onClick: () => void;
  }[];
}): ReactElement {
  const { t } = useI18n();
  const Icon = fileIcon(props.name);
  return (
    <div className="ohb-file-explain">
      <Icon className="ohb-file-explain-icon" aria-hidden="true" size={22} />
      <p className="ohb-file-explain-title">{props.title}</p>
      {props.detail ? <p>{props.detail}</p> : null}
      {props.actions?.length || props.copyPath ? (
        <div className="ohb-file-explain-actions">
          {props.actions?.map((action) => (
            <button
              key={action.label}
              type="button"
              className="ohb-text-button"
              onClick={action.onClick}
            >
              {action.label}
            </button>
          ))}
          {props.copyPath ? (
            <CopyButton
              label={t("panel.copyPath")}
              text={props.copyPath}
              showLabel
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function absoluteRef(
  path: string,
  scope: FileRefScope,
): ViewerAction | undefined {
  const ref = resolveFileRefTarget(path, scope);
  if (!ref) return undefined;
  return ref.kind === "in-root"
    ? {
        root: ref.root,
        path: ref.path,
        ...(ref.workspace === undefined ? {} : { workspace: ref.workspace }),
      }
    : { root: "host", path: ref.path };
}

function resolveDocumentLink(
  preview: ViewerAction,
  rootPath: string | undefined,
  href: string,
  scope: FileRefScope,
): ViewerAction | undefined {
  let target: string | undefined;
  if (preview.root === "host") {
    const dir = preview.path.slice(
      0,
      Math.max(preview.path.lastIndexOf("/"), preview.path.lastIndexOf("\\")) +
        1,
    );
    target = resolveAbsoluteLink(dir, href);
  } else {
    const dir = parentDir(preview.path);
    const relative = resolveLink(dir, href);
    if (relative !== undefined)
      return {
        root: preview.root,
        path: relative,
        ...(preview.workspace === undefined
          ? {}
          : { workspace: preview.workspace }),
      };
    if (rootPath)
      target = resolveAbsoluteLink(absolutePath(rootPath, dir), href, dir);
  }
  // The relative link has already been decoded. Pass it as a literal path.
  return target === undefined
    ? undefined
    : absoluteRef(encodeURIComponent(target), scope);
}

export type ViewerAction = Pick<OpenFileRef, "root" | "path" | "workspace">;

/** How the header works for a Visual, which runs on top of this viewer. */
export interface ViewerVisual {
  /** The source is on screen rather than the Visual. */
  readonly source: boolean;
  /** The Visual hides the body, so there is none. */
  readonly covered: boolean;
  /** Absent when there is no Visual to switch to. */
  readonly onToggle?: () => void;
  /** Absent unless the Visual that runs is the file as it is now. */
  readonly onDownload?: () => void;
}

/**
 * The left column (03 §4.1): the file's path and a few icon actions above
 * its content. Small Markdown and Mermaid files and all SVGs render by default, code is
 * highlighted, images fit the column, and anything else explains itself.
 */
export function FileViewer(props: {
  readonly store: FilesStore;
  readonly preview: NonNullable<FilesTabState["preview"]>;
  readonly rootPath?: string;
  /** The file's row in its folder's listing, once that is loaded. */
  readonly entry?: DirectoryEntry;
  /** Single-column layout: a back button instead of the breadcrumb. */
  readonly narrow: boolean;
  /** Wide layout: whether the tree column shows; undefined hides the toggle. */
  readonly treeOpen?: boolean;
  /** Finder / Explorer / File Manager while “Open in” is available. */
  readonly fileManager?: string;
  readonly onToggleTree: () => void;
  readonly onBack: () => void;
  readonly onClose: () => void;
  readonly onOpenFile: (ref: ViewerAction) => void;
  readonly onDownload: (ref: ViewerAction) => void;
  readonly onMenu?: (button: HTMLButtonElement) => void;
  readonly menuTrigger?: RefObject<HTMLButtonElement | null>;
  readonly menuOpen?: boolean;
  readonly visual?: ViewerVisual;
  /** It came up by itself: the focus stays where the user is typing. */
  readonly quiet?: boolean;
}): ReactElement {
  const { t } = useI18n();
  const { store, preview, rootPath, visual } = props;
  const host = preview.root === "host";
  const name = host ? folderName(preview.path) : baseName(preview.path);
  const state = store.preview(preview.root, preview.path, preview.workspace);
  const content = state?.content;
  const rendered = renderedKind(name);
  // A refresh may return the same text in a new object. Only the text the
  // user chose to render may bypass the automatic preview thresholds.
  const [view, setView] = useState<"source" | { renderedText: string }>();
  const deferRendering =
    content?.kind === "text" &&
    ((rendered === "markdown" && content.size > AUTO_FORMAT_MAX_BYTES) ||
      (rendered === "mermaid" && !canAutoRenderMermaid(content.text)));
  const source =
    view === "source" ||
    (view === undefined && preview.line !== undefined) ||
    (deferRendering && view?.renderedText !== content.text);
  useEffect(() => {
    setView(undefined);
  }, [preview.line, preview.jumpToken]);
  const loadImage = useCallback<MarkdownImageLoader>(
    async (src, signal) => {
      const trimmed = src.trim();
      if (!trimmed || signal.aborted) return undefined;
      const scope = store.scope;
      let ref = resolveDocumentLink(preview, rootPath, trimmed, scope);
      if (
        !ref &&
        !/^(?:\\|%5c)/iu.test(trimmed) &&
        parseFileLinkTarget(trimmed)?.absolute
      ) {
        ref = absoluteRef(trimmed, scope);
      }
      return ref && store.readImage(ref.root, ref.path, signal, ref.workspace);
    },
    [store, preview, rootPath],
  );
  const loading = useDelayed(
    state === undefined || (state.loading && !content && !state.error),
    300,
  );
  const onMarkdownClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!(event.target instanceof Element)) return;
    const anchor = event.target.closest("a");
    if (!anchor || !event.currentTarget.contains(anchor)) return;
    const href = anchor.getAttribute("href");
    if (href === null) return;
    event.preventDefault();
    if (/^(https?|mailto):/iu.test(href)) {
      window.open(anchor.href, "_blank", "noopener,noreferrer");
      return;
    }
    const ref = resolveDocumentLink(preview, rootPath, href, store.scope);
    if (ref) props.onOpenFile(ref);
  };
  const heading = useRef<HTMLHeadingElement>(null);
  const { narrow, quiet } = props;
  // Only the single column moves focus here; the wide tree keeps it (04 §3).
  useLayoutEffect(() => {
    if (narrow && !quiet) heading.current?.focus({ preventScroll: true });
    // Not on `quiet`: no longer being quiet is no reason to take the focus.
  }, [narrow, preview.root, preview.path]);

  const download = (): void => {
    props.onDownload(preview);
  };
  const size = content?.size ?? props.entry?.size;
  const sizeText =
    size === undefined ? name : `${name} · ${formatFileSize(size)}`;
  const tooLargeToDownload =
    size !== undefined && size > FILE_DOWNLOAD_MAX_BYTES;
  // A Visual is saved as a page that runs by itself, never as the raw file.
  const downloadAction =
    tooLargeToDownload || store.remote || visual
      ? []
      : [{ label: t("panel.download"), onClick: download }];
  const largeText = props.fileManager
    ? t("panel.tooLargeOpen", { manager: props.fileManager })
    : t("panel.tooLarge");

  let body: ReactElement | null = null;
  if (props.entry && isDeadLink(props.entry))
    body = (
      <Explanation
        name={name}
        title={
          props.entry.symlinkTargetKind === "broken"
            ? t("panel.brokenLink")
            : t("panel.externalLink")
        }
      />
    );
  else if (state?.error === "gone")
    body = (
      <Explanation
        name={name}
        title={host ? t("panel.missing") : t("panel.moved")}
        copyPath={host ? preview.path : undefined}
        actions={
          host
            ? undefined
            : [{ label: t("common.close"), onClick: props.onClose }]
        }
      />
    );
  else if (state?.error === "denied")
    body = <Explanation name={name} title={t("panel.denied")} />;
  else if (state?.error === "failed")
    body = (
      <Explanation
        name={name}
        title={t("panel.fileError")}
        actions={[
          {
            label: t("common.retry"),
            onClick: (): void => {
              store.loadPreview(preview.root, preview.path, {
                workspace: preview.workspace,
              });
            },
          },
        ]}
      />
    );
  else if (content?.kind === "image")
    body = (
      <div className="ohb-file-image">
        <img src={content.url} alt={name} />
      </div>
    );
  else if (content?.kind === "text") {
    const code = (
      <CodeView
        text={content.text}
        path={preview.path}
        size={content.size}
        language={rendered === "svg" ? undefined : rendered}
        line={preview.line}
        jumpToken={preview.jumpToken}
      />
    );
    if (!rendered || source || content.text.length === 0) body = code;
    else if (rendered === "svg")
      body = <SvgPreview text={content.text} name={name} source={code} />;
    else if (rendered === "mermaid")
      body = <MermaidPreview text={content.text} source={code} />;
    else
      body = (
        <div className="ohb-file-markdown" onClick={onMarkdownClick}>
          <MarkdownBlock
            text={content.text}
            diagrams
            math
            loadImage={loadImage}
          />
        </div>
      );
  } else if (content)
    body = (
      <Explanation
        name={name}
        title={
          content.kind === "too-large"
            ? t("panel.largePreview")
            : t("panel.noPreview")
        }
        detail={tooLargeToDownload ? largeText : sizeText}
        actions={downloadAction}
      />
    );
  else if (loading)
    body = (
      <p className="ohb-file-loading" role="status">
        {t("common.loading")}
      </p>
    );

  const segments = preview.path.split("/");
  const canDownload = visual
    ? content?.kind === "text"
    : !store.remote && content !== undefined && !tooLargeToDownload;
  const showsSource = visual?.source ?? source;
  const toggleSource = visual
    ? visual.onToggle
    : rendered && content?.kind === "text" && content.text.length > 0
      ? (): void => {
          setView(source ? { renderedText: content.text } : "source");
        }
      : undefined;
  return (
    <section className="ohb-file-viewer" aria-label={name}>
      <header className="ohb-file-viewer-header">
        {narrow ? (
          <IconButton label={t("panel.backToFiles")} onClick={props.onBack}>
            <ChevronLeft aria-hidden="true" size={16} />
          </IconButton>
        ) : null}
        <h2
          ref={heading}
          tabIndex={-1}
          className="ohb-file-crumbs"
          title={preview.path}
        >
          {narrow || host ? (
            <span className="ohb-file-crumb is-current">{name}</span>
          ) : (
            segments.map((segment, index) => (
              <span
                key={index}
                className={`ohb-file-crumb${index === segments.length - 1 ? " is-current" : ""}`}
              >
                {segment}
              </span>
            ))
          )}
        </h2>
        <div className="ohb-file-viewer-actions">
          {toggleSource ? (
            <IconButton
              label={showsSource ? t("panel.rendered") : t("panel.source")}
              onClick={toggleSource}
            >
              {showsSource ? (
                <Eye aria-hidden="true" size={14} />
              ) : (
                <Code aria-hidden="true" size={14} />
              )}
            </IconButton>
          ) : null}
          {content?.kind === "text" ? (
            <CopyButton label={t("panel.contents")} text={content.text} />
          ) : null}
          {canDownload ? (
            <IconButton
              label={t("panel.download")}
              disabled={visual !== undefined && !visual.onDownload}
              onClick={visual ? visual.onDownload : download}
            >
              <Download aria-hidden="true" size={14} />
            </IconButton>
          ) : null}
          {props.onMenu ? (
            <IconButton
              ref={props.menuTrigger}
              label={t("panel.fileActions")}
              aria-haspopup="menu"
              aria-expanded={props.menuOpen ?? false}
              onClick={(event) => props.onMenu?.(event.currentTarget)}
            >
              <Ellipsis aria-hidden="true" size={16} />
            </IconButton>
          ) : null}
          {props.treeOpen !== undefined ? (
            <IconButton
              label={props.treeOpen ? t("panel.hideTree") : t("panel.showTree")}
              onClick={props.onToggleTree}
            >
              {props.treeOpen ? (
                <PanelRightClose aria-hidden="true" size={15} />
              ) : (
                <PanelRightOpen aria-hidden="true" size={15} />
              )}
            </IconButton>
          ) : null}
        </div>
      </header>
      {host ? (
        <code className="ohb-file-outside-path ohb-file-viewer-path">
          {preview.path}
        </code>
      ) : null}
      <div className="ohb-file-viewer-body">
        {visual?.covered ? null : body}
      </div>
    </section>
  );
}

/** Outside both roots (chat-file-links A2): explains why preview is unavailable. */
export function OutsideViewer(props: {
  readonly outside: { readonly path: string; readonly line?: number };
  readonly narrow: boolean;
  readonly treeOpen?: boolean;
  readonly onToggleTree: () => void;
  readonly onBack: () => void;
}): ReactElement {
  const { t } = useI18n();
  const { outside, narrow } = props;
  const name = folderName(outside.path);
  const Icon = fileIcon(name);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (narrow) heading.current?.focus({ preventScroll: true });
  }, [narrow, outside.path]);

  return (
    <section className="ohb-file-viewer" aria-label={name}>
      <header className="ohb-file-viewer-header">
        {narrow ? (
          <IconButton label={t("panel.backToFiles")} onClick={props.onBack}>
            <ChevronLeft aria-hidden="true" size={16} />
          </IconButton>
        ) : null}
        <h2
          ref={heading}
          tabIndex={-1}
          className="ohb-file-crumbs"
          title={outside.path}
        >
          <span className="ohb-file-crumb is-current">{name}</span>
        </h2>
        <div className="ohb-file-viewer-actions">
          {props.treeOpen !== undefined ? (
            <IconButton
              label={props.treeOpen ? t("panel.hideTree") : t("panel.showTree")}
              onClick={props.onToggleTree}
            >
              {props.treeOpen ? (
                <PanelRightClose aria-hidden="true" size={15} />
              ) : (
                <PanelRightOpen aria-hidden="true" size={15} />
              )}
            </IconButton>
          ) : null}
        </div>
      </header>
      <div className="ohb-file-viewer-body">
        <div className="ohb-file-explain">
          <Icon
            className="ohb-file-explain-icon"
            aria-hidden="true"
            size={22}
          />
          <p className="ohb-file-explain-title">{t("panel.outOfScope")}</p>
          <code className="ohb-file-outside-path">{outside.path}</code>
          <div className="ohb-file-explain-actions">
            <CopyButton
              key={outside.path}
              text={outside.path}
              label={t("panel.copyPath")}
              showLabel
            />
          </div>
        </div>
      </div>
    </section>
  );
}

/** Nothing picked yet (04 §2.2). */
export function ViewerEmpty(): ReactElement {
  const { t } = useI18n();
  return (
    <div className="ohb-file-explain is-empty">
      <FileText
        className="ohb-file-explain-icon"
        aria-hidden="true"
        size={22}
      />
      <p className="ohb-file-explain-title">{t("panel.openFiles")}</p>
      <p>{t("panel.pickFile")}</p>
    </div>
  );
}

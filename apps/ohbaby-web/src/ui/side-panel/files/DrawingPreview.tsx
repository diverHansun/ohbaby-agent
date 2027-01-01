import {
  type ReactElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useI18n } from "../../../i18n/index.js";
import { MERMAID_LIMIT, renderDiagram } from "../../shared/markdown-mermaid.js";
import { trackScrollRegion } from "../../shared/markdown-scroll-region.js";
import { useDelayed } from "../../shared/use-delayed.js";

interface DrawingProps {
  readonly text: string;
  /** The source view, shown under the reason when the drawing fails. */
  readonly source: ReactElement;
}

function Failure(props: {
  readonly reason: string;
  readonly detail?: string;
  readonly source: ReactElement;
}): ReactElement {
  return (
    <>
      <div className="ohb-file-drawing-error" role="status">
        <p>{props.reason}</p>
        {props.detail ? <pre>{props.detail}</pre> : null}
      </div>
      {props.source}
    </>
  );
}

/** An SVG file as an image: inside `<img>` its scripts and links stay dead. */
export function SvgPreview(
  props: DrawingProps & { readonly name: string },
): ReactElement {
  const { t } = useI18n();
  const [url, setUrl] = useState<string>();
  const [failedUrl, setFailedUrl] = useState<string>();
  // Layout effect: no blank frame before the first image.
  useLayoutEffect(() => {
    const next = URL.createObjectURL(
      new Blob([props.text], { type: "image/svg+xml" }),
    );
    setUrl(next);
    return (): void => {
      URL.revokeObjectURL(next);
    };
  }, [props.text]);

  if (url !== undefined && url === failedUrl)
    return <Failure reason={t("shared.imageFailed")} source={props.source} />;
  return (
    <div className="ohb-file-image">
      {url === undefined ? null : (
        <img
          src={url}
          alt={props.name}
          onError={() => {
            setFailedUrl(url);
          }}
        />
      )}
    </div>
  );
}

type DiagramResult =
  | { readonly svg: string }
  | { readonly reason: "too-long" | "unknown" }
  | { readonly reason: "error"; readonly detail: string };

async function draw(text: string): Promise<DiagramResult> {
  // As in Markdown, the closing newline is not part of the diagram.
  const source = text.replace(/\r?\n$/u, "");
  if (source.length > MERMAID_LIMIT) return { reason: "too-long" };
  try {
    const svg = await renderDiagram(source);
    return svg ? { svg } : { reason: "unknown" };
  } catch (error: unknown) {
    return {
      reason: "error",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * A Mermaid file as a diagram, drawn and sanitized as in chat. A newer text
 * keeps the last result on screen until its own is ready.
 */
export function MermaidPreview(props: DrawingProps): ReactElement | null {
  const { t } = useI18n();
  const diagram = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState<DiagramResult>();
  const loading = useDelayed(result === undefined, 300);
  useEffect(() => {
    let live = true;
    void draw(props.text).then((next) => {
      if (live) setResult(next);
    });
    return (): void => {
      live = false;
    };
  }, [props.text]);

  const svg = result && "svg" in result ? result.svg : undefined;
  useLayoutEffect(() => {
    const node = diagram.current;
    if (svg === undefined || !node) return;
    // Sanitizing drops the root's role; the label names it for screen readers.
    const root = node.querySelector(":scope > svg");
    root?.setAttribute("role", "img");
    root?.setAttribute("aria-label", t("shared.mermaid"));
    return trackScrollRegion(node, t("shared.scrollMermaid"));
  }, [svg, t]);

  if (!result)
    return loading ? (
      <p className="ohb-file-loading" role="status">
        {t("common.loading")}
      </p>
    ) : null;
  if ("svg" in result)
    return (
      <div className="ohb-file-diagram">
        <div
          ref={diagram}
          className="ohb-mermaid-diagram"
          dangerouslySetInnerHTML={{ __html: result.svg }}
        />
      </div>
    );
  return (
    <Failure
      reason={
        result.reason === "too-long"
          ? t("panel.largePreview")
          : t("panel.noPreview")
      }
      detail={result.reason === "error" ? result.detail : undefined}
      source={props.source}
    />
  );
}

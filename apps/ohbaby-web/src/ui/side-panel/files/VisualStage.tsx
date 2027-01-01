import { type ComponentType, type ReactElement, useRef, useState } from "react";
import { useI18n } from "../../../i18n/index.js";
import { baseName } from "./file-paths.js";

/** One running page. New text always means a new instance, never new props. */
export interface VisualPreviewProps {
  readonly text: string;
  readonly title: string;
  /** It runs and had a chance to paint. At most once. */
  readonly onReady: () => void;
  /** It did not start, or had to be stopped later; `reason` is shown as is. */
  readonly onFail: (reason: string) => void;
}

export interface StagedVisual {
  readonly id: string;
  readonly path: string;
  readonly text: string;
}

interface Stage {
  /** The Visual on screen; `unasked` when it came up without a click. */
  readonly shown?: StagedVisual & { readonly unasked?: boolean };
  /** The newer text of the same file, starting behind it. */
  readonly next?: StagedVisual;
  /** Text that did not run is not started again by itself. */
  readonly failed?: {
    readonly path: string;
    readonly text: string;
    readonly reason: string;
  };
}

/** Follows the page: drops what belongs to another file, starts newer text. */
function follow(
  stage: Stage,
  path: string | undefined,
  text: string | undefined,
  idle: boolean,
): Stage {
  const shown = stage.shown?.path === path ? stage.shown : undefined;
  const failed =
    stage.failed?.path === path &&
    (text === undefined || stage.failed?.text === text)
      ? stage.failed
      : undefined;
  let next: StagedVisual | undefined;
  if (!idle && path !== undefined && text !== undefined)
    if (text !== shown?.text && text !== failed?.text)
      next =
        stage.next?.path === path && stage.next.text === text
          ? stage.next
          : { id: globalThis.crypto.randomUUID(), path, text };
  return shown === stage.shown && failed === stage.failed && next === stage.next
    ? stage
    : { shown, next, failed };
}

export interface VisualStageControls extends Stage {
  /** The one that runs unseen: `next`, or the one started from outside. */
  readonly starting?: StagedVisual;
  readonly ready: (visual: StagedVisual) => void;
  readonly fail: (visual: StagedVisual, reason: string) => void;
  /** Starts the text that failed once more. */
  readonly retry: () => void;
}

/** What `VisualStage` runs, kept by the page because its header shows it too. */
export function useVisualStage(props: {
  /** The Visual file the page is on; absent once it cannot be read any more. */
  readonly path?: string;
  /** Its latest text, once read. */
  readonly text?: string;
  /** A Visual another part of the app starts here (`stageFile`). */
  readonly staged?: StagedVisual;
  readonly onStaged?: (id: string, failure?: string) => void;
  /** The source or the tree is on screen: keep what runs, start nothing. */
  readonly hidden: boolean;
}): VisualStageControls {
  const { path, text, staged, onStaged, hidden } = props;
  const [stored, setStage] = useState<Stage>({});
  const stage = follow(stored, path, text, hidden || staged !== undefined);
  // Before painting, so an old Visual never shows under a new file's name.
  if (stage !== stored) setStage(stage);

  const { shown, next } = stage;
  const starting = staged?.id === shown?.id ? next : (staged ?? next);
  const live = useRef({ shown, starting });
  live.current = { shown, starting };
  return {
    ...stage,
    starting,
    ready: (visual): void => {
      if (visual.id !== live.current.starting?.id) return;
      const unasked = visual.id === staged?.id;
      // Batched with the tab change in `onStaged`: one render swaps both.
      setStage({
        shown: {
          id: visual.id,
          path: visual.path,
          text: visual.text,
          unasked,
        },
      });
      if (unasked) onStaged?.(visual.id);
    },
    fail: (visual, reason): void => {
      if (
        visual.id !== live.current.shown?.id &&
        visual.id !== live.current.starting?.id
      )
        return;
      setStage((current) => ({
        shown: current.shown?.id === visual.id ? undefined : current.shown,
        next: current.next?.id === visual.id ? undefined : current.next,
        failed: { path: visual.path, text: visual.text, reason },
      }));
      if (visual.id === staged?.id) onStaged?.(visual.id, reason);
    },
    retry: (): void => {
      setStage((current) => ({ ...current, failed: undefined }));
    },
  };
}

/**
 * Runs the Visual of a Files page. A replacement starts unseen on top of the
 * one on screen and takes over only once it runs. Each instance keeps its key,
 * and so its iframe, from its start until it is replaced: moving an iframe in
 * the document would restart it. So this sits outside `FileViewer`, which
 * belongs to one file.
 */
export function VisualStage(props: {
  readonly Preview: ComponentType<VisualPreviewProps>;
  readonly stage: VisualStageControls;
  readonly hidden: boolean;
  /** What went wrong, below the Visual or the source. */
  readonly note?: { readonly text: string; readonly onRetry: () => void };
}): ReactElement {
  const { t } = useI18n();
  const { Preview, stage, hidden, note } = props;
  const { shown, next, starting } = stage;
  const visuals = [shown, starting].filter((item) => item !== undefined);
  return (
    <>
      {visuals.length > 0 ? (
        <div
          className={`ohb-visual-stage${hidden ? " is-hidden" : ""}${shown || next ? " is-covering" : ""}`}
          inert={hidden}
        >
          {!shown && next ? (
            <p className="ohb-file-loading" role="status">
              {t("common.loading")}
            </p>
          ) : null}
          {visuals.map((visual) => (
            <div
              key={visual.id}
              className={`ohb-visual-instance${visual === shown ? "" : " is-starting"}`}
              inert={visual !== shown}
            >
              <Preview
                text={visual.text}
                title={baseName(visual.path)}
                onReady={() => {
                  stage.ready(visual);
                }}
                onFail={(reason) => {
                  stage.fail(visual, reason);
                }}
              />
            </div>
          ))}
        </div>
      ) : null}
      {note ? (
        <p className="ohb-visual-stage-note" role="status">
          <span>{note.text}</span>
          <button
            type="button"
            className="ohb-text-button"
            onClick={note.onRetry}
          >
            {t("common.retry")}
          </button>
        </p>
      ) : null}
    </>
  );
}

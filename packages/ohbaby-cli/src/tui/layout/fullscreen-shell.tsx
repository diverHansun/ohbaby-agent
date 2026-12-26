import {
  Box,
  Text,
  measureElement,
  useBoxMetrics,
  useInput,
  useWindowSize,
  type DOMElement,
} from "ink";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  LayoutProvider,
  TranscriptDocumentContext,
  TranscriptAnchorContext,
  TranscriptWindowContext,
  TodoPanelRefContext,
} from "./context.js";
import { computeLayoutMetrics } from "./metrics.js";
import { useTranscriptMouse } from "../hooks/use-transcript-mouse.js";

/** Turns the transcript one screen up (-1) or down (1). */
export type TranscriptPager = (direction: -1 | 1) => void;

// Blank lines and turn summaries follow the preceding message when it reflows.
type TranscriptAnchor =
  | { id: string; row: number }
  | { id: string; after: number };

/** One screen owner; the complete document scrolls independently of the dock. */
export function FullscreenShell({
  output,
  priorityDock,
  children,
  identity,
  scrollEnabled,
  pageRef,
  onNearTop,
}: {
  readonly output: ReactNode;
  readonly priorityDock: boolean;
  readonly children: ReactNode;
  readonly identity?: string;
  readonly scrollEnabled: boolean;
  readonly pageRef?: RefObject<TranscriptPager | null>;
  readonly onNearTop?: () => void;
}): ReactElement {
  const anchors = useRef(new Map<string, DOMElement>());
  const anchor = useRef<TranscriptAnchor | null>(null);
  const dimensions = useWindowSize();
  const layout = computeLayoutMetrics(dimensions);
  const dockRef = useRef<DOMElement>(null);
  const todoRef = useRef<DOMElement>(null);
  const dock = useBoxMetrics(dockRef);
  const todo = useBoxMetrics(todoRef);
  const viewportRef = useRef<DOMElement>(null);
  const documentRef = useRef<DOMElement>(null);
  const viewport = useBoxMetrics(viewportRef);
  const document = useBoxMetrics(documentRef);
  // null means follow the document end. A number is a pinned document row.
  const [position, setRenderedPosition] = useState<number | null>(null);
  // A terminal chunk can contain many wheel/key reports before React renders.
  // Advance the input cursor immediately so each report builds on the last.
  const positionRef = useRef<number | null>(null);
  const setPosition = useCallback((next: number | null): void => {
    positionRef.current = next;
    setRenderedPosition(next);
  }, []);
  useEffect(() => {
    anchor.current = null;
    setPosition(null);
  }, [identity, setPosition]);
  const end = Math.max(0, document.height - viewport.height);
  const offset = position === null ? end : Math.min(position, end);
  const anchorTo = (next: number): void => {
    anchor.current = null;
    let nearest = -1;
    for (const [id, node] of anchors.current) {
      const box = measureElement(node);
      if (box.y <= next && box.y >= nearest) {
        nearest = box.y;
        const row = next - box.y;
        anchor.current =
          row < box.height ? { id, row } : { id, after: row - box.height };
      }
    }
  };
  const scrollTo = (next: number, nearTop: boolean): void => {
    if (next < end) anchorTo(next);
    else anchor.current = null;
    setPosition(next >= end ? null : next);
    if (nearTop) onNearTop?.();
  };
  const clamp = (row: number): number => Math.max(0, Math.min(end, row));
  const page: TranscriptPager = (direction) => {
    const delta = direction * Math.max(1, viewport.height - 1);
    const next = clamp((positionRef.current ?? end) + delta);
    scrollTo(next, direction < 0 && next <= viewport.height);
  };
  useLayoutEffect(() => {
    if (pageRef) pageRef.current = scrollEnabled ? page : null;
  });
  // A document row alone is not an identity: prepending history and reflowing
  // earlier messages must keep the reader attached to the same message.
  const documentRows = useRef(0);
  useLayoutEffect(() => {
    // Measured now: the box metrics above still describe the last layout.
    const rows = documentRef.current
      ? measureElement(documentRef.current).height
      : 0;
    const added = rows - documentRows.current;
    documentRows.current = rows;
    const target = anchor.current;
    if (positionRef.current === null || !target) return;
    const last = Math.max(0, rows - viewport.height);
    const node = anchors.current.get(target.id);
    if (!node) {
      // Earlier messages joined the group being read and it goes by a new
      // identity. What came after it moved down by the rows added above.
      const next = Math.max(0, Math.min(last, positionRef.current + added));
      anchorTo(next);
      setPosition(next);
      return;
    }
    const box = measureElement(node);
    const row =
      "after" in target
        ? box.height + target.after
        : Math.min(target.row, Math.max(0, box.height - 1));
    const next = Math.min(last, box.y + row);
    if (next !== positionRef.current) setPosition(next);
  });
  useInput(
    (_value, key) => {
      // Ctrl+B/F/Y paging was removed with its hint (TUI background tasks T11).
      if (!key.shift) return;
      if (key.pageUp || key.pageDown) page(key.pageDown ? 1 : -1);
      else if (key.home) scrollTo(0, true);
      else if (key.end) setPosition(null);
    },
    { isActive: scrollEnabled },
  );
  useTranscriptMouse((events) => {
    if (!scrollEnabled) return;
    // Preserve reversals at either edge, but measure anchors only once per read.
    let next: number | undefined;
    let nearTop = false;
    for (const { delta, y } of events) {
      if (priorityDock && y >= viewport.height) continue;
      next = clamp((next ?? positionRef.current ?? end) + delta * 2);
      if (delta < 0 && next <= viewport.height) nearTop = true;
    }
    if (next !== undefined) scrollTo(next, nearTop);
  });
  // Every message reads this window. Moving it a screen at a time keeps one
  // scrolled row from redrawing them all. A shorter document can pull hidden
  // messages into view without moving the window, so that also renews it.
  const lastHeight = useRef(0);
  const shrinks = useRef(0);
  if (document.height < lastHeight.current) shrinks.current += 1;
  lastHeight.current = document.height;
  const screen = Math.max(1, viewport.height);
  const windowTop = Math.floor(offset / screen) * screen;
  const transcriptWindow = useMemo(
    () => ({ top: windowTop, height: viewport.height }),
    [windowTop, viewport.height, shrinks.current],
  );
  const height = Math.max(1, layout.rows - 1);
  const minimumDocumentRows = priorityDock
    ? 1
    : Math.min(3, Math.max(1, height - 6));
  const dockRows = Math.max(1, height - minimumDocumentRows);
  const metrics = {
    ...layout,
    // Tasks can never claim the document's share of the screen.
    todoPanelRows: Math.max(
      1,
      Math.min(
        6,
        Math.floor(layout.rows / 4),
        dock.hasMeasured ? dockRows - (dock.height - todo.height) : 3,
      ),
    ),
    approvalRows: Math.max(0, dockRows - (priorityDock ? 2 : 3)),
  };
  return (
    <LayoutProvider value={metrics}>
      <Box
        width={layout.columns}
        height={height}
        paddingX={layout.horizontalPadding}
        flexDirection="column"
        alignItems="center"
      >
        <Box width={layout.contentWidth} height={height} flexDirection="column">
          <Box
            ref={viewportRef}
            minHeight={minimumDocumentRows}
            flexGrow={1}
            flexShrink={1}
            flexBasis={0}
            overflow="hidden"
            contentOffsetY={offset}
            flexDirection="column"
          >
            <Box ref={documentRef} flexDirection="column" flexShrink={0}>
              <TranscriptAnchorContext.Provider value={anchors.current}>
                <TranscriptWindowContext.Provider value={transcriptWindow}>
                  <TranscriptDocumentContext.Provider value={true}>
                    {output}
                  </TranscriptDocumentContext.Provider>
                </TranscriptWindowContext.Provider>
              </TranscriptAnchorContext.Provider>
            </Box>
          </Box>
          <Box
            flexShrink={0}
            maxHeight={dockRows}
            flexDirection="column"
            overflow="hidden"
            justifyContent="flex-end"
          >
            <Box ref={dockRef} flexShrink={0} flexDirection="column">
              {!priorityDock ? (
                <Text dimColor wrap="truncate-end">
                  {"─".repeat(layout.contentWidth)}
                </Text>
              ) : null}
              <TodoPanelRefContext.Provider value={todoRef}>
                {children}
              </TodoPanelRefContext.Provider>
            </Box>
          </Box>
        </Box>
      </Box>
    </LayoutProvider>
  );
}

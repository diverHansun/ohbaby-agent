import type { RenderedPart } from "../message/message-row.js";

export interface LiveTailWindow {
  readonly hiddenLineCount: number;
  readonly parts: readonly RenderedPart[];
}

/**
 * Clamps the rendered live message to its trailing `maxLines` terminal rows.
 * AppShell reserves the other controls from the terminal height so the live
 * region fits alongside input and dialogs. One row of the budget is reserved
 * for the "hidden lines" marker whenever clipping happens.
 */
export function clampRenderedPartsToTail(
  parts: readonly RenderedPart[],
  maxLines: number,
): LiveTailWindow {
  const totalLines = parts.reduce((total, part) => total + partLines(part), 0);
  if (totalLines <= Math.max(0, maxLines)) {
    return { hiddenLineCount: 0, parts };
  }

  const budget = Math.max(0, maxLines - 1);
  const included: RenderedPart[] = [];
  let remaining = budget;

  for (let index = parts.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const part = parts[index];
    const lines = partLines(part);

    if (lines <= remaining) {
      included.unshift(part);
      remaining -= lines;
      continue;
    }

    included.unshift(sliceTextPartTail(part, remaining));
    break;
  }

  const includedLines = included.reduce(
    (total, part) => total + partLines(part),
    0,
  );

  return {
    hiddenLineCount: totalLines - includedLines,
    parts: included,
  };
}

function partLines(part: RenderedPart): number {
  return part.text.split("\n").length;
}

/** The title row is cut first, so its marker, suffix and colours go with it. */
function sliceTextPartTail(
  part: RenderedPart,
  lineCount: number,
): RenderedPart {
  const {
    marker: _marker,
    segments: _segments,
    suffix: _suffix,
    ...rest
  } = part;
  return {
    ...rest,
    text: part.text.split("\n").slice(-lineCount).join("\n"),
  };
}

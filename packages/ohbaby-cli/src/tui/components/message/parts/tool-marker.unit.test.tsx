import { render } from "ink-testing-library";
import type {
  UiMessage,
  UiToolCall,
  UiToolExecution,
  UiToolResult,
} from "ohbaby-sdk";
import { describe, expect, it } from "vitest";
import { createTheme } from "../../../theme/index.js";
import { DurationSampleContext } from "../../execution-duration.js";
import {
  MessageParts,
  MessageRow,
  renderMessageParts,
  type RenderedPart,
} from "../message-row.js";
import { splitPartRows } from "../../transcript/replayable-transcript.js";
import { toolMarker } from "./tool-marker.js";

const theme = createTheme("dark", 3);
const LONG =
  "cd /workspace/project && pnpm vitest run packages/cli/src/components --reporter verbose";

function call(
  execution?: Partial<UiToolExecution>,
  status: UiToolCall["status"] = "running",
): UiToolCall {
  return {
    id: "call",
    name: "bash",
    input: { command: LONG },
    status,
    ...(execution
      ? {
          execution: {
            createdAt: 0,
            phase: "executing",
            phaseStartedAt: 0,
            ...execution,
          },
        }
      : {}),
  };
}
function result(input: Partial<UiToolResult> = {}): UiToolResult {
  return { callId: "call", output: "", ...input };
}
function message(toolCall: UiToolCall, toolResult?: UiToolResult): UiMessage {
  return {
    id: "message",
    role: "assistant",
    createdAt: "2026-01-01T00:00:00.000Z",
    parts: [
      { type: "tool-call", call: toolCall },
      ...(toolResult
        ? [{ type: "tool-result" as const, result: toolResult }]
        : []),
    ],
  };
}
/** The row `elapsedMs` after its tool started, by the server's clock. */
function runningFrame(
  elapsedMs: number,
  width: number,
  expanded = false,
): string {
  const app = render(
    <DurationSampleContext.Provider
      value={{ receivedAt: performance.now(), serverNow: elapsedMs }}
    >
      <MessageRow
        bottomMargin={0}
        contentWidth={width}
        message={message(call({ executionStartedAt: 0 }))}
        toolsExpanded={expanded}
      />
    </DurationSampleContext.Provider>,
  );
  const frame = app.lastFrame() ?? "";
  app.unmount();
  return frame;
}

describe("toolMarker", () => {
  const dim = theme.text.dim;
  const failed = theme.tool.failed;
  it.each([
    ["preparing", call({ phase: "preparing" }), undefined, "○", dim],
    ["queued", call({ phase: "queued" }), undefined, "○", dim],
    [
      "waiting for a predecessor",
      call({ phase: "waiting-predecessor" }),
      undefined,
      "○",
      dim,
    ],
    [
      "awaiting approval",
      call({ phase: "awaiting-approval" }),
      undefined,
      "○",
      theme.status.waiting,
    ],
    ["executing", call({}), undefined, "●", theme.status.accent],
    [
      "success",
      call({ phase: "ended", outcome: "success" }, "completed"),
      result(),
      "✓",
      theme.tool.success,
    ],
    ...(["error", "timed-out", "rejected"] as const).map(
      (outcome) =>
        [
          outcome,
          call({ phase: "ended", outcome }, "failed"),
          result({ error: outcome }),
          "✗",
          failed,
        ] as const,
    ),
    [
      "cancelled",
      call({ phase: "ended", outcome: "cancelled" }, "failed"),
      result({ error: "cancelled" }),
      "✗",
      dim,
    ],
    [
      "crash recovery without an outcome",
      call({ phase: "ended", endedAt: 1 }, "failed"),
      result({ error: "Execution interrupted; outcome unknown." }),
      "✗",
      failed,
    ],
    ["legacy pending", call(undefined, "pending"), undefined, "○", dim],
    [
      "legacy running",
      call(undefined, "running"),
      undefined,
      "●",
      theme.status.accent,
    ],
    [
      "legacy completed",
      call(undefined, "completed"),
      result(),
      "✓",
      theme.tool.success,
    ],
    ["legacy failed", call(undefined, "failed"), undefined, "✗", failed],
  ] as const)("marks %s", (_name, toolCall, toolResult, symbol, color) => {
    expect(toolMarker(toolCall, toolResult, theme)).toEqual({ color, symbol });
  });
});

describe("tool title suffix", () => {
  it.each([40, 60, 100])(
    "keeps the row count while the duration appears and grows at %i columns",
    (width) => {
      for (const expanded of [false, true]) {
        const frames = [1000, 2000, 9000, 10_000, 59_000, 60_000].map((ms) =>
          runningFrame(ms, width, expanded),
        );
        expect(
          new Set(frames.map((frame) => frame.split("\n").length)).size,
        ).toBe(1);
        expect(frames[0]).not.toContain(" · ");
        expect(frames[1].split("\n")[0]).toMatch(/ · 2s$/u);
        expect(frames[5].split("\n")[0]).toMatch(/ · 1m 0s$/u);
        for (const line of frames[5].split("\n"))
          expect(line.length).toBeLessThanOrEqual(width);
      }
    },
  );

  it("drops a running duration that outgrows its columns", () => {
    expect(runningFrame(3_600_000, 60)).not.toContain("1h");
  });

  it.each([false, true])(
    "stays beside the title whatever the output's width (expanded=%s)",
    (expanded) => {
      const ended = {
        phase: "ended",
        executionStartedAt: 0,
        endedAt: 6000,
        outcome: "error",
      } as const;
      const input = message(
        { ...call(ended, "failed"), input: { command: "pnpm test" } },
        result({ error: "boom", output: `${"wide ".repeat(11)}\nshort` }),
      );
      const parts = renderMessageParts(
        input,
        60,
        theme,
        undefined,
        expanded,
        true,
      );
      const frame = (rows: readonly RenderedPart[]): string => {
        const app = render(<MessageParts message={input} parts={rows} />);
        const text = app.lastFrame() ?? "";
        app.unmount();
        return text;
      };
      const whole = frame(parts);
      expect(whole.split("\n")[0]).toBe("✗ Bash pnpm test · 6s ⚠ error");
      // Committed rows are split by line and must read the same.
      expect(
        frame(
          parts
            .flatMap(splitPartRows)
            .map((part, index) => ({ ...part, index })),
        ),
      ).toBe(whole);
    },
  );

  it("shows no duration under two seconds", () => {
    const text = (endedAt: number): string => {
      const app = render(
        <MessageRow
          contentWidth={80}
          message={message(
            {
              ...call(
                {
                  phase: "ended",
                  executionStartedAt: 0,
                  endedAt,
                  outcome: "success",
                },
                "completed",
              ),
              input: { command: "ls" },
            },
            result(),
          )}
        />,
      );
      const frame = app.lastFrame() ?? "";
      app.unmount();
      return frame.trimEnd();
    };
    expect(text(1999)).toBe("✓ Bash ls");
    expect(text(2000)).toBe("✓ Bash ls · 2s");
  });

  it("reserves nothing for callers that draw no suffix", () => {
    const input = message({
      ...call({ executionStartedAt: 0 }),
      input: { command: "x".repeat(200) },
    });
    const [plain] = renderMessageParts(input, 60, theme);
    const [reserved] = renderMessageParts(
      input,
      60,
      theme,
      undefined,
      false,
      true,
    );
    expect(plain.suffix).toBeUndefined();
    const widest = (text: string): number =>
      Math.max(...text.split("\n").map((line) => line.length));
    expect(widest(plain.text)).toBeGreaterThan(48);
    expect(widest(reserved.text)).toBeLessThanOrEqual(48);
  });
});

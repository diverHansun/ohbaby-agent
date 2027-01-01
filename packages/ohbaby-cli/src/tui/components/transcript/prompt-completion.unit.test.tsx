import { render } from "ink-testing-library";
import type { UiTurn } from "ohbaby-sdk";
import { describe, expect, it } from "vitest";
import { PromptCompletion } from "./prompt-completion.js";

const turn: UiTurn = {
  runId: "run_1",
  trigger: "user",
  ending: "failed",
  timing: {
    id: "prompt_1",
    startedAt: "2026-01-01T00:00:00Z",
    endedAt: "2026-01-01T00:00:12Z",
    status: "failed",
    recovered: false,
  },
  error: {
    code: "PROVIDER_RETRY_EXHAUSTED",
    message: "Requests are temporarily limited. Please try again later.",
    retryable: true,
    source: "provider",
    providerId: "zenmux",
    statusCode: 429,
  },
};

const frameOf = (shown: UiTurn): string =>
  render(<PromptCompletion turn={shown} />).lastFrame() ?? "";

describe("turn end line", () => {
  it("says why a turn failed, with only the HTTP status", () => {
    const frame = frameOf(turn);
    expect(frame).toContain("Failed · Total 12s");
    expect(frame).toContain(
      "Error: Requests are temporarily limited. Please try again later. HTTP 429",
    );
    expect(frame).not.toContain("zenmux");
    expect(frame).not.toContain("PROVIDER_RETRY_EXHAUSTED");
  });

  it.each([
    ["stopped", "Stopped · Total 12s"],
    ["shutdown", "Service shut down · Total 12s"],
    ["interrupted", "Interrupted, you can try again · Total 12s"],
    [undefined, "Total 12s"],
  ] as const)("keeps %s to one line, without an error", (ending, line) => {
    const { error } = turn;
    expect(
      frameOf({
        ...turn,
        ending,
        error: ending === "interrupted" ? error : undefined,
      }).trim(),
    ).toBe(line);
  });
});

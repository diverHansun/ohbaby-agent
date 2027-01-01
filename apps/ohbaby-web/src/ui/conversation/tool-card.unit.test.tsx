// @vitest-environment jsdom
import { initializeLanguage } from "../../i18n/index.js";
import type { UiMessagePart, UiToolCall, UiToolResult } from "ohbaby-sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toolLabel } from "./tool-kinds.js";
import { DurationSampleContext } from "./use-execution-duration.js";
import { OrphanToolResultCard, pairToolParts, ToolCard } from "./tool-card.js";

(
  globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean;
  }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: { readonly container: HTMLDivElement; readonly root: Root }[] =
  [];

interface MountedCard {
  readonly container: HTMLDivElement;
  readonly root: Root;
}

afterEach(() => {
  for (const app of mounted.splice(0)) {
    act(() => {
      app.root.unmount();
    });
    app.container.remove();
  }
});

describe("pairToolParts", () => {
  it("pairs a tool call and result into one transcript entry", () => {
    const parts: readonly UiMessagePart[] = [
      { text: "before", type: "text" },
      { call: toolCall({ status: "completed" }), type: "tool-call" },
      {
        result: { callId: "call_bash", output: "done" },
        type: "tool-result",
      },
      { text: "after", type: "text" },
    ];

    expect(pairToolParts(parts)).toEqual([
      { kind: "part", part: parts[0], sourceIndex: 0 },
      {
        call: toolCall({ status: "completed" }),
        kind: "tool",
        result: { callId: "call_bash", output: "done" },
        sourceIndex: 1,
      },
      { kind: "part", part: parts[3], sourceIndex: 3 },
    ]);
  });

  it("keeps an orphan result as a defensive fallback", () => {
    const result = { callId: "missing", error: "failed", output: "stderr" };
    expect(pairToolParts([{ result, type: "tool-result" }])).toEqual([
      { kind: "orphan-result", result, sourceIndex: 0 },
    ]);
  });

  it("replaces a result-only window with one paired entry when its call arrives", () => {
    const result: UiToolResult = {
      callId: "call_bash",
      output: "saved",
      execution: {
        phase: "ended",
        createdAt: 1,
        phaseStartedAt: 3,
        executionStartedAt: 2,
        endedAt: 3,
        outcome: "success",
      },
    };
    expect(pairToolParts([{ type: "tool-result", result }])).toEqual([
      { kind: "orphan-result", result, sourceIndex: 0 },
    ]);
    expect(
      pairToolParts([
        { type: "tool-call", call: toolCall({ status: "completed" }) },
        { type: "tool-result", result },
      ]),
    ).toEqual([
      {
        kind: "tool",
        call: toolCall({ status: "completed" }),
        result,
        sourceIndex: 0,
      },
    ]);
  });
});

describe("ToolCard", () => {
  it("says what a call is doing or did, and freezes its duration at logical end", () => {
    const execution = {
      phase: "executing" as const,
      phaseStartedAt: 1000,
      createdAt: 0,
      executionStartedAt: 1000,
    };
    const app = mountCard(toolCall({ execution }), undefined);
    const name = (): Element | null =>
      app.container.querySelector(".ohb-tool-name");
    expect(name()?.textContent).toBe("Running");
    expect(name()?.getAttribute("title")).toBe("bash");
    renderCard(
      app.root,
      toolCall({
        execution: {
          ...execution,
          phase: "queued",
          waitReason: "resource",
          executionStartedAt: undefined,
        },
      }),
      undefined,
    );
    expect(app.container.querySelector(".ohb-tool-duration")).toBeNull();
    act(() => {
      app.container.querySelector("button")?.click();
    });
    expect(app.container.textContent).toContain("resource");
    renderCard(
      app.root,
      toolCall({
        status: "failed",
        execution: {
          ...execution,
          phase: "ended",
          endedAt: 62000,
          outcome: "cancelled",
          cleanup: "in-progress",
        },
      }),
      undefined,
    );
    expect(name()?.textContent).toBe("Ran");
    expect(app.container.querySelector(".ohb-tool-duration")?.textContent).toBe(
      "Stopped",
    );
    expect(app.container.textContent).toContain("1m 1s");
    expect(
      app.container.querySelector("button")?.getAttribute("aria-label"),
    ).toContain("Stopped");
    expect(app.container.textContent).not.toContain("⚠");
    expect(
      app.container.querySelector(".ohb-tool-details")?.textContent,
    ).toContain("cancelled");
  });

  it.each([
    ["read_file", "ohb-tool-gold"],
    ["write_file", "ohb-tool-green"],
    ["edit_file", "ohb-tool-green"],
    ["bash", "ohb-tool-blue"],
    ["web_search", "ohb-tool-blue"],
  ] as const)("keeps the semantic name color for %s", (name, className) => {
    const app = mountCard(
      { ...toolCall({ status: "completed" }), name },
      undefined,
    );

    expect(app.container.querySelector(".ohb-tool-panel")?.classList).toContain(
      className,
    );
  });

  it("uses the red name color for a failed tool without exposing status", () => {
    const app = mountCard(
      { ...toolCall({ status: "failed" }), name: "read_file" },
      {
        callId: "call_bash",
        error: "permission denied",
        output: "",
      },
    );

    expect(app.container.querySelector(".ohb-tool-panel")?.classList).toContain(
      "ohb-tool-red",
    );
    expect(app.container.textContent).not.toContain("failed");
    expect(
      app.container.querySelector("button")?.getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it.each(["subagent_run", "web_search", "bash"])(
    "uses the shared disclosure arrow for %s",
    (name) => {
      const app = mountCard(
        { ...toolCall({ status: "running" }), name },
        undefined,
      );
      const arrow = app.container.querySelector(".ohb-tool-chevron");
      expect(arrow?.tagName.toLowerCase()).toBe("svg");
    },
  );

  it("keeps a short failed result collapsed without exposing failure status", () => {
    const app = mountCard(toolCall({ status: "failed" }), {
      callId: "call_bash",
      error: "exit code 1",
      output: "stderr text",
    });

    expect(app.container.textContent).toContain("Ran");
    expect(app.container.textContent).toContain("sleep 10");
    expect(app.container.textContent).not.toContain("failed");
    expect(app.container.textContent).not.toContain("stderr text");
    expect(app.container.textContent).not.toContain("call_bash");
    expect(
      app.container.querySelector("button")?.getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("stays collapsed when a running call transitions to failure", () => {
    const app = mountCard(toolCall({ status: "running" }), undefined);
    expect(app.container.querySelector("pre")).toBeNull();

    renderCard(app.root, toolCall({ status: "failed" }), {
      callId: "call_bash",
      error: "timed out",
      output: "partial output",
    });
    expect(app.container.querySelector("pre")).toBeNull();
  });

  it("shows input and the fallback error only after explicit expansion", () => {
    const app = mountCard(toolCall({ status: "failed" }), {
      callId: "call_bash",
      error: "permission denied",
      output: "",
    });

    expect(app.container.textContent).not.toContain("permission denied");
    act(() => {
      app.container.querySelector("button")?.click();
    });
    expect(
      app.container.querySelector(".ohb-tool-input")?.textContent,
    ).toContain('"command": "sleep 10"');
    expect(
      app.container.querySelector(".ohb-tool-output")?.textContent,
    ).toContain("permission denied");
  });

  it("keeps partial output and a distinct error together after expansion", () => {
    const app = mountCard(toolCall({ status: "failed" }), {
      callId: "call_bash",
      error: "exit code 1",
      output: "partial stderr",
    });

    act(() => {
      app.container.querySelector("button")?.click();
    });

    const output = app.container.querySelector(".ohb-tool-output")?.textContent;
    expect(output).toContain("partial stderr");
    expect(output).toContain("exit code 1");
  });

  it.each(["error", "cancelled", "timed-out", undefined] as const)(
    "renders an orphan result with accessible %s outcome without exposing its call id",
    (outcome) => {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      mounted.push({ container, root });

      act(() => {
        root.render(
          <OrphanToolResultCard
            result={{
              callId: "internal_call_id",
              error: "failed internally",
              output: "visible output",
              execution:
                outcome === undefined
                  ? undefined
                  : {
                      phase: "ended",
                      createdAt: 1000,
                      phaseStartedAt: 3000,
                      executionStartedAt: 1000,
                      endedAt: 3000,
                      outcome,
                    },
            }}
          />,
        );
      });

      expect(container.textContent).toContain("tool result");
      expect(container.textContent).not.toContain("internal_call_id");
      expect(container.textContent).not.toContain("failed internally");
      expect(
        container.querySelector("button")?.getAttribute("aria-label"),
      ).toContain(outcome === "cancelled" ? "Stopped" : (outcome ?? "error"));
      expect(container.textContent).not.toContain("⚠");
      act(() => container.querySelector("button")?.click());
      expect(container.textContent).toContain("failed internally");
      if (outcome !== undefined) {
        expect(container.textContent).toContain(`"outcome": "${outcome}"`);
        expect(
          [...container.querySelectorAll(".ohb-tool-duration")].at(-1)
            ?.textContent,
        ).toBe("2s");
      } else {
        expect(container.textContent).not.toContain('"phase"');
      }
    },
  );

  it.each(["error", "timed-out"] as const)(
    "keeps Bash %s details without the warning decoration",
    (outcome) => {
      const app = mountCard(
        toolCall({
          status: "failed",
          execution: {
            phase: "ended",
            createdAt: 1000,
            phaseStartedAt: 4000,
            executionStartedAt: 1000,
            endedAt: 4000,
            outcome,
          },
        }),
        { callId: "call_bash", error: "real error", output: "partial output" },
      );
      expect(app.container.textContent).not.toContain("⚠");
      expect(
        app.container.querySelector(".ohb-tool-panel")?.classList,
      ).toContain("ohb-tool-red");
      expect(
        app.container.querySelector(".ohb-tool-duration")?.textContent,
      ).toBe("3s");
      expect(
        app.container.querySelector("button")?.getAttribute("aria-label"),
      ).toContain(outcome);
      act(() => app.container.querySelector("button")?.click());
      expect(app.container.textContent).toContain("real error");
      expect(app.container.textContent).toContain(outcome);
    },
  );

  it.each([
    ["cancelled", "Tool call was cancelled", "Stopped"],
    ["rejected", "Tool rejected by user: bash", "rejected"],
  ] as const)(
    "shows a call the user %s as a quiet end, not a failure",
    (outcome, error, label) => {
      const app = mountCard(
        toolCall({
          status: "failed",
          execution: {
            phase: "ended",
            createdAt: 1000,
            phaseStartedAt: 4000,
            executionStartedAt: 1000,
            endedAt: 4000,
            outcome,
          },
        }),
        { callId: "call_bash", error, output: "partial output" },
      );
      expect(
        app.container.querySelector(".ohb-tool-panel")?.classList,
      ).not.toContain("ohb-tool-red");
      expect(app.container.querySelector("button")?.textContent).toContain(
        label,
      );
      expect(app.container.textContent).not.toContain(error);
    },
  );

  it.each(["web_fetch", "mcp_s13_firecrawl-mcp_t17_firecrawl__scrape"])(
    "keeps %s failure details and accessible status without the warning decoration",
    (name) => {
      const app = mountCard(
        {
          ...toolCall({
            status: "failed",
            execution: {
              phase: "ended",
              createdAt: 1,
              phaseStartedAt: 2,
              outcome: "error",
            },
          }),
          name,
        },
        {
          callId: "call_bash",
          error: "fetch failed",
          output: "partial output",
        },
      );
      expect(app.container.querySelector("button")?.textContent).not.toContain(
        "⚠",
      );
      expect(
        app.container.querySelector(".ohb-tool-panel")?.classList,
      ).toContain("ohb-tool-red");
      expect(
        app.container.querySelector("button")?.getAttribute("aria-label"),
      ).toBe(`${toolLabel(name, false)} · error`);
      act(() => app.container.querySelector("button")?.click());
      expect(app.container.textContent).toContain("fetch failed");
      expect(app.container.textContent).toContain("partial output");
    },
  );

  it("colors a terminal failure from execution facts before call or result status catches up", () => {
    const execution = {
      phase: "ended" as const,
      createdAt: 1,
      phaseStartedAt: 2,
      endedAt: 2,
      outcome: "timed-out" as const,
    };
    const app = mountCard(
      toolCall({ status: "running", execution }),
      undefined,
    );
    expect(app.container.querySelector(".ohb-tool-panel")?.classList).toContain(
      "ohb-tool-red",
    );
  });
});

function toolCall(patch: Partial<UiToolCall> = {}): UiToolCall {
  return {
    id: "call_bash",
    input: { command: "sleep 10" },
    name: "bash",
    status: "running",
    ...patch,
  };
}

function mountCard(
  call: UiToolCall,
  result: UiToolResult | undefined,
): MountedCard {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const app = { container, root };
  mounted.push(app);
  renderCard(root, call, result);
  return app;
}

function renderCard(
  root: Root,
  call: UiToolCall,
  result: UiToolResult | undefined,
): void {
  act(() => {
    root.render(<ToolCard call={call} result={result} />);
  });
}

it("uses independent server durations across rerenders, remounts, and logical completion", () => {
  let now = 100;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const app = mountCard(toolCall(), undefined);
  const sample = { serverNow: 5000, receivedAt: 100 };
  const execution = {
    phase: "executing" as const,
    createdAt: 0,
    phaseStartedAt: 1000,
    executionStartedAt: 1000,
  };
  const draw = (endedAt?: number): void => {
    act(() => {
      app.root.render(
        <DurationSampleContext.Provider value={sample}>
          <ToolCard
            call={toolCall({
              execution: {
                ...execution,
                ...(endedAt === undefined
                  ? {}
                  : { phase: "ended", endedAt, outcome: "success" }),
              },
            })}
            result={undefined}
          />
          <ToolCard
            call={toolCall({
              id: "second",
              execution: { ...execution, executionStartedAt: 4000 },
            })}
            result={undefined}
          />
        </DurationSampleContext.Provider>,
      );
    });
  };
  try {
    draw();
    expect(
      [...app.container.querySelectorAll(".ohb-tool-duration")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["4s", "1s"]);
    now = 3100;
    draw();
    expect(
      [...app.container.querySelectorAll(".ohb-tool-duration")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["7s", "4s"]);
    act(() => {
      app.root.render(null);
    });
    draw();
    expect(app.container.querySelector(".ohb-tool-duration")?.textContent).toBe(
      "7s",
    );
    draw(6000);
    now = 100100;
    draw(6000);
    expect(app.container.querySelector(".ohb-tool-duration")?.textContent).toBe(
      "5s",
    );
  } finally {
    clock.mockRestore();
  }
});

it("reports an invalid clock once per anchor and never invents an active duration without a sample", () => {
  const diagnostic = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  try {
    const execution = {
      phase: "executing" as const,
      createdAt: 0,
      phaseStartedAt: 5000,
      executionStartedAt: 5000,
    };
    const app = mountCard(toolCall({ execution }), undefined);
    expect(app.container.querySelector(".ohb-tool-duration")).toBeNull();
    const sample = { serverNow: 1000, receivedAt: performance.now() };
    const draw = (): void => {
      act(() => {
        app.root.render(
          <DurationSampleContext.Provider value={sample}>
            <ToolCard call={toolCall({ execution })} result={undefined} />
          </DurationSampleContext.Provider>,
        );
      });
    };
    draw();
    draw();
    // Under a second is not worth a number.
    expect(app.container.querySelector(".ohb-tool-duration")).toBeNull();
    expect(diagnostic).toHaveBeenCalledTimes(1);
    expect(String(diagnostic.mock.calls[0][0])).toContain("duration-clock");
  } finally {
    diagnostic.mockRestore();
  }
});

it.each(["bash", "web_fetch", "subagent_status"])(
  "keeps legacy %s details without an execution block or invented duration",
  (name) => {
    const app = mountCard(
      { ...toolCall({ status: "completed" }), name },
      { callId: "call_bash", output: "saved output" },
    );
    const note = "Execution stage history is unavailable for this tool.";
    expect(app.container.textContent).not.toContain(note);
    act(() => app.container.querySelector("button")?.click());
    expect(app.container.textContent).not.toContain(note);
    expect(
      app.container.querySelector(".ohb-tool-details")?.textContent,
    ).toContain("saved output");
    expect(
      app.container.querySelector(".ohb-tool-details")?.textContent,
    ).not.toContain("Execution");
    expect(app.container.querySelector(".ohb-tool-duration")).toBeNull();
    expect(app.container.querySelector(".ohb-tool-executing")).toBeNull();
  },
);

it("stays silent while Auto-review checks the call, collapsed or open", () => {
  const reviewing = {
    phase: "preparing" as const,
    createdAt: 1,
    phaseStartedAt: 1,
    review: { round: 1, status: "reviewing" as const },
  };
  const app = mountCard(
    toolCall({ status: "pending", execution: reviewing }),
    undefined,
  );
  const panel = (): Element | null =>
    app.container.querySelector(".ohb-tool-panel");
  // Only the title button: no hint line, no extra spinner, nothing to collapse.
  expect([...(panel()?.children ?? [])].map((node) => node.tagName)).toEqual([
    "BUTTON",
  ]);
  expect(app.container.querySelector("[role='status']")).toBeNull();
  expect(app.container.querySelector(".ohb-tool-spinner")).toBeNull();
  expect(app.container.textContent).not.toMatch(/review|awaiting approval/iu);

  act(() => {
    app.container.querySelector("button")?.click();
  });
  // Open: the details follow the title directly and keep the review record.
  expect(
    app.container.querySelector("button + .ohb-tool-details"),
  ).not.toBeNull();
  expect(app.container.querySelector(".ohb-tool-denied")).toBeNull();
  expect(
    app.container.querySelector(".ohb-tool-details")?.textContent,
  ).toContain('"status": "reviewing"');
  expect(
    app.container.querySelector(".ohb-tool-details")?.textContent,
  ).not.toContain("Auto-reviewing");

  for (const execution of [
    {
      ...reviewing,
      phase: "queued" as const,
      review: { round: 1, status: "allowed" as const },
    },
    { ...reviewing, phase: "executing" as const, executionStartedAt: 2 },
  ]) {
    renderCard(app.root, toolCall({ execution }), undefined);
    expect(app.container.textContent).not.toMatch(/approved|passed/iu);
    expect(app.container.querySelector(".ohb-tool-denied")).toBeNull();
  }
});

it("shows the short Auto-review denial only while collapsed", () => {
  const reason = "Outside the authorized path " + "x".repeat(150);
  const app = mountCard(toolCall({ status: "failed" }), {
    callId: "call_bash",
    output: "",
    error: reason,
    execution: {
      phase: "ended",
      createdAt: 1,
      phaseStartedAt: 2,
      outcome: "rejected",
      review: { round: 1, status: "denied", reason },
    },
  });
  expect(
    app.container.querySelector("button + .ohb-tool-denied")?.textContent,
  ).toBe(reason);
  expect(app.container.querySelector(".ohb-tool-denied > span")).toBeNull();
  act(() => app.container.querySelector("button")?.click());
  expect(app.container.querySelector(".ohb-tool-denied")).toBeNull();
  expect(
    app.container.querySelector(".ohb-tool-output")?.textContent,
  ).toContain(reason);
});

it("localizes tool status but preserves detail headings and runtime data", () => {
  localStorage.setItem("ohbaby.language", "zh-Hans");
  initializeLanguage();
  try {
    const output = "Request rejected: Always allow";
    const app = mountCard(toolCall({ status: "failed" }), {
      callId: "call_bash",
      output,
      execution: {
        phase: "ended",
        createdAt: 1,
        phaseStartedAt: 2,
        outcome: "rejected",
      },
    });
    const button = app.container.querySelector("button");
    expect(button?.getAttribute("aria-label")).toContain("已拒绝");
    act(() => button?.click());
    expect(
      Array.from(
        app.container.querySelectorAll(".ohb-tool-details section > span"),
        (node) => node.textContent,
      ),
    ).toEqual(["Execution", "Input", "Output"]);
    expect(
      app.container.querySelector(".ohb-tool-input pre")?.textContent,
    ).toContain("sleep 10");
    expect(
      app.container.querySelector(".ohb-tool-output pre")?.textContent,
    ).toBe(output);
    expect(
      app.container.querySelector(".ohb-tool-details pre")?.textContent,
    ).toContain('"outcome": "rejected"');
  } finally {
    localStorage.removeItem("ohbaby.language");
    initializeLanguage();
  }
});

it.each([true, false])(
  "keeps a trusted diagnostic on its own card (paired %s)",
  (paired) => {
    const result: UiToolResult = {
      callId: "call_bash",
      error: "Access was denied.\nWorkspace w1 · Write · EACCES",
      hasErrorSummary: true,
      output: "Write r1 unconfirmed. Do not replay.",
    };
    const app = mountCard(toolCall({ status: "failed" }), result);
    if (!paired)
      act(() => {
        app.root.render(<OrphanToolResultCard result={result} />);
      });
    const { container } = app;
    expect(container.textContent).toContain("Access was denied.");
    expect(container.textContent).not.toContain("EACCES");
    if (paired) expect(container.textContent).toContain("sleep 10");
    act(() => {
      container.querySelector("button")?.click();
    });
    expect(container.textContent).toContain(result.error);
    expect(container.textContent).toContain(result.output);
    expect(container.textContent.split("Access was denied.")).toHaveLength(2);
  },
);

it("separates incomplete searches from output limits, including empty results and snapshots", () => {
  initializeLanguage();
  const app = mountCard(toolCall({ status: "completed", name: "grep" }), {
    callId: "call_bash",
    output: "Sensitive files excluded.",
    details: {
      kind: "search",
      unit: "matches",
      count: 0,
      scanComplete: false,
      displayLimited: true,
    },
  });
  expect(app.container.textContent).toContain("Partial scan");
  expect(app.container.textContent).toContain("Output truncated");
  act(() => {
    app.container.querySelector("button")?.click();
  });
  expect(app.container.textContent).toContain("Sensitive files excluded.");
  renderCard(app.root, toolCall({ status: "completed", name: "read" }), {
    callId: "call_bash",
    output: "Read again for a new sample.",
    details: { kind: "read", hasMore: true },
  });
  expect(app.container.textContent).not.toContain("Partial scan");
  expect(app.container.textContent).toContain("Output truncated");
  expect(app.container.textContent).toContain("new sample");
});

it("shows the actual Bash exit and cleanup next to retained output", () => {
  const { container } = mountCard(toolCall({ status: "failed" }), {
    callId: "call_bash",
    output: "kept",
    error: "failed",
    details: {
      kind: "bash",
      jobId: "job-a",
      status: "failed",
      exitCode: 1,
      cleanup: "unconfirmed",
    },
  });
  expect(container.textContent).toContain("may still be running");
  act(() => {
    container.querySelector("button")?.click();
  });
  expect(container.querySelector(".ohb-tool-output")?.textContent).toContain(
    "kept",
  );
  const execution = container.querySelector(
    ".ohb-tool-details pre",
  )?.textContent;
  expect(execution).toContain('"exitCode": 1');
  expect(execution).toContain('"jobId": "job-a"');
});

// @vitest-environment jsdom
import type {
  UiContextOccupancyComposition,
  UiContextWindowUsage,
} from "ohbaby-sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextUsageControl, ContextUsageDetails } from "./ContextUsage.js";

(
  globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean;
  }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  document.body.replaceChildren();
});

function usage(withComposition: boolean): UiContextWindowUsage {
  return {
    ...(withComposition
      ? {
          composition: {
            "system-prompt": 10_000,
            "builtin-tools": 5_000,
            mcp: 2_000,
            skills: 1_000,
            conversation: 15_000,
            "summarized-conversation": 4_000,
            "subagent-exchanges": 0,
          },
        }
      : {}),
    contextWindowRatio: 0.37,
    contextWindowTokens: 100_000,
    currentTokens: 37_000,
    estimatedAt: "2026-08-27T00:00:00.000Z",
    modelId: "model-a",
    sessionId: "session_1",
  };
}

function render(
  usageValue: UiContextWindowUsage | null,
  sessionId = usageValue?.sessionId ?? "session_1",
): HTMLDivElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <ContextUsageControl sessionId={sessionId} usage={usageValue} />,
    );
  });
  return container;
}

/** 18,967 of 1M tokens, with the breakdown newer servers send. */
function detailedUsage(
  toolActivity: Partial<
    NonNullable<UiContextOccupancyComposition["breakdown"]>["toolActivity"]
  > = {},
): UiContextWindowUsage {
  return {
    composition: {
      "system-prompt": 3_000,
      "builtin-tools": 4_000,
      mcp: 0,
      skills: 500,
      conversation: 10_423,
      "summarized-conversation": 0,
      "subagent-exchanges": 1_044,
      breakdown: {
        systemReminders: 50,
        messages: {
          user: 1_950,
          assistant: 0,
          replayedReasoning: 0,
          userAttachments: 0,
        },
        toolActivity: {
          toolCalls: 423,
          toolResults: 8_000,
          toolAttachments: 0,
          backgroundResults: 0,
          ...toolActivity,
        },
      },
    },
    contextWindowRatio: 0.018967,
    contextWindowTokens: 1_000_000,
    currentTokens: 18_967,
    estimatedAt: "2026-12-20T00:00:00.000Z",
    modelId: "model-a",
    reservedOutputTokens: 32_768,
    safetyMarginTokens: 1_024,
    sessionId: "session_1",
  };
}

function renderDetails(value: UiContextWindowUsage): HTMLDivElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<ContextUsageDetails usage={value} />);
  });
  return container;
}

function texts(container: Element, selector: string): (string | null)[] {
  return Array.from(container.querySelectorAll(selector)).map(
    (element) => element.textContent,
  );
}

function segmentWidths(container: Element): string[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(".ohb-context-stack-segment"),
  ).map((segment) => segment.style.width);
}

function click(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("ContextUsageControl", () => {
  it("keeps an honest empty ring when usage is unavailable", () => {
    const container = render(null);
    const trigger = container.querySelector(".ohb-context-ring-button");
    if (!trigger) {
      throw new Error("context trigger missing");
    }

    expect(trigger.getAttribute("aria-label")).toBe(
      "Context usage unavailable",
    );
    expect(container.querySelector(".ohb-context-ring-progress")).toBeNull();
    click(trigger);

    expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
      "Usage data is not available yet.",
    );
  });

  it("keeps the ring blue until it turns orange at 70%", () => {
    const at = (ratio: number): string | undefined =>
      render({
        ...usage(false),
        contextWindowRatio: ratio,
        currentTokens: ratio * 100_000,
      }).querySelector(".ohb-context-usage-control")?.className;
    expect(at(0.69)).not.toContain("is-warning");
    expect(at(0.699)).not.toContain("is-warning");
    expect(at(0.7)).toContain("is-warning");
  });

  it.each([
    [2_000, "0.2%"],
    [400, "<0.1%"],
    [719_000, "71.9%"],
    [720_000, "72%"],
  ])("shows %i of 1M tokens as %s everywhere", (currentTokens, percent) => {
    const container = render({
      ...usage(false),
      contextWindowRatio: currentTokens / 1_000_000,
      contextWindowTokens: 1_000_000,
      currentTokens,
    });
    const trigger = container.querySelector(".ohb-context-ring-button");
    if (!trigger) throw new Error("context trigger missing");

    expect(trigger.getAttribute("aria-label")).toContain(
      `${percent} context used`,
    );
    expect(texts(container, ".ohb-context-tooltip strong")).toEqual([
      `${percent} context used`,
    ]);
    click(trigger);
    expect(texts(container, ".ohb-context-summary strong")).toEqual([
      `${percent} used`,
    ]);
  });

  it("opens a total-only detail without inventing composition rows", () => {
    const container = render(usage(false));
    const trigger = container.querySelector(".ohb-context-ring-button");
    if (!trigger) {
      throw new Error("context trigger missing");
    }

    expect(trigger.getAttribute("aria-label")).toContain("37% context used");
    click(trigger);

    expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
      "~37K / 100K",
    );
    expect(container.querySelector(".ohb-context-composition")).toBeNull();
    expect(container.querySelector(".ohb-context-budget")).toBeNull();
    expect(segmentWidths(container)).toEqual(["37%"]);
  });

  it("renders non-empty rows in fixed order with tokens and window share", () => {
    const container = render(usage(true));
    const trigger = container.querySelector(".ohb-context-ring-button");
    if (!trigger) {
      throw new Error("context trigger missing");
    }
    click(trigger);

    const rows = Array.from(
      container.querySelectorAll(".ohb-context-composition-row"),
    ).map((row) => row.textContent);
    expect(rows).toEqual([
      "System prompt10K10%",
      "System tools5K5%",
      "MCP tools2K2%",
      "Skills1K1%",
      "Conversation15K15%",
      "Summarized conversation4K4%",
    ]);
    expect(
      container.querySelectorAll(".ohb-context-stack-segment"),
    ).toHaveLength(6);
  });

  it("shows one decimal and a floor for tiny shares", () => {
    const base = usage(true);
    if (!base.composition) throw new Error("composition missing");
    const container = render({
      ...base,
      composition: { ...base.composition, mcp: 1_234, skills: 50 },
    });
    const trigger = container.querySelector(".ohb-context-ring-button");
    if (!trigger) throw new Error("context trigger missing");
    click(trigger);

    const text = Array.from(
      container.querySelectorAll(".ohb-context-composition-percent"),
    ).map((cell) => cell.textContent);
    expect(text).toContain("1.2%");
    expect(text).toContain("<0.1%");
  });

  it("closes the detail with Escape and outside pointer input", () => {
    const container = render(usage(true));
    const trigger = container.querySelector(".ohb-context-ring-button");
    if (!trigger) {
      throw new Error("context trigger missing");
    }
    click(trigger);
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    click(trigger);
    act(() => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("does not carry an open detail across sessions", () => {
    const container = render(usage(true));
    const root = roots.at(-1);
    const trigger = container.querySelector(".ohb-context-ring-button");
    if (!root || !trigger) {
      throw new Error("context test fixture missing");
    }
    click(trigger);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => {
      root.render(
        <ContextUsageControl
          sessionId="session_2"
          usage={{ ...usage(true), sessionId: "session_2" }}
        />,
      );
    });

    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("closes unavailable detail when the active session changes", () => {
    const container = render(null, "session_1");
    const root = roots.at(-1);
    const trigger = container.querySelector(".ohb-context-ring-button");
    if (!root || !trigger) {
      throw new Error("context test fixture missing");
    }
    click(trigger);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => {
      root.render(<ContextUsageControl sessionId="session_2" usage={null} />);
    });

    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});

it("keeps the open popover when asynchronous context usage arrives", () => {
  const container = render(null);
  const root = roots.at(-1);
  if (!root) throw new Error("root missing");
  const trigger = container.querySelector(".ohb-context-ring-button");
  if (!trigger) throw new Error("context trigger missing");
  click(trigger);
  act(() => {
    root.render(
      <ContextUsageControl sessionId="session_1" usage={usage(false)} />,
    );
  });
  expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
    "~37K / 100K",
  );
});

it("keeps cache out of context details", () => {
  const container = render(usage(true));
  const trigger = container.querySelector(".ohb-context-ring-button");
  if (!trigger) throw new Error("context trigger missing");
  click(trigger);
  expect(container.querySelector('[role="dialog"]')?.textContent).not.toContain(
    "Cache",
  );
});

it("requests usage once each time the detail opens without a reading", () => {
  const onRequestUsage = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const show = (value: UiContextWindowUsage | null): void => {
    act(() => {
      root.render(
        <ContextUsageControl
          onRequestUsage={onRequestUsage}
          sessionId="session_1"
          usage={value}
        />,
      );
    });
  };
  show(null);
  const trigger = container.querySelector(".ohb-context-ring-button");
  if (!trigger) throw new Error("context trigger missing");

  click(trigger);
  expect(onRequestUsage).toHaveBeenCalledTimes(1);
  click(trigger);
  expect(onRequestUsage).toHaveBeenCalledTimes(1);
  click(trigger);
  expect(onRequestUsage).toHaveBeenCalledTimes(2);

  click(trigger);
  show(usage(true));
  click(trigger);
  expect(onRequestUsage).toHaveBeenCalledTimes(2);
});

describe("ContextUsageDetails", () => {
  it("measures every row and segment against the whole window", () => {
    const container = renderDetails(detailedUsage());

    expect(texts(container, ".ohb-context-summary > *")).toEqual([
      "1.9% used",
      "~19K / 1M tokens",
    ]);
    expect(
      texts(
        container,
        ".ohb-context-composition > .ohb-context-composition-row",
      ),
    ).toEqual([
      "System prompt3K0.3%",
      "System tools4K0.4%",
      "Skills500<0.1%",
      "System reminders50<0.1%",
      "Messages2K0.2%",
      "Tool activity8.4K0.8%",
      "Subagent exchanges1K0.1%",
    ]);
    const widths = segmentWidths(container).map(Number.parseFloat);
    expect(widths).toHaveLength(7);
    expect(widths.reduce((sum, width) => sum + width, 0)).toBeCloseTo(1.8967);
  });

  it("shows the reserve and the input budget left", () => {
    expect(
      texts(
        renderDetails(detailedUsage()),
        ".ohb-context-budget > .ohb-context-composition-row",
      ),
    ).toEqual(["Reserved33.8K3.4%", "Input budget left947.2K94.7%"]);
  });

  it("hides the budget when one of its fields is missing", () => {
    const { safetyMarginTokens: _omitted, ...partial } = detailedUsage();
    expect(
      renderDetails(partial).querySelector(".ohb-context-budget"),
    ).toBeNull();
  });

  it("keeps real figures past the window but never overfills the bar", () => {
    const container = renderDetails({
      ...usage(true),
      contextWindowRatio: 1.48,
      contextWindowTokens: 25_000,
      reservedOutputTokens: 4_000,
      safetyMarginTokens: 1_000,
    });

    expect(container.textContent).toContain("148% used");
    expect(container.textContent).toContain("Input budget left00%");
    expect(
      segmentWidths(container)
        .map(Number.parseFloat)
        .reduce((sum, width) => sum + width, 0),
    ).toBeCloseTo(100);
  });

  it("expands only rows with at least two non-empty parts", () => {
    const container = renderDetails(detailedUsage());
    const buttons = container.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    const button = buttons[0];
    expect(button.textContent).toContain("Tool activity");
    expect(button.getAttribute("aria-expanded")).toBe("false");

    click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(
      document.getElementById(button.getAttribute("aria-controls") ?? ""),
    ).not.toBeNull();
    expect(texts(container, ".ohb-context-composition-child")).toEqual([
      "Tool calls423",
      "Tool results8K",
    ]);

    click(button);
    expect(
      container.querySelector(".ohb-context-composition-child"),
    ).toBeNull();
  });

  it("offers no control when a category has a single part", () => {
    const container = renderDetails(
      detailedUsage({ toolCalls: 0, toolResults: 8_423 }),
    );
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toContain("Tool activity8.4K0.8%");
  });

  it("collapses expanded rows when the session changes", () => {
    const container = renderDetails(detailedUsage());
    const button = container.querySelector("button");
    if (!button) throw new Error("expandable row missing");
    click(button);
    act(() => {
      roots
        .at(-1)
        ?.render(
          <ContextUsageDetails
            usage={{ ...detailedUsage(), sessionId: "session_2" }}
          />,
        );
    });
    expect(
      container.querySelector("button")?.getAttribute("aria-expanded"),
    ).toBe("false");
  });
});

import type { UiToolExecution } from "ohbaby-sdk";
import { describe, expect, it } from "vitest";
import { visibleWidth } from "../../../render/wrap.js";
import { createTheme } from "../../../theme/index.js";
import { renderToolGroup, type GroupedTool } from "./tool-group.js";

const theme = createTheme("dark", 3);

describe("renderToolGroup", () => {
  it("says what was looked up in one sentence, in a fixed order", () => {
    const group = render(
      [
        tool("web_fetch"),
        tool("glob"),
        tool("read", "success", "a.ts"),
        tool("grep"),
        tool("list"),
        tool("web_search"),
        tool("read", "success", "b.ts"),
      ],
      { width: 120 },
    );
    expect(group.text).toBe(
      "Read 2 files, listed 1 directory, searched 2 patterns, ran 1 web search, fetched 1 page",
    );
    expect(group.marker).toEqual({ color: theme.tool.success, symbol: "✓" });
  });

  it("starts the sentence with whichever kind comes first", () => {
    expect(render([tool("grep"), tool("glob")]).text).toBe(
      "Searched 2 patterns",
    );
    expect(render([tool("web_search"), tool("web_search")]).text).toBe(
      "Ran 2 web searches",
    );
  });

  it("counts a file read in several parts once, and other calls each time", () => {
    const group = render([
      tool("read", "success", "a.ts"),
      tool("read", "success", "a.ts"),
      tool("read", "success", "b.ts"),
      tool("grep", "success", "src"),
      tool("grep", "success", "src"),
    ]);
    expect(group.text).toBe("Read 2 files, searched 2 patterns");
  });

  it("says how many failed or were cancelled", () => {
    const group = render([
      tool("read", "success", "a.ts"),
      tool("read", "error", "b.ts"),
      tool("grep", "rejected"),
      tool("grep", "cancelled"),
    ]);
    expect(group.text).toBe(
      "Read 2 files, searched 2 patterns · 2 failed · 1 cancelled",
    );
    expect(group.marker.symbol).toBe("✓");
    expect(group.segments.find(({ text }) => text === "2 failed")?.color).toBe(
      theme.tool.failed,
    );
  });

  it("takes the failed mark only when nothing succeeded", () => {
    expect(
      render([tool("read", "error"), tool("read", "error")]).marker,
    ).toEqual({ color: theme.tool.failed, symbol: "✗" });
    expect(
      render([tool("read", "error"), tool("read", "cancelled")]).marker,
    ).toEqual({ color: theme.text.dim, symbol: "✗" });
  });

  it("keeps its wording and mark between calls while open", () => {
    const running = { color: theme.status.accent, symbol: "●" };
    const during = render(
      [tool("read", "success", "a.ts"), tool("read", "executing", "b.ts")],
      { open: true },
    );
    const between = render(
      [tool("read", "success", "a.ts"), tool("read", "success", "b.ts")],
      { open: true },
    );
    expect(during.text).toBe("Reading 2 files");
    expect(during.marker).toEqual(running);
    expect(between.text).toBe(during.text);
    expect(between.marker).toEqual(running);
  });

  it("takes the waiting mark while a call needs approval", () => {
    const group = render(
      [
        tool("read", "awaiting-approval", "/etc/hosts"),
        tool("read", "executing", "a.ts"),
      ],
      { open: true },
    );
    expect(group.text).toBe("Reading 2 files");
    expect(group.marker).toEqual({ color: theme.status.waiting, symbol: "○" });
  });

  it.each([12, 30, 60])("fits %i columns", (width) => {
    const group = render(
      [
        tool("read", "error", "packages/some/very/long/path/to/a/file.ts"),
        tool("grep"),
        tool("web_search"),
        tool("web_fetch"),
      ],
      { open: true, width },
    );
    for (const row of group.text.split("\n")) {
      expect(row).not.toBe("");
      expect(visibleWidth(row)).toBeLessThanOrEqual(width);
    }
  });
});

function render(
  tools: readonly GroupedTool[],
  { open = false, width = 80 } = {},
): ReturnType<typeof renderToolGroup> & { readonly text: string } {
  const group = renderToolGroup(tools, width, theme, open);
  return { ...group, text: group.segments.map(({ text }) => text).join("") };
}

let nextId = 0;

function tool(
  name: string,
  state:
    | NonNullable<UiToolExecution["outcome"]>
    | "executing"
    | "awaiting-approval" = "success",
  path = "x.ts",
): GroupedTool {
  const id = `call-${String(nextId++)}`;
  const active = state === "executing" || state === "awaiting-approval";
  const execution: UiToolExecution = active
    ? { createdAt: 0, phase: state, phaseStartedAt: 0 }
    : { createdAt: 0, phase: "ended", phaseStartedAt: 0, outcome: state };
  return {
    call: {
      id,
      name,
      input: { path },
      status: active ? "running" : state === "success" ? "completed" : "failed",
      execution,
    },
    ...(active ? {} : { result: { callId: id, output: "", execution } }),
  };
}

it("keeps both limits on grouped lookups without counting them as failures", () => {
  const lookup = tool("grep");
  const { text } = render([
    tool("grep"),
    {
      ...lookup,
      result: {
        callId: lookup.call.id,
        output: "",
        details: {
          kind: "search",
          unit: "files",
          scanComplete: false,
          displayLimited: true,
        },
      },
    },
  ]);
  expect(text).toBe("Searched 2 patterns · Partial scan · Output truncated");
});

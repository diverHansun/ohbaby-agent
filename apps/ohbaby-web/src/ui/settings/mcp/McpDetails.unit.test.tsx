// @vitest-environment jsdom
import type { UiSettingsGlobalMcpServer, UiSettingsMcpTool } from "ohbaby-sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { MCP_TOOLS_PREVIEW, McpDetails } from "./McpDetails.js";
import {
  approvalLabel,
  commandLine,
  failureReason,
  timeoutLabel,
  type McpServerRow,
} from "./mcp-rows.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
});

const config: UiSettingsGlobalMcpServer = {
  name: "playwright",
  transport: "stdio",
  enabled: true,
  trust: false,
  timeout: 60_000,
  command: "npx",
  args: ["-y", "@playwright/mcp", "--browser", "chrome"],
  envKeys: [],
  headerKeys: [],
};

function tools(count: number): UiSettingsMcpTool[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `playwright__tool_${String(index)}`,
    mcpToolName: `tool_${String(index)}`,
    description: `First line ${String(index)}.\nSecond line ${String(index)}.`,
  }));
}

function render(row: McpServerRow): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<McpDetails row={row} />);
  });
  return container;
}

function connected(list: UiSettingsMcpTool[]): McpServerRow {
  return {
    name: "playwright",
    config,
    status: "connected",
    live: {
      name: "playwright",
      origin: "global",
      enabled: true,
      status: "connected",
      toolCount: list.length,
      tools: list,
    },
  };
}

function labels(container: HTMLElement): string[] {
  return [...container.querySelectorAll("dt")].map((dt) => dt.textContent);
}

describe("mcp display helpers", () => {
  it("writes the launch as one command line", () => {
    expect(commandLine("npx", ["-y", "pkg", "--flag", "two words", ""])).toBe(
      "npx -y pkg --flag 'two words' ''",
    );
    expect(commandLine("/bin/x", ["it's"])).toBe(`/bin/x 'it'\\''s'`);
  });

  it("reads timeout, approval and failure as plain words", () => {
    expect(timeoutLabel(60_000)).toBe("60 s");
    expect(timeoutLabel(1_500)).toBe("1.5 s");
    expect(approvalLabel(false)).toBe("Ask every time");
    expect(approvalLabel(true)).toBe("Follows permission mode");
    expect(
      failureReason(
        "fs",
        'Failed to connect to MCP server "fs": spawn fs ENOENT',
      ),
    ).toBe("spawn fs ENOENT");
    expect(failureReason("fs", "other error")).toBe("other error");
  });
});

describe("McpDetails", () => {
  it("shows the command on one line and no status the row already gives", () => {
    const container = render(connected(tools(1)));
    expect(labels(container)).toEqual([
      "Transport",
      "Command",
      "Timeout",
      "Approval",
    ]);
    expect(container.textContent).toContain(
      "npx -y @playwright/mcp --browser chrome",
    );
  });

  it("puts a failure's reason first", () => {
    const container = render({
      name: "playwright",
      config,
      status: "failed",
      live: {
        name: "playwright",
        origin: "global",
        enabled: true,
        status: "failed",
        error: 'Failed to connect to MCP server "playwright": spawn npx ENOENT',
        toolCount: 0,
        tools: [],
      },
    });
    expect(labels(container)[0]).toBe("Reason");
    expect(container.querySelector(".ohb-mcp-error")?.textContent).toBe(
      "spawn npx ENOENT",
    );
  });

  it("shows the first description line and opens a tool to all of it", () => {
    const container = render(connected(tools(1)));
    const tool = container.querySelector<HTMLButtonElement>(".ohb-mcp-tool");
    expect(tool?.textContent).toBe("tool_0First line 0.");
    act(() => {
      tool?.click();
    });
    expect(tool?.getAttribute("aria-expanded")).toBe("true");
    expect(tool?.textContent).toContain("Second line 0.");
  });

  it("lists a tool without a description by name only", () => {
    const container = render(
      connected([{ name: "t__bare", mcpToolName: "bare", description: "" }]),
    );
    expect(container.querySelector("button.ohb-mcp-tool")).toBeNull();
    expect(container.querySelector(".ohb-mcp-tool")?.textContent).toBe("bare");
  });

  it("keeps tools past the first ten behind Show all", () => {
    const container = render(connected(tools(MCP_TOOLS_PREVIEW + 3)));
    expect(container.querySelectorAll(".ohb-mcp-tools li")).toHaveLength(
      MCP_TOOLS_PREVIEW,
    );
    const showAll =
      container.querySelector<HTMLButtonElement>(".ohb-mcp-show-all");
    expect(showAll?.textContent).toBe("Show all");
    act(() => {
      showAll?.click();
    });
    expect(container.querySelectorAll(".ohb-mcp-tools li")).toHaveLength(
      MCP_TOOLS_PREVIEW + 3,
    );
    expect(container.querySelector(".ohb-mcp-show-all")).toBeNull();
  });

  it("shows every tool when there are ten or fewer", () => {
    const container = render(connected(tools(MCP_TOOLS_PREVIEW)));
    expect(container.querySelector(".ohb-mcp-show-all")).toBeNull();
  });
});

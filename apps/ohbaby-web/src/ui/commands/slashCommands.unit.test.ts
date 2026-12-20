import type { UiWebCommandCatalog } from "ohbaby-sdk";
import { describe, expect, it } from "vitest";
import type { CommandNotice } from "../../api/daemon/wire.js";
import {
  createCommandResultModel,
  createSlashPaletteItems,
  dropSlashQuery,
  safeHelpCommands,
  selectedSlashItem,
  statusContextWindowUsage,
  statusPromptCacheUsage,
  statusRows,
  type CommandStatusHeader,
} from "./slashCommands.js";

function commandCatalog(): UiWebCommandCatalog {
  return {
    commands: [
      {
        action: "executeCommand",
        argumentMode: "argv",
        category: "system",
        description: "Show backend status",
        executionKind: "passthrough",
        id: "status",
        path: ["status"],
        source: "builtin",
        surfaces: ["tui"],
      },
      {
        action: "executeCommand",
        argumentMode: "argv",
        category: "session",
        description: "Create a new session",
        executionKind: "passthrough",
        id: "new",
        path: ["new"],
        source: "builtin",
        surfaces: ["tui"],
      },
      {
        action: "executeCommand",
        aliases: [["skill"]],
        argumentMode: "argv",
        category: "skill",
        description: "List available skills",
        executionKind: "passthrough",
        id: "skills",
        path: ["skills"],
        source: "builtin",
        surfaces: ["tui"],
      },
      {
        acceptsArguments: true,
        action: "executeCommand",
        argumentMode: "raw",
        category: "skill",
        description: "Use Hansun knowledge base",
        executionKind: "skill",
        id: "skill.hansun-db",
        path: ["hansun-db"],
        source: "skill",
        surfaces: ["tui"],
      },
      {
        action: "compactSession",
        argumentMode: "argv",
        category: "session",
        description: "Compact current session",
        executionKind: "overlay",
        id: "compact",
        path: ["compact"],
        source: "builtin",
        surfaces: ["tui"],
      },
    ],
    version: "commands-v1",
  };
}

const header: CommandStatusHeader = {
  connectionKind: "idle",
  contextLabel: "38k / 100k",
  contextWindowUsage: null,
  modelLabel: "model-a",
};

describe("ohbaby-web slash commands UI helpers", () => {
  it("builds palette rows from web-safe passthrough, overlay and skill commands", () => {
    const items = createSlashPaletteItems(commandCatalog(), "/");

    expect(items.map((item) => item.label)).toEqual([
      "/compact",
      "/hansun-db",
      "/skills",
      "/status",
    ]);
    expect(items.map((item) => item.label)).not.toContain("/new");
    expect(items[0]).toMatchObject({
      categoryLabel: "Session",
      executionKind: "overlay",
      showCategory: true,
    });
    expect(items[1]).toMatchObject({
      executionKind: "skill",
      showCategory: true,
    });
    expect(items[2]).toMatchObject({ categoryLabel: "Tools" });
  });

  it("clamps the selection to the matching commands", () => {
    const items = createSlashPaletteItems(commandCatalog(), "/sta");
    const selected = selectedSlashItem(items, 10);

    expect(selected?.label).toBe("/status");
  });

  it("lists only skills in skills-only mode and matches the name before the request", () => {
    const options = { skillsOnly: true };

    expect(
      createSlashPaletteItems(commandCatalog(), "/", options).map(
        (item) => item.label,
      ),
    ).toEqual(["/hansun-db"]);
    expect(
      createSlashPaletteItems(commandCatalog(), "/hans重点看这里", options).map(
        (item) => item.label,
      ),
    ).toEqual(["/hansun-db"]);
    expect(createSlashPaletteItems(commandCatalog(), "/sta", options)).toEqual(
      [],
    );
  });

  it("drops the typed slash query and one separating space", () => {
    expect(dropSlashQuery("/hans")).toBe("");
    expect(dropSlashQuery("/hans 原话")).toBe("原话");
    expect(dropSlashQuery("/hans重点看这里")).toBe("重点看这里");
    expect(dropSlashQuery("/hans\n第二行")).toBe("第二行");
  });

  it("keeps the /skill input alias canonical in palette labels", () => {
    const items = createSlashPaletteItems(commandCatalog(), "/skill");

    expect(items.map((item) => item.label)).toEqual(["/skills"]);
  });

  it("creates result modal models only for read-only command outputs", () => {
    const statusNotice: CommandNotice = {
      commandId: "status",
      createdAt: "2026-06-12T00:00:00.000Z",
      id: "command_status",
      kind: "success",
      output: { data: {}, kind: "data", subject: "status" },
      path: ["status"],
      text: "status",
    };
    const newNotice: CommandNotice = {
      commandId: "new",
      createdAt: "2026-06-12T00:00:00.000Z",
      id: "command_new",
      kind: "success",
      output: { data: {}, kind: "data", subject: "session.created" },
      path: ["new"],
      text: "new session",
    };

    expect(createCommandResultModel(statusNotice)).toMatchObject({
      commandLabel: "/status",
      title: "Status",
      variant: "status",
    });
    expect(createCommandResultModel(newNotice)).toBeNull();
  });

  it("uses the canonical notice path for the /skills result header", () => {
    const notice: CommandNotice = {
      commandId: "skills",
      createdAt: "2026-09-01T00:00:00.000Z",
      id: "command_skills_alias",
      kind: "success",
      output: { data: { skills: [] }, kind: "data", subject: "skills" },
      path: ["skills"],
      text: "skills",
    };

    expect(createCommandResultModel(notice)).toMatchObject({
      commandLabel: "/skills",
      variant: "skills",
    });
  });

  it("filters help output down to web-safe commands", () => {
    expect(
      safeHelpCommands({
        commands: [
          { description: "Show status", id: "status", path: ["status"] },
          { description: "Compact", id: "compact", path: ["compact"] },
          { description: "Connect", id: "connect", path: ["connect"] },
        ],
      }).map((command) => command.id),
    ).toEqual(["status"]);
  });

  it("reads optional seven-bucket context composition from status output", () => {
    const usage = statusContextWindowUsage({
      contextWindow: {
        composition: {
          "system-prompt": 10,
          "builtin-tools": 20,
          mcp: 30,
          skills: 40,
          conversation: 50,
          "summarized-conversation": 60,
          "subagent-exchanges": 0,
        },
        contextWindowRatio: 0.21,
        contextWindowTokens: 1_000,
        currentTokens: 210,
        estimatedAt: "2026-08-27T00:00:00.000Z",
        modelId: "model-a",
        sessionId: "session_1",
      },
    });

    expect(usage).toMatchObject({
      composition: {
        "system-prompt": 10,
        "subagent-exchanges": 0,
      },
      currentTokens: 210,
      sessionId: "session_1",
    });
  });

  it("reads the breakdown and complete budgets from status output", () => {
    const breakdown = {
      systemReminders: 5,
      messages: {
        user: 10,
        assistant: 15,
        replayedReasoning: 0,
        userAttachments: 0,
      },
      toolActivity: {
        toolCalls: 5,
        toolResults: 15,
        toolAttachments: 0,
        backgroundResults: 0,
      },
    };
    const contextWindow = {
      composition: {
        "system-prompt": 10,
        "builtin-tools": 20,
        mcp: 30,
        skills: 40,
        conversation: 50,
        "summarized-conversation": 60,
        "subagent-exchanges": 0,
        breakdown,
      },
      contextWindowRatio: 0.21,
      contextWindowTokens: 1_000,
      currentTokens: 210,
      estimatedAt: "2026-12-20T00:00:00.000Z",
      modelId: "model-a",
      reservedOutputTokens: 100,
      safetyMarginTokens: 10,
      sessionId: "session_1",
    };
    expect(statusContextWindowUsage({ contextWindow })).toEqual(contextWindow);

    // A breakdown that does not add up is dropped; the totals stay.
    const broken = statusContextWindowUsage({
      contextWindow: {
        ...contextWindow,
        composition: {
          ...contextWindow.composition,
          breakdown: { ...breakdown, systemReminders: 6 },
        },
        safetyMarginTokens: undefined,
      },
    });
    expect(broken?.currentTokens).toBe(210);
    expect(broken).not.toHaveProperty("composition");
    expect(broken).not.toHaveProperty("reservedOutputTokens");
  });

  it("keeps valid status totals but drops malformed composition", () => {
    const usage = statusContextWindowUsage({
      contextWindow: {
        composition: {
          "system-prompt": 10,
          "builtin-tools": 20,
          mcp: 30,
          skills: 40,
          conversation: 50.5,
          "summarized-conversation": 60,
          "subagent-exchanges": 0,
        },
        contextWindowRatio: 0.21,
        contextWindowTokens: 1_000,
        currentTokens: 210,
        estimatedAt: "2026-08-27T00:00:00.000Z",
        modelId: "model-a",
        sessionId: "session_1",
      },
    });

    expect(usage).not.toBeNull();
    expect(usage).not.toHaveProperty("composition");
  });

  it.each([
    ["auto", "default", "Auto", "Ask for approval"],
    ["plan", "default", "Plan", "Ask for approval"],
    ["auto", "full-access", "Auto", "Full access"],
    ["plan", "full-access", "Plan", "Full access"],
    [undefined, undefined, "Unavailable", "Unavailable"],
  ])(
    "shows independent status rows for %s and %s",
    (executionMode, permissionLevel, mode, permission) => {
      const rows = statusRows({ executionMode, permissionLevel }, header);
      expect(rows).toContainEqual({ label: "session", value: "Draft" });
      expect(rows).toContainEqual({ label: "mode", value: mode });
      expect(rows).toContainEqual({ label: "permission", value: permission });
    },
  );

  it("inserts a cache row after context with rounded latest and session shares", () => {
    const rows = statusRows(
      {
        promptCacheUsage: {
          accountedInputTokens: 10_000,
          cacheReadShare: 0.614,
          cacheReadTokens: 6_140,
          latestCacheReadShare: 0.8,
          sessionId: "session_1",
        },
      },
      header,
    );

    expect(rows.find((row) => row.label === "cache")).toEqual({
      label: "cache",
      value: "last request 80% · session 61%",
    });
    expect(rows.map((row) => row.label).slice(1, 5)).toEqual([
      "model",
      "context",
      "cache",
      "connection",
    ]);
  });

  it.each([
    {
      expectedLatest: null,
      expectedShare: null,
      expectedValue: "last request — · session —",
      input: {
        accountedInputTokens: 0,
        cacheReadShare: null,
        cacheReadTokens: 0,
        latestCacheReadShare: null,
        sessionId: "session_1",
      },
    },
    {
      expectedLatest: 0,
      expectedShare: 0,
      expectedValue: "last request 0% · session 0%",
      input: {
        accountedInputTokens: 100,
        cacheReadShare: 0,
        cacheReadTokens: 0,
        latestCacheReadShare: 0,
        sessionId: "session_1",
      },
    },
    {
      expectedLatest: 0,
      expectedShare: 0.4,
      expectedValue: "last request 0% · session 40%",
      input: {
        accountedInputTokens: 2_000,
        cacheReadShare: 0.4,
        cacheReadTokens: 800,
        latestCacheReadShare: 0,
        sessionId: "session_1",
      },
    },
    {
      expectedLatest: null,
      expectedShare: 0.4,
      expectedValue: "last request — · session 40%",
      input: {
        accountedInputTokens: 2_000,
        cacheReadShare: 0.4,
        cacheReadTokens: 800,
        latestCacheReadShare: null,
        sessionId: "session_1",
      },
    },
    {
      // Older servers do not send the latest-request field.
      expectedLatest: null,
      expectedShare: 0.4,
      expectedValue: "last request — · session 40%",
      input: {
        accountedInputTokens: 2_000,
        cacheReadShare: 0.4,
        cacheReadTokens: 800,
        sessionId: "session_1",
      },
    },
    {
      expectedLatest: null,
      expectedShare: 0.4,
      expectedValue: "last request — · session 40%",
      input: {
        accountedInputTokens: 2_000,
        cacheReadShare: 0.4,
        cacheReadTokens: 800,
        latestCacheReadShare: Number.NaN,
        sessionId: "session_1",
      },
    },
  ])(
    "accepts cache usage state $expectedLatest / $expectedShare",
    ({ expectedLatest, expectedShare, expectedValue, input }) => {
      const data = { promptCacheUsage: input };

      expect(statusPromptCacheUsage(data)?.cacheReadShare).toBe(expectedShare);
      expect(statusPromptCacheUsage(data)?.latestCacheReadShare).toBe(
        expectedLatest,
      );
      expect(statusRows(data, header)).toContainEqual({
        label: "cache",
        value: expectedValue,
      });
    },
  );

  it.each([
    {},
    { promptCacheUsage: null },
    {
      promptCacheUsage: {
        accountedInputTokens: 100,
        cacheReadShare: 0.5,
        cacheReadTokens: 101,
        sessionId: "session_1",
      },
    },
    {
      promptCacheUsage: {
        accountedInputTokens: 100,
        cacheReadShare: Number.NaN,
        cacheReadTokens: 50,
        sessionId: "session_1",
      },
    },
    {
      promptCacheUsage: {
        accountedInputTokens: 100,
        cacheReadShare: 1.1,
        cacheReadTokens: 50,
        sessionId: "session_1",
      },
    },
    {
      promptCacheUsage: {
        accountedInputTokens: 0,
        cacheReadShare: 0,
        cacheReadTokens: 0,
        sessionId: "session_1",
      },
    },
    {
      promptCacheUsage: {
        accountedInputTokens: 100,
        cacheReadShare: 0.5,
        cacheReadTokens: 50,
        sessionId: "",
      },
    },
  ])("fails closed for absent or malformed cache usage", (data) => {
    expect(statusPromptCacheUsage(data)).toBeNull();
    expect(statusRows(data, header).map((row) => row.label)).not.toContain(
      "cache",
    );
  });
});

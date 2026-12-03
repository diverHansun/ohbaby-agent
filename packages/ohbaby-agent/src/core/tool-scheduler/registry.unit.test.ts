import { describe, expect, it } from "vitest";
import { createToolRegistry } from "./registry.js";
import type { Tool } from "./types.js";

function createTool(input: Partial<Tool> & Pick<Tool, "name">): Tool {
  return {
    description: `${input.name} description`,
    execute: () => Promise.resolve({ output: input.name }),
    parametersJsonSchema: {},
    source: "builtin",
    ...input,
  };
}

describe("ToolRegistry", () => {
  it("registers tools and infers built-in, module, skill, and MCP categories", () => {
    const registry = createToolRegistry();

    registry.register(createTool({ name: "read" }));
    registry.register(createTool({ name: "module_probe", source: "module" }));
    registry.register(createTool({ name: "skill", source: "skill" }));
    registry.register(
      createTool({
        annotations: { readOnlyHint: true },
        isTrusted: true,
        name: "mcp_read",
        source: "mcp",
      }),
    );
    registry.register(createTool({ name: "mcp_write", source: "mcp" }));
    registry.registerCategory("custom", "dangerous");

    expect(registry.get("read")?.name).toBe("read");
    expect(registry.getCategory("read")).toBe("readonly");
    expect(registry.getCategory("module_probe")).toBe("write");
    expect(registry.getCategory("skill")).toBe("skill");
    expect(registry.getCategory("mcp_read")).toBe("readonly");
    expect(registry.getCategory("mcp_write")).toBe("write");
    expect(registry.getCategory("custom")).toBe("dangerous");
    expect(registry.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: "skill",
          name: "skill",
          source: "skill",
        }),
      ]),
    );
  });

  it("does not trust MCP read-only hints from an untrusted server", () => {
    const registry = createToolRegistry();

    registry.register(
      createTool({
        annotations: { readOnlyHint: true },
        isTrusted: false,
        name: "mcp_untrusted_read",
        source: "mcp",
      }),
    );

    expect(registry.getCategory("mcp_untrusted_read")).toBe("write");
  });

  it("ties skill discovery to the loader across primary and subagent allowlists", () => {
    const registry = createToolRegistry();
    registry.register(createTool({ name: "find_skills", source: "skill" }));
    registry.register(createTool({ name: "skill", source: "skill" }));
    for (const isSubagent of [true, false]) {
      const names = (tools: Record<string, boolean>): string[] =>
        registry
          .getAvailableTools({ isSubagent, tools })
          .map((tool) => tool.name);
      expect(names({ "*": false, skill: true })).toEqual([
        "find_skills",
        "skill",
      ]);
      expect(names({ "*": true, skill: false })).toEqual([]);
      expect(names({ skill: false, find_skills: true })).toEqual([]);
      expect(names({ skill: true, find_skills: false })).toEqual(["skill"]);
    }
  });

  it("lists the same tools across permission modes while honoring agent config and subagent restrictions", () => {
    const registry = createToolRegistry();
    const parameters = {
      properties: { path: { type: "string" } },
      required: ["path"],
      type: "object",
    };
    for (const toolName of [
      "read",
      "edit",
      "web_search",
      "goal_update",
      "agent",
      "todo_read",
      "todo_write",
    ]) {
      registry.register(
        createTool({
          name: toolName,
          parametersJsonSchema: toolName === "read" ? parameters : {},
        }),
      );
    }

    expect(
      registry
        .getAvailableTools({
          tools: { web_search: false },
        })
        .map((tool) => tool.name),
    ).toEqual([
      "read",
      "edit",
      "goal_update",
      "agent",
      "todo_read",
      "todo_write",
    ]);
    expect(
      registry
        .getAvailableTools({
          isSubagent: true,
          tools: { "*": true },
        })
        .map((tool) => tool.name),
    ).toEqual([
      "read",
      "edit",
      "web_search",
      "goal_update",
      "todo_read",
      "todo_write",
    ]);
    expect(
      registry
        .getAvailableTools({
          tools: { "*": false, read: true },
        })
        .map((tool) => tool.name),
    ).toEqual(["read"]);
    expect(
      registry.getAvailableTools({}).find((tool) => tool.name === "read")
        ?.parameters,
    ).toBe(parameters);
  });
});

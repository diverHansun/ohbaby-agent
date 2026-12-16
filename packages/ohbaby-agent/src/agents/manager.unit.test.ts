import { describe, expect, it, vi } from "vitest";
import { AgentManager } from "./manager.js";
import { AgentRegistry } from "./registry.js";
import type { AgentsConfig } from "./types.js";

async function createManager(): Promise<AgentManager> {
  const registry = new AgentRegistry({
    configLoader: (): AgentsConfig => ({
      agents: {
        audit: {
          description: "Audit files",
          mode: "subagent",
          name: "audit",
          tools: { include: ["read", "grep"] },
        },
        narrow: {
          description: "Narrow primary",
          mode: "primary",
          name: "narrow",
          tools: { exclude: ["bash"], include: ["read", "bash", "edit"] },
        },
      },
    }),
  });
  await registry.initialize();
  return new AgentManager({ registry });
}

describe("AgentManager", () => {
  it("warns only for configured legacy permissions without changing tool availability", async () => {
    const warning = vi.fn();
    const manager = new AgentManager({
      registry: new AgentRegistry({
        configLoader: (): AgentsConfig => ({
          agents: {
            legacy: {
              name: "legacy",
              mode: "primary",
              permission: { edit: "deny" },
              tools: { include: ["edit"] },
            },
          },
        }),
      }),
    });
    await manager.initialize(warning);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining(
        'legacy (global) configuration "permission" is deprecated and ignored',
      ),
    );
    expect(manager.getAgentToolsConfig("legacy")).toMatchObject({
      edit: true,
    });
  });

  it("gets, lists, and resolves the default primary agent", async () => {
    const manager = await createManager();

    expect(manager.get("build")).toMatchObject({ name: "build" });
    expect(manager.getDefault()).toBe("build");
    expect(
      manager.list({ mode: "primary" }).map((agent) => agent.name),
    ).toEqual(["build", "plan", "narrow"]);
  });

  it("converts include and exclude tool config to scheduler booleans", async () => {
    const manager = await createManager();

    expect(manager.getAgentToolsConfig("narrow")).toEqual({
      "*": false,
      bash: false,
      edit: true,
      read: true,
    });
  });

  it("forces recursive tools and session recall off for subagents", async () => {
    const manager = await createManager();

    expect(manager.getAgentToolsConfig("audit")).toEqual({
      "*": false,
      grep: true,
      read: true,
      agent: false,
      history: false,
    });
  });

  it("registers generic as the default broad subagent role", async () => {
    const manager = await createManager();

    expect(manager.get("generic")).toMatchObject({
      mode: "subagent",
      name: "generic",
    });
    expect(
      manager.getAgentToolsConfig("generic", { isSubagent: true }),
    ).toEqual({
      "*": false,
      bash: true,
      edit: true,
      glob: true,
      grep: true,
      list: true,
      read: true,
      view_image: true,
      select_tools: true,
      skill: true,
      skill_resource: true,
      agent: false,
      history: false,
      task: true,
      todo_read: true,
      todo_write: true,
      web_fetch: true,
      web_search: true,
      write: true,
    });
    for (const role of ["explore", "research"] as const) {
      expect(
        manager.getAgentToolsConfig(role, { isSubagent: true }),
      ).toMatchObject({
        bash: true,
        task: true,
      });
    }
  });

  it.each(["task_output", "task_kill", "task_list"])(
    "rejects legacy %s only when the configured role is selected",
    async (legacyTool) => {
      for (const field of ["include", "exclude"] as const) {
        const tools = { [field]: ["bash", legacyTool] };
        const registry = new AgentRegistry({
          configLoader: (): AgentsConfig => ({
            agents: {
              legacy: {
                name: "legacy",
                mode: "primary",
                tools,
              },
            },
          }),
        });
        const manager = new AgentManager({ registry });
        await expect(manager.initialize()).resolves.toBeUndefined();
        await expect(manager.getRuntimeAgent("build")).resolves.toBeDefined();
        expect(manager.get("legacy")?.tools).toEqual(tools);
        expect(() => manager.getAgentToolsConfig("legacy")).toThrow(
          `tools.${field}: ${legacyTool}`,
        );
        expect(() => manager.getAgentConfig("legacy")).toThrow(/use task/);
        await expect(manager.getRuntimeAgent("legacy")).rejects.toThrow(
          /review access/,
        );
      }
    },
  );

  it("rejects primary agents when requested as subagents", async () => {
    const registry = new AgentRegistry({
      configLoader: (): AgentsConfig => ({ agents: {} }),
    });
    await registry.initialize();
    const manager = new AgentManager({ registry });

    for (const primaryAgentName of ["build", "plan"] as const) {
      await expect(
        manager.getRuntimeAgent(primaryAgentName, { isSubagent: true }),
      ).rejects.toThrow(
        /primary agents|subagent roles|generic, explore, research/i,
      );
    }
  });
});

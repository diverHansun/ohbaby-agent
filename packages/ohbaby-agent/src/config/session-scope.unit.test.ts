import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDefaultDirectory } from "../paths/default-directory.js";
import { loadAgentConfigWithOrigins } from "./agents/loaders.js";
import { settingsConfigVersion } from "./llm/config-coordination.js";
import { loadMcpConfigWithOrigins } from "./mcp/loaders.js";
import {
  resolveInstanceConfigProjectDirectory,
  resolveSessionConfigScope,
} from "./session-scope.js";
import {
  getDefaultSkillDirectories,
  loadSkillConfig,
  loadSkillConfigLenient,
} from "./skill/loaders.js";
import { createInstructionsReminderProvider } from "../services/instructions/reminder.js";

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value, null, 2), "utf8");
}

describe("session config scope & explicit global-only loaders", () => {
  let root: string;
  let globalHome: string;
  let defaultDir: string;
  let projectDir: string;
  let fakeCwd: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-config-scope-"));
    globalHome = path.join(root, ".ohbaby");
    projectDir = path.join(root, "project-a");
    fakeCwd = path.join(root, "cwd-trap");
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("OHBABY_HOME", globalHome);
    defaultDir = resolveDefaultDirectory();
    await fs.mkdir(globalHome, { recursive: true });
    await fs.mkdir(defaultDir, { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeCwd, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("treats the default directory as global-only and preserves real projects", () => {
    expect(resolveInstanceConfigProjectDirectory(null)).toBeNull();
    expect(resolveInstanceConfigProjectDirectory(undefined)).toBeNull();
    expect(resolveInstanceConfigProjectDirectory(defaultDir)).toBeNull();
    expect(resolveInstanceConfigProjectDirectory(projectDir)).toBe(projectDir);
  });

  it("resolves root session scope across subagents, side chats, removed sessions, and cycles", async () => {
    const records = new Map([
      [
        "bound-root",
        {
          id: "bound-root",
          isSubagent: false,
          workspaceDirectory: projectDir,
        },
      ],
      [
        "removed-root",
        {
          id: "removed-root",
          isSubagent: false,
          workspaceDirectory: undefined,
        },
      ],
      [
        "moved-root",
        {
          id: "moved-root",
          isSubagent: false,
          workspaceDirectory: path.join(root, "project-b"),
        },
      ],
      [
        "child-of-bound",
        {
          id: "child-of-bound",
          isSubagent: true,
          parentId: "bound-root",
          workspaceDirectory: projectDir,
        },
      ],
      [
        "side-of-removed",
        {
          id: "side-of-removed",
          isSubagent: false,
          sideChat: {
            mainSessionId: "removed-root",
            boundaryMessageId: "b1",
            ownerPid: process.pid,
          },
          workspaceDirectory: projectDir,
        },
      ],
      [
        "cycle-a",
        {
          id: "cycle-a",
          isSubagent: false,
          parentId: "cycle-b",
          workspaceDirectory: projectDir,
        },
      ],
      [
        "cycle-b",
        {
          id: "cycle-b",
          isSubagent: false,
          parentId: "cycle-a",
          workspaceDirectory: projectDir,
        },
      ],
    ]);
    const lookupSession = (id: string) => Promise.resolve(records.get(id));

    expect(
      await resolveSessionConfigScope({
        instanceProjectDirectory: null,
        sessionId: "bound-root",
        lookupSession,
      }),
    ).toBe("global");
    expect(
      await resolveSessionConfigScope({
        instanceProjectDirectory: projectDir,
        sessionId: "bound-root",
        lookupSession,
      }),
    ).toBe("project");
    expect(
      await resolveSessionConfigScope({
        instanceProjectDirectory: projectDir,
        sessionId: "removed-root",
        lookupSession,
      }),
    ).toBe("global");
    expect(
      await resolveSessionConfigScope({
        instanceProjectDirectory: projectDir,
        sessionId: "moved-root",
        lookupSession,
      }),
    ).toBe("global");
    expect(
      await resolveSessionConfigScope({
        instanceProjectDirectory: projectDir,
        sessionId: "child-of-bound",
        lookupSession,
      }),
    ).toBe("project");
    expect(
      await resolveSessionConfigScope({
        instanceProjectDirectory: projectDir,
        sessionId: "side-of-removed",
        lookupSession,
      }),
    ).toBe("global");
    expect(
      await resolveSessionConfigScope({
        instanceProjectDirectory: projectDir,
        sessionId: "cycle-a",
        lookupSession,
      }),
    ).toBe("global");
  });

  it("skips project configs when projectDirectory is null instead of falling back to process.cwd()", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(fakeCwd);
    await writeJson(path.join(globalHome, "agents", "settings.json"), {
      agents: {
        shared: {
          name: "shared",
          mode: "primary",
          description: "Global shared",
          prompt: "GLOBAL",
        },
      },
    });
    await writeJson(path.join(fakeCwd, ".ohbaby", "agents", "settings.json"), {
      agents: {
        shared: {
          name: "shared",
          mode: "primary",
          description: "CWD trap",
          prompt: "CWD_TRAP",
        },
        trapOnly: {
          name: "trap-only",
          mode: "primary",
          description: "Trap",
        },
      },
    });
    await writeJson(path.join(globalHome, "mcp", "settings.json"), {
      mcpServers: {
        demo: { command: "global-cmd", args: [] },
      },
    });
    await writeJson(path.join(fakeCwd, ".ohbaby", "mcp", "settings.json"), {
      mcpServers: {
        demo: { command: "cwd-trap-cmd", args: [] },
        trapOnly: { command: "trap-only-cmd", args: [] },
      },
    });
    const globalSkillDir = path.join(root, "extra-global-skills");
    const trapSkillDir = path.join(root, "extra-trap-skills");
    await writeJson(path.join(globalHome, "skills", "settings.json"), {
      directories: [{ path: globalSkillDir, scope: "user" }],
    });
    await writeJson(path.join(fakeCwd, ".ohbaby", "skills", "settings.json"), {
      directories: [{ path: trapSkillDir, scope: "project" }],
    });

    const agents = await loadAgentConfigWithOrigins({ projectDirectory: null });
    expect(Object.keys(agents.agents)).toEqual(["shared"]);
    expect(agents.agents.shared.prompt).toBe("GLOBAL");
    expect(agents.origins).toEqual({ shared: "global" });

    const mcp = await loadMcpConfigWithOrigins({ projectDirectory: null });
    expect(Object.keys(mcp.mcpServers)).toEqual(["demo"]);
    expect(mcp.mcpServers.demo).toMatchObject({ command: "global-cmd" });
    expect(mcp.origins).toEqual({ demo: "global" });

    const defaultDirs = getDefaultSkillDirectories({ projectDirectory: null });
    expect(defaultDirs.every((dir) => dir.scope === "user")).toBe(true);
    expect(defaultDirs.some((dir) => dir.path.startsWith(fakeCwd))).toBe(false);

    const skillConfig = await loadSkillConfig({ projectDirectory: null });
    expect(skillConfig.directories.map((dir) => dir.path)).toEqual([
      globalSkillDir,
    ]);
    const lenientSkillConfig = await loadSkillConfigLenient({
      projectDirectory: null,
    });
    expect(lenientSkillConfig.directories.map((dir) => dir.path)).toEqual([
      globalSkillDir,
    ]);
  });

  it("ignores default directory settings files in settingsConfigVersion", async () => {
    const beforeNull = await settingsConfigVersion(null);
    const beforeDefault = await settingsConfigVersion(defaultDir);
    expect(beforeDefault).toEqual(beforeNull);

    for (const domain of ["mcp", "agents", "skills"] as const) {
      await writeJson(
        path.join(defaultDir, ".ohbaby", domain, "settings.json"),
        { changed: true },
      );
    }

    expect(await settingsConfigVersion(defaultDir)).toEqual(beforeDefault);
    expect(await settingsConfigVersion(null)).toEqual(beforeNull);
  });

  it("skips project instructions when configScope is global or projectRoot is default", async () => {
    await fs.writeFile(path.join(globalHome, "AGENTS.md"), "GLOBAL_RULES");
    await fs.writeFile(path.join(projectDir, "AGENTS.md"), "PROJECT_A_RULES");
    await fs.writeFile(path.join(defaultDir, "AGENTS.md"), "DEFAULT_TRAP");

    const provider = createInstructionsReminderProvider();
    const base = {
      sessionId: "s1",
      isSubagent: false,
      history: [],
      fullHistory: [],
      protectedInputs: [],
    } as const;

    const globalOnly = await provider.collect({
      ...base,
      directory: projectDir,
      projectRoot: projectDir,
      configScope: "global",
    });
    expect(globalOnly?.text).toContain("GLOBAL_RULES");
    expect(globalOnly?.text).not.toContain("PROJECT_A_RULES");

    const defaultOnly = await provider.collect({
      ...base,
      directory: defaultDir,
      projectRoot: defaultDir,
    });
    expect(defaultOnly?.text).toContain("GLOBAL_RULES");
    expect(defaultOnly?.text).not.toContain("DEFAULT_TRAP");

    const projectBound = await provider.collect({
      ...base,
      directory: projectDir,
      projectRoot: projectDir,
      configScope: "project",
    });
    expect(projectBound?.text).toContain("GLOBAL_RULES");
    expect(projectBound?.text).toContain("PROJECT_A_RULES");
  });
});

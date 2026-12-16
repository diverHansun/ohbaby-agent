import { createBus } from "../bus/index.js";
import { createPermissionState } from "../permission/index.js";
import { createToolScheduler } from "../core/tool-scheduler/index.js";
import { createTestEnvironment } from "../execution/testing.js";
import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import type {
  ToolCommandContext,
  ToolExecutionEnvironment,
} from "../core/tool-scheduler/index.js";
import type { TrustedRoot } from "../sandbox/index.js";
import {
  buildSkillToolDescription,
  createFindSkillsTool,
  createSkillResourceTool,
  createSkillTool,
  formatSkillToolOutput,
} from "./tool.js";
import type { SkillContent, SkillInfo, SkillResourceContent } from "./types.js";

function activationEnvironment(
  trustPath: NonNullable<ToolExecutionEnvironment["trustPath"]>,
): ToolExecutionEnvironment {
  return createTestEnvironment({
    containsTrustedPath: (): boolean => false,
    resolveCommandContext: (): ToolCommandContext => ({
      cwd: "/workspace",
      kind: "host-local",
    }),
    resolvePath: (inputPath: string) => inputPath,
    resolvePathForExisting: (inputPath: string): Promise<string> =>
      Promise.resolve(inputPath),
    resolvePathForWrite: (inputPath: string): Promise<string> =>
      Promise.resolve(inputPath),
    trustPath,
    trustedRoots: (): readonly TrustedRoot[] => [],
    workdir: "/workspace",
  });
}

function skill(input: {
  readonly name: string;
  readonly description: string;
  readonly disableModelInvocation?: boolean;
}): SkillInfo {
  return {
    allowedTools: [],
    baseDir: `/skills/${input.name}`,
    description: input.description,
    disableModelInvocation: input.disableModelInvocation ?? false,
    frontmatter: {
      description: input.description,
      name: input.name,
    },
    location: `/skills/${input.name}/SKILL.md`,
    metadata: {},
    name: input.name,
    scope: "project",
    source: "project-native",
    userInvocable: true,
  };
}

function content(info: SkillInfo): SkillContent {
  return {
    baseDir: info.baseDir,
    content: "# Instructions\n\nDo the thing.",
    files: ["script.ts"],
    info,
  };
}

function resource(info: SkillInfo): SkillResourceContent {
  return {
    baseDir: info.baseDir,
    content: "Reference notes\n",
    info,
    path: "references/notes.md",
  };
}

describe("SkillTool", () => {
  it("keeps the published async signatures without reading the catalog", async () => {
    const registry = {
      listModelInvocable: vi.fn(),
      get: vi.fn(),
      load: vi.fn(),
    };
    const oldOptions = { contextWindowTokens: 1024 };
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- Verify the published compatibility API.
    const description = buildSkillToolDescription(registry, oldOptions);
    const tool = createSkillTool(registry, oldOptions);
    expect(description).toBeInstanceOf(Promise);
    expect(tool).toBeInstanceOf(Promise);
    expect((await tool).description).toBe(await description);
    expect(await description).toContain("find_skills");
    expect(registry.listModelInvocable).not.toHaveBeenCalled();
  });

  it("searches the current model-invocable catalog without returning bodies or paths", async () => {
    const entries = [
      skill({ name: "code-review", description: "Review changes" }),
      skill({
        name: "private",
        description: "Review",
        disableModelInvocation: true,
      }),
    ];
    const search = createFindSkillsTool({
      listModelInvocable: () => Promise.resolve(entries),
    });
    const context = {
      callId: "c",
      sessionId: "s",
      messageId: "m",
      signal: new AbortController().signal,
    };
    expect((await search.execute({ query: "review" }, context)).output).toBe(
      JSON.stringify([{ name: "code-review", description: "Review changes" }]),
    );
    const visibleDescription = "发布检查 " + "x".repeat(244);
    entries.splice(
      0,
      1,
      skill({ name: "release", description: visibleDescription + "🚀" }),
    );
    expect((await search.execute({ query: "review" }, context)).output).toBe(
      JSON.stringify([]),
    );
    expect((await search.execute({ query: "发布" }, context)).output).toBe(
      JSON.stringify([{ name: "release", description: visibleDescription }]),
    );
    expect(search.description).not.toContain("code-review");
  });

  it("executes by loading and formatting skill content", async () => {
    const codeReview = skill({
      name: "code-review",
      description: "Review code",
    });
    const tool = await createSkillTool({
      get: (name: string) => {
        expect(name).toBe("code-review");
        return Promise.resolve(codeReview);
      },
      listModelInvocable: () => Promise.resolve([codeReview]),
      load: (name: string) => {
        expect(name).toBe("code-review");
        return Promise.resolve(content(codeReview));
      },
    });

    const result = await tool.execute(
      { name: "code-review" },
      {
        callId: "call_1",
        messageId: "message_1",
        sessionId: "session_1",
        signal: new AbortController().signal,
      },
    );

    expect(tool).toMatchObject({
      category: "skill",
      name: "skill",
      source: "skill",
    });
    expect(result.output).toContain("## Skill: code-review");
    expect(result.output).toContain("**Scope**: project");
    expect(result.output).toContain("**Source**: project-native");
    expect(result.output).toContain(
      "**Workspace output directory**: .ohbaby/skill-output/code-review",
    );
    expect(result.output).toContain(
      "Create the workspace output directory before passing it to scripts.",
    );
    expect(result.output).toContain("**Available files**");
    expect(result.metadata).toEqual({
      dir: "/skills/code-review",
      files: ["script.ts"],
      name: "code-review",
      outputDirRelative: ".ohbaby/skill-output/code-review",
    });
  });

  it("activates the exact skill base directory and workspace output directory after loading", async () => {
    const codeReview = skill({
      name: "code-review",
      description: "Review code",
    });
    const trustPath = vi.fn();
    const tool = await createSkillTool({
      get: () => Promise.resolve(codeReview),
      listModelInvocable: () => Promise.resolve([codeReview]),
      load: () => Promise.resolve(content(codeReview)),
    });

    await tool.execute(
      { name: "code-review" },
      {
        callId: "call_1",
        environment: activationEnvironment(trustPath),
        messageId: "message_1",
        sessionId: "session_1",
        signal: new AbortController().signal,
      },
    );

    expect(trustPath).toHaveBeenNthCalledWith(1, {
      kind: "active-skill",
      path: "/skills/code-review",
      source: "code-review",
    });
    expect(trustPath).toHaveBeenNthCalledWith(2, {
      kind: "skill-output",
      path: path.join("/workspace", ".ohbaby", "skill-output", "code-review"),
      source: "code-review",
    });
  });

  it("defensively keeps unsafe registry skill names inside an encoded workspace output directory", async () => {
    const unusual = skill({
      name: "../bad",
      description: "Unusual skill name",
    });
    const trustPath = vi.fn();
    const tool = await createSkillTool({
      get: () => Promise.resolve(unusual),
      listModelInvocable: () => Promise.resolve([unusual]),
      load: () => Promise.resolve(content(unusual)),
    });

    const result = await tool.execute(
      { name: "../bad" },
      {
        callId: "call_1",
        environment: activationEnvironment(trustPath),
        messageId: "message_1",
        sessionId: "session_1",
        signal: new AbortController().signal,
      },
    );

    const segment = `skill-${Buffer.from("../bad", "utf8").toString(
      "base64url",
    )}`;
    expect(result.metadata).toMatchObject({
      outputDir: path.join("/workspace", ".ohbaby", "skill-output", segment),
      outputDirRelative: [".ohbaby", "skill-output", segment].join("/"),
    });
    expect(trustPath).toHaveBeenNthCalledWith(2, {
      kind: "skill-output",
      path: path.join("/workspace", ".ohbaby", "skill-output", segment),
      source: "../bad",
    });
  });

  it("blocks direct model loads for model-disabled skills", async () => {
    const hidden = skill({
      description: "Hidden",
      disableModelInvocation: true,
      name: "hidden",
    });
    const tool = await createSkillTool({
      get: () => Promise.resolve(hidden),
      listModelInvocable: () => Promise.resolve([]),
      load: () => {
        throw new Error("disabled skill should not load");
      },
    });

    await expect(
      tool.execute(
        { name: "hidden" },
        {
          callId: "call_1",
          messageId: "message_1",
          sessionId: "session_1",
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow(/disabled for model invocation/u);
  });

  it("formats content without an empty helper section", () => {
    const info = skill({ name: "plain", description: "Plain" });
    expect(
      formatSkillToolOutput({ ...content(info), files: [] }),
    ).not.toContain("**Available files**");
  });

  it("adds an abbreviated list notice outside the helper paths", () => {
    const info = skill({ name: "example", description: "Example" });
    const result = formatSkillToolOutput({
      ...content(info),
      files: ["helper.ts"],
      filesTruncated: true,
    });
    expect(result).toContain("- helper.ts\n\nThis file list is abbreviated.");
  });

  it("reads skill resources through a dedicated read-only tool", async () => {
    const info = skill({ name: "docs", description: "Docs" });
    const tool = createSkillResourceTool({
      get: (name: string) => {
        expect(name).toBe("docs");
        return Promise.resolve(info);
      },
      readResource: (name: string, resourcePath: string) => {
        expect(name).toBe("docs");
        expect(resourcePath).toBe("references/notes.md");
        return Promise.resolve(resource(info));
      },
    });

    const result = await tool.execute(
      { name: "docs", path: "references/notes.md" },
      {
        callId: "call_1",
        messageId: "message_1",
        sessionId: "session_1",
        signal: new AbortController().signal,
      },
    );

    expect(tool).toMatchObject({
      annotations: { readOnlyHint: true },
      category: "skill",
      name: "skill_resource",
      source: "skill",
    });
    expect(result.output).toContain("Reference notes");
    expect(result.metadata).toEqual({
      dir: "/skills/docs",
      name: "docs",
      path: "references/notes.md",
    });
  });

  it("activates the exact skill base directory and workspace output directory after reading a resource", async () => {
    const info = skill({ name: "docs", description: "Docs" });
    const trustPath = vi.fn();
    const tool = createSkillResourceTool({
      get: () => Promise.resolve(info),
      readResource: () => Promise.resolve(resource(info)),
    });

    await tool.execute(
      { name: "docs", path: "references/notes.md" },
      {
        callId: "call_1",
        environment: activationEnvironment(trustPath),
        messageId: "message_1",
        sessionId: "session_1",
        signal: new AbortController().signal,
      },
    );

    expect(trustPath).toHaveBeenNthCalledWith(1, {
      kind: "active-skill",
      path: "/skills/docs",
      source: "docs",
    });
    expect(trustPath).toHaveBeenNthCalledWith(2, {
      kind: "skill-output",
      path: path.join("/workspace", ".ohbaby", "skill-output", "docs"),
      source: "docs",
    });
  });

  it("blocks model resource reads for model-disabled skills", async () => {
    const info = skill({
      description: "Hidden docs",
      disableModelInvocation: true,
      name: "hidden-docs",
    });
    const tool = createSkillResourceTool({
      get: () => Promise.resolve(info),
      readResource: () => {
        throw new Error("disabled skill resource should not load");
      },
    });

    await expect(
      tool.execute(
        { name: "hidden-docs", path: "references/notes.md" },
        {
          callId: "call_1",
          messageId: "message_1",
          sessionId: "session_1",
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow(/disabled for model invocation/u);
  });
});

it("find_skills uses the child's local rules and its frozen root level across refresh", async () => {
  const bus = createBus();
  let elevated = true;
  const state = createPermissionState({
    bus,
    readSessionSettings: (id) => ({
      mode: "auto",
      level: id === "root" && elevated ? "full-access" : "default",
    }),
  });
  state.addSessionRule("child", {
    tool: "skill",
    pattern: "review",
    decision: "deny",
    scope: "session",
  });
  const scheduler = createToolScheduler({
    bus,
    permissionState: state,
    resolveOwner: (request) => ({ ...request, rootSessionId: "root" }),
  });
  scheduler.register(
    createFindSkillsTool(
      {
        refresh: () => {
          elevated = false;
          return Promise.resolve();
        },
        listModelInvocable: () =>
          Promise.resolve([
            skill({ name: "review", description: "Review code" }),
          ]),
      },
      state,
    ),
  );
  const request = {
    sessionId: "child",
    messageId: "m",
    toolName: "find_skills",
    params: { query: "review" },
  };
  const first = await scheduler.execute({ ...request, callId: "first" });
  expect(first.output).toContain("Review code");
  const next = await scheduler.execute({ ...request, callId: "next" });
  expect(next.output).toBe("[]");
});

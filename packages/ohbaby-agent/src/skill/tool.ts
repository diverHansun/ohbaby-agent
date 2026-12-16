import { permissionForCall } from "../permission/state.js";
import { sliceHeadSafe } from "../utils/truncate.js";
import { Buffer } from "node:buffer";
import { RankedTextSearch } from "../utils/ranked-text-search.js";
import path from "node:path";
import { withToolAdmission } from "../core/tool-scheduler/tool-admission.js";
import type {
  Tool,
  ToolExecutionResult,
} from "../core/tool-scheduler/index.js";
import {
  evaluatePermission,
  type PermissionStateStore,
} from "../permission/index.js";
import type { SkillContent, SkillInfo, SkillResourceContent } from "./types.js";

const SKILL_DESCRIPTION =
  "Load the instructions for an installed skill by name. Use find_skills to discover relevant skills.";
const MAX_SEARCH_RESULTS = 8;
const MAX_DESCRIPTION_LENGTH = 250;
const SAFE_SKILL_OUTPUT_SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export interface SkillToolRegistry {
  get(name: string): Promise<SkillInfo | undefined>;
  listModelInvocable(): Promise<readonly SkillInfo[]>;
  load(name: string): Promise<SkillContent>;
}

export interface SkillResourceToolRegistry {
  get(name: string): Promise<SkillInfo | undefined>;
  readResource(
    name: string,
    resourcePath: string,
  ): Promise<SkillResourceContent>;
}

export interface SkillDescriptionOptions {
  readonly contextWindowTokens?: number;
}

interface SkillRuntimePaths {
  readonly outputDir?: string;
  readonly outputDirRelative: string;
}

function requiredString(params: Record<string, unknown>, name: string): string {
  const value = params[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Expected parameter "${name}" to be a non-empty string.`);
  }
  return value;
}

async function assertModelInvocable(
  registry: { get(name: string): Promise<SkillInfo | undefined> },
  name: string,
): Promise<void> {
  const skill = await registry.get(name);
  if (!skill) {
    throw new Error(`Skill "${name}" not found.`);
  }
  if (skill.disableModelInvocation) {
    throw new Error(`Skill "${name}" is disabled for model invocation.`);
  }
}

/** @deprecated Read the fixed description from the skill tool. Use find_skills to discover skills. */
export function buildSkillToolDescription(
  _registry: Pick<SkillToolRegistry, "listModelInvocable">,
  _options?: SkillDescriptionOptions,
): Promise<string> {
  return Promise.resolve(SKILL_DESCRIPTION);
}

export function createFindSkillsTool(
  registry: Pick<SkillToolRegistry, "listModelInvocable"> & {
    refresh?(): Promise<void>;
  },
  permissions?: Pick<PermissionStateStore, "getLevel" | "getSessionRules">,
): Tool {
  return withToolAdmission(
    {
      name: "find_skills",
      source: "skill",
      category: "skill",
      annotations: { readOnlyHint: true },
      description:
        "Search installed skills available to this session by name or task. Call skill(name) to load a matching skill.",
      parametersJsonSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Skill name or keywords describing the task.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      async execute(params, context): Promise<ToolExecutionResult> {
        const query = requiredString(params, "query");
        const level =
          context.permissionLevel ??
          permissions?.getLevel(
            context.owner?.rootSessionId ?? context.sessionId,
          );
        await registry.refresh?.();
        const state =
          permissions && level
            ? permissionForCall(permissions, context.sessionId, level)
            : undefined;
        const skills = (await registry.listModelInvocable()).filter(
          ({ name, disableModelInvocation }) =>
            !disableModelInvocation &&
            (!state ||
              evaluatePermission(
                {
                  sessionId: context.sessionId,
                  messageId: context.messageId,
                  callId: context.callId,
                  toolName: "skill",
                  category: "skill",
                  readsRegisteredSkill: true,
                  params: { name },
                },
                state,
              ).type !== "deny"),
        );
        const byName = new Map(
          skills.map((skill) => [skill.name, skill.description]),
        );
        const search = new RankedTextSearch(
          skills.map((skill) => ({
            name: skill.name,
            text: `${skill.name} ${skill.description}`,
          })),
        );
        const matches = search
          .search(query, MAX_SEARCH_RESULTS)
          .map(({ name }) => ({
            name,
            description: sliceHeadSafe(
              byName.get(name) ?? "",
              MAX_DESCRIPTION_LENGTH,
            ),
          }));
        return { output: JSON.stringify(matches) };
      },
    },
    { readsRegisteredSkill: true },
  );
}

export function formatSkillToolOutput(content: SkillContent): string {
  return formatSkillToolOutputWithRuntimePaths(content, {
    outputDirRelative: workspaceOutputDirectory(content.info.name),
  });
}

function formatSkillToolOutputWithRuntimePaths(
  content: SkillContent,
  runtimePaths: SkillRuntimePaths,
): string {
  const lines = [
    `## Skill: ${content.info.name}`,
    "",
    `**Base directory**: ${content.baseDir}`,
    `**Scope**: ${content.info.scope}`,
    `**Source**: ${content.info.source}`,
    `**Workspace output directory**: ${runtimePaths.outputDirRelative}`,
  ];

  if (content.info.allowedTools.length > 0) {
    lines.push("", "**Declared tools**:");
    for (const tool of content.info.allowedTools) {
      lines.push(`- ${tool}`);
    }
  }

  if (content.files.length > 0) {
    lines.push("", "**Available files**:");
    for (const file of content.files) {
      lines.push(`- ${file}`);
    }
  }

  if (content.filesTruncated) {
    lines.push(
      "",
      "This file list is abbreviated. Use a known path relative to the skill directory to read other resources.",
    );
  }

  lines.push(
    "",
    "**Script execution notes**:",
    "- Run scripts from the base directory by absolute path, or change into the base directory before using relative script paths.",
    "- Create the workspace output directory before passing it to scripts.",
    "- Keep generated files in the workspace output directory unless the user explicitly approves another location.",
  );

  lines.push("", content.content.trim());
  return lines.join("\n").trimEnd();
}

export function formatSkillResourceToolOutput(
  content: SkillResourceContent,
): string {
  return [
    `## Skill resource: ${content.info.name}/${content.path}`,
    "",
    content.content.trimEnd(),
  ].join("\n");
}

function workspaceOutputDirectory(name: string): string {
  return [".ohbaby", "skill-output", skillOutputDirectorySegment(name)].join(
    "/",
  );
}

function skillOutputDirectorySegment(name: string): string {
  return SAFE_SKILL_OUTPUT_SEGMENT.test(name)
    ? name
    : `skill-${Buffer.from(name, "utf8").toString("base64url")}`;
}

export async function activateSkillRuntime(input: {
  readonly baseDir: string;
  readonly environment?: Pick<
    NonNullable<Parameters<Tool["execute"]>[1]["environment"]>,
    "workdir" | "trustPath"
  >;
  readonly name: string;
}): Promise<SkillRuntimePaths> {
  const outputDirRelative = workspaceOutputDirectory(input.name);
  await input.environment?.trustPath?.({
    kind: "active-skill",
    path: input.baseDir,
    source: input.name,
  });
  const workdir = input.environment?.workdir;
  const outputDir = workdir
    ? path.join(
        workdir,
        ".ohbaby",
        "skill-output",
        skillOutputDirectorySegment(input.name),
      )
    : undefined;
  if (outputDir) {
    await input.environment?.trustPath?.({
      kind: "skill-output",
      path: outputDir,
      source: input.name,
    });
  }
  return outputDir === undefined
    ? { outputDirRelative }
    : { outputDir, outputDirRelative };
}

export function createSkillTool(
  registry: SkillToolRegistry,
  _options?: SkillDescriptionOptions,
): Promise<Tool> {
  const tool: Tool = {
    annotations: { readOnlyHint: true },
    category: "skill",
    description: SKILL_DESCRIPTION,
    name: "skill",
    parametersJsonSchema: {
      additionalProperties: false,
      properties: {
        name: {
          description: 'The skill name to load, for example "code-review".',
          type: "string",
        },
      },
      required: ["name"],
      type: "object",
    },
    source: "skill",
    async execute(params, context): Promise<ToolExecutionResult> {
      const name = requiredString(params, "name");
      await assertModelInvocable(registry, name);
      const content = await registry.load(name);
      const runtimePaths = await activateSkillRuntime({
        baseDir: content.baseDir,
        environment: context.environment,
        name: content.info.name,
      });
      return {
        metadata: {
          dir: content.baseDir,
          files: [...content.files],
          ...(content.filesTruncated ? { filesTruncated: true } : {}),
          name: content.info.name,
          ...runtimePaths,
        },
        output: formatSkillToolOutputWithRuntimePaths(content, runtimePaths),
      };
    },
  };
  return Promise.resolve(
    withToolAdmission(tool, { readsRegisteredSkill: true }),
  );
}

export function createSkillResourceTool(
  registry: SkillResourceToolRegistry,
): Tool {
  const tool: Tool = {
    annotations: { readOnlyHint: true },
    category: "skill",
    description:
      "Read a helper or reference file from a loaded skill directory by relative path.",
    name: "skill_resource",
    parametersJsonSchema: {
      additionalProperties: false,
      properties: {
        name: {
          description: 'The skill name, for example "code-review".',
          type: "string",
        },
        path: {
          description:
            'Relative helper file path from the skill directory, for example "references/guide.md".',
          type: "string",
        },
      },
      required: ["name", "path"],
      type: "object",
    },
    source: "skill",
    async execute(params, context): Promise<ToolExecutionResult> {
      const name = requiredString(params, "name");
      await assertModelInvocable(registry, name);
      const content = await registry.readResource(
        name,
        requiredString(params, "path"),
      );
      await activateSkillRuntime({
        baseDir: content.baseDir,
        environment: context.environment,
        name: content.info.name,
      });
      return {
        metadata: {
          dir: content.baseDir,
          name: content.info.name,
          path: content.path,
        },
        output: formatSkillResourceToolOutput(content),
      };
    },
  };
  return withToolAdmission(tool, { readsRegisteredSkill: true });
}

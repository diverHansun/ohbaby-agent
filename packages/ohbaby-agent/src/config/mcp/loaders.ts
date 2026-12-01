import fs from "node:fs/promises";
import path from "node:path";
import {
  OHBABY_DIR_NAME,
  resolveOhbabyHome,
  resolveProjectOhbabyRoot,
} from "../../paths/index.js";
import {
  isLegacySseConfig,
  MCP_LEGACY_SSE_MIGRATION,
  McpConfigAccessError,
  McpConfigParseError,
  McpConfigValidationError,
  McpRawServersConfigSchema,
  McpServersConfigSchema,
} from "./types.js";
import type {
  McpServerConfig,
  McpServersConfig,
  RawLegacySseConfig,
} from "./types.js";

export const MCP_CONFIG_DIR_NAME = "mcp";
export const MCP_CONFIG_FILE_NAME = "settings.json";
export const OHBABY_CONFIG_DIR_NAME = OHBABY_DIR_NAME;

const EMPTY_CONFIG: McpServersConfig = { mcpServers: {} };
const UTF8_BOM = "\uFEFF";

export interface LoadMcpConfigOptions {
  readonly globalPath?: string;
  readonly projectPath?: string | null;
  readonly homeDirectory?: string;
  readonly projectDirectory?: string | null;
}

export function getGlobalMcpConfigPath(homeDirectory?: string): string {
  return path.join(
    resolveOhbabyHome({ homeDirectory }),
    MCP_CONFIG_DIR_NAME,
    MCP_CONFIG_FILE_NAME,
  );
}

export function getProjectMcpConfigPath(
  projectDirectory = process.cwd(),
): string {
  return path.join(
    resolveProjectOhbabyRoot(projectDirectory),
    MCP_CONFIG_DIR_NAME,
    MCP_CONFIG_FILE_NAME,
  );
}

export function validateMcpConfig(
  config: unknown,
  sourcePath: string,
): McpServersConfig {
  const result = McpServersConfigSchema.safeParse(config);
  if (!result.success) {
    throw new McpConfigValidationError(sourcePath, result.error.issues);
  }
  return result.data;
}

async function readMcpConfigJson(configPath: string): Promise<unknown> {
  let content: string;
  try {
    content = await fs.readFile(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return EMPTY_CONFIG;
    }
    throw new McpConfigAccessError(configPath, error);
  }

  try {
    return JSON.parse(
      content.startsWith(UTF8_BOM) ? content.slice(1) : content,
    );
  } catch (error) {
    throw new McpConfigParseError(configPath, error);
  }
}

export async function loadMcpConfigFromPath(
  configPath: string,
): Promise<McpServersConfig> {
  return validateMcpConfig(await readMcpConfigJson(configPath), configPath);
}

export async function loadMcpConfigForMigration(
  configPath: string,
): Promise<Record<string, McpServerConfig | RawLegacySseConfig>> {
  const result = McpRawServersConfigSchema.safeParse(
    await readMcpConfigJson(configPath),
  );
  if (!result.success) {
    throw new McpConfigValidationError(configPath, result.error.issues);
  }

  const entries = Object.entries(result.data.mcpServers);
  const supported = validateMcpConfig(
    {
      mcpServers: Object.fromEntries(
        entries.filter(([, config]) => !isLegacySseConfig(config)),
      ),
    },
    configPath,
  ).mcpServers;
  return Object.fromEntries(
    entries.map(([name, config]) => [
      name,
      isLegacySseConfig(config) ? config : supported[name],
    ]),
  );
}

export function mergeMcpConfigs(
  globalConfig: McpServersConfig,
  projectConfig: McpServersConfig,
): McpServersConfig {
  return {
    mcpServers: {
      ...globalConfig.mcpServers,
      ...projectConfig.mcpServers,
    },
  };
}

export type McpConfigOrigin = "global" | "project" | "plugin";

export type McpConfigWithOrigins = McpServersConfig & {
  readonly origins?: Readonly<Record<string, McpConfigOrigin>>;
  readonly unsupportedServers?: Readonly<
    Record<string, { readonly enabled: boolean; readonly error: string }>
  >;
};

export async function loadMcpConfig(
  options: LoadMcpConfigOptions = {},
): Promise<McpServersConfig> {
  const { mcpServers } = await loadMcpConfigWithOrigins(options);
  return { mcpServers };
}

export async function loadMcpConfigWithOrigins(
  options: LoadMcpConfigOptions = {},
): Promise<McpConfigWithOrigins> {
  const globalPath =
    options.globalPath ?? getGlobalMcpConfigPath(options.homeDirectory);
  const projectPath =
    options.projectPath === null ||
    (options.projectPath === undefined && options.projectDirectory === null)
      ? null
      : (options.projectPath ??
        getProjectMcpConfigPath(options.projectDirectory ?? undefined));
  const [globalEntries, projectEntries] = await Promise.all([
    loadMcpConfigForMigration(globalPath),
    projectPath === null
      ? Promise.resolve<Record<string, McpServerConfig | RawLegacySseConfig>>(
          {},
        )
      : loadMcpConfigForMigration(projectPath),
  ]);

  const origins = Object.fromEntries<"global" | "project">([
    ...Object.keys(globalEntries).map((name) => [name, "global"] as const),
    ...Object.keys(projectEntries).map((name) => [name, "project"] as const),
  ]);
  const supported: [string, McpServerConfig][] = [];
  const unsupported: [string, { enabled: boolean; error: string }][] = [];
  for (const [name, config] of Object.entries({
    ...globalEntries,
    ...projectEntries,
  })) {
    if (config.type !== "sse") {
      supported.push([name, config]);
      continue;
    }
    const sourcePath =
      projectPath !== null && origins[name] === "project"
        ? projectPath
        : globalPath;
    unsupported.push([
      name,
      {
        enabled: config.enabled !== false,
        error: `Invalid MCP configuration at ${sourcePath}: mcpServers.${name}.type: ${MCP_LEGACY_SSE_MIGRATION}`,
      },
    ]);
  }

  return {
    mcpServers: Object.fromEntries(supported),
    origins,
    ...(unsupported.length
      ? { unsupportedServers: Object.fromEntries(unsupported) }
      : {}),
  };
}

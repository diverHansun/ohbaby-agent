import type {
  UiSettingsGlobalMcpServer,
  UiSettingsMcpServerUpdate,
} from "ohbaby-sdk";
import { z } from "zod";
import { coordinateModelConfig } from "../llm/config-coordination.js";
import { writeFileAtomically } from "../secrets/atomic-file.js";
import { redactSettingsArgs, redactSettingsUrl } from "../secrets/redaction.js";
import {
  getGlobalMcpConfigPath,
  getProjectMcpConfigPath,
  loadMcpConfigForMigration,
  validateMcpConfig,
} from "./loaders.js";
import {
  legacySseIssue,
  McpHttpConfigSchema,
  McpProtocolModeSchema,
} from "./types.js";
import type { McpServerConfig, RawLegacySseConfig } from "./types.js";

const SecretPatchSchema = z
  .object({
    set: z.record(z.string()).optional(),
    unset: z.array(z.string()).optional(),
  })
  .strict();
export const McpServerPatchSchema = z
  .object({
    transport: z
      .preprocess(
        (value, context) => {
          if (value === "sse") context.addIssue(legacySseIssue([]));
          return value;
        },
        z.enum(["stdio", "http", "http_streamable"]),
      )
      .optional(),
    enabled: z.boolean().optional(),
    trust: z.boolean().optional(),
    timeout: z.number().int().positive().optional(),
    protocol: McpProtocolModeSchema.optional(),
    includeTools: z.array(z.string()).optional(),
    excludeTools: z.array(z.string()).optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    cwd: z.string().optional(),
    url: z.string().url().optional(),
    env: SecretPatchSchema.optional(),
    headers: SecretPatchSchema.optional(),
  })
  .strict();
export type McpServerPatch = UiSettingsMcpServerUpdate;

const httpFields = McpHttpConfigSchema.innerType().shape;
const LegacySseSettingsSchema = z.object({
  enabled: httpFields.enabled.optional().catch(undefined),
  trust: httpFields.trust.optional().catch(undefined),
  timeout: httpFields.timeout.optional().catch(undefined),
  includeTools: httpFields.includeTools.catch(undefined),
  excludeTools: httpFields.excludeTools.catch(undefined),
  headers: z.record(z.unknown()).optional().catch(undefined),
});

function parseHttpUrl(value: unknown): URL | null {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "http:" || url?.protocol === "https:" ? url : null;
}

function legacySseMigrationFields(
  config: RawLegacySseConfig,
  transport: McpServerPatch["transport"],
  url: string | undefined,
): Record<string, unknown> {
  if (transport === undefined) {
    throw new z.ZodError([legacySseIssue(["transport"])]);
  }
  const { headers, includeTools, excludeTools, ...common } =
    LegacySseSettingsSchema.parse(config);
  const fields = includeTools?.some((name) => excludeTools?.includes(name))
    ? common
    : { ...common, includeTools, excludeTools };
  if (transport === "stdio") return fields;

  const previous = parseHttpUrl(config.url);
  const replacement = parseHttpUrl(url);
  // Fragments never reach the HTTP endpoint.
  if (
    replacement === null ||
    replacement.href.split("#", 1)[0] === previous?.href.split("#", 1)[0]
  ) {
    throw new z.ZodError([legacySseIssue(["url"])]);
  }
  if (previous?.origin !== replacement.origin || headers === undefined) {
    return fields;
  }
  return {
    ...fields,
    headers: Object.fromEntries(
      Object.entries(headers).filter(([, value]) => typeof value === "string"),
    ),
  };
}

export class McpServerNotFoundError extends Error {
  readonly code = "MCP_SERVER_NOT_FOUND";
  constructor() {
    super("Global MCP server not found");
  }
}

function projectServer(
  name: string,
  config: McpServerConfig,
): UiSettingsGlobalMcpServer {
  const { type: transport, ...common } = config;
  // Read-only projections mask credentials; execution retains the saved values.
  if (config.type === "stdio") {
    const { env, ...fields } = common as Omit<typeof config, "type">;
    return {
      name,
      ...fields,
      args: redactSettingsArgs(config),
      transport,
      envKeys: Object.keys(env ?? {}),
      headerKeys: [] as string[],
    };
  }
  const { headers, url, ...fields } = common as Omit<
    Exclude<McpServerConfig, { type: "stdio" }>,
    "type"
  >;
  return {
    name,
    ...fields,
    url: redactSettingsUrl(url, Object.values(headers ?? {})),
    transport,
    envKeys: [] as string[],
    headerKeys: Object.keys(headers ?? {}),
  };
}
export function readGlobalMcpServers(): Promise<UiSettingsGlobalMcpServer[]> {
  return coordinateModelConfig(undefined, async () => {
    const servers = await loadMcpConfigForMigration(getGlobalMcpConfigPath());
    return Object.entries(servers).flatMap(([name, config]) =>
      config.type === "sse" ? [] : [projectServer(name, config)],
    );
  });
}
function applySecretPatch(
  existing: unknown,
  patch: z.infer<typeof SecretPatchSchema>,
): Record<string, string> {
  const values = {
    ...(existing as Record<string, string> | undefined),
    ...patch.set,
  };
  for (const key of patch.unset ?? []) Reflect.deleteProperty(values, key);
  return values;
}
export function updateGlobalMcpServer(
  name: string,
  input: McpServerPatch,
): Promise<UiSettingsGlobalMcpServer> {
  return coordinateModelConfig(undefined, async () => {
    const patch = McpServerPatchSchema.parse(input);
    const configPath = getGlobalMcpConfigPath();
    const servers = await loadMcpConfigForMigration(configPath);
    const existing = Object.hasOwn(servers, name) ? servers[name] : undefined;
    const { transport, env, headers, ...fields } = patch;
    const next: Record<string, unknown> = {
      ...(existing?.type === "sse"
        ? legacySseMigrationFields(existing, transport, fields.url)
        : existing),
      ...fields,
      type: transport ?? existing?.type ?? "stdio",
    };
    if (
      transport !== undefined &&
      existing !== undefined &&
      (transport === "stdio") !== (existing.type === "stdio")
    ) {
      for (const key of transport === "stdio"
        ? ["url", "headers"]
        : ["command", "args", "cwd", "env"])
        Reflect.deleteProperty(next, key);
      Object.assign(next, fields);
    }
    if (env !== undefined) next.env = applySecretPatch(next.env, env);
    if (headers !== undefined)
      next.headers = applySecretPatch(next.headers, headers);
    const config = validateMcpConfig(
      { mcpServers: { [name]: next } },
      configPath,
    ).mcpServers[name];
    await writeFileAtomically(
      configPath,
      `${JSON.stringify({ mcpServers: { ...servers, [name]: config } }, null, 2)}\n`,
    );
    return projectServer(name, config);
  });
}
export function deleteGlobalMcpServer(name: string): Promise<void> {
  return coordinateModelConfig(undefined, async () => {
    const configPath = getGlobalMcpConfigPath();
    const servers = await loadMcpConfigForMigration(configPath);
    if (!Object.hasOwn(servers, name)) throw new McpServerNotFoundError();
    Reflect.deleteProperty(servers, name);
    await writeFileAtomically(
      configPath,
      `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`,
    );
  });
}
export async function globalMcpOverriddenIn(
  name: string,
  directories: readonly string[],
): Promise<string[]> {
  const overridden = await Promise.allSettled(
    directories.map(async (directory) => {
      const servers = await loadMcpConfigForMigration(
        getProjectMcpConfigPath(directory),
      );
      return Object.hasOwn(servers, name) ? directory : undefined;
    }),
  );
  return overridden.flatMap((result) =>
    result.status === "fulfilled" && result.value !== undefined
      ? [result.value]
      : [],
  );
}

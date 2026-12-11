import type {
  UiSettingsAboutResponse,
  UiSettingsModelsResponse,
  UiSettingsModelProbeResponse,
  UiSettingsSearchResponse,
  UiSettingsHistoryResponse,
  UiSettingsGlobalMcpServersResponse,
  UiSettingsMcpServerUpdateResponse,
  UiSettingsMcpServerDeleteResponse,
} from "ohbaby-sdk";
import type { Hono, Context } from "hono";
import {
  readModelSettings,
  refreshStaleModelMetadata,
  createModelEntry,
  updateModelEntry,
  selectModelEntry,
  selectSubagentModel,
  probeModelEntry,
  deleteModelEntry,
  deleteModelProvider,
  ModelEntryCreateSchema,
  ModelEntryPatchSchema,
  ModelEntrySelectSchema,
  ModelEntrySubagentSelectSchema,
  readSearchSettings,
  updateSearchSettings,
  SearchSettingsPatchSchema,
  readHistorySettings,
  updateHistorySettings,
  HistorySettingsPatchSchema,
  readGlobalMcpServers,
  updateGlobalMcpServer,
  deleteGlobalMcpServer,
  globalMcpOverriddenIn,
  McpServerPatchSchema,
  resolveOhbabyHome,
  ensureDefaultDirectory,
  getAgentPackageVersion,
  type SettingsDomain,
} from "ohbaby-agent";
import { readJsonWithLimit } from "../request-helpers.js";
import { settingsErrorBody, validationFields } from "./settings-errors.js";

interface GlobalSettingsRoutesContext {
  isAuthorized(header: string | undefined): boolean;
  loadedDirectories(): readonly string[];
  notify(domains: readonly SettingsDomain[]): Promise<void>;
  readonly modelMetadataRefreshSignal?: AbortSignal;
  readonly packageVersion?: string;
  readonly diagnosticsFile?: string;
  readonly logDirectory?: string;
}
export function registerGlobalSettingsRoutes(
  app: Hono,
  ctx: GlobalSettingsRoutesContext,
): void {
  const handle =
    (work: (context: Context) => Promise<Response>) =>
    async (context: Context): Promise<Response> => {
      if (!ctx.isAuthorized(context.req.header("authorization")))
        return context.json(
          settingsErrorBody("UNAUTHORIZED", "Unauthorized"),
          401,
        );
      try {
        return await work(context);
      } catch (error) {
        return settingsFailure(context, error);
      }
    };
  const modelOptions = {
    onDiscovery: (): Promise<void> => ctx.notify(["model"]),
  };
  app.get(
    "/v1/settings/models",
    handle(async (context) => {
      const models = await readModelSettings();
      if (ctx.modelMetadataRefreshSignal)
        void refreshStaleModelMetadata({
          signal: ctx.modelMetadataRefreshSignal,
          onChange: modelOptions.onDiscovery,
        });
      return context.json({
        ok: true,
        ...models,
      } satisfies UiSettingsModelsResponse);
    }),
  );
  app.post(
    "/v1/settings/models/profiles",
    handle(async (context) => {
      const parsed = await readJsonWithLimit(context.req.raw);
      if (!parsed.ok) return unreadableBody(context, parsed);
      const result = await createModelEntry(
        ModelEntryCreateSchema.parse(parsed.value),
        modelOptions,
      );
      await ctx.notify(["model"]);
      return context.json({
        ok: true,
        ...result,
      } satisfies UiSettingsModelsResponse);
    }),
  );
  app.patch(
    "/v1/settings/models/profiles/:id",
    handle(async (context) => {
      const parsed = await readJsonWithLimit(context.req.raw);
      if (!parsed.ok) return unreadableBody(context, parsed);
      const result = await updateModelEntry(
        context.req.param("id") ?? "",
        ModelEntryPatchSchema.parse(parsed.value),
        modelOptions,
      );
      await ctx.notify(["model"]);
      return context.json({
        ok: true,
        ...result,
      } satisfies UiSettingsModelsResponse);
    }),
  );
  app.post(
    "/v1/settings/models/active",
    handle(async (context) => {
      const parsed = await readJsonWithLimit(context.req.raw);
      if (!parsed.ok) return unreadableBody(context, parsed);
      const { id } = ModelEntrySelectSchema.parse(parsed.value);
      const result = await selectModelEntry(id, modelOptions);
      await ctx.notify(["model"]);
      return context.json({
        ok: true,
        ...result,
      } satisfies UiSettingsModelsResponse);
    }),
  );
  app.post(
    "/v1/settings/models/subagent",
    handle(async (context) => {
      const parsed = await readJsonWithLimit(context.req.raw);
      if (!parsed.ok) return unreadableBody(context, parsed);
      const { id, reasoning } = ModelEntrySubagentSelectSchema.parse(
        parsed.value,
      );
      const result = await selectSubagentModel(id, reasoning, modelOptions);
      await ctx.notify(["model"]);
      return context.json({
        ok: true,
        ...result,
      } satisfies UiSettingsModelsResponse);
    }),
  );
  app.post(
    "/v1/settings/models/probe",
    handle(async (context) => {
      const parsed = await readJsonWithLimit(context.req.raw);
      if (!parsed.ok) return unreadableBody(context, parsed);
      const { id } = ModelEntrySelectSchema.parse(parsed.value);
      return context.json({
        ok: true,
        reasoning: await probeModelEntry(id, modelOptions),
      } satisfies UiSettingsModelProbeResponse);
    }),
  );
  app.delete(
    "/v1/settings/models/profiles/:id",
    handle(async (context) => {
      const result = await deleteModelEntry(
        context.req.param("id") ?? "",
        modelOptions,
      );
      await ctx.notify(["model"]);
      return context.json({
        ok: true,
        ...result,
      } satisfies UiSettingsModelsResponse);
    }),
  );
  app.delete(
    "/v1/settings/models/providers/:providerId",
    handle(async (context) => {
      const result = await deleteModelProvider(
        context.req.param("providerId") ?? "",
        modelOptions,
      );
      await ctx.notify(["model"]);
      return context.json({
        ok: true,
        ...result,
      } satisfies UiSettingsModelsResponse);
    }),
  );
  app.get(
    "/v1/settings/about",
    handle(async (context) =>
      context.json({
        ok: true,
        version: ctx.packageVersion ?? getAgentPackageVersion(),
        ohbabyHome: resolveOhbabyHome(),
        defaultDirectory: await ensureDefaultDirectory(),
        ...(ctx.diagnosticsFile
          ? { diagnosticsFile: ctx.diagnosticsFile }
          : {}),
        ...(ctx.logDirectory ? { logDirectory: ctx.logDirectory } : {}),
      } satisfies UiSettingsAboutResponse),
    ),
  );
  app.get(
    "/v1/settings/search",
    handle(async (context) =>
      context.json({
        ok: true,
        ...(await readSearchSettings()),
      } satisfies UiSettingsSearchResponse),
    ),
  );
  app.put(
    "/v1/settings/search",
    handle(async (context) => {
      const parsed = await readJsonWithLimit(context.req.raw);
      if (!parsed.ok) return unreadableBody(context, parsed);
      const patch = SearchSettingsPatchSchema.parse(parsed.value);
      const settings = await updateSearchSettings(patch);
      await ctx.notify(["search"]);
      return context.json({
        ok: true,
        ...settings,
      } satisfies UiSettingsSearchResponse);
    }),
  );
  app.get(
    "/v1/settings/history",
    handle(async (context) =>
      context.json({
        ok: true,
        ...(await readHistorySettings()),
      } satisfies UiSettingsHistoryResponse),
    ),
  );
  app.put(
    "/v1/settings/history",
    handle(async (context) => {
      const parsed = await readJsonWithLimit(context.req.raw);
      if (!parsed.ok) return unreadableBody(context, parsed);
      const settings = await updateHistorySettings(
        HistorySettingsPatchSchema.parse(parsed.value),
      );
      await ctx.notify(["history"]);
      return context.json({
        ok: true,
        ...settings,
      } satisfies UiSettingsHistoryResponse);
    }),
  );
  app.get(
    "/v1/settings/mcp/servers",
    handle(async (context) =>
      context.json({
        ok: true,
        servers: await readGlobalMcpServers(),
      } satisfies UiSettingsGlobalMcpServersResponse),
    ),
  );
  app.put(
    "/v1/settings/mcp/servers/:name",
    handle(async (context) => {
      const parsed = await readJsonWithLimit(context.req.raw);
      if (!parsed.ok) return unreadableBody(context, parsed);
      const patch = McpServerPatchSchema.parse(parsed.value);
      const name = context.req.param("name") ?? "";
      const server = await updateGlobalMcpServer(name, patch);
      const overriddenIn = await globalMcpOverriddenIn(
        name,
        ctx.loadedDirectories(),
      );
      await ctx.notify(["mcp"]);
      return context.json({
        ok: true,
        ...server,
        overriddenIn,
      } satisfies UiSettingsMcpServerUpdateResponse);
    }),
  );
  app.delete(
    "/v1/settings/mcp/servers/:name",
    handle(async (context) => {
      await deleteGlobalMcpServer(context.req.param("name") ?? "");
      await ctx.notify(["mcp"]);
      return context.json({
        ok: true,
      } satisfies UiSettingsMcpServerDeleteResponse);
    }),
  );
}

function settingsFailure(context: Context, error: unknown): Response {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  if (code === "MODEL_NOT_FOUND")
    return context.json(
      settingsErrorBody("MODEL_NOT_FOUND", "Model entry not found"),
      404,
    );
  if (code === "MODEL_CONFIG_INCOMPLETE")
    return context.json(
      settingsErrorBody(
        "MODEL_CONFIG_INCOMPLETE",
        "Model configuration incomplete",
      ),
      400,
    );
  if (code === "MCP_SERVER_NOT_FOUND")
    return context.json(
      settingsErrorBody("MCP_SERVER_NOT_FOUND", "Global MCP server not found"),
      404,
    );
  if (
    code === "VALIDATION_FAILED" ||
    (error instanceof Error && error.name === "ZodError")
  )
    return context.json(
      settingsErrorBody(
        "VALIDATION_FAILED",
        "Invalid settings",
        validationFields(error),
      ),
      400,
    );
  return context.json(
    settingsErrorBody("SETTINGS_ACCESS_FAILED", "Unable to access settings"),
    500,
  );
}

function unreadableBody(
  context: Context,
  parsed: { readonly message: string; readonly status: number },
): Response {
  return parsed.status === 413
    ? context.json(settingsErrorBody("REQUEST_TOO_LARGE", parsed.message), 413)
    : context.json(settingsErrorBody("INVALID_JSON", parsed.message), 400);
}

import { SESSION_TITLE_MAX_LENGTH, UI_REASONING_STATUSES } from "ohbaby-sdk";

export function createOpenApiDocument(
  packageVersion: string | undefined,
): Record<string, unknown> {
  const recoveryParameters = [
    {
      name: "x-ohbaby-client-id",
      in: "header",
      required: true,
      schema: { type: "string", minLength: 1 },
    },
    {
      name: "runtimeEpoch",
      in: "query",
      required: true,
      schema: { type: "string", minLength: 1 },
    },
    {
      name: "bindingGeneration",
      in: "query",
      required: true,
      schema: { type: "integer", minimum: 1 },
    },
  ];
  const recoveryResponses = {
    "200": {
      description:
        "Source-owned data with its original session version and current binding",
    },
    "400": { description: "Invalid query or cursor" },
    "409": { description: "Session binding changed or scope is unavailable" },
    "426": { description: "Session recovery capability is unsupported" },
    "503": { description: "Source projection or control is unavailable" },
  };

  const ref = (name: string): Record<string, unknown> => ({
    $ref: `#/components/schemas/${name}`,
  });
  const string = { type: "string" };
  const strings = { type: "array", items: string };
  const positiveInteger = { type: "integer", minimum: 1 };
  const autoCompactWindowTokens = {
    ...positiveInteger,
    maximum: Number.MAX_SAFE_INTEGER,
  };
  const nullableOverride = {
    type: ["integer", "null"],
    minimum: 1,
    description: "User override. Omission preserves it; null clears it.",
  };
  const numericView = {
    contextWindowTokens: positiveInteger,
    detectedContextWindowTokens: positiveInteger,
    effectiveContextWindowTokens: positiveInteger,
    maxOutputTokens: positiveInteger,
    detectedMaxOutputTokens: positiveInteger,
    effectiveMaxOutputTokens: positiveInteger,
    contextDiscovery: {
      type: "object",
      required: ["status"],
      properties: {
        status: { enum: ["detecting", "identified", "unknown"] },
        reason: string,
      },
    },
    tokenBudgetIssue: {
      type: "object",
      required: ["code", "contextWindowTokens", "maxOutputTokens"],
      properties: {
        code: { const: "MODEL_TOKEN_LIMITS_INCOMPATIBLE" },
        contextWindowTokens: positiveInteger,
        maxOutputTokens: positiveInteger,
      },
    },
    reasoningNotice: { const: "unsupported-anthropic-effort-cleared" },
  };
  const keyEnv = {
    type: ["string", "null"],
    pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
    description:
      "Omitted preserves the reference; null detaches this entry from credentials.",
  };
  const apiKey = {
    type: "string",
    writeOnly: true,
    description:
      "Omitted keeps the saved key; empty detaches target usage; a nonempty value replaces it with shared-reference isolation. Never returned.",
  };
  const modelFields = {
    provider: {
      type: "string",
      minLength: 1,
      description:
        "Free-text grouping label; never selects a protocol or capability rule.",
    },
    model: { type: "string", minLength: 1 },
    baseUrl: { type: "string", format: "uri", pattern: "^https?://" },
    interfaceProvider: {
      enum: ["openai-compatible", "openai-responses", "anthropic"],
    },
    promptCache: { enum: ["auto", "enabled", "disabled"] },
    conversationUpdates: {
      type: "boolean",
      description:
        "Enables conversation updates for this verified model profile. Defaults to false.",
    },
    label: string,
    apiKeyEnv: keyEnv,
    apiKey,
    autoCompactWindowTokens,
    contextWindowTokens: positiveInteger,
    maxOutputTokens: positiveInteger,
    reasoning: ref("ReasoningConfig"),
  };
  const searchDefaults = {
    searchDepth: { enum: ["basic", "advanced"] },
    maxResults: { type: "integer", minimum: 1, maximum: 20 },
    topic: { enum: ["general", "news", "finance"] },
    timeout: {
      type: "integer",
      minimum: 1,
      maximum: 600,
      description: "Seconds",
    },
  };
  const mcpFields = {
    transport: { enum: ["stdio", "http", "http_streamable"] },
    enabled: { type: "boolean" },
    trust: { type: "boolean" },
    timeout: positiveInteger,
    protocol: {
      type: "string",
      enum: ["auto", "2026-07-28", "legacy"],
      description:
        "Negotiation mode for this MCP server. Connections use auto when no mode is saved.",
    },
    includeTools: strings,
    excludeTools: strings,
    command: string,
    args: strings,
    cwd: string,
    url: { type: "string", format: "uri" },
  };
  const settingsSchemas = {
    SettingsError: {
      type: "object",
      required: ["ok", "error"],
      properties: {
        ok: { const: false },
        error: {
          type: "object",
          required: ["message"],
          properties: { message: string, code: string },
        },
      },
    },
    SettingsOk: {
      type: "object",
      required: ["ok"],
      properties: { ok: { const: true } },
    },
    SettingsModelCreate: {
      type: "object",
      additionalProperties: false,
      required: ["provider", "model", "baseUrl", "interfaceProvider"],
      properties: modelFields,
    },
    SettingsModelPatch: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...modelFields,
        autoCompactWindowTokens: {
          ...nullableOverride,
          maximum: Number.MAX_SAFE_INTEGER,
        },
        contextWindowTokens: nullableOverride,
        maxOutputTokens: nullableOverride,
        reasoning: { anyOf: [ref("ReasoningConfig"), { type: "null" }] },
        label: {
          type: ["string", "null"],
          description: "null clears the label; omission preserves it.",
        },
      },
    },
    ConnectModelInput: {
      type: "object",
      required: ["provider", "model", "baseUrl"],
      properties: {
        provider: modelFields.provider,
        model: modelFields.model,
        baseUrl: modelFields.baseUrl,
        interfaceProvider: modelFields.interfaceProvider,
        apiKeyEnv: string,
        apiKey,
        contextWindowTokens: nullableOverride,
        maxOutputTokens: nullableOverride,
        reasoning: ref("ReasoningConfig"),
      },
    },
    CurrentModelConfig: {
      type: "object",
      required: [
        "id",
        "source",
        "provider",
        "model",
        "baseUrl",
        "interfaceProvider",
        "effectiveContextWindowTokens",
        "effectiveMaxOutputTokens",
        "contextDiscovery",
      ],
      properties: {
        id: string,
        source: { enum: ["explicit", "default"] },
        provider: string,
        model: string,
        baseUrl: string,
        interfaceProvider: modelFields.interfaceProvider,
        apiKeyEnv: string,
        ...numericView,
        reasoning: ref("ReasoningCapabilityView"),
      },
    },
    SettingsModelTarget: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: { id: { type: "string", minLength: 1 } },
    },
    SettingsModelSubagentSelect: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: {
          type: ["string", "null"],
          minLength: 1,
          description: "Stable saved entry ID. Null follows the chat model.",
        },
        reasoning: ref("ReasoningConfig"),
      },
    },
    SettingsModel: {
      type: "object",
      required: [
        "id",
        "provider",
        "model",
        "apiKeyConfigured",
        "configurationComplete",
        "effectiveContextWindowTokens",
        "effectiveMaxOutputTokens",
        "contextDiscovery",
        "reasoning",
      ],
      description:
        "Saved connection in original order. Incomplete historical entries may omit connection fields. URLs are redacted; no raw keys or fingerprints are returned.",
      properties: {
        id: string,
        provider: string,
        model: string,
        label: string,
        baseUrl: string,
        interfaceProvider: modelFields.interfaceProvider,
        promptCache: modelFields.promptCache,
        conversationUpdates: modelFields.conversationUpdates,
        autoCompactWindowTokens,
        apiKeyEnv: string,
        apiKeyConfigured: { type: "boolean" },
        configurationComplete: { type: "boolean" },
        ...numericView,
        reasoning: ref("ReasoningCapabilityView"),
        reasoningDefault: ref("ReasoningConfig"),
      },
    },
    SettingsModelsResponse: {
      type: "object",
      required: ["ok", "active", "subagent", "models"],
      properties: {
        ok: { const: true },
        active: {
          anyOf: [
            { type: "null" },
            {
              type: "object",
              required: ["id", "provider", "model"],
              properties: { id: string, provider: string, model: string },
            },
          ],
        },
        subagent: {
          description:
            "Global subagent model preference. Null follows the chat model.",
          anyOf: [
            { type: "null" },
            {
              type: "object",
              required: ["id", "provider", "model", "configurationComplete"],
              properties: {
                id: string,
                provider: string,
                model: string,
                label: string,
                configurationComplete: { type: "boolean" },
                reasoning: ref("ReasoningConfig"),
              },
            },
          ],
        },
        models: { type: "array", items: ref("SettingsModel") },
      },
    },
    SettingsModelProbeResponse: {
      type: "object",
      required: ["ok", "reasoning"],
      properties: {
        ok: { const: true },
        reasoning: ref("ReasoningCapabilityView"),
      },
    },
    SettingsSearchUpdate: {
      type: "object",
      additionalProperties: false,
      properties: {
        provider: { const: "tavily" },
        apiKeyEnv: keyEnv,
        apiKey,
        baseUrl: {
          type: ["string", "null"],
          format: "uri",
          description: "null removes the override.",
        },
        defaults: {
          type: "object",
          additionalProperties: false,
          properties: searchDefaults,
        },
      },
    },
    SettingsSearchResponse: {
      type: "object",
      required: ["ok", "provider", "apiKeyEnv", "apiKeyConfigured", "defaults"],
      properties: {
        ok: { const: true },
        provider: { const: "tavily" },
        apiKeyEnv: { type: ["string", "null"] },
        apiKeyConfigured: { type: "boolean" },
        baseUrl: string,
        defaults: {
          type: "object",
          required: Object.keys(searchDefaults),
          properties: searchDefaults,
        },
      },
    },
    SettingsSecretPatch: {
      type: "object",
      additionalProperties: false,
      description:
        "Unmentioned names are retained. Unset wins when a name also appears in set. Values are write-only.",
      properties: {
        set: { type: "object", writeOnly: true, additionalProperties: string },
        unset: strings,
      },
    },
    SettingsHistory: {
      type: "object",
      additionalProperties: false,
      required: ["enabled"],
      properties: { enabled: { type: "boolean" } },
    },
    SettingsHistoryResponse: {
      type: "object",
      required: ["ok", "enabled"],
      properties: { ok: { const: true }, enabled: { type: "boolean" } },
    },
    SettingsMcpServerUpdate: {
      type: "object",
      additionalProperties: false,
      description:
        "Partial update; new servers default to stdio and require a command, HTTP transports require a URL. Omitting protocol keeps the saved mode. Save does not reconnect loaded instances.",
      properties: {
        ...mcpFields,
        env: ref("SettingsSecretPatch"),
        headers: ref("SettingsSecretPatch"),
      },
    },
    SettingsGlobalMcpServer: {
      type: "object",
      required: [
        "name",
        "transport",
        "enabled",
        "trust",
        "timeout",
        "envKeys",
        "headerKeys",
      ],
      properties: {
        name: string,
        ...mcpFields,
        envKeys: strings,
        headerKeys: strings,
      },
      description:
        "Global server configuration with redacted URL and only secret names, never env/header values.",
    },
    SettingsGlobalMcpServersResponse: {
      type: "object",
      required: ["ok", "servers"],
      properties: {
        ok: { const: true },
        servers: { type: "array", items: ref("SettingsGlobalMcpServer") },
      },
    },
    SettingsMcpServerUpdateResponse: {
      allOf: [
        ref("SettingsGlobalMcpServer"),
        {
          type: "object",
          required: ["ok", "overriddenIn"],
          properties: { ok: { const: true }, overriddenIn: strings },
        },
      ],
    },
    SettingsMcpStatusResponse: {
      type: "object",
      required: ["ok", "servers"],
      properties: {
        ok: { const: true },
        servers: {
          type: "array",
          items: {
            type: "object",
            required: [
              "name",
              "origin",
              "enabled",
              "status",
              "toolCount",
              "tools",
            ],
            properties: {
              name: string,
              origin: { enum: ["global", "project", "plugin"] },
              enabled: { type: "boolean" },
              status: {
                enum: ["connected", "failed", "disconnected", "disabled"],
              },
              unsupportedTransport: {
                const: true,
                description:
                  "This historical configuration uses a transport the daemon no longer supports.",
              },
              error: string,
              toolCount: { type: "integer", minimum: 0 },
              tools: {
                type: "array",
                items: {
                  type: "object",
                  required: ["name", "description", "mcpToolName"],
                  properties: {
                    name: string,
                    description: string,
                    mcpToolName: string,
                  },
                },
              },
            },
          },
        },
      },
    },
    SettingsSkillsResponse: {
      type: "object",
      required: ["ok", "skills"],
      properties: {
        ok: { const: true },
        skills: {
          type: "array",
          items: {
            type: "object",
            required: [
              "name",
              "description",
              "source",
              "scope",
              "location",
              "userInvocable",
              "modelInvocable",
            ],
            properties: {
              name: string,
              description: string,
              source: {
                enum: [
                  "project-native",
                  "user-native",
                  "claude-compatible",
                  "agents-compatible",
                  "codex-home",
                  "plugin",
                ],
              },
              scope: { enum: ["user", "project"] },
              location: string,
              userInvocable: { type: "boolean" },
              modelInvocable: { type: "boolean" },
            },
          },
        },
      },
    },
    SettingsAgentsResponse: {
      type: "object",
      required: ["ok", "agents"],
      properties: {
        ok: { const: true },
        agents: {
          type: "array",
          items: {
            type: "object",
            required: ["name", "description", "mode", "hidden", "origin"],
            properties: {
              name: string,
              description: string,
              mode: { enum: ["primary", "subagent", "all"] },
              hidden: { type: "boolean" },
              origin: { enum: ["builtin", "global", "project"] },
            },
          },
        },
      },
    },
    SettingsAboutResponse: {
      type: "object",
      required: ["ok", "version", "ohbabyHome", "defaultDirectory"],
      properties: {
        ok: { const: true },
        version: string,
        ohbabyHome: string,
        defaultDirectory: string,
        diagnosticsFile: string,
        logDirectory: string,
      },
    },
  };
  const directoryParameter = {
    name: "x-ohbaby-directory",
    in: "header",
    required: true,
    schema: { type: "string", minLength: 1 },
    description:
      "Request directory; percent-encode UTF-8 characters when needed for HTTP headers.",
  };
  const pathParameter = (
    name: string,
    description: string,
  ): Record<string, unknown> => ({
    name,
    in: "path",
    required: true,
    schema: { type: "string", minLength: 1 },
    description,
  });
  const sessionIdParameter = pathParameter("id", "Root session ID");
  const filesBinding = [
    sessionIdParameter,
    directoryParameter,
    ...recoveryParameters,
  ];
  const fileQuery = (
    name: string,
    schema: Record<string, unknown>,
    required = false,
  ) => ({
    name,
    in: "query",
    required,
    schema,
  });
  const fileRoot = { type: "string", enum: ["workspace", "session"] };
  const fileWorkspace = {
    type: "string",
    minLength: 1,
    description:
      "Absolute path of a selected workspace. Only valid with root=workspace. Defaults to the primary directory.",
  };
  const fileParameters = [
    ...filesBinding,
    fileQuery("fileGeneration", string, true),
  ];
  const jsonBody = (
    properties: Record<string, unknown>,
    required = Object.keys(properties),
  ): Record<string, unknown> => ({
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required,
          properties,
        },
      },
    },
  });
  const rewindIssues = (reasons: string[]): Record<string, unknown> => ({
    type: "array",
    items: {
      type: "object",
      required: ["path", "reason"],
      properties: { path: string, reason: { type: "string", enum: reasons } },
    },
  });
  const unavailable = rewindIssues([
    "no-backup",
    "backup-lost",
    "not-a-file",
    "unreadable",
  ]);
  const planHash = { type: "string", pattern: "^[a-f0-9]{64}$" };
  const rewindOperation = (
    summary: string,
    input: Record<string, unknown>,
    output: Record<string, unknown>,
  ): Record<string, unknown> => ({
    post: {
      summary,
      security: [{ daemonBearer: [] }],
      parameters: [sessionIdParameter, recoveryParameters[0]],
      requestBody: jsonBody(input),
      responses: {
        "200": {
          description: summary,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: Object.keys(output),
                properties: output,
              },
            },
          },
        },
        "400": { description: "Invalid input or target before compaction" },
        "401": { description: "Unauthorized" },
        "404": { description: "SESSION_NOT_FOUND" },
        "409": {
          description:
            "SESSION_RUNNING, REWIND_UNDO_EXPIRED, session unavailable or client unregistered",
        },
        "500": { description: "REWIND_FILES_FAILED or unexpected failure" },
      },
    },
  });
  const fileErrors = {
    "400": {
      description: "Invalid file path, request, or missing binding parameters",
    },
    "401": { description: "Missing or invalid credentials" },
    "403": {
      description: "System access denied or path outside the selected root",
    },
    "404": { description: "File or directory not found" },
    "409": {
      description:
        "Client is not registered, or the client binding, workspace binding, or Files generation changed",
    },
  };
  const settingsOperation = (
    summary: string,
    response: string,
    options: {
      request?: string;
      instance?: boolean;
      parameter?: Record<string, unknown>;
      errors?: Record<string, string>;
    } = {},
  ): Record<string, unknown> => ({
    summary,
    description: options.instance
      ? "Instance-scoped; bearer authentication and workspace directory header are required."
      : "Global settings; bearer authentication is required, no workspace directory header is required.",
    security: [{ daemonBearer: [] }],
    parameters: [
      ...(options.parameter ? [options.parameter] : []),
      ...(options.instance ? [directoryParameter] : []),
    ],
    ...(options.request
      ? {
          requestBody: {
            required: true,
            content: { "application/json": { schema: ref(options.request) } },
          },
        }
      : {}),
    responses: {
      "200": {
        description: "Successful settings result",
        content: { "application/json": { schema: ref(response) } },
      },
      ...Object.fromEntries(
        Object.entries({
          "401": "Unauthorized bearer token",
          "500": "Settings read or write failed; error text is redacted",
          ...(options.instance
            ? {
                "400": "Missing or invalid workspace directory",
                "503": "Instance settings capability unavailable",
              }
            : {}),
          ...(options.request
            ? {
                "400": "Invalid JSON or settings",
                "413": "Request exceeds 1 MiB body limit",
              }
            : {}),
          ...options.errors,
        }).map(([status, description]) => [
          status,
          {
            description,
            content: { "application/json": { schema: ref("SettingsError") } },
          },
        ]),
      ),
    },
  });
  const targetErrors = {
    "400":
      "Invalid input or MODEL_CONFIG_INCOMPLETE for a saved entry missing connection fields",
    "404": "MODEL_NOT_FOUND",
  };
  const idParameter = pathParameter("id", "Stable saved entry ID.");
  const nameParameter = pathParameter(
    "name",
    "URL-encoded nonempty global server name.",
  );
  const settingsPaths = {
    "/v1/settings/about": {
      get: settingsOperation(
        "Read daemon version and configuration locations",
        "SettingsAboutResponse",
      ),
    },
    "/v1/settings/search": {
      get: settingsOperation(
        "Read redacted global search settings",
        "SettingsSearchResponse",
      ),
      put: settingsOperation(
        "Save search settings; next rounds use the new values",
        "SettingsSearchResponse",
        { request: "SettingsSearchUpdate" },
      ),
    },
    "/v1/settings/history": {
      get: settingsOperation(
        "Read the global session recall setting",
        "SettingsHistoryResponse",
      ),
      put: settingsOperation(
        "Set session recall for the next new run",
        "SettingsHistoryResponse",
        {
          request: "SettingsHistory",
        },
      ),
    },
    "/v1/settings/mcp/servers": {
      get: settingsOperation(
        "Read global MCP configuration without connecting servers",
        "SettingsGlobalMcpServersResponse",
      ),
    },
    "/v1/settings/mcp/servers/{name}": {
      put: settingsOperation(
        "Create or patch a global MCP server without reconnecting",
        "SettingsMcpServerUpdateResponse",
        { request: "SettingsMcpServerUpdate", parameter: nameParameter },
      ),
      delete: settingsOperation(
        "Delete a global MCP server without reconnecting",
        "SettingsOk",
        {
          parameter: nameParameter,
          errors: { "404": "Global MCP server not found" },
        },
      ),
    },
    "/v1/settings/models": {
      get: settingsOperation(
        "Read ordered saved models and nullable active selection; no network discovery",
        "SettingsModelsResponse",
      ),
    },
    "/v1/settings/models/profiles": {
      post: settingsOperation(
        "Append an independent model entry without selecting or deduplicating; return after local save, then fetch metadata only",
        "SettingsModelsResponse",
        { request: "SettingsModelCreate" },
      ),
    },
    "/v1/settings/models/profiles/{id}": {
      patch: settingsOperation(
        "Patch an entry without changing its ID/order; connection or key changes invalidate automatic capabilities and schedule metadata refresh",
        "SettingsModelsResponse",
        {
          request: "SettingsModelPatch",
          parameter: idParameter,
          errors: { "404": "MODEL_NOT_FOUND" },
        },
      ),
      delete: settingsOperation(
        "Delete an entry, retain its key and choose the next complete saved entry if active",
        "SettingsModelsResponse",
        { parameter: idParameter, errors: { "404": "MODEL_NOT_FOUND" } },
      ),
    },
    "/v1/settings/models/providers/{providerId}": {
      delete: settingsOperation(
        "Delete all entries with this provider label in one write; retain keys and advance selection if needed",
        "SettingsModelsResponse",
        {
          parameter: pathParameter(
            "providerId",
            "URL-encoded free-text provider label, including any slash. Compared against normalized saved labels.",
          ),
          errors: { "404": "MODEL_NOT_FOUND: no matching entries" },
        },
      ),
    },
    "/v1/settings/models/active": {
      post: settingsOperation(
        "Select a complete saved entry without network validation; next round uses it and background discovery may actively probe",
        "SettingsModelsResponse",
        { request: "SettingsModelTarget", errors: targetErrors },
      ),
    },
    "/v1/settings/models/subagent": {
      post: settingsOperation(
        "Select a saved entry and optional reasoning for future subagent executions, or follow the chat model",
        "SettingsModelsResponse",
        { request: "SettingsModelSubagentSelect", errors: targetErrors },
      ),
    },
    "/v1/settings/models/probe": {
      post: settingsOperation(
        "Refresh the targeted saved entry without selecting it: builtin rules, then metadata, then active fallback; persist context/capability results, preserve explicit overrides; unknown is successful",
        "SettingsModelProbeResponse",
        { request: "SettingsModelTarget", errors: targetErrors },
      ),
    },
    "/v1/settings/mcp/status": {
      get: settingsOperation(
        "Read effective MCP status and tools for this instance",
        "SettingsMcpStatusResponse",
        { instance: true },
      ),
    },
    "/v1/settings/mcp/reconnect": {
      post: settingsOperation(
        "Reconnect this instance MCP servers and return refreshed tools; no request body",
        "SettingsMcpStatusResponse",
        {
          instance: true,
          errors: { "409": "INSTANCE_BUSY: instance has active work" },
        },
      ),
    },
    "/v1/settings/skills": {
      get: settingsOperation(
        "Read skills for this instance",
        "SettingsSkillsResponse",
        { instance: true },
      ),
    },
    "/v1/settings/agents": {
      get: settingsOperation(
        "Read available agents for this instance",
        "SettingsAgentsResponse",
        { instance: true },
      ),
    },
  };

  const workspaceProperties = {
    workspaceDirectory: { type: ["string", "null"] },
    additionalWorkspaceDirectories: { type: "array", items: string },
  };
  const initialWorkspaces = {
    type: "object",
    properties: workspaceProperties,
    required: Object.keys(workspaceProperties),
  };
  const promptRoute = (imageUpload: boolean): Record<string, unknown> => ({
    post: {
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: imageUpload
                ? ["text", "clientRequestId", "images"]
                : ["text", "clientRequestId"],
              properties: {
                initialWorkspaces,
                text: imageUpload ? string : { type: "string", minLength: 1 },
                ...(imageUpload
                  ? {
                      images: {
                        type: "array",
                        minItems: 1,
                        items: {
                          type: "object",
                          required: ["name", "mimeType", "data"],
                          properties: {
                            name: string,
                            mimeType: {
                              enum: [
                                "image/png",
                                "image/jpeg",
                                "image/gif",
                                "image/webp",
                              ],
                            },
                            data: { type: "string", contentEncoding: "base64" },
                          },
                        },
                      },
                    }
                  : {}),
                clientRequestId: { type: "string", minLength: 1 },
                sessionId: { type: "string", minLength: 1 },
                modelEntryId: {
                  type: "string",
                  minLength: 1,
                  description:
                    "Overrides this submission; a new session also saves it as its model.",
                },
                reasoning: {
                  ...ref("ReasoningConfig"),
                  description:
                    "Overrides effort only. enabled is ignored; thinking is controlled by the model setting.",
                },
              },
            },
          },
        },
      },
      responses: {
        "202": {
          description: "Prompt accepted for asynchronous execution",
        },
      },
      summary: imageUpload
        ? "Submit a prompt with images (10 MiB each, 20 MiB total)"
        : "Submit a prompt",
    },
  });

  return {
    info: {
      title: "ohbaby local daemon API",
      version: packageVersion ?? "0.1.12-dev",
    },
    openapi: "3.1.0",
    components: {
      securitySchemes: { daemonBearer: { type: "http", scheme: "bearer" } },
      schemas: {
        ...settingsSchemas,
        CommandCompletion: {
          type: "object",
          required: [
            "ok",
            "status",
            "commandRunId",
            "clientInvocationId",
            "outputCount",
            "eventCount",
          ],
          properties: {
            ok: { const: true },
            status: { enum: ["completed", "failed"] },
            commandRunId: { type: "string" },
            clientInvocationId: { type: "string" },
            sessionId: { type: "string" },
            outputCount: { type: "integer", minimum: 0 },
            eventCount: {
              type: "integer",
              minimum: 0,
              description:
                "Result and failure events, including actions; excludes started",
            },
            error: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string" },
                message: { type: "string" },
              },
            },
            promptReceipt: {
              type: "object",
              description:
                "Existing UiPromptReceipt with the submitted clientRequestId; only accepted skill commands",
            },
          },
        },
        SessionVersion: {
          type: "object",
          required: [
            "runtimeEpoch",
            "sessionId",
            "viewGeneration",
            "sessionRevision",
          ],
          properties: {
            runtimeEpoch: { type: "string" },
            sessionId: { type: "string" },
            viewGeneration: { type: "string" },
            sessionRevision: { type: "integer", minimum: 0 },
          },
        },
        RecoveryBinding: {
          type: "object",
          required: [
            "runtimeEpoch",
            "permissionEpoch",
            "bindingGeneration",
            "rootSessionId",
            "sessionRecoveryVersion",
          ],
          properties: {
            runtimeEpoch: {
              type: "string",
              description: "Identical to permissionEpoch in this runtime",
            },
            permissionEpoch: { type: "string" },
            bindingGeneration: { type: "integer", minimum: 1 },
            rootSessionId: { type: ["string", "null"] },
            sessionRecoveryVersion: { type: "integer", enum: [0, 1] },
          },
        },

        ReasoningConfig: {
          type: "object",
          additionalProperties: false,
          properties: {
            enabled: { type: "boolean" },
            effort: { type: "string", minLength: 1 },
          },
        },
        ReasoningCapabilityView: {
          type: "object",
          required: ["status", "efforts"],
          properties: {
            status: { type: "string", enum: UI_REASONING_STATUSES },
            mode: { type: "string", enum: ["none", "binary", "effort"] },
            supportsDisabled: { type: "boolean" },
            efforts: { type: "array", items: { type: "string" } },
            default: { $ref: "#/components/schemas/ReasoningConfig" },
            source: { type: "string" },
            reason: { type: "string" },
          },
        },
      },
    },
    paths: {
      "/v1/sessions/{id}/shell-jobs": {
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        get: {
          summary: "List background and unresolved shell tasks",
          parameters: [
            ...recoveryParameters,
            {
              name: "limit",
              in: "query",
              schema: {
                type: "integer",
                minimum: 1,
                maximum: 100,
                default: 20,
              },
            },
            {
              name: "owner",
              in: "query",
              schema: { enum: ["main", "subagents", "subagent"] },
            },
            ...["subagentId", "statuses", "cursor"].map((name) => ({
              name,
              in: "query",
              schema: { type: "string" },
            })),
          ],
          responses: recoveryResponses,
        },
      },
      ...Object.fromEntries(
        ["output", "log", "stop", "abandon"].map((action) => [
          `/v1/sessions/{id}/shell-jobs/{jobId}/${action}`,
          {
            parameters: ["id", "jobId"].map((name) => ({
              name,
              in: "path",
              required: true,
              schema: { type: "string" },
            })),
            ...(action === "output" || action === "log"
              ? {
                  get: {
                    summary:
                      action === "output"
                        ? "Read latest task output"
                        : "Read bounded task log bytes",
                    parameters: [
                      ...recoveryParameters,
                      ...(action === "log"
                        ? [
                            {
                              name: "offset",
                              in: "query",
                              schema: { type: "integer", minimum: 0 },
                            },
                            {
                              name: "maxBytes",
                              in: "query",
                              schema: {
                                type: "integer",
                                minimum: 1,
                                maximum: 65536,
                              },
                            },
                          ]
                        : []),
                    ],
                    responses: recoveryResponses,
                  },
                }
              : {
                  post: {
                    summary:
                      action === "stop"
                        ? "Stop one task"
                        : "Release unconfirmed tracking",
                    parameters: [recoveryParameters[0]],
                    requestBody: {
                      required: true,
                      content: {
                        "application/json": {
                          schema: {
                            type: "object",
                            required:
                              action === "abandon"
                                ? [
                                    "runtimeEpoch",
                                    "bindingGeneration",
                                    "confirm",
                                  ]
                                : ["runtimeEpoch", "bindingGeneration"],
                            properties: {
                              runtimeEpoch: { type: "string" },
                              bindingGeneration: {
                                type: "integer",
                                minimum: 1,
                              },
                              ...(action === "abandon"
                                ? { confirm: { const: true } }
                                : {}),
                            },
                          },
                        },
                      },
                    },
                    responses: recoveryResponses,
                  },
                }),
          },
        ]),
      ),
      ...settingsPaths,
      ...Object.fromEntries(
        ["view", "history", "control"].map((kind) => [
          `/v1/sessions/{id}/${kind}`,
          {
            get: {
              summary: `Read source session ${kind}`,
              parameters: [
                {
                  name: "id",
                  in: "path",
                  required: true,
                  schema: { type: "string" },
                },
                ...recoveryParameters,
                ...(kind === "history"
                  ? [
                      {
                        name: "before",
                        in: "query",
                        schema: { type: "string", maxLength: 4096 },
                      },
                      {
                        name: "limit",
                        in: "query",
                        schema: {
                          type: "integer",
                          minimum: 1,
                          maximum: 200,
                          default: 50,
                        },
                      },
                    ]
                  : []),
              ],
              responses: recoveryResponses,
            },
          },
        ]),
      ),
      "/v1/prompts/receipt": {
        get: {
          summary: "Recover the original prompt receipt without resubmitting",
          parameters: [
            ...recoveryParameters,
            {
              name: "clientRequestId",
              in: "query",
              required: true,
              schema: { type: "string", minLength: 1 },
            },
            { name: "sessionId", in: "query", schema: { type: "string" } },
          ],
          responses: recoveryResponses,
        },
      },

      "/v1/sessions/{id}/model": {
        patch: {
          summary: "Select the session model; null follows the global default",
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string", minLength: 1 },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["modelEntryId"],
                  properties: {
                    modelEntryId: { type: ["string", "null"], minLength: 1 },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Updated session" },
            "400": {
              description:
                "Invalid selection, MODEL_NOT_FOUND or MODEL_CONFIG_INCOMPLETE",
            },
          },
        },
      },
      "/v1/sessions/{id}/reasoning": {
        patch: {
          summary: "Save session reasoning preference",
          description:
            "Saves effort only. enabled is ignored; thinking is controlled by the model setting.",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["reasoning"],
                  properties: {
                    reasoning: {
                      anyOf: [
                        { $ref: "#/components/schemas/ReasoningConfig" },
                        { type: "null" },
                      ],
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Session preference saved" },
            "400": { description: "Invalid preference" },
          },
        },
      },
      "/v1/sessions/{id}/title": {
        patch: {
          summary:
            "Rename a primary session; the title is trimmed, whitespace runs become one space, and the session keeps its place in the list",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["title"],
                  properties: {
                    title: {
                      type: "string",
                      description: `After whitespace normalization, the title must contain 1 to ${String(SESSION_TITLE_MAX_LENGTH)} UTF-16 code units.`,
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Session renamed" },
            "400": {
              description:
                "Empty or too long title, side chat or subagent session",
            },
            "401": { description: "Unauthorized" },
            "409": {
              description: "Client is not registered or session is archived",
            },
          },
        },
      },
      "/v1/clients": {
        post: {
          responses: {
            "200": {
              description: "Registered browser client",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/RecoveryBinding" },
                },
              },
            },
          },
          summary: "Register a browser client view",
        },
      },
      "/v1/clients/current": {
        delete: {
          responses: {
            "200": {
              description:
                "Closes this client's streams and releases the sessions it operates. Running work continues.",
            },
          },
          summary: "Leave as a browser client",
        },
      },
      "/v1/events": {
        get: {
          responses: {
            "200": {
              description:
                "SSE hello includes RecoveryBinding and sessionOccupied; session.occupancy.updated reports whether another client holds the selected session. session.changed carries the unchanged SessionVersion. Every revision for the selected root is delivered, including history-only invalidations. Transport sequence numbers are replay positions only.",
            },
          },
          summary: "Subscribe to replayable event stream",
        },
      },
      "/v1/commands": {
        get: {
          responses: {
            "200": {
              description: "Slash command catalog",
            },
          },
          summary: "List slash commands for a browser client",
        },
        post: {
          responses: {
            "200": {
              description:
                "Handler completion; HTTP 200 may contain status failed. Prompt receipt is present only for accepted skill submissions. Transport failure leaves completion unknown; do not replay commands.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CommandCompletion" },
                },
              },
            },
          },
          requestBody: jsonBody({ initialWorkspaces }, []),
          summary: "Execute a slash command invocation",
        },
      },
      "/v1/model": {
        get: {
          parameters: [
            {
              name: "sessionId",
              in: "query",
              schema: { type: "string", minLength: 1 },
            },
          ],
          responses: {
            "200": {
              description:
                "Resolved model config without secret values, including entry id and source (explicit or default)",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { const: true },
                      model: {
                        anyOf: [ref("CurrentModelConfig"), { type: "null" }],
                      },
                    },
                  },
                },
              },
            },
          },
          summary: "Get current model config",
        },
        post: {
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: ref("ConnectModelInput") },
            },
          },
          responses: {
            "200": {
              description: "Model config saved",
            },
            "409": {
              description: "Prompt run is active",
            },
          },
          summary: "Save current model config",
        },
      },
      "/v1/model/context-window-probe": {
        post: {
          responses: {
            "200": {
              description: "Context window probe result",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["ok", "probe"],
                    properties: {
                      ok: { const: true },
                      probe: {
                        type: "object",
                        required: [
                          "contextWindowTokens",
                          "contextWindowSource",
                        ],
                        properties: {
                          contextWindowTokens: positiveInteger,
                          contextWindowSource: {
                            enum: ["detected", "user", "default"],
                          },
                          maxOutputTokens: positiveInteger,
                          reasoning: ref("ReasoningCapabilityView"),
                          warning: string,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          summary: "Probe model context window",
          description:
            "An input matching the current connection uses existing discovery and guarded writeback, including active reasoning fallback. A draft or non-current connection only reads metadata and does not save or select it.",
        },
      },
      "/v1/prompts/{id}/steer": {
        post: {
          summary:
            "Convert a queued prompt into input for the expected active run",
          responses: {
            "200": { description: "Durable Steer receipt" },
            "400": { description: "Invalid run or request identity" },
            "403": { description: "Prompt belongs to another session" },
            "409": {
              description: "Prompt or target run is no longer eligible",
            },
          },
        },
      },
      "/v1/permissions/{id}": {
        post: {
          responses: {
            "200": {
              description: "Permission response accepted",
            },
            "403": {
              description: "Permission belongs to another client",
            },
          },
          summary: "Respond to a permission request",
        },
      },
      "/v1/permission": {
        patch: {
          responses: {
            "200": {
              description: "Permission state updated",
            },
          },
          summary: "Update daemon permission state",
        },
      },
      "/v1/prompts": promptRoute(false),
      "/v1/prompts/images": promptRoute(true),
      "/v1/sessions/{id}/messages/{messageId}/images/{imageId}": {
        get: {
          summary: "Preview an image in a message in the selected session",
          parameters: [
            ...recoveryParameters,
            ...["id", "messageId", "imageId"].map((name) => ({
              name,
              in: "path",
              required: true,
              schema: string,
            })),
          ],
          responses: {
            ...recoveryResponses,
            "200": { description: "Image bytes", content: { "image/*": {} } },
            "404": { description: "Image not found in the message" },
          },
        },
      },
      "/v1/prompts/{id}": {
        delete: {
          responses: {
            "200": { description: "Queued prompt cancelled" },
            "409": { description: "Prompt is no longer queued" },
          },
          summary: "Cancel a queued prompt",
        },
        patch: {
          responses: {
            "200": { description: "Queued prompt edited" },
            "409": { description: "Prompt is no longer queued" },
          },
          summary: "Edit a queued prompt",
        },
      },
      "/v1/prompts/{id}/completion": {
        get: {
          responses: {
            "200": { description: "Prompt terminal completion" },
            "403": { description: "Prompt is unavailable to this client" },
          },
          summary: "Wait for a prompt to reach a terminal state",
        },
      },
      "/v1/interactions/{id}/respond": {
        post: {
          responses: {
            "200": { description: "Interaction response accepted" },
            "403": {
              description: "Interaction is unavailable to this client",
            },
          },
          summary: "Respond to an interaction owned by a browser client",
        },
      },
      "/v1/sessions": {
        get: {
          summary: "List root sessions across workspaces",
          parameters: [
            {
              name: "status",
              in: "query",
              schema: {
                type: "string",
                enum: ["active", "archived"],
                default: "active",
              },
            },
            {
              name: "limit",
              in: "query",
              schema: {
                type: "integer",
                minimum: 1,
                maximum: 500,
                default: 100,
              },
            },
            { name: "cursor", in: "query", schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description:
                "Session page with optional nextCursor; archived pages include hidden workspaces. A row carries lastTurnEndedAt once a main turn has succeeded or failed, running: true while a main turn is in progress, and unread: true until the latest reply has been seen in some client",
            },
            "400": { description: "INVALID_QUERY or INVALID_CURSOR" },
          },
        },
        post: {
          responses: {
            "200": {
              description: "Session creation command accepted",
            },
          },
          summary: "Create a new session",
        },
      },
      "/v1/settings/search-api-key": {
        post: {
          responses: {
            "200": {
              description: "Search API key settings saved",
            },
            "409": {
              description: "Prompt run is active",
            },
          },
          summary: "Save search API key settings",
        },
      },
      "/v1/sessions/{id}/abort": {
        post: {
          responses: {
            "200": {
              description: "Abort request accepted",
            },
          },
          summary:
            "Abort the exact active run from independent session control",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["runId", "runtimeEpoch", "bindingGeneration"],
                  properties: {
                    runId: { type: "string", minLength: 1 },
                    runtimeEpoch: { type: "string" },
                    bindingGeneration: { type: "integer", minimum: 1 },
                  },
                },
              },
            },
          },
        },
      },
      "/v1/sessions/{id}/compact": {
        post: {
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    force: { type: "boolean" },
                    instructions: string,
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Session compact result",
            },
          },
          summary: "Compact a session",
        },
      },
      "/v1/sessions/{id}/rewind/preview": rewindOperation(
        "Preview file changes",
        { promptId: string },
        {
          changedFileCount: { type: "integer", minimum: 0 },
          planHash,
          conflicts: rewindIssues(["modified", "outside-workspace"]),
          unavailable,
        },
      ),
      "/v1/sessions/{id}/rewind/undo/check": rewindOperation(
        "Check Undo availability",
        { revision: positiveInteger },
        { available: { type: "boolean" } },
      ),
      "/v1/sessions/{id}/rewind/undo": rewindOperation(
        "Undo a joint rewind",
        { revision: positiveInteger },
        { sessionId: string, revision: positiveInteger },
      ),
      "/v1/sessions/{id}/rewind": {
        post: {
          summary:
            "Rewind a conversation to a user prompt and optionally admit a replacement",
          security: [{ daemonBearer: [] }],
          parameters: [
            pathParameter("id", "Source session ID"),
            {
              in: "header",
              name: "x-ohbaby-client-id",
              required: true,
              schema: string,
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["promptId"],
                  dependentRequired: {
                    files: ["planHash"],
                    planHash: ["files"],
                  },
                  additionalProperties: false,
                  properties: {
                    promptId: { type: "string", minLength: 1 },
                    files: { type: "string", enum: ["restore", "force"] },
                    planHash,
                    text: {
                      type: "string",
                      description:
                        "Empty text resends the original images. Omit text to rewind without sending.",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description:
                "Rewind committed. When text was supplied, prompt is the admission receipt or sendError describes why admission failed.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["sessionId", "restoredText"],
                    not: { required: ["prompt", "sendError"] },
                    properties: {
                      sessionId: string,
                      restoredText: string,
                      undoRewindRevision: positiveInteger,
                      restoredImages: {
                        type: "array",
                        items: {
                          type: "object",
                          required: ["name", "mimeType", "data"],
                          properties: {
                            name: string,
                            mimeType: string,
                            data: { type: "string", contentEncoding: "base64" },
                          },
                        },
                      },
                      files: {
                        type: "object",
                        required: ["skipped"],
                        properties: { skipped: unavailable },
                      },
                      prompt: {
                        type: "object",
                        description:
                          "UiPromptReceipt for the replacement prompt",
                        required: [
                          "promptId",
                          "clientRequestId",
                          "userMessageId",
                          "sessionId",
                          "status",
                          "createdAt",
                        ],
                        properties: {
                          promptId: string,
                          clientRequestId: string,
                          userMessageId: string,
                          sessionId: string,
                          status: string,
                          createdAt: string,
                        },
                      },
                      sendError: {
                        type: "object",
                        required: ["code", "message"],
                        properties: { code: string, message: string },
                      },
                    },
                  },
                },
              },
            },
            "400": {
              description:
                "REWIND_TARGET_INVALID, REWIND_BEFORE_COMPACTION or missing client ID",
            },
            "401": { description: "Unauthorized" },
            "404": { description: "SESSION_NOT_FOUND" },
            "409": {
              description:
                "REWIND_FILES_CONFLICT, SESSION_RUNNING, SESSION_MOVED, SESSION_NOT_ROOT, SESSION_ARCHIVED, SIDE_CHAT_UNSUPPORTED or unregistered client",
            },
            "413": { description: "Request body too large" },
            "500": {
              description: "REWIND_FILES_FAILED or unexpected rewind failure",
            },
          },
        },
      },
      "/v1/sessions/{id}/fork": {
        post: {
          summary:
            "Fork through a completed main run with a nonempty assistant answer",
          security: [{ daemonBearer: [] }],
          parameters: [
            pathParameter("id", "Source session ID"),
            {
              in: "header",
              name: "x-ohbaby-client-id",
              required: true,
              schema: string,
            },
          ],
          requestBody: {
            description: "Omit runId to use the latest eligible answer.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  properties: { runId: { type: "string", minLength: 1 } },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "New session ID and allocated title",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["sessionId", "title"],
                    properties: {
                      sessionId: { type: "string" },
                      title: { type: "string" },
                    },
                  },
                },
              },
            },
            "400": { description: "FORK_TARGET_INVALID or missing client ID" },
            "401": { description: "Unauthorized" },
            "413": { description: "Request body too large" },
            "404": { description: "SESSION_NOT_FOUND" },
            "409": {
              description:
                "SESSION_NOT_ROOT, SESSION_ARCHIVED, SIDE_CHAT_UNSUPPORTED, SESSION_MOVED or unregistered client",
            },
          },
        },
      },
      "/v1/sessions/{id}/side-chats": {
        post: {
          summary:
            "Open a temporary side chat from completed main-session turns",
          responses: {
            "200": {
              description: "New sideChatId, title and boundaryMessageId",
            },
            "404": { description: "SESSION_NOT_FOUND" },
            "409": {
              description:
                "SESSION_NOT_ROOT, SESSION_ARCHIVED or SIDE_CHAT_UNSUPPORTED",
            },
          },
        },
        get: {
          summary: "List this process's open side chats for a main session",
          responses: {
            "200": {
              description:
                "sideChats in creation order, including each boundaryMessageId and workingDirectory",
            },
          },
        },
      },
      "/v1/side-chats/{id}": {
        delete: {
          summary: "Stop and delete a temporary side chat",
          responses: {
            "204": { description: "Side chat is absent" },
            "409": { description: "SESSION_RUNNING or SIDE_CHAT_UNSUPPORTED" },
          },
        },
      },
      "/v1/sessions/{id}/select": {
        patch: {
          responses: {
            "200": {
              description: "Session selection command accepted",
            },
          },
          summary: "Select a session",
        },
      },
      "/v1/terminals": {
        post: {
          summary:
            "Open a terminal in the session's current target directory, or use the workspace header",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["cols", "rows"],
                  properties: {
                    cols: { type: "integer", minimum: 2, maximum: 500 },
                    rows: { type: "integer", minimum: 1, maximum: 200 },
                    sessionId: string,
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "Terminal created" },
            "400": {
              description: "Invalid dimensions, session ID or workspace header",
            },
            "401": { description: "Unauthorized" },
            "403": { description: "Terminals require a loopback listener" },
            "404": { description: "SESSION_NOT_FOUND" },
            "409": {
              description:
                "Session archived or concurrent terminal limit reached",
            },
            "501": { description: "Session catalog unavailable" },
            "503": { description: "Terminal unavailable" },
          },
        },
      },
      "/v1/files/open-targets": {
        get: {
          summary: "List available external editors and the file manager",
          responses: {
            "200": { description: "ExternalOpenCapabilities" },
            "401": { description: "Unauthorized" },
            "403": {
              description: "External open requires a loopback listener",
            },
          },
        },
      },
      "/v1/sessions/{id}/files/scope": {
        get: {
          security: [{ daemonBearer: [] }],
          parameters: filesBinding,
          summary:
            "Read Files metadata for a bound client on a standalone workspace server",
          responses: {
            ...fileErrors,
            "200": {
              description:
                "UiSessionFileScope with workspaceDirectory, additionalWorkspaceDirectories and X-Ohbaby-File-Generation",
            },
            "409": { description: "Session binding changed" },
          },
        },
      },
      "/v1/sessions/{id}/files": {
        get: {
          security: [{ daemonBearer: [] }],
          parameters: [
            ...fileParameters,
            fileQuery("root", fileRoot),
            fileQuery("workspace", fileWorkspace),
            fileQuery("dir", string),
          ],
          summary:
            "List one directory in the session scratch or bound workspace",
          description:
            "Use the client binding and the fileGeneration from active-owner. Pass root and a root-relative dir.",
          responses: {
            ...fileErrors,
            "200": {
              description: "DirectoryListing and X-Ohbaby-File-Generation",
            },
            "409": {
              description:
                "WORKSPACE_NOT_SELECTED, WORKSPACE_NOT_BOUND, or session or file generation changed",
            },
          },
        },
      },
      "/v1/sessions/{id}/files/content": {
        get: {
          security: [{ daemonBearer: [] }],
          parameters: [
            ...fileParameters,
            fileQuery("root", fileRoot),
            fileQuery("workspace", fileWorkspace),
            fileQuery("path", string),
            fileQuery("absolutePath", string),
            fileQuery("download", { enum: ["1"] }),
          ],
          summary: "Preview a file or download its bytes with download=1",
          description:
            "Pass the client binding and fileGeneration. Use a root and relative path, or absolutePath on a loopback listener.",
          responses: {
            ...fileErrors,
            "200": {
              description:
                "JSON preview with workspace, raster image or attachment with percent-encoded X-Ohbaby-File-Workspace for workspace files",
            },
            "403": {
              description:
                "System access denied, path outside the selected root, or absolutePath used on a non-loopback listener",
            },
            "404": { description: "File not found" },
            "409": {
              description:
                "WORKSPACE_NOT_SELECTED, WORKSPACE_NOT_BOUND, or session or file generation changed",
            },
            "413": { description: "Download exceeds 200 MiB" },
          },
        },
      },
      "/v1/sessions/{id}/files/watch": {
        put: {
          security: [{ daemonBearer: [] }],
          parameters: fileParameters,
          requestBody: jsonBody({
            revision: positiveInteger,
            watches: {
              type: "array",
              maxItems: 64,
              items: {
                type: "object",
                required: ["root", "dir"],
                properties: {
                  root: fileRoot,
                  dir: string,
                  workspace: fileWorkspace,
                },
              },
            },
          }),
          summary: "Replace this client's watched directories",
          description:
            "Pass the client binding and fileGeneration. The JSON body carries revision and watches.",
          responses: {
            "413": { description: "Request body too large" },
            ...fileErrors,
            "200": {
              description: "Counts, skipped missing roots and rejected entries",
            },
            "400": {
              description: "Invalid watch request or more than 64 directories",
            },
            "409": {
              description: "Session, file generation or watch revision changed",
            },
          },
        },
      },
      "/v1/sessions/{id}/files/open": {
        post: {
          security: [{ daemonBearer: [] }],
          parameters: fileParameters,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["target"],
                  properties: {
                    root: fileRoot,
                    workspace: fileWorkspace,
                    path: string,
                    absolutePath: string,
                    target: { enum: ["vscode", "grok-build", "reveal"] },
                  },
                  if: { required: ["absolutePath"] },
                  then: {
                    not: {
                      anyOf: [
                        { required: ["root"] },
                        { required: ["path"] },
                        { required: ["workspace"] },
                      ],
                    },
                  },
                  else: { required: ["root", "path"] },
                },
              },
            },
          },
          summary:
            "Open a verified file or directory with a detected application",
          description:
            "Pass the client binding and fileGeneration. Send target with root and path, or absolutePath for one regular file.",
          responses: {
            "413": { description: "Request body too large" },
            ...fileErrors,
            "200": { description: "Application started" },
            "400": { description: "Invalid target or application unavailable" },
            "403": {
              description:
                "Listener is not loopback, system access is denied, or path lies outside the selected root",
            },
            "409": {
              description:
                "WORKSPACE_NOT_SELECTED, WORKSPACE_NOT_BOUND, or session or file generation changed",
            },
          },
        },
      },
      "/v1/sessions/{id}/workspace": {
        post: {
          summary: "Move the session to a workspace or detach it",
          security: [{ daemonBearer: [] }],
          parameters: [sessionIdParameter],
          requestBody: jsonBody(workspaceProperties, ["workspaceDirectory"]),
          responses: {
            "200": { description: "Session and its new Files generation" },
            "400": { description: "Invalid workspace directory or JSON" },
            "401": { description: "Unauthorized" },
            "404": { description: "SESSION_NOT_FOUND" },
            "409": {
              description: "Session cannot move or its workspace has changed",
            },
            "501": { description: "Session catalog unavailable" },
          },
        },
      },
      "/v1/sessions/{id}/active-owner": {
        get: {
          security: [{ daemonBearer: [] }],
          parameters: [sessionIdParameter],
          summary:
            "Locate an active turn and resolve the session's next workspace and Files generation",
          responses: {
            "409": { description: "SESSION_NOT_ROOT" },
            "200": {
              description:
                "UiSessionActiveOwner including activeRun or null, workspaceDirectory, additionalWorkspaceDirectories and unavailableWorkspaceDirectories",
            },
            "401": { description: "Unauthorized" },
            "404": { description: "SESSION_NOT_FOUND" },
            "501": { description: "Session catalog unavailable" },
          },
        },
      },
      "/v1/sessions/{id}/archive-impact": {
        get: {
          security: [{ daemonBearer: [] }],
          parameters: [sessionIdParameter],
          summary:
            "Count regular files currently in an archived root session's scratch directory",
          responses: {
            "200": {
              description: "Session scratch file count",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["scratchFileCount"],
                    properties: {
                      scratchFileCount: { type: "integer", minimum: 0 },
                    },
                  },
                },
              },
            },
            "401": { description: "Unauthorized" },
            "404": { description: "SESSION_NOT_FOUND" },
            "409": { description: "SESSION_NOT_ROOT or SESSION_NOT_ARCHIVED" },
            "501": { description: "Session catalog unavailable" },
          },
        },
      },
      "/v1/sessions/{id}/seen": {
        post: {
          security: [{ daemonBearer: [] }],
          parameters: [sessionIdParameter],
          summary:
            "Mark replies that ended up to endedAt as seen, for every client",
          requestBody: jsonBody(
            { endedAt: { type: "string", format: "date-time" } },
            ["endedAt"],
          ),
          responses: {
            "200": {
              description:
                "Recorded; an older time or an unknown session changes nothing",
            },
            "400": { description: "INVALID_QUERY" },
            "401": { description: "Unauthorized" },
            "413": { description: "Request body too large" },
            "501": { description: "Session catalog unavailable" },
          },
        },
      },
      "/v1/sessions/{id}/unarchive": {
        post: {
          summary:
            "Restore an archived root session without loading its workspace",
          responses: {
            "200": {
              description: "Restored session in UiGlobalSession format",
            },
            "404": { description: "SESSION_NOT_FOUND" },
            "409": { description: "SESSION_NOT_ROOT or SESSION_NOT_ARCHIVED" },
          },
        },
      },
      "/v1/sessions/{id}": {
        delete: {
          summary:
            "Permanently delete an archived root session and every descendant",
          responses: {
            "200": { description: "Deleted session IDs in deletedSessionIds" },
            "404": { description: "SESSION_NOT_FOUND" },
            "409": {
              description:
                "SESSION_NOT_ROOT, SESSION_NOT_ARCHIVED or SESSION_RUNNING",
            },
          },
        },
      },
      "/v1/sessions/{id}/archive": {
        patch: {
          responses: {
            "200": {
              description: "Session archived",
            },
            "409": {
              description: "SESSION_RUNNING: stop the session before archiving",
            },
            "404": {
              description: "Session not found",
            },
          },
          summary: "Archive a session",
        },
      },
      "/v1/sessions/{id}/export": {
        get: {
          summary: "Export a session without changing its selection",
          parameters: [
            {
              in: "path",
              name: "id",
              required: true,
              schema: { type: "string" },
            },
            {
              in: "header",
              name: "x-ohbaby-client-id",
              required: true,
              schema: { type: "string" },
            },
            {
              in: "query",
              name: "format",
              required: true,
              schema: { type: "string", enum: ["html", "jsonl"] },
            },
          ],
          responses: {
            "200": {
              description: "Session export content",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["ok", "export"],
                    properties: {
                      ok: { const: true },
                      export: {
                        type: "object",
                        required: [
                          "filename",
                          "mimeType",
                          "content",
                          "messageCount",
                        ],
                        properties: {
                          filename: { type: "string" },
                          mimeType: { type: "string" },
                          content: { type: "string" },
                          messageCount: { type: "integer" },
                        },
                      },
                    },
                  },
                },
              },
            },
            "400": {
              description:
                "Invalid format, invalid session argument, empty session, or subagent session",
            },
            "401": { description: "Invalid daemon token" },
            "404": { description: "Session not found" },
            "409": { description: "Client is not registered" },
            "500": { description: "Export failed" },
          },
        },
      },
      "/v1/sessions/{id}/context-window": {
        get: {
          responses: {
            "200": {
              description: "Session context window usage",
            },
          },
          summary: "Get session context window usage",
        },
      },
      "/v1/snapshot": {
        get: {
          responses: {
            "200": {
              description: "Client snapshot with event sequence baseline",
            },
          },
          summary: "Get current projected snapshot",
        },
      },
    },
  };
}

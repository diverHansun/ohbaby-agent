import { describe, expect, it, vi } from "vitest";
import { parseSlashCommandInput, resolveSlashCommand } from "ohbaby-sdk";
import type {
  UiCommandInvocation,
  UiCommandSpec,
  UiInteractionResponse,
  UiSnapshot,
} from "ohbaby-sdk";
import type { CommandMcpProvider, CommandSkillProvider } from "./types.js";
import { createBus } from "../bus/index.js";
import {
  buildCommandCatalog,
  CommandsEvent,
  createCommandService,
} from "./index.js";
import { createInteractionBroker } from "../runtime/interaction-broker/index.js";

type UiPermissionState = NonNullable<UiSnapshot["permission"]>;

describe("CommandService", () => {
  it.each(["throw", "noop"] as const)(
    "returns an explicit completion for %s handlers",
    async (behavior) => {
      const { service } = createServiceHarness({
        extraCommands: [pluginCommand("test", ["test"])],
        extraHandlers: [
          {
            id: "test",
            execute(): void {
              if (behavior === "throw") throw new Error("handler failed");
            },
          },
        ],
      });
      const completion = await service.executeCommand(
        makeInvocation("test", ["test"]),
      );
      expect(completion).toMatchObject({
        status: behavior === "throw" ? "failed" : "completed",
        outputCount: 0,
        eventCount: behavior === "throw" ? 1 : 0,
      });
      if (completion.status === "failed")
        expect(completion.error.message).toBe("handler failed");
    },
  );
  it("returns the first business failure only after all handler output", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { service, events } = createServiceHarness({
      extraCommands: [pluginCommand("test", ["test"])],
      extraHandlers: [
        {
          id: "test",
          async execute(_invocation, context): Promise<void> {
            context.fail({ code: "FIRST", message: "first" });
            await gate;
            context.emitOutput({ kind: "text", text: "still useful" });
            context.emitAction({ kind: "noop" });
            context.fail({ code: "SECOND", message: "second" });
          },
        },
      ],
    });
    let settled = false;
    const pending = service
      .executeCommand(makeInvocation("test", ["test"]))
      .then((result) => {
        settled = true;
        return result;
      });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    expect(await pending).toMatchObject({
      status: "failed",
      commandRunId: "command_1",
      clientInvocationId: "inv_1",
      sessionId: "session_1",
      outputCount: 1,
      eventCount: 4,
      error: { code: "FIRST" },
    });
    expect(events.map((event) => event.type)).toEqual([
      "started",
      "failed",
      "result",
      "result",
      "failed",
    ]);
  });

  it("completes a skill at acceptance with the original request receipt and no empty action", async () => {
    const receipt = {
      clientRequestId: "request_1",
      promptId: "prompt_1",
      userMessageId: "message_1",
      sessionId: "session_1",
      status: "queued" as const,
      createdAt: "2026-01-01T00:00:00Z",
    };
    const submitPromptAccepted = vi.fn(() => Promise.resolve(receipt));
    const { service, events } = createServiceHarness({
      skills: {
        listUserInvocable: () => [],
        validateUserInvocable: () => undefined,
      },
      submitPromptAccepted,
    });
    const result = await service.executeCommand({
      ...makeInvocation("skill.demo", ["demo"], ["request"]),
      clientRequestId: "request_1",
    });
    expect(submitPromptAccepted).toHaveBeenCalledWith("/demo request", {
      sessionId: "session_1",
      clientRequestId: "request_1",
      namingSource: {
        skillName: "demo",
        request: "request",
        skillBodyExpanded: true,
      },
    });
    expect(result).toMatchObject({
      status: "completed",
      promptReceipt: receipt,
      outputCount: 0,
      eventCount: 0,
    });
    expect(events.map((event) => event.type)).toEqual(["started"]);
  });

  it("lists permission commands in the builtin catalog", async () => {
    const { service } = createServiceHarness();

    const catalog = await service.listCommands({ surface: "tui" });

    expect(catalog.commands.map((command) => command.id)).toEqual(
      expect.arrayContaining(["connect", "permission"]),
    );
    expect(catalog.commands.map((command) => command.id)).not.toEqual(
      expect.arrayContaining([
        "mode",
        "permission.default",
        "permission.full-access",
      ]),
    );
  });

  it("rejects API key values in /connect argv mode", async () => {
    const connectModel = vi.fn();
    const { events, service } = createServiceHarness({ connectModel });

    await service.executeCommand(
      makeInvocation("connect", ["connect"], ["--api-key", "sk-secret"]),
    );

    expect(connectModel).not.toHaveBeenCalled();
    const failed = events.at(-1);
    expect(failed).toMatchObject({ type: "failed" });
    const error = failed ? getRecord(failed, "error") : undefined;
    expect(getString(error ?? {}, "code")).toBe("UNSUPPORTED_SECRET_ARG");
    expect(getString(error ?? {}, "message")).toContain("--api-key");
  });

  it("does not echo unknown /connect argv values in errors", async () => {
    const connectModel = vi.fn();
    const { events, service } = createServiceHarness({ connectModel });

    await service.executeCommand(
      makeInvocation("connect", ["connect"], ["sk-unknown-secret"]),
    );

    expect(connectModel).not.toHaveBeenCalled();
    const failed = events.at(-1);
    expect(failed).toMatchObject({ type: "failed" });
    const error = failed ? getRecord(failed, "error") : undefined;
    expect(getString(error ?? {}, "code")).toBe("INVALID_ARGS");
    expect(getString(error ?? {}, "message")).toContain(
      "Unknown /connect argument",
    );
    expect(JSON.stringify(error)).not.toContain("sk-unknown-secret");
  });

  it("rejects API key values in /connect-search argv mode", async () => {
    const setSearchApiKey = vi.fn();
    const { events, service } = createServiceHarness({ setSearchApiKey });

    await service.executeCommand(
      makeInvocation(
        "connect-search",
        ["connect-search"],
        ["--api-key", "tvly-secret"],
      ),
    );

    expect(setSearchApiKey).not.toHaveBeenCalled();
    const failed = events.at(-1);
    expect(failed).toMatchObject({ type: "failed" });
    const error = failed ? getRecord(failed, "error") : undefined;
    expect(getString(error ?? {}, "code")).toBe("UNSUPPORTED_SECRET_ARG");
    expect(getString(error ?? {}, "message")).toContain("--api-key");
  });

  it("does not echo unknown /connect-search argv values in errors", async () => {
    const setSearchApiKey = vi.fn();
    const { events, service } = createServiceHarness({ setSearchApiKey });

    await service.executeCommand(
      makeInvocation(
        "connect-search",
        ["connect-search"],
        ["tvly-unknown-secret"],
      ),
    );

    expect(setSearchApiKey).not.toHaveBeenCalled();
    const failed = events.at(-1);
    expect(failed).toMatchObject({ type: "failed" });
    const error = failed ? getRecord(failed, "error") : undefined;
    expect(getString(error ?? {}, "code")).toBe("INVALID_ARGS");
    expect(getString(error ?? {}, "message")).toContain(
      "Unknown /connect-search argument",
    );
    expect(JSON.stringify(error)).not.toContain("tvly-unknown-secret");
  });

  it("does not echo unsupported /connect-search provider values in errors", async () => {
    const setSearchApiKey = vi.fn();
    const { events, service } = createServiceHarness({ setSearchApiKey });

    await service.executeCommand(
      makeInvocation(
        "connect-search",
        ["connect-search"],
        ["--provider", "tvly-provider-secret"],
      ),
    );

    expect(setSearchApiKey).not.toHaveBeenCalled();
    const failed = events.at(-1);
    expect(failed).toMatchObject({ type: "failed" });
    const error = failed ? getRecord(failed, "error") : undefined;
    expect(getString(error ?? {}, "code")).toBe("INVALID_ARGS");
    expect(getString(error ?? {}, "message")).toContain(
      "Unsupported search provider",
    );
    expect(JSON.stringify(error)).not.toContain("tvly-provider-secret");
  });

  it("executes /connect-search with non-sensitive arguments", async () => {
    const setSearchApiKey = vi.fn(() =>
      Promise.resolve({
        apiKeyEnv: "CUSTOM_TAVILY_KEY",
        envPath: "D:/home/.ohbaby/.env",
        provider: "tavily" as const,
        searchJsonPath: "D:/home/.ohbaby/tools/search.json",
      }),
    );
    const { events, service } = createServiceHarness({ setSearchApiKey });

    await service.executeCommand(
      makeInvocation(
        "connect-search",
        ["connect-search"],
        ["--provider", "tavily", "--api-key-env", "CUSTOM_TAVILY_KEY"],
      ),
    );

    expect(setSearchApiKey).toHaveBeenCalledWith({
      apiKeyEnv: "CUSTOM_TAVILY_KEY",
      provider: "tavily",
    });
    expect(dataOutputBySubject(events, "search.connected")).toMatchObject({
      data: {
        result: {
          apiKeyEnv: "CUSTOM_TAVILY_KEY",
          provider: "tavily",
        },
      },
    });
    expect(JSON.stringify(events)).not.toContain("tvly-secret");
  });

  it("passes explicit Responses protocol through /connect argv mode", async () => {
    const connectModel = vi.fn();
    const { events, service } = createServiceHarness({ connectModel });

    await service.executeCommand(
      makeInvocation(
        "connect",
        ["connect"],
        [
          "--provider",
          "zenmux",
          "--base-url",
          "https://zenmux.ai/api/anthropic",
          "--api-key-env",
          "ZENMUX_API_KEY",
          "--model",
          "kimi-k2.6",
          "--interface-provider",
          "openai-responses",
        ],
      ),
    );

    expect(connectModel).toHaveBeenCalledWith({
      provider: "zenmux",
      baseUrl: "https://zenmux.ai/api/anthropic",
      apiKeyEnv: "ZENMUX_API_KEY",
      model: "kimi-k2.6",
      interfaceProvider: "openai-responses",
    });
    expect(events.at(-1)).toMatchObject({ type: "result" });
  });

  it("executes /connect with non-sensitive arguments", async () => {
    const connectModel = vi.fn(() =>
      Promise.resolve({
        apiKeyEnv: "ZENMUX_API_KEY",
        baseUrl: "https://zenmux.ai/api/anthropic",
        contextWindowSource: "detected" as const,
        contextWindowTokens: 200_000,
        envPath: "D:/repo/.env",
        interfaceProvider: "anthropic" as const,
        maxOutputTokens: 8192,
        model: "anthropic/claude-sonnet-4.6",
        modelJsonPath: "D:/home/.ohbaby/model.json",
        provider: "zenmux",
        saved: true as const,
      }),
    );
    const { events, service } = createServiceHarness({ connectModel });

    await service.executeCommand(
      makeInvocation(
        "connect",
        ["connect"],
        [
          "--provider",
          "zenmux",
          "--base-url",
          "https://zenmux.ai/api/anthropic",
          "--api-key-env",
          "ZENMUX_API_KEY",
          "--model",
          "anthropic/claude-sonnet-4.6",
          "--context-window",
          "200000",
          "--max-output-tokens",
          "8192",
        ],
      ),
    );

    expect(connectModel).toHaveBeenCalledWith({
      apiKeyEnv: "ZENMUX_API_KEY",
      baseUrl: "https://zenmux.ai/api/anthropic",
      contextWindowTokens: 200_000,
      interfaceProvider: "anthropic",
      maxOutputTokens: 8192,
      model: "anthropic/claude-sonnet-4.6",
      provider: "zenmux",
    });
    expect(dataOutputBySubject(events, "model.connected")).toMatchObject({
      data: {
        result: {
          apiKeyEnv: "ZENMUX_API_KEY",
          model: "anthropic/claude-sonnet-4.6",
          provider: "zenmux",
        },
      },
    });
    expect(JSON.stringify(events)).not.toContain("sk-secret");
  });

  it("executes /connect without api key env for keyless endpoints", async () => {
    const connectModel = vi.fn(() =>
      Promise.resolve({
        baseUrl: "http://127.0.0.1:1234/v1",
        contextWindowSource: "default" as const,
        contextWindowTokens: 128_000,
        envPath: "D:/repo/.env",
        interfaceProvider: "openai-compatible" as const,
        model: "local-model",
        modelJsonPath: "D:/home/.ohbaby/model.json",
        provider: "lmstudio",
        saved: true as const,
      }),
    );
    const { events, service } = createServiceHarness({ connectModel });

    await service.executeCommand(
      makeInvocation(
        "connect",
        ["connect"],
        [
          "--provider",
          "lmstudio",
          "--base-url",
          "http://127.0.0.1:1234/v1",
          "--model",
          "local-model",
        ],
      ),
    );

    expect(connectModel).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:1234/v1",
      interfaceProvider: "openai-compatible",
      model: "local-model",
      provider: "lmstudio",
    });
    expect(dataOutputBySubject(events, "model.connected")).toMatchObject({
      data: {
        result: {
          model: "local-model",
          provider: "lmstudio",
        },
      },
    });
    expect(JSON.stringify(events)).not.toContain("apiKeyEnv");
  });

  it("infers openai-compatible interface for /connect api/v1 base urls", async () => {
    const connectModel = vi.fn(() =>
      Promise.resolve({
        apiKeyEnv: "ZENMUX_API_KEY",
        baseUrl: "https://zenmux.ai/api/v1",
        contextWindowSource: "default" as const,
        contextWindowTokens: 128_000,
        envPath: "D:/repo/.env",
        interfaceProvider: "openai-compatible" as const,
        model: "kimi-k2.6",
        modelJsonPath: "D:/home/.ohbaby/model.json",
        provider: "zenmux",
        saved: true as const,
      }),
    );
    const { service } = createServiceHarness({ connectModel });

    await service.executeCommand(
      makeInvocation(
        "connect",
        ["connect"],
        [
          "--provider",
          "zenmux",
          "--base-url",
          "https://zenmux.ai/api/v1",
          "--api-key-env",
          "ZENMUX_API_KEY",
          "--model",
          "kimi-k2.6",
        ],
      ),
    );

    expect(connectModel).toHaveBeenCalledWith({
      apiKeyEnv: "ZENMUX_API_KEY",
      baseUrl: "https://zenmux.ai/api/v1",
      interfaceProvider: "openai-compatible",
      model: "kimi-k2.6",
      provider: "zenmux",
    });
  });

  it("infers anthropic interface for /connect anthropic hosts", async () => {
    const connectModel = vi.fn(() =>
      Promise.resolve({
        apiKeyEnv: "ANTHROPIC_API_KEY",
        baseUrl: "https://api.anthropic.com/v1",
        contextWindowSource: "default" as const,
        contextWindowTokens: 128_000,
        envPath: "D:/repo/.env",
        interfaceProvider: "anthropic" as const,
        model: "claude-sonnet-4.6",
        modelJsonPath: "D:/home/.ohbaby/model.json",
        provider: "anthropic",
        saved: true as const,
      }),
    );
    const { service } = createServiceHarness({ connectModel });

    await service.executeCommand(
      makeInvocation(
        "connect",
        ["connect"],
        [
          "--provider",
          "anthropic",
          "--base-url",
          "https://api.anthropic.com/v1",
          "--api-key-env",
          "ANTHROPIC_API_KEY",
          "--model",
          "claude-sonnet-4.6",
        ],
      ),
    );

    expect(connectModel).toHaveBeenCalledWith({
      apiKeyEnv: "ANTHROPIC_API_KEY",
      baseUrl: "https://api.anthropic.com/v1",
      interfaceProvider: "anthropic",
      model: "claude-sonnet-4.6",
      provider: "anthropic",
    });
  });

  it("executes status and publishes command events with model context", async () => {
    const { events, service } = createServiceHarness({
      models: {
        currentModel() {
          return {
            apiKeyEnv: "OPENAI_API_KEY",
            baseUrl: "https://api.openai.com/v1",
            id: "openai:gpt-5.5",
            interfaceProvider: "openai-compatible",
            label: "GPT-5.5",
            model: "gpt-5.5",
            provider: "openai",
          };
        },
        listModels() {
          return [
            {
              apiKeyEnv: "OPENAI_API_KEY",
              baseUrl: "https://api.openai.com/v1",
              id: "openai:gpt-5.5",
              interfaceProvider: "openai-compatible",
              label: "GPT-5.5",
              model: "gpt-5.5",
              provider: "openai",
            },
          ];
        },
      },
    });

    await service.executeCommand(makeInvocation("status", ["status"]));

    const startedEvent = events.find(
      (event) => event.type === "started" && event.commandId === "status",
    );
    expect(startedEvent).toMatchObject({
      commandId: "status",
      commandRunId: "command_1",
      type: "started",
    });

    expect(dataOutputBySubject(events, "status")).toMatchObject({
      data: {
        model: {
          apiKeyEnv: "OPENAI_API_KEY",
          baseUrl: "https://api.openai.com/v1",
          interfaceProvider: "openai-compatible",
          model: "gpt-5.5",
          provider: "openai",
        },
        models: [
          {
            interfaceProvider: "openai-compatible",
            model: "gpt-5.5",
            provider: "openai",
          },
        ],
        status: "idle",
      },
      kind: "data",
      subject: "status",
    });
  });

  it("emits help for the active command catalog", async () => {
    const { events, service } = createServiceHarness();

    await service.executeCommand(makeInvocation("help", ["help"]));

    const helpEvent = events.at(-1);
    expect(helpEvent).toMatchObject({
      output: {
        kind: "data",
        subject: "help",
      },
      type: "result",
    });
    const output = isRecord(helpEvent?.output) ? helpEvent.output : undefined;
    const data = output ? getRecord(output, "data") : undefined;
    const commands = data ? getArray(data, "commands") : [];
    expect(
      commands.map((command) =>
        isRecord(command) && typeof command.id === "string" ? command.id : "",
      ),
    ).toEqual([
      "status",
      "models",
      "connect",
      "effort",
      "connect-search",
      "sessions",
      "new",
      "compact",
      "export",
      "btw",
      "fork",
      "rewind",
      "bg",
      "goal",
      "permission",
      "mcps",
      "skills",
      "help",
      "exit",
    ]);
    expect(commands).toContainEqual(
      expect.objectContaining({ id: "export", argsHint: "[html|jsonl]" }),
    );
    expect(data).not.toHaveProperty("categories");
  });

  it("keeps dynamic skill commands in the catalog but omits them from help", async () => {
    const { events, service } = createServiceHarness({
      skills: {
        listUserInvocable() {
          return [
            {
              description: "Review code",
              name: "review",
              scope: "project",
              source: "project-native",
            },
          ];
        },
        validateUserInvocable() {
          return;
        },
      },
    });

    expect((await service.listCommands({ surface: "tui" })).commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "skill.review" })]),
    );

    await service.executeCommand(makeInvocation("help", ["help"]));

    const output = dataOutputFrom(events.at(-1));
    expect(output?.subject).toBe("help");
    expect(
      getArray(output?.data ?? {}, "commands").map((command) =>
        isRecord(command) ? getString(command, "id") : undefined,
      ),
    ).not.toContain("skill.review");
    expect(output?.data).not.toHaveProperty("categories");
  });

  it("allows reclaimed external roots while protecting active reserved paths", async () => {
    const { service } = createServiceHarness({
      extraCommands: [
        {
          argumentMode: "argv",
          category: "plugin",
          description: "Legacy model command",
          id: "plugin.model",
          path: ["model"],
          source: "plugin",
          surfaces: ["tui"],
        },
        {
          argumentMode: "argv",
          category: "plugin",
          description: "Legacy abort command",
          id: "plugin.abort",
          path: ["abort"],
          source: "plugin",
          surfaces: ["tui"],
        },
        {
          argumentMode: "argv",
          category: "plugin",
          description: "Plugin tools command",
          id: "plugin.tools",
          path: ["tools"],
          source: "plugin",
          surfaces: ["tui"],
        },
        {
          argumentMode: "argv",
          category: "plugin",
          description: "Diagnostics",
          id: "diagnostics",
          path: ["diagnostics"],
          source: "plugin",
          surfaces: ["tui"],
        },
      ],
      skills: {
        listUserInvocable() {
          return [
            {
              name: "session",
              description: "Legacy session skill",
              scope: "project",
            },
            {
              name: "review",
              description: "Review code",
              scope: "project",
              source: "project-native",
            },
          ];
        },
        validateUserInvocable() {
          return;
        },
      },
    });

    const catalog = await service.listCommands({ surface: "tui" });

    expect(catalog.commands.map((command) => command.id)).toEqual(
      expect.arrayContaining([
        "diagnostics",
        "plugin.abort",
        "plugin.tools",
        "skill.review",
        "skill.session",
      ]),
    );
    expect(
      catalog.commands.map((command) => command.path.join("/")),
    ).not.toEqual(expect.arrayContaining(["model"]));
  });

  it("projects builtin path and alias collisions out of dynamic skills", async () => {
    const builtinNames = [
      ...new Set(
        buildCommandCatalog()
          .commands.flatMap((command) => [
            command.path,
            ...(command.aliases ?? []),
          ])
          .filter((path) => path.length === 1)
          .map((path) => path[0])
          .filter((name) => /^[a-z0-9][a-z0-9-]*$/.test(name)),
      ),
    ];
    const { events, service } = createServiceHarness({
      skills: {
        listUserInvocable() {
          return [
            ...builtinNames.map((name) => ({
              description: `Conflicts with ${name}`,
              name: name.toUpperCase(),
              scope: "project" as const,
            })),
            {
              description: "Review code",
              name: "review",
              scope: "project",
            },
          ];
        },
        validateUserInvocable() {
          return;
        },
      },
    });

    const catalog = await service.listCommands({ surface: "tui" });
    expect(
      catalog.commands
        .filter((command) => command.source === "skill")
        .map((command) => command.path.join("/")),
    ).toEqual(["review"]);

    await service.executeCommand(makeInvocation("skills", ["skills"]));
    const output = dataOutputFrom(events.at(-1));
    expect(
      getArray(output?.data ?? {}, "skills").map((skill) =>
        isRecord(skill) ? getString(skill, "name") : undefined,
      ),
    ).toEqual(["review"]);
  });

  it("keeps legacy reservations and gives accepted extras priority over skills", async () => {
    const { events, service } = createServiceHarness({
      extraCommands: [
        {
          argumentMode: "argv",
          category: "plugin",
          description: "Conflicts with builtin status",
          id: "plugin.status",
          path: ["status"],
          source: "plugin",
          surfaces: ["tui"],
        },
        {
          aliases: [["mcp"]],
          argumentMode: "argv",
          category: "plugin",
          description: "Conflicts with a builtin alias",
          id: "plugin.mcp-alias",
          path: ["mcp-alias"],
          source: "plugin",
          surfaces: ["tui"],
        },
        {
          argumentMode: "argv",
          category: "plugin",
          description: "Reserved permission path",
          id: "plugin.permission-default",
          path: ["Permission", "Default"],
          source: "plugin",
          surfaces: ["tui"],
        },
        {
          argumentMode: "argv",
          category: "plugin",
          description: "Allowed permission path",
          id: "plugin.permission-custom",
          path: ["permission", "custom"],
          source: "plugin",
          surfaces: ["tui"],
        },
        {
          aliases: [["review"]],
          argumentMode: "argv",
          category: "plugin",
          description: "Accepted plugin command",
          id: "plugin.inspect",
          path: ["inspect"],
          source: "plugin",
          surfaces: ["tui"],
        },
      ],
      skills: {
        listUserInvocable() {
          return [
            {
              description: "Reserved root",
              name: "MODEL",
              scope: "project",
            },
            {
              description: "Conflicts with accepted extra alias",
              name: "Review",
              scope: "project",
            },
            {
              description: "Accepted skill",
              name: "diagnostics",
              scope: "project",
            },
            {
              description: "Case duplicate",
              name: "DIAGNOSTICS",
              scope: "user",
            },
          ];
        },
        validateUserInvocable() {
          return;
        },
      },
    });

    const catalog = await service.listCommands({ surface: "tui" });
    const ids = catalog.commands.map((command) => command.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "plugin.permission-custom",
        "plugin.inspect",
        "skill.diagnostics",
      ]),
    );
    expect(ids).not.toEqual(
      expect.arrayContaining([
        "plugin.status",
        "plugin.mcp-alias",
        "plugin.permission-default",
        "skill.MODEL",
        "skill.Review",
        "skill.DIAGNOSTICS",
      ]),
    );

    await service.executeCommand(makeInvocation("skills", ["skills"]));
    const output = dataOutputFrom(events.at(-1));
    expect(
      getArray(output?.data ?? {}, "skills").map((skill) =>
        isRecord(skill) ? getString(skill, "name") : undefined,
      ),
    ).toEqual(["diagnostics"]);
  });

  it("keeps accepted extra command conflicts fail-fast", () => {
    expect(() =>
      createServiceHarness({
        extraCommands: [
          {
            argumentMode: "argv",
            category: "plugin",
            description: "First",
            id: "plugin.first",
            path: ["duplicate"],
            source: "plugin",
            surfaces: ["tui"],
          },
          {
            aliases: [["duplicate"]],
            argumentMode: "argv",
            category: "plugin",
            description: "Second",
            id: "plugin.second",
            path: ["second"],
            source: "plugin",
            surfaces: ["tui"],
          },
        ],
      }),
    ).toThrow("Duplicate command path or alias: duplicate");
  });

  it("covers every legacy reserved root and exact permission path", async () => {
    const { service } = createServiceHarness({
      extraCommands: [
        pluginCommand("plugin.cancel", ["CANCEL"]),
        pluginCommand("plugin.cancel-child", ["cancel", "child"]),
        pluginCommand("plugin.mode", ["mode"]),
        pluginCommand("plugin.mode-child", ["MODE", "child"]),
        pluginCommand("plugin.model-child", ["model", "child"]),
        pluginCommand("plugin.permission-default", ["permission", "default"]),
        pluginCommand("plugin.permission-full", ["Permission", "Full-Access"]),
        pluginCommand("plugin.permission-custom", ["permission", "custom"]),
      ],
    });

    const ids = (await service.listCommands({ surface: "tui" })).commands.map(
      (command) => command.id,
    );

    expect(ids).toContain("plugin.permission-custom");
    expect(ids).not.toEqual(
      expect.arrayContaining([
        "plugin.cancel",
        "plugin.cancel-child",
        "plugin.mode",
        "plugin.mode-child",
        "plugin.model-child",
        "plugin.permission-default",
        "plugin.permission-full",
      ]),
    );
  });

  it("does not let an extra command id or handler replace a builtin", async () => {
    const extraHandler = vi.fn();
    const { events, service } = createServiceHarness({
      extraCommands: [pluginCommand("status", ["inspect"])],
      extraHandlers: [
        {
          id: "status",
          execute: extraHandler,
        },
      ],
    });

    const catalog = await service.listCommands({ surface: "tui" });
    expect(catalog.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ path: ["inspect"] })]),
    );

    await service.executeCommand(makeInvocation("status", ["status"]));
    expect(extraHandler).not.toHaveBeenCalled();
    expect(dataOutputFrom(events.at(-1))?.subject).toBe("status");
  });

  it("keeps accepted extra command id conflicts fail-fast", () => {
    expect(() =>
      createServiceHarness({
        extraCommands: [
          pluginCommand("plugin.duplicate", ["first"]),
          pluginCommand("plugin.duplicate", ["second"]),
        ],
      }),
    ).toThrow("Duplicate command id: plugin.duplicate");
  });

  it("gives an accepted extra command id priority over a generated skill id", async () => {
    const validateUserInvocable = vi.fn(() => undefined);
    const { events, service } = createServiceHarness({
      extraCommands: [pluginCommand("skill.review", ["inspect"])],
      skills: {
        listUserInvocable() {
          return [
            {
              description: "Review code",
              name: "review",
              scope: "project",
            },
          ];
        },
        validateUserInvocable,
      },
    });

    const matchingCommands = (
      await service.listCommands({ surface: "tui" })
    ).commands.filter((command) => command.id === "skill.review");
    expect(matchingCommands).toEqual([
      expect.objectContaining({ path: ["inspect"], source: "plugin" }),
    ]);

    await service.executeCommand(makeInvocation("skills", ["skills"]));
    expect(
      getArray(dataOutputFrom(events.at(-1))?.data ?? {}, "skills"),
    ).toEqual([]);

    await service.executeCommand(makeInvocation("skill.review", ["inspect"]));
    expect(validateUserInvocable).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      error: {
        code: "COMMAND_NOT_FOUND",
        message: "Command not found: skill.review",
      },
      type: "failed",
    });
  });

  it("emits MCP server summaries from the /mcps command", async () => {
    const { events, service } = createServiceHarness({
      mcps: {
        listServers() {
          return [
            { name: "github", status: "connected", toolCount: 8 },
            { error: "boom", name: "bad", status: "failed" },
            { name: "memory", status: "disabled" },
          ] as unknown as ReturnType<CommandMcpProvider["listServers"]>;
        },
      },
    });

    await service.executeCommand(makeInvocation("mcps", ["mcps"]));

    expect(dataOutputFrom(events.at(-1))).toMatchObject({
      data: {
        servers: [
          { name: "github", status: "connected" },
          { name: "bad", status: "failed" },
          { name: "memory", status: "disabled" },
        ],
      },
      kind: "data",
      subject: "mcps",
    });
  });

  it("emits an empty MCP server list when the provider fails", async () => {
    const { events, service } = createServiceHarness({
      mcps: {
        listServers() {
          throw new Error("mcp status unavailable");
        },
      },
    });

    await service.executeCommand(makeInvocation("mcps", ["mcps"]));

    expect(dataOutputFrom(events.at(-1))).toMatchObject({
      data: { servers: [] },
      kind: "data",
      subject: "mcps",
    });
  });

  it("emits an empty MCP server list when the provider is missing", async () => {
    const { events, service } = createServiceHarness();

    await service.executeCommand(makeInvocation("mcps", ["mcps"]));

    expect(dataOutputFrom(events.at(-1))).toMatchObject({
      data: { servers: [] },
      kind: "data",
      subject: "mcps",
    });
  });

  it("emits user-invocable skills from the /skills command", async () => {
    const { events, service } = createServiceHarness({
      skills: {
        listUserInvocable() {
          return [
            {
              description: "Review code",
              name: "review",
              scope: "project",
              source: "project-native",
            },
            {
              description: "Brainstorm ideas",
              name: "brainstorming",
              scope: "user",
            },
          ];
        },
        validateUserInvocable() {
          return;
        },
      },
    });

    await service.executeCommand(makeInvocation("skills", ["skills"]));

    expect(dataOutputFrom(events.at(-1))).toMatchObject({
      data: {
        skills: [
          {
            commandId: "skill.review",
            description: "Review code",
            name: "review",
            path: ["review"],
            scope: "project",
            source: "project-native",
          },
          {
            commandId: "skill.brainstorming",
            description: "Brainstorm ideas",
            name: "brainstorming",
            path: ["brainstorming"],
            scope: "user",
          },
        ],
      },
      kind: "data",
      subject: "skills",
    });
  });

  it("filters skills with invalid scopes from command outputs", async () => {
    const { events, service } = createServiceHarness({
      skills: {
        listUserInvocable() {
          return [
            {
              description: "Review code",
              name: "review",
              scope: "project",
            },
            {
              description: "Invalid skill",
              name: "invalid",
              scope: "workspace",
            },
          ] as unknown as ReturnType<CommandSkillProvider["listUserInvocable"]>;
        },
        validateUserInvocable() {
          return;
        },
      },
    });

    await service.executeCommand(makeInvocation("skills", ["skills"]));
    await service.executeCommand(makeInvocation("help", ["help"]));

    const outputs = events
      .map(dataOutputFrom)
      .filter((output): output is NonNullable<typeof output> =>
        Boolean(output),
      );
    const skillsOutput = outputs.find((output) => output.subject === "skills");
    const helpOutput = outputs.find((output) => output.subject === "help");

    expect(skillsOutput).toMatchObject({
      data: {
        skills: [
          expect.objectContaining({
            commandId: "skill.review",
            name: "review",
            scope: "project",
          }),
        ],
      },
      kind: "data",
      subject: "skills",
    });
    const emittedSkills = skillsOutput
      ? getArray(skillsOutput.data, "skills")
      : [];
    expect(
      emittedSkills.map((skill) =>
        isRecord(skill) ? getString(skill, "name") : undefined,
      ),
    ).toEqual(["review"]);

    const helpCommands = helpOutput
      ? getArray(helpOutput.data, "commands")
      : [];
    expect(
      helpCommands.map((command) =>
        isRecord(command) ? getString(command, "id") : undefined,
      ),
    ).not.toEqual(expect.arrayContaining(["skill.review", "skill.invalid"]));
  });

  it("emits an empty skills list when the provider is missing", async () => {
    const { events, service } = createServiceHarness();

    await service.executeCommand(makeInvocation("skills", ["skills"]));

    expect(dataOutputFrom(events.at(-1))).toMatchObject({
      data: { skills: [] },
      kind: "data",
      subject: "skills",
    });
  });

  it("aggregates extended backend status fields", async () => {
    const contextWindowUsage = {
      composition: {
        "system-prompt": 10_000,
        "builtin-tools": 5_000,
        mcp: 2_000,
        skills: 1_000,
        conversation: 15_000,
        "summarized-conversation": 4_000,
        "subagent-exchanges": 1_400,
      },
      contextWindowRatio: 0.0384,
      contextWindowTokens: 1_000_000,
      currentTokens: 38_400,
      estimatedAt: "2026-06-06T00:00:00.000Z",
      modelId: "fake-model",
      sessionId: "session_1",
    };
    const getContextWindowUsage = vi.fn(() => contextWindowUsage);
    const promptCacheUsage = {
      accountedInputTokens: 10_000,
      cacheReadShare: 0.61,
      cacheReadTokens: 6_100,
      sessionId: "session_1",
    };
    const getPromptCacheUsage = vi.fn(() => promptCacheUsage);
    const { events, service } = createServiceHarness({
      getContextWindowUsage,
      getPromptCacheUsage,
      getProjectRoot() {
        return "D:/Projects/app";
      },
      mcps: {
        listServers() {
          return [
            { name: "github", status: "connected", toolCount: 8 },
            { error: "boom", name: "bad", status: "failed" },
            { name: "memory", status: "disabled" },
            { name: "local", status: "disconnected" },
          ];
        },
      },
      skills: {
        listUserInvocable() {
          return [
            { description: "Review code", name: "review", scope: "project" },
            { description: "Brainstorm", name: "brainstorm", scope: "user" },
          ];
        },
        validateUserInvocable() {
          return;
        },
      },
      tools: {
        listTools() {
          return [
            { description: "Shell", name: "bash", source: "builtin" },
            {
              description: "Custom module",
              name: "custom_module_tool",
              source: "module",
            },
            { description: "Skill", name: "skill", source: "skill" },
            { description: "GitHub", name: "github", source: "mcp" },
            { description: "Unknown", name: "unknown", source: "other" },
          ];
        },
      },
    });

    await service.executeCommand(makeInvocation("status", ["status"]));

    expect(getContextWindowUsage).toHaveBeenCalledWith({
      sessionId: "session_1",
    });
    expect(getPromptCacheUsage).toHaveBeenCalledWith({
      sessionId: "session_1",
    });
    const statusOutput = dataOutputFrom(events.at(-1));
    expect(statusOutput?.data).not.toHaveProperty("context");
    expect(statusOutput).toMatchObject({
      data: {
        contextWindow: contextWindowUsage,
        mcps: {
          connected: 1,
          disabled: 1,
          disconnected: 1,
          failed: 1,
          total: 4,
        },
        permission: {
          level: "default",
          mode: "auto",
          sessionRules: [],
        },
        promptCacheUsage,
        projectRoot: "D:/Projects/app",
        sessionId: "session_1",
        skillsCount: 2,
        status: "idle",
        tools: {
          builtin: 1,
          mcp: 1,
          module: 1,
          skill: 1,
        },
      },
      kind: "data",
      subject: "status",
    });
  });

  it("uses empty status aggregates when optional providers are missing", async () => {
    const { events, service } = createServiceHarness();

    await service.executeCommand(makeInvocation("status", ["status"]));

    const statusOutput = dataOutputFrom(events.at(-1));
    expect(statusOutput?.data).not.toHaveProperty("context");
    expect(statusOutput).toMatchObject({
      data: {
        mcps: {
          connected: 0,
          disabled: 0,
          disconnected: 0,
          failed: 0,
          total: 0,
        },
        projectRoot: null,
        permission: {
          level: "default",
          mode: "auto",
          sessionRules: [],
        },
        sessionId: "session_1",
        skillsCount: 0,
        tools: {
          builtin: 0,
          mcp: 0,
          module: 0,
          skill: 0,
        },
      },
      kind: "data",
      subject: "status",
    });
  });

  it("keeps /status available when context window usage cannot refresh", async () => {
    const { events, service } = createServiceHarness({
      getContextWindowUsage() {
        throw new Error("context unavailable");
      },
    });

    await service.executeCommand(makeInvocation("status", ["status"]));

    expect(dataOutputFrom(events.at(-1))).toMatchObject({
      data: {
        contextWindow: null,
        permission: {
          level: "default",
          mode: "auto",
          sessionRules: [],
        },
        sessionId: "session_1",
        status: "idle",
      },
      kind: "data",
      subject: "status",
    });
  });

  it("keeps /status available when prompt cache usage cannot refresh", async () => {
    const { events, service } = createServiceHarness({
      getPromptCacheUsage() {
        throw new Error("cache usage unavailable");
      },
    });

    await service.executeCommand(makeInvocation("status", ["status"]));

    expect(dataOutputFrom(events.at(-1))).toMatchObject({
      data: {
        promptCacheUsage: null,
        sessionId: "session_1",
        status: "idle",
      },
      kind: "data",
      subject: "status",
    });
  });

  it("uses empty MCP aggregates in /status when the MCP provider fails", async () => {
    const { events, service } = createServiceHarness({
      mcps: {
        listServers() {
          throw new Error("mcp status unavailable");
        },
      },
    });

    await service.executeCommand(makeInvocation("status", ["status"]));

    expect(dataOutputFrom(events.at(-1))).toMatchObject({
      data: {
        mcps: {
          connected: 0,
          disabled: 0,
          disconnected: 0,
          failed: 0,
          total: 0,
        },
      },
      kind: "data",
      subject: "status",
    });
  });

  it("reports configured models from the /models command", async () => {
    const { events, service } = createServiceHarness({
      models: {
        currentModel() {
          return {
            apiKeyEnv: "OPENAI_API_KEY",
            baseUrl: "https://api.openai.com/v1",
            id: "openai:gpt-5.5",
            interfaceProvider: "openai-compatible",
            label: "GPT-5.5",
            model: "gpt-5.5",
            provider: "openai",
          };
        },
        listModels() {
          return [
            {
              apiKeyEnv: "OPENAI_API_KEY",
              baseUrl: "https://api.openai.com/v1",
              id: "openai:gpt-5.5",
              interfaceProvider: "openai-compatible",
              label: "GPT-5.5",
              model: "gpt-5.5",
              provider: "openai",
            },
          ];
        },
      },
    });

    await service.executeCommand(makeInvocation("models", ["models"]));

    expect(events.at(-1)).toMatchObject({
      output: {
        data: {
          current: {
            apiKeyEnv: "OPENAI_API_KEY",
            baseUrl: "https://api.openai.com/v1",
            id: "openai:gpt-5.5",
            interfaceProvider: "openai-compatible",
            label: "GPT-5.5",
            model: "gpt-5.5",
            provider: "openai",
          },
          models: [
            {
              apiKeyEnv: "OPENAI_API_KEY",
              baseUrl: "https://api.openai.com/v1",
              id: "openai:gpt-5.5",
              interfaceProvider: "openai-compatible",
              label: "GPT-5.5",
              model: "gpt-5.5",
              provider: "openai",
            },
          ],
        },
        kind: "data",
        subject: "models.current",
      },
      type: "result",
    });
  });

  it("passes the invocation session to the model provider", async () => {
    const currentModel = vi.fn(() => null);
    const listModels = vi.fn(() => [
      { default: true, id: "a", label: "A", provider: "p" },
    ]);
    const { events, service } = createServiceHarness({
      models: { currentModel, listModels },
    });

    await service.executeCommand({
      ...makeInvocation("models", ["models"]),
      sessionId: "session_1",
    });

    expect(currentModel).toHaveBeenCalledWith("session_1");
    expect(listModels).toHaveBeenCalledWith("session_1");
    expect(events.at(-1)).toMatchObject({
      output: { data: { models: [{ default: true, id: "a" }] } },
    });

    // /status marks the chat's model too, not the default.
    listModels.mockClear();
    await service.executeCommand({
      ...makeInvocation("status", ["status"]),
      sessionId: "session_1",
    });
    expect(listModels).toHaveBeenCalledWith("session_1");
  });

  it("redacts unexpected api keys from model command outputs", async () => {
    const modelWithSecret = {
      apiKey: "sk-secret",
      apiKeyEnv: "OPENAI_API_KEY",
      baseUrl: "https://api.openai.com/v1",
      id: "openai:gpt-5.5",
      interfaceProvider: "openai-compatible",
      label: "GPT-5.5",
      model: "gpt-5.5",
      provider: "openai",
    } as const;
    const { events, service } = createServiceHarness({
      models: {
        currentModel() {
          return modelWithSecret;
        },
        listModels() {
          return [modelWithSecret];
        },
      },
    });

    await service.executeCommand(makeInvocation("status", ["status"]));
    await service.executeCommand(makeInvocation("models", ["models"]));

    const payload = JSON.stringify(events);
    expect(payload).not.toContain("sk-secret");
    expect(payload).not.toContain('"apiKey":"');
    expect(payload).toContain("OPENAI_API_KEY");
  });

  it("opens session selection from /sessions and lists sessions on non-TUI surfaces", async () => {
    const session = {
      createdAt: 1_700_000_000_000,
      id: "session_1",
      title: "First",
      updatedAt: 1_700_000_123_000,
    };
    const request = vi
      .fn<() => Promise<UiInteractionResponse>>()
      .mockResolvedValue({
        choiceId: "session_1",
        kind: "accepted",
      });
    const selectSession = vi.fn<() => Promise<void>>().mockResolvedValue();
    const { events, service } = createServiceHarness({
      interactionBroker: { request },
      sessions: {
        listSessions() {
          return [session];
        },
        selectSession,
      },
    });

    await service.executeCommand(makeInvocation("sessions", ["sessions"]));
    await service.executeCommand({
      ...makeInvocation("sessions", ["sessions"]),
      surface: "headless",
    });

    expect(request).toHaveBeenCalledWith(
      {
        kind: "select-one",
        options: [
          {
            id: "session_1",
            label: "First",
            metadata: {
              createdAt: 1_700_000_000_000,
              updatedAt: 1_700_000_123_000,
            },
          },
        ],
        prompt: "Select session",
        subject: "session",
      },
      expect.objectContaining({ commandRunId: "command_1" }),
    );
    expect(selectSession).toHaveBeenCalledWith("session_1");
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: {
            data: { choiceId: "session_1" },
            kind: "session.selected",
          },
          type: "result",
        }),
      ]),
    );
    expect(events.at(-1)).toMatchObject({
      output: {
        kind: "data",
        subject: "session.list",
        data: { sessions: [session] },
      },
      type: "result",
    });
  });

  it("silently ignores cancelled /sessions selection", async () => {
    const request = vi
      .fn<() => Promise<UiInteractionResponse>>()
      .mockResolvedValue({
        kind: "cancelled",
        reason: "user-cancelled",
      });
    const selectSession = vi.fn<() => Promise<void>>().mockResolvedValue();
    const { events, service } = createServiceHarness({
      interactionBroker: { request },
      sessions: {
        listSessions() {
          return [{ id: "session_1", title: "First" }];
        },
        selectSession,
      },
    });

    await service.executeCommand(makeInvocation("sessions", ["sessions"]));

    expect(selectSession).not.toHaveBeenCalled();
    expect(events).toEqual([
      expect.objectContaining({
        commandId: "sessions",
        type: "started",
      }),
    ]);
  });

  it("creates and selects a new session", async () => {
    const createSession = vi.fn(() =>
      Promise.resolve({ id: "session_new", title: "New session" }),
    );
    const { events, service } = createServiceHarness({
      sessions: {
        createSession,
        listSessions() {
          return [];
        },
      },
    });

    await service.executeCommand(makeInvocation("new", ["new"]));

    expect(createSession).toHaveBeenCalledWith({
      reuseInactiveEmptySessions: true,
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          output: {
            data: {
              session: { id: "session_new", title: "New session" },
            },
            kind: "data",
            subject: "session.created",
          },
          type: "result",
        }),
        expect.objectContaining({
          action: {
            data: { choiceId: "session_new", source: "new" },
            kind: "session.selected",
          },
          type: "result",
        }),
      ]),
    );
  });

  it("can force /new to skip reusable empty sessions", async () => {
    const createSession = vi.fn(() =>
      Promise.resolve({ id: "session_new", title: "New session" }),
    );
    const { service } = createServiceHarness({
      sessions: {
        createSession,
        listSessions() {
          return [];
        },
      },
    });

    await service.executeCommand(
      makeInvocation("new", ["new"], ["--no-reuse-empty-session"]),
    );

    expect(createSession).toHaveBeenCalledWith({
      reuseInactiveEmptySessions: false,
    });
  });

  it.each([
    ["--no-reuse-empty-sesion"],
    ["unexpected-value"],
    ["--no-reuse-empty-session", "--unknown"],
  ])(
    "rejects unsupported /new arguments before creating or selecting (%s)",
    async (...argv) => {
      const createSession = vi.fn(() =>
        Promise.resolve({ id: "session_new", title: "New session" }),
      );
      const { events, service } = createServiceHarness({
        sessions: { createSession, listSessions: () => [] },
      });

      await service.executeCommand(makeInvocation("new", ["new"], argv));

      expect(createSession).not.toHaveBeenCalled();
      expect(events.at(-1)).toMatchObject({
        type: "failed",
        error: { code: "INVALID_ARGS", recoverable: true },
      });
      expect(events.some((event) => event.type === "result")).toBe(false);
    },
  );

  it("selects a reused new session with a consistent current-session payload", async () => {
    const createSession = vi.fn<
      () => Promise<{ created: boolean; id: string; title: string }>
    >(() =>
      Promise.resolve({
        created: false,
        id: "session_reused",
        title: "New session",
      }),
    );
    const { events, service } = createServiceHarness({
      sessions: {
        createSession,
        listSessions() {
          return [];
        },
      },
    });

    await service.executeCommand(makeInvocation("new", ["new"]));

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          output: {
            data: {
              session: {
                created: false,
                id: "session_reused",
                title: "New session",
              },
              sessionId: "session_reused",
            },
            kind: "data",
            subject: "session.current",
          },
          type: "result",
        }),
        expect.objectContaining({
          action: {
            data: { choiceId: "session_reused", source: "new" },
            kind: "session.selected",
          },
          type: "result",
        }),
      ]),
    );
  });

  it.each([
    ["/compact", undefined],
    ["/compact --force", "--force"],
    ["/compact --session_id another", "--session_id another"],
    ["/compact another", "another"],
    ['/compact 保留 "A  B" 和 -1\n第二行', '保留 "A  B" 和 -1\n第二行'],
  ])(
    "manually compacts the current session with %s",
    async (text, instructions) => {
      const compactSession = vi.fn(() =>
        Promise.resolve({
          sessionId: "session_1",
          status: "compacted" as const,
          usageAfter: {
            contextLimit: 100,
            currentTokens: 24,
            modelId: "fake-model",
            remainingTokens: 76,
            usageRatio: 0.24,
          },
          usageBefore: {
            contextLimit: 100,
            currentTokens: 92,
            modelId: "fake-model",
            remainingTokens: 8,
            usageRatio: 0.92,
          },
        }),
      );
      const { events, service } = createServiceHarness({
        compact: {
          compactSession,
        },
      });

      const resolved = resolveSlashCommand(
        buildCommandCatalog(),
        parseSlashCommandInput(text),
        { surface: "tui" },
      );
      if (!resolved.ok) throw new Error(resolved.error.message);
      await service.executeCommand({
        ...makeInvocation("compact", ["compact"], resolved.argv),
        rawArgs: resolved.rawArgs,
        body: resolved.body,
      });

      expect(compactSession).toHaveBeenCalledWith({
        force: true,
        sessionId: "session_1",
        ...(instructions === undefined ? {} : { instructions }),
      });
      expect(
        events.some((event) => {
          const output = event.output;
          return (
            event.type === "result" &&
            isRecord(output) &&
            output.kind === "data" &&
            output.subject === "session.compact"
          );
        }),
      ).toBe(true);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: {
              data: { sessionId: "session_1", status: "compacted" },
              kind: "session.compact.completed",
            },
            type: "result",
          }),
        ]),
      );
    },
  );

  it("cancels a compact command through its request signal", async () => {
    let summarySignal: AbortSignal | undefined;
    let rejectSummary!: (error: Error) => void;
    const { events, service } = createServiceHarness({
      compact: {
        compactSession(input) {
          summarySignal = (input as { signal?: AbortSignal }).signal;
          return new Promise((_, reject) => {
            rejectSummary = reject;
          });
        },
      },
    });
    const controller = new AbortController();
    const work = service.executeCommand(
      makeInvocation("compact", ["compact"], []),
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort();
    expect(summarySignal?.aborted).toBe(true);
    rejectSummary(new DOMException("Compaction stopped", "AbortError"));
    const completion = await work;
    expect(completion.status).toBe("failed");
    expect(events.some((event) => event.type === "failed")).toBe(true);
    expect(
      events.some(
        (event) =>
          isRecord(event.action) &&
          event.action.kind === "session.compact.completed",
      ),
    ).toBe(false);
  });

  it("resumes a session from the top-level /resume command", async () => {
    const selectSession = vi.fn<() => Promise<void>>().mockResolvedValue();
    const { events, service } = createServiceHarness({
      sessions: {
        listSessions() {
          return [
            { id: "session_1", title: "First" },
            { id: "session_2", title: "Second" },
          ];
        },
        selectSession,
      },
    });

    await service.executeCommand(
      makeInvocation("resume", ["resume"], ["--session_id", "session_2"]),
    );
    await service.executeCommand(
      makeInvocation("resume", ["resume"], ["session_1"]),
    );

    expect(selectSession).toHaveBeenNthCalledWith(1, "session_2");
    expect(selectSession).toHaveBeenNthCalledWith(2, "session_1");
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          output: {
            data: { sessionId: "session_2" },
            kind: "data",
            subject: "session.current",
          },
          type: "result",
        }),
        expect.objectContaining({
          action: {
            data: { choiceId: "session_1" },
            kind: "session.selected",
          },
          type: "result",
        }),
      ]),
    );
  });

  it("fails /resume without an id instead of opening session selection", async () => {
    const { events, service } = createServiceHarness();

    await service.executeCommand(makeInvocation("resume", ["resume"]));
    await service.executeCommand(
      makeInvocation("resume", ["resume"], ["--session_id", "--force"]),
    );

    expect(events.at(1)).toMatchObject({
      error: {
        code: "SESSION_ID_REQUIRED",
        message: "Use /resume --session_id <id> to resume a session",
      },
      type: "failed",
    });
    expect(events.at(3)).toMatchObject({
      error: {
        code: "SESSION_ID_REQUIRED",
        message: "Use /resume --session_id <id> to resume a session",
      },
      type: "failed",
    });
  });

  it("rejects session selections that were not offered", async () => {
    const request = vi
      .fn<() => Promise<UiInteractionResponse>>()
      .mockResolvedValue({
        choiceId: "session_missing",
        kind: "accepted",
      });
    const selectSession = vi.fn<() => Promise<void>>().mockResolvedValue();
    const { events, service } = createServiceHarness({
      interactionBroker: { request },
      sessions: {
        listSessions() {
          return [{ id: "session_1", title: "First" }];
        },
        selectSession,
      },
    });

    await service.executeCommand(makeInvocation("sessions", ["sessions"]));

    expect(selectSession).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      error: {
        code: "INVALID_INTERACTION_RESPONSE",
        message: "Unknown session selection: session_missing",
      },
      type: "failed",
    });
  });

  it("executes exit actions", async () => {
    const exit = vi.fn<() => Promise<void>>().mockResolvedValue();
    const { events, service } = createServiceHarness({ exit });

    await service.executeCommand(makeInvocation("exit", ["exit"]));

    expect(exit).toHaveBeenCalledOnce();
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: { kind: "app.exit" },
          type: "result",
        }),
      ]),
    );
  });

  it("reports and updates permission mode and level", async () => {
    let permissionState: UiPermissionState = {
      level: "default",
      mode: "auto",
      sessionRules: [],
    };
    const toggleMode = vi.fn(() => {
      permissionState = {
        ...permissionState,
        mode: permissionState.mode === "auto" ? "plan" : "auto",
      };
      return permissionState.mode;
    });
    const setMode = vi.fn<(mode: UiPermissionState["mode"]) => void>((mode) => {
      permissionState = {
        ...permissionState,
        mode,
      };
    });
    const setLevel = vi.fn<(level: UiPermissionState["level"]) => void>(
      (level) => {
        permissionState = {
          ...permissionState,
          level,
        };
      },
    );
    const { events, service } = createServiceHarness({
      permission: {
        getState() {
          return permissionState;
        },
        setLevel,
        setMode,
        toggleMode,
      },
    });

    await service.executeCommand(
      makeInvocation("permission.toggle-mode", ["permission", "toggle-mode"]),
    );

    expect(toggleMode).toHaveBeenCalledOnce();
    expect(setMode).not.toHaveBeenCalled();
    expect(setLevel).not.toHaveBeenCalled();
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          output: {
            data: {
              permission: {
                level: "default",
                mode: "plan",
                sessionRules: [],
              },
            },
            kind: "data",
            subject: "permission.mode",
          },
          type: "result",
        }),
        expect.objectContaining({
          action: {
            data: {
              permission: {
                level: "default",
                mode: "plan",
                sessionRules: [],
              },
            },
            kind: "permission.mode.updated",
          },
          type: "result",
        }),
      ]),
    );
  });

  it("changes permission level through the /permission interaction", async () => {
    let permissionState: UiPermissionState = {
      level: "default",
      mode: "auto",
      sessionRules: [],
    };
    const request = vi
      .fn<() => Promise<UiInteractionResponse>>()
      .mockResolvedValue({
        choiceId: "full-access",
        kind: "accepted",
      });
    const setLevel = vi.fn<(level: UiPermissionState["level"]) => void>(
      (level) => {
        permissionState = { ...permissionState, level };
      },
    );
    const { events, service } = createServiceHarness({
      interactionBroker: { request },
      permission: {
        getState() {
          return permissionState;
        },
        setLevel,
        setMode: vi.fn<(mode: UiPermissionState["mode"]) => void>(),
        toggleMode() {
          return permissionState.mode;
        },
      },
    });

    await service.executeCommand(makeInvocation("permission", ["permission"]));

    expect(request).toHaveBeenCalledWith(
      {
        kind: "select-one",
        options: [
          { id: "default", label: "Ask for approval" },
          { id: "full-access", label: "Full access" },
        ],
        prompt: "Permission level",
        subject: "permission",
      },
      expect.objectContaining({ commandRunId: "command_1" }),
    );
    expect(setLevel).toHaveBeenCalledWith("full-access");
    expect(events.at(-1)).toMatchObject({
      action: {
        data: {
          permission: {
            level: "full-access",
            mode: "auto",
            sessionRules: [],
          },
        },
        kind: "permission.level.updated",
      },
      type: "result",
    });
  });

  it("publishes command.failed for unknown command ids", async () => {
    const { events, service } = createServiceHarness();

    await service.executeCommand(makeInvocation("missing", ["missing"]));

    expect(events.at(-1)).toMatchObject({
      error: {
        code: "COMMAND_NOT_FOUND",
        message: "Command not found: missing",
      },
      type: "failed",
    });
  });

  it("does not accept mode values as permission subcommands", async () => {
    const { events, service } = createServiceHarness();

    await service.executeCommand(
      makeInvocation("permission.plan", ["permission", "plan"]),
    );
    await service.executeCommand(
      makeInvocation("permission.auto", ["permission", "auto"]),
    );

    expect(events.at(1)).toMatchObject({
      error: {
        code: "COMMAND_NOT_FOUND",
        message: "Command not found: permission.plan",
      },
      type: "failed",
    });
    expect(events.at(3)).toMatchObject({
      error: {
        code: "COMMAND_NOT_FOUND",
        message: "Command not found: permission.auto",
      },
      type: "failed",
    });
  });

  it("executes handlers registered with extra command specs", async () => {
    const { events, service } = createServiceHarness({
      extraCommands: [
        {
          argumentMode: "argv",
          category: "system",
          description: "Show diagnostics",
          id: "diagnostics",
          path: ["diagnostics"],
          source: "plugin",
          surfaces: ["tui"],
        },
      ],
      extraHandlers: [
        {
          id: "diagnostics",
          execute(_invocation, context): void {
            context.emitOutput({
              kind: "data",
              subject: "diagnostics",
              data: { ok: true },
            });
          },
        },
      ],
    });

    expect((await service.listCommands({ surface: "tui" })).commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "diagnostics",
          path: ["diagnostics"],
        }),
      ]),
    );

    await service.executeCommand(
      makeInvocation("diagnostics", ["diagnostics"]),
    );

    expect(events.at(-1)).toMatchObject({
      output: {
        data: { ok: true },
        kind: "data",
        subject: "diagnostics",
      },
      type: "result",
    });
  });

  it("silently aborts pending session selection interactions by command run", async () => {
    const bus = createBus();
    const broker = createInteractionBroker({
      bus,
      createInteractionId: () => "interaction_1",
    });
    const events: Record<string, unknown>[] = [];
    bus.subscribe(CommandsEvent.Started, (event) => {
      events.push({ ...event, type: "started" });
    });
    bus.subscribe(CommandsEvent.Failed, (event) => {
      events.push({ ...event, type: "failed" });
    });
    const service = createCommandService({
      bus,
      createCommandRunId: createSequence("command"),
      interactionBroker: broker,
      sessions: {
        listSessions() {
          return [{ id: "session_1", title: "First" }];
        },
      },
    });

    const execution = service.executeCommand(
      makeInvocation("sessions", ["sessions"]),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(broker.listPending()).toEqual([
      expect.objectContaining({
        commandRunId: "command_1",
        interactionId: "interaction_1",
      }),
    ]);
    expect(service.abortCommandRun("command_1", "aborted")).toBe(1);
    await execution;

    expect(broker.listPending()).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({
        commandId: "sessions",
        commandRunId: "command_1",
        type: "started",
      }),
    ]);
  });
});

function createServiceHarness(
  overrides: Partial<Parameters<typeof createCommandService>[0]> = {},
): {
  readonly events: Record<string, unknown>[];
  readonly service: ReturnType<typeof createCommandService>;
} {
  const bus = createBus();
  const events: Record<string, unknown>[] = [];
  bus.subscribe(CommandsEvent.Started, (event) => {
    events.push({ ...event, type: "started" });
  });
  bus.subscribe(CommandsEvent.ResultDelivered, (event) => {
    events.push({ ...event, type: "result" });
  });
  bus.subscribe(CommandsEvent.Failed, (event) => {
    events.push({ ...event, type: "failed" });
  });

  return {
    events,
    service: createCommandService({
      bus,
      createCommandRunId: createSequence("command"),
      now: () => 1_000,
      ...overrides,
    }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getRecord(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = record[key];
  return isRecord(value) ? value : undefined;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function getArray(
  record: Record<string, unknown>,
  key: string,
): readonly unknown[] {
  const value = record[key];
  return isUnknownArray(value) ? value : [];
}

function getString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

interface CommandDataOutput {
  readonly data: Record<string, unknown>;
  readonly kind: "data";
  readonly subject: string;
}

function dataOutputFrom(event: unknown): CommandDataOutput | undefined {
  if (!isRecord(event)) {
    return undefined;
  }
  const output = event.output;
  if (!isRecord(output) || output.kind !== "data") {
    return undefined;
  }
  const data = getRecord(output, "data");
  const subject = getString(output, "subject");
  return data && subject ? { data, kind: "data", subject } : undefined;
}

function dataOutputBySubject(
  events: readonly unknown[],
  subject: string,
): CommandDataOutput | undefined {
  return events
    .map(dataOutputFrom)
    .find((output) => output?.subject === subject);
}

function pluginCommand(id: string, path: readonly string[]): UiCommandSpec {
  return {
    argumentMode: "argv",
    category: "plugin",
    description: `Test command ${id}`,
    id,
    path,
    source: "plugin",
    surfaces: ["tui"],
  };
}

function makeInvocation(
  commandId: string,
  path: readonly string[],
  argv: readonly string[] = [],
): UiCommandInvocation {
  return {
    argv,
    clientInvocationId: "inv_1",
    commandId,
    path,
    raw: `/${path.join(" ")}${argv.length > 0 ? ` ${argv.join(" ")}` : ""}`,
    rawArgs: argv.join(" "),
    sessionId: "session_1",
    surface: "tui",
  };
}

function createSequence(prefix: string): () => string {
  let next = 1;
  return () => {
    const id = `${prefix}_${String(next)}`;
    next += 1;
    return id;
  };
}

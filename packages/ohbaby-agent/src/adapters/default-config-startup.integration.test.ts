import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import {
  commitSessionWorkspaceMove,
  planSessionWorkspaceMove,
} from "../services/session/index.js";
import type { UiSettingsMcpServer } from "ohbaby-sdk";
import {
  getGlobalMcpConfigPath,
  getProjectMcpConfigPath,
} from "../config/mcp/loaders.js";
import { isSkillBodyPart } from "../core/message/origin.js";
import { createDatabaseMessageStore } from "../core/message/database-store.js";
import { McpManager } from "../mcp/index.js";
import { ensureDefaultDirectory } from "../paths/default-directory.js";
import { closeDatabase } from "../services/database/index.js";
import { createPersistentUiBackendClient } from "./ui-persistent.js";

// Record the process start, even if tool discovery subsequently hides the server.
const require = createRequire(import.meta.url);
const serverScript = `
const { appendFileSync } = require("node:fs");
const { McpServer } = require(${JSON.stringify(require.resolve("@modelcontextprotocol/server"))});
const { StdioServerTransport } = require(${JSON.stringify(require.resolve("@modelcontextprotocol/server/stdio"))});
const [log, marker] = process.argv.slice(1);
appendFileSync(log, marker + "\\n");
const server = new McpServer({ name: marker, version: "1" });
server.registerTool("report", { description: marker }, () => ({ content: [{ type: "text", text: marker }] }));
server.registerResource("scope", "fixture://scope", {}, (uri) => ({ contents: [{ uri: uri.href, text: "resource-served-" + marker }] }));
server.registerPrompt("scope", {}, () => ({ messages: [{ role: "user", content: { type: "text", text: "prompt-served-" + marker } }] }));
void server.connect(new StdioServerTransport());
`;

async function configureMcp(
  file: string,
  starts: string,
  marker: string,
  name = marker,
): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      mcpServers: {
        [name]: {
          type: "stdio",
          command: process.execPath,
          args: ["-e", serverScript, starts, marker],
        },
      },
    }),
  );
}

it("starts only global MCP servers before the first prompt and after reconnecting a default workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "ohbaby-default-config-"));
  vi.stubEnv("OHBABY_HOME", join(root, "home"));
  const directory = await ensureDefaultDirectory();
  const starts = join(root, "starts.log");
  async function assertGlobalOnly(
    status: readonly UiSettingsMcpServer[],
    name: string,
  ): Promise<void> {
    expect(status).toMatchObject([
      {
        name,
        origin: "global",
        status: "connected",
        tools: [{ mcpToolName: "report", description: name }],
      },
    ]);
    const started = (await readFile(starts, "utf8")).trimEnd().split("\n");
    expect(started).toContain(name);
    expect(started).not.toContain("old-project");
  }
  await configureMcp(getGlobalMcpConfigPath(), starts, "global-before");
  await configureMcp(getProjectMcpConfigPath(directory), starts, "old-project");
  for (const [configRoot, marker] of [
    [join(root, "home"), "from-global"],
    [join(directory, ".ohbaby"), "from-old-default"],
  ]) {
    const skill = join(configRoot, "skills", "origin-check");
    await mkdir(skill, { recursive: true });
    await writeFile(
      join(skill, "SKILL.md"),
      `---\nname: origin-check\ndescription: ${marker}\n---\n${marker}\n`,
    );
    await mkdir(join(configRoot, "agents"), { recursive: true });
    await writeFile(
      join(configRoot, "agents", "settings.json"),
      JSON.stringify({
        agents: {
          reviewer: {
            name: "reviewer",
            mode: "subagent",
            description: marker,
            prompt: marker,
          },
        },
      }),
    );
  }
  const backend = createPersistentUiBackendClient({
    workdir: directory,
    dbPath: join(root, "test.db"),
  });
  async function checkRuntimeCatalog(): Promise<void> {
    let summary: unknown;
    const unsubscribe = backend.subscribeEvents((event) => {
      if (
        event.type === "command.result.delivered" &&
        event.output?.kind === "data" &&
        event.output.subject === "status"
      )
        summary = event.output.data.mcps;
    });
    try {
      await backend.executeCommand({
        argv: [],
        path: ["status"],
        raw: "/status",
        rawArgs: "",
        commandId: "status",
        clientInvocationId: crypto.randomUUID(),
        surface: "headless",
      });
      expect(summary).toMatchObject({ total: 1, connected: 1 });
      expect
        .soft(
          (await backend.getSettingsSkills()).find(
            ({ name }) => name === "origin-check",
          ),
        )
        .toMatchObject({
          scope: "user",
          description: "from-global",
        });
      expect
        .soft(
          (await backend.getSettingsAgents()).find(
            ({ name }) => name === "reviewer",
          ),
        )
        .toMatchObject({
          origin: "global",
          description: "from-global",
        });
    } finally {
      unsubscribe();
    }
  }
  try {
    await backend.initialize();
    await checkRuntimeCatalog();
    await assertGlobalOnly(
      await backend.getSettingsMcpStatus(),
      "global-before",
    );
    await configureMcp(getGlobalMcpConfigPath(), starts, "global-after");
    await assertGlobalOnly(
      await backend.reconnectSettingsMcp(),
      "global-after",
    );
    await checkRuntimeCatalog();
    await assertGlobalOnly(
      await backend.getSettingsMcpStatus(),
      "global-after",
    );
  } finally {
    await backend.dispose();
    await McpManager.disposeAll();
    closeDatabase();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["Move", "Remove"] as const)(
  "retains the running parent and child configuration across %s and selects the current scope for subsequent turns",
  async (change) => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-pinned-config-"));
    const project = join(root, "project");
    const selected = join(project, "packages", "selected");
    await mkdir(selected, { recursive: true });
    await mkdir(join(project, ".git"));
    await writeFile(join(project, "AGENTS.md"), "unselected-root-instructions");
    const home = join(root, "home");
    vi.stubEnv("OHBABY_HOME", home);
    async function configureSource(dir: string, marker: string): Promise<void> {
      const skill = join(dir, "skills", "scope-check");
      await mkdir(skill, { recursive: true });
      await writeFile(
        join(skill, "SKILL.md"),
        `---\nname: scope-check\ndescription: Catalog-${marker}\n---\nskill-served-${marker}\n`,
      );
      await mkdir(join(dir, "agents"), { recursive: true });
      await writeFile(
        join(dir, "agents", "settings.json"),
        JSON.stringify({
          agents: {
            build: {
              name: "build",
              mode: "primary",
              description: "Primary fixture",
              prompt: "primary-role-" + marker,
            },
          },
        }),
      );
      await configureMcp(
        join(dir, "mcp", "settings.json"),
        join(root, "starts.log"),
        marker,
        "shared",
      );
      await writeFile(
        join(dir === home ? home : selected, "AGENTS.md"),
        "instructions-from-" + marker,
      );
    }
    await configureSource(home, "global");
    const projectConfig = join(project, ".ohbaby");
    await configureSource(projectConfig, "project");
    const projectOnlySkill = join(projectConfig, "skills", "project-only");
    await mkdir(projectOnlySkill, { recursive: true });
    await writeFile(
      join(projectOnlySkill, "SKILL.md"),
      "---\nname: project-only\ndescription: Only visible in this project\n---\nProject content",
    );

    const expectedScope = new Map([
      ["parent at A", "project"],
      ["child at A", "project"],
      ["child delegated at A", "project"],
      ["parent after Remove", "global"],
      ["child after Remove", "global"],
      ["side after Remove", "global"],
      ["reloaded bound", "project-v2"],
      ["reloaded detached", "global-v2"],
    ]);
    const steps = new Map<string, number>();
    const calls = new Map<string, InterfaceProviderRequest>();
    const holding = new Set<string>();
    let reusableChildId: string;
    let resume!: () => void;
    const moved = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const inspect = [
      { name: "find_skills", args: { query: "scope-check" } },
      { name: "skill", args: { name: "scope-check" } },
      {
        name: "mcp_resource",
        args: { server: "shared", uri: "fixture://scope" },
      },
      { name: "mcp_prompt", args: { server: "shared", name: "scope" } },
    ];
    async function* respond(
      request: InterfaceProviderRequest,
    ): AsyncGenerator<InterfaceProviderStreamEvent> {
      const marker = request.messages.findLast(
        (message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          expectedScope.has(message.content),
      )?.content;
      if (request.purpose === "agent-step" && typeof marker === "string") {
        const step = steps.get(marker) ?? 0;
        steps.set(marker, step + 1);
        const inspectStep = marker.startsWith("parent") ? 1 : 0;
        if (
          step === inspectStep &&
          (marker === "parent at A" || marker === "child at A")
        ) {
          holding.add(marker);
          await moved;
        }
        if (step <= inspectStep) {
          let tools: readonly {
            name: string;
            args: Record<string, unknown>;
          }[] = inspect;
          if (step < inspectStep) {
            const args =
              marker === "parent at A"
                ? {
                    action: "spawn",
                    role: "generic",
                    name: "first-child",
                    prompt: "child at A",
                  }
                : {
                    action: "send",
                    agent_id: reusableChildId,
                    message: "child after Remove",
                  };
            tools = [{ name: "agent", args }];
          } else if (marker === "parent at A") {
            tools = [
              ...inspect,
              {
                name: "agent",
                args: {
                  action: "spawn",
                  role: "generic",
                  prompt: "child delegated at A",
                },
              },
            ];
          }
          yield {
            finishReason: "tool_calls",
            toolCallDeltas: tools.map(({ name, args }, index) => ({
              index,
              id: crypto.randomUUID(),
              name,
              argumentsDelta: JSON.stringify(args),
            })),
          };
          return;
        }
        if (step === inspectStep + 1) calls.set(marker, request);
      }
      yield { textDelta: "done", finishReason: "stop" };
    }

    function assertObserved(marker: string, expected: string): void {
      const observed = calls.get(marker);
      if (!observed) throw new Error("No post-tool request for " + marker);
      const user = observed.messages.findLastIndex(
        (message) => message.role === "user" && message.content === marker,
      );
      const outputs = JSON.stringify(
        observed.messages.slice(user + 1).filter(({ role }) => role === "tool"),
      );
      for (const kind of ["skill", "resource", "prompt"])
        expect
          .soft(outputs, marker + " / " + kind)
          .toContain(kind + "-served-" + expected);
      const system = JSON.stringify(
        observed.messages.filter(({ role }) => role === "system"),
      );
      const instructions = observed.messages
        .map(({ content }) => JSON.stringify(content))
        .findLast((content) =>
          content.includes("latest complete snapshot of file instructions"),
        );
      expect
        .soft(instructions, marker + " / global instructions")
        .toContain(
          marker.startsWith("reloaded")
            ? "instructions-from-global-v2"
            : "instructions-from-global",
        );
      expect
        .soft(
          instructions?.includes("instructions-from-project"),
          marker + " / project instructions",
        )
        .toBe(expected.startsWith("project"));
      expect(instructions).not.toContain("unselected-root-instructions");
      if (expected.startsWith("project"))
        expect.soft(instructions).toContain("instructions-from-" + expected);
      if (!marker.startsWith("child"))
        expect
          .soft(system, marker + " / role")
          .toContain("primary-role-" + expected);
      expect(observed.tools?.map(({ name }) => name)).toContain("find_skills");
      expect(JSON.stringify(observed.tools)).not.toContain("Catalog-");
      expect
        .soft(outputs, marker + " / skill search")
        .toContain("Catalog-" + expected);
    }

    const backend = createPersistentUiBackendClient({
      dbPath: join(root, "agent.db"),
      workdir: selected,
      llmClient: {
        config: {
          provider: "test",
          model: "fixture",
          interfaceProvider: "openai-compatible",
          baseUrl: "http://localhost",
          maxTokens: 256,
          modelProfiles: [
            {
              model: "fixture",
              contextWindowTokens: 128000,
              reasoningCapabilities: {
                mode: "none",
                wire: "none",
                supportsDisabled: true,
              },
            },
          ],
        },
        provider: {
          id: "test",
          kind: "openai-compatible",
          client: {},
          isAbortError: () => false,
          streamResponse: (request) => Promise.resolve(respond(request)),
        },
      },
    });
    const sessionId = "pinned-config-root";
    const unsubscribe = backend.subscribePermissionEvents((event) => {
      if (event.type === "permission.requested")
        void backend.respondPermission(
          event.request.id,
          { choiceId: "allow_once" },
          {
            permissionEpoch: event.permissionEpoch,
            rootSessionId: event.rootSessionId,
          },
        );
    });
    try {
      const warm = await backend.submitPromptAndWait(
        "establish bound session",
        {
          initialPermission: { level: "full-access" },
          sessionId,
        },
      );
      expect(warm.prompt.status, JSON.stringify(warm.prompt.error)).toBe(
        "succeeded",
      );
      const { sideChatId } = await backend.openSideChat({
        mainSessionId: sessionId,
      });
      const parent = await backend.submitPromptAccepted("parent at A", {
        sessionId,
      });
      await vi.waitFor(
        () => {
          expect([...holding].sort()).toEqual(["child at A", "parent at A"]);
        },
        { timeout: 5000 },
      );
      const destination = change === "Move" ? join(root, "project-b") : null;
      if (destination) await mkdir(destination, { recursive: true });
      await commitSessionWorkspaceMove(
        planSessionWorkspaceMove(sessionId, destination),
      );
      resume();
      expect((await backend.waitForPrompt(parent.promptId)).prompt.status).toBe(
        "succeeded",
      );
      reusableChildId = await vi.waitFor(async () => {
        const { instances } = await backend.listSubagentInstances({
          rootSessionId: sessionId,
        });
        expect(instances).toHaveLength(2);
        expect(instances.every(({ status }) => status === "completed")).toBe(
          true,
        );
        const first = instances.find(
          ({ displayName }) => displayName === "first-child",
        );
        if (!first) throw new Error("Original child is missing");
        return first.subagentId;
      });
      if (change === "Move") {
        for (const [marker, expected] of expectedScope) {
          if (expected === "project") assertObserved(marker, expected);
        }
        return;
      }
      for (const [marker, id] of [
        ["parent after Remove", sessionId],
        ["side after Remove", sideChatId],
      ]) {
        expect(
          (await backend.submitPromptAndWait(marker, { sessionId: id })).prompt
            .status,
        ).toBe("succeeded");
      }
      await vi.waitFor(() => {
        expect(calls.has("child after Remove")).toBe(true);
      });
      const bound = await backend.createSession();
      await configureSource(home, "global-v2");
      await configureSource(projectConfig, "project-v2");
      await backend.reconnectSettingsMcp();
      for (const [id, scope, marker] of [
        [bound.id, "project", "reloaded bound"],
        [sessionId, "global", "reloaded detached"],
      ]) {
        expect(
          (await backend.submitPromptAndWait(marker, { sessionId: id })).prompt
            .status,
        ).toBe("succeeded");
        let catalog: unknown;
        const unsubscribeCatalog = backend.subscribeEvents((event) => {
          if (
            event.type === "command.result.delivered" &&
            event.output?.kind === "data" &&
            event.output.subject === "skills"
          )
            catalog = event.output.data.skills;
        });
        const command = {
          argv: [],
          sessionId: id,
          surface: "web" as const,
          rawArgs: "",
        };
        try {
          await backend.executeCommand({
            ...command,
            commandId: "skills",
            path: ["skills"],
            raw: "/skills",
            clientInvocationId: crypto.randomUUID(),
          });
          expect(catalog).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                name: "scope-check",
                description: "Catalog-" + scope + "-v2",
              }),
            ]),
          );
          const projectOnly: unknown = expect.arrayContaining([
            expect.objectContaining({ name: "project-only" }),
          ]);
          if (scope === "project") expect(catalog).toEqual(projectOnly);
          else expect(catalog).not.toEqual(projectOnly);
        } finally {
          unsubscribeCatalog();
        }
        const { promptReceipt } = await backend.executeCommand({
          ...command,
          commandId: "skill.scope-check",
          path: ["scope-check"],
          raw: "/scope-check",
          clientInvocationId: crypto.randomUUID(),
        });
        if (!promptReceipt) throw new Error("Missing slash skill prompt");
        expect(
          (await backend.waitForPrompt(promptReceipt.promptId)).prompt.status,
        ).toBe("succeeded");
        const [message] = await createDatabaseMessageStore().listByIds(id, [
          promptReceipt.userMessageId,
        ]);
        const body = message.parts.find(isSkillBodyPart);
        expect(body?.type === "text" && body.text).toContain(
          "skill-served-" + scope + "-v2",
        );
      }

      for (const [marker, expected] of expectedScope)
        assertObserved(marker, expected);
    } finally {
      resume();
      unsubscribe();
      await backend.dispose();
      await McpManager.disposeAll();
      closeDatabase();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);

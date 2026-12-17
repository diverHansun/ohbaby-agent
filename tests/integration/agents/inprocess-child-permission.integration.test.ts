import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { UiPermissionEvent, UiPermissionRequest } from "ohbaby-sdk";
import { createBus } from "../../../packages/ohbaby-agent/src/bus/index.js";
import { AgentManager } from "../../../packages/ohbaby-agent/src/agents/index.js";
import {
  createInMemoryMessageStore,
  createMessageManager,
} from "../../../packages/ohbaby-agent/src/core/message/index.js";
import type { LLMClientInstance } from "ohbaby-llm";
import { createInMemorySessionManager } from "../../../packages/ohbaby-agent/src/services/session/index.js";
import { createInProcessUiBackendClient } from "../../../packages/ohbaby-agent/src/adapters/ui-inprocess.js";
import type { InterfaceProviderStreamEvent } from "ohbaby-llm";

function tool(
  name: string,
  params: Record<string, unknown>,
  id: string,
): InterfaceProviderStreamEvent {
  return {
    finishReason: "tool_calls",
    toolCallDeltas: [
      { index: 0, id, name, argumentsDelta: JSON.stringify(params) },
    ],
  };
}

describe("actual in-process child approvals", () => {
  const levels = ["default", "auto-review"] as const;
  it.each(levels)("child under %s", async (level) => {
    const directory = await mkdtemp(
      join(tmpdir(), "ohbaby-inprocess-permission-"),
    );
    const bus = createBus();
    const messageManager = createMessageManager({
      bus,
      store: createInMemoryMessageStore(),
    });
    let sessionSequence = 0;
    const sessionManager = createInMemorySessionManager({
      bus,
      createSessionId: () => (sessionSequence++ === 0 ? "root" : "child"),
      messageCleaner: messageManager,
    });
    const root = await sessionManager.create(directory, {
      agentName: "build",
      title: "Root",
    });
    const reviews: string[] = [];
    let primaryStep = 0;
    let childStep = 0;
    const llmClient: LLMClientInstance = {
      config: {
        apiKeyEnv: "FAKE_API_KEY",
        baseUrl: "https://example.invalid/v1",
        interfaceProvider: "openai-compatible",
        maxTokens: 128,
        model: "fake-model",
        provider: "openai",
        temperature: 0,
      },
      provider: {
        client: {},
        id: "fake",
        kind: "openai-compatible",
        isAbortError: () => false,
        async streamResponse(request) {
          if (request.purpose === "auto-review") {
            reviews.push(JSON.stringify(request.messages));
            return (async function* () {
              yield { textDelta: "ALLOW", finishReason: "stop" as const };
            })();
          }
          const child = JSON.stringify(request.messages).includes(
            "Task: generic",
          );
          const step = child ? childStep++ : primaryStep++;
          const event =
            step > 0
              ? {
                  finishReason: "stop" as const,
                  textDelta: child ? "child complete" : "parent complete",
                }
              : child
                ? tool(
                    "bash",
                    {
                      command:
                        "node -e \"require('node:fs').appendFileSync('permission-count.txt', 'x')\"",
                    },
                    "child-call",
                  )
                : tool(
                    "agent",
                    {
                      action: "spawn",
                      role: "generic",
                      prompt: "Run one harmless local command",
                      description: "Permission child",
                    },
                    "delegate-call",
                  );
          return (async function* () {
            yield event;
          })();
        },
      },
    };
    const client = createInProcessUiBackendClient({
      bus,
      agentManager: new AgentManager(),
      llmClient,
      messageManager,
      sessionManager,
      workdir: directory,
      projectDirectory: directory,
      initialSnapshot: {
        activeSessionId: root.id,
        sessions: [
          {
            id: root.id,
            title: root.title,
            workingDirectory: directory,
            createdAt: new Date(root.createdAt).toISOString(),
            updatedAt: new Date(root.updatedAt).toISOString(),
            messages: [],
          },
        ],
        runs: [],
        permissions: [],
        status: { kind: "idle" },
      },
    });
    const events: UiPermissionEvent[] = [];
    let receive!: (request: UiPermissionRequest) => void;
    const requested = new Promise<UiPermissionRequest>((resolve) => {
      receive = resolve;
    });
    const unsubscribe = client.subscribePermissionEvents((event) => {
      events.push(event);
      if (event.type === "permission.requested") receive(event.request);
    });
    const deliveryErrors: unknown[] = [];
    const unsubscribeFailing = client.subscribePermissionEvents(
      (event) => {
        if (event.type === "permission.resolved")
          throw new Error("local subscriber delivery failed");
      },
      (error) => {
        deliveryErrors.push(error);
      },
    );
    try {
      await client.setPermission({ sessionId: "root", level });
      const receipt = await client.submitPromptAccepted(
        "Delegate the permission test",
        { sessionId: "root" },
      );
      if (level === "auto-review") {
        const completion = await client.waitForPrompt(receipt.promptId);
        expect(completion.prompt.status).toBe("succeeded");
        await vi.waitFor(
          async () =>
            expect(
              await readFile(join(directory, "permission-count.txt"), "utf8"),
            ).toBe("x"),
          { timeout: 3000 },
        );
        expect(reviews).toHaveLength(1);
        expect(reviews[0]).toContain("Delegate the permission test");
        expect(reviews[0]).toContain("Run one harmless local command");
        expect(events).toEqual([]);
        return;
      }
      const request = await requested;
      expect(request).toMatchObject({
        sessionId: "child",
        rootSessionId: "root",
        callId: "child-call",
      });
      const baseline = await client.getPermissionSnapshot({
        rootSessionId: "root",
      });
      expect(baseline.requests).toEqual([request]);
      expect(baseline.permissionRevision).toBe(1);
      await expect(
        client.getPermissionSnapshot({ rootSessionId: "child" }),
      ).rejects.toThrow();
      const context = {
        permissionEpoch: baseline.permissionEpoch,
        rootSessionId: "root",
      };
      await Promise.all([
        client.respondPermission(
          request.id,
          { choiceId: "allow_once" },
          context,
        ),
        client.respondPermission(
          request.id,
          { choiceId: "allow_once" },
          context,
        ),
      ]);
      const completion = await client.waitForPrompt(receipt.promptId);
      expect(completion.prompt.status).toBe("succeeded");
      // The background child runs its approved command after the parent turn.
      await vi.waitFor(async () => {
        expect(
          await readFile(join(directory, "permission-count.txt"), "utf8"),
        ).toBe("x");
      });
      expect(
        await client.getPermissionSnapshot({ rootSessionId: "root" }),
      ).toMatchObject({ permissionRevision: 2, requests: [] });
      expect(events.map((event) => event.type)).toEqual([
        "permission.requested",
        "permission.resolved",
      ]);
      expect(deliveryErrors).toHaveLength(1);
      const snapshot = await client.getSnapshot();
      const primary = snapshot.runs.find((run) => run.sessionId === "root");
      expect(primary?.id).toBeTruthy();
      expect(request.runId).not.toBe(primary?.id);
      expect(
        JSON.stringify(
          snapshot.sessions.find((session) => session.id === "root")?.messages,
        ),
      ).toContain("parent complete");
    } finally {
      unsubscribe();
      unsubscribeFailing();
      await client.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

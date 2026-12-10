import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { UiEvent } from "ohbaby-sdk";
import { createInterfaceProvider, type LLMConfig } from "ohbaby-llm";
import {
  closePersistentUiBackendDatabase,
  createPersistentUiBackendClient,
} from "ohbaby-agent";
import { createDatabaseSessionStore } from "../../../ohbaby-agent/src/services/session/database-store.js";
import { createDaemonServerApp } from "./create-app.js";

function streamedText(
  protocol: LLMConfig["interfaceProvider"],
  text: string,
): Response {
  const events =
    protocol === "anthropic"
      ? [
          {
            type: "message_start",
            message: {
              id: "answer",
              type: "message",
              role: "assistant",
              content: [],
              model: "fixture",
              usage: { input_tokens: 10, output_tokens: 0 },
              stop_reason: null,
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 2 },
          },
          { type: "message_stop" },
        ]
          .map(
            (event) =>
              `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          )
          .join("")
      : `data: ${JSON.stringify({
          id: "answer",
          object: "chat.completion.chunk",
          model: "fixture",
          created: 1,
          choices: [
            { index: 0, delta: { content: text }, finish_reason: "stop" },
          ],
        })}\n\ndata: [DONE]\n\n`;
  return new Response(events, {
    headers: { "content-type": "text/event-stream" },
  });
}

it.each([
  {
    protocol: "openai-compatible",
    enabled: false,
    request: { reasoning_effort: "none" },
    title: { reasoning_effort: "none" },
  },
  {
    protocol: "anthropic",
    enabled: false,
    request: { thinking: { type: "disabled" } },
    title: { thinking: { type: "disabled" } },
  },
  {
    protocol: "openai-compatible",
    enabled: true,
    request: { reasoning_effort: "medium" },
    title: { reasoning_effort: "none" },
  },
] as const)(
  "uses model thinking=$enabled for legacy sessions and disables $protocol title thinking",
  async ({ protocol, enabled, request, title }) => {
    const directory = await mkdtemp(
      join(tmpdir(), "ohbaby-session-reasoning-"),
    );
    vi.stubEnv("OHBABY_HOME", join(directory, "config"));
    const config: LLMConfig = {
      provider: "fixture",
      model: "fixture",
      apiKey: "fixture-only",
      baseUrl: "https://fixture.invalid/v1",
      interfaceProvider: protocol,
      promptCache: "disabled",
      maxTokens: 4096,
      reasoning: { enabled, effort: "medium" },
      modelProfiles: [
        {
          model: "fixture",
          contextWindowTokens: 128000,
          reasoningCapabilities: {
            mode: "effort",
            wire: protocol === "anthropic" ? "anthropic-adaptive" : "openai",
            supportsDisabled: true,
            efforts: ["low", "medium", "high"],
          },
        },
      ],
    };
    const bodies: { title: boolean; body: unknown }[] = [];
    vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => {
      if (typeof init?.body !== "string")
        throw new Error("Expected a JSON model request");
      const isTitle = init.body.includes("Write a short conversation title");
      bodies.push({ title: isTitle, body: JSON.parse(init.body) as unknown });
      return Promise.resolve(
        streamedText(
          protocol,
          isTitle ? "Generated fixture title" : "Fixture answer",
        ),
      );
    });
    const backend = createPersistentUiBackendClient({
      workdir: directory,
      dbPath: join(directory, "agent.db"),
      storageRoot: join(directory, "storage"),
      enableSnapshots: false,
      llmClient: {
        config,
        provider: createInterfaceProvider({
          id: "fixture",
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
          interfaceProvider: protocol,
        }),
      },
    });
    const app = createDaemonServerApp({
      backend,
      authToken: "fixture",
      commandRecorder: false,
    });
    try {
      await app.start();
      const { id: sessionId } = await backend.createSession();
      const store = createDatabaseSessionStore();
      await store.update(sessionId, {
        reasoning: enabled
          ? { enabled: false }
          : { enabled: true, effort: "high" },
      });
      expect(
        (await backend.getSnapshot()).sessions.find(
          (session) => session.id === sessionId,
        )?.reasoning,
      ).toEqual(enabled ? undefined : { effort: "high" });
      expect(
        (
          await backend.submitPromptAndWait("Explain the fixture", {
            sessionId,
          })
        ).prompt.status,
      ).toBe("succeeded");
      expect(
        bodies.filter((item) => !item.title).map((item) => item.body),
      ).toEqual([expect.objectContaining(request)]);
      await vi.waitFor(async () => {
        expect(
          (await backend.getSessionView?.({ sessionId }))?.session.title,
        ).toBe("Generated fixture title");
      });
      expect(
        bodies.filter((item) => item.title).map((item) => item.body),
      ).toEqual([expect.objectContaining(title)]);

      const headers = {
        authorization: "Bearer fixture",
        "content-type": "application/json",
        "x-ohbaby-client-id": "reasoning-test",
      };
      const registration = await app.app.request("/v1/clients", {
        method: "POST",
        headers,
        body: JSON.stringify({ clientId: "reasoning-test" }),
      });
      expect(registration.status).toBe(200);
      const events: UiEvent[] = [];
      const unsubscribe = backend.subscribeEvents((event) =>
        events.push(event),
      );
      try {
        const saved = await app.app.request(
          `/v1/sessions/${sessionId}/reasoning`,
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({
              reasoning: { enabled: false, effort: "low" },
            }),
          },
        );
        expect(saved.status).toBe(200);
        const result = (await saved.json()) as {
          session: { reasoning: unknown };
        };
        expect(result.session.reasoning).toEqual({ effort: "low" });
        expect((await store.get(sessionId))?.reasoning).toEqual({
          effort: "low",
        });
        const updated = events.find(
          (event) =>
            event.type === "session.updated" && event.session.id === sessionId,
        );
        expect(
          updated?.type === "session.updated" && updated.session.reasoning,
        ).toEqual({ effort: "low" });
      } finally {
        unsubscribe();
      }
    } finally {
      await app.dispose();
      await backend.dispose();
      closePersistentUiBackendDatabase();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

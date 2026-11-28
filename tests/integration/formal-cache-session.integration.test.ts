import { expect, it, vi } from "vitest";
import {
  rm,
  access,
  rename,
  writeFile,
  realpath,
  mkdtemp,
} from "node:fs/promises";
import { join } from "node:path";
import {
  commitSessionWorkspaceMove,
  planSessionWorkspaceMove,
} from "../../packages/ohbaby-agent/src/services/session/index.js";
import { createFormalCacheSession } from "../smoke/formal-cache-session.js";

it("uses the production prompt, read tool, persistence and public status while excluding title usage", async () => {
  let main = 0;
  vi.stubEnv("ZENMUX_API_KEY", "formal-fixture-key");
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) => {
    if (init?.method === "GET")
      return Promise.resolve(
        Response.json({
          data: [{ id: "openai/gpt-5.6-luna", context_length: 128000 }],
        }),
      );
    if (typeof init?.body !== "string") throw new Error("Expected JSON body");
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer formal-fixture-key",
    );
    const body = JSON.parse(init.body) as Record<string, unknown>;
    bodies.push(body);
    const agent = Array.isArray(body.tools) && body.tools.length > 0;
    if (agent) main += 1;
    const tool = agent && main === 1;
    const input = agent ? 10000 : 666;
    const delta = tool
      ? {
          tool_calls: [
            {
              index: 0,
              id: "call_read",
              type: "function",
              function: {
                name: "read",
                arguments: JSON.stringify({ file_path: "cache-note.md" }),
              },
            },
          ],
        }
      : { content: agent ? "Cedar release 17 belongs to Lin." : "Cedar check" };
    const data = [
      {
        id: "chat_fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason: null }],
      },
      {
        id: "chat_fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: body.model,
        choices: [
          { index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" },
        ],
      },
      {
        choices: [],
        usage: {
          prompt_tokens: input,
          completion_tokens: 10,
          total_tokens: input + 10,
          prompt_tokens_details: {
            cached_tokens: agent && main > 1 ? 8000 : 0,
          },
        },
      },
    ];
    return Promise.resolve(
      new Response(
        data.map((item) => `data: ${JSON.stringify(item)}\n\n`).join("") +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
  });
  let session: Awaited<ReturnType<typeof createFormalCacheSession>> | undefined;
  try {
    session = await createFormalCacheSession("zenmux-gpt56-luna-chat-native");
    await session.submit(
      "Read cache-note.md and report the project and release. Use the read tool once.",
    );
    await session.submit(
      "Who owns this release? Answer from the existing conversation without tools.",
    );
    expect(main).toBe(3);
    const persisted = (await session.checkpoint("persisted-verification"))
      .persisted;
    expect(persisted.runs).toEqual([
      { status: "succeeded" },
      { status: "succeeded" },
    ]);
    expect(persisted.usageParts).toHaveLength(3);
    const storedInput = persisted.usageParts.reduce(
      (sum, part) => sum + part.usage.inputTokens,
      0,
    );
    const storedCacheRead = persisted.usageParts.reduce(
      (sum, part) => sum + (part.usage.inputBreakdown?.cacheRead ?? 0),
      0,
    );
    expect(await session.status()).toMatchObject({
      accountedInputTokens: storedInput,
      cacheReadTokens: storedCacheRead,
      cacheReadShare: storedCacheRead / storedInput,
    });
    expect(await session.status()).toMatchObject({
      accountedInputTokens: 30000,
      cacheReadTokens: 16000,
      cacheReadShare: 16000 / 30000,
    });
    expect(
      session.providerRequests.some((row) => row.purpose === "session-title"),
    ).toBe(true);
    const agentBodies = bodies.filter(
      (body) => Array.isArray(body.tools) && body.tools.length > 0,
    );
    const first = agentBodies[0];
    if (!first || !Array.isArray(first.messages))
      throw new Error("Missing main request");
    const prefix = JSON.stringify(first.messages);
    for (const body of agentBodies) {
      if (!Array.isArray(body.messages)) throw new Error("Missing messages");
      expect(
        JSON.stringify(body.messages.slice(0, first.messages.length)),
      ).toBe(prefix);
      expect(JSON.stringify(body.tools)).toBe(JSON.stringify(first.tools));
      expect(
        JSON.stringify(body.messages).match(/Session scratch directory: /g),
      ).toHaveLength(1);
    }
    expect(JSON.stringify(first.messages).length).toBeGreaterThan(3000);
    expect((first.tools as unknown[]).length).toBeGreaterThan(5);
    const snapshot = await session.backend.getSnapshot();
    expect(JSON.stringify(snapshot)).toContain("Cedar");
    expect(JSON.stringify(snapshot)).toContain("tool-result");
    expect(JSON.stringify(session.checkpoints)).toContain(
      '"status":"completed"',
    );
    const changed = await session.changeEffort("high");
    expect(changed.checkpoint.cache).toEqual(changed.before);
    await session.submit("Confirm the owner without tools.");
    expect(bodies.at(-1)?.reasoning_effort).toBe("high");
    expect(await session.status()).toMatchObject({
      accountedInputTokens: 40000,
      cacheReadTokens: 24000,
    });
  } finally {
    if (session) {
      await session.close();
      await rm(session.root, { recursive: true, force: true });
    }
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}, 30000);

function readyReply(): Response {
  return new Response(
    `data: ${JSON.stringify({
      id: "chat_fixture",
      object: "chat.completion.chunk",
      created: 1,
      model: "openai/gpt-5.6-luna",
      choices: [
        { index: 0, delta: { content: "Ready" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

it("preserves the provider request prefix and appends one environment reminder per date, scratch or workspace change", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 27, 12));
  vi.stubEnv("ZENMUX_API_KEY", "formal-fixture-key");
  interface WireMessage {
    role: string;
    content: unknown;
  }
  const requests: WireMessage[][] = [];
  vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) => {
    if (init?.method === "GET")
      return Promise.resolve(
        Response.json({
          data: [{ id: "openai/gpt-5.6-luna", context_length: 128000 }],
        }),
      );
    if (typeof init?.body !== "string")
      throw new Error("Expected a provider request");
    const body = JSON.parse(init.body) as {
      tools?: unknown[];
      messages: WireMessage[];
    };
    if (body.tools?.length) requests.push(body.messages);
    return Promise.resolve(readyReply());
  });
  let session: Awaited<ReturnType<typeof createFormalCacheSession>> | undefined;
  try {
    session = await createFormalCacheSession("zenmux-gpt56-luna-chat-native");
    const { result } = await session.submit("First turn.");
    expect(result.prompt.status).toBe("succeeded");
    expect(requests).toHaveLength(1);
    const scratch = await realpath(
      join(
        session.root,
        "config",
        "sessions",
        result.prompt.sessionId,
        "scratch",
      ),
    );
    const initial = requests[0];
    const initialSystem = initial.filter(({ role }) => role === "system");
    expect(initialSystem.length).toBeGreaterThan(0);
    expect(JSON.stringify(initial)).toContain("Date: 2026-11-27");
    expect(JSON.stringify(initial)).toContain(
      JSON.stringify("Session scratch directory: " + scratch).slice(1, -1),
    );
    let prior = initial;
    const active = session;
    async function turn(
      day: number,
      hour: number,
      expectedScratch?: string,
    ): Promise<string> {
      vi.setSystemTime(new Date(2026, 10, day, hour));
      const count = requests.length;
      const { result } = await active.submit("Next turn " + String(count));
      expect(result.prompt.status).toBe("succeeded");
      expect(requests).toHaveLength(count + 1);
      const current = requests[count];
      expect(
        JSON.stringify(current.filter(({ role }) => role === "system")),
      ).toBe(JSON.stringify(initialSystem));
      expect(JSON.stringify(current.slice(0, prior.length))).toBe(
        JSON.stringify(prior),
      );
      const added = JSON.stringify(current.slice(prior.length));
      expect(added.match(/Session scratch directory: /g) ?? []).toHaveLength(
        expectedScratch === undefined ? 0 : 1,
      );
      if (expectedScratch !== undefined) {
        expect(added).toContain("Date: 2026-11-" + String(day));
        expect(added).toContain(
          JSON.stringify("Session scratch directory: " + expectedScratch).slice(
            1,
            -1,
          ),
        );
      }
      prior = current;
      return added;
    }
    await turn(27, 13);
    await turn(28, 12, scratch);
    await turn(28, 13);
    await rename(scratch, scratch + ".saved");
    await writeFile(scratch, "Temporarily occupied by a file.");
    await turn(28, 14, "unavailable");
    await turn(28, 15);
    await rm(scratch);
    await rename(scratch + ".saved", scratch);
    await turn(28, 16, scratch);
    await turn(28, 17);

    const target = await mkdtemp(
      join(await realpath(session.root), "workspace-b-"),
    );
    const moved = await commitSessionWorkspaceMove(
      planSessionWorkspaceMove(result.prompt.sessionId, target),
    );
    expect(moved.workspaceDirectory).toBe(target);
    await session.reopen(target);
    const afterMove = await turn(28, 18, scratch);
    expect(afterMove).toContain(
      JSON.stringify("Current working directory: " + target).slice(1, -1),
    );
    await turn(28, 19);
  } finally {
    try {
      if (session) {
        await session.close();
        await rm(session.root, { recursive: true, force: true });
      }
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }
}, 30000);

it("refuses to save evidence while a real provider operation is active", async () => {
  vi.stubEnv("ZENMUX_API_KEY", "formal-fixture-key");
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  let releaseResponse!: () => void;
  const release = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  vi.stubGlobal("fetch", async () => {
    notifyStarted();
    await release;
    return readyReply();
  });
  let session: Awaited<ReturnType<typeof createFormalCacheSession>> | undefined;
  let submission:
    | ReturnType<NonNullable<typeof session>["backend"]["submitPromptAndWait"]>
    | undefined;
  try {
    session = await createFormalCacheSession("zenmux-gpt56-luna-chat-native");
    submission = session.backend.submitPromptAndWait(
      "Say ready without tools.",
    );
    await started;
    const path = join(session.root, "active-evidence.json");
    await expect(session.save(path)).rejects.toThrow(
      "Provider operation still active",
    );
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    releaseResponse();
    try {
      await submission;
      if (session) {
        await session.close();
        await rm(session.root, { recursive: true, force: true });
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }
}, 30000);

import { describe, expect, it } from "vitest";
import type {
  ModelOrigin,
  ModelToolDefinition,
  PreparedRequestSettings,
} from "ohbaby-llm";
import type {
  ConversationChange,
  MessageWithParts,
  ModelRequestRecord,
} from "../message/types.js";
import { projectConversation } from "./conversation-projection.js";
import { estimatePreparedRequestHeuristic } from "./token-estimation.js";
import { serializeForLlm } from "./serializer.js";

const origin: ModelOrigin = {
  protocol: "openai-responses",
  provider: "test",
  endpoint: "https://example.invalid/v1",
  model: "test-model",
};
const tool = (name: string): ModelToolDefinition => ({
  name,
  inputSchema: { type: "object" },
});
const original = tool("read");
const addition = tool("search");

function message(
  id: string,
  role: "user" | "assistant",
  records?: ModelRequestRecord[],
): MessageWithParts {
  const info = {
    id,
    agent: "main",
    time: { created: 1, completed: 2 },
    sessionId: "s",
  };
  return {
    info:
      role === "user"
        ? { ...info, role }
        : { ...info, role, finish: "stop", modelRequests: records },
    parts: [
      {
        id: id + "-text",
        messageId: id,
        sessionId: "s",
        orderIndex: 0,
        type: "text",
        text: id,
      },
    ],
  };
}

function run(
  history: MessageWithParts[],
  effort: string | undefined,
  tools: ModelToolDefinition[],
  modelOrigin = origin,
): NonNullable<ReturnType<typeof projectConversation>> {
  const ranges = new Map<string, { before: number; after: number }>();
  serializeForLlm({
    history,
    messageRanges: ranges,
    systemPrompt: "test",
    modelOrigin,
  });
  const settings: PreparedRequestSettings = {
    maxTokens: 32,
    model: origin.model,
    reasoning: {
      intent: {
        enabled: true,
        effort: effort ?? "medium",
        explicit: { enabled: true, effort: effort !== undefined },
      },
      mode: effort === undefined ? "service-default" : "effort",
      wire: "openai",
      capabilitySource: "test",
      ...(effort === undefined ? {} : { effort }),
    },
    conversationCapabilities: { effort: true, tools: true },
  };
  const projected = projectConversation({
    entryId: "entry",
    origin: modelOrigin,
    settings,
    history,
    ranges,
    tools,
  });
  if (!projected) throw new Error("Expected an enabled projection");
  return projected;
}

function response(
  id: string,
  change?: ConversationChange,
  success = true,
): MessageWithParts {
  return message(id, "assistant", [
    {
      purpose: "agent-step",
      step: 1,
      messageId: id,
      runId: "run-" + id,
      requestId: "request-" + id,
      attempt: 1,
      startedAt: 1,
      endedAt: 2,
      outcome: success ? "success" : "error",
      ...(change && success ? { conversationChange: change } : {}),
    },
  ]);
}

describe("persistent conversation configuration", () => {
  const first = message("first", "user");
  const baseline = run([first], "low", [original]);
  const oldHistory = [first, response("a1", baseline.change)];
  const nextHistory = [...oldHistory, message("second", "user")];
  it("freezes both changes at the same user boundary and replays once after reopening", () => {
    const changed = run(nextHistory, "medium", [original, addition]);
    expect(changed.projection).toEqual({
      baseEffort: "low",
      baseTools: [original],
      updates: [{ beforeMessage: 3, effort: "medium", tools: [addition] }],
    });
    const reopened = structuredClone([
      ...nextHistory,
      response("a2", changed.change),
      message("third", "user"),
    ]);
    const stayed = run(reopened, "medium", [original, addition]);
    expect(stayed.change).toEqual({ kind: "reuse" });
    expect(stayed.projection).toEqual(changed.projection);
    expect(run(oldHistory, "low", [original]).projection).toEqual(
      baseline.projection,
    );
  });
  it("never moves an effort change ahead of a user whose successful response had no serializable output", () => {
    const silent = { ...response("silent", baseline.change), parts: [] };
    expect(run([first, silent], "medium", [original]).change.kind).toBe(
      "baseline",
    );
    expect(
      run([first, silent, message("next", "user")], "medium", [original])
        .change,
    ).toMatchObject({
      kind: "update",
      messageId: "next",
      position: "before",
    });
  });
  it("keeps unsuccessful attempts out of history and does not advance before success", () => {
    const firstTry = run(nextHistory, "medium", [original, addition]);
    const failure = response("failed", firstTry.change, false);
    const retried = run(
      [...nextHistory, failure, message("retry", "user")],
      "medium",
      [original, addition],
    );
    expect(retried.projection.updates).toEqual([
      { beforeMessage: 5, effort: "medium", tools: [addition] },
    ]);
    const resumed = [
      ...nextHistory,
      failure,
      message("retry", "user"),
      response("success", retried.change),
      message("follow", "user"),
    ];
    expect(run(resumed, "medium", [original, addition]).projection).toEqual(
      retried.projection,
    );
  });
  it.each([
    ["removal", []],
    ["changed schema", [{ ...original, inputSchema: { type: "number" } }]],
    ["duplicate", [original, original]],
  ])("rebuilds top-level definitions after %s", (_label, tools) => {
    const current = run(nextHistory, "medium", tools);
    expect(current.projection).toEqual({
      baseEffort: "medium",
      baseTools: tools,
      updates: [],
    });
    expect(current.change.kind).toBe("baseline");
  });
  it("appends interleaved new names while restoring the original registry order", () => {
    const tail = tool("write");
    const extra = tool("open");
    const before = run([first], "low", [original, tail]);
    const second = [
      first,
      response("a1", before.change),
      message("second", "user"),
    ];
    const inserted = [extra, original, addition, tail];
    const added = run(second, "low", inserted);
    expect(added.projection).toEqual({
      baseTools: [original, tail],
      baseEffort: "low",
      updates: [{ beforeMessage: 3, tools: [extra, addition] }],
    });
    const third = [
      ...second,
      response("a2", added.change),
      message("third", "user"),
    ];
    expect(run(third, "low", inserted)).toEqual({
      change: { kind: "reuse" },
      projection: added.projection,
    });
    expect(
      run(third, "low", [original, extra, addition, tail]).change.kind,
    ).toBe("baseline");
    const removed = run(third, "low", [extra, original, tail]);
    expect(removed.change).toMatchObject({
      kind: "baseline",
      removedToolNames: [addition.name],
    });
    const later = [
      ...third,
      response("a3", removed.change),
      message("fourth", "user"),
    ];
    expect(run(later, "low", inserted).projection).toEqual({
      baseTools: inserted,
      baseEffort: "low",
      updates: [],
    });
    expect(run(third, "low", inserted).projection).toEqual(added.projection);
  });
  it("rebuilds after compaction removes a declaration or leaves the first nonempty tool set", () => {
    const changed = run(nextHistory, "medium", [original, addition]);
    const originalSummary = message("summary", "assistant");
    const summary = {
      ...originalSummary,
      parts: originalSummary.parts.map((part) => ({
        ...part,
        metadata: { kind: "context-summary" },
      })),
    };
    const history = [
      summary,
      ...oldHistory,
      response("a2", changed.change),
      message("next", "user"),
    ];
    expect(run(history, "medium", [original, addition]).change.kind).toBe(
      "baseline",
    );
    const empty = run([first], "low", []);
    expect(
      run(
        [first, response("empty", empty.change), message("next", "user")],
        "low",
        [original],
      ).change.kind,
    ).toBe("baseline");
  });
  it("starts a new baseline when the configured server path changes", () => {
    const changed = run(nextHistory, "medium", [original], {
      ...origin,
      endpoint: "https://example.invalid",
    });
    expect(changed.change.kind).toBe("baseline");
    expect(changed.projection.updates).toEqual([]);
  });

  it("keeps a cold boundary for unsupported and legacy routes and an unset effort", () => {
    expect(
      projectConversation({
        entryId: "entry",
        history: nextHistory,
        ranges: new Map(),
      }),
    ).toBeUndefined();
    expect(run(nextHistory, undefined, [original]).change.kind).toBe(
      "baseline",
    );
    expect(
      run(
        [...nextHistory, response("legacy"), message("next", "user")],
        "medium",
        [original],
      ).change.kind,
    ).toBe("baseline");
  });
});

it("counts each active tool definition once across the Responses baseline and updates", () => {
  let payload = "";
  estimatePreparedRequestHeuristic(
    {
      messages: [],
      tools: [original, addition],
      settings: {
        model: origin.model,
        maxTokens: 32,
        conversationProjection: {
          baseTools: [original],
          updates: [{ beforeMessage: 0, tools: [addition], effort: "medium" }],
        },
      },
    },
    {
      estimateTokens: (text) => {
        payload = text;
        return text.length;
      },
    },
  );
  expect(payload.match(/"name":"read"/g)).toHaveLength(1);
  expect(payload.match(/"name":"search"/g)).toHaveLength(1);
  expect(payload).toContain('"effort":"medium"');
});

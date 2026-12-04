// Opt-in live acceptance. Run from the checkout that contains the adapters under test.
// See the multimodal implementation report for arguments and the fixture contract.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createLLMClientFromConfig,
  streamResponse,
  type InterfaceProviderKind,
  type ModelMediaPart,
  type ModelMessage,
  type ModelToolDefinition,
  type StreamingResponse,
} from "../../packages/ohbaby-llm/src/index.js";

type Kind = "image" | "audio" | "video";
const [protocol, model, dir, kinds, modes] = process.argv.slice(2);
if (
  !["openai-compatible", "openai-responses", "anthropic"].includes(protocol) ||
  !model ||
  !dir ||
  !kinds ||
  !modes
)
  throw new Error(
    "Expected: protocol model fixtures image,audio,video user,tool,cache",
  );
const provider = process.env.MEDIA_PROVIDER!;
const baseUrl = process.env.MEDIA_BASE_URL!;
if (!provider || !baseUrl)
  throw new Error("Set MEDIA_PROVIDER, MEDIA_BASE_URL and MEDIA_KEY_ENV");
const apiKey = process.env[process.env.MEDIA_KEY_ENV!] ?? "";
if (!apiKey) throw new Error("Missing credential for this route");

// Hash the SDK's final request fields in memory. Never log headers or media bytes.
type Prefix = {
  staticDigest: string;
  history: string[];
  historyWithoutBreakpoints: string[];
};
let sent: Prefix | undefined;
const fetchOriginal = globalThis.fetch;
const hash = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value) ?? "null")
    .digest("hex");
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.method === "POST") {
    const body = (await request.clone().json()) as Record<string, unknown>;
    const history = body.messages ?? body.input;
    if (Array.isArray(history)) {
      sent = {
        staticDigest: hash([
          body.model,
          body.system,
          body.instructions,
          body.tools,
          body.prompt_cache_key,
        ]),
        history: history.map(hash),
        // Some protocols move an explicit cache breakpoint to the newest eligible block.
        historyWithoutBreakpoints: history.map((item) =>
          hash(
            JSON.stringify(item, (key, value) =>
              key === "cache_control" ? undefined : value,
            ),
          ),
        ),
      };
    }
  }
  return fetchOriginal(request);
};
const client = createLLMClientFromConfig({
  provider,
  apiKey,
  baseUrl,
  model,
  promptCache: "auto",
  interfaceProvider: protocol as InterfaceProviderKind,
  maxTokens: Number(process.env.MEDIA_MAX_TOKENS ?? 1200),
});
const expected = JSON.parse(
  readFileSync(join(dir, "expected.json"), "utf8"),
) as Record<Kind, string>;
const prompts: Record<Kind, string> = {
  image: "Read the digits in the picture. Return digits only.",
  audio:
    "Transcribe every spoken digit in the recording, in order. Return digits only.",
  video:
    "Read the digits in BOTH title cards of the silent video, in order. Return both numbers.",
};
function part(kind: Kind, imageFile = "card0.png"): ModelMediaPart {
  const file = {
    image: imageFile,
    audio: "fixture.wav",
    video: "fixture.mp4",
  }[kind];
  const data = readFileSync(join(dir, file)).toString("base64");
  if (kind === "image")
    return {
      type: "image_url",
      image_url: { url: "data:image/png;base64," + data },
    };
  if (kind === "video")
    return {
      type: "video_url",
      video_url: { url: "data:video/mp4;base64," + data },
    };
  return { type: "input_audio", input_audio: { data, format: "wav" } };
}
const tool: ModelToolDefinition = {
  name: "fetch_sample",
  description: "Return the requested media sample.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
async function turn(
  messages: ModelMessage[],
  sessionId: string,
  tools?: ModelToolDefinition[],
) {
  sent = undefined;
  let final: StreamingResponse | undefined;
  for await (const frame of streamResponse(client, messages, {
    sessionId,
    contextScopeId: sessionId,
    purpose: "agent-step",
    tools,
    signal: AbortSignal.timeout(90000),
    retry: { maxRetriesPerStep: 0 },
  })) {
    if (frame.isComplete) final = frame;
  }
  if (!final || final.streamStopReason !== "provider_finished")
    throw new Error("No completed provider stream");
  return { final, wire: sent as Prefix | undefined };
}
function usage(final: StreamingResponse) {
  const u = final.tokenUsage;
  return {
    input: u?.inputTokens ?? null,
    cacheRead: u?.inputBreakdown?.observed.cacheRead
      ? u.inputBreakdown.cacheRead
      : null,
  };
}
const sys =
  "Read the actual supplied media. If unavailable reply NO_MEDIA. Do not invent digits.";
async function run(kind: Kind, mode: string) {
  const media = part(kind);
  const id = randomUUID();
  const messages: ModelMessage[] = [{ role: "system", content: sys }];
  let toolId: string | undefined;
  let tools: ModelToolDefinition[] | undefined;
  const want =
    expected[kind] ?? (kind === "image" ? expected.video.split(" ")[0] : "");
  if (mode === "pair") {
    const pairTool: ModelToolDefinition = {
      ...tool,
      inputSchema: {
        type: "object",
        properties: { slot: { type: "string", enum: ["left", "right"] } },
        required: ["slot"],
        additionalProperties: false,
      },
    };
    messages.push({
      role: "user",
      content:
        "In the same turn make two fetch_sample calls, one for slot left and one for slot right. Read both images and reply left digits then right digits.",
    });
    const { final } = await turn(messages, id, [pairTool]);
    const calls = (final.messageSnapshot.toolCalls ?? []).map((c) => ({
      callId: c.callId!,
      name: c.name!,
      argumentsJson: c.argumentsJson,
    }));
    const slots = calls.map((c) => String(JSON.parse(c.argumentsJson).slot));
    if (
      calls.length !== 2 ||
      new Set(slots).size !== 2 ||
      !slots.includes("left") ||
      !slots.includes("right") ||
      calls.some((c) => !c.callId || c.name !== tool.name)
    ) {
      throw new Error("Model did not issue two named tool calls in one turn");
    }
    messages.push({
      role: "assistant",
      content: final.messageSnapshot.content,
      modelState: final.modelState,
      toolCalls: calls,
    });
    for (const [index, call] of calls.entries()) {
      const slot = slots[index];
      messages.push({
        role: "tool",
        callId: call.callId,
        content: [
          { type: "text", text: "Source: " + slot },
          part("image", slot === "left" ? "card0.png" : "card1.png"),
        ],
      });
    }
    const followup = await turn(messages, id, [pairTool]);
    const answer = followup.final.messageSnapshot.content ?? "";
    return {
      provider,
      model,
      protocol,
      kind,
      mode,
      expected: expected.video,
      answer: answer.slice(0, 120),
      correct:
        followup.final.finishReason === "stop" &&
        answer.match(/\b[0-9]{4}\b/g)?.join(" ") === expected.video,
      ...usage(followup.final),
    };
  }
  if (mode === "tool") {
    tools = [tool];
    messages.push({
      role: "user",
      content: "Call fetch_sample exactly once, then " + prompts[kind],
    });
    const { final } = await turn(messages, id, tools);
    const calls = final.messageSnapshot.toolCalls ?? [];
    if (calls.length !== 1 || calls[0].name !== tool.name || !calls[0].callId)
      throw new Error("Did not receive a matching tool call");
    toolId = calls[0].callId;
    messages.push(
      {
        role: "assistant",
        content: final.messageSnapshot.content,
        modelState: final.modelState,
        toolCalls: [
          {
            callId: toolId,
            name: tool.name,
            argumentsJson: calls[0].argumentsJson,
          },
        ],
      },
      {
        role: "tool",
        callId: toolId,
        content: [{ type: "text", text: "Requested sample follows." }, media],
      },
    );
  } else {
    if (mode === "cache") {
      // The prefix is deliberately above common minimum cache lengths, with a unique first line per run.
      messages[0] = {
        role: "system",
        content: [
          id,
          sys,
          ...Array.from(
            { length: 125 },
            (_, i) =>
              `Reference section ${i}. This is a neutral reference entry for a repeated conversation prefix.`,
          ),
        ].join("\n"),
      };
    } else if (mode !== "user") throw new Error("Unknown mode");
    messages.push({
      role: "user",
      content: [{ type: "text", text: prompts[kind] }, media],
    });
  }
  const first = await turn(messages, id, tools);
  const answer = (first.final.messageSnapshot.content ?? "").trim();
  const row = {
    provider,
    model,
    protocol,
    kind,
    mode,
    toolId,
    expected: want,
    answer: answer.slice(0, 120),
    correct:
      first.final.finishReason === "stop" &&
      (kind === "video"
        ? answer.match(/\b[0-9]{4}\b/g)?.join(" ") === want
        : answer.replace(/[^0-9]/g, "") === want.replace(/\s+/g, "")),
    finish: first.final.finishReason,
    ...usage(first.final),
  };
  if (mode !== "cache") return row;
  messages.push(
    { role: "assistant", content: answer, modelState: first.final.modelState },
    { role: "user", content: "Reply with just OK." },
  );
  const second = await turn(messages, id, tools);
  const a = first.wire,
    b = second.wire;
  const prefix =
    a && b
      ? a.staticDigest === b.staticDigest &&
        a.history.length < b.history.length &&
        a.history.every((digest, i) => b.history[i] === digest)
      : null;
  return {
    ...row,
    followup: second.final.messageSnapshot.content,
    prefix,
    prefixWithoutCacheMarkers:
      a && b
        ? a.staticDigest === b.staticDigest &&
          a.history.length < b.history.length &&
          a.historyWithoutBreakpoints.every(
            (digest, i) => b.historyWithoutBreakpoints[i] === digest,
          )
        : null,
    warm: usage(second.final),
  };
}
for (const kind of kinds.split(",") as Kind[])
  for (const mode of modes.split(",")) {
    try {
      console.log(JSON.stringify(await run(kind, mode)));
    } catch (error) {
      const e = error as Error & {
        status?: number;
        cause?: { status?: number };
      };
      const message = e.message.replace(
        /(?:data:[^ ]+|[\w+/-]{36,}={0,2})/g,
        "[omitted]",
      );
      console.log(
        JSON.stringify({
          provider,
          model,
          protocol,
          kind,
          mode,
          error: message.slice(0, 220),
          status: e.status ?? e.cause?.status,
        }),
      );
    }
  }

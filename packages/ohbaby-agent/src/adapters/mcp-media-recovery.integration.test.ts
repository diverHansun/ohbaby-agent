import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadRequestError } from "openai";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { modelProfileRouteKey } from "ohbaby-llm";
import type { InterfaceProviderStreamEvent, ModelMessage } from "ohbaby-llm";
import type { UiPromptImage } from "ohbaby-sdk";
import * as contextModule from "../core/context/index.js";
import { McpManager, type McpClientLike } from "../mcp/index.js";
import { createBus } from "../bus/index.js";
import {
  createInMemoryMessageStore,
  createMessageManager,
} from "../core/message/index.js";
import { createInProcessUiBackendClient } from "./ui-inprocess.js";

const sessionId = "media-recovery";
const model = "gpt-6.1-terra";
const audio = Buffer.from("fixture wav");
const video = Buffer.from("fixture mp4");
let image: Buffer;
let root: string;
let workdir: string;
let home: string;
let client: ReturnType<typeof createInProcessUiBackendClient> | undefined;
const firstRunId = "media-run-1";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ohbaby-media-recovery-"));
  workdir = join(root, "work");
  home = join(root, "home");
  await Promise.all([
    mkdir(workdir),
    mkdir(join(home, "mcp"), { recursive: true }),
  ]);
  vi.stubEnv("OHBABY_HOME", home);
  image = await sharp({
    create: { width: 16, height: 16, channels: 3, background: "blue" },
  })
    .png()
    .toBuffer();
});

afterEach(async () => {
  await client?.dispose();
  client = undefined;
  await McpManager.disposeAll();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

type Reply = (
  messages: readonly ModelMessage[],
  baseUrl: string,
) => InterfaceProviderStreamEvent | undefined | Promise<undefined>;

function observePreparations(): ReturnType<
  typeof vi.fn<contextModule.ContextManager["prepareStep"]>
> {
  const prepare = vi.fn<contextModule.ContextManager["prepareStep"]>();
  const create = contextModule.createContextManager;
  vi.spyOn(contextModule, "createContextManager").mockImplementation(
    (options) => {
      const context = create(options);
      prepare.mockImplementation((input) => context.prepareStep(input));
      return { ...context, prepareStep: prepare };
    },
  );
  return prepare;
}

async function fixture(
  reply: Reply,
  official = false,
): Promise<{
  backend: NonNullable<typeof client>;
  callTool: McpClientLike["callTool"];
  messageManager: ReturnType<typeof createMessageManager>;
  requests: (readonly ModelMessage[])[];
  active: string;
}> {
  const bus = createBus();
  const messageManager = createMessageManager({
    bus,
    store: createInMemoryMessageStore(),
  });
  const active = official
    ? "https://api.openai.com/v1"
    : "https://gateway.invalid/v1";
  const capable = "https://media-capable.invalid/v1";
  const models = [active, capable].map((baseUrl, index) => ({
    id: index === 0 ? "active" : "capable",
    provider: "fixture",
    model,
    baseUrl,
    interfaceProvider: "openai-responses",
    contextWindowTokens: 100_000,
    maxOutputTokens: 8192,
    reasoningCapabilities: {
      mode: "none",
      wire: "none",
      supportsDisabled: true,
    },
    ...(index === 0
      ? {}
      : {
          detectedRouteKey: modelProfileRouteKey(
            { model, baseUrl, interfaceProvider: "openai-responses" },
            "fixture",
          ),
          mediaCapabilities: {
            image: "supported",
            audio: "supported",
            video: "supported",
          },
        }),
  }));
  await writeFile(
    join(home, "model.json"),
    JSON.stringify({ schemaVersion: 2, activeProfileId: "active", models }),
  );

  const config: McpClientLike["config"] = {
    type: "stdio",
    command: "unused",
    args: [],
    enabled: true,
    timeout: 5000,
    trust: true,
  };
  const tool = {
    name: "capture",
    description: "Capture media",
    inputSchema: { type: "object" },
  };
  const callTool = vi.fn<McpClientLike["callTool"]>().mockResolvedValue({
    content: [
      { type: "image", mimeType: "image/png", data: image.toString("base64") },
      { type: "audio", mimeType: "audio/wav", data: audio.toString("base64") },
      {
        type: "resource",
        resource: {
          uri: "media://video",
          mimeType: "video/mp4",
          blob: video.toString("base64"),
        },
      },
    ],
  });
  McpManager.getInstance(workdir, {
    createClient: (name): McpClientLike => ({
      name,
      config,
      callTool,
      connect: (): Promise<void> => Promise.resolve(),
      disconnect: (): Promise<void> => Promise.resolve(),
      getStatus: (): ReturnType<McpClientLike["getStatus"]> => ({
        status: "connected",
        toolCount: 1,
      }),
      listTools: (): ReturnType<McpClientLike["listTools"]> =>
        Promise.resolve([tool]),
    }),
  });
  await writeFile(
    join(home, "mcp", "settings.json"),
    JSON.stringify({ mcpServers: { local: config } }),
  );
  const requests: (readonly ModelMessage[])[] = [];
  let runNumber = 0;
  const backend = createInProcessUiBackendClient({
    bus,
    workdir,
    projectDirectory: workdir,
    messageManager,
    createRunId: () => `media-run-${String(++runNumber)}`,
    startupPermission: { level: "full-access" },
    createLLMClient: (config) =>
      Promise.resolve({
        config,
        provider: {
          id: config.provider,
          kind: config.interfaceProvider,
          client: {},
          isAbortError: () => false,
          async streamResponse(
            request,
          ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
            let response: InterfaceProviderStreamEvent | undefined;
            if (request.purpose === "agent-step") {
              requests.push(request.messages);
              const capture = request.tools?.find(({ name }) =>
                name.endsWith("_capture"),
              );
              response =
                requests.length <= 2 &&
                request.messages.some(
                  (message) =>
                    message.role === "user" &&
                    JSON.stringify(message.content).includes("Capture files"),
                )
                  ? {
                      finishReason: "tool_calls",
                      toolCallDeltas: [
                        requests.length === 1
                          ? {
                              index: 0,
                              id: "select-1",
                              name: "select_tools",
                              argumentsDelta: JSON.stringify({
                                tools: ["mcp_s5_local_t7_capture"],
                              }),
                            }
                          : {
                              index: 0,
                              id: "capture-1",
                              name: capture?.name ?? "missing_capture",
                              argumentsDelta: "{}",
                            },
                      ],
                    }
                  : await reply(request.messages, config.baseUrl);
            }
            return Promise.resolve(
              (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
                yield await Promise.resolve(
                  response ?? {
                    textDelta:
                      request.purpose === "session-title"
                        ? "Media fixture"
                        : "7",
                    finishReason: "stop",
                  },
                );
              })(),
            );
          },
        },
      }),
  });
  client = backend;
  return { backend, callTool, messageManager, requests, active };
}

const upload = (): UiPromptImage[] => [
  { name: "upload.png", mimeType: "image/png", data: image.toString("base64") },
];
type ContentBlock = Exclude<
  ModelMessage["content"],
  string | null | undefined
>[number];

function blocks(messages: readonly ModelMessage[]): ContentBlock[] {
  return messages.flatMap<ContentBlock>(({ content }) =>
    typeof content === "object" && content !== null ? content : [],
  );
}

function has(messages: readonly ModelMessage[], type: string): boolean {
  return blocks(messages).some((block) => block.type === type);
}

function badRequest(error: {
  code: string;
  param?: string;
  message?: string;
}): BadRequestError {
  return new BadRequestError(400, error, undefined, new Headers());
}

const audioFailure = badRequest({ code: "audio_input_unavailable" });
const videoFailure = badRequest({
  code: "invalid_value",
  param: "input[3].content[1].type",
  message:
    "Invalid value: 'input_video'. Supported values are: 'input_text', 'input_image'.",
});

it("recovers WAV then MP4 without replaying the tool or poisoning a subsequent submit on the same route", async () => {
  const { backend, callTool, requests, active } = await fixture(
    (messages, endpoint) => {
      if (endpoint === active && has(messages, "input_audio"))
        throw audioFailure;
      if (endpoint === active && has(messages, "video_url")) throw videoFailure;
      return undefined;
    },
  );
  expect(
    (await backend.submitPromptAndWait("Capture files", { sessionId })).prompt
      .status,
  ).toBe("succeeded");
  expect(callTool).toHaveBeenCalledTimes(1);
  expect(
    requests.map((messages) =>
      ["image_url", "input_audio", "video_url"].filter((type) =>
        has(messages, type),
      ),
    ),
  ).toEqual([
    [],
    [],
    ["image_url", "input_audio", "video_url"],
    ["image_url", "video_url"],
    ["image_url"],
  ]);
  expect(
    (await backend.submitPromptAndWait("2+5", { sessionId })).prompt.status,
  ).toBe("succeeded");
  expect(requests).toHaveLength(6);
  expect(has(requests[5], "input_audio")).toBe(false);
  expect(has(requests[5], "video_url")).toBe(false);
  expect(JSON.stringify(requests[5])).toContain("does not support audio input");
  expect(JSON.stringify(requests[5])).toContain("does not support video input");
  expect(
    (
      await backend.submitPromptAndWait("2+5", {
        sessionId,
        modelEntryId: "capable",
      })
    ).prompt.status,
  ).toBe("succeeded");
  expect(has(requests[6], "input_audio")).toBe(true);
  expect(has(requests[6], "video_url")).toBe(true);
  expect(JSON.stringify(requests[6])).not.toContain("Saved media omitted");
  expect(callTool).toHaveBeenCalledTimes(1);
});

it("keeps the fresh explicit upload, reports rejection once and allows a text follow-up", async () => {
  const prepare = observePreparations();
  const { backend, requests } = await fixture((messages) => {
    if (has(messages, "image_url"))
      throw badRequest({ code: "image_input_unavailable" });
    return undefined;
  });
  expect(
    (
      await backend.submitPromptAndWait("Use this image", {
        sessionId,
        images: upload(),
      })
    ).prompt,
  ).toMatchObject({
    status: "failed",
    error: { message: "This model or endpoint does not support image input." },
  });
  expect(requests).toHaveLength(1);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(has(requests[0], "image_url")).toBe(true);
  expect(
    (await backend.submitPromptAndWait("2+5", { sessionId })).prompt.status,
  ).toBe("succeeded");
  expect(requests).toHaveLength(2);
  expect(has(requests[1], "image_url")).toBe(false);
  expect(JSON.stringify(requests[1])).toContain("does not support image input");
});

it("does not retry or record a tool-media rejection after the run is aborted", async () => {
  const prepare = observePreparations();
  const { backend, requests, callTool } = await fixture(async (messages) => {
    if (has(messages, "input_audio") && requests.length === 3) {
      await backend.abortRun(firstRunId);
      throw audioFailure;
    }
    return undefined;
  });
  expect(
    (await backend.submitPromptAndWait("Capture files", { sessionId })).prompt
      .status,
  ).toBe("interrupted");
  expect(requests).toHaveLength(3);
  expect(prepare).toHaveBeenCalledTimes(3);
  expect(callTool).toHaveBeenCalledTimes(1);
  expect(
    (await backend.submitPromptAndWait("2+5", { sessionId })).prompt.status,
  ).toBe("succeeded");
  expect(has(requests[3], "input_audio")).toBe(true);
});

it("surfaces an upstream rejection on an explicitly supported route without retrying or filtering later media", async () => {
  const prepare = observePreparations();
  const { backend, requests } = await fixture((messages) => {
    if (has(messages, "input_audio") && requests.length === 3)
      throw audioFailure;
    return undefined;
  });
  const route = { sessionId, modelEntryId: "capable" };
  expect(
    (await backend.submitPromptAndWait("Capture files", route)).prompt,
  ).toMatchObject({
    status: "failed",
    error: { message: "This model or endpoint does not support audio input." },
  });
  expect(requests).toHaveLength(3);
  expect(prepare).toHaveBeenCalledTimes(3);
  expect((await backend.submitPromptAndWait("2+5", route)).prompt.status).toBe(
    "succeeded",
  );
  expect(has(requests[3], "input_audio")).toBe(true);
});

it("does not replay or learn a rejection for a generic 400 when the request contains media", async () => {
  const reply = vi.fn<Reply>().mockImplementationOnce(() => {
    throw badRequest({ code: "invalid_value", param: "tools[0].parameters" });
  });
  const { backend, requests } = await fixture(reply);
  expect(
    (
      await backend.submitPromptAndWait("Use this image", {
        sessionId,
        images: upload(),
      })
    ).prompt,
  ).toMatchObject({
    status: "failed",
    error: {
      message: "The model rejected the request. Check the model configuration.",
    },
  });
  expect(requests).toHaveLength(1);
  expect(
    (await backend.submitPromptAndWait("2+5", { sessionId })).prompt.status,
  ).toBe("succeeded");
  expect(requests).toHaveLength(2);
  expect(has(requests[1], "image_url")).toBe(true);
});

it("saves all mixed MCP media, with omission notices only in the unsupported route's projection", async () => {
  const { backend, callTool, messageManager, requests } = await fixture(
    () => undefined,
    true,
  );
  expect(
    (await backend.submitPromptAndWait("Capture files", { sessionId })).prompt
      .status,
  ).toBe("succeeded");
  expect(requests).toHaveLength(3);
  const firstTool = requests[2].find(
    (message) => message.role === "tool" && message.callId === "capture-1",
  );
  expect(firstTool).toMatchObject({ callId: "capture-1" });
  expect(blocks(requests[2])).toContainEqual({
    type: "image_url",
    image_url: { url: `data:image/png;base64,${image.toString("base64")}` },
  });
  expect(has(requests[2], "input_audio")).toBe(false);
  expect(has(requests[2], "video_url")).toBe(false);
  expect(JSON.stringify(firstTool)).toContain("does not support audio input");
  expect(JSON.stringify(firstTool)).toContain("does not support video input");

  const stored = (await messageManager.listBySession(sessionId))
    .flatMap(({ parts }) => parts)
    .find((part) => part.type === "tool" && part.callId === "capture-1");
  if (stored?.type !== "tool" || stored.state.status !== "completed")
    throw new Error("Expected completed tool");
  const { output, media } = stored.state;
  expect(output).toContain("[Media: ");
  expect(output).not.toMatch(/omitted|not sent/u);
  expect(media?.map(({ mimeType }) => mimeType)).toEqual([
    "image/png",
    "audio/wav",
    "video/mp4",
  ]);
  expect(
    await Promise.all((media ?? []).map(({ path }) => readFile(path))),
  ).toEqual([image, audio, video]);

  expect(
    (
      await backend.submitPromptAndWait("Replay the files", {
        sessionId,
        modelEntryId: "capable",
      })
    ).prompt.status,
  ).toBe("succeeded");
  expect(requests).toHaveLength(4);
  expect(blocks(requests[3])).toEqual(
    expect.arrayContaining([
      {
        type: "image_url",
        image_url: { url: `data:image/png;base64,${image.toString("base64")}` },
      },
      {
        type: "input_audio",
        input_audio: { format: "wav", data: audio.toString("base64") },
      },
      {
        type: "video_url",
        video_url: { url: `data:video/mp4;base64,${video.toString("base64")}` },
      },
    ]),
  );
  const replayedTool = requests[3].find(
    (message) => message.role === "tool" && message.callId === "capture-1",
  );
  expect(replayedTool).toBeDefined();
  expect(JSON.stringify(replayedTool)).not.toMatch(/omitted|not sent/u);
  expect(callTool).toHaveBeenCalledTimes(1);
});

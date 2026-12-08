import { APIError as AnthropicAPIError } from "@anthropic-ai/sdk/error";
import { APIConnectionError, APIError, APIUserAbortError } from "openai";
import { describe, expect, it } from "vitest";
import { rejectedMediaKind } from "../index.js";
import { providerErrorDetail } from "./index.js";
import { ProviderStreamIdleTimeoutError } from "./idle-watchdog.js";
import {
  ProviderRetryExhaustedError,
  ProviderStreamInterruptedError,
} from "./retry.js";

const incompatibleTools = {
  status: 400,
  error: {
    type: "invalid_request_error",
    param: "reasoning_effort",
    message:
      "Function tools with reasoning_effort are not supported with this model in /v1/chat/completions.",
  },
};

describe("providerErrorDetail", () => {
  it.each([
    [400, { code: "audio_input_unavailable" }, "audio"],
    [400, { code: "image_input_unavailable" }, "image"],
    [422, { message: "This model does not support image input." }, "image"],
    [
      400,
      { message: "Unsupported content block type: 'input_audio'." },
      "audio",
    ],
    [400, { message: "This model does not support input_audio." }, "audio"],
    [400, { message: "This model does not support vision." }, "image"],
    [
      400,
      {
        message:
          "Invalid content type. image_url is only supported by certain models.",
      },
      "image",
    ],
    [400, { message: "Invalid content part type: image_url" }, "image"],
    [
      422,
      {
        message:
          "Input tag 'input_audio' found using 'type' does not match any of the expected tags",
      },
      "audio",
    ],
    [
      422,
      {
        message:
          "Input tag 'video' found using 'type' does not match any of the expected tags",
      },
      "video",
    ],
    [
      400,
      {
        code: "invalid_value",
        param: "input[3].content[1].type",
        message:
          "Invalid value: 'input_video'. Supported values are: 'input_text', 'input_image'.",
      },
      "video",
    ],
    [
      422,
      { message: "This endpoint does not support video content blocks." },
      "video",
    ],
    [422, { message: "Unsupported content type: 'video'." }, "video"],
  ] as const)(
    "classifies only the rejected modality on HTTP %i (%j)",
    (status, error, kind) => {
      const failure = { status, error };
      expect(providerErrorDetail(failure)).toMatchObject({
        kind: `${kind}_input_unsupported`,
        message: `This model or endpoint does not support ${kind} input.`,
        retryable: false,
      });
      expect(rejectedMediaKind(failure)).toBe(kind);
      expect(providerErrorDetail(failure)).not.toHaveProperty("param");
    },
  );

  it.each([
    {
      code: "invalid_value",
      param: "tools[0].parameters",
      message: "Invalid value for tool schema",
    },
    {
      code: "invalid_value",
      param: "tools[0].name",
      message: "Invalid value: 'input_video'.",
    },
    {
      code: "invalid_value",
      param: "input[0].content[0].type",
      message:
        "Invalid value: 'nonsense'. Supported values are: 'input_image', 'input_video'.",
    },
    {
      code: "invalid_value",
      param: "messages[0].content[0].image_url.url",
      message: "Invalid image URL.",
    },
    {
      code: "invalid_value",
      param: "messages[0].content[0].video_url.url",
      message: "Invalid video URL.",
    },
    {
      code: "invalid_value",
      param: "tools[0].function.parameters.properties.video_url",
    },
    { message: "Invalid schema for tool 'input_video'." },
    {
      message:
        "Invalid schema for tool 'record': Invalid value: 'input_video'.",
    },
    { message: "Unsupported image format. Use JPEG or PNG." },
    {
      message: "unsupported image: could not process image url https://x/y.png",
    },
    { message: "Invalid URL: audio is not available" },
    {
      code: "invalid_value",
      param: "messages[0].content[1].video_url",
      message: "Invalid URL format",
    },
    { message: "This model does not support audio input at this sample rate." },
  ])("leaves generic request failures alone (%j)", (error) => {
    const failure = { status: 400, error };
    expect(providerErrorDetail(failure)?.kind).toBe("invalid_request");
    expect(rejectedMediaKind(failure)).toBeUndefined();
  });

  it("preserves the underlying reason after retry exhaustion and stream interruption", () => {
    expect(providerErrorDetail).toBeTypeOf("function");
    for (const [cause, kind, statusCode] of [
      [{ status: 429 }, "rate_limit", 429],
      [{ status: 401, code: "invalid_api_key" }, "invalid_api_key", 401],
      [{ status: 429, error: { code: "insufficient_quota" } }, "billing", 429],
      [incompatibleTools, "tools_reasoning_chat_unsupported", 400],
    ] as const) {
      const detail = providerErrorDetail(
        new ProviderRetryExhaustedError(cause, 5),
      );
      expect(detail).toMatchObject({ kind, statusCode, retryable: true });
      expect(detail?.message).toBe(providerErrorDetail(cause)?.message);
      expect(detail?.message).not.toMatch(/HTTP|\d/u);
    }
    const interrupted = providerErrorDetail(
      new ProviderStreamInterruptedError({ status: 429 }),
    );
    expect(interrupted).toMatchObject({
      kind: "stream_interrupted",
      statusCode: 429,
      retryable: true,
    });
    expect(interrupted?.message).toContain("The response was interrupted.");
    expect(interrupted?.message).toContain(
      providerErrorDetail({ status: 429 })?.message,
    );
    expect(
      providerErrorDetail(new ProviderStreamInterruptedError({ status: 401 })),
    ).toMatchObject({ kind: "stream_interrupted", retryable: false });
  });

  it("recognizes actionable request failures without copying provider text", () => {
    expect(providerErrorDetail(incompatibleTools)).toMatchObject({
      kind: "tools_reasoning_chat_unsupported",
      upstreamType: "invalid_request_error",
      retryable: false,
    });
    expect(providerErrorDetail(incompatibleTools)?.message).toContain(
      "Responses",
    );
    expect(
      providerErrorDetail({
        status: 400,
        error: { message: "temperature is deprecated for this model" },
      }),
    ).toMatchObject({ kind: "temperature_deprecated" });
    expect(providerErrorDetail({ status: 402 })).toMatchObject({
      kind: "billing",
    });
    expect(providerErrorDetail({ status: 403 })).toMatchObject({
      kind: "permission",
    });
    expect(
      providerErrorDetail({ status: 400, code: "context_length_exceeded" }),
    ).toMatchObject({ kind: "context_overflow", retryable: false });
  });

  it("keeps transport, timeout and availability causes with the existing retry semantics", () => {
    for (const [error, kind, retryable] of [
      [
        new APIConnectionError({
          cause: Object.assign(new Error("private proxy address"), {
            code: "ECONNREFUSED",
          }),
        }),
        "connection",
        true,
      ],
      [new ProviderStreamIdleTimeoutError(100, 100), "timeout", true],
      [{ status: 408 }, "timeout", true],
      [{ status: 408, cause: { code: "ECONNREFUSED" } }, "connection", true],
      [{ status: 408, cause: { code: "ETIMEDOUT" } }, "timeout", true],
      [{ status: 503 }, "unavailable", true],
      [{ code: "CERT_HAS_EXPIRED" }, "tls", false],
      [{ code: "OHBABY_PROXY_CONFIG" }, "proxy", false],
    ] as const) {
      expect(providerErrorDetail(error)).toMatchObject({ kind, retryable });
    }
  });

  it("bounds cause traversal and terminates cyclic graphs", () => {
    const cyclic: { status: number; cause?: unknown } = { status: 429 };
    cyclic.cause = cyclic;
    expect(providerErrorDetail(cyclic)).toMatchObject({ kind: "rate_limit" });
    let cause: unknown = { status: 401 };
    for (let depth = 0; depth < 15; depth++) cause = { cause };
    expect(providerErrorDetail(cause)).toMatchObject({
      kind: "authentication",
    });
    expect(providerErrorDetail({ cause })).toBeUndefined();
    const hostile = Object.defineProperty({}, "cause", {
      get() {
        throw new Error("private getter failure");
      },
    });
    expect(providerErrorDetail(hostile)).toBeUndefined();
  });

  it("keeps core diagnostics when request ID accessors throw and accepts only validated IDs", () => {
    const secret =
      "sk-private-value https://private.example/prompt Bearer secret";
    const requestId = "req_0123456789abcdef0123456789abcdef";
    for (const error of [
      new APIError(
        401,
        { message: secret },
        undefined,
        new Headers({ "x-request-id": requestId }),
      ),
      new AnthropicAPIError(
        401,
        { message: secret },
        undefined,
        new Headers({ "request-id": requestId }),
      ),
    ]) {
      for (const key of [
        "request_id",
        "requestId",
        "requestID",
        "_request_id",
      ]) {
        Object.defineProperty(error, key, {
          get() {
            throw new Error("hostile upstream ID accessor");
          },
        });
      }
      expect(providerErrorDetail(error)).toEqual({
        kind: "authentication",
        statusCode: 401,
        retryable: false,
        message: "Authentication failed. Check the model configuration.",
      });
    }
    expect(
      providerErrorDetail({
        status: 400,
        message: secret,
        code: secret,
        type: secret,
        request_id: requestId,
      }),
    ).toEqual({
      kind: "invalid_request",
      statusCode: 400,
      retryable: false,
      upstreamId: requestId,
      message: "The model rejected the request. Check the model configuration.",
    });
  });

  it("falls back safely when known provider fields cannot be inspected", () => {
    const secret = "private provider payload";
    const sdk = new APIError(401, { message: secret }, undefined, undefined);
    Object.defineProperty(sdk, "code", {
      get() {
        throw new Error(secret);
      },
    });
    for (const [error, kind, retryable] of [
      [sdk, "unknown", false],
      [
        Object.defineProperty({ status: 401, message: secret }, "code", {
          get() {
            throw new Error(secret);
          },
        }),
        "unknown",
        false,
      ],
      [new ProviderRetryExhaustedError(sdk, 5), "unknown", true],
      [new ProviderStreamInterruptedError(sdk), "stream_interrupted", false],
    ] as const) {
      const detail = providerErrorDetail(error);
      expect(detail).toMatchObject({ kind, retryable });
      expect(detail?.message).toBe(
        kind === "stream_interrupted"
          ? "The response was interrupted. You can try again."
          : "The response could not be completed. Please try again.",
      );
      expect(JSON.stringify(detail)).not.toContain(secret);
    }
  });

  it("leaves unrelated runtime errors and user aborts to their existing owners", () => {
    for (const error of [
      undefined,
      null,
      "private message",
      new Error("private message"),
      new APIUserAbortError(),
    ]) {
      expect(providerErrorDetail(error)).toBeUndefined();
    }
  });
});

it("retains bounded upstream diagnostics without provider prose or retry changes", () => {
  const detail = providerErrorDetail({
    status: 400,
    request_id: "req_123456789abcdef",
    error: {
      message: "Concurrent requests exceeded the limit for key sk-secret",
    },
  });
  expect(detail).toMatchObject({
    upstreamReason: "concurrency_limit",
    upstreamId: "req_123456789abcdef",
    retryable: false,
  });
  expect(JSON.stringify(detail)).not.toContain("sk-secret");
  expect(
    providerErrorDetail({
      status: 400,
      request_id: "Bearer secret",
      error: { message: "Missing reasoning_content in assistant tool call" },
    }),
  ).toMatchObject({ upstreamReason: "invalid_reasoning_content" });
  expect(
    providerErrorDetail({
      status: 400,
      request_id: "sk-secret",
      message: "private prompt",
    }),
  ).not.toHaveProperty("upstreamId");
});

it.each([
  [
    "tool_calls must be followed by messages for each tool_call_id",
    "invalid_tool_request",
  ],
  [
    "reasoning_content is required for this assistant message",
    "invalid_reasoning_content",
  ],
  [
    "reasoning_content must not be included when thinking is disabled",
    "invalid_reasoning_content",
  ],
  ["reasoning_content must be a string", "invalid_reasoning_content"],
  ["Concurrent tool calls are limited to 8 per message", undefined],
  [
    "tool_calls[0].function.arguments does not match schema",
    "invalid_tool_request",
  ],
  [
    "You exceeded the maximum number of concurrent requests",
    "concurrency_limit",
  ],
  ["Unknown upstream failure containing private input", undefined],
  ["x".repeat(4096) + " concurrent requests limit", undefined],
] as const)(
  "extracts only recognized upstream hints (case %#)",
  (message, reason) => {
    const error = new APIError(
      400,
      { message },
      undefined,
      new Headers({ "x-request-id": "req_0123456789abcdef" }),
    );
    const detail = providerErrorDetail(
      new ProviderStreamInterruptedError(error),
    );
    expect(detail).toMatchObject({
      kind: "stream_interrupted",
      statusCode: 400,
      retryable: false,
      upstreamId: "req_0123456789abcdef",
    });
    expect(detail?.upstreamReason).toBe(reason);
  },
);

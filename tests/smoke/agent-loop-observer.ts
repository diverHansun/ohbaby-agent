import {
  matchAssembly,
  fingerprint,
  argumentsFingerprint,
  opaqueFingerprints,
  type AssemblyRecord,
} from "./agent-loop-assembly.js";
/** Test-only observation at the production provider and HTTP boundaries. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { LLMClientInstance } from "ohbaby-llm";
import type {
  LifecycleEvent,
  LifecycleResult,
} from "../../packages/ohbaby-agent/src/core/lifecycle/index.js";

export type LoopMode =
  | "stage-a"
  | "e1"
  | "length"
  | "length-terminal"
  | "transport"
  | "cancel"
  | "tool-cancel"
  | "compaction";
export interface LoopRequest {
  sequence: number;
  purpose?: string;
  exhausted: boolean;
  scope?: string;
  nativeCount: number;
  nativeOutputObserved?: boolean;
  finishes: string[];
  outputCharacters: number;
  http: LoopWire[];
  failure?: ReturnType<typeof safeLoopError>;
  assembly?: ReturnType<typeof matchAssembly>;
}
export interface LoopWire {
  tools: string[];
  callPayloads: { callId: string; name: string; argumentsHash: string }[];
  resultPayloads: { callId: string; contentHash: string }[];
  opaque: string[];
  status?: number;
  roles: string[];
  calls: string[];
  results: string[];
  nativeTypes: string[];
  textHash: string;
  textCharacters: number;
  maxOutputTokens?: number;
  /** Text stays in memory only; serialize with publicWire. */
  text: string;
  assistantText: string;
}
export interface LoopAudit {
  mode: LoopMode;
  requests: LoopRequest[];
  prepared?: AssemblyRecord[];
  events: Record<string, unknown>[];
  results: Pick<
    LifecycleResult,
    "success" | "finishReason" | "terminalReason" | "usage"
  >[];
  injected: boolean;
  onCancel?: () => Promise<void>;
  pendingFault?: "transport" | "cancel";
  faults?: {
    kind: "transport" | "cancel";
    requestSequence: number;
    visibleCharacters: number;
  }[];
}
export const hash = (value: string): string =>
  createHash("sha256").update(value).digest("hex");
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const string = (value: unknown): string =>
  typeof value === "string" ? value : "";
const array = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

export function summarizeWire(body: unknown): LoopWire {
  const data = object(body);
  const rows = array(data.input ?? data.messages);
  const callPayloads: LoopWire["callPayloads"] = [];
  const resultPayloads: LoopWire["resultPayloads"] = [];
  const call = (id: unknown, name: unknown, args: unknown): void => {
    callPayloads.push({
      callId: string(id),
      name: string(name),
      argumentsHash: argumentsFingerprint(args),
    });
  };
  const result = (id: unknown, content: unknown): void => {
    resultPayloads.push({
      callId: string(id),
      contentHash: fingerprint(content),
    });
  };
  const calls: string[] = [],
    results: string[] = [],
    roles: string[] = [],
    nativeTypes: string[] = [],
    texts: string[] = [],
    assistantTexts: string[] = [];
  for (const raw of rows) {
    const row = object(raw);
    if (typeof row.role === "string") roles.push(row.role);
    if (row.type === "function_call") {
      calls.push(string(row.call_id));
      call(row.call_id, row.name, row.arguments);
    }
    if (row.type === "function_call_output") {
      results.push(string(row.call_id));
      result(row.call_id, row.output);
    }
    if (row.type === "reasoning") nativeTypes.push("reasoning");
    if (row.role === "tool") {
      results.push(string(row.tool_call_id));
      result(row.tool_call_id, row.content);
    }
    for (const rawCall of array(row.tool_calls)) {
      const item = object(rawCall);
      const fn = object(item.function);
      calls.push(string(item.id));
      call(item.id, fn.name, fn.arguments);
    }
    if (typeof row.content === "string" && row.role !== "tool") {
      texts.push(row.content);
      if (row.role === "assistant") assistantTexts.push(row.content);
    }
    for (const partRaw of array(row.content)) {
      const part = object(partRaw);
      if (part.type === "tool_use") {
        calls.push(string(part.id));
        call(part.id, part.name, part.input);
      }
      if (part.type === "tool_result") {
        results.push(string(part.tool_use_id));
        result(part.tool_use_id, part.content);
      }
      if (["thinking", "redacted_thinking"].includes(string(part.type)))
        nativeTypes.push(string(part.type));
      if (["text", "input_text", "output_text"].includes(string(part.type))) {
        texts.push(string(part.text));
        if (row.role === "assistant") assistantTexts.push(string(part.text));
      }
    }
  }
  const text = texts.join("\n");
  const max =
    data.max_output_tokens ?? data.max_tokens ?? data.max_completion_tokens;
  return {
    tools: array(data.tools).map((tool) =>
      string(object(tool).name ?? object(object(tool).function).name),
    ),
    callPayloads,
    resultPayloads,
    opaque: opaqueFingerprints(rows),
    roles,
    calls,
    results,
    nativeTypes,
    text,
    assistantText: assistantTexts.join("\n"),
    textHash: hash(text),
    textCharacters: text.length,
    ...(typeof max === "number" ? { maxOutputTokens: max } : {}),
  };
}
export function publicWire(
  wire: LoopWire,
): Omit<LoopWire, "text" | "assistantText"> {
  const { text: _text, assistantText: _assistantText, ...safe } = wire;
  return safe;
}
export function publicAudit(audit: LoopAudit): unknown {
  return {
    mode: audit.mode,
    injected: audit.injected,
    faults: audit.faults,
    prepared: audit.prepared,
    requests: audit.requests.map((row) => ({
      ...row,
      http: row.http.map(publicWire),
    })),
    events: audit.events,
    results: audit.results,
  };
}

/** Interception uses the SDK fetch seam, forwards all arguments, and never reads headers. */
export function observeClient(
  client: LLMClientInstance,
  audit: LoopAudit,
): void {
  const context = new AsyncLocalStorage<LoopRequest>();
  const sdk = (
    client.provider as unknown as { client: { fetch: typeof fetch } }
  ).client;
  const originalFetch = sdk.fetch.bind(sdk);
  sdk.fetch = async (input, init) => {
    const row = context.getStore();
    const body: unknown =
      typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const wire = summarizeWire(body);
    row?.http.push(wire);
    const response = await originalFetch(input, init);
    wire.status = response.status;
    return response;
  };
  const original = client.provider.streamResponse.bind(client.provider);
  client.provider.streamResponse = async (request) => {
    const row: LoopRequest = {
      sequence: audit.requests.length + 1,
      ...(request.purpose === "agent-step"
        ? {
            assembly: matchAssembly(
              audit.prepared ?? [],
              {
                ...request,
                tools: request.tools,
              },
              {
                provider: client.provider.id,
                protocol: client.provider.kind,
                model: request.model,
                endpoint: client.config.baseUrl,
              },
            ),
          }
        : {}),
      purpose: request.purpose,
      scope: request.contextScopeId,
      exhausted: false,
      nativeCount: request.messages.filter(
        (m) => m.role === "assistant" && m.modelState,
      ).length,
      finishes: [],
      outputCharacters: 0,
      http: [],
    };
    audit.requests.push(row);
    // A transport boundary fixture deliberately restricts the real Responses output budget.
    const actual =
      (audit.mode === "length" || audit.mode === "length-terminal") &&
      request.purpose === "agent-step" &&
      (audit.mode === "length-terminal" || !audit.injected)
        ? {
            ...request,
            maxTokens: 128,
            reasoning: {
              ...request.reasoning,
              mode: "disabled" as const,
              wire: request.reasoning?.wire ?? "openai",
              capabilitySource: "test-output-limit",
              intent: {
                effort: request.reasoning?.intent.effort ?? "medium",
                explicit: { enabled: true, effort: false },
                enabled: false,
              },
            },
          }
        : request;
    if (actual !== request) audit.injected = true;
    const iterable = await context
      .run(row, () => original(actual))
      .catch((error: unknown) => {
        row.failure = safeLoopError(error);
        throw error;
      });
    const iterator = iterable[Symbol.asyncIterator]();
    return (async function* () {
      try {
        for (;;) {
          const next = await context.run(row, () => iterator.next());
          if (next.done) {
            row.exhausted = true;
            return;
          }
          const event = next.value;
          if (event.nativeOutput !== undefined) row.nativeOutputObserved = true;
          if (event.finishReason) row.finishes.push(event.finishReason);
          row.outputCharacters += event.textDelta?.length ?? 0;
          yield event;
          if (
            request.purpose === "agent-step" &&
            event.textDelta?.length &&
            row.outputCharacters >= 64
          ) {
            const fault =
              audit.pendingFault ??
              (!audit.injected &&
              (audit.mode === "transport" || audit.mode === "cancel")
                ? audit.mode
                : undefined);
            if (fault) {
              audit.pendingFault = undefined;
              audit.injected = true;
              (audit.faults ??= []).push({
                kind: fault,
                requestSequence: row.sequence,
                visibleCharacters: row.outputCharacters,
              });
            }
            if (fault === "transport") {
              throw Object.assign(
                new Error(
                  "controlled local transport interruption after real upstream text",
                ),
                { code: "ECONNRESET" },
              );
            }
            if (fault === "cancel") {
              await audit.onCancel?.();
            }
          }
        }
      } catch (error) {
        row.failure = safeLoopError(error);
        throw error;
      } finally {
        if (!row.exhausted) await iterator.return?.();
      }
    })();
  };
}

export function observeEvent(event: LifecycleEvent): Record<string, unknown> {
  return {
    type: event.type,
    step: event.step,
    ...("finishReason" in event ? { finishReason: event.finishReason } : {}),
    ...(event.type === "tool:start" || event.type === "tool:result"
      ? { callId: event.callId, toolName: event.toolName }
      : {}),
    ...(event.type === "tool:result"
      ? { success: event.result.status === "success" }
      : {}),
    ...(event.type === "llm:complete"
      ? {
          calls: event.parsedToolCalls?.map((call) => ({
            callId: call.callId,
            name: call.name,
          })),
          usage: event.tokenUsage,
        }
      : {}),
    ...(event.type === "context:prepared"
      ? { usage: event.usage, contextScopeId: event.contextScopeId }
      : {}),
  };
}

/** Match the lifecycle ID to a call and its result on the same outgoing request. */
export function wireReplaysTool(
  request: LoopRequest,
  wire: LoopWire,
  id: string,
): boolean {
  const paired = (wireId: string): boolean =>
    wire.calls.includes(wireId) && wire.results.includes(wireId);
  const assembly = request.assembly;
  const replay = assembly?.chatReplay;
  if (!assembly || !replay) return paired(id);
  return assembly.shape.calls.some((call, index) => {
    const replayed = replay.calls[index];
    return (
      call.callId === id && replayed !== undefined && paired(replayed.callId)
    );
  });
}

/** Non-vacuous cross-boundary checks: execution IDs must appear in later real HTTP. */
export function toolHandoffChecks(
  audit: Pick<LoopAudit, "requests" | "events">,
): {
  agentStepWireCount: number;
  startedCalls: number;
  allExecuted: boolean;
  allReplayed: boolean;
  allResultsPaired: boolean;
} {
  const requests = audit.requests.filter((row) => row.purpose === "agent-step");
  const started = audit.events.filter((event) => event.type === "tool:start");
  const results = audit.events.filter((event) => event.type === "tool:result");
  const ids = started.map((event) =>
    typeof event.callId === "string" ? event.callId : "",
  );
  return {
    agentStepWireCount: requests.reduce((sum, row) => sum + row.http.length, 0),
    startedCalls: ids.length,
    allExecuted:
      ids.length > 0 &&
      ids.every(
        (id) => id.length > 0 && results.some((event) => event.callId === id),
      ),
    allReplayed:
      ids.length > 0 &&
      ids.every(
        (id) =>
          id.length > 0 &&
          requests.some((row) =>
            row.http.some((wire) => wireReplaysTool(row, wire, id)),
          ),
      ),
    allResultsPaired:
      results.length > 0 &&
      results.every(
        (event) =>
          typeof event.callId === "string" && ids.includes(event.callId),
      ),
  };
}

/** Retain diagnostic classes, never arbitrary upstream messages or payloads. */
export function safeLoopError(error: unknown): {
  name: string;
  constructorName?: string;
  origin?: string;
  providerErrorType?: string;
  code?: string;
  status?: number;
  knownProtocolError?: string;
  messageHash?: string;
  cause?: ReturnType<typeof safeLoopError>;
} {
  const value = object(error);
  const names = new Set([
    "Error",
    "TypeError",
    "AbortError",
    "APIError",
    "APIConnectionError",
    "APIConnectionTimeoutError",
    "APIUserAbortError",
    "InternalServerError",
    "ProviderStreamInterruptedError",
    "ProviderStreamEOFError",
    "AnthropicError",
  ]);
  const codes = new Set([
    "ECONNRESET",
    "ETIMEDOUT",
    "EPIPE",
    "ENOTFOUND",
    "UND_ERR_SOCKET",
    "UND_ERR_CONNECT_TIMEOUT",
  ]);
  const message = string(value.message);
  const constructorName =
    error instanceof Error ? error.constructor.name : undefined;
  const stack = string(value.stack);
  const origin = stack.includes("AnthropicNativeAccumulator")
    ? "anthropic-native-validation"
    : /(?:@anthropic-ai|anthropic).*[/\\]core[/\\]streaming/.test(stack)
      ? "anthropic-sdk-stream"
      : stack.includes("@anthropic-ai")
        ? "anthropic-sdk"
        : stack.includes("node:internal/deps/undici")
          ? "node-http-transport"
          : undefined;
  const providerErrorType =
    string(value.type) ||
    string(object(value.error).type) ||
    string(object(object(value.error).error).type);
  const providerTypes = new Set([
    "overloaded_error",
    "api_error",
    "rate_limit_error",
    "invalid_request_error",
    "authentication_error",
    "permission_error",
    "not_found_error",
    "request_too_large",
    "timeout_error",
    "server_error",
  ]);
  const known = [
    "Anthropic event after message_stop.",
    "Anthropic output after finish reason.",
    "Conflicting Anthropic content block order.",
    "Invalid Anthropic tool_use block.",
    "Duplicate Anthropic tool call id.",
    "Unsupported Anthropic native content block.",
    "Anthropic delta references an unknown block.",
    "Anthropic delta after content block stop.",
    "Conflicting Anthropic text delta.",
    "Conflicting Anthropic thinking delta.",
    "Conflicting Anthropic signature delta.",
    "Conflicting Anthropic signature.",
    "Conflicting Anthropic tool input delta.",
    "Conflicting Anthropic citations delta.",
    "Unsupported Anthropic native delta.",
    "Incomplete Anthropic message stream.",
    "Incomplete Anthropic content block.",
    "Anthropic thinking signature is missing.",
    "Anthropic redacted thinking data is missing.",
  ];
  return {
    name: names.has(string(value.name)) ? string(value.name) : "unclassified",
    ...(constructorName && names.has(constructorName)
      ? { constructorName }
      : {}),
    ...(origin ? { origin } : {}),
    ...(providerTypes.has(providerErrorType) ? { providerErrorType } : {}),
    ...(codes.has(string(value.code)) ? { code: string(value.code) } : {}),
    ...(typeof value.status === "number" ? { status: value.status } : {}),
    ...(known.includes(message) ? { knownProtocolError: message } : {}),
    ...(message ? { messageHash: hash(message) } : {}),
    ...(value.cause && value.cause !== error
      ? { cause: safeLoopErrorWithoutCause(value.cause) }
      : {}),
  };
}
function safeLoopErrorWithoutCause(
  error: unknown,
): ReturnType<typeof safeLoopError> {
  const value = object(error);
  return safeLoopError({
    name: value.name,
    code: value.code,
    status: value.status,
    message: value.message,
  });
}

export const LOOP_NOTICES = {
  length: "[Response incomplete: output limit reached.]",
  transport: "[Response interrupted: the saved text below may be incomplete.]",
  cancel: "[Response cancelled by the user.]",
} as const;

/** Scope-sensitive text checks distinguish historical assistant facts from summaries. */
export function historySelectionEvidence(
  wire: LoopWire,
  options: {
    channel: "assistant" | "summary";
    allowedBody?: string;
    excludedBody?: string;
  },
): {
  transportNotices: number;
  cancelNotices: number;
  allowedBodyPresent: boolean;
  excludedBodyPresent: boolean;
  hasPlaceholder: boolean;
  textHash: string;
} {
  const text = options.channel === "assistant" ? wire.assistantText : wire.text;
  return {
    transportNotices: text.split(LOOP_NOTICES.transport).length - 1,
    cancelNotices: text.split(LOOP_NOTICES.cancel).length - 1,
    allowedBodyPresent: Boolean(
      options.allowedBody && text.includes(options.allowedBody),
    ),
    excludedBodyPresent: Boolean(
      options.excludedBody && text.includes(options.excludedBody),
    ),
    hasPlaceholder: text.includes("(Interrupted)"),
    textHash: hash(text),
  };
}

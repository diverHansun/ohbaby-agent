import { toolResultBaseContent } from "../tool-scheduler/result-content.js";
import { emitDiagnostic, NOOP_LOGGER } from "../../observability/logger.js";
import { modelRequestFailed } from "../../observability/events.js";
import { renderReminderText } from "../message/origin.js";
import { isRuntimeInputSnapshotChanged } from "./runtime-input-error.js";
import type { AgentStepRequestRecord } from "../message/types.js";
import { ModelObservationError } from "ohbaby-llm";
import type { ModelRequestAttempt, ModelRequestObservation } from "ohbaby-llm";
import { ToolBatchEventQueue } from "./tool-event-queue.js";
import { ToolDeliveryError } from "../tool-scheduler/index.js";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import {
  DisplayReasoningOwner,
  type ReasoningEndReason,
} from "./display-reasoning.js";
import {
  isContextOverflowError,
  ProviderRetryExhaustedError,
  ProviderStreamInterruptedError,
  ToolCallParseError,
  providerErrorDetail,
  rejectedMediaKind,
  streamResponse,
  resolvePreparedRequestSettings,
} from "ohbaby-llm";
import type {
  ModelMessage,
  ModelOrigin,
  ModelResponseSnapshot,
  ParsedToolCall,
  TokenUsage,
} from "ohbaby-llm";
import type {
  AgentRunPromptSnapshot,
  PreparedModelRequest,
  PreparedStep,
  PrepareStepInput,
} from "../context/index.js";
import type { MediaKind } from "../context/media-rejections.js";
import { partMedia } from "../context/session-media-projection.js";
import { isActivePart } from "../context/filters.js";
import { createTokenUsageMetadata } from "../message/index.js";
import type {
  CoreMessage,
  MessageManager,
  MessageWithParts,
  MessageError,
  Part,
  ToolPart,
  ToolState,
} from "../message/index.js";
import type {
  ToolCallRequest,
  ToolExecutionObservation,
  ToolCallResult,
} from "../tool-scheduler/index.js";
import type {
  LifecycleDeps,
  LifecycleEvent,
  LifecycleResult,
  LifecycleSessionParams,
} from "./types.js";
import { mergeReasoningIntent } from "ohbaby-llm";
import type { ModelFinishReason, ModelState } from "ohbaby-llm";
import { aggregateTokenUsage } from "./token-usage.js";
import { ensureInterruptionFact } from "../message/interruption.js";

export const DEFAULT_MAX_STEPS = 1000;
const MAX_STEPS_FINALIZATION_TOOL_MESSAGE =
  "Max steps reached and finalization response still requested tools.";
const OUTPUT_LIMIT_DETAILS = {
  text: "the response is still incomplete.",
  tool_calls: "the tool calls could not be completed.",
  no_text: "the last step produced no visible text.",
} as const;

interface ResolvedToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly rawArguments: string;
  readonly parseError?: string;
  readonly rawArgumentsExcerpt?: string;
}

interface StepResult {
  readonly rawFinishReason?: string;
  readonly modelState?: ModelState;
  readonly textPart?: Part;
  readonly streamStopReason?: "provider_finished" | "user_aborted";
  readonly observedUsage?: TokenUsage;
  readonly assistantMessage?: CoreMessage;
  readonly finalEvent?: Extract<
    LifecycleEvent,
    { readonly type: "llm:complete" }
  >;
  readonly finalResponse: string;
  readonly reasoning?: string;
}

interface ModelStepParams {
  readonly recoveringWindow: boolean;
  readonly onRecoveryUsage: (tokenUsage: TokenUsage | undefined) => void;
  readonly promptCacheSessionId?: string;
  readonly runModel: LifecycleSessionParams["runModel"];
  readonly currentRunInputs?: LifecycleSessionParams["currentRunInputs"];
  readonly runId?: string;
  readonly configScope?: LifecycleSessionParams["configScope"];
  readonly modelId: string;
  readonly reasoning?: LifecycleSessionParams["reasoning"];
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly agent?: string;
  readonly parentMessageId?: string;
  readonly signal?: AbortSignal;
  readonly environment?: LifecycleSessionParams["environment"];
  readonly isSubagent?: boolean;
  readonly maxSteps?: number;
}

function modelOriginFor(
  runModel: ModelStepParams["runModel"],
  model: string,
): ModelOrigin {
  const config = runModel.client.config;
  return {
    provider: config.provider,
    model,
    protocol: config.interfaceProvider,
    endpoint: config.baseUrl,
  };
}

function requestHasMediaKind(
  request: PreparedModelRequest,
  kind: MediaKind,
): boolean {
  const type = { image: "image_url", audio: "input_audio", video: "video_url" }[
    kind
  ];
  return request.messages.some(
    ({ content }) =>
      typeof content !== "string" &&
      content?.some((part) => part.type === type),
  );
}

function messageHasMediaKind(
  message: MessageWithParts | undefined,
  kind: MediaKind,
): boolean {
  return (
    message?.parts.some(
      (part) =>
        isActivePart(part) &&
        partMedia(part).some(({ mimeType }) => mimeType.startsWith(`${kind}/`)),
    ) ?? false
  );
}

function getTextContent(message: ModelResponseSnapshot): string {
  return message.content ?? "";
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function providerFailure(error: unknown):
  | {
      readonly finalResponse: string;
      readonly terminalReason: LifecycleResult["terminalReason"];
    }
  | undefined {
  if (error instanceof ModelObservationError)
    return {
      finalResponse: error.message,
      terminalReason: "model_persistence_failure",
    };
  if (error instanceof ProviderRetryExhaustedError) {
    return {
      finalResponse:
        providerErrorDetail(error)?.message ??
        "The response could not be completed. Please try again.",
      terminalReason: "provider_retry_exhausted",
    };
  }
  if (error instanceof ProviderStreamInterruptedError) {
    return {
      finalResponse:
        providerErrorDetail(error)?.message ??
        "The response was interrupted. You can try again.",
      terminalReason: "provider_stream_interrupted",
    };
  }
  if (error instanceof ToolCallParseError) {
    return {
      finalResponse: error.message,
      terminalReason: "tool_parse_failure",
    };
  }
  // Overflow keeps its existing forced-compaction recovery path.
  const detail = isContextOverflowError(error)
    ? undefined
    : providerErrorDetail(error);
  return detail
    ? { finalResponse: detail.message, terminalReason: undefined }
    : undefined;
}

async function waitForStepRetry(
  error: unknown,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (!(error instanceof ProviderStreamInterruptedError) || !error.stepRetry)
    return false;
  try {
    await setTimeout(error.stepRetry.delayMs, undefined, { signal });
  } catch (waitError) {
    if (!signal?.aborted) throw waitError;
  }
  // The next iteration checks cancellation before preparing another request.
  return true;
}

function contextPreparationFailure(
  prepared: PreparedStep,
  forced = false,
):
  | {
      readonly message: string;
      readonly terminalReason: LifecycleResult["terminalReason"];
    }
  | undefined {
  const compaction = prepared.compaction;
  if (compaction?.status === "failed" || compaction?.status === "inflated") {
    return {
      message:
        compaction.error ??
        "Context compaction failed to free space. Retry or continue in a new run.",
      // With no older history to compact, the oversized request itself is the failure.
      terminalReason:
        compaction.compression?.status === "skipped"
          ? "context_overflow"
          : "context_compaction_failed",
    };
  }
  if (
    forced &&
    (compaction?.status !== "compacted" ||
      compaction.usageAfter.currentTokens >=
        compaction.usageBefore.currentTokens)
  ) {
    return {
      message: "Context overflow could not be recovered by compaction",
      terminalReason: "context_overflow",
    };
  }
  if (
    prepared.usage.currentTokens >
    (prepared.usage.inputBudgetTokens ?? prepared.usage.contextLimit)
  ) {
    return {
      message: "The prepared request exceeds the model input budget",
      terminalReason: "context_overflow",
    };
  }
  return undefined;
}

function buildMaxStepsFinalizationMessage(): ModelMessage {
  return {
    role: "user",
    content: renderReminderText(
      [
        "Maximum lifecycle steps reached.",
        "Tools are disabled for this final response.",
        "Summarize completed work, state remaining work, and recommend the next user action.",
      ].join("\n"),
    ),
  };
}

function toolNamesFromSchemas(
  tools: LifecycleSessionParams["tools"],
): readonly string[] {
  return (tools ?? []).map((tool) => tool.name);
}

function normalizeToolCalls(
  toolCalls: readonly ParsedToolCall[],
  generateToolCallId: () => string,
  modelState: ModelState | undefined,
): ResolvedToolCall[] {
  const preserveNativeIds =
    modelState !== undefined &&
    modelState.output.protocol !== "openai-compatible";
  const reserved = new Set(toolCalls.map((call) => call.callId));
  const used = new Set<string>();
  return toolCalls.map((toolCall) => {
    let id = toolCall.callId;
    const missing = id.trim() === "";
    if (!preserveNativeIds && (missing || used.has(id))) {
      const base = missing ? generateToolCallId() : id;
      id = base;
      let suffix = 2;
      while (used.has(id) || reserved.has(id)) {
        id = `${base}__${String(suffix++)}`;
      }
    }
    used.add(id);
    return {
      arguments: toolCall.arguments,
      id,
      name: toolCall.name,
      rawArguments: JSON.stringify(toolCall.arguments),
      parseError: toolCall.parseError,
      rawArgumentsExcerpt: toolCall.rawArgumentsExcerpt,
    };
  });
}

interface StepContext {
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly step: number;
  readonly prepared: PreparedStep;
  readonly finishReason?: ModelFinishReason | "error";
  readonly toolResults?: readonly ToolCallResult[];
}

function toParsedToolCall(toolCall: ResolvedToolCall): ParsedToolCall {
  return {
    arguments: toolCall.arguments,
    callId: toolCall.id,
    name: toolCall.name,
    ...(toolCall.parseError === undefined
      ? {}
      : {
          parseError: toolCall.parseError,
          rawArgumentsExcerpt: toolCall.rawArgumentsExcerpt,
        }),
  };
}

export function resultToToolState(
  result: ToolCallResult,
  input: Record<string, unknown>,
): ToolState {
  if (result.status === "success") {
    return {
      input,
      ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
      output: result.output ?? toolResultBaseContent(result),
      ...(result.media?.length ? { media: result.media } : {}),
      status: "completed",
    };
  }

  if (result.status === "cancelled") {
    return {
      error: "Tool execution aborted by user",
      input,
      ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
      ...(result.output === undefined ? {} : { output: result.output }),
      status: "aborted",
    };
  }

  const error = toolResultBaseContent(result);
  const message = result.error?.message ?? "";
  // MCP positions refer to its message; tool errors are stored in a JSON envelope.
  const position = error.indexOf('"message":') + '"message":'.length;
  const media = result.media?.map((ref) =>
    ref.afterText === undefined
      ? ref
      : {
          ...ref,
          afterText:
            position +
            JSON.stringify(message.slice(0, ref.afterText)).length -
            1,
        },
  );
  return {
    error,
    ...(media?.length ? { media } : {}),
    input,
    ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
    ...(result.output === undefined ? {} : { output: result.output }),
    status: "error",
  };
}

function isToolPart(part: Part): part is ToolPart {
  return part.type === "tool";
}

async function markAssistantMessageError(
  messageManager: MessageManager,
  message: CoreMessage | undefined,
  error: unknown,
  terminalError?: MessageError,
  tokenUsage?: TokenUsage,
): Promise<void> {
  if (message?.role !== "assistant") {
    return;
  }
  const failure = providerFailure(error);
  const detail = providerErrorDetail(error);
  const statusCode = detail?.statusCode;
  const providerMessage = detail?.message ?? failure?.finalResponse;
  const retried =
    error instanceof ProviderStreamInterruptedError &&
    error.stepRetry !== undefined;
  const interrupted =
    error instanceof ProviderStreamInterruptedError &&
    (retried || error.source === "transport" || error.source === "eof");
  const messageError: MessageError =
    terminalError ??
    (interrupted
      ? {
          name: "MessageStreamInterruptedError",
          ...(retried ? { retried: true } : {}),
        }
      : statusCode === 401 || statusCode === 403
        ? {
            name: "ProviderAuthError" as const,
            providerId: message.providerId ?? "unknown",
            message:
              providerMessage ??
              "Authentication failed. Check the model configuration.",
          }
        : providerMessage !== undefined
          ? {
              name: "APIError" as const,
              message: providerMessage,
              ...(statusCode === undefined ? {} : { statusCode }),
              isRetryable: detail?.retryable ?? false,
            }
          : {
              name: "Unknown" as const,
              message: getErrorMessage(error),
            });
  await messageManager.updateMessage(message.id, {
    finish: "error",
    error: messageError,
    time: {
      completed: Date.now(),
    },
  });
  // A step retry replaces this attempt, so no note: the frontends hide it.
  if (retried) return;
  if (
    messageError.name === "MessageOutputLengthError" ||
    messageError.name === "MessageContentFilterError" ||
    messageError.name === "MessageStreamInterruptedError" ||
    messageError.name === "MessageAbortedError"
  ) {
    await ensureInterruptionFact(
      messageManager,
      message,
      messageError.name,
      tokenUsage,
    );
  }
}

export class Lifecycle {
  private readonly deps: LifecycleDeps;
  private readonly displayReasoning: DisplayReasoningOwner;
  private sourceOrder = 0;
  private readonly activeModelRequests = new Map<
    string,
    {
      readonly request: AgentStepRequestRecord;
      readonly saved: Promise<unknown>;
    }
  >();

  private async closeModelRequests(
    runId: string | undefined,
    endedAt: number,
  ): Promise<void> {
    if (!runId) return;
    for (const [id, active] of this.activeModelRequests) {
      if (active.request.runId !== runId) continue;
      await active.saved;
      const latest = this.activeModelRequests.get(id);
      if (!latest) continue;
      if (latest.request.endedAt !== undefined) await latest.saved;
      else
        await this.deps.messageManager.updateMessage(latest.request.messageId, {
          modelRequests: [{ ...latest.request, endedAt, outcome: "aborted" }],
        });
      this.activeModelRequests.delete(id);
    }
  }

  constructor(deps: LifecycleDeps) {
    this.deps = deps;
    this.displayReasoning =
      deps.displayReasoning ??
      new DisplayReasoningOwner({
        save: (part): Promise<unknown> =>
          deps.messageManager.saveReasoningPart(part),
      });
  }

  async *run(
    params: LifecycleSessionParams,
  ): AsyncGenerator<LifecycleEvent, LifecycleResult, void> {
    const controller = new AbortController();
    const signal = params.signal
      ? AbortSignal.any([params.signal, controller.signal])
      : controller.signal;
    let active = true;
    let completed = false;
    let failure: ToolDeliveryError | undefined;
    let rejectFailure!: (error: ToolDeliveryError) => void;
    const failed = new Promise<never>((_resolve, reject) => {
      rejectFailure = reject;
    });
    void failed.catch(() => undefined);
    const onDeliveryError = (error: Error): void => {
      if (!active || failure) return;
      failure =
        error instanceof ToolDeliveryError
          ? error
          : new ToolDeliveryError(error);
      controller.abort(failure);
      rejectFailure(failure);
    };
    const throwIfDeliveryFailed = (): void => {
      if (failure) throw failure;
    };
    const loop = this.runTurn({ ...params, signal }, onDeliveryError);
    let latestContext:
      | Extract<LifecycleEvent, { type: "context:prepared" | "turn:start" }>
      | undefined;
    let step = 0;
    try {
      for (;;) {
        throwIfDeliveryFailed();
        const next = await Promise.race([loop.next(), failed]);
        throwIfDeliveryFailed();
        if (next.done) {
          completed = true;
          return next.value;
        }
        const event = next.value;
        if (event.type === "context:prepared" || event.type === "turn:start")
          latestContext = event;
        if ("step" in event && event.step !== undefined) step = event.step;
        if (event.type === "turn:end") active = false;
        yield event;
      }
    } catch (error) {
      if (!failure) throw error;
      active = false;
      await this.closeModelRequests(params.runId, Date.now());
      if (latestContext)
        yield {
          type: "turn:end",
          runId: params.runId,
          sessionId: params.sessionId,
          contextScopeId: params.contextScopeId,
          step,
          timestamp: Date.now(),
          usage: latestContext.usage,
          finishReason: "error",
        };
      return {
        success: false,
        finishReason: "error",
        finalResponse: "Tool observations could not be saved",
        terminalReason: "tool_persistence_failure",
        failureCause: failure,
      };
    } finally {
      active = false;
      if (!completed) {
        controller.abort(failure);
        await this.closeModelRequests(params.runId, Date.now());
        // An uncooperative provider cannot delay fatal delivery. Its pending next
        // remains observed by the race, and return closes it when it cooperates.
        void loop
          .return({
            success: false,
            finishReason: "error",
            finalResponse: "Run interrupted",
          })
          .catch(() => undefined);
      }
    }
  }

  private async *runTurn(
    params: LifecycleSessionParams,
    onDeliveryError: (error: Error) => void,
  ): AsyncGenerator<LifecycleEvent, LifecycleResult, void> {
    params = {
      ...params,
      reasoning:
        params.reasoning && "explicit" in params.reasoning
          ? mergeReasoningIntent(params.reasoning)
          : mergeReasoningIntent(
              params.runModel.client.config.reasoning,
              params.reasoning,
            ),
    };
    const { contextManager, mediaRejections } = this.deps;
    const modelOrigin = modelOriginFor(params.runModel, params.modelId);

    // Clamp so the loop always runs at least one step and `step === maxSteps`
    // is reachable for non-integer overrides; otherwise the loop could exit
    // without ever entering the finalization branch.
    const maxSteps = Math.max(
      1,
      Math.floor(params.maxSteps ?? DEFAULT_MAX_STEPS),
    );
    const generateToolCallId = this.deps.generateToolCallId ?? randomUUID;
    let parentMessageId = params.parentMessageId;
    let usage: LifecycleResult["usage"];
    const recordUsage = (
      step: number,
      tokenUsage: TokenUsage | undefined,
    ): void => {
      usage = aggregateTokenUsage(usage, tokenUsage);
      try {
        params.onStepUsage?.({ step, tokenUsage: structuredClone(tokenUsage) });
      } catch {
        // Observers cannot mutate accepted usage or change the model outcome.
      }
    };
    let finalResponse = "";
    let consecutiveTruncations = 0;
    let continuationText = "";
    let lastTruncatedText = "";
    let windowContinuationStep: number | undefined;
    const allToolCalls: ParsedToolCall[] = [];
    let turnStarted = false;
    let staleInputRetries = 0;
    let failedStepAttempts = 0;
    const onRetry = (attempt: number): void => {
      failedStepAttempts = attempt;
    };
    let pendingStepRetry:
      | { readonly prepared: PreparedStep; readonly assistantMessageId: string }
      | undefined;
    const recordRetryInterruption = (
      assistantMessageId: string,
    ): Promise<void> =>
      ensureInterruptionFact(
        this.deps.messageManager,
        {
          id: assistantMessageId,
          sessionId: params.sessionId,
          contextScopeId: params.contextScopeId,
        },
        "MessageStreamInterruptedError",
      );
    let forceRecoveryStep: number | undefined;
    const recoveredMediaKinds = new Set<MediaKind>();
    let promptSnapshot: AgentRunPromptSnapshot | undefined;
    const activeReasoningByMessageId = new Map<string, string>();

    steps: for (let step = 1; step <= maxSteps; step += 1) {
      if (params.signal?.aborted) {
        if (pendingStepRetry) {
          await recordRetryInterruption(pendingStepRetry.assistantMessageId);
          yield this.createTurnEndEvent({
            contextScopeId: params.contextScopeId,
            finishReason: "error",
            prepared: pendingStepRetry.prepared,
            sessionId: params.sessionId,
            step,
          });
        }
        return {
          success: false,
          finishReason: "error",
          finalResponse,
          terminalReason: "cancelled",
          toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
          usage,
        };
      }

      const isFinalStep = step === maxSteps;
      const savedPartial = continuationText
        ? { partialResponse: continuationText }
        : {};
      const recoveringWindow = windowContinuationStep === step;
      const forceContinuation = recoveringWindow && forceRecoveryStep !== step;
      let assistantMessageId = randomUUID();
      let stepInput: Parameters<typeof this.prepareStepWithProgress>[0];
      let prepared: PreparedStep;
      try {
        const protectedInputs = await params.currentRunInputs?.beforeStep(
          params.signal,
          isFinalStep,
        );
        const resolvedStepTools =
          (await this.deps.resolveTools?.({
            ...(params.environment?.targets
              ? { hasExecutionTargets: true }
              : {}),
            runId: params.runId,
            configScope: params.configScope,
            agentName: params.agent,
            contextScopeId: params.contextScopeId,
            isSubagent: params.isSubagent,
            sessionId: params.sessionId,
            step,
          })) ??
          (params.tools === undefined
            ? undefined
            : { definitions: undefined, requestTools: params.tools });
        const resolvedTools = resolvedStepTools?.requestTools;
        const toolNames = toolNamesFromSchemas(resolvedTools);
        promptSnapshot ??= await contextManager.createRunPromptSnapshot({
          runModel: params.runModel,
          ...(params.contextScopeId === undefined
            ? {}
            : { contextScopeId: params.contextScopeId }),
          ...(params.initiatingUserMessageId === undefined
            ? {}
            : { initiatingUserMessageId: params.initiatingUserMessageId }),
          agentName: params.agent,
          directory: params.directory,
          ...(params.projectRoot === undefined
            ? {}
            : { projectRoot: params.projectRoot }),
          configScope: params.configScope,
          isSubagent: params.isSubagent ?? false,
          sessionId: params.sessionId,
          toolNames,
        });
        const tools = isFinalStep ? [] : resolvedTools;
        const toolDefinitions = isFinalStep
          ? []
          : resolvedStepTools?.definitions;
        const tailDirectives = isFinalStep
          ? [buildMaxStepsFinalizationMessage()]
          : undefined;
        const scratchRoot = params.environment
          ?.trustedRoots?.()
          .find((root) => root.kind === "session-scratch");
        stepInput = {
          targets: params.environment?.targets,
          projectRoot: params.projectRoot,
          configScope: params.configScope,
          promptCacheSessionId: params.promptCacheSessionId,
          runModel: params.runModel,
          reminderAnchorId: assistantMessageId,
          runId: params.runId,
          protectedInputs,
          reasoning: mergeReasoningIntent(params.reasoning),
          ...(tailDirectives === undefined ? {} : { tailDirectives }),
          ...(activeReasoningByMessageId.size === 0
            ? {}
            : { activeReasoningByMessageId }),
          ...(params.contextScopeId === undefined
            ? {}
            : { contextScopeId: params.contextScopeId }),
          agentName: params.agent,
          directory: params.directory,
          isSubagent: params.isSubagent,
          modelId: params.modelId,
          promptSnapshot,
          executionId: params.executionId,
          scratchIsWorkingDirectory: params.scratchIsWorkingDirectory,
          sessionScratchDirectory: scratchRoot?.path,
          sessionOwnerId: scratchRoot?.source,
          sessionId: params.sessionId,
          ...(params.signal === undefined ? {} : { signal: params.signal }),
          step,
          ...(toolDefinitions === undefined ? {} : { toolDefinitions }),
          toolNames,
          tools,
        };
        if (forceContinuation) forceRecoveryStep = step;
        prepared = yield* this.prepareStepWithProgress(
          forceContinuation ? { ...stepInput, force: true } : stepInput,
        );
      } catch (error) {
        if (params.signal?.aborted && pendingStepRetry) {
          await recordRetryInterruption(pendingStepRetry.assistantMessageId);
        }
        throw error;
      }
      if (!turnStarted) {
        turnStarted = true;
        yield {
          type: "turn:start",
          compaction: prepared.compaction,
          contextScopeId: params.contextScopeId,
          hasSummary: prepared.hasSummary,
          sessionId: params.sessionId,
          step,
          timestamp: Date.now(),
          usage: prepared.usage,
        };
      }
      yield this.createContextPreparedEvent({
        contextScopeId: params.contextScopeId,
        prepared,
        sessionId: params.sessionId,
        step,
      });

      const preparationFailure = params.signal?.aborted
        ? { message: finalResponse, terminalReason: "cancelled" as const }
        : contextPreparationFailure(prepared, forceContinuation);
      if (preparationFailure) {
        if (params.signal?.aborted && pendingStepRetry) {
          await recordRetryInterruption(pendingStepRetry.assistantMessageId);
        }
        finalResponse = preparationFailure.message;
        yield this.createTurnEndEvent({
          contextScopeId: params.contextScopeId,
          finishReason: "error",
          prepared,
          sessionId: params.sessionId,
          step,
        });
        return {
          success: false,
          finishReason: "error",
          finalResponse,
          terminalReason: preparationFailure.terminalReason,
          ...(preparationFailure.terminalReason === "cancelled"
            ? {}
            : savedPartial),
          toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
          usage,
        };
      }
      pendingStepRetry = undefined;

      const runParams: ModelStepParams = {
        recoveringWindow,
        onRecoveryUsage: (tokenUsage): void => {
          if (tokenUsage !== undefined) recordUsage(step, tokenUsage);
          else usage = aggregateTokenUsage(usage, undefined);
        },
        promptCacheSessionId: params.promptCacheSessionId,
        runModel: params.runModel,
        currentRunInputs: params.currentRunInputs,
        runId: params.runId,
        configScope: params.configScope,
        modelId: params.modelId,
        reasoning: params.reasoning,
        agent: params.agent,
        contextScopeId: params.contextScopeId,
        environment: params.environment,
        isSubagent: params.isSubagent,
        maxSteps,
        parentMessageId,
        sessionId: params.sessionId,
        signal: params.signal,
      };
      let stepResult: StepResult;
      for (;;) {
        try {
          stepResult = yield* this.runModelStep({
            assistantMessageId,
            request: prepared.request,
            params: runParams,
            parentMessageId,
            step,
            priorFailedAttempts: failedStepAttempts,
            onRetry,
          });
          break;
        } catch (error) {
          if (await waitForStepRetry(error, params.signal)) {
            pendingStepRetry = { prepared, assistantMessageId };
            step -= 1;
            continue steps;
          }
          if (
            isRuntimeInputSnapshotChanged(error) &&
            ++staleInputRetries <= 3
          ) {
            step -= 1;
            continue steps;
          }
          const failure = providerFailure(error);
          const overflow = !failure && isContextOverflowError(error);
          const rejected = rejectedMediaKind(error);
          let recoverMedia = false;
          if (
            mediaRejections &&
            rejected !== undefined &&
            !params.signal?.aborted &&
            !recoveredMediaKinds.has(rejected) &&
            requestHasMediaKind(prepared.request, rejected) &&
            (mediaRejections.effectiveCapabilities(
              modelOrigin,
              params.runModel.mediaCapabilities,
            )?.[rejected] ?? "unknown") === "unknown"
          ) {
            mediaRejections.record(modelOrigin, rejected);
            recoveredMediaKinds.add(rejected);
            const context = prepared.context;
            const initiatingUser = context?.history.find(
              ({ info }) => info.id === context.initiatingUserMessageId,
            );
            // Preserve an explicit upload, without preparing a second request.
            recoverMedia =
              !messageHasMediaKind(initiatingUser, rejected) &&
              !stepInput.protectedInputs?.some((message) =>
                messageHasMediaKind(message, rejected),
              );
          }
          const recoverOverflow = overflow && forceRecoveryStep !== step;
          if (recoverMedia || recoverOverflow) {
            if (recoverOverflow) {
              // Input admission may restart this step; it must not renew recovery.
              forceRecoveryStep = step;
            }
            const retryMessageId = randomUUID();
            const retryPrepared = yield* this.prepareStepWithProgress({
              ...stepInput,
              reminderAnchorId: retryMessageId,
              ...(recoverOverflow
                ? {
                    force: true,
                    overflowRecovery: {
                      autoSkipped: prepared.compaction === undefined,
                    },
                  }
                : {}),
            });
            // Do not resend the rejected media if a custom context still includes it.
            if (
              rejected === undefined ||
              !recoverMedia ||
              !requestHasMediaKind(retryPrepared.request, rejected)
            ) {
              assistantMessageId = retryMessageId;
              prepared = retryPrepared;
              yield this.createContextPreparedEvent({
                contextScopeId: params.contextScopeId,
                prepared,
                sessionId: params.sessionId,
                step,
              });
              const recoveryFailure = params.signal?.aborted
                ? {
                    message: finalResponse,
                    terminalReason: "cancelled" as const,
                  }
                : contextPreparationFailure(prepared, recoverOverflow);
              if (!recoveryFailure) continue;
              finalResponse = recoveryFailure.message;
              yield this.createTurnEndEvent({
                contextScopeId: params.contextScopeId,
                finishReason: "error",
                prepared,
                sessionId: params.sessionId,
                step,
              });
              return {
                success: false,
                finishReason: "error",
                finalResponse,
                terminalReason: recoveryFailure.terminalReason,
                ...(recoveryFailure.terminalReason === "cancelled"
                  ? {}
                  : savedPartial),
                toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
                usage,
              };
            }
          }

          if (!overflow) usage = aggregateTokenUsage(usage, undefined);
          finalResponse = overflow
            ? "Context overflow after forced compaction retry"
            : (failure?.finalResponse ?? getErrorMessage(error));
          yield this.createTurnEndEvent({
            contextScopeId: params.contextScopeId,
            finishReason: "error",
            prepared,
            sessionId: params.sessionId,
            step,
          });
          return {
            success: false,
            ...(overflow ? savedPartial : { failureCause: error }),
            finishReason: "error",
            finalResponse,
            terminalReason: overflow
              ? "context_overflow"
              : failure?.terminalReason,
            toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
            usage,
          };
        }
      }
      const { assistantMessage, finalEvent } = stepResult;
      staleInputRetries = 0;
      failedStepAttempts = 0;
      finalResponse = stepResult.finalResponse;
      if (
        assistantMessage?.role === "assistant" &&
        stepResult.reasoning !== undefined &&
        stepResult.reasoning !== ""
      ) {
        activeReasoningByMessageId.set(
          assistantMessage.id,
          stepResult.reasoning,
        );
      }

      if (stepResult.streamStopReason === "user_aborted") {
        usage = aggregateTokenUsage(
          aggregateTokenUsage(usage, stepResult.observedUsage),
          undefined,
        );
        await markAssistantMessageError(
          this.deps.messageManager,
          assistantMessage,
          new Error("Lifecycle aborted"),
          { name: "MessageAbortedError", message: "Lifecycle aborted" },
        );
        yield this.createTurnEndEvent({
          contextScopeId: params.contextScopeId,
          finishReason: "error",
          prepared,
          sessionId: params.sessionId,
          step,
        });
        return {
          success: false,
          finishReason: "error",
          finalResponse,
          terminalReason: "cancelled",
          toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
          usage,
        };
      }

      if (!finalEvent) {
        await markAssistantMessageError(
          this.deps.messageManager,
          assistantMessage,
          new Error("Lifecycle did not complete successfully"),
        );
        yield this.createTurnEndEvent({
          contextScopeId: params.contextScopeId,
          finishReason: "error",
          prepared,
          sessionId: params.sessionId,
          step,
        });
        return {
          success: false,
          finishReason: "error",
          finalResponse: "",
          // The stream ended without a completion event; treat it as an
          // interrupted provider stream for terminal-reason purposes.
          terminalReason: "provider_stream_interrupted",
          toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
          usage,
        };
      }

      recordUsage(step, finalEvent.tokenUsage);
      if (finalEvent.tokenUsage !== undefined) {
        // Pair actual input with the request sent, including an overflow re-prepare.
        contextManager.updateCalibrationFactor(
          params.sessionId,
          finalEvent.tokenUsage.inputTokens,
          prepared.sentHeuristic,
          params.contextScopeId,
          params.runModel,
          prepared.measurementId,
        );
      }
      if (
        stepResult.modelState === undefined &&
        assistantMessage?.role === "assistant"
      ) {
        try {
          await this.deps.messageManager.updateMessage(assistantMessage.id, {
            finish: finalEvent.finishReason,
            time: { completed: Date.now() },
          });
          if (
            stepResult.textPart?.type === "text" &&
            finalEvent.tokenUsage !== undefined
          ) {
            await this.deps.messageManager.updatePart(stepResult.textPart.id, {
              metadata: {
                ...stepResult.textPart.metadata,
                ...createTokenUsageMetadata(finalEvent.tokenUsage),
              },
            });
          }
        } catch (error) {
          await markAssistantMessageError(
            this.deps.messageManager,
            assistantMessage,
            error,
          ).catch(() => {
            // The store may also reject the error marker; preserve accepted usage
            // and report the original persistence failure to the run owner.
          });
          yield this.createTurnEndEvent({
            contextScopeId: params.contextScopeId,
            finishReason: "error",
            prepared,
            sessionId: params.sessionId,
            step,
          });
          return {
            success: false,
            finishReason: "error",
            finalResponse: "Model response could not be saved",
            terminalReason: "model_state_persistence_failure",
            failureCause: error,
            usage,
            toolCalls: allToolCalls.length ? allToolCalls : undefined,
          };
        }
      }
      if (
        params.signal?.aborted ||
        finalEvent.finishReason === "length" ||
        finalEvent.finishReason === "content_filter"
      ) {
        const cancelled = params.signal?.aborted === true;
        let terminalReason: LifecycleResult["terminalReason"] =
          "content_filter";
        let failureMessage = "Model output was filtered by the provider.";
        let marker: MessageError = { name: "MessageContentFilterError" };
        let canContinue = false;
        let partialResponse: string | undefined;
        if (cancelled) {
          terminalReason = "cancelled";
          failureMessage = finalResponse;
          marker = {
            name: "MessageAbortedError",
            message: "Lifecycle aborted",
          };
        } else if (finalEvent.finishReason === "length") {
          consecutiveTruncations++;
          const calls = finalEvent.messageSnapshot?.toolCalls ?? [];
          const visibleText = finalResponse.trim() ? finalResponse : "";
          const kind = calls.length
            ? "tool_calls"
            : visibleText
              ? "text"
              : "no_text";
          canContinue = !isFinalStep && consecutiveTruncations < 3;
          terminalReason = "output_length";
          failureMessage = isFinalStep
            ? "Model output hit the token limit during the final response."
            : `Model output hit the token limit in 3 consecutive steps; ${OUTPUT_LIMIT_DETAILS[kind]}`;
          marker = { name: "MessageOutputLengthError" };
          if (canContinue) {
            marker = {
              name: "MessageOutputLengthError",
              kind,
              ...(kind === "tool_calls"
                ? { toolNames: calls.map((c) => c.name ?? "") }
                : {}),
            };
            if (kind === "tool_calls") continuationText = "";
            else if (kind === "text") continuationText += visibleText;
          } else {
            partialResponse =
              continuationText + visibleText || lastTruncatedText || undefined;
          }
          if (visibleText) lastTruncatedText = visibleText;
        }
        let failureCause: unknown;
        try {
          await markAssistantMessageError(
            this.deps.messageManager,
            assistantMessage,
            new Error(failureMessage),
            marker,
            cancelled ? undefined : finalEvent.tokenUsage,
          );
          if (canContinue) {
            if (stepResult.rawFinishReason === "model_context_window_exceeded")
              windowContinuationStep = step + 1;
            parentMessageId = assistantMessage?.id ?? parentMessageId;
            continue;
          }
        } catch (error) {
          // This result was already accepted. Failure to persist its terminal
          // marker must not discard the trusted usage or permit tool execution.
          partialResponse = undefined;
          terminalReason = "model_state_persistence_failure";
          failureMessage = "Model response could not be saved";
          failureCause = error;
        }
        yield this.createTurnEndEvent({
          contextScopeId: params.contextScopeId,
          finishReason: "error",
          prepared,
          sessionId: params.sessionId,
          step,
        });
        return {
          success: false,
          finishReason: "error",
          finalResponse: failureMessage,
          ...(partialResponse === undefined ? {} : { partialResponse }),
          terminalReason,
          failureCause,
          toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
          usage,
        };
      }

      consecutiveTruncations = 0;
      lastTruncatedText = "";
      const parsedToolCalls = finalEvent.parsedToolCalls ?? [];
      const shouldExecuteTools =
        finalEvent.finishReason === "tool_calls" || parsedToolCalls.length > 0;

      if (isFinalStep && shouldExecuteTools) {
        await markAssistantMessageError(
          this.deps.messageManager,
          assistantMessage,
          new Error(MAX_STEPS_FINALIZATION_TOOL_MESSAGE),
        );
        yield this.createTurnEndEvent({
          contextScopeId: params.contextScopeId,
          finishReason: "error",
          prepared,
          sessionId: params.sessionId,
          step,
        });
        return {
          success: false,
          finishReason: "error",
          finalResponse: MAX_STEPS_FINALIZATION_TOOL_MESSAGE,
          terminalReason: "max_steps_finalization_requested_tool",
          toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
          usage,
        };
      }

      const toolCalls = normalizeToolCalls(
        parsedToolCalls,
        generateToolCallId,
        stepResult.modelState,
      );
      let committedToolParts: Map<string, ToolPart> | undefined;
      if (stepResult.modelState && assistantMessage?.role === "assistant") {
        try {
          const committed = await this.deps.messageManager.commitModelStep({
            assistantMessageId: assistantMessage.id,
            textPartId: stepResult.textPart?.id,
            text: finalResponse,
            modelState: stepResult.modelState,
            tools: toolCalls.map((call) => ({
              callId: call.id,
              name: call.name,
              arguments: call.arguments,
              argumentsJson: call.rawArguments,
              metadata: { sourceOrder: ++this.sourceOrder },
            })),
            tokenUsage: finalEvent.tokenUsage,
            finishReason: finalEvent.finishReason ?? "stop",
            completedAt: Date.now(),
          });
          committedToolParts = new Map(
            committed.toolParts.map((part) => [part.callId, part]),
          );
        } catch (error) {
          await markAssistantMessageError(
            this.deps.messageManager,
            assistantMessage,
            error,
          ).catch(() => {
            // The store may also reject the error marker; preserve accepted usage
            // and report the original persistence failure to the run owner.
          });
          yield this.createTurnEndEvent({
            contextScopeId: params.contextScopeId,
            finishReason: "error",
            prepared,
            sessionId: params.sessionId,
            step,
          });
          return {
            success: false,
            finishReason: "error",
            finalResponse: "Model response could not be saved",
            terminalReason: "model_state_persistence_failure",
            failureCause: error,
            usage,
            toolCalls: allToolCalls.length ? allToolCalls : undefined,
          };
        }
      }

      if (!shouldExecuteTools || parsedToolCalls.length === 0) {
        if (shouldExecuteTools && parsedToolCalls.length === 0) {
          await markAssistantMessageError(
            this.deps.messageManager,
            assistantMessage,
            new Error("Model requested tool calls but none were parsed"),
          );
          yield this.createTurnEndEvent({
            contextScopeId: params.contextScopeId,
            finishReason: "error",
            prepared,
            sessionId: params.sessionId,
            step,
          });
          return {
            success: false,
            finishReason: "error",
            finalResponse: "Model requested tool calls but none were parsed",
            terminalReason: "tool_parse_failure",
            toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
            usage,
          };
        }

        // Keep each native/persisted model step in its original shape. Only
        // the run result joins consecutive text fragments for its recipient.
        finalResponse = continuationText + finalResponse;
        continuationText = "";
        if (
          !isFinalStep &&
          ((await params.currentRunInputs?.beforeFinish(params.signal)) ===
            "continue" ||
            params.signal?.aborted)
        ) {
          parentMessageId = assistantMessage?.id ?? parentMessageId;
          continue;
        }
        yield this.createTurnEndEvent({
          contextScopeId: params.contextScopeId,
          finishReason: finalEvent.finishReason ?? "stop",
          prepared,
          sessionId: params.sessionId,
          step,
        });
        return {
          success: true,
          finishReason: finalEvent.finishReason ?? "stop",
          finalResponse,
          terminalReason: isFinalStep ? "max_steps_finalized" : "completed",
          toolCalls:
            allToolCalls.length > 0 || parsedToolCalls.length > 0
              ? [...allToolCalls, ...parsedToolCalls]
              : undefined,
          usage,
        };
      }

      continuationText = "";
      allToolCalls.push(...toolCalls.map(toParsedToolCall));
      // runModelStep already attaches usage to a non-empty text part. Tool
      // metadata is the fallback for tool-only completions.
      const tokenUsageForToolPart =
        finalResponse === "" ? finalEvent.tokenUsage : undefined;
      let toolParts: Map<string, ToolPart>;
      try {
        toolParts =
          committedToolParts ??
          (await this.appendToolParts(
            assistantMessage,
            toolCalls,
            tokenUsageForToolPart,
          ));
      } catch (error) {
        await markAssistantMessageError(
          this.deps.messageManager,
          assistantMessage,
          error,
        ).catch(() => {
          // Preserve the accepted result even when the store cannot mark failure.
        });
        yield this.createTurnEndEvent({
          contextScopeId: params.contextScopeId,
          finishReason: "error",
          prepared,
          sessionId: params.sessionId,
          step,
        });
        return {
          success: false,
          finishReason: "error",
          finalResponse: "Model response could not be saved",
          terminalReason: "model_state_persistence_failure",
          failureCause: error,
          usage,
          toolCalls: allToolCalls.length ? allToolCalls : undefined,
        };
      }

      for (const toolCall of toolCalls) {
        yield {
          type: "tool:start",
          runId: params.runId,
          messageId: assistantMessage?.id,
          partId: toolParts.get(toolCall.id)?.id,
          callId: toolCall.id,
          contextScopeId: params.contextScopeId,
          params: toolCall.arguments,
          sessionId: params.sessionId,
          step,
          timestamp: Date.now(),
          toolName: toolCall.name,
        };
      }

      let toolResults: ToolCallResult[];
      try {
        toolResults = yield* this.executeToolCalls({
          assistantMessage,
          params: runParams,
          step,
          toolCalls,
          toolParts,
          onDeliveryError,
        });
      } catch (error) {
        yield this.createTurnEndEvent({
          contextScopeId: params.contextScopeId,
          finishReason: "error",
          prepared,
          sessionId: params.sessionId,
          step,
        });
        return {
          success: false,
          finishReason: "error",
          finalResponse: "Tool observations could not be saved",
          terminalReason: "tool_persistence_failure",
          failureCause: error,
          usage,
          toolCalls: allToolCalls,
        };
      }
      yield {
        type: "step:complete",
        contextScopeId: params.contextScopeId,
        finishReason: finalEvent.finishReason,
        sessionId: params.sessionId,
        step,
        timestamp: Date.now(),
        toolResults,
      };

      parentMessageId = assistantMessage?.id ?? parentMessageId;

      if (params.signal?.aborted) {
        let failureCause: unknown;
        try {
          if (assistantMessage?.role === "assistant") {
            await ensureInterruptionFact(
              this.deps.messageManager,
              assistantMessage,
              "MessageAbortedError",
            );
          }
        } catch (error) {
          failureCause = error;
        }
        yield this.createTurnEndEvent({
          contextScopeId: params.contextScopeId,
          finishReason: "error",
          prepared,
          sessionId: params.sessionId,
          step,
          toolResults,
        });
        return {
          success: false,
          finishReason: "error",
          finalResponse,
          terminalReason:
            failureCause === undefined
              ? "cancelled"
              : "model_state_persistence_failure",
          ...(failureCause === undefined ? {} : { failureCause }),
          toolCalls: allToolCalls,
          usage,
        };
      }
    }

    // Unreachable: the final step disables tools and every branch of the
    // final iteration returns. Kept as an invariant guard instead of a
    // fabricated terminal result.
    throw new Error("Lifecycle loop exited without reaching a terminal state");
  }

  private async *runModelStep(input: {
    readonly assistantMessageId: string;
    readonly request: PreparedModelRequest;
    readonly params: ModelStepParams;
    readonly parentMessageId?: string;
    readonly step: number;
    readonly priorFailedAttempts: number;
    readonly onRetry: (attempt: number) => void;
  }): AsyncGenerator<LifecycleEvent, StepResult, void> {
    const { params, step } = input;
    const currentRunInputs = params.currentRunInputs;
    const requestClient = {
      ...params.runModel.client,
      config: { ...params.runModel.client.config, model: params.modelId },
    };
    // Model-produced completions always carry a snapshot; only the public
    // observation projection may lack the response body.
    let finalEvent:
      | (Extract<LifecycleEvent, { readonly type: "llm:complete" }> & {
          readonly messageSnapshot: ModelResponseSnapshot;
        })
      | undefined;
    let previousContent = "";
    let previousToolSnapshot = "[]";
    let previousReasoning = "";
    const reasoningState = { ended: false };
    let assistantTextPart: Part | undefined;
    let modelState: ModelState | undefined;
    let streamStopReason: StepResult["streamStopReason"];
    let observedUsage: TokenUsage | undefined;
    let rawFinishReason: string | undefined;

    const assistantMessage = await this.deps.messageManager.createMessage({
      appendToHistory: true,
      // Empty until admission commits the first request and its delivery order.
      ...(currentRunInputs ? { modelRequests: [] } : {}),
      id: input.assistantMessageId,
      ...(params.contextScopeId === undefined
        ? {}
        : { contextScopeId: params.contextScopeId }),
      sessionId: params.sessionId,
      role: "assistant",
      runId: params.runId,
      agent: params.agent ?? "default",
      parentId: input.parentMessageId,
      providerId: params.runModel.client.config.provider,
      modelId: params.modelId,
    });

    let reasoningPartId = randomUUID();
    let segmentReasoning = "";
    let reasoningSourceOrder: number | undefined;
    const identity = {
      contextScopeId: params.contextScopeId,
      sessionId: params.sessionId,
      runId: params.runId,
      messageId: assistantMessage.id,
    };
    yield {
      type: "llm:start",
      ...identity,
      contextScopeId: params.contextScopeId,
      step,
      timestamp: Date.now(),
    };
    const finishReasoning = async (
      endReason: ReasoningEndReason,
    ): Promise<
      Extract<LifecycleEvent, { type: "llm:reasoning-end" }> | undefined
    > => {
      if (!segmentReasoning || reasoningState.ended) return undefined;
      reasoningState.ended = true;
      await this.displayReasoning.finish(reasoningPartId, endReason);
      return {
        type: "llm:reasoning-end",
        ...identity,
        partId: reasoningPartId,
        contextScopeId: params.contextScopeId,
        content: segmentReasoning,
        endReason,
        step,
        timestamp: Date.now(),
      };
    };
    // The client measures attempts; the agent attributes them to this step.
    const stepRequest = (
      attempt: ModelRequestAttempt,
    ): AgentStepRequestRecord => {
      // streamResponse reports this as a ModelObservationError.
      if (params.runId === undefined)
        throw new Error("Attempt admission requires a request owner");
      return {
        ...attempt,
        ...(attempt.outcome === "success" && input.request.conversationChange
          ? { conversationChange: input.request.conversationChange }
          : {}),
        runId: params.runId,
        messageId: assistantMessage.id,
        step,
        purpose: "agent-step",
      };
    };
    try {
      for await (const response of streamResponse(
        requestClient,
        [...input.request.messages],
        {
          preparedSettings: input.request.settings,
          purpose: "agent-step",
          priorFailedAttempts: input.priorFailedAttempts,
          ...(currentRunInputs
            ? {
                beforeRequestAttempt: (attempt: ModelRequestAttempt) =>
                  currentRunInputs.admitRequestAttempt(
                    {
                      ...stepRequest(attempt),
                      inputIds: input.request.inputIds ?? [],
                    },
                    params.signal,
                  ),
              }
            : {}),
          ...(params.runId === undefined
            ? {}
            : {
                onRequestObservation: async (
                  fact: ModelRequestObservation,
                ): Promise<void> => {
                  const request = stepRequest(fact.request);
                  const saved = this.deps.messageManager.updateMessage(
                    assistantMessage.id,
                    { modelRequests: [request] },
                  );
                  this.activeModelRequests.set(request.requestId, {
                    request,
                    saved,
                  });
                  try {
                    await saved;
                    if (request.outcome === "success")
                      await params.currentRunInputs?.confirmRequestSuccess(
                        request.requestId,
                      );
                  } catch (error) {
                    this.activeModelRequests.delete(request.requestId);
                    throw error;
                  }
                  if (request.endedAt !== undefined)
                    this.activeModelRequests.delete(request.requestId);
                  if (fact.failure) {
                    emitDiagnostic(
                      this.deps.logger ?? NOOP_LOGGER,
                      modelRequestFailed,
                      {
                        operationId: request.requestId,
                        runId: request.runId,
                        entryId: assistantMessage.id,
                        sessionId: params.sessionId,
                        providerId: requestClient.config.provider,
                        modelId:
                          input.request.settings?.model ??
                          requestClient.config.model,
                        step,
                        attempt: request.attempt,
                        kind: fact.failure.kind,
                        statusCode: fact.failure.statusCode,
                        upstreamCode: fact.failure.upstreamCode,
                        upstreamType: fact.failure.upstreamType,
                        upstreamReason: fact.failure.upstreamReason,
                        upstreamId: fact.failure.upstreamId,
                        networkCode: fact.failure.networkCode,
                        retryScheduled: request.retryScheduled === true,
                        retryDelayMs: fact.failure.retryDelayMs,
                      },
                    );
                  }
                },
              }),
          reasoning: mergeReasoningIntent(params.reasoning),
          sessionId: params.promptCacheSessionId ?? params.sessionId,
          ...(params.contextScopeId === undefined
            ? {}
            : { contextScopeId: params.contextScopeId }),
          signal: params.signal,
          tools: input.request.tools,
        },
      )) {
        if (response.requestObservation) {
          const { type } = response.requestObservation;
          if (
            type === "request-ended" &&
            response.requestObservation.request.usage
          )
            observedUsage = response.requestObservation.request.usage;
          const request = stepRequest(response.requestObservation.request);
          const timestamp =
            type === "request-started"
              ? request.startedAt
              : type === "first-text"
                ? request.firstTextAt
                : request.endedAt;
          if (timestamp === undefined)
            throw new ModelObservationError(
              "Missing request observation timestamp",
            );
          yield {
            type:
              type === "request-started"
                ? "llm:request-started"
                : type === "first-text"
                  ? "llm:first-text"
                  : "llm:request-ended",
            ...identity,
            step,
            request,
            timestamp,
          };
          continue;
        }
        if (response.modelState) modelState = response.modelState;
        if (response.streamStopReason)
          streamStopReason = response.streamStopReason;
        if (response.tokenUsage) observedUsage = response.tokenUsage;
        if (response.retry) {
          if (params.recoveringWindow && observedUsage !== undefined)
            params.onRecoveryUsage(observedUsage);
          observedUsage = undefined;
          input.onRetry(response.retry.attempt);
          yield {
            type: "llm:retrying",
            attempt: response.retry.attempt,
            contextScopeId: params.contextScopeId,
            delayMs: response.retry.delayMs,
            maxRetries: response.retry.maxRetries,
            reason: response.retry.reason,
            sessionId: params.sessionId,
            step,
            timestamp: Date.now(),
          };
          continue;
        }
        if (response.reasoningTextDelta !== undefined) {
          const content =
            response.reasoningText ??
            `${previousReasoning}${response.reasoningTextDelta}`;
          if (reasoningState.ended) {
            reasoningPartId = randomUUID();
            segmentReasoning = "";
            reasoningState.ended = false;
            reasoningSourceOrder = undefined;
          }
          reasoningSourceOrder ??= ++this.sourceOrder;
          previousReasoning = content;
          segmentReasoning += response.reasoningTextDelta;
          await this.displayReasoning.update(
            {
              ...identity,
              partId: reasoningPartId,
              metadata: { sourceOrder: reasoningSourceOrder },
            },
            segmentReasoning,
          );
          yield {
            type: "llm:reasoning-delta",
            runId: params.runId,
            partId: reasoningPartId,
            contextScopeId: params.contextScopeId,
            content: segmentReasoning,
            delta: response.reasoningTextDelta,
            messageId: assistantMessage.id,
            sessionId: params.sessionId,
            step,
            timestamp: Date.now(),
          };
        }
        const content = getTextContent(response.messageSnapshot);

        const toolSnapshot = JSON.stringify(
          response.messageSnapshot.toolCalls ?? [],
        );
        if (
          toolSnapshot !== previousToolSnapshot &&
          (response.messageSnapshot.toolCalls?.length ?? 0) > 0
        ) {
          const reasoningEnd = await finishReasoning("normal");
          if (reasoningEnd) yield reasoningEnd;
        }
        previousToolSnapshot = toolSnapshot;

        if (content !== "" && content !== previousContent) {
          const reasoningEnd = await finishReasoning("normal");
          if (reasoningEnd) yield reasoningEnd;
          const delta = content.startsWith(previousContent)
            ? content.slice(previousContent.length)
            : content;
          previousContent = content;

          if (assistantTextPart) {
            assistantTextPart = await this.deps.messageManager.updatePart(
              assistantTextPart.id,
              {
                text: content,
                delta,
              },
            );
          } else {
            assistantTextPart = await this.deps.messageManager.appendPart(
              assistantMessage.id,
              {
                type: "text",
                text: content,
                metadata: { sourceOrder: ++this.sourceOrder },
              },
            );
          }

          yield {
            type: "llm:delta",
            ...identity,
            partId: assistantTextPart.id,
            messageSnapshot: response.messageSnapshot,
            contextScopeId: params.contextScopeId,
            content,
            delta,
            sessionId: params.sessionId,
            step,
            timestamp: Date.now(),
          };
        }

        if (response.isComplete) {
          rawFinishReason = response.rawFinishReason;
          const reasoningEnd = await finishReasoning(
            params.signal?.aborted ||
              streamStopReason === "user_aborted" ||
              response.finishReason === "length"
              ? "interrupted"
              : response.finishReason === "content_filter"
                ? "failed"
                : "normal",
          );
          if (reasoningEnd) yield reasoningEnd;
          finalEvent = {
            type: "llm:complete",
            ...identity,
            partId: assistantTextPart?.id,
            messageSnapshot: response.messageSnapshot,
            contextScopeId: params.contextScopeId,
            finishReason: response.finishReason,
            parsedToolCalls: response.parsedToolCalls,
            sessionId: params.sessionId,
            step,
            timestamp: Date.now(),
            tokenUsage: response.tokenUsage,
          };
        }
      }
    } catch (error) {
      if (error instanceof ModelObservationError) throw error;
      if (isContextOverflowError(error)) params.onRecoveryUsage(observedUsage);
      const cause =
        error instanceof ProviderRetryExhaustedError ? error.cause : error;
      const interrupted =
        cause instanceof ProviderStreamInterruptedError &&
        cause.source !== "protocol";
      const reasoningEnd = await finishReasoning(
        params.signal?.aborted || interrupted ? "interrupted" : "failed",
      );
      if (reasoningEnd) yield reasoningEnd;
      await markAssistantMessageError(
        this.deps.messageManager,
        assistantMessage,
        error,
        error instanceof ProviderRetryExhaustedError &&
          interrupted &&
          previousContent !== ""
          ? { name: "MessageStreamInterruptedError" }
          : undefined,
      );
      throw error;
    }

    const reasoningEnd = await finishReasoning(
      params.signal?.aborted ||
        streamStopReason === "user_aborted" ||
        !finalEvent
        ? "interrupted"
        : "normal",
    );
    if (reasoningEnd) yield reasoningEnd;
    if (params.signal?.aborted || streamStopReason === "user_aborted") {
      streamStopReason = "user_aborted";
      finalEvent = undefined;
      modelState = undefined;
    } else if (finalEvent?.finishReason !== undefined) {
      // A final snapshot is a candidate until its generator exhausts normally.
      yield finalEvent;
    } else {
      finalEvent = undefined;
      modelState = undefined;
    }

    return {
      assistantMessage,
      modelState,
      textPart: assistantTextPart,
      streamStopReason,
      observedUsage,
      rawFinishReason: finalEvent && rawFinishReason,
      finalEvent,
      finalResponse: finalEvent
        ? (previousReasoning !== "" || modelState !== undefined) &&
          previousContent === ""
          ? ""
          : getTextContent(finalEvent.messageSnapshot)
        : previousContent,
      reasoning: previousReasoning === "" ? undefined : previousReasoning,
    };
  }

  private createTurnEndEvent(input: StepContext): LifecycleEvent {
    return {
      type: "turn:end",
      contextScopeId: input.contextScopeId,
      finishReason: input.finishReason,
      sessionId: input.sessionId,
      step: input.step,
      timestamp: Date.now(),
      toolResults: input.toolResults,
      usage: input.prepared.usage,
    };
  }

  private createContextPreparedEvent(input: {
    readonly contextScopeId?: string;
    readonly prepared: PreparedStep;
    readonly sessionId: string;
    readonly step: number;
  }): LifecycleEvent {
    return {
      type: "context:prepared",
      ...(input.prepared.composition === undefined
        ? {}
        : { composition: input.prepared.composition }),
      compaction: input.prepared.compaction,
      contextScopeId: input.contextScopeId,
      hasSummary: input.prepared.hasSummary,
      sessionId: input.sessionId,
      step: input.step,
      timestamp: Date.now(),
      usage: input.prepared.usage,
    };
  }

  private async *prepareStepWithProgress(
    input: PrepareStepInput & {
      readonly step: number;
      readonly runModel: LifecycleSessionParams["runModel"];
    },
  ): AsyncGenerator<LifecycleEvent, PreparedStep, void> {
    const { step, ...prepareInput } = input;
    let notifyCompactionStarted: () => void = () => undefined;
    const compactionStarted = new Promise<void>((resolve) => {
      notifyCompactionStarted = resolve;
    });
    const prepared = this.deps.contextManager.prepareStep({
      ...prepareInput,
      requestSettings: resolvePreparedRequestSettings(input.runModel.client, {
        modelId: input.modelId,
        reasoning: input.reasoning,
      }),
      modelOrigin: modelOriginFor(input.runModel, input.modelId),
      onCompactionStarted: notifyCompactionStarted,
    });
    const first = await Promise.race([
      compactionStarted.then(() => ({ kind: "compacting" as const })),
      prepared.then((value) => ({ kind: "prepared" as const, value })),
    ]);

    if (first.kind === "prepared") {
      return first.value;
    }

    yield {
      type: "context:compacting",
      contextScopeId: input.contextScopeId,
      sessionId: input.sessionId,
      step,
      timestamp: Date.now(),
    };
    return prepared;
  }

  private async appendToolParts(
    assistantMessage: CoreMessage | undefined,
    toolCalls: readonly ResolvedToolCall[],
    tokenUsage?: TokenUsage,
  ): Promise<Map<string, ToolPart>> {
    const toolParts = new Map<string, ToolPart>();
    if (assistantMessage?.role !== "assistant") {
      return toolParts;
    }

    for (const [index, toolCall] of toolCalls.entries()) {
      const metadata =
        index === 0 ? createTokenUsageMetadata(tokenUsage) : undefined;
      const part = await this.deps.messageManager.appendPart(
        assistantMessage.id,
        {
          type: "tool",
          callId: toolCall.id,
          metadata: { ...metadata, sourceOrder: ++this.sourceOrder },
          state: {
            input: toolCall.arguments,
            raw: toolCall.rawArguments,
            status: "pending",
          },
          tool: toolCall.name,
        },
      );
      if (isToolPart(part)) {
        toolParts.set(toolCall.id, part);
      }
    }

    return toolParts;
  }

  private async *executeToolCalls(input: {
    readonly assistantMessage?: CoreMessage;
    readonly params: ModelStepParams;
    readonly step: number;
    readonly toolCalls: readonly ResolvedToolCall[];
    readonly toolParts: Map<string, ToolPart>;
    readonly onDeliveryError: (error: Error) => void;
  }): AsyncGenerator<LifecycleEvent, ToolCallResult[], void> {
    const messageId = input.assistantMessage?.id;
    if (!messageId || input.toolParts.size !== input.toolCalls.length)
      throw new ToolDeliveryError(new Error("Missing tool message part"));
    const controller = new AbortController();
    const signal = input.params.signal
      ? AbortSignal.any([input.params.signal, controller.signal])
      : controller.signal;
    const queue = new ToolBatchEventQueue();
    const modelOrigin = modelOriginFor(
      input.params.runModel,
      input.params.modelId,
    );
    const declared = input.params.runModel.mediaCapabilities;
    const mediaCapabilities =
      this.deps.mediaRejections?.effectiveCapabilities(modelOrigin, declared) ??
      declared;
    const requests: ToolCallRequest[] = input.toolCalls.map((toolCall) => ({
      callId: toolCall.id,
      runId: input.params.runId,
      configScope: input.params.configScope,
      contextScopeId: input.params.contextScopeId,
      environment: input.params.environment,
      mediaCapabilities,
      mediaProtocol: modelOrigin.protocol,
      agentName: input.params.agent,
      isSubagent: input.params.isSubagent,
      messageId,
      params: toolCall.arguments,
      sessionId: input.params.sessionId,
      signal,
      toolName: toolCall.name,
      ...(toolCall.parseError === undefined
        ? {}
        : {
            parseError: toolCall.parseError,
            rawArgumentsExcerpt: toolCall.rawArgumentsExcerpt,
          }),
    }));
    const save = async (
      request: ToolCallRequest,
      execution: ToolExecutionObservation,
      result?: ToolCallResult,
    ): Promise<void> => {
      const partId = input.toolParts.get(request.callId)?.id;
      const part = partId
        ? await this.deps.messageManager.getPart(partId)
        : undefined;
      if (
        !part ||
        !isToolPart(part) ||
        part.sessionId !== request.sessionId ||
        part.messageId !== request.messageId
      )
        throw new Error("Tool message part is missing");
      const previous = part.metadata?.execution;
      // Late cleanup belongs to this original row and never overwrites a result.
      const observation =
        previous?.phase === "ended"
          ? { ...previous, cleanup: execution.cleanup ?? previous.cleanup }
          : { ...previous, ...execution };
      await this.deps.messageManager.updatePart(part.id, {
        metadata: { ...part.metadata, execution: observation },
        ...(result
          ? { state: resultToToolState(result, request.params) }
          : execution.phase === "executing" && previous?.phase !== "ended"
            ? { state: { status: "running" as const, input: request.params } }
            : {}),
      });
    };
    const eventBase = (
      request: ToolCallRequest,
    ): Omit<
      Extract<LifecycleEvent, { type: "tool:state" }>,
      "type" | "execution"
    > => ({
      runId: request.runId,
      messageId: request.messageId,
      partId: input.toolParts.get(request.callId)?.id,
      callId: request.callId,
      contextScopeId: request.contextScopeId,
      params: request.params,
      sessionId: request.sessionId,
      step: input.step,
      timestamp: Date.now(),
      toolName: request.toolName,
    });
    const batch = this.deps.toolScheduler.executeBatch({
      calls: requests,
      observer: {
        onDeliveryError: (_request, error) => {
          input.onDeliveryError(error);
        },
        onCallState: async (request, execution) => {
          await save(request, execution);
          queue.push({
            type: "tool:state",
            ...eventBase(request),
            execution,
          });
        },
        onCallSettled: async (request, _index, result) => {
          if (!result.execution)
            throw new Error("Missing terminal tool observation");
          await save(request, result.execution, result);
          queue.push({ type: "tool:result", ...eventBase(request), result });
        },
      },
    });
    void batch.then(
      () => {
        queue.close();
      },
      (error: unknown) => {
        queue.fail(error);
      },
    );
    let completed = false;
    try {
      yield* queue.events();
      const results = await batch;
      completed = true;
      return results;
    } finally {
      if (!completed) controller.abort();
      queue.close();
    }
  }
}

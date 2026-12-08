import type { ContextModel } from "../run-model.js";
import { formatEnvironmentDate } from "../system-prompt/layers/environment.js";
import { setTimeout as sleep } from "node:timers/promises";
import { emitDiagnostic, NOOP_LOGGER } from "../../observability/logger.js";
import {
  contextSummaryUnused,
  type UnusedSummaryReason,
} from "../../observability/events.js";
import { estimateHistoryForCompaction } from "./compaction-policy.js";
import { resolveSubagentHandoffDirectory } from "../../services/reminder/environment.js";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_COMPACTION_THRESHOLDS,
  KEEP_RECENT_TOKENS,
  SUMMARY_BODY_TOKENS,
  MAX_SUMMARY_PROVIDER_ATTEMPTS,
  SUMMARY_AGENT_NAME,
} from "./constants.js";
import type { CompactionThresholds } from "./constants.js";
import { buildCompressionPrompt } from "./compression-prompt.js";
import { projectConversation } from "./conversation-projection.js";
import { ContextEvent } from "./events.js";
import {
  extractFileOps,
  fitFileOps,
  type PersistedFileOps,
} from "./file-ops.js";
import { isActivePart } from "./filters.js";
import { resolveHistoryMedia, partMedia } from "./session-media-projection.js";
import { serializeForLlm, serializeHistoryMessages } from "./serializer.js";
import { createScopedExclusiveLane } from "./scoped-exclusive-lane.js";
import { selectUserTrail, type UserTrail } from "./user-trail.js";
import {
  isSummaryMessage,
  partitionSummary,
  summaryUserTrailText,
} from "./summary.js";
import {
  estimateContextOccupancyComposition,
  estimatePreparedRequestHeuristic,
} from "./token-estimation.js";
import {
  decideCompactionRung,
  findCutPoint,
  historyGroups,
  getContextUsage,
} from "./compaction-policy.js";
import {
  isScopedSessionKeyForSession,
  scopedSessionKey,
} from "../../utils/scoped-session.js";
import type {
  AssembledContext,
  CompactOptions,
  CompactResult,
  CompactStatus,
  CompressionResult,
  ContextAssemblyOptions,
  ContextManager,
  ContextManagerOptions,
  ContextUsage,
  AgentRunPromptSnapshot,
  CreateRunPromptSnapshotInput,
  PreparedModelRequest,
  PreparedStep,
  PrepareStepInput,
  TokenCounter,
} from "./types.js";
import type { PreparedRequestSettings } from "ohbaby-llm";
import type { SummaryRequestRecord } from "../message/types.js";
import { isContextOverflowError } from "ohbaby-llm";
import {
  isRetryableProviderError,
  ProviderRetryExhaustedError,
  ProviderStreamInterruptedError,
  nextRetryDelayMs,
  DEFAULT_PROVIDER_RETRY_POLICY,
} from "ohbaby-llm";
import {
  modelProfileRouteKey,
  UNKNOWN_MEDIA_CAPABILITIES,
  type MediaCapabilities,
  type ModelMessage,
  type ModelOrigin,
} from "ohbaby-llm";
import {
  SYSTEM_REMINDER_KIND,
  renderReminderText,
  type MessageWithParts,
  type Part,
} from "../message/index.js";
import type { ReminderDraft } from "../../services/reminder/index.js";
import { arrangeReminderHistory } from "./reminder-history.js";

export {
  decideCompactionRung,
  findCutPoint,
  getContextUsage,
} from "./compaction-policy.js";
export type { CompactionRung, ContextCutPoint } from "./compaction-policy.js";

const CALIBRATION_EMA_ALPHA = 0.5;
const CALIBRATION_FACTOR_MIN = 0.5;
const CALIBRATION_FACTOR_MAX = 3.0;
const MAX_MEDIA_REJECTION_ROUTES = 128;

function mediaRouteKey(origin: ModelOrigin): string {
  return modelProfileRouteKey(
    {
      model: origin.model,
      interfaceProvider: origin.protocol,
      baseUrl: origin.endpoint,
    },
    origin.provider,
  );
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object" || seen.has(value)) {
    return value;
  }
  seen.add(value);
  for (const nested of Object.values(value)) {
    deepFreeze(nested, seen);
  }
  return Object.freeze(value);
}

type SummaryCandidate =
  | CompressionResult
  | {
      readonly status: "candidate";
      readonly compactionId: string;
      readonly modelOrigin?: AssembledContext["modelOrigin"];
      readonly activeReasoningByMessageId?: ReadonlyMap<string, string>;
      readonly preparedRequest: PreparedModelRequest;
      readonly userTrail?: UserTrail;
      readonly sourceHistory: readonly MessageWithParts[];
      readonly media?: AssembledContext["media"];
      readonly expectedMessages: readonly MessageWithParts[];
      readonly historyToCompress: readonly MessageWithParts[];
      readonly compactedPartSnapshot: readonly Part[];
      readonly keptIds: readonly string[];
      readonly protectedInputIds: readonly string[];
      readonly readIds: readonly string[];
      readonly omittedPartIds: readonly string[];
      readonly summaryBody: string;
      readonly fileOps: PersistedFileOps;
      readonly newTokens: number;
      readonly originalTokens: number;
      readonly savedTokens: number;
      readonly snapshot: string;
      readonly summaryMessageId: string;
      readonly requests: readonly SummaryRequestRecord[];
    };

type CommittableSummaryCandidate = Extract<
  SummaryCandidate,
  { readonly status: "candidate" }
>;

/** A protected user message keeps its durable ID while traveling outside compressible history. */
interface RequestTail {
  readonly messages: readonly ModelMessage[];
  readonly firstSteer?: { readonly messageId: string; readonly offset: number };
}

interface CompactionRequest {
  readonly manual?: boolean;
  readonly instructions?: string;
  readonly promptCacheSessionId?: string;
  readonly request: PreparedModelRequest;
  readonly reasoning?: PrepareStepInput["reasoning"];
  readonly tailDirectives?: RequestTail;
  readonly assembled: AssembledContext;
  readonly usageBefore: ContextUsage;
  readonly modelId: string;
  readonly onCompactionStarted?: () => void;
  readonly tools: PrepareStepInput["tools"];
  readonly force: boolean;
  readonly sessionId: string;
  readonly signal?: AbortSignal;
  readonly contextScopeId?: string;
  readonly activeReasoningByMessageId?: ReadonlyMap<string, string>;
  readonly isSubagent: boolean;
}

type AcceptedCompactionRequest = CompactionRequest & {
  readonly attemptId: string;
};

interface CompactionFloor {
  readonly tokens: number;
  readonly capacity: string;
}

interface CompactionOutcome {
  readonly status: CompactStatus;
  readonly compression?: CompressionResult;
  readonly usageBefore: ContextUsage;
  readonly usageAfter: ContextUsage;
  readonly projectedContext: AssembledContext;
  readonly error?: string;
}

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "APIUserAbortError")
  );
}

function scopedEventIdentity(
  sessionId: string,
  contextScopeId: string | undefined,
): { readonly contextScopeId?: string; readonly sessionId: string } {
  return {
    ...(contextScopeId === undefined ? {} : { contextScopeId }),
    sessionId,
  };
}

function terminalOutcomeForCompaction(
  outcome: CompactionOutcome,
): "failed" | "inflated" | "skipped" | "success" {
  if (outcome.status === "failed") {
    return "failed";
  }
  if (outcome.status === "inflated") {
    return "inflated";
  }
  if (outcome.status === "compacted") {
    return "success";
  }
  return "skipped";
}

function tokenCount(
  tokenCounter: Pick<TokenCounter, "estimateTokens">,
  content: string,
): number {
  return Math.max(0, tokenCounter.estimateTokens(content));
}

function skippedReasonForCompression(
  compression: CompressionResult,
): "inflated" | "stale" | "too-short" | undefined {
  if (compression.status === "inflated") {
    return "inflated";
  }
  if (compression.status === "skipped") {
    return compression.reason;
  }
  return undefined;
}

function getActiveHistory(
  history: readonly MessageWithParts[],
): MessageWithParts[] {
  const active = history.flatMap((message) => {
    const parts = message.parts.filter(isActivePart);
    if (parts.length === 0) {
      return [];
    }

    return [{ info: message.info, parts }];
  });

  const { summaries, nonSummary } = partitionSummary(active);
  if (summaries.length === 0) {
    return active;
  }

  return [...summaries, ...nonSummary];
}

function markCompactedParts(
  history: readonly MessageWithParts[],
  compactedPartIds: ReadonlySet<string>,
  compactedAt: number | undefined,
): readonly MessageWithParts[] {
  if (compactedPartIds.size === 0 || compactedAt === undefined) {
    return history;
  }

  return history.map((message) => ({
    info: message.info,
    parts: message.parts.map((part) => {
      if (compactedPartIds.has(part.id)) {
        return { ...part, time: { ...part.time, compacted: compactedAt } };
      }
      return part;
    }),
  }));
}

function compactedPartIdsFromHistory(
  history: readonly MessageWithParts[],
): ReadonlySet<string> {
  return new Set(
    history.flatMap((message) => message.parts.map((part) => part.id)),
  );
}

export function createContextManager(
  options: ContextManagerOptions,
): ContextManager {
  const now = options.now ?? Date.now;
  const compactionThresholds: CompactionThresholds = {
    ...DEFAULT_COMPACTION_THRESHOLDS,
    ...options.compactionThresholds,
    ...(options.compressionThreshold === undefined
      ? {}
      : { summary: options.compressionThreshold }),
  };
  const summaryAgentName = options.summaryAgentName ?? SUMMARY_AGENT_NAME;
  const mutationLane = createScopedExclusiveLane();
  const scopes = new Map<
    string,
    {
      readonly models: WeakMap<
        ContextModel,
        { calibrationFactor?: number; compactionFloor?: CompactionFloor }
      >;
      executionModel?: ContextModel;
      inspectionModel?: ContextModel;
    }
  >();
  const boundManagers = new WeakMap<
    ContextModel,
    ReturnType<typeof bindModel>
  >();
  // Unlike model bindings, these facts survive new client/model objects on later turns.
  const mediaRejections = new Map<string, Set<keyof MediaCapabilities>>();

  function recordMediaRejection(
    origin: ModelOrigin,
    kind: keyof MediaCapabilities,
  ): void {
    const key = mediaRouteKey(origin);
    const rejections =
      mediaRejections.get(key) ?? new Set<keyof MediaCapabilities>();
    rejections.add(kind);
    mediaRejections.delete(key);
    mediaRejections.set(key, rejections);
    if (mediaRejections.size > MAX_MEDIA_REJECTION_ROUTES) {
      const oldest = mediaRejections.keys().next().value;
      if (oldest !== undefined) mediaRejections.delete(oldest);
    }
  }

  function effectiveMediaCapabilities(
    origin: ModelOrigin | undefined,
    capabilities: MediaCapabilities | undefined,
  ): MediaCapabilities | undefined {
    const rejected = origin && mediaRejections.get(mediaRouteKey(origin));
    if (!rejected) return capabilities;
    const effective = { ...(capabilities ?? UNKNOWN_MEDIA_CAPABILITIES) };
    for (const kind of rejected) effective[kind] = "unsupported";
    return effective;
  }

  function scopeState(key: string): NonNullable<ReturnType<typeof scopes.get>> {
    let scope = scopes.get(key);
    if (!scope) {
      scope = { models: new WeakMap() };
      scopes.set(key, scope);
    }
    return scope;
  }

  function modelState(
    key: string,
    model: ContextModel,
  ): { calibrationFactor?: number; compactionFloor?: CompactionFloor } {
    const scope = scopeState(key);
    let state = scope.models.get(model);
    if (!state) {
      state = {};
      scope.models.set(model, state);
    }
    return state;
  }

  function forModel(
    runModel: ContextModel,
    sessionId: string,
    contextScopeId: string | undefined,
    mode: "executionModel" | "inspectionModel",
  ): ReturnType<typeof bindModel> {
    const key = scopedSessionKey({ sessionId, contextScopeId });
    const scope = scopeState(key);
    if (
      scope[mode] !== undefined &&
      scope[mode] !== runModel &&
      (mode === "executionModel" || scope.executionModel !== runModel)
    ) {
      // Reset only the newly selected model. The old execution may still
      // receive provider feedback or finish a summary while it is in flight.
      // Inspecting that execution again must preserve its calibration and floor.
      scope.models.set(runModel, {});
    }
    scope[mode] = runModel;
    let manager = boundManagers.get(runModel);
    if (!manager) {
      manager = bindModel(options, runModel, {
        effectiveMediaCapabilities,
        now,
        compactionThresholds,
        summaryAgentName,
        mutationLane,
        getCalibrationFactor: (id, scopeId): number =>
          modelState(
            scopedSessionKey({ sessionId: id, contextScopeId: scopeId }),
            runModel,
          ).calibrationFactor ?? 1,
        getCompactionFloor: (key): CompactionFloor | undefined =>
          modelState(key, runModel).compactionFloor,
        setCompactionFloor: (key, floor): void => {
          modelState(key, runModel).compactionFloor = floor;
        },
        updateCalibrationFactor,
        disposeScope,
        disposeSession,
      });
      boundManagers.set(runModel, manager);
    }
    return manager;
  }

  function updateCalibrationFactor(
    sessionId: string,
    actualInputTokens: number,
    sentHeuristic: number,
    contextScopeId: string | undefined,
    runModel: ContextModel,
  ): void {
    if (
      sentHeuristic <= 0 ||
      !Number.isFinite(sentHeuristic) ||
      !Number.isFinite(actualInputTokens)
    )
      return;
    const clamped = Math.min(
      CALIBRATION_FACTOR_MAX,
      Math.max(CALIBRATION_FACTOR_MIN, actualInputTokens / sentHeuristic),
    );
    const state = modelState(
      scopedSessionKey({ sessionId, contextScopeId }),
      runModel,
    );
    state.calibrationFactor =
      CALIBRATION_EMA_ALPHA * clamped +
      (1 - CALIBRATION_EMA_ALPHA) * (state.calibrationFactor ?? 1);
  }

  function disposeSession(sessionId: string): void {
    for (const key of scopes.keys()) {
      if (isScopedSessionKeyForSession(key, sessionId)) scopes.delete(key);
    }
  }

  function disposeScope(sessionId: string, contextScopeId: string): void {
    scopes.delete(scopedSessionKey({ sessionId, contextScopeId }));
  }

  return {
    recordMediaRejection,
    effectiveMediaCapabilities,
    assemble(
      sessionId,
      directory,
      input,
    ): ReturnType<ContextManager["assemble"]> {
      return forModel(
        input.runModel,
        sessionId,
        input.contextScopeId,
        "inspectionModel",
      ).assemble(sessionId, directory, input);
    },
    createRunPromptSnapshot(
      input,
    ): ReturnType<ContextManager["createRunPromptSnapshot"]> {
      return forModel(
        input.runModel,
        input.sessionId,
        input.contextScopeId,
        "executionModel",
      ).createRunPromptSnapshot(input);
    },
    getUsage(input): ReturnType<ContextManager["getUsage"]> {
      return forModel(
        input.runModel,
        input.context.sessionId,
        input.context.contextScopeId,
        "inspectionModel",
      ).getUsage(input);
    },
    compact(sessionId, input): ReturnType<ContextManager["compact"]> {
      return forModel(
        input.runModel,
        sessionId,
        input.contextScopeId,
        "executionModel",
      ).compact(sessionId, input);
    },
    prepareStep(input): ReturnType<ContextManager["prepareStep"]> {
      return forModel(
        input.runModel,
        input.sessionId,
        input.contextScopeId,
        "executionModel",
      ).prepareStep(input);
    },
    updateCalibrationFactor,
    disposeScope,
    disposeSession,
  };
}

function bindModel(
  options: ContextManagerOptions,
  runModel: ContextModel,
  state: {
    effectiveMediaCapabilities: ContextManager["effectiveMediaCapabilities"];
    now: () => number;
    compactionThresholds: CompactionThresholds;
    summaryAgentName: string;
    getCompactionFloor: (key: string) => CompactionFloor | undefined;
    setCompactionFloor: (key: string, floor: CompactionFloor) => void;
    mutationLane: ReturnType<typeof createScopedExclusiveLane>;
    getCalibrationFactor: (
      sessionId: string,
      contextScopeId?: string,
    ) => number;
    updateCalibrationFactor: ContextManager["updateCalibrationFactor"];
    disposeScope: ContextManager["disposeScope"];
    disposeSession: ContextManager["disposeSession"];
  },
): Omit<ContextManager, "recordMediaRejection" | "effectiveMediaCapabilities"> {
  const {
    effectiveMediaCapabilities,
    now,
    compactionThresholds,
    summaryAgentName,
    getCompactionFloor,
    setCompactionFloor,
    mutationLane,
    getCalibrationFactor,
    updateCalibrationFactor,
    disposeScope,
    disposeSession,
  } = state;
  function assembleModelRequest(input: {
    readonly requestSettings?: PreparedRequestSettings;
    readonly inputIds?: readonly string[];
    readonly tailDirectives?: RequestTail;
    readonly context: AssembledContext;
    readonly activeReasoningByMessageId?: ReadonlyMap<string, string>;
    readonly isSubagent: boolean;
    readonly tools: PrepareStepInput["tools"];
  }): PreparedModelRequest {
    const ranges = input.requestSettings?.conversationCapabilities
      ? new Map<string, { before: number; after: number }>()
      : undefined;
    const messages = serializeForLlm({
      media: input.context.media,
      messageRanges: ranges,
      activeReasoningByMessageId: input.activeReasoningByMessageId,
      history: input.context.history,
      modelOrigin: input.context.modelOrigin,
      systemPrompt: input.context.systemPrompt,
    });
    const conversation =
      !input.isSubagent && ranges
        ? projectConversation({
            entryId: runModel.entryId,
            origin: input.context.modelOrigin,
            settings: input.requestSettings,
            history: input.context.history,
            ranges,
            pendingSteer: input.tailDirectives?.firstSteer && {
              messageId: input.tailDirectives.firstSteer.messageId,
              beforeMessage:
                messages.length + input.tailDirectives.firstSteer.offset,
            },
            tools: input.tools,
          })
        : undefined;
    const request: PreparedModelRequest = structuredClone({
      ...(conversation ? { conversationChange: conversation.change } : {}),
      ...(input.requestSettings === undefined
        ? {}
        : {
            settings: {
              ...input.requestSettings,
              ...(conversation
                ? { conversationProjection: conversation.projection }
                : {}),
            },
          }),
      ...(input.inputIds === undefined ? {} : { inputIds: input.inputIds }),
      messages:
        input.tailDirectives === undefined
          ? messages
          : [...messages, ...input.tailDirectives.messages],
      tools: input.tools === undefined ? undefined : [...input.tools],
    });
    return deepFreeze(request);
  }

  function measureUsage(
    request: PreparedModelRequest,
    input: {
      readonly modelId: string;
      readonly sessionId: string;
      readonly contextScopeId?: string;
    },
  ): { readonly sentHeuristic: number; readonly usage: ContextUsage } {
    const sentHeuristic = estimatePreparedRequestHeuristic(
      request,
      runModel.tokenCounter,
    );
    const currentTokens = Math.round(
      sentHeuristic *
        getCalibrationFactor(input.sessionId, input.contextScopeId),
    );
    return {
      sentHeuristic,
      usage: getContextUsage(
        currentTokens,
        input.modelId,
        runModel.tokenCounter,
        request.settings?.maxTokens,
      ),
    };
  }

  function measureContext(input: {
    readonly requestSettings?: PreparedRequestSettings;
    readonly inputIds?: readonly string[];
    readonly tailDirectives?: RequestTail;
    readonly context: AssembledContext;
    readonly modelId: string;
    readonly activeReasoningByMessageId?: ReadonlyMap<string, string>;
    readonly isSubagent: boolean;
    readonly tools: PrepareStepInput["tools"];
  }): {
    readonly request: PreparedModelRequest;
    readonly sentHeuristic: number;
    readonly usage: ContextUsage;
  } {
    const request = assembleModelRequest({
      requestSettings: input.requestSettings,
      inputIds: input.inputIds,
      tailDirectives: input.tailDirectives,
      activeReasoningByMessageId: input.activeReasoningByMessageId,
      context: input.context,
      isSubagent: input.isSubagent,
      tools: input.tools,
    });
    const measurement = measureUsage(request, {
      modelId: input.modelId,
      sessionId: input.context.sessionId,
      contextScopeId: input.context.contextScopeId,
    });
    if (options.onRequestMeasured !== undefined) {
      try {
        options.onRequestMeasured(structuredClone(request));
      } catch (error) {
        options.onWarning?.("Unable to record context measurement", error);
      }
    }
    return {
      request,
      ...measurement,
    };
  }

  function assembleFromRawHistory(input: {
    readonly initiatingUserMessageId?: string;
    readonly media?: AssembledContext["media"];
    readonly assembledAt: number;
    readonly modelOrigin?: AssembledContext["modelOrigin"];
    readonly isSubagent: boolean;
    readonly rawHistory: readonly MessageWithParts[];
    readonly activeReasoningByMessageId?: ReadonlyMap<string, string>;
    readonly sessionId: string;
    readonly contextScopeId?: string;
    readonly systemPrompt: string;
  }): AssembledContext {
    const history = arrangeReminderHistory(
      getActiveHistory(input.rawHistory),
      input.activeReasoningByMessageId,
      input.modelOrigin,
    );

    return {
      systemPrompt: input.systemPrompt,
      ...(input.media ? { media: input.media } : {}),
      ...(input.initiatingUserMessageId
        ? { initiatingUserMessageId: input.initiatingUserMessageId }
        : {}),
      fullHistory: input.rawHistory,
      modelOrigin: input.modelOrigin,
      history,
      hasSummary: history.some(isSummaryMessage),
      isSubagent: input.isSubagent,
      assembledAt: input.assembledAt,
      contextScopeId: input.contextScopeId,
      sessionId: input.sessionId,
    };
  }

  async function assemble(
    sessionId: string,
    directory: string,
    input: ContextAssemblyOptions,
  ): Promise<AssembledContext> {
    const [systemPrompt, rawHistory] = await Promise.all([
      input.promptSnapshot?.systemPrompt ??
        options.systemPromptProvider.build({
          agentName: input.agentName,
          contextScopeId: input.contextScopeId,
          sessionId,
          directory,
          projectRoot: input.projectRoot,
          configScope: input.configScope,
          isSubagent: input.isSubagent,
          toolNames: input.toolNames,
        }),
      loadModelHistory(sessionId, {
        contextScopeId: input.contextScopeId,
      }),
    ]);
    return assembleFromRawHistory({
      initiatingUserMessageId: input.promptSnapshot?.initiatingUserMessageId,
      media: await resolveHistoryMedia(
        getActiveHistory(rawHistory),
        sessionId,
        options.resolveStorageOwnerId,
        effectiveMediaCapabilities(
          input.modelOrigin,
          runModel.mediaCapabilities,
        ),
        input.promptSnapshot?.initiatingUserMessageId,
        input.modelOrigin?.protocol ?? runModel.mediaProtocol,
      ),
      modelOrigin: input.modelOrigin,
      activeReasoningByMessageId: input.activeReasoningByMessageId,
      assembledAt: now(),
      contextScopeId: input.contextScopeId,
      rawHistory,
      sessionId,
      systemPrompt,
      isSubagent: input.isSubagent,
    });
  }

  async function loadModelHistory(
    sessionId: string,
    scope: { readonly contextScopeId: string | undefined },
  ): Promise<readonly MessageWithParts[]> {
    const history = await options.messageManager.listBySession(
      sessionId,
      scope,
    );
    // A missing runtime ledger cannot safely infer whether these messages were sent.
    return options.filterModelHistory
      ? options.filterModelHistory(history)
      : history.filter((message) => message.info.runtimeInput === undefined);
  }

  async function createRunPromptSnapshot(
    input: CreateRunPromptSnapshotInput,
  ): Promise<AgentRunPromptSnapshot> {
    const systemPrompt = await options.systemPromptProvider.build(input);
    let environment: AgentRunPromptSnapshot["environment"];
    try {
      environment =
        await options.systemPromptProvider.detectEnvironment?.(input);
    } catch {
      // Optional environment detection must not prevent a run from preparing.
    }
    return deepFreeze({
      ...(input.initiatingUserMessageId
        ? { initiatingUserMessageId: input.initiatingUserMessageId }
        : {}),
      systemPrompt,
      ...(environment === undefined ? {} : { environment }),
    });
  }

  function summaryRequest(
    request: PreparedModelRequest,
    bodyTokens = SUMMARY_BODY_TOKENS,
    instructions?: string,
  ): PreparedModelRequest {
    const reasoning = request.settings?.reasoning;
    const maxTokens =
      reasoning?.budgetTokens !== undefined
        ? bodyTokens + reasoning.budgetTokens
        : reasoning === undefined ||
            reasoning.mode === "none" ||
            reasoning.mode === "disabled"
          ? bodyTokens
          : bodyTokens + SUMMARY_BODY_TOKENS;
    return deepFreeze({
      ...request,
      ...(request.settings === undefined
        ? {}
        : { settings: { ...request.settings, maxTokens } }),
      messages: [
        ...request.messages,
        {
          role: "user" as const,
          content: buildCompressionPrompt(instructions),
        },
      ],
    });
  }

  function summaryUsage(
    request: PreparedModelRequest,
    identity: {
      readonly modelId: string;
      readonly sessionId: string;
      readonly contextScopeId?: string;
    },
  ): ContextUsage {
    const currentTokens = Math.round(
      estimatePreparedRequestHeuristic(request, runModel.tokenCounter) *
        getCalibrationFactor(identity.sessionId, identity.contextScopeId),
    );
    return getContextUsage(
      currentTokens,
      identity.modelId,
      runModel.tokenCounter,
      request.settings?.maxTokens ?? SUMMARY_BODY_TOKENS,
    );
  }

  function isRetryableSummaryError(error: unknown): boolean {
    if (isAbortError(error) || isContextOverflowError(error)) return false;
    if (error instanceof ProviderRetryExhaustedError)
      return isRetryableSummaryError(error.cause);
    if (error instanceof ProviderStreamInterruptedError)
      return error.source === "transport";
    return isRetryableProviderError(error);
  }

  function fitsRequest(
    usage: ContextUsage,
    requestedOutputTokens?: number,
  ): boolean {
    return (
      usage.currentTokens +
        (requestedOutputTokens ?? usage.reservedOutputTokens ?? 0) +
        (usage.safetyMarginTokens ?? 0) <=
      usage.contextLimit
    );
  }

  function imageSnapshotPaths(history: readonly MessageWithParts[]): string[] {
    const paths = new Set<string>();
    for (const message of history) {
      for (const part of message.parts) {
        for (const ref of partMedia(part)) {
          if (ref.mimeType.startsWith("image/")) paths.add(ref.path);
        }
        if (part.type === "text" && isSummaryMessage(message)) {
          const prior = part.metadata?.imageSnapshots;
          if (Array.isArray(prior))
            for (const path of prior)
              if (typeof path === "string") paths.add(path);
        }
      }
    }
    return [...paths];
  }

  function candidateText(
    body: string,
    fileText: string,
    snapshots: readonly string[],
    omittedPartIds: readonly string[],
  ): string {
    const fileSummary = fileText ? body.trimEnd() + fileText : body;
    const text = snapshots.length
      ? [
          fileSummary,
          "<image-snapshots>",
          ...snapshots,
          "</image-snapshots>",
        ].join("\n")
      : fileSummary;
    return omittedPartIds.length === 0
      ? text
      : `${text}\n\n[Capacity limit: ${String(omittedPartIds.length)} earlier parts were omitted without being summarized.]`;
  }

  function reviseCandidate(
    candidate: CommittableSummaryCandidate,
    keptIds: readonly string[],
    readIds = candidate.readIds,
    summaryBody = candidate.summaryBody,
    fitsProjection?: (value: CommittableSummaryCandidate) => boolean,
  ): CommittableSummaryCandidate {
    const kept = new Set(keptIds);
    const read = new Set(readIds);
    const historyToCompress = candidate.sourceHistory.filter(
      (message) => isSummaryMessage(message) || !kept.has(message.info.id),
    );
    const compactedPartSnapshot = historyToCompress.flatMap(
      (message) => message.parts,
    );
    const omittedPartIds = historyToCompress
      .filter(
        (message) => !isSummaryMessage(message) && !read.has(message.info.id),
      )
      .flatMap((message) => message.parts.map((part) => part.id));
    const images = imageSnapshotPaths(historyToCompress);
    const originalTokens = estimateHistoryForCompaction(
      historyToCompress,
      runModel.tokenCounter,
      candidate.modelOrigin,
      candidate.activeReasoningByMessageId,
      candidate.media,
    );
    function render({
      fileOps,
      renderedText,
    }: ReturnType<typeof extractFileOps>): CommittableSummaryCandidate {
      const snapshot = candidateText(
        summaryBody,
        renderedText,
        images,
        omittedPartIds,
      );
      const newTokens = tokenCount(runModel.tokenCounter, snapshot);
      return {
        ...candidate,
        historyToCompress,
        compactedPartSnapshot,
        keptIds,
        readIds,
        omittedPartIds,
        summaryBody,
        fileOps,
        snapshot,
        originalTokens,
        newTokens,
        savedTokens: originalTokens - newTokens,
      };
    }
    // Only mandatory host text reserves model output. Fit file tags once the body is known.
    if (!summaryBody)
      return render({ fileOps: candidate.fileOps, renderedText: "" });
    const full = extractFileOps(historyToCompress);
    const fits = (value: CommittableSummaryCandidate): boolean =>
      value.newTokens <= SUMMARY_BODY_TOKENS &&
      (fitsProjection?.(value) ?? true);
    const initial = render(full);
    if (!full.renderedText || fits(initial)) return initial;
    let best = render(fitFileOps(full.fileOps, 0));
    if (!fits(best)) return best;
    // Search the actual rendered byte budget, measuring complete snapshots with the
    // model counter and (for ordinary requests) the real projected request.
    let low = 1;
    let high = Buffer.byteLength(full.renderedText) - 1;
    while (low <= high) {
      const bytes = Math.floor((low + high) / 2);
      const trial = render(fitFileOps(full.fileOps, bytes));
      if (fits(trial)) {
        best = trial;
        low = bytes + 1;
      } else high = bytes - 1;
    }
    return best;
  }

  function requestForSummaryHistory(
    req: AcceptedCompactionRequest,
    history: readonly MessageWithParts[],
    bodyTokens: number,
  ): PreparedModelRequest {
    const context = { ...req.assembled, history };
    return summaryRequest(
      assembleModelRequest({
        requestSettings: req.request.settings,
        inputIds: req.request.inputIds,
        tailDirectives: req.tailDirectives,
        activeReasoningByMessageId: req.activeReasoningByMessageId,
        context,
        isSubagent: req.isSubagent,
        tools: req.tools,
      }),
      bodyTokens,
      req.instructions,
    );
  }

  async function generateSummaryCandidate(
    req: AcceptedCompactionRequest,
    keepPreviousTrail: boolean,
  ): Promise<SummaryCandidate> {
    const sourceHistory = structuredClone(req.assembled.history);
    const { summaries, nonSummary } = partitionSummary(sourceHistory);
    const cut = findCutPoint({
      history: nonSummary,
      media: req.assembled.media,
      keepRecentTokens: KEEP_RECENT_TOKENS,
      modelOrigin: req.assembled.modelOrigin,
      activeReasoningByMessageId: req.activeReasoningByMessageId,
      tokenCounter: runModel.tokenCounter,
    });
    const hasOldTrail = summaries.some(
      (message) => !!summaryUserTrailText(message),
    );
    if (
      cut.firstKeptIndex === 0 &&
      summaries.length < 2 &&
      (!hasOldTrail || keepPreviousTrail)
    )
      return {
        status: "skipped",
        reason: "too-short",
        originalTokens: 0,
        newTokens: 0,
        savedTokens: 0,
      };
    const sourceIds = new Set(sourceHistory.map((message) => message.info.id));
    const expectedMessages = (
      await loadModelHistory(req.sessionId, {
        contextScopeId: req.contextScopeId,
      })
    ).filter((message) => sourceIds.has(message.info.id));
    if (
      JSON.stringify(
        arrangeReminderHistory(
          getActiveHistory(expectedMessages),
          req.activeReasoningByMessageId,
          req.assembled.modelOrigin,
        ),
      ) !== JSON.stringify(sourceHistory)
    )
      return {
        status: "failed",
        error: "Context changed before summary preparation",
        originalTokens: 0,
        newTokens: 0,
        savedTokens: 0,
      };
    const requests: SummaryRequestRecord[] = [];
    let candidate: CommittableSummaryCandidate = {
      status: "candidate",
      compactionId: req.attemptId,
      preparedRequest: req.request,
      modelOrigin: req.assembled.modelOrigin,
      activeReasoningByMessageId: req.activeReasoningByMessageId,
      sourceHistory,
      media: req.assembled.media,
      expectedMessages: structuredClone(expectedMessages),
      historyToCompress: [],
      compactedPartSnapshot: [],
      keptIds: cut.keptMessages.map((message) => message.info.id),
      protectedInputIds: req.request.inputIds ?? [],
      readIds: sourceHistory.map((message) => message.info.id),
      omittedPartIds: [],
      summaryBody: "",
      fileOps: { version: 1, read: [], modified: [] },
      snapshot: "",
      summaryMessageId: randomUUID(),
      originalTokens: 0,
      newTokens: 0,
      savedTokens: 0,
      requests,
    };
    candidate = reviseCandidate(candidate, candidate.keptIds);
    const minimumKeptIds = findCutPoint({
      history: cut.keptMessages,
      media: req.assembled.media,
      keepRecentTokens: 0,
      modelOrigin: req.assembled.modelOrigin,
      activeReasoningByMessageId: req.activeReasoningByMessageId,
      tokenCounter: runModel.tokenCounter,
    }).keptMessages.map((message) => message.info.id);
    const fail = (error: string): CompressionResult => {
      logUnusedSummaryRequests(requests, "failed");
      return {
        status: "failed",
        originalTokens: candidate.originalTokens,
        newTokens: candidate.originalTokens,
        savedTokens: 0,
        error,
      };
    };
    let readHistory = sourceHistory;
    let releasedOldTrail = false;
    const reasoning = req.request.settings?.reasoning;
    const routeLimit = runModel.summaryOutputLimit;
    const outputLimit =
      routeLimit !== undefined &&
      req.request.settings?.model === routeLimit.model &&
      reasoning?.mode === "effort" &&
      reasoning.budgetTokens === undefined &&
      (reasoning.effort === "high" ||
        reasoning.effort === "xhigh" ||
        reasoning.effort === "max")
        ? routeLimit.maxTokens
        : undefined;
    const prepare = (): boolean => {
      candidate = reviseCandidate(
        candidate,
        candidate.keptIds,
        readHistory.map((message) => message.info.id),
      );
      // Mode B can retire more of the tail, adding image paths or a capacity notice.
      const hostText = reviseCandidate(candidate, minimumKeptIds).snapshot;
      const bodyTokens =
        SUMMARY_BODY_TOKENS - tokenCount(runModel.tokenCounter, hostText);
      if (bodyTokens <= 0) return false;
      // Preserve the ordinary prepared bytes when no history was removed.
      const preparedRequest =
        readHistory.length === sourceHistory.length && !releasedOldTrail
          ? summaryRequest(req.request, bodyTokens, req.instructions)
          : requestForSummaryHistory(req, readHistory, bodyTokens);
      const settings = preparedRequest.settings;
      candidate = {
        ...candidate,
        preparedRequest:
          settings !== undefined &&
          outputLimit !== undefined &&
          outputLimit < settings.maxTokens
            ? deepFreeze({
                ...preparedRequest,
                settings: { ...settings, maxTokens: outputLimit },
              })
            : preparedRequest,
      };
      return true;
    };
    const trimForCapacity = (
      providerOverflow?: unknown,
      releasedOutput = 0,
    ): boolean => {
      const usage = summaryUsage(candidate.preparedRequest, req);
      let gap =
        usage.currentTokens +
        (candidate.preparedRequest.settings?.maxTokens ?? SUMMARY_BODY_TOKENS) +
        (usage.safetyMarginTokens ?? 0) -
        usage.contextLimit;
      if (gap <= 0 && providerOverflow === undefined) return true;
      const message = errorToMessage(providerOverflow);
      const openaiGap =
        /maximum context length is (\d+) tokens[\s\S]*?(?:requested|resulted in) (\d+) tokens/iu.exec(
          message,
        );
      const anthropicGap =
        /prompt is too long:\s*(\d+) tokens\s*>\s*(\d+)/iu.exec(message);
      const reportedGap = openaiGap
        ? Number(openaiGap[2]) - Number(openaiGap[1]) - releasedOutput
        : anthropicGap
          ? Number(anthropicGap[1]) - Number(anthropicGap[2])
          : 0;
      // After dropping the extra output, the original input can be retried in full.
      if (releasedOutput > 0 && gap <= 0 && reportedGap <= 0) return true;
      // A provider rejection of the baseline without a reported gap uses the next older group.
      gap = Math.max(1, gap, reportedGap);
      const kept = new Set(candidate.keptIds);
      const removable = historyGroups(nonSummary).filter((group) =>
        group.every(
          (message) =>
            !kept.has(message.info.id) &&
            candidate.readIds.includes(message.info.id),
        ),
      );
      const removed = new Set<string>();
      let removedTokens = 0;
      for (const group of removable) {
        for (const message of group) removed.add(message.info.id);
        removedTokens +=
          estimateHistoryForCompaction(
            group,
            runModel.tokenCounter,
            req.assembled.modelOrigin,
            req.activeReasoningByMessageId,
            req.assembled.media,
          ) * getCalibrationFactor(req.sessionId, req.contextScopeId);
        if (removedTokens >= gap) break;
      }
      const fitsSummary = (): boolean =>
        prepare() &&
        fitsRequest(
          summaryUsage(candidate.preparedRequest, req),
          candidate.preparedRequest.settings?.maxTokens ?? SUMMARY_BODY_TOKENS,
        );
      if (removed.size > 0) {
        readHistory = readHistory.filter(
          (message) => !removed.has(message.info.id),
        );
        if (fitsSummary()) return true;
      }
      if (!hasOldTrail || releasedOldTrail) return false;
      // Rebuild only the summary request. Storage and optimistic commit checks
      // retain the exact original parts until the replacement is committed.
      releasedOldTrail = true;
      readHistory = readHistory.map((message) =>
        summaryUserTrailText(message)
          ? {
              ...message,
              parts: message.parts.map((part) =>
                part.metadata?.kind === "context-summary"
                  ? {
                      ...part,
                      metadata: { ...part.metadata, userTrail: undefined },
                    }
                  : part,
              ),
            }
          : message,
      );
      return fitsSummary();
    };
    if (!prepare() || !trimForCapacity())
      return fail(
        "Summary request exceeds the model input budget; protected history remains active",
      );
    const baseline = candidate.preparedRequest;
    const baselineSettings = baseline.settings;
    if (baselineSettings !== undefined && outputLimit !== undefined) {
      const usage = summaryUsage(baseline, req);
      const maxTokens = Math.min(
        65_536,
        outputLimit,
        usage.contextLimit -
          usage.currentTokens -
          (usage.safetyMarginTokens ?? 0),
      );
      if (maxTokens > baselineSettings.maxTokens) {
        candidate = {
          ...candidate,
          preparedRequest: deepFreeze({
            ...baseline,
            settings: { ...baselineSettings, maxTokens },
          }),
        };
      }
    }

    const observe = (record: SummaryRequestRecord): void => {
      const index = requests.findIndex(
        (existing) => existing.requestId === record.requestId,
      );
      if (index < 0) requests.push(record);
      else requests[index] = record;
    };
    for (let attempt = 1; attempt <= MAX_SUMMARY_PROVIDER_ATTEMPTS; attempt++) {
      if (req.signal?.aborted) {
        logUnusedSummaryRequests(requests, "aborted");
        req.signal.throwIfAborted();
      }
      options.bus.publish(ContextEvent.CompactionProgress, {
        ...scopedEventIdentity(req.sessionId, req.contextScopeId),
        attemptId: req.attemptId,
        attempt,
        estimatedHistoryTokens: estimateHistoryForCompaction(
          readHistory,
          runModel.tokenCounter,
          req.assembled.modelOrigin,
          req.activeReasoningByMessageId,
          req.assembled.media,
        ),
      });
      try {
        const result = await runModel.summaryClient.generateSummary({
          promptCacheSessionId: req.promptCacheSessionId,
          ...scopedEventIdentity(req.sessionId, req.contextScopeId),
          request: candidate.preparedRequest,
          summaryMessageId: candidate.summaryMessageId,
          compactionId: req.attemptId,
          attempt,
          onRequestRecord: observe,
          ...(req.signal === undefined ? {} : { signal: req.signal }),
        });
        result.requests.forEach(observe);
        const body = result.text.trim();
        if (body === "")
          throw new Error(
            "Summary response was empty; original history remains active",
          );
        candidate = reviseCandidate(
          candidate,
          candidate.keptIds,
          candidate.readIds,
          body,
        );
        if (candidate.newTokens > SUMMARY_BODY_TOKENS) {
          logUnusedSummaryRequests(requests, "summary-body-limit");
          return {
            status: "failed",
            originalTokens: candidate.originalTokens,
            newTokens: candidate.newTokens,
            savedTokens: 0,
            error: "Summary body exceeds 16384 tokens",
          };
        }
        return candidate;
      } catch (error) {
        if (isAbortError(error) || req.signal?.aborted) {
          logUnusedSummaryRequests(requests, "aborted");
          throw error;
        }
        if (attempt < MAX_SUMMARY_PROVIDER_ATTEMPTS) {
          if (isContextOverflowError(error)) {
            const releasedOutput =
              (candidate.preparedRequest.settings?.maxTokens ?? 0) -
              (baselineSettings?.maxTokens ?? 0);
            if (releasedOutput > 0)
              candidate = { ...candidate, preparedRequest: baseline };
            if (trimForCapacity(error, releasedOutput)) continue;
          }
          if (isRetryableSummaryError(error)) {
            const cause =
              error instanceof ProviderRetryExhaustedError ||
              error instanceof ProviderStreamInterruptedError
                ? error.cause
                : error;
            try {
              await sleep(
                nextRetryDelayMs({
                  attempt,
                  error: cause,
                  policy: DEFAULT_PROVIDER_RETRY_POLICY,
                }),
                undefined,
                { signal: req.signal },
              );
            } catch (aborted) {
              logUnusedSummaryRequests(requests, "aborted");
              throw aborted;
            }
            continue;
          }
        }
        return fail(errorToMessage(error));
      }
    }
    return fail("Summary provider attempts exhausted");
  }

  function logUnusedSummaryRequests(
    requests: readonly SummaryRequestRecord[],
    reason: UnusedSummaryReason,
  ): void {
    for (const request of requests) {
      const usage = request.usage;
      emitDiagnostic(options.logger ?? NOOP_LOGGER, contextSummaryUnused, {
        operationId: request.requestId,
        compactionId: request.compactionId,
        attempt: request.attempt,
        reason,
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        totalTokens: usage?.totalTokens,
        reasoningTokens: usage?.reasoningTokens,
        cacheReadTokens: usage?.inputBreakdown?.observed.cacheRead
          ? usage.inputBreakdown.cacheRead
          : undefined,
        cacheWriteTokens: usage?.inputBreakdown?.observed.cacheWrite
          ? usage.inputBreakdown.cacheWrite
          : undefined,
      });
    }
  }

  async function commitSummaryCandidate(
    identity: {
      readonly attemptId: string;
      readonly contextScopeId?: string;
      readonly sessionId: string;
    },
    candidate: CommittableSummaryCandidate,
    usageBefore: ContextUsage,
    usageAfter: ContextUsage,
    signal?: AbortSignal,
  ): Promise<CompressionResult | undefined> {
    const compactedAt = now();
    const imageSnapshots = imageSnapshotPaths(candidate.historyToCompress);
    const commit = await options.messageManager.commitCompaction({
      compactedAt,
      expectedParts: candidate.compactedPartSnapshot,
      expectedMessages: candidate.expectedMessages,
      ...(signal === undefined ? {} : { signal }),
      ...(identity.contextScopeId === undefined
        ? {}
        : { contextScopeId: identity.contextScopeId }),
      sessionId: identity.sessionId,
      summary: {
        messageId: candidate.summaryMessageId,
        agent: summaryAgentName,
        text: candidate.snapshot,
        modelRequests: candidate.requests.filter(
          (record) => record.outcome === "success",
        ),
        metadata: {
          ...(imageSnapshots.length ? { imageSnapshots } : {}),
          ...(candidate.userTrail ? { userTrail: candidate.userTrail } : {}),
          compactionId: candidate.compactionId,
          fileOps: candidate.fileOps,
          readIds: candidate.readIds,
          keptIds: candidate.keptIds,
          protectedInputIds: candidate.protectedInputIds,
          omittedPartIds: candidate.omittedPartIds,
          usageBeforeTokens: usageBefore.currentTokens,
          usageAfterTokens: usageAfter.currentTokens,
          ...(candidate.omittedPartIds.length === 0
            ? {}
            : { omissionReason: "summary-capacity" }),
        },
      },
    });
    if (commit === undefined) {
      return undefined;
    }
    if (commit.summary === undefined) {
      throw new Error("Compaction commit did not return its summary");
    }

    const result = {
      status: "compressed",
      originalTokens: candidate.originalTokens,
      newTokens: candidate.newTokens,
      savedTokens: candidate.savedTokens,
      summaryMessageId: commit.summary.message.id,
      requests: candidate.requests,
      omittedParts: candidate.omittedPartIds.length,
    } satisfies CompressionResult;
    options.bus.publish(ContextEvent.Compressed, { ...identity, result });
    return result;
  }

  function projectSummaryCandidate(input: {
    readonly assembled: AssembledContext;
    readonly candidate: CommittableSummaryCandidate;
    readonly compactedAt: number;
  }): AssembledContext {
    const compactedPartIds = compactedPartIdsFromHistory(
      input.candidate.historyToCompress,
    );
    const projectedHistory = [
      ...markCompactedParts(
        input.assembled.history,
        compactedPartIds,
        input.compactedAt,
      ),
      {
        info: {
          agent: summaryAgentName,
          contextScopeId: input.assembled.contextScopeId,
          id: `projected_summary_${String(input.compactedAt)}`,
          role: "assistant" as const,
          sessionId: input.assembled.sessionId,
          time: { created: input.compactedAt },
        },
        parts: [
          {
            id: `projected_summary_part_${String(input.compactedAt)}`,
            messageId: `projected_summary_${String(input.compactedAt)}`,
            contextScopeId: input.assembled.contextScopeId,
            metadata: {
              kind: "context-summary",
              fileOps: input.candidate.fileOps,
              ...(input.candidate.userTrail
                ? { userTrail: input.candidate.userTrail }
                : {}),
            },
            orderIndex: 0,
            sessionId: input.assembled.sessionId,
            synthetic: true,
            text: input.candidate.snapshot,
            type: "text" as const,
          },
        ],
      },
    ];

    return assembleFromRawHistory({
      initiatingUserMessageId: input.assembled.initiatingUserMessageId,
      media: input.assembled.media,
      modelOrigin: input.assembled.modelOrigin,
      activeReasoningByMessageId: input.candidate.activeReasoningByMessageId,
      assembledAt: input.assembled.assembledAt,
      isSubagent: input.assembled.isSubagent,
      rawHistory: projectedHistory,
      contextScopeId: input.assembled.contextScopeId,
      sessionId: input.assembled.sessionId,
      systemPrompt: input.assembled.systemPrompt,
    });
  }

  function compressionFromRejectedCandidate(
    candidate: CommittableSummaryCandidate,
  ): CompressionResult {
    return {
      status: "inflated",
      originalTokens: candidate.originalTokens,
      newTokens: candidate.newTokens,
      savedTokens: 0,
    };
  }

  function statusForUncommittedCompression(
    compression: CompressionResult,
  ): CompactStatus {
    if (compression.status === "failed") return "failed";
    if (compression.status === "inflated") return "inflated";
    return "not-needed";
  }

  function publishCompactSkippedForCompression(input: {
    readonly attemptId: string;
    readonly compression: CompressionResult;
    readonly contextScopeId?: string;
    readonly sessionId: string;
    readonly usage: ContextUsage;
  }): void {
    const skippedReason = skippedReasonForCompression(input.compression);
    if (skippedReason !== undefined) {
      options.bus.publish(ContextEvent.CompactSkipped, {
        ...scopedEventIdentity(input.sessionId, input.contextScopeId),
        attemptId: input.attemptId,
        reason: skippedReason,
        usage: input.usage,
      });
    }
  }

  function mapOutcomeToCompactResult(
    outcome: CompactionOutcome,
  ): CompactResult {
    return {
      status: outcome.status,
      usageBefore: outcome.usageBefore,
      usageAfter: outcome.usageAfter,
      ...(outcome.compression === undefined
        ? {}
        : { compression: outcome.compression }),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
      ...(outcome.compression?.omittedParts === undefined
        ? {}
        : { omittedParts: outcome.compression.omittedParts }),
    };
  }

  async function reloadCompactionState(
    req: AcceptedCompactionRequest,
  ): Promise<{
    readonly context: AssembledContext;
    readonly usage: ContextUsage;
  }> {
    const rawHistory = await loadModelHistory(req.sessionId, {
      contextScopeId: req.contextScopeId,
    });
    const context = assembleFromRawHistory({
      initiatingUserMessageId: req.assembled.initiatingUserMessageId,
      media: await resolveHistoryMedia(
        getActiveHistory(rawHistory),
        req.sessionId,
        options.resolveStorageOwnerId,
        effectiveMediaCapabilities(
          req.assembled.modelOrigin,
          runModel.mediaCapabilities,
        ),
        req.assembled.initiatingUserMessageId,
        req.assembled.modelOrigin?.protocol ?? runModel.mediaProtocol,
      ),
      modelOrigin: req.assembled.modelOrigin,
      activeReasoningByMessageId: req.activeReasoningByMessageId,
      assembledAt: now(),
      contextScopeId: req.contextScopeId,
      isSubagent: req.isSubagent,
      rawHistory,
      sessionId: req.sessionId,
      systemPrompt: req.assembled.systemPrompt,
    });
    return {
      context,
      usage: measureContext({
        requestSettings: req.request.settings,
        inputIds: req.request.inputIds,
        tailDirectives: req.tailDirectives,
        activeReasoningByMessageId: req.activeReasoningByMessageId,
        context,
        isSubagent: req.isSubagent,
        modelId: req.modelId,
        tools: req.tools,
      }).usage,
    };
  }

  async function runCompactionCore(
    req: AcceptedCompactionRequest,
  ): Promise<CompactionOutcome> {
    const preparedSummary = summaryRequest(
      req.request,
      undefined,
      req.instructions,
    );
    const summaryCapacity = summaryUsage(preparedSummary, req);
    const ordinaryOutput =
      req.request.settings?.maxTokens ??
      req.usageBefore.reservedOutputTokens ??
      0;
    // Before the ordinary step, leave room for its maximum output and a later summary request.
    const capacityPressure =
      !fitsRequest(req.usageBefore, ordinaryOutput) ||
      summaryCapacity.currentTokens + ordinaryOutput >=
        (summaryCapacity.inputBudgetTokens ?? summaryCapacity.contextLimit);
    const key = scopedSessionKey(req);
    const capacity = JSON.stringify([
      req.modelId,
      req.assembled.modelOrigin,
      req.usageBefore.contextLimit,
      ordinaryOutput,
      req.usageBefore.safetyMarginTokens ?? 0,
      preparedSummary.settings?.maxTokens,
    ]);
    const floor = getCompactionFloor(key);
    const floorApplies =
      !req.force &&
      floor?.capacity === capacity &&
      req.usageBefore.currentTokens <= floor.tokens;
    const rung = floorApplies
      ? "none"
      : decideCompactionRung({
          force: req.force,
          capacityPressure,
          thresholds: compactionThresholds,
          usage: req.usageBefore,
        });
    if (rung === "none") {
      options.bus.publish(ContextEvent.CompactSkipped, {
        ...scopedEventIdentity(req.sessionId, req.contextScopeId),
        attemptId: req.attemptId,
        reason: "not-needed",
        usage: req.usageBefore,
      });
      return {
        status: "not-needed",
        usageBefore: req.usageBefore,
        usageAfter: req.usageBefore,
        projectedContext: req.assembled,
      };
    }
    req.onCompactionStarted?.();
    // A repeated manual compact has nothing to replace when the previous
    // checkpoint still fits at the same floor and there is no new group.
    // Provider overflow recovery must still be able to release its trail.
    const keepPreviousTrail =
      req.manual === true &&
      !req.instructions &&
      !capacityPressure &&
      floor?.capacity === capacity &&
      req.usageBefore.currentTokens <= floor.tokens;
    let candidate = await generateSummaryCandidate(req, keepPreviousTrail);
    if (req.signal?.aborted) {
      if (candidate.status === "candidate")
        logUnusedSummaryRequests(candidate.requests, "aborted");
      req.signal.throwIfAborted();
    }
    if (candidate.status !== "candidate") {
      if (
        candidate.status === "skipped" &&
        !fitsRequest(req.usageBefore, ordinaryOutput)
      ) {
        return {
          status: "failed",
          compression: candidate,
          error:
            "Ordinary request exceeds the model input budget and there is no older group to compact",
          usageBefore: req.usageBefore,
          usageAfter: req.usageBefore,
          projectedContext: req.assembled,
        };
      }
      publishCompactSkippedForCompression({
        attemptId: req.attemptId,
        compression: candidate,
        contextScopeId: req.contextScopeId,
        sessionId: req.sessionId,
        usage: req.usageBefore,
      });
      return {
        status: statusForUncommittedCompression(candidate),
        compression: candidate,
        usageBefore: req.usageBefore,
        usageAfter: req.usageBefore,
        projectedContext: req.assembled,
        ...(candidate.status === "failed" ? { error: candidate.error } : {}),
      };
    }
    const measureCandidate = (
      value: CommittableSummaryCandidate,
    ): ContextUsage => {
      const context = projectSummaryCandidate({
        assembled: req.assembled,
        candidate: value,
        compactedAt: req.assembled.assembledAt,
      });
      return measureContext({
        requestSettings: req.request.settings,
        inputIds: req.request.inputIds,
        tailDirectives: req.tailDirectives,
        activeReasoningByMessageId: req.activeReasoningByMessageId,
        context,
        isSubagent: req.isSubagent,
        modelId: req.modelId,
        tools: req.tools,
      }).usage;
    };
    const fitsOrdinary = (usage: ContextUsage): boolean =>
      fitsRequest(usage, ordinaryOutput) &&
      usage.currentTokens < req.usageBefore.currentTokens;
    const fitsProjection = (trial: CommittableSummaryCandidate): boolean =>
      fitsOrdinary(measureCandidate(trial));
    let projectedUsage = measureCandidate(candidate);
    if (!fitsOrdinary(projectedUsage)) {
      // Try dropping optional file text before retiring another complete history group.
      candidate = reviseCandidate(
        candidate,
        candidate.keptIds,
        candidate.readIds,
        candidate.summaryBody,
        fitsProjection,
      );
      projectedUsage = measureCandidate(candidate);
    }
    if (!fitsRequest(projectedUsage, ordinaryOutput)) {
      const keptIds = new Set(candidate.keptIds);
      const keptHistory = candidate.sourceHistory.filter((message) =>
        keptIds.has(message.info.id),
      );
      // Measure fixed material through the same request builder, including protected input and protocol overhead.
      const fixedUsage = measureCandidate(reviseCandidate(candidate, []));
      const available = Math.max(
        0,
        projectedUsage.contextLimit -
          ordinaryOutput -
          (projectedUsage.safetyMarginTokens ?? 0) -
          fixedUsage.currentTokens,
      );
      const cut = findCutPoint({
        history: keptHistory,
        media: req.assembled.media,
        keepRecentTokens: Math.min(
          KEEP_RECENT_TOKENS,
          available / getCalibrationFactor(req.sessionId, req.contextScopeId),
        ),
        modelOrigin: req.assembled.modelOrigin,
        activeReasoningByMessageId: req.activeReasoningByMessageId,
        tokenCounter: runModel.tokenCounter,
      });
      candidate = reviseCandidate(
        candidate,
        cut.keptMessages.map((message) => message.info.id),
        candidate.readIds,
        candidate.summaryBody,
        fitsProjection,
      );
      projectedUsage = measureCandidate(candidate);
    }
    if (
      candidate.newTokens > SUMMARY_BODY_TOKENS ||
      !fitsRequest(projectedUsage, ordinaryOutput)
    ) {
      logUnusedSummaryRequests(candidate.requests, "failed");
      const error =
        candidate.newTokens > SUMMARY_BODY_TOKENS
          ? "Summary body exceeds 16384 tokens"
          : "Compacted request exceeds the model input budget with the latest complete group preserved";
      return {
        status: "failed",
        error,
        usageBefore: req.usageBefore,
        usageAfter: req.usageBefore,
        projectedContext: req.assembled,
        compression: {
          status: "failed",
          error,
          originalTokens: candidate.originalTokens,
          newTokens: candidate.newTokens,
          savedTokens: 0,
        },
      };
    }
    const remaining =
      projectedUsage.contextLimit -
      ordinaryOutput -
      (projectedUsage.safetyMarginTokens ?? 0) -
      projectedUsage.currentTokens;
    const userTrail = selectUserTrail({
      fullHistory: req.assembled.fullHistory ?? req.assembled.history,
      compactedPartSnapshot: candidate.compactedPartSnapshot,
      initiatingUserMessageId: req.assembled.initiatingUserMessageId,
      isSubagent: req.isSubagent,
      estimateTokens: (text) => tokenCount(runModel.tokenCounter, text),
      budget: Math.floor(
        remaining / getCalibrationFactor(req.sessionId, req.contextScopeId),
      ),
    });
    if (userTrail) {
      const withTrail = { ...candidate, userTrail };
      const usage = measureCandidate(withTrail);
      // Reuse the already measured plain candidate if the rendered quotes
      // exceed capacity or erase the net savings of this compaction.
      if (
        fitsRequest(usage, ordinaryOutput) &&
        usage.currentTokens < req.usageBefore.currentTokens
      ) {
        candidate = withTrail;
        projectedUsage = usage;
      }
    }
    if (projectedUsage.currentTokens >= req.usageBefore.currentTokens) {
      logUnusedSummaryRequests(candidate.requests, "inflated");
      const compression = compressionFromRejectedCandidate(candidate);
      publishCompactSkippedForCompression({
        attemptId: req.attemptId,
        compression,
        contextScopeId: req.contextScopeId,
        sessionId: req.sessionId,
        usage: req.usageBefore,
      });
      return {
        status: "inflated",
        compression,
        usageBefore: req.usageBefore,
        usageAfter: req.usageBefore,
        projectedContext: req.assembled,
      };
    }
    let compression: CompressionResult | undefined;
    try {
      req.signal?.throwIfAborted();
      compression = await commitSummaryCandidate(
        {
          ...scopedEventIdentity(req.sessionId, req.contextScopeId),
          attemptId: req.attemptId,
        },
        candidate,
        req.usageBefore,
        projectedUsage,
        req.signal,
      );
    } catch (error) {
      logUnusedSummaryRequests(
        candidate.requests,
        isAbortError(error) ? "aborted" : "failed",
      );
      throw error;
    }
    if (compression === undefined) {
      logUnusedSummaryRequests(candidate.requests, "stale");
      const current = await reloadCompactionState(req);
      const error =
        "Context changed before the compaction transaction committed";
      return {
        status: "failed",
        error,
        compression: {
          status: "failed",
          error,
          newTokens: candidate.newTokens,
          originalTokens: candidate.originalTokens,
          savedTokens: 0,
        },
        projectedContext: current.context,
        usageAfter: current.usage,
        usageBefore: req.usageBefore,
      };
    }
    // The transaction is the success boundary. Later input or Stop cannot undo this fact.
    logUnusedSummaryRequests(
      candidate.requests.filter((record) => record.outcome !== "success"),
      "failed",
    );
    setCompactionFloor(key, {
      tokens: projectedUsage.currentTokens,
      capacity,
    });
    const current = await reloadCompactionState(req);
    return {
      status: "compacted",
      compression,
      usageBefore: req.usageBefore,
      usageAfter: current.usage,
      projectedContext: current.context,
    };
  }

  async function runCompaction(
    req: CompactionRequest,
  ): Promise<CompactionOutcome> {
    const attemptId = randomUUID();
    const identity = scopedEventIdentity(req.sessionId, req.contextScopeId);
    options.bus.publish(ContextEvent.CompactionStarted, {
      ...identity,
      attemptId,
      ...(req.instructions
        ? { instructionsLength: req.instructions.length }
        : {}),
    });
    try {
      const outcome = await runCompactionCore({ ...req, attemptId });
      options.bus.publish(ContextEvent.CompactionFinished, {
        ...identity,
        attemptId,
        outcome: terminalOutcomeForCompaction(outcome),
        ...(outcome.status === "compacted" ? { rung: "summary" as const } : {}),
        status: outcome.status,
        usageBefore: outcome.usageBefore,
        usageAfter: outcome.usageAfter,
        omittedParts: outcome.compression?.omittedParts,
      });
      return outcome;
    } catch (error) {
      options.bus.publish(ContextEvent.CompactionFinished, {
        ...identity,
        attemptId,
        outcome:
          isAbortError(error) || req.signal?.aborted ? "aborted" : "failed",
        status: "failed",
        usageBefore: req.usageBefore,
      });
      throw error;
    }
  }

  async function compactUnlocked(
    sessionId: string,
    input: CompactOptions,
  ): Promise<CompactResult> {
    const isSubagent = input.isSubagent ?? false;
    const assembled = await assemble(sessionId, input.directory, {
      runModel,
      agentName: input.agentName,
      modelOrigin: input.modelOrigin,
      contextScopeId: input.contextScopeId,
      projectRoot: input.projectRoot,
      configScope: input.configScope,
      isSubagent,
      toolNames: input.toolNames,
    });
    const preparedBefore = measureContext({
      requestSettings: input.requestSettings,
      context: assembled,
      isSubagent,
      modelId: input.modelId,
      tools: input.tools,
    });
    const usageBefore = preparedBefore.usage;
    const outcome = await runCompaction({
      request: preparedBefore.request,
      manual: true,
      instructions: input.instructions?.trim() || undefined,
      reasoning: input.reasoning,
      assembled,
      contextScopeId: input.contextScopeId,
      force: input.force ?? true,
      isSubagent,
      modelId: input.modelId,
      sessionId,
      signal: input.signal,
      tools: input.tools,
      usageBefore,
    });

    return mapOutcomeToCompactResult(outcome);
  }

  async function collectReminders(
    input: PrepareStepInput,
    context: AssembledContext,
    date: string,
  ): Promise<readonly ReminderDraft[]> {
    if (
      input.reminderAnchorId === undefined ||
      options.collectReminders === undefined
    )
      return [];
    return options.collectReminders({
      subagentHandoffDirectory: input.isSubagent
        ? resolveSubagentHandoffDirectory(
            input.sessionScratchDirectory,
            input.executionId,
          )
        : undefined,
      sessionOwnerId: input.sessionOwnerId,
      signal: input.signal,
      reminderAnchorId: input.reminderAnchorId,
      directory: input.directory,
      projectRoot: input.projectRoot,
      configScope: input.configScope,
      sessionScratchDirectory: input.sessionScratchDirectory,
      scratchIsWorkingDirectory: input.scratchIsWorkingDirectory,
      environment:
        input.promptSnapshot?.environment === undefined
          ? undefined
          : { ...input.promptSnapshot.environment, date },
      agentName: input.agentName,
      contextScopeId: input.contextScopeId,
      history: context.history.filter(
        (message) =>
          serializeHistoryMessages(
            [message],
            input.activeReasoningByMessageId,
            input.modelOrigin,
          ).length > 0,
      ),
      fullHistory: context.fullHistory ?? context.history,
      protectedInputs: input.protectedInputs ?? [],
      runId: input.runId,
      isSubagent: input.isSubagent ?? false,
      sessionId: input.sessionId,
    });
  }

  function reminderCandidate(
    input: PrepareStepInput,
    drafts: readonly ReminderDraft[],
  ): MessageWithParts | undefined {
    if (input.reminderAnchorId === undefined || drafts.length === 0)
      return undefined;
    const id = randomUUID();
    return {
      info: {
        id,
        sessionId: input.sessionId,
        contextScopeId: input.contextScopeId,
        runId: input.runId,
        agent: input.agentName ?? "default",
        role: "user",
        time: { created: now() },
      },
      parts: drafts.map((draft, orderIndex) => ({
        id: `${id}:${String(orderIndex)}`,
        messageId: id,
        sessionId: input.sessionId,
        contextScopeId: input.contextScopeId,
        orderIndex,
        type: "text",
        synthetic: true,
        metadata: {
          kind: SYSTEM_REMINDER_KIND,
          reminderType: draft.type,
          key: draft.key,
          anchorAssistantId: input.reminderAnchorId,
        },
        text: renderReminderText(draft.text),
      })),
    };
  }

  /**
   * Persist the selected message's exact contents, without rendering again.
   * A partial save rejects preparation before its assistant is created, so the
   * orphaned reminder cannot replay; a later preparation gets a new anchor.
   */
  async function persistReminders(candidate: MessageWithParts): Promise<void> {
    const message = await options.messageManager.createMessage({
      id: candidate.info.id,
      sessionId: candidate.info.sessionId,
      contextScopeId: candidate.info.contextScopeId,
      runId: candidate.info.runId,
      agent: candidate.info.agent ?? "default",
      role: "user",
    });
    for (const part of candidate.parts) {
      if (part.type !== "text") continue;
      await options.messageManager.appendPart(message.id, {
        type: "text",
        synthetic: true,
        metadata: part.metadata,
        text: part.text,
      });
    }
  }

  async function prepareStepUnlocked(
    input: PrepareStepInput & {
      readonly inputIds?: readonly string[];
      readonly protectedTail: RequestTail;
    },
  ): Promise<PreparedStep> {
    input.signal?.throwIfAborted();
    const startedAt = now();
    const date = formatEnvironmentDate(new Date(startedAt));
    const isSubagent = input.isSubagent ?? false;
    const assembled = await assemble(input.sessionId, input.directory, {
      runModel,
      agentName: input.agentName,
      activeReasoningByMessageId: input.activeReasoningByMessageId,
      modelOrigin: input.modelOrigin,
      contextScopeId: input.contextScopeId,
      projectRoot: input.projectRoot,
      configScope: input.configScope,
      isSubagent,
      promptSnapshot: input.promptSnapshot,
      toolNames: input.toolNames,
    });
    // Request tail order: current-run inputs, this anchor's reminders, directives.
    const requestTail = (
      candidate: MessageWithParts | undefined,
    ): RequestTail | undefined => {
      const tail = [
        ...input.protectedTail.messages,
        ...(candidate === undefined
          ? []
          : serializeHistoryMessages(
              [candidate],
              input.activeReasoningByMessageId,
              input.modelOrigin,
            )),
        ...(input.tailDirectives ?? []),
      ];
      return tail.length === 0
        ? undefined
        : { messages: tail, firstSteer: input.protectedTail.firstSteer };
    };
    let candidate = reminderCandidate(
      input,
      await collectReminders(input, assembled, date),
    );
    let tailDirectives = requestTail(candidate);
    const preparedBefore = measureContext({
      requestSettings: input.requestSettings,
      inputIds: input.inputIds,
      tailDirectives,
      activeReasoningByMessageId: input.activeReasoningByMessageId,
      context: assembled,
      isSubagent,
      modelId: input.modelId,
      tools: input.tools,
    });
    const usageBefore = preparedBefore.usage;
    const outcome = await runCompaction({
      request: preparedBefore.request,
      reasoning: input.reasoning,
      tailDirectives,
      activeReasoningByMessageId: input.activeReasoningByMessageId,
      assembled,
      contextScopeId: input.contextScopeId,
      force: input.force === true,
      promptCacheSessionId: input.promptCacheSessionId,
      isSubagent,
      modelId: input.modelId,
      onCompactionStarted: input.onCompactionStarted,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      sessionId: input.sessionId,
      tools: input.tools,
      usageBefore,
    });
    const finalContext = outcome.projectedContext;
    if (finalContext !== assembled) {
      // Compaction may have retired earlier state; re-check against the new history.
      candidate = reminderCandidate(
        input,
        await collectReminders(input, finalContext, date),
      );
      tailDirectives = requestTail(candidate);
    }
    const compaction =
      outcome.status === "not-needed"
        ? undefined
        : mapOutcomeToCompactResult(outcome);
    const finalMeasurement = measureContext({
      requestSettings: input.requestSettings,
      inputIds: input.inputIds,
      tailDirectives,
      activeReasoningByMessageId: input.activeReasoningByMessageId,
      context: finalContext,
      isSubagent,
      modelId: input.modelId,
      tools: input.tools,
    });
    const usage = finalMeasurement.usage;
    const request = finalMeasurement.request;
    const composition = estimateContextOccupancyComposition(
      {
        activeReasoningByMessageId: input.activeReasoningByMessageId,
        context: finalContext,
        request,
        tailDirectives: tailDirectives?.messages,
        toolDefinitions: input.toolDefinitions,
      },
      runModel.tokenCounter,
    );
    if (
      input.protectedInputs !== undefined &&
      input.inputIds?.length &&
      compaction?.status !== "compacted" &&
      usage.currentTokens > (usage.inputBudgetTokens ?? usage.contextLimit)
    )
      throw new Error(
        "Current-run input batch exceeds the model input budget after context preparation",
      );
    const ready =
      !input.signal?.aborted &&
      compaction?.status !== "failed" &&
      compaction?.status !== "inflated" &&
      (!input.force || compaction?.status === "compacted");
    if (ready && candidate !== undefined) {
      // Keep re-collected reminders whole; lifecycle applies its existing
      // preparation budget check before sending and provider overflow recovery.
      await persistReminders(candidate);
    }

    options.bus.publish(ContextEvent.StepPrepared, {
      ...scopedEventIdentity(input.sessionId, input.contextScopeId),
      tookMs: Math.max(0, now() - startedAt),
      triggeredCompaction:
        compaction !== undefined && compaction.status !== "not-needed",
      usage,
    });

    return {
      assembledAt: finalContext.assembledAt,
      compaction,
      ...(composition === undefined ? {} : { composition }),
      hasSummary: finalContext.hasSummary,
      request,
      sentHeuristic: finalMeasurement.sentHeuristic,
      usage,
    };
  }

  function compact(
    sessionId: string,
    input: CompactOptions,
  ): Promise<CompactResult> {
    const snapshot = {
      ...input,
      requestSettings:
        input.requestSettings === undefined
          ? undefined
          : deepFreeze(structuredClone(input.requestSettings)),
      reasoning:
        input.reasoning === undefined
          ? undefined
          : deepFreeze(structuredClone(input.reasoning)),
    };
    return mutationLane.run(
      scopedSessionKey({
        contextScopeId: input.contextScopeId,
        sessionId,
      }),
      () => {
        snapshot.signal?.throwIfAborted();
        return compactUnlocked(sessionId, snapshot);
      },
    );
  }

  async function prepareStep(input: PrepareStepInput): Promise<PreparedStep> {
    const protectedInputs = structuredClone(input.protectedInputs ?? []);
    const inputIds: string[] = [];
    const protectedProjection: ModelMessage[] = [];
    let firstSteer: RequestTail["firstSteer"];
    for (const message of protectedInputs) {
      const origin = message.info.runtimeInput;
      if (
        !origin ||
        !input.runId ||
        origin.targetRunId !== input.runId ||
        message.info.sessionId !== input.sessionId ||
        message.info.contextScopeId !== input.contextScopeId ||
        message.info.role !== "user"
      )
        throw new Error("Protected input owner does not match this run");
      const projected = serializeHistoryMessages(
        [message],
        undefined,
        input.modelOrigin,
        await resolveHistoryMedia(
          [message],
          input.sessionId,
          options.resolveStorageOwnerId,
          undefined,
          undefined,
          input.modelOrigin?.protocol ?? runModel.mediaProtocol,
        ),
      );
      if (!projected.length || inputIds.includes(origin.inputId))
        throw new Error(
          "Protected input has empty or duplicate request membership",
        );
      inputIds.push(origin.inputId);
      if (!firstSteer && origin.kind === "user-steer")
        firstSteer = {
          messageId: message.info.id,
          offset: protectedProjection.length,
        };
      protectedProjection.push(...projected);
    }
    const snapshot = {
      ...input,
      requestSettings:
        input.requestSettings === undefined
          ? undefined
          : deepFreeze(structuredClone(input.requestSettings)),
      inputIds,
      // Reuse the measured request-tail pipeline, without making durable inputs
      // part of compressible history or replacing their message/ledger identity.
      protectedTail: { messages: protectedProjection, firstSteer },
      reasoning:
        input.reasoning === undefined
          ? undefined
          : deepFreeze(structuredClone(input.reasoning)),
    };
    const prepared = await mutationLane.run(
      scopedSessionKey({
        contextScopeId: input.contextScopeId,
        sessionId: input.sessionId,
      }),
      () => prepareStepUnlocked(snapshot),
    );
    if (input.protectedInputs === undefined) return prepared;
    return {
      ...prepared,
      request: deepFreeze({ ...prepared.request, inputIds }),
    };
  }

  return {
    assemble,
    createRunPromptSnapshot,
    getUsage(input): ReturnType<ContextManager["getUsage"]> {
      const measurement = measureContext({
        context: input.context,
        isSubagent: input.context.isSubagent,
        modelId: input.modelId,
        tools: input.tools,
      });
      const composition = estimateContextOccupancyComposition(
        {
          context: input.context,
          request: measurement.request,
          toolDefinitions: input.toolDefinitions,
        },
        runModel.tokenCounter,
      );
      return {
        ...measurement.usage,
        ...(composition === undefined ? {} : { composition }),
      };
    },
    updateCalibrationFactor,
    compact,
    prepareStep,
    disposeScope,
    disposeSession,
  };
}

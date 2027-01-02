import { getMessageOrigin, getReminderAnchorId } from "../message/origin.js";
import type { ModelOrigin, PreparedRequestSettings } from "ohbaby-llm";
import { estimatePreparedRequestHeuristic } from "./token-estimation.js";
import { serializeHistoryMessages } from "./serializer.js";
import { hasUnfinishedNativeDependencies } from "./native-context.js";
import {
  DEFAULT_COMPACTION_THRESHOLDS,
  SUMMARY_BODY_TOKENS,
  KEEP_RECENT_TOKENS,
} from "./constants.js";
import type { CompactionThresholds } from "./constants.js";
import type { MessageWithParts } from "../message/index.js";
import type { ContextUsage, TokenCounter } from "./types.js";

export interface CompactionBudget {
  readonly ordinaryInputBudget: number;
  readonly available: number;
  readonly quarter: number;
  readonly summaryOutput: number;
  readonly bodyTarget: number;
  readonly keepRecent: number;
  readonly trailLimit: number;
  readonly lookahead: number;
  readonly error: string | undefined;
}

/** Pure per-compaction budget: every derived limit comes from W, O, M and F. */
export function compactionBudget(input: {
  readonly window: number;
  readonly output: number;
  readonly margin: number;
  readonly fixedWithInput: number;
  readonly reasoning?: PreparedRequestSettings["reasoning"];
}): CompactionBudget {
  const { output, reasoning } = input;
  const ordinaryInputBudget = input.window - output - input.margin;
  const available = Math.max(0, ordinaryInputBudget - input.fixedWithInput);
  const quarter = Math.floor(available / 4);
  const thinking =
    reasoning !== undefined &&
    reasoning.mode !== "none" &&
    reasoning.mode !== "disabled";
  const fixedThinking = reasoning?.budgetTokens;
  const summaryOutput = Math.min(
    output,
    fixedThinking !== undefined
      ? fixedThinking + SUMMARY_BODY_TOKENS
      : thinking
        ? 32_768
        : SUMMARY_BODY_TOKENS,
  );
  const bodyRoom = summaryOutput - (fixedThinking ?? 0);
  const bodyTarget = Math.min(
    SUMMARY_BODY_TOKENS,
    quarter,
    Math.max(0, bodyRoom),
  );
  return {
    ordinaryInputBudget,
    available,
    quarter,
    summaryOutput,
    bodyTarget,
    keepRecent: Math.min(KEEP_RECENT_TOKENS, quarter),
    trailLimit: Math.min(20_000, Math.floor(available / 8)),
    lookahead: Math.min(output, bodyTarget),
    error:
      fixedThinking !== undefined && bodyRoom < 1024
        ? `Summary output limit of ${String(summaryOutput)} tokens cannot fit the fixed thinking budget of ${String(fixedThinking)} tokens and at least 1,024 body tokens`
        : undefined,
  };
}

/** Count only the history projection that a normal model request would replay. */
export function estimateHistoryForCompaction(
  history: readonly MessageWithParts[],
  tokenCounter: Pick<TokenCounter, "estimateTokens">,
  modelOrigin?: ModelOrigin,
  activeReasoningByMessageId?: ReadonlyMap<string, string>,
  media?: import("./session-media-projection.js").ResolvedMedia,
): number {
  return estimatePreparedRequestHeuristic(
    {
      messages: serializeHistoryMessages(
        history,
        activeReasoningByMessageId,
        modelOrigin,
        media,
      ),
      tools: undefined,
    },
    tokenCounter,
  );
}

export function getContextUsage(
  currentTokens: number,
  modelId: string,
  tokenCounter: Pick<TokenCounter, "getLimit" | "getBudget">,
  requestedOutputTokens?: number,
): ContextUsage {
  const budget = tokenCounter.getBudget?.(modelId, {
    usedInputTokens: currentTokens,
    ...(requestedOutputTokens === undefined ? {} : { requestedOutputTokens }),
  });

  if (budget) {
    return {
      contextLimit: budget.contextWindowTokens,
      currentTokens,
      inputBudgetTokens: budget.inputBudgetTokens,
      modelId,
      remainingTokens: budget.remainingInputTokens,
      reservedOutputTokens: budget.reservedOutputTokens,
      safetyMarginTokens: budget.safetyMarginTokens,
      usageRatio: budget.usageRatio,
    };
  }

  const contextLimit = tokenCounter.getLimit(modelId);
  const usageRatio = contextLimit === 0 ? 1 : currentTokens / contextLimit;

  return {
    currentTokens,
    contextLimit,
    modelId,
    remainingTokens: Math.max(0, contextLimit - currentTokens),
    usageRatio,
  };
}

export type CompactionRung = "none" | "summary" | "force";

export function decideCompactionRung(input: {
  readonly usage: ContextUsage;
  readonly capacityPressure?: boolean;
  readonly compactWindow?: number;
  readonly force: boolean;
  readonly thresholds?: CompactionThresholds;
}): CompactionRung {
  if (input.force) {
    return "force";
  }
  const thresholds = input.thresholds ?? DEFAULT_COMPACTION_THRESHOLDS;
  if (
    input.capacityPressure === true ||
    needsSummaryCompaction(input.usage, thresholds, input.compactWindow)
  ) {
    return "summary";
  }
  return "none";
}

export function needsSummaryCompaction(
  usage: ContextUsage,
  thresholds: CompactionThresholds,
  compactWindow = usage.contextLimit,
): boolean {
  const occupancy =
    compactWindow <= 0 ? 1 : usage.currentTokens / compactWindow;
  return occupancy >= thresholds.summary;
}

export interface ContextCutPoint {
  readonly firstKeptIndex: number;
  readonly keptMessages: readonly MessageWithParts[];
}

/**
 * A persisted assistant owns its calls and results; synthetic inputs join their
 * preceding group. Anchored reminders open the group of the assistant they anchor.
 */
export function historyGroups(
  history: readonly MessageWithParts[],
): readonly (readonly MessageWithParts[])[] {
  const groups: MessageWithParts[][] = [];
  let reminderAnchor: string | undefined;
  for (const message of history) {
    const anchor = getReminderAnchorId(message);
    const joinsReminders =
      message.info.role === "assistant" && message.info.id === reminderAnchor;
    if (
      groups.length === 0 ||
      (anchor !== undefined && anchor !== reminderAnchor) ||
      (message.info.role === "assistant" && !joinsReminders) ||
      (message.info.role === "user" && getMessageOrigin(message) === "user")
    )
      groups.push([]);
    groups[groups.length - 1].push(message);
    reminderAnchor = anchor;
  }
  return groups;
}

export function hasUnfinishedDependencies(message: MessageWithParts): boolean {
  return (
    hasUnfinishedNativeDependencies(message) ||
    message.parts.some(
      (part) =>
        part.type === "tool" &&
        (part.state.status === "pending" || part.state.status === "running"),
    )
  );
}

export function findCutPoint(input: {
  readonly history: readonly MessageWithParts[];
  readonly keepRecentTokens: number;
  readonly media?: import("./session-media-projection.js").ResolvedMedia;
  readonly modelOrigin?: ModelOrigin;
  readonly activeReasoningByMessageId?: ReadonlyMap<string, string>;
  readonly tokenCounter: Pick<TokenCounter, "estimateTokens">;
}): ContextCutPoint {
  const { history } = input;
  if (history.length === 0) {
    return {
      firstKeptIndex: 0,
      keptMessages: [],
    };
  }

  const fullTokens = estimateHistoryForCompaction(
    history,
    input.tokenCounter,
    input.modelOrigin,
    input.activeReasoningByMessageId,
    input.media,
  );
  if (fullTokens <= input.keepRecentTokens) {
    return {
      firstKeptIndex: 0,
      keptMessages: history,
    };
  }

  let firstKeptIndex = history.length;
  let keptTokens = 0;
  const groups = historyGroups(history);
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const messageTokens = estimateHistoryForCompaction(
      groups[index],
      input.tokenCounter,
      input.modelOrigin,
      input.activeReasoningByMessageId,
      input.media,
    );
    if (
      firstKeptIndex !== history.length &&
      keptTokens + messageTokens > input.keepRecentTokens
    ) {
      break;
    }
    keptTokens += messageTokens;
    firstKeptIndex -= groups[index].length;
  }
  let groupStart = 0;
  for (const group of groups) {
    if (group.some(hasUnfinishedDependencies))
      firstKeptIndex = Math.min(firstKeptIndex, groupStart);
    groupStart += group.length;
  }

  return {
    firstKeptIndex,
    keptMessages: history.slice(firstKeptIndex),
  };
}

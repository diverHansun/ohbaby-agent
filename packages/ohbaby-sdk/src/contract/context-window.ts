export interface UiContextOccupancyComposition {
  readonly "system-prompt": number;
  readonly "builtin-tools": number;
  readonly mcp: number;
  readonly skills: number;
  /** Includes messages, tool activity and reminders for seven-category clients. */
  readonly conversation: number;
  readonly breakdown?: {
    readonly systemReminders: number;
    readonly messages: {
      readonly user: number;
      readonly assistant: number;
      readonly replayedReasoning: number;
      readonly userAttachments: number;
    };
    readonly toolActivity: {
      readonly toolCalls: number;
      readonly toolResults: number;
      readonly toolAttachments: number;
      readonly backgroundResults: number;
    };
  };
  readonly "summarized-conversation": number;
  readonly "subagent-exchanges": number;
}

export interface UiContextWindowUsage {
  readonly sessionId: string;
  readonly modelId: string;
  readonly currentTokens: number;
  readonly contextWindowTokens: number;
  readonly contextWindowRatio: number;
  readonly composition?: UiContextOccupancyComposition;
  readonly reservedOutputTokens?: number;
  readonly safetyMarginTokens?: number;
  readonly estimatedAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function counts<K extends string>(
  value: unknown,
  keys: K[],
): Record<K, number> | undefined {
  if (!isRecord(value)) return;
  const result = {} as Record<K, number>;
  for (const key of keys) {
    const n = value[key];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return;
    result[key] = n;
  }
  return result;
}

/** Keep legacy estimates as-is. New breakdowns must reconcile at both levels. */
export function parseContextOccupancyComposition(
  value: unknown,
  currentTokens: number,
): UiContextOccupancyComposition | undefined {
  if (!isRecord(value)) return;
  const base = counts(value, [
    "system-prompt",
    "builtin-tools",
    "mcp",
    "skills",
    "conversation",
    "summarized-conversation",
    "subagent-exchanges",
  ]);
  if (!base || value.breakdown === undefined) return base;
  const detail = value.breakdown;
  if (!isRecord(detail)) return;
  const reminders = counts(detail, ["systemReminders"]);
  const messages = counts(detail.messages, [
    "user",
    "assistant",
    "replayedReasoning",
    "userAttachments",
  ]);
  const toolActivity = counts(detail.toolActivity, [
    "toolCalls",
    "toolResults",
    "toolAttachments",
    "backgroundResults",
  ]);
  if (!reminders || !messages || !toolActivity) return;
  const sum = (group: Record<string, number>): number =>
    Object.values(group).reduce((a, b) => a + b, 0);
  if (
    sum(base) !== currentTokens ||
    reminders.systemReminders + sum(messages) + sum(toolActivity) !==
      base.conversation
  )
    return;
  return { ...base, breakdown: { ...reminders, messages, toolActivity } };
}

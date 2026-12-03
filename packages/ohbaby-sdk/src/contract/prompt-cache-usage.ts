export interface UiPromptCacheUsage {
  readonly sessionId: string;
  readonly accountedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheReadShare: number | null;
  /** The most recent ended request; older servers omit this field. */
  readonly latestCacheReadShare?: number | null;
}

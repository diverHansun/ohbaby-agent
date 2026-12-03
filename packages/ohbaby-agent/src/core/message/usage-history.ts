import type { TokenUsage } from "ohbaby-llm";
import { isDeepStrictEqual } from "node:util";
import { readTokenUsageMetadata } from "./token-usage-metadata.js";
import type {
  AssistantMessage,
  MessageManager,
  MessageScopeFilter,
  MessageWithParts,
} from "./types.js";

/** One ended primary-model request, including attempts with unknown final usage. */
export interface ModelUsageEntry {
  readonly requestId?: string;
  readonly endedAt: number;
  readonly usage?: TokenUsage;
}

interface LegacyUsagePart {
  readonly isSummary: boolean;
  readonly metadata?: { readonly tokenUsage?: unknown };
}

export function assistantUsageHistory(
  message: AssistantMessage,
  readLegacyParts: () => readonly LegacyUsagePart[],
): ModelUsageEntry[] {
  if (message.modelRequests?.length) {
    return message.modelRequests.flatMap((request) => {
      if (
        request.purpose !== "agent-step" ||
        request.outcome === "running" ||
        request.endedAt === undefined
      )
        return [];
      return [
        {
          requestId: request.requestId,
          endedAt: request.endedAt,
          usage: request.outcome === "success" ? request.usage : undefined,
        },
      ];
    });
  }
  const endedAt = message.time.completed;
  if (endedAt === undefined) return [];
  const parts = readLegacyParts();
  if (parts.some((part) => part.isSummary)) return [];
  let usage: TokenUsage | undefined;
  if (!message.error && message.finish !== "error") {
    for (const part of parts) {
      if (part.metadata?.tokenUsage === undefined) continue;
      const next = readTokenUsageMetadata(part.metadata);
      if (!next || (usage && !isDeepStrictEqual(next, usage)))
        return [{ endedAt }];
      usage = next;
    }
  }
  return [{ endedAt, usage }];
}

/** Custom/in-memory message managers may only expose the full-history reader. */
export async function readModelUsage(
  manager: Pick<MessageManager, "listModelUsage" | "listBySession">,
  sessionId: string,
  scope: MessageScopeFilter,
): Promise<readonly ModelUsageEntry[]> {
  if (manager.listModelUsage) return manager.listModelUsage(sessionId, scope);
  return usageFromHistory(await manager.listBySession(sessionId, scope));
}

function usageFromHistory(
  messages: readonly MessageWithParts[],
): ModelUsageEntry[] {
  return messages.flatMap(({ info, parts }) =>
    info.role === "assistant"
      ? assistantUsageHistory(info, () =>
          parts.map((part) => ({
            isSummary:
              part.type === "text" && part.metadata?.kind === "context-summary",
            metadata: "metadata" in part ? part.metadata : undefined,
          })),
        )
      : [],
  );
}

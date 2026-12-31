import { SideChatUnsupportedError } from "../session/errors.js";
import { SUMMARY_AGENT_NAME } from "../../core/context/constants.js";
import {
  isContextSummaryPart,
  isModelContextPart,
  isSystemReminderPart,
  isSkillBodyPart,
} from "../../core/message/origin.js";
import { isInterruptionFactPart } from "../../core/message/interruption.js";
import { readTokenUsageMetadata } from "../../core/message/token-usage-metadata.js";
import type {
  MessageWithParts,
  Part,
  SessionMediaRef,
  ToolPart,
} from "../../core/message/types.js";
import { SessionExportError } from "./errors.js";
import type {
  CollectedExport,
  ExportDependencies,
  ExportHeader,
  ExportMedia,
  ExportMessage,
  ExportPart,
  ExportUsage,
} from "./types.js";

type UsageTotals = NonNullable<ExportHeader["stats"]["tokens"]>;

/** Sum a figure over the requests that reported it, or omit it entirely. */
function sumReported(
  values: readonly UsageTotals[],
  key: "cacheRead" | "cacheWrite" | "cacheReportedInput",
): Partial<UsageTotals> {
  const reported = values.flatMap((usage) => usage[key] ?? []);
  return reported.length === 0
    ? {}
    : { [key]: reported.reduce((sum, value) => sum + value, 0) };
}

function sumUsage(values: readonly UsageTotals[]): UsageTotals | undefined {
  if (values.length === 0) return undefined;
  const input = values.reduce((sum, usage) => sum + usage.input, 0);
  const output = values.reduce((sum, usage) => sum + usage.output, 0);
  return {
    input,
    output,
    total: input + output,
    ...(values.every((usage) => usage.reasoning !== undefined)
      ? {
          reasoning: values.reduce(
            (sum, usage) => sum + (usage.reasoning ?? 0),
            0,
          ),
        }
      : {}),
    ...sumReported(values, "cacheRead"),
    ...sumReported(values, "cacheWrite"),
    ...sumReported(values, "cacheReportedInput"),
  };
}

function readUsage(value: unknown): UsageTotals | undefined {
  const usage = readTokenUsageMetadata({ tokenUsage: value });
  if (!usage) return undefined;
  const cache = usage.inputBreakdown;
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    total: usage.totalTokens,
    ...(usage.reasoningTokens === undefined
      ? {}
      : { reasoning: usage.reasoningTokens }),
    ...(cache?.observed.cacheRead
      ? { cacheRead: cache.cacheRead, cacheReportedInput: usage.inputTokens }
      : {}),
    ...(cache?.observed.cacheWrite ? { cacheWrite: cache.cacheWrite } : {}),
  };
}

interface MessageUsage {
  /** One entry per model request that reported usage. */
  readonly requests: readonly UsageTotals[];
  /** Undefined when missing usage would not mean anything. */
  readonly complete?: boolean;
}

function messageUsage(message: MessageWithParts): MessageUsage {
  const { info, parts } = message;
  if (info.role !== "assistant") return { requests: [] };
  const isKnown = (value?: UsageTotals): value is UsageTotals =>
    value !== undefined;
  const running = assistantStatus(message) === "running";
  const records = (info.modelRequests ?? []).map(({ outcome, usage }) => ({
    succeeded: outcome === "success",
    usage: readUsage(usage),
  }));
  const succeeded = records.filter((record) => record.succeeded);
  const requests = records.map(({ usage }) => usage).filter(isKnown);
  if (requests.length > 0)
    return {
      requests,
      ...(running || succeeded.length === 0
        ? {}
        : { complete: succeeded.every(({ usage }) => isKnown(usage)) }),
    };
  // Older messages, some of them with request records, carry the usage of a
  // single request on one of their parts instead.
  const usage = parts
    .map((part) => readUsage(part.metadata?.tokenUsage))
    .find(isKnown);
  const answered = records.length > 0 ? succeeded.length > 0 : !info.error;
  return {
    requests: usage ? [usage] : [],
    ...(running || !answered
      ? {}
      : { complete: usage !== undefined && succeeded.length <= 1 }),
  };
}

function isCompactionSummary({ info, parts }: MessageWithParts): boolean {
  return (
    info.role === "assistant" &&
    info.agent === SUMMARY_AGENT_NAME &&
    parts.some(isContextSummaryPart)
  );
}

function assistantStatus(
  message: MessageWithParts,
): NonNullable<ExportMessage["status"]> {
  const info = message.info;
  if (info.role === "assistant" && info.error)
    return info.error.name === "MessageAbortedError" ? "aborted" : "error";
  return info.time.completed !== undefined || isCompactionSummary(message)
    ? "completed"
    : "running";
}

type MediaRefs = Map<ExportMedia, SessionMediaRef>;

function exportMedia(
  refs: readonly SessionMediaRef[] | undefined,
  mediaRefs: MediaRefs,
): { media?: readonly ExportMedia[] } {
  if (!refs?.length) return {};
  return {
    media: refs.map((ref) => {
      const media: ExportMedia = {
        ...(ref.name === undefined ? {} : { name: ref.name }),
        mimeType: ref.mimeType,
        byteLength: ref.byteLength,
      };
      mediaRefs.set(media, ref);
      return media;
    }),
  };
}

/** `edit` prints its diff in the output; `write` keeps it only in metadata. */
function writeDiff({ tool, state }: ToolPart): string | undefined {
  if (tool !== "write" || state.status !== "completed") return undefined;
  const { created, dryRun, diff } = state.metadata ?? {};
  return created === false &&
    dryRun !== true &&
    typeof diff === "string" &&
    /^@@/m.test(diff)
    ? diff
    : undefined;
}

function exportPart(part: Part, mediaRefs: MediaRefs): ExportPart | undefined {
  if (
    isModelContextPart(part) ||
    isSystemReminderPart(part) ||
    isSkillBodyPart(part)
  )
    return undefined;
  const compacted =
    part.time?.compacted === undefined ? {} : { compacted: true as const };
  switch (part.type) {
    case "text":
      return {
        type: "text",
        text:
          typeof part.metadata?.displayText === "string"
            ? part.metadata.displayText
            : part.text,
        ...(isInterruptionFactPart(part)
          ? { notice: "interruption" as const }
          : {}),
        ...exportMedia(part.media, mediaRefs),
        ...compacted,
      };
    case "reasoning":
      return {
        type: "reasoning",
        text: part.text,
        ...(part.endReason === undefined ? {} : { endReason: part.endReason }),
        ...compacted,
      };
    case "tool": {
      if (part.tool === "select_tools" || part.tool === "todo_read")
        return undefined;
      const state = part.state;
      const diff = writeDiff(part);
      return {
        type: "tool",
        tool: part.tool,
        callId: part.callId,
        status: state.status,
        input: structuredClone(state.input),
        ...("output" in state && state.output !== undefined
          ? { output: state.output }
          : {}),
        ...("error" in state ? { error: state.error } : {}),
        ...(diff === undefined ? {} : { diff }),
        ...("media" in state ? exportMedia(state.media, mediaRefs) : {}),
        ...compacted,
      };
    }
    default:
      return undefined;
  }
}

function sourceOrder(part: Part): number {
  // The notice has no source position of its own; it follows what it describes.
  if (isInterruptionFactPart(part)) return Infinity;
  const value = part.metadata?.sourceOrder;
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : part.orderIndex;
}

function comparePartOrder(left: Part, right: Part): number {
  const a = sourceOrder(left);
  const b = sourceOrder(right);
  return a === b ? 0 : a - b;
}

/** The share of cached input only makes sense for the whole session. */
function withoutCacheBase(totals: UsageTotals): ExportUsage {
  const { cacheReportedInput: _, ...usage } = totals;
  return usage;
}

function exportMessage(
  message: MessageWithParts,
  mediaRefs: MediaRefs,
): ExportMessage | undefined {
  const parts = [...message.parts]
    .sort(comparePartOrder)
    .map((part) => exportPart(part, mediaRefs))
    .filter((part): part is ExportPart => part !== undefined);
  const info = message.info;
  const assistant = info.role === "assistant";
  if (parts.length === 0 && !(assistant && info.error)) return undefined;
  const runtimeInput =
    info.runtimeInput?.kind === "user-steer"
      ? undefined
      : info.runtimeInput?.kind;
  const kind =
    info.role === "system"
      ? info.kind
      : isCompactionSummary(message)
        ? "compaction-summary"
        : undefined;
  const { requests, complete } = messageUsage(message);
  const total = sumUsage(requests);
  return {
    type: "message",
    id: info.id,
    role: runtimeInput ? "system" : info.role,
    ...(kind === undefined ? {} : { kind }),
    ...(runtimeInput === undefined ? {} : { runtimeInput }),
    time: {
      created: new Date(info.time.created).toISOString(),
      ...(info.time.completed === undefined
        ? {}
        : { completed: new Date(info.time.completed).toISOString() }),
    },
    ...(assistant
      ? {
          ...(info.providerId === undefined && info.modelId === undefined
            ? {}
            : {
                model: {
                  ...(info.providerId === undefined
                    ? {}
                    : { providerId: info.providerId }),
                  ...(info.modelId === undefined
                    ? {}
                    : { modelId: info.modelId }),
                },
              }),
          status: assistantStatus(message),
          ...(info.finish === undefined ? {} : { finish: info.finish }),
          ...(info.error === undefined
            ? {}
            : {
                error: {
                  name: info.error.name,
                  ...("message" in info.error
                    ? { message: info.error.message }
                    : {}),
                  ...("retried" in info.error && info.error.retried
                    ? { retried: true as const }
                    : {}),
                },
              }),
          ...(total ? { usage: withoutCacheBase(total) } : {}),
          ...(complete === undefined ? {} : { usageComplete: complete }),
        }
      : {}),
    parts,
  };
}

export async function collectExport(
  deps: ExportDependencies,
  sessionId: string,
  now: Date,
): Promise<CollectedExport> {
  const session = await deps.sessionManager.get(sessionId);
  if (!session)
    throw new SessionExportError("SESSION_NOT_FOUND", "Session not found");
  if (session.sideChat) throw new SideChatUnsupportedError();
  if (session.isSubagent)
    throw new SessionExportError(
      "SUBAGENT_SESSION",
      "Subagent sessions cannot be exported",
    );
  const source = await deps.messageManager.listBySession(sessionId, {
    contextScopeId: undefined,
  });
  const positioned = [...source]
    .filter((message) => deps.isPositioned?.(message.info) ?? true)
    .sort((a, b) => a.info.time.created - b.info.time.created);
  const mediaRefs: MediaRefs = new Map();
  const messages = positioned
    .map((message) => exportMessage(message, mediaRefs))
    .filter((message): message is ExportMessage => message !== undefined);
  if (messages.length === 0)
    throw new SessionExportError("EMPTY_SESSION", "Nothing to export");
  // A step that only used hidden tools has no message here, but it did cost tokens.
  const usage = positioned.map(messageUsage);
  const tokens = sumUsage(usage.flatMap(({ requests }) => requests));
  const document = {
    header: {
      type: "session" as const,
      format: "ohbaby.session-export" as const,
      version: 1 as const,
      exportedAt: now.toISOString(),
      app: { name: "ohbaby-agent" as const, version: deps.appVersion },
      session: {
        id: session.id,
        title: session.title,
        projectRoot: session.workingDirectory,
        agent: session.agentName,
        status: session.status,
        createdAt: new Date(session.createdAt).toISOString(),
        updatedAt: new Date(session.updatedAt).toISOString(),
      },
      stats: {
        messageCount: messages.length,
        models: [
          ...new Set(
            positioned.flatMap(({ info }) =>
              info.role === "assistant" && info.providerId && info.modelId
                ? [`${info.providerId}/${info.modelId}`]
                : [],
            ),
          ),
        ],
        ...(tokens ? { tokens } : {}),
        usageCoverage: {
          known: usage.filter(({ complete }) => complete === true).length,
          unknown: usage.filter(({ complete }) => complete === false).length,
        },
      },
    },
    messages,
  };
  return {
    document,
    mediaRefs,
    runIds: new Map(
      positioned.flatMap(({ info }) =>
        info.runId === undefined ? [] : [[info.id, info.runId] as const],
      ),
    ),
  };
}

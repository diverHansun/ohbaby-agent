import { z } from "zod";
import { BusEvent } from "../../bus/index.js";
import type { Message, Part } from "./types.js";

const MessageTimeSchema = z.object({
  created: z.number(),
  updated: z.number().optional(),
  completed: z.number().optional(),
});

const MessageErrorSchema = z.discriminatedUnion("name", [
  z.object({
    name: z.literal("ProviderAuthError"),
    providerId: z.string(),
    message: z.string(),
  }),
  z.object({
    name: z.literal("MessageOutputLengthError"),
    kind: z.enum(["text", "tool_calls", "no_text"]).optional(),
    toolNames: z.array(z.string()).optional(),
  }),
  z.object({ name: z.literal("MessageContentFilterError") }),
  z.object({
    name: z.literal("MessageStreamInterruptedError"),
    retried: z.literal(true).optional(),
  }),
  z.object({
    name: z.literal("MessageAbortedError"),
    message: z.string(),
  }),
  z.object({
    name: z.literal("APIError"),
    message: z.string(),
    statusCode: z.number().optional(),
    isRetryable: z.boolean(),
  }),
  z.object({
    name: z.literal("Unknown"),
    message: z.string(),
  }),
]);

const RuntimeInputSchema = z.object({
  kind: z.enum([
    "user-steer",
    "background-task-result",
    "subagent-result",
    "subagent-status",
    "subagent-message",
  ]),
  inputId: z.string(),
  targetRunId: z.string(),
  sourceId: z.string(),
});
const RequestRecordSchema = z.object({
  requestId: z.string(),
  inputIds: z.array(z.string()).readonly().optional(),
  messageId: z.string(),
  attempt: z.number(),
  startedAt: z.number(),
  firstTextAt: z.number().optional(),
  endedAt: z.number().optional(),
  retryScheduled: z.literal(true).optional(),
  endTimeSource: z.literal("recovery").optional(),
  outcome: z.enum(["running", "success", "error", "aborted"]),
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      totalTokens: z.number().int().nonnegative(),
      reasoningTokens: z.number().int().nonnegative().optional(),
      inputBreakdown: z
        .object({
          uncached: z.number().int().nonnegative(),
          cacheRead: z.number().int().nonnegative(),
          cacheWrite: z.number().int().nonnegative(),
          observed: z.object({
            cacheRead: z.boolean(),
            cacheWrite: z.boolean(),
          }),
        })
        .optional(),
    })
    .optional(),
});
const ConversationToolsSchema = z
  .array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
      inputSchema: z.record(z.string(), z.unknown()),
    }),
  )
  .optional();
const ConversationChangeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("baseline"),
    route: z.string(),
    summaryId: z.string().optional(),
    removedToolNames: z.array(z.string()).optional(),
    effort: z.string().optional(),
    tools: ConversationToolsSchema,
  }),
  z.object({
    kind: z.literal("update"),
    messageId: z.string(),
    position: z.enum(["before", "after"]),
    toolPositions: z.array(z.number().int().nonnegative()).optional(),
    effort: z.string().optional(),
    tools: ConversationToolsSchema,
  }),
  z.object({ kind: z.literal("reuse") }),
]);
const ModelRequestRecordSchema = z.discriminatedUnion("purpose", [
  RequestRecordSchema.extend({
    purpose: z.literal("agent-step"),
    conversationChange: ConversationChangeSchema.optional(),
    runId: z.string(),
    step: z.number(),
  }),
  RequestRecordSchema.extend({
    purpose: z.literal("context-summary"),
    compactionId: z.string(),
  }),
]);
const MessageSchema: z.ZodType<Message> = z.discriminatedUnion("role", [
  z.object({
    id: z.string(),
    sessionId: z.string(),
    contextScopeId: z.string().optional(),
    runId: z.string().optional(),
    role: z.literal("user"),
    runtimeInput: RuntimeInputSchema.optional(),
    time: MessageTimeSchema,
    agent: z.string(),
    model: z
      .object({
        providerId: z.string(),
        modelId: z.string(),
      })
      .optional(),
    system: z.string().optional(),
    tools: z.record(z.boolean()).optional(),
  }),
  z.object({
    id: z.string(),
    sessionId: z.string(),
    contextScopeId: z.string().optional(),
    runId: z.string().optional(),
    role: z.literal("assistant"),
    runtimeInput: RuntimeInputSchema.optional(),
    modelRequests: z.array(ModelRequestRecordSchema).optional(),
    time: MessageTimeSchema,
    agent: z.string(),
    parentId: z.string().optional(),
    providerId: z.string().optional(),
    modelId: z.string().optional(),
    finish: z.string().optional(),
    error: MessageErrorSchema.optional(),
  }),
  z.object({
    id: z.string(),
    sessionId: z.string(),
    contextScopeId: z.string().optional(),
    runId: z.string().optional(),
    role: z.literal("system"),
    runtimeInput: RuntimeInputSchema.optional(),
    time: MessageTimeSchema,
    kind: z.union([z.literal("abort"), z.literal("error"), z.literal("info")]),
    agent: z.string().optional(),
  }),
]);

const PartBaseSchema = {
  id: z.string(),
  messageId: z.string(),
  contextScopeId: z.string().optional(),
  sessionId: z.string(),
  orderIndex: z.number(),
  time: z
    .object({
      compacted: z.number().optional(),
    })
    .optional(),
} as const;

const ToolStateSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("pending"),
    input: z.record(z.unknown()),
    raw: z.string(),
  }),
  z.object({
    status: z.literal("running"),
    input: z.record(z.unknown()),
    title: z.string().optional(),
  }),
  z.object({
    status: z.literal("completed"),
    input: z.record(z.unknown()),
    output: z.string(),
    metadata: z.record(z.unknown()).optional(),
  }),
  z.object({
    status: z.literal("error"),
    output: z.string().optional(),
    input: z.record(z.unknown()),
    error: z.string(),
    metadata: z.record(z.unknown()).optional(),
  }),
  z.object({
    status: z.literal("aborted"),
    input: z.record(z.unknown()),
    error: z.literal("Tool execution aborted by user"),
    metadata: z.record(z.unknown()).optional(),
  }),
]);

const PartSchema: z.ZodType<Part> = z.discriminatedUnion("type", [
  z.object({
    ...PartBaseSchema,
    type: z.literal("text"),
    text: z.string(),
    synthetic: z.boolean().optional(),
    ignored: z.boolean().optional(),
    metadata: z.record(z.unknown()).optional(),
  }),
  z.object({
    ...PartBaseSchema,
    type: z.literal("reasoning"),
    endReason: z.enum(["normal", "interrupted", "failed"]).optional(),
    text: z.string(),
    metadata: z.record(z.unknown()).optional(),
  }),
  z.object({
    ...PartBaseSchema,
    type: z.literal("tool"),
    callId: z.string(),
    tool: z.string(),
    state: ToolStateSchema,
    metadata: z.record(z.unknown()).optional(),
  }),
]);

export const MessageEvent = {
  Updated: BusEvent.define(
    "message.updated",
    z.object({
      info: MessageSchema,
    }),
  ),
  Removed: BusEvent.define(
    "message.removed",
    z.object({
      sessionId: z.string(),
      messageId: z.string(),
    }),
  ),
  PartUpdated: BusEvent.define(
    "message.part-updated",
    z.object({
      part: PartSchema,
      delta: z.string().optional(),
    }),
  ),
  PartRemoved: BusEvent.define(
    "message.part-removed",
    z.object({
      sessionId: z.string(),
      messageId: z.string(),
      partId: z.string(),
    }),
  ),
} as const;

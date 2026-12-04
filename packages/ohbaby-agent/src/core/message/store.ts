import { applyMessagePatch } from "./message-patch.js";
import {
  compareMessages,
  decodeMessagePage,
  makeMessagePage,
  validateMessageIds,
} from "./pagination.js";
import { isDeepStrictEqual } from "node:util";
import { ModelStateSchema, validateNativeProjection } from "ohbaby-llm";
import { createTokenUsageMetadata } from "./token-usage-metadata.js";
import type {
  MessagePage,
  MessagePageOptions,
  ReasoningPart,
  Message,
  ModelStatePart,
  ToolPart,
  StoreModelStepInput,
  CommitModelStepResult,
  MessageStore,
  MessageWithParts,
  MessageScopeFilter,
  Part,
  CreatePartInput,
  CommitCompactionResult,
  UpdateMessagePatch,
  UpdatePartPatch,
  UpdatePartCondition,
  StoreCompactionInput,
  TextPart,
  RunSummaryWindow,
} from "./types.js";
import {
  isContextSummaryPart,
  isModelContextPart,
  MODEL_CONTEXT_RUNTIME_KIND,
} from "./origin.js";

export function createInMemoryMessageStore(): MessageStore {
  const messages = new Map<string, Message>();
  const rewoundMessages = new Map<string, string>();
  const parts = new Map<string, Part>();

  function clone<T>(value: T): T {
    return structuredClone(value);
  }

  function listPartsForMessage(messageId: string): Part[] {
    return Array.from(parts.values())
      .filter((part) => part.messageId === messageId)
      .sort((left, right) => left.orderIndex - right.orderIndex)
      .map(clone);
  }

  function touchMessage(messageId: string, updatedAt: number): void {
    const message = messages.get(messageId);
    if (!message) {
      return;
    }
    messages.set(messageId, {
      ...message,
      time: {
        ...message.time,
        updated: updatedAt,
      },
    });
  }

  function createPart(input: {
    readonly message: Message;
    readonly partId: string;
    readonly data: CreatePartInput;
  }): Part {
    const orderIndex = Array.from(parts.values()).filter(
      (part) => part.messageId === input.message.id,
    ).length;

    return {
      contextScopeId: input.message.contextScopeId,
      id: input.partId,
      messageId: input.message.id,
      sessionId: input.message.sessionId,
      orderIndex,
      ...input.data,
    };
  }

  function visibleHistory(
    sessionId: string,
    scope?: MessageScopeFilter,
  ): Message[] {
    return [...messages.values()]
      .filter(
        (m) =>
          m.sessionId === sessionId &&
          !rewoundMessages.has(m.id) &&
          (scope === undefined || scope.contextScopeId === m.contextScopeId),
      )
      .sort((a, b) => a.time.created - b.time.created);
  }

  function nextCreatedAt(
    sessionId: string,
    scope: string | undefined,
    now: number,
  ): number {
    let at = now;
    for (const m of messages.values())
      if (
        m.sessionId === sessionId &&
        m.contextScopeId === scope &&
        !rewoundMessages.has(m.id)
      )
        at = Math.max(at, m.time.created + 1);
    return at;
  }

  function listPage(
    sessionId: string,
    options: MessagePageOptions = {},
    runId?: string,
  ): MessagePage {
    const { limit, cursor, direction } = decodeMessagePage(
      sessionId,
      options,
      runId,
    );
    const entries = [...messages.values()]
      .filter(
        (message) =>
          message.sessionId === sessionId &&
          !rewoundMessages.has(message.id) &&
          (options.scope === undefined ||
            message.contextScopeId === options.scope.contextScopeId) &&
          (runId === undefined ||
            message.runId === runId ||
            (message.runId === undefined &&
              options.includeRunSummaries !== undefined &&
              summaryInWindow(message, options.includeRunSummaries))) &&
          (options.positionedForTranscript?.(message) ?? true) &&
          (cursor === undefined ||
            (direction === "before"
              ? message.time.created < cursor.createdAt ||
                (message.time.created === cursor.createdAt &&
                  message.id < cursor.id)
              : message.time.created > cursor.createdAt ||
                (message.time.created === cursor.createdAt &&
                  message.id > cursor.id))),
      )
      .sort((a, b) =>
        direction === "before" ? compareMessages(b, a) : compareMessages(a, b),
      )
      .slice(0, limit + 1)
      .map((message) => ({
        info: clone(message),
        parts: listPartsForMessage(message.id),
      }));
    return makeMessagePage(sessionId, options, entries, limit, runId);
  }

  function summaryInWindow(
    message: Message,
    window: RunSummaryWindow,
  ): boolean {
    const at =
      message.role === "assistant"
        ? (message.modelRequests?.find(
            (request) => request.purpose === "context-summary",
          )?.startedAt ?? message.time.created)
        : message.time.created;
    return (
      at >= window.startedAt &&
      (window.completedAt === undefined || at <= window.completedAt) &&
      (window.nextStartedAt === undefined || at < window.nextStartedAt) &&
      listPartsForMessage(message.id).some(isContextSummaryPart)
    );
  }

  return {
    runtimeInputMemory: {
      nextCreatedAt,
      updateInfo(message): void {
        messages.set(message.id, clone(message));
      },
      get(messageId): MessageWithParts | undefined {
        const info = messages.get(messageId);
        return info
          ? { info: clone(info), parts: listPartsForMessage(messageId) }
          : undefined;
      },
      put(message): void {
        const prepared = clone(message);
        const existing = messages.get(prepared.info.id);
        if (
          existing &&
          (existing.sessionId !== prepared.info.sessionId ||
            existing.contextScopeId !== prepared.info.contextScopeId ||
            existing.role !== prepared.info.role)
        )
          throw new Error("Runtime input message owner conflict");
        const seen = new Set<string>();
        for (const part of prepared.parts) {
          if (
            part.messageId !== prepared.info.id ||
            part.sessionId !== prepared.info.sessionId ||
            part.contextScopeId !== prepared.info.contextScopeId ||
            seen.has(part.id) ||
            (parts.has(part.id) &&
              parts.get(part.id)?.messageId !== prepared.info.id)
          )
            throw new Error("Runtime input part owner conflict");
          seen.add(part.id);
        }
        for (const [id, part] of parts)
          if (part.messageId === prepared.info.id) parts.delete(id);
        messages.set(prepared.info.id, prepared.info);
        for (const part of prepared.parts) parts.set(part.id, part);
      },
    },
    async listPageBySession(sessionId, options): Promise<MessagePage> {
      await Promise.resolve();
      return listPage(sessionId, options);
    },
    async listPageByRun(sessionId, runId, options): Promise<MessagePage> {
      await Promise.resolve();
      return listPage(sessionId, options, runId);
    },
    async listByIds(sessionId, messageIds): Promise<MessageWithParts[]> {
      await Promise.resolve();
      validateMessageIds(messageIds);
      const ids = new Set(messageIds);
      return [...messages.values()]
        .filter(
          (message) =>
            message.sessionId === sessionId &&
            !rewoundMessages.has(message.id) &&
            ids.has(message.id),
        )
        .sort(compareMessages)
        .map((message) => ({
          info: clone(message),
          parts: listPartsForMessage(message.id),
        }));
    },
    async getPart(partId): Promise<Part | undefined> {
      await Promise.resolve();
      const part = parts.get(partId);
      return part === undefined ? undefined : clone(part);
    },
    async saveReasoningPart(input): Promise<ReasoningPart | undefined> {
      await Promise.resolve();
      const message = messages.get(input.messageId);
      if (message === undefined)
        throw new Error(`Message not found: ${input.messageId}`);
      if (
        input.sessionId !== undefined &&
        input.sessionId !== message.sessionId
      )
        throw new Error("Reasoning identity belongs to another session");
      const existing = parts.get(input.partId);
      if (
        existing !== undefined &&
        (existing.messageId !== input.messageId ||
          existing.type !== "reasoning")
      )
        throw new Error("Reasoning identity belongs to another part");
      if (input.text === "")
        return existing === undefined ? undefined : clone(existing);
      const part: ReasoningPart = {
        ...existing,
        id: input.partId,
        messageId: message.id,
        sessionId: message.sessionId,
        contextScopeId: message.contextScopeId,
        orderIndex:
          existing?.orderIndex ?? listPartsForMessage(message.id).length,
        type: "reasoning",
        text: input.text,
        ...(input.endReason === undefined
          ? {}
          : { endReason: input.endReason }),
        metadata: {
          ...existing?.metadata,
          ...input.metadata,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
        },
      };
      parts.set(part.id, clone(part));
      return clone(part);
    },
    commitModelStep(
      input: StoreModelStepInput,
    ): Promise<CommitModelStepResult> {
      const message = messages.get(input.assistantMessageId);
      const prepared = prepareModelStep(
        message,
        listPartsForMessage(input.assistantMessageId),
        input,
      );
      for (const part of prepared.insertedParts) {
        if (parts.has(part.id))
          throw new Error(`Part already exists: ${part.id}`);
      }
      // All validation and cloning happen before touching either map.
      const result = clone(prepared.result);
      for (const part of prepared.updatedParts) parts.set(part.id, part);
      for (const part of prepared.insertedParts) parts.set(part.id, part);
      messages.set(prepared.result.message.id, prepared.result.message);
      return Promise.resolve(result);
    },
    insertMessage(message, appendToHistory): Promise<Message> {
      if (messages.has(message.id)) {
        return Promise.reject(
          new Error(`Message already exists: ${message.id}`),
        );
      }
      const saved = appendToHistory
        ? {
            ...message,
            time: {
              ...message.time,
              created: nextCreatedAt(
                message.sessionId,
                message.contextScopeId,
                message.time.created,
              ),
            },
          }
        : message;
      messages.set(message.id, clone(saved));
      return Promise.resolve(saved);
    },

    getMessage(messageId: string): Promise<Message | undefined> {
      const message = messages.get(messageId);
      return Promise.resolve(message ? clone(message) : undefined);
    },

    updateMessage(
      messageId: string,
      patch: UpdateMessagePatch,
    ): Promise<Message> {
      const existing = messages.get(messageId);
      if (!existing) {
        return Promise.reject(new Error(`Message not found: ${messageId}`));
      }
      const updated = applyMessagePatch(existing, patch);
      messages.set(messageId, clone(updated));
      return Promise.resolve(clone(updated));
    },

    appendPart(input: {
      readonly message: Message;
      readonly partId: string;
      readonly data: CreatePartInput;
      readonly updatedAt: number;
    }): Promise<Part> {
      if (!messages.has(input.message.id)) {
        return Promise.reject(
          new Error(`Message not found: ${input.message.id}`),
        );
      }
      const part = createPart(input);
      parts.set(part.id, clone(part));
      touchMessage(input.message.id, input.updatedAt);
      return Promise.resolve(clone(part));
    },

    appendModelContextPart(input: {
      readonly messageId: string;
      readonly partId: string;
      readonly text: string;
      readonly updatedAt: number;
    }): Promise<{ readonly inserted: boolean; readonly part: TextPart }> {
      const message = messages.get(input.messageId);
      if (!message) {
        return Promise.reject(
          new Error(`Message not found: ${input.messageId}`),
        );
      }
      const existing = listPartsForMessage(input.messageId).find(
        isModelContextPart,
      );
      if (existing?.type === "text") {
        return Promise.resolve({ inserted: false, part: existing });
      }
      const part: TextPart = {
        contextScopeId: message.contextScopeId,
        id: input.partId,
        messageId: input.messageId,
        metadata: { kind: MODEL_CONTEXT_RUNTIME_KIND },
        orderIndex: listPartsForMessage(input.messageId).length,
        sessionId: message.sessionId,
        synthetic: true,
        text: input.text,
        type: "text",
      };
      parts.set(part.id, clone(part));
      touchMessage(input.messageId, input.updatedAt);
      return Promise.resolve({ inserted: true, part: clone(part) });
    },

    updatePart(
      partId: string,
      patch: Omit<UpdatePartPatch, "delta">,
      updatedAt: number,
      condition?: UpdatePartCondition,
    ): Promise<Part> {
      const existing = parts.get(partId);
      if (!existing) {
        return Promise.reject(new Error(`Part not found: ${partId}`));
      }
      if (
        condition?.ifToolUnfinished &&
        (existing.type !== "tool" ||
          (existing.state.status !== "pending" &&
            existing.state.status !== "running"))
      )
        return Promise.resolve(clone(existing));
      const updated = { ...existing, ...patch } as Part;
      parts.set(partId, clone(updated));
      touchMessage(existing.messageId, updatedAt);
      return Promise.resolve(clone(updated));
    },

    commitCompaction(
      input: StoreCompactionInput,
    ): Promise<CommitCompactionResult | undefined> {
      input.signal?.throwIfAborted();
      const expectedPartIds = new Set(
        input.expectedParts.map((part) => part.id),
      );
      if (expectedPartIds.size !== input.expectedParts.length) {
        throw new Error("Compaction expected parts contain duplicate ids");
      }
      for (const expected of input.expectedMessages ?? []) {
        if (
          expected.info.sessionId !== input.sessionId ||
          expected.info.contextScopeId !== input.contextScopeId
        ) {
          throw new Error(
            `Compaction message belongs to another scope: ${expected.info.id}`,
          );
        }
        const message = messages.get(expected.info.id);
        if (
          !message ||
          rewoundMessages.has(message.id) ||
          JSON.stringify(message) !== JSON.stringify(expected.info) ||
          JSON.stringify(listPartsForMessage(expected.info.id)) !==
            JSON.stringify(expected.parts)
        ) {
          return Promise.resolve(undefined);
        }
      }
      const targets: Part[] = [];
      for (const expectedPart of input.expectedParts) {
        if (
          expectedPart.sessionId !== input.sessionId ||
          expectedPart.contextScopeId !== input.contextScopeId
        ) {
          throw new Error(
            `Compaction part belongs to another scope: ${expectedPart.id}`,
          );
        }
        const part = parts.get(expectedPart.id);
        if (!part || rewoundMessages.has(part.messageId)) {
          return Promise.resolve(undefined);
        }
        if (
          part.sessionId !== input.sessionId ||
          part.contextScopeId !== input.contextScopeId
        ) {
          throw new Error(
            `Compaction part belongs to another scope: ${expectedPart.id}`,
          );
        }
        if (
          part.time?.compacted !== undefined ||
          JSON.stringify(part) !== JSON.stringify(expectedPart)
        ) {
          return Promise.resolve(undefined);
        }
        targets.push(part);
      }
      if (input.summary !== undefined) {
        if (messages.has(input.summary.message.id)) {
          throw new Error(
            `Message already exists: ${input.summary.message.id}`,
          );
        }
        if (parts.has(input.summary.partId)) {
          throw new Error(`Part already exists: ${input.summary.partId}`);
        }
      }

      const summaryPart =
        input.summary === undefined
          ? undefined
          : (createPart({
              data: input.summary.data,
              message: input.summary.message,
              partId: input.summary.partId,
            }) as TextPart);
      if (input.summary !== undefined && summaryPart !== undefined) {
        messages.set(input.summary.message.id, clone(input.summary.message));
        parts.set(summaryPart.id, clone(summaryPart));
      }
      const updatedParts = targets.map((part) => {
        const updated = {
          ...part,
          time: { ...part.time, compacted: input.compactedAt },
        } as Part;
        parts.set(updated.id, clone(updated));
        touchMessage(updated.messageId, input.updatedAt);
        return clone(updated);
      });

      return Promise.resolve({
        ...(input.summary === undefined || summaryPart === undefined
          ? {}
          : {
              summary: {
                message: clone(input.summary.message),
                part: clone(summaryPart),
              },
            }),
        updatedParts,
      });
    },

    listBySession(
      sessionId: string,
      options?: MessageScopeFilter,
    ): Promise<MessageWithParts[]> {
      const sessionMessages = visibleHistory(sessionId, options);
      return Promise.resolve(
        sessionMessages.map((message) => ({
          info: clone(message),
          parts: listPartsForMessage(message.id),
        })),
      );
    },

    markRewound(sessionId, fromMessageId, rewoundAt): Promise<string[]> {
      const history = visibleHistory(sessionId, { contextScopeId: undefined });
      const start = history.findIndex(
        (message) => message.id === fromMessageId,
      );
      const ids =
        start < 0 ? [] : history.slice(start).map((message) => message.id);
      for (const id of ids) rewoundMessages.set(id, rewoundAt);
      return Promise.resolve(ids);
    },
    deleteMessage(messageId: string): Promise<void> {
      const message = messages.get(messageId);
      if (!message) {
        return Promise.resolve();
      }
      rewoundMessages.delete(messageId);
      messages.delete(messageId);
      for (const [partId, part] of parts.entries()) {
        if (part.messageId === messageId) {
          parts.delete(partId);
        }
      }
      return Promise.resolve();
    },

    deleteBySession(sessionId: string): Promise<void> {
      for (const [messageId, message] of messages.entries()) {
        if (message.sessionId === sessionId) {
          rewoundMessages.delete(messageId);
          messages.delete(messageId);
        }
      }
      for (const [partId, part] of parts.entries()) {
        if (part.sessionId === sessionId) {
          parts.delete(partId);
        }
      }
      return Promise.resolve();
    },
  };
}

/** Shared preparation keeps both stores' validation and usage ownership identical. */
export function prepareModelStep(
  message: Message | undefined,
  existingParts: readonly Part[],
  input: StoreModelStepInput,
): {
  readonly result: CommitModelStepResult;
  readonly insertedParts: readonly Part[];
  readonly updatedParts: readonly Part[];
} {
  if (message?.role !== "assistant")
    throw new Error("Model step requires an existing assistant message");
  if (
    message.time.completed !== undefined ||
    existingParts.some(
      (part) => part.type === "model-state" || part.type === "tool",
    )
  )
    throw new Error("Assistant model step is already committed or completed");
  if (
    !Number.isFinite(input.completedAt) ||
    !["stop", "tool_calls", "content_filter"].includes(input.finishReason)
  )
    throw new Error("Cannot commit an incomplete model step");
  const modelState = ModelStateSchema.parse(input.modelState);
  if (
    modelState.origin.protocol !== modelState.output.protocol ||
    (message.providerId !== undefined &&
      message.providerId !== modelState.origin.provider) ||
    (message.modelId !== undefined &&
      message.modelId !== modelState.origin.model)
  )
    throw new Error("Model step source does not match its assistant message");
  if (
    modelState.output.protocol === "openai-responses" &&
    modelState.output.items.some(
      (item) => item.status !== undefined && item.status !== "completed",
    )
  )
    throw new Error("Cannot commit incomplete native items");
  const callIds = new Set(input.tools.map((tool) => tool.callId));
  if (callIds.size !== input.tools.length)
    throw new Error("Model step contains duplicate tool call ids");
  for (const tool of input.tools) {
    if (
      tool.callId.trim() === "" ||
      !isDeepStrictEqual(JSON.parse(tool.argumentsJson), tool.arguments)
    )
      throw new Error(
        "Model step tool arguments do not match their raw projection",
      );
  }
  const selectedText =
    input.textPartId === undefined
      ? existingParts.find(
          (part) => part.type === "text" && !part.synthetic && !part.ignored,
        )
      : existingParts.find((part) => part.id === input.textPartId);
  if (selectedText !== undefined && selectedText.type !== "text")
    throw new Error("Model step text part is not text");
  if (input.textPartId !== undefined && selectedText === undefined)
    throw new Error("Model step text part does not belong to this assistant");
  if (
    existingParts.some(
      (part) =>
        part.type === "text" &&
        part.id !== selectedText?.id &&
        !part.synthetic &&
        !part.ignored &&
        part.text !== "",
    )
  )
    throw new Error("Model step has multiple visible text projections");
  const text = input.text ?? selectedText?.text ?? "";
  validateNativeProjection(
    {
      role: "assistant",
      content: text,
      toolCalls: input.tools.map((tool) => ({
        callId: tool.callId,
        name: tool.name,
        argumentsJson: tool.argumentsJson,
      })),
    },
    modelState.output,
  );
  if (input.toolPartIds.length !== input.tools.length)
    throw new Error("Model step tool part ids do not match tool calls");
  const ids = [
    input.statePartId,
    ...(selectedText === undefined && text !== "" ? [input.newTextPartId] : []),
    ...input.toolPartIds,
  ];
  if (
    new Set(ids).size !== ids.length ||
    ids.some((id) => existingParts.some((part) => part.id === id))
  )
    throw new Error("Model step contains duplicate part ids");
  let nextOrder = existingParts.reduce(
    (next, part) => Math.max(next, part.orderIndex + 1),
    0,
  );
  const base = {
    messageId: message.id,
    sessionId: message.sessionId,
    ...(message.contextScopeId === undefined
      ? {}
      : { contextScopeId: message.contextScopeId }),
  };
  const textPart: TextPart | undefined =
    selectedText === undefined
      ? text === ""
        ? undefined
        : {
            ...base,
            id: input.newTextPartId,
            orderIndex: nextOrder++,
            type: "text",
            text,
          }
      : { ...selectedText, text };
  const modelStatePart: ModelStatePart = {
    ...base,
    id: input.statePartId,
    orderIndex: nextOrder++,
    type: "model-state",
    modelState,
  };
  const toolParts: ToolPart[] = input.tools.map((tool, index) => ({
    ...base,
    id: input.toolPartIds[index],
    orderIndex: nextOrder++,
    type: "tool",
    callId: tool.callId,
    tool: tool.name,
    ...(tool.metadata === undefined ? {} : { metadata: tool.metadata }),
    state: {
      status: "pending",
      input: tool.arguments,
      raw: tool.argumentsJson,
    },
  }));
  const carrier = textPart ?? toolParts.at(0) ?? modelStatePart;
  const metadata = createTokenUsageMetadata(input.tokenUsage);
  const updatedParts: Part[] = existingParts.flatMap((part) => {
    if (part.id === selectedText?.id) return [];
    if (part.metadata?.tokenUsage === undefined) return [];
    const { tokenUsage: _usage, ...rest } = part.metadata;
    return [{ ...part, metadata: rest }];
  });
  const withUsage = <T extends Part>(part: T): T => {
    const { tokenUsage: _usage, ...rest } = part.metadata ?? {};
    return {
      ...part,
      ...(Object.keys(rest).length > 0 ||
      (part.id === carrier.id && metadata !== undefined)
        ? { metadata: { ...rest, ...(part.id === carrier.id ? metadata : {}) } }
        : { metadata: undefined }),
    };
  };
  const result: CommitModelStepResult = {
    message: {
      ...message,
      finish: input.finishReason,
      time: {
        ...message.time,
        updated: input.completedAt,
        completed: input.completedAt,
      },
    },
    modelStatePart: withUsage(modelStatePart),
    ...(textPart === undefined ? {} : { textPart: withUsage(textPart) }),
    toolParts: toolParts.map(withUsage),
  };
  if (result.textPart !== undefined && selectedText !== undefined)
    updatedParts.push(result.textPart);
  const insertedParts = [
    ...(result.textPart !== undefined && selectedText === undefined
      ? [result.textPart]
      : []),
    result.modelStatePart,
    ...result.toolParts,
  ];
  return structuredClone({ result, insertedParts, updatedParts });
}

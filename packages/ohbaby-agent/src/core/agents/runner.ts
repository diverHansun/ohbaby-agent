import { mergeReasoningIntent } from "ohbaby-llm";
import type { LifecycleEvent } from "../lifecycle/index.js";
import type { ModelToolDefinition } from "ohbaby-llm";
import type { ToolDefinition } from "../tool-scheduler/index.js";
import type {
  AgentRunDeps,
  AgentRunEventSource,
  AgentRunInput,
  AgentRunResult,
} from "./types.js";

interface ResolvedRunScope {
  readonly agentInstanceId?: string;
  readonly contextScopeId?: string;
  readonly isSubagent: boolean;
  readonly parentSessionId?: string;
  readonly sessionId: string;
}

export function toModelTools(
  definitions: readonly ToolDefinition[],
): ModelToolDefinition[] {
  return definitions.map((definition) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.parameters,
  }));
}

function abortReason(signal: AbortSignal | undefined): string {
  if (signal && typeof signal.reason === "string" && signal.reason.length > 0) {
    return signal.reason;
  }
  return "agent run aborted";
}

function bindAgentAbort(input: {
  readonly cancel: (runId: string, reason?: string) => void;
  readonly runId: string;
  readonly signal?: AbortSignal;
}): () => void {
  const signal = input.signal;
  if (!signal) {
    return () => undefined;
  }
  const abort = (): void => {
    try {
      input.cancel(input.runId, abortReason(signal));
    } catch {
      // The run may already be terminal.
    }
  };
  if (signal.aborted) {
    abort();
    return () => undefined;
  }
  signal.addEventListener("abort", abort, { once: true });
  return () => {
    signal.removeEventListener("abort", abort);
  };
}

async function writeInitialUserMessage(
  deps: Pick<AgentRunDeps, "messageManager">,
  input: Pick<
    AgentRunInput,
    | "agentName"
    | "contextScopeId"
    | "initialUserMessageId"
    | "displayUserText"
    | "initialUserParts"
    | "initialUserPrompt"
    | "sessionId"
  >,
): Promise<string | undefined> {
  if (!input.initialUserPrompt && !input.initialUserParts?.length) {
    return undefined;
  }

  const message = await deps.messageManager.createMessage({
    appendToHistory: true,
    agent: input.agentName,
    ...(input.initialUserMessageId === undefined
      ? {}
      : { id: input.initialUserMessageId }),
    ...(input.contextScopeId === undefined
      ? {}
      : { contextScopeId: input.contextScopeId }),
    role: "user",
    sessionId: input.sessionId,
  });
  const parts = input.initialUserParts ?? [
    {
      type: "text" as const,
      text: input.initialUserPrompt ?? "",
      ...(input.displayUserText === undefined
        ? {}
        : { metadata: { displayText: input.displayUserText } }),
    },
  ];
  try {
    for (const part of parts)
      await deps.messageManager.appendPart(message.id, part);
  } catch (error) {
    await deps.messageManager.removeMessage(message.id);
    throw error;
  }
  return message.id;
}

function completionError(input: {
  readonly completionError?: string;
  readonly signal?: AbortSignal;
}): string | undefined {
  return (
    input.completionError ??
    (input.signal?.aborted ? abortReason(input.signal) : undefined)
  );
}

function preSubscribeRunEvents(input: {
  readonly runEventSource: AgentRunEventSource;
  readonly runId: string;
}): {
  readonly events: AsyncIterable<LifecycleEvent>;
  close(): Promise<void>;
} {
  const iterator = input.runEventSource
    .subscribeRunEvents(input.runId)
    [Symbol.asyncIterator]();
  return {
    events: {
      [Symbol.asyncIterator](): AsyncIterator<LifecycleEvent> {
        return iterator;
      },
    },
    async close(): Promise<void> {
      await iterator.return?.();
    },
  };
}

function resolveRunScope(input: AgentRunInput): ResolvedRunScope {
  const scope = input.contextScope;
  if (scope === undefined) {
    return {
      agentInstanceId: input.agentInstanceId,
      contextScopeId: input.contextScopeId,
      isSubagent: input.isSubagent ?? input.parentSessionId !== undefined,
      parentSessionId: input.parentSessionId,
      sessionId: input.sessionId,
    };
  }
  scope.assertSession({
    agentName: input.agentName,
    contextScopeId: input.contextScopeId,
    instanceId: input.agentInstanceId,
    parentSessionId: input.parentSessionId,
    sessionId: input.sessionId,
  });
  return scope.toRunCreateOptions();
}

export async function runAgent(
  deps: AgentRunDeps,
  input: AgentRunInput,
): Promise<AgentRunResult> {
  input.preparationSignal?.throwIfAborted();
  const reasoning =
    input.reasoning === undefined
      ? undefined
      : mergeReasoningIntent(input.reasoning);
  const runEventSource = deps.runEventSource;
  if (input.waitMode === "stream" && !runEventSource) {
    throw new Error("Agent run event source is required for stream mode");
  }

  const scope = resolveRunScope(input);
  const tools = await deps.toolScheduler.getAvailableTools({
    agentName: input.agentName,
    isSubagent: scope.isSubagent,
    sessionId: scope.sessionId,
    contextScopeId: scope.contextScopeId,
    runId: input.runId,
    configScope: input.configScope,
  });

  input.preparationSignal?.throwIfAborted();
  const userMessageId = await writeInitialUserMessage(deps, {
    agentName: input.agentName,
    contextScopeId: scope.contextScopeId,
    initialUserMessageId: input.initialUserMessageId,
    displayUserText: input.displayUserText,
    initialUserParts: input.initialUserParts,
    initialUserPrompt: input.initialUserPrompt,
    sessionId: scope.sessionId,
  });
  const preSubscribed =
    input.waitMode === "stream" && input.runId && runEventSource
      ? preSubscribeRunEvents({ runEventSource, runId: input.runId })
      : undefined;
  let record: Awaited<ReturnType<AgentRunDeps["runCoordinator"]["create"]>>;
  try {
    input.preparationSignal?.throwIfAborted();
    record = await deps.runCoordinator.create({
      ...(input.onInputReady ? { onInputReady: input.onInputReady } : {}),
      runModel: input.runModel,
      promptCacheSessionId: input.promptCacheSessionId,
      preparationSignal: input.preparationSignal,
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(scope.agentInstanceId === undefined
        ? {}
        : { agentInstanceId: scope.agentInstanceId }),
      agent: input.agentName,
      parentSessionId: scope.parentSessionId,
      ...(scope.contextScopeId === undefined
        ? {}
        : { contextScopeId: scope.contextScopeId }),
      executionId: input.executionId,
      scratchIsWorkingDirectory: input.scratchIsWorkingDirectory,
      directory:
        input.workdir ??
        (scope.isSubagent ? input.environment?.workdir : undefined) ??
        input.projectRoot,
      projectRoot: input.projectRoot,
      configScope: input.configScope,
      isSubagent: scope.isSubagent,
      ...(userMessageId === undefined
        ? {}
        : { initiatingUserMessageId: userMessageId }),
      maxSteps: input.maxSteps,
      modelId: input.modelId,
      parentMessageId: userMessageId ?? input.parentMessageId,
      runId: input.runId,
      sessionId: scope.sessionId,
      tools: toModelTools(tools),
      triggerSource: input.triggerSource,
    });
  } catch (error) {
    await preSubscribed?.close();
    if (userMessageId) {
      try {
        await deps.messageManager.removeMessage(userMessageId);
      } catch {
        // Preserve the run creation error so callers can still classify busy sessions.
      }
    }
    throw error;
  }
  if (input.runId && record.runId !== input.runId) {
    const reason = `Agent run coordinator created unexpected run id: ${record.runId}`;
    try {
      deps.runCoordinator.cancel(record.runId, reason);
    } finally {
      try {
        deps.runCoordinator.revokePermissionsForRun?.(record.runId, reason);
      } finally {
        await preSubscribed?.close();
      }
    }
    throw new Error(reason);
  }
  const unbindAbort = bindAgentAbort({
    cancel: deps.runCoordinator.cancel.bind(deps.runCoordinator),
    runId: record.runId,
    signal: input.signal,
  });
  if (input.waitMode === "stream") {
    try {
      if (!runEventSource) {
        throw new Error("Agent run event source is required for stream mode");
      }
      const events =
        preSubscribed?.events ??
        runEventSource.subscribeRunEvents(record.runId);
      void deps.runCoordinator
        .waitForCompletion(record.runId)
        .finally(() => {
          unbindAbort();
        })
        .catch(() => undefined);
      return {
        events,
        mode: "stream",
        runId: record.runId,
        sessionId: record.sessionId,
      };
    } catch (error) {
      await preSubscribed?.close();
      unbindAbort();
      throw error;
    }
  }

  try {
    const completion = await deps.runCoordinator.waitForCompletion(
      record.runId,
    );
    const success = completion.status === "succeeded";
    const base = {
      mode: "waitForCompletion" as const,
      runId: record.runId,
      runStatus: completion.status,
      ...(completion.terminalReason === undefined
        ? {}
        : { terminalReason: completion.terminalReason }),
      sessionId: scope.sessionId,
    };
    if (success) {
      return {
        ...base,
        finalOutput: completion.finalResponse ?? "",
        finishReason: "stop" as const,
        success: true,
      };
    }
    return {
      ...base,
      ...(completion.partialResponse === undefined
        ? {}
        : { partialResponse: completion.partialResponse }),
      error:
        completionError({
          completionError: completion.error,
          signal: input.signal,
        }) ?? "agent run failed",
      finishReason: "error" as const,
      success: false,
    };
  } finally {
    unbindAbort();
  }
}

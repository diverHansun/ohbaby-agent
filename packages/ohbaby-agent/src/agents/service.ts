import { mergeReasoningIntent } from "ohbaby-llm";
import type { SessionConfigScope } from "../config/session-scope.js";
import type { AgentInstanceFactory } from "../core/agents/index.js";
import {
  sessionTargetWorkingDirectory,
  type Session,
  type SessionManager,
} from "../services/session/index.js";
import {
  resolveSessionOwnerId,
  sessionExecutionTarget,
  prepareExecutionDirectory,
} from "../paths/execution-directory.js";
import { AgentManager } from "./manager.js";
import {
  assertNoStaticModelConfig,
  type AgentSessionStartResult,
  type StartSessionParams,
} from "./types.js";

export interface AgentServiceOptions {
  readonly agentManager: AgentManager;
  readonly getAgentManager?: (configScope?: SessionConfigScope) => AgentManager;
  readonly resolveConfigScope?: (
    sessionId: string,
  ) => Promise<SessionConfigScope>;
  readonly instanceFactory: AgentInstanceFactory;
  readonly sessionManager: Pick<SessionManager, "create" | "get">;
}

export class AgentService {
  constructor(private readonly options: AgentServiceOptions) {}

  async startSession(
    params: StartSessionParams,
  ): Promise<AgentSessionStartResult> {
    params.preparationSignal?.throwIfAborted();
    const reasoning = mergeReasoningIntent(
      params.runModel.client.config.reasoning,
      params.reasoning,
    );
    const configScope =
      params.configScope ??
      (await this.options.resolveConfigScope?.(params.sessionId));
    params.preparationSignal?.throwIfAborted();
    const agentManager =
      this.options.getAgentManager?.(configScope) ?? this.options.agentManager;
    const runtimeAgent = await agentManager.getRuntimeAgent(params.agentName, {
      isSubagent: false,
    });
    params.preparationSignal?.throwIfAborted();
    assertNoStaticModelConfig(runtimeAgent.config, "AgentService");
    if (runtimeAgent.config.mode === "subagent") {
      throw new Error(
        `Agent ${params.agentName} cannot be used as a primary agent`,
      );
    }
    const session = await this.resolvePrimarySession(params);
    params.preparationSignal?.throwIfAborted();
    const projectRoot =
      params.workdir === undefined
        ? sessionTargetWorkingDirectory(session)
        : params.projectRoot;
    const workdir =
      params.workdir ??
      (await prepareExecutionDirectory(
        sessionExecutionTarget(
          await resolveSessionOwnerId(session, (id) =>
            this.options.sessionManager.get(id),
          ),
          projectRoot,
          session.workspaceDirectory,
        ),
      ));
    const instance = this.options.instanceFactory.create({
      agentName: params.agentName,
      instanceId: session.id,
      maxSteps: params.maxSteps ?? runtimeAgent.config.maxSteps,
      modelId: params.runModel.client.config.model,
      // A pending project change takes effect with this turn.
      projectRoot,
      sessionId: session.id,
      type: "primary",
    });
    const result = await instance.turn({
      triggerSource: params.triggerSource,
      onInputReady: params.onInputReady,
      runModel: params.runModel,
      promptCacheSessionId: session.sideChat?.mainSessionId,
      reasoning,
      environment: params.environment,
      workdir,
      scratchIsWorkingDirectory: params.scratchIsWorkingDirectory,
      configScope,
      initialUserMessageId: params.initialUserMessageId,
      displayUserText: params.displayUserText,
      initialUserParts: params.initialUserParts,
      prompt: params.prompt,
      runId: params.runId,
      signal: params.signal,
      preparationSignal: params.preparationSignal,
      waitMode: "stream",
    });
    if (result.mode !== "stream") {
      throw new Error("Primary session expected a streaming agent run");
    }
    return result;
  }

  private async resolvePrimarySession(
    params: StartSessionParams,
  ): Promise<Session> {
    const existing = await this.options.sessionManager.get(params.sessionId);
    if (existing) {
      if (existing.isSubagent) {
        throw new Error(
          `Cannot start primary agent in subagent session: ${params.sessionId}`,
        );
      }
      return existing;
    }
    return this.options.sessionManager.create(params.projectRoot, {
      agentName: params.agentName,
      id: params.sessionId,
      title: params.title,
    });
  }
}

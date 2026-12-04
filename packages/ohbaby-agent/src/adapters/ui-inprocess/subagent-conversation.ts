import { overlayShellJobFacts } from "../ui-state/persistent-store.js";
import { isDeepStrictEqual } from "node:util";
import type {
  UiMessage,
  UiSubagentExecution,
  UiRun,
  UiSessionView,
  UiSubagentConversationEvent,
  UiSubagentConversationQuery,
  UiSubagentConversationUnwatchQuery,
  UiSubagentConversationView,
} from "ohbaby-sdk";
import type { MessageManager } from "../../core/message/index.js";
import type { SubagentInstanceStore } from "../../agents/subagents/types.js";
import { subagentAccessError } from "../../agents/subagents/access-error.js";
import type {
  SubagentExecutionRecord,
  SubagentExecutionStore,
} from "../../agents/subagents/execution-store.js";
import { SessionViewOwner } from "../ui-state/session-view.js";
import {
  SourceSessionProjection,
  type SourceSessionChange,
} from "../ui-state/source-session-projection.js";
import { projectSubagentExecution } from "./subagent-views.js";
import {
  createSubagentConversationHistory,
  parentMessage,
} from "./subagent-conversation-history.js";

interface ScopeView {
  readonly parentSessionId: string;
  readonly rootSessionId: string;
  readonly subagentId: string;
  readonly sessionId: string;
  readonly scopeId?: string;
  readonly owner: SessionViewOwner;
  readonly executions: Map<string, SubagentExecutionRecord>;
  readonly watches: Set<string>;
  pendingExecutions?: SubagentExecutionRecord[];
  closed?: boolean;
  accessedAt: number;
}

/** A read-only scope lane fed by the existing commit source, never a second writer. */
export class SubagentConversationProjection {
  private readonly scopes = new Map<string, ScopeView>();
  private readonly history;
  private readonly unsubscribeSource: () => void;
  private readonly unsubscribeExecutions: () => void;
  private readonly unsubscribeInstances?: () => void;
  private disposed = false;

  constructor(
    private readonly options: {
      readonly runtimeEpoch: string;
      readonly source: SourceSessionProjection;
      readonly executions: SubagentExecutionStore;
      readonly instances?: Pick<SubagentInstanceStore, "get" | "subscribe">;
      readonly messages: MessageManager;
      readonly shellJobStore?: Pick<
        import("../../shell-jobs/store.js").ShellJobStore,
        "get"
      >;
      readonly validateRoot: (id: string) => Promise<void>;
      readonly runs: (
        sessionId: string,
        scopeId?: string,
      ) => Promise<readonly UiRun[]>;
      readonly publish: (event: UiSubagentConversationEvent) => void;
    },
  ) {
    this.history = createSubagentConversationHistory({
      executions: options.executions,
      messages: options.messages,
      positionedForTranscript: options.source.positionedForTranscript,
      project: (record, execution) => {
        const message = options.source.project(record);
        return message &&
          options.shellJobStore &&
          execution.childSessionId &&
          execution.childScopeId
          ? overlayShellJobFacts(
              message,
              execution.childSessionId,
              options.shellJobStore,
              {
                rootSessionId: execution.rootSessionId,
                contextScopeId: execution.childScopeId,
              },
            )
          : message;
      },
    });
    this.unsubscribeSource = options.source.subscribeScopeChanges((change) => {
      const sessionId =
        change.kind === "messages"
          ? change.change.sessionId
          : change.kind === "reasoning"
            ? change.change.part.sessionId
            : change.run.sessionId;
      for (const scope of this.scopes.values()) {
        if (scope.sessionId === sessionId)
          this.enqueue(scope, () => this.applySource(scope, change));
      }
    });
    this.unsubscribeExecutions = options.executions.subscribe((record) => {
      const scope = this.scopes.get(this.key(record));
      if (!scope) return;
      // Binding a newly created child changes the physical lane. Next read re-seeds it.
      if (record.childSessionId && record.childSessionId !== scope.sessionId) {
        scope.owner.markUnavailable(
          scope.sessionId,
          new Error("Child session is ready"),
        );
        return;
      }
      this.enqueue(scope, async () => {
        const old = scope.executions.get(record.executionId);
        if (
          old &&
          isDeepStrictEqual(
            conversationExecution(old),
            conversationExecution(record),
          )
        )
          return;
        scope.executions.set(record.executionId, record);
        const message = parentMessage(record);
        const existing = scope.owner
          .read(scope.sessionId)
          .session.messages.find((m) => m.id === message?.id);
        const runs = record.childSessionId
          ? await options.runs(scope.sessionId, scope.scopeId)
          : [];
        scope.pendingExecutions = [record];
        scope.owner.commit(scope.sessionId, {
          messages: message && !existing ? [message] : [],
          runs,
        });
        this.trim(scope);
      });
    });
    this.unsubscribeInstances = options.instances?.subscribe((record) => {
      if (record.closedAt === undefined) return;
      for (const scope of this.scopes.values())
        if (
          scope.parentSessionId === record.parentSessionId &&
          scope.subagentId === record.subagentId
        )
          this.closeScope(scope);
    });
  }

  private closeScope(scope: ScopeView): void {
    if (this.scopes.get(this.key(scope)) !== scope) return;
    scope.closed = true;
    this.scopes.delete(this.key(scope));
    scope.watches.clear();
    scope.owner.dispose();
    this.options.publish({
      type: "subagent.conversation.unavailable",
      rootSessionId: scope.rootSessionId,
      subagentId: scope.subagentId,
      code: "SUBAGENT_CLOSED",
      unavailable: {
        type: "session.unavailable",
        runtimeEpoch: this.options.runtimeEpoch,
        sessionId: scope.sessionId,
        reason: "Subagent instance is closed",
      },
    });
  }

  private async openInstance(
    parentSessionId: string,
    subagentId: string,
  ): ReturnType<SubagentInstanceStore["get"]> {
    if (!this.options.instances) return null;
    const instance = await this.options.instances.get({
      parentSessionId,
      subagentId,
    });
    if (instance?.parentSessionId !== parentSessionId)
      throw subagentAccessError("SUBAGENT_NOT_FOUND");
    if (instance.closedAt !== undefined) {
      for (const scope of this.scopes.values())
        if (
          scope.parentSessionId === parentSessionId &&
          scope.subagentId === subagentId
        )
          this.closeScope(scope);
      throw subagentAccessError("SUBAGENT_CLOSED");
    }
    return instance;
  }

  private assertScopeOpen(scope: ScopeView): void {
    if (scope.closed) throw subagentAccessError("SUBAGENT_CLOSED");
  }

  private key(value: { rootSessionId: string; subagentId: string }): string {
    return JSON.stringify([value.rootSessionId, value.subagentId]);
  }

  private enqueue(scope: ScopeView, operation: () => Promise<void>): void {
    void this.options.source.owner
      .runControl(scope.sessionId, async () => {
        if (this.disposed || this.scopes.get(this.key(scope)) !== scope) return;
        try {
          await scope.owner.ready(scope.sessionId);
          await operation();
        } catch (error) {
          scope.owner.markUnavailable(scope.sessionId, error);
        }
      })
      .catch(() => undefined);
  }

  private async latest(
    input: UiSubagentConversationQuery,
  ): Promise<SubagentExecutionRecord | undefined> {
    const records = await this.options.executions.list({
      rootSessionId: input.rootSessionId,
      subagentId: input.subagentId,
      limit: 1,
    });
    const record = records.at(0);
    if (
      record &&
      (record.rootSessionId !== input.rootSessionId ||
        record.subagentId !== input.subagentId)
    )
      throw subagentAccessError("SUBAGENT_NOT_FOUND");
    return record;
  }

  private async scope(input: UiSubagentConversationQuery): Promise<ScopeView> {
    const latest = await this.latest(input);
    const parentSessionId = latest?.parentSessionId ?? input.rootSessionId;
    const instance = await this.openInstance(parentSessionId, input.subagentId);
    if (!latest && !instance) throw subagentAccessError("SUBAGENT_NOT_FOUND");
    // A pending instance has no execution lane yet. The parent supplies only
    // session metadata; history/runs stay empty until a child binding arrives.
    const sessionId = latest?.childSessionId ?? input.rootSessionId;
    const key = this.key(input);
    let scope = this.scopes.get(key);
    if (
      scope?.sessionId === sessionId &&
      scope.scopeId === latest?.childScopeId
    ) {
      scope.accessedAt = Date.now();
      return scope;
    }
    const watches = scope?.watches ?? new Set<string>();
    scope?.owner.dispose();
    const executions = new Map<string, SubagentExecutionRecord>();
    const owner = new SessionViewOwner({
      runtimeEpoch: this.options.runtimeEpoch,
      seed: async (): Promise<Omit<UiSessionView, "version">> => {
        const page = await this.history.read({
          rootSessionId: input.rootSessionId,
          subagentId: input.subagentId,
          limit: 100,
        });
        executions.clear();
        for (const record of page.executions)
          executions.set(record.executionId, record);
        const metadata = await this.options.source.scopeMetadata(sessionId);
        await this.openInstance(parentSessionId, input.subagentId);
        return {
          session: { ...metadata, messages: page.messages },
          runs: latest?.childSessionId
            ? await this.options.runs(sessionId, latest.childScopeId)
            : [],
          prompts: [],
          history: page.history,
          reasoningMissing: false,
          todo: { status: "unavailable", reason: "Read-only subagent" },
          goal: { status: "unavailable", reason: "Read-only subagent" },
          context: { status: "unavailable", reason: "Read-only subagent" },
        };
      },
      publish: (event): void => {
        const changedExecutions = scope?.pendingExecutions;
        if (scope) scope.pendingExecutions = undefined;
        if (event.type === "session.changed") {
          this.options.publish({
            type: "subagent.conversation.changed",
            rootSessionId: input.rootSessionId,
            subagentId: input.subagentId,
            change: event,
            ...(changedExecutions?.length
              ? { executions: changedExecutions.map(conversationExecution) }
              : {}),
          });
        } else {
          this.options.publish({
            type: "subagent.conversation.unavailable",
            rootSessionId: input.rootSessionId,
            subagentId: input.subagentId,
            unavailable: event,
          });
        }
      },
    });
    scope = {
      rootSessionId: input.rootSessionId,
      parentSessionId,
      subagentId: input.subagentId,
      sessionId,
      scopeId: latest?.childScopeId,
      owner,
      executions,
      watches,
      accessedAt: Date.now(),
    };
    this.scopes.set(key, scope);
    this.prune();
    return scope;
  }

  async read(
    input: UiSubagentConversationQuery,
  ): Promise<UiSubagentConversationView> {
    if (this.disposed) throw new Error("Subagent reader disposed");
    input.signal?.throwIfAborted();
    if (input.runtimeEpoch && input.runtimeEpoch !== this.options.runtimeEpoch)
      throw new Error("Backend runtime changed");
    await this.options.validateRoot(input.rootSessionId);
    await this.openInstance(input.rootSessionId, input.subagentId);
    const scope = await this.scope(input);
    return this.options.source.owner.run(scope.sessionId, async () => {
      input.signal?.throwIfAborted();
      await this.openInstance(scope.parentSessionId, input.subagentId);
      this.assertScopeOpen(scope);
      await scope.owner.initialize(scope.sessionId);
      await this.openInstance(scope.parentSessionId, input.subagentId);
      this.assertScopeOpen(scope);
      try {
        scope.owner.read(scope.sessionId);
      } catch {
        await scope.owner.rebuild(scope.sessionId);
        await this.openInstance(scope.parentSessionId, input.subagentId);
        this.assertScopeOpen(scope);
      }
      const page = await this.history.read(input);
      input.signal?.throwIfAborted();
      await this.options.validateRoot(input.rootSessionId);
      const anchor = input.anchorExecutionId
        ? await this.options.executions.getForRoot(
            input.anchorExecutionId,
            input.rootSessionId,
          )
        : undefined;
      const storedResult =
        anchor && !anchor.childRunId && anchor.subagentId === input.subagentId
          ? anchor.output
          : undefined;
      const instance = await this.openInstance(
        scope.parentSessionId,
        input.subagentId,
      );
      this.assertScopeOpen(scope);
      const displayName =
        instance?.parentSessionId === scope.parentSessionId
          ? stableDisplayName(instance.name, instance.description)
          : "Subagent";
      const executions = new Map(scope.executions);
      for (const record of page.executions)
        executions.set(record.executionId, record);
      const shellJobStore = this.options.shellJobStore;
      const contextScopeId = scope.scopeId;
      const overlay = (messages: readonly UiMessage[]): readonly UiMessage[] =>
        shellJobStore && contextScopeId
          ? messages.map((message) =>
              overlayShellJobFacts(message, scope.sessionId, shellJobStore, {
                rootSessionId: input.rootSessionId,
                contextScopeId,
              }),
            )
          : messages;
      const view = scope.owner.read(scope.sessionId);
      return {
        rootSessionId: input.rootSessionId,
        subagentId: input.subagentId,
        displayName,
        view: {
          ...view,
          session: {
            ...view.session,
            messages: overlay(view.session.messages),
          },
        },
        ...page,
        messages: page.messages,
        executions: [...executions.values()].map(conversationExecution),
        readOnly: true,
        ...(storedResult ? { storedResult } : {}),
      };
    });
  }

  async retain(
    input: UiSubagentConversationQuery & { watchId: string },
  ): Promise<void> {
    await this.read(input);
    await this.openInstance(input.rootSessionId, input.subagentId);
    this.scopes.get(this.key(input))?.watches.add(input.watchId);
  }

  async release(input: UiSubagentConversationUnwatchQuery): Promise<void> {
    const scope = this.scopes.get(this.key(input));
    if (!scope || !scope.watches.delete(input.watchId) || scope.watches.size)
      return;
    this.scopes.delete(this.key(scope));
    scope.owner.dispose();
    await Promise.resolve();
  }

  private async applySource(
    scope: ScopeView,
    event: SourceSessionChange,
  ): Promise<void> {
    // Before the first child binding the parent session only supplies metadata.
    // It must never become the source of the child transcript or run status.
    if (
      ![...scope.executions.values()].some(
        (record) => record.childSessionId === scope.sessionId,
      )
    )
      return;
    const current = scope.owner.read(scope.sessionId);
    if (event.kind === "run") {
      if (
        ![...scope.executions.values()].some(
          (r) => r.childRunId === event.run.id,
        )
      )
        return;
      scope.owner.commit(scope.sessionId, {
        runs: [
          event.run,
          ...current.runs.filter((r) => r.id !== event.run.id),
        ].slice(0, 50),
      });
      return;
    }
    const ids = new Set<string>();
    let removed: readonly string[] = [];
    if (event.kind === "reasoning") {
      if (event.change.part.contextScopeId !== scope.scopeId) return;
      ids.add(event.change.part.messageId);
    } else {
      for (const message of event.change.messages ?? [])
        if (
          message.contextScopeId === scope.scopeId &&
          this.options.source.positionedForTranscript(message)
        )
          ids.add(message.id);
      for (const part of event.change.parts ?? [])
        if (part.contextScopeId === scope.scopeId) ids.add(part.messageId);
      removed = (event.change.removedMessageIds ?? []).filter((id) =>
        current.session.messages.some((m) => m.id === id),
      );
    }
    if (!ids.size && !removed.length) return;
    const messages: UiMessage[] = [];
    for (let offset = 0; offset < ids.size; offset += 200) {
      const records = await this.options.messages.listByIds(
        scope.sessionId,
        [...ids].slice(offset, offset + 200),
      );
      for (const record of records) {
        if (record.info.contextScopeId !== scope.scopeId) continue;
        const projected = this.options.source.project(record);
        if (projected) {
          const parent = [...scope.executions.values()].find(
            (r) => r.childUserMessageId === projected.id,
          );
          messages.push(
            parent && projected.parts.length === 0
              ? (parentMessage(parent) ?? projected)
              : projected,
          );
        }
      }
    }
    scope.owner.commit(scope.sessionId, {
      messages,
      removedMessageIds: removed,
      ...(event.kind === "reasoning" && event.change.kind === "missing"
        ? { reasoningMissing: true }
        : {}),
    });
    this.trim(scope);
  }

  private trim(scope: ScopeView): void {
    const current = scope.owner.read(scope.sessionId);
    if (current.session.messages.length <= 200) return;
    const candidates = current.session.messages
      .slice(0, -150)
      .filter((m) => m.status !== "streaming");
    if (!candidates.length) return;
    scope.owner.commit(scope.sessionId, {
      evictedMessageIds: candidates.map((m) => m.id),
      historyInvalidated: true,
    });
    const kept = scope.owner.read(scope.sessionId).session.messages;
    for (const [id, record] of scope.executions) {
      if (record.status === "queued" || record.status === "running") continue;
      if (
        !kept.some(
          (m) =>
            m.id === record.childUserMessageId || m.runId === record.childRunId,
        )
      )
        scope.executions.delete(id);
    }
  }

  private prune(): void {
    const idle = [...this.scopes.values()]
      .filter((s) => !s.watches.size)
      .sort((a, b) => b.accessedAt - a.accessedAt);
    for (const scope of idle.slice(8)) {
      this.scopes.delete(this.key(scope));
      scope.owner.dispose();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeSource();
    this.unsubscribeExecutions();
    this.unsubscribeInstances?.();
    for (const scope of this.scopes.values()) scope.owner.dispose();
    this.scopes.clear();
  }
}

function conversationExecution(
  record: SubagentExecutionRecord,
): UiSubagentExecution {
  return { ...projectSubagentExecution(record), prompt: record.prompt };
}

function stableDisplayName(name?: string, description?: string): string {
  const value =
    [name, description]
      .map((value) => value?.trim())
      .find((value) => value !== undefined && value !== "") ?? "Subagent";
  const normalized = value.replace(/\s+/gu, " ");
  return normalized.length > 80
    ? `${normalized.slice(0, 77).trimEnd()}...`
    : normalized;
}

import {
  isSessionOccupiedError,
  isUiCommandCompletion,
  type UiBackendClient,
  type UiPermissionBinding,
  type UiWebCommandCatalog,
} from "ohbaby-sdk";
import type { ClientPrompts } from "./client-prompts.js";
import type { ClientSync } from "./client-sync.js";
import { isSshRejection } from "./http.js";

/**
 * Slash commands and session-level operations that are not prompts: model,
 * search key, context window, compact, reasoning, export and archive.
 */
export class ClientCommands {
  private readonly catalogPromises = new Map<
    string,
    Promise<UiWebCommandCatalog>
  >();

  constructor(
    private readonly sync: ClientSync,
    private readonly prompts: ClientPrompts,
  ) {}

  clearCatalogCache(): void {
    this.catalogPromises.clear();
  }

  async listCommands(
    query: Parameters<UiBackendClient["listCommands"]>[0],
  ): ReturnType<UiBackendClient["listCommands"]> {
    const cached = this.catalogPromises.get(query.surface);
    if (cached) return cached;
    const promise = this.sync.http
      .listCommands(query.surface)
      .then((response) => response.catalog)
      .catch((error: unknown) => {
        this.catalogPromises.delete(query.surface);
        throw error;
      });
    this.catalogPromises.set(query.surface, promise);
    return promise;
  }

  listWebCommands(): Promise<UiWebCommandCatalog> {
    return this.listCommands({
      surface: "web",
    }) as Promise<UiWebCommandCatalog>;
  }

  async executeCommand(
    invocation: Parameters<UiBackendClient["executeCommand"]>[0],
    options?: Parameters<UiBackendClient["executeCommand"]>[1],
  ): ReturnType<UiBackendClient["executeCommand"]> {
    const { store } = this.sync;
    // Retain this invocation's feedback through the bounded store timeout;
    // removing its presentation/correlation must not erase an observed failure.
    const feedback = store.getCommandFeedback(invocation.clientInvocationId);
    const binding = this.sync.binding;
    const skill = invocation.commandId.startsWith("skill.");
    const clientRequestId = skill
      ? (invocation.clientRequestId ?? globalThis.crypto.randomUUID())
      : undefined;
    const scopeTicket = this.sync.scopeTicket;
    const rejectLocally = (message: string): never => {
      store.failCommand(invocation.clientInvocationId, message);
      throw Object.assign(new Error(message), { commandFeedback: true });
    };
    if (skill && clientRequestId) {
      if (
        invocation.initialPermission?.level === "auto-review" &&
        !store.getSnapshot().autoReviewSupported
      )
        return rejectLocally("Update the daemon to use Auto-review");
      if (
        invocation.initialPermission &&
        !invocation.sessionId &&
        !store.getSnapshot().sessionSettingsSupported
      )
        return rejectLocally(
          "Update the daemon to apply this draft's settings",
        );
      if (
        store.getSnapshot().connectionState !== "live" ||
        !binding ||
        !this.sync.recoverySupported
      )
        return rejectLocally("Session is not synchronized");
      if (
        this.prompts.isUnknown(clientRequestId) ||
        this.prompts.hasUnknownForSession(invocation.sessionId)
      )
        rejectLocally(
          "Prompt result is unknown; query its receipt before submitting again",
        );
      this.prompts.track(binding, clientRequestId, invocation.sessionId);
    }
    try {
      const completion = await this.sync.http.executeCommand(
        { ...invocation, ...(clientRequestId ? { clientRequestId } : {}) },
        AbortSignal.any([
          this.sync.signal,
          AbortSignal.timeout(60_000),
          ...(options?.signal ? [options.signal] : []),
        ]),
      );
      if (
        !isUiCommandCompletion(completion) ||
        completion.clientInvocationId !== invocation.clientInvocationId ||
        (!skill && completion.promptReceipt !== undefined)
      )
        throw new Error(
          "server did not return a valid completion. Check its effects before running it again.",
        );
      if (
        skill &&
        completion.status === "completed" &&
        completion.promptReceipt?.clientRequestId !== clientRequestId
      )
        throw new Error(
          "Accepted skill receipt is missing or does not match this request",
        );
      if (
        skill &&
        clientRequestId &&
        (completion.status === "failed" ||
          completion.promptReceipt?.clientRequestId === clientRequestId)
      ) {
        this.prompts.resolve(clientRequestId);
      }
      if (!this.sync.closed && scopeTicket === this.sync.scopeTicket) {
        store.completeCommand(completion);
        if (
          completion.promptReceipt &&
          "permissionEpoch" in completion &&
          "rootSessionId" in completion &&
          "bindingGeneration" in completion
        )
          this.sync.acceptBinding(
            completion as typeof completion & UiPermissionBinding,
          );
      }
      return completion;
    } catch (error) {
      if (
        options?.signal?.aborted &&
        (error instanceof Error || error instanceof DOMException) &&
        error.name === "AbortError"
      ) {
        // The HTTP response can be lost after commit; keep authoritative events.
        if (!this.sync.closed && scopeTicket === this.sync.scopeTicket)
          store.stopCommandWait(invocation.clientInvocationId);
        throw error;
      }
      // Refused before it ran: another window holds the chat, or an SSH draft's
      // folders did not pass. The caller renews those or shows why.
      if (isSessionOccupiedError(error) || isSshRejection(error)) {
        if (clientRequestId) this.prompts.resolve(clientRequestId);
        store.stopCommandWait(invocation.clientInvocationId);
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      const unconfirmed = `Command result is unconfirmed: ${message}`;
      const detail = feedback?.error
        ? `${feedback.error.message} — ${unconfirmed}`
        : unconfirmed;
      if (!this.sync.closed && scopeTicket === this.sync.scopeTicket)
        store.failCommand(invocation.clientInvocationId, detail);
      throw Object.assign(new Error(detail), { commandFeedback: true });
    } finally {
      if (clientRequestId) this.prompts.finish(clientRequestId);
    }
  }

  async getCurrentModel(
    input?: Parameters<UiBackendClient["getCurrentModel"]>[0],
  ): ReturnType<UiBackendClient["getCurrentModel"]> {
    if (input?.sessionId !== undefined) {
      await this.sync.whenRegistered();
      return (await this.sync.http.getCurrentModel(input)).model;
    }
    return this.sync.getCurrentModel();
  }

  /** Model and search setup are settings-dialog writes on the Web (D18). */
  probeModelContextWindow(): ReturnType<
    UiBackendClient["probeModelContextWindow"]
  > {
    return Promise.reject(settingsOnly());
  }

  connectModel(): ReturnType<UiBackendClient["connectModel"]> {
    return Promise.reject(settingsOnly());
  }

  setSearchApiKey(): ReturnType<UiBackendClient["setSearchApiKey"]> {
    return Promise.reject(settingsOnly());
  }

  async getContextWindowUsage(
    input: Parameters<UiBackendClient["getContextWindowUsage"]>[0],
  ): ReturnType<UiBackendClient["getContextWindowUsage"]> {
    const response = await this.sync.http.getContextWindowUsage(
      input.sessionId,
    );
    return response.usage;
  }

  async compactSession(
    options: Parameters<UiBackendClient["compactSession"]>[0] = {},
  ): ReturnType<UiBackendClient["compactSession"]> {
    const sessionId =
      options.sessionId ??
      this.sync.store.getSnapshot().view.snapshot?.activeSessionId;
    if (!sessionId) {
      throw new Error("No session is selected");
    }
    const response = await this.sync.http.compactSession(
      sessionId,
      {
        ...(options.force === undefined ? {} : { force: options.force }),
        ...(options.instructions === undefined
          ? {}
          : { instructions: options.instructions }),
      },
      { signal: options.signal },
    );
    return response.compact;
  }

  async updateSessionModel(
    input: Parameters<UiBackendClient["updateSessionModel"]>[0],
  ): ReturnType<UiBackendClient["updateSessionModel"]> {
    return (await this.sync.http.updateSessionModel(input)).session;
  }

  selectDefaultModel(
    entryId: string,
  ): ReturnType<UiBackendClient["selectDefaultModel"]> {
    return this.sync.http.request("/v1/settings/models/active", {
      method: "POST",
      body: { id: entryId },
      includeDirectory: false,
    });
  }

  selectSubagentModel({
    entryId,
    reasoning,
  }: Parameters<UiBackendClient["selectSubagentModel"]>[0]): ReturnType<
    UiBackendClient["selectSubagentModel"]
  > {
    return this.sync.http.request("/v1/settings/models/subagent", {
      method: "POST",
      body: { id: entryId, reasoning },
      includeDirectory: false,
    });
  }

  async updateSessionReasoning(
    input: Parameters<UiBackendClient["updateSessionReasoning"]>[0],
  ): ReturnType<UiBackendClient["updateSessionReasoning"]> {
    return (await this.sync.http.updateSessionReasoning(input)).session;
  }

  async renameSession(
    input: Parameters<UiBackendClient["renameSession"]>[0],
  ): ReturnType<UiBackendClient["renameSession"]> {
    return (await this.sync.http.renameSession(input)).session;
  }

  async exportSession(
    input: Parameters<UiBackendClient["exportSession"]>[0],
  ): ReturnType<UiBackendClient["exportSession"]> {
    return (await this.sync.http.exportSession(input)).export;
  }

  async archiveSession(
    input: Parameters<UiBackendClient["archiveSession"]>[0],
  ): ReturnType<UiBackendClient["archiveSession"]> {
    await this.sync.http.archiveSession(input.sessionId);
    this.sync.sessionSync.resync();
    void this.sync.refreshIndex();
  }
}

function settingsOnly(): Error {
  return new Error("Configure models and web search in Settings.");
}

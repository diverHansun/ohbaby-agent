import type {
  DirectoryListing,
  ExternalOpenAppId,
  ExternalOpenCapabilities,
  FileRoot,
  UiSessionActiveOwner,
  UiSessionArchiveImpact,
  UiSessionFileScope,
  UiWorkspaceSelection,
  UiSubagentQuery,
  UiSubagentExecutionList,
  UiSubagentExecutionView,
  UiSubagentConversationQuery,
  UiSubagentConversationView,
  UiSubagentConversationSelection,
  UiSubagentConversationUnwatchQuery,
  UiSubagentInstanceQuery,
  UiSubagentInstanceSnapshot,
  UiSubagentStopInput,
  UiSubagentStopResult,
  UiShellJobList,
  UiShellJobListQuery,
  UiShellJobOutput,
  UiShellJobAbandonInput,
  UiShellJobAbandonResult,
  UiShellJobStopResult,
  UiShellJobTarget,
  WatchSyncResult,
  WatchTarget,
} from "ohbaby-sdk";
import type {
  UiBackendClient,
  UiRewindClient,
  UiSessionScope,
  UiSessionView,
  UiSessionHistory,
  UiSessionHistoryQuery,
  UiSessionControl,
  UiPromptReceiptQuery,
  UiPromptReceiptResult,
  UiPermissionSnapshotQuery,
  UiSessionCreationResult,
} from "ohbaby-sdk";
import type {
  BindingResponse,
  PermissionSnapshotResponse,
  SessionIndexResponse,
  CompactSessionRequest,
  CompactSessionResponse,
  CommandCatalogResponse,
  ContextWindowUsageResponse,
  CurrentModelResponse,
  DirectoryPickerListResponse,
  DirectoryPickerRootsResponse,
  ExecuteCommandRequest,
  OhbabyBootstrapConfig,
  OkResponse,
  PermissionResponseRequest,
  PermissionStateResponse,
  PromptAcceptedResponse,
  PromptCompletionResponse,
  PromptLeaseResponse,
  PromptMutationResponse,
  RegisterClientResponse,
  SetPermissionRequest,
  SnapshotResponse,
  SubmitPromptRequest,
  WebStartupIntent,
  WorkspaceScopesResponse,
  WorkspaceOpenResponse,
} from "./wire.js";
import {
  parseForkSessionInput,
  parsePreviewRewindInput,
  parseRewindSessionInput,
  parseUndoRewindInput,
  requestDirectoryHeaders,
  SSH_MANAGEMENT_HEADER,
  FILE_DRAFT_HEADER,
} from "ohbaby-sdk";
import type {
  UiInteractionResponse,
  UiSettingsFieldError,
  UiSlashCommandSurface,
  UiSshRequest,
  UiSshResult,
} from "ohbaby-sdk";
import type { FileRequest } from "./session-files.js";

type FileScope = UiSessionScope & { readonly draft?: UiWorkspaceSelection };

type FileAddress = Pick<FileRequest, "root" | "path" | "workspace">;

/** `workspace` names a selected folder and applies only to `root=workspace`. */
function fileAddress({
  root,
  path,
  workspace,
}: FileAddress): Record<string, string> {
  if (root === "host") return { absolutePath: path };
  return root === "workspace" && workspace !== undefined
    ? { root, path, workspace }
    : { root, path };
}

export interface DaemonHttpClientOptions {
  readonly baseUrl: string;
  readonly clientId: string;
  readonly directory?: string;
  readonly fetch?: typeof fetch;
  readonly sshManagementToken?: string;
  readonly token: string;
}

interface ErrorResponseBody {
  readonly error?: {
    readonly message?: string;
    readonly code?: string;
    readonly stage?: unknown;
    readonly targetDirectory?: string;
    readonly fields?: unknown;
    readonly process?: unknown;
    readonly lastRevision?: unknown;
  };
}

/** Fields the transport keeps from a daemon error body. */
export interface DaemonRequestError extends Error {
  readonly code?: string;
  readonly status: number;
  /** Present on SSH failures: the step that failed. The host changed nothing. */
  readonly stage?: string;
  /** Present on `SESSION_MOVED`: the directory the next request must use. */
  readonly targetDirectory?: string;
  /** Present on settings `VALIDATION_FAILED`: which request fields are invalid. */
  readonly fields?: readonly UiSettingsFieldError[];
  /** Present on `TERMINAL_BUSY`: the program still running in the terminal. */
  readonly process?: string;
  /** Present on `WATCH_REVISION_CONFLICT`: the server's latest revision. */
  readonly lastRevision?: number;
}

export function isDaemonRequestError(
  error: unknown,
): error is DaemonRequestError {
  return (
    error instanceof Error &&
    "status" in error &&
    typeof (error as { status: unknown }).status === "number"
  );
}

/**
 * The host refused an SSH draft's folders. It checks them before it creates
 * the chat, so nothing was admitted and sending again is safe.
 */
export function isSshRejection(error: unknown): boolean {
  return (
    isDaemonRequestError(error) &&
    (error.stage !== undefined || error.code === "SSH_SELECTION_EXPIRED")
  );
}

function requestUrl(baseUrl: string, path: string): string {
  if (baseUrl.length === 0) {
    return path;
  }
  return new URL(path, baseUrl).toString();
}

function isErrorBody(value: unknown): value is ErrorResponseBody {
  return typeof value === "object" && value !== null && "error" in value;
}

export class DaemonHttpClient {
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly directory: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly sshManagementToken: string | undefined;
  private readonly token: string;

  constructor(options: DaemonHttpClientOptions) {
    this.baseUrl = options.baseUrl;
    this.clientId = options.clientId;
    this.directory = options.directory;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.sshManagementToken = options.sshManagementToken;
    this.token = options.token;
  }

  /** SSH connections, logins and remote folders; needs the management token. */
  async ssh(input: UiSshRequest, signal?: AbortSignal): Promise<UiSshResult> {
    const { ok: _ok, ...result } = await this.request<UiSshResult & OkResponse>(
      "/v1/ssh",
      {
        body: input,
        includeDirectory: false,
        manageSsh: true,
        method: "POST",
        signal,
      },
    );
    return result;
  }

  registerClient(
    input: {
      readonly startupIntent?: WebStartupIntent;
    },
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<RegisterClientResponse> {
    return this.request("/v1/clients", {
      body: {
        autoReview: true,
        clientId: this.clientId,
        ...(input.startupIntent === undefined
          ? {}
          : { startupIntent: input.startupIntent }),
      },
      method: "POST",
      signal: options.signal,
    });
  }

  /**
   * An explicit exit: the daemon lets go of this client's chats at once instead
   * of holding them for a reconnect. `keepalive` lets it outlive the page. The
   * directory goes along: the client is registered with that instance only.
   */
  async releaseClient(): Promise<void> {
    await this.send("/v1/clients/current", {
      keepalive: true,
      method: "DELETE",
    });
  }

  getSessionIndex(
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<SessionIndexResponse> {
    return this.request("/v1/sessions/index", options);
  }

  getPermissionSnapshot(
    input: UiPermissionSnapshotQuery,
  ): Promise<PermissionSnapshotResponse> {
    const query = new URLSearchParams({
      rootSessionId: input.rootSessionId ?? "",
    });
    if (input.permissionEpoch !== undefined)
      query.set("permissionEpoch", input.permissionEpoch);
    if (input.bindingGeneration !== undefined)
      query.set("bindingGeneration", String(input.bindingGeneration));
    return this.request(`/v1/permissions?${query.toString()}`, {
      signal: input.signal,
    });
  }

  listSubagentExecutions(
    input: UiSubagentQuery,
  ): Promise<{ ok: true; result: UiSubagentExecutionList }> {
    return this.subagentRead(input);
  }
  getSubagentExecutionView(
    input: UiSubagentQuery & { executionId: string },
  ): Promise<{ ok: true; result: UiSubagentExecutionView }> {
    return this.subagentRead(input, input.executionId);
  }
  getSubagentConversationView(
    input: UiSubagentConversationQuery,
  ): Promise<{ ok: true; result: UiSubagentConversationView }> {
    const query = scopeQuery(input);
    if (input.before !== undefined) query.set("before", input.before);
    if (input.after !== undefined) query.set("after", input.after);
    if (input.anchorExecutionId !== undefined)
      query.set("anchorExecutionId", input.anchorExecutionId);
    if (input.limit !== undefined) query.set("limit", String(input.limit));
    return this.request(`${this.subagentConversationPath(input)}?${query}`, {
      signal: input.signal,
    });
  }
  watchSubagentConversation(
    input: UiSubagentConversationQuery,
  ): Promise<{ ok: true; result: UiSubagentConversationSelection }> {
    return this.request(`${this.subagentConversationPath(input)}/watch`, {
      body: {
        runtimeEpoch: input.runtimeEpoch,
        bindingGeneration: input.bindingGeneration,
        watchId: input.watchId,
        watchSequence: input.watchSequence,
      },
      method: "POST",
      signal: input.signal,
    });
  }
  unwatchSubagentConversation(
    input: UiSubagentConversationUnwatchQuery,
  ): Promise<{ ok: true }> {
    const query = scopeQuery(input);
    query.set("watchId", input.watchId);
    return this.request(
      `${this.subagentConversationPath(input)}/watch?${query}`,
      { method: "DELETE", signal: input.signal },
    );
  }
  listSubagentInstances(
    input: UiSubagentInstanceQuery,
  ): Promise<{ ok: true; result: UiSubagentInstanceSnapshot }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.rootSessionId)}/subagent-instances?${scopeQuery(input)}`,
      { signal: input.signal },
    );
  }
  stopSubagent(
    input: UiSubagentStopInput,
  ): Promise<{ ok: true; result: UiSubagentStopResult }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.rootSessionId)}/subagents/${encodeURIComponent(input.subagentId)}/stop`,
      {
        body: {
          runtimeEpoch: input.runtimeEpoch,
          bindingGeneration: input.bindingGeneration,
          expectedExecutionId: input.expectedExecutionId,
        },
        method: "POST",
        signal: input.signal,
      },
    );
  }
  listShellJobs(
    input: UiShellJobListQuery,
  ): Promise<{ ok: true; result: UiShellJobList }> {
    const query = scopeQuery(input);
    if (input.owner) {
      query.set("owner", input.owner.kind);
      if (input.owner.kind === "subagent")
        query.set("subagentId", input.owner.subagentId);
    }
    if (input.statuses?.length) query.set("statuses", input.statuses.join(","));
    if (input.mode) query.set("mode", input.mode);
    if (input.limit !== undefined) query.set("limit", String(input.limit));
    if (input.cursor !== undefined) query.set("cursor", input.cursor);
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.rootSessionId)}/shell-jobs?${query}`,
      { signal: input.signal },
    );
  }
  getShellJobOutput(
    input: UiShellJobTarget,
  ): Promise<{ ok: true; result: UiShellJobOutput }> {
    return this.request(
      `${this.shellJobPath(input)}/output?${scopeQuery(input)}`,
      { signal: input.signal },
    );
  }
  stopShellJob(
    input: UiShellJobTarget,
  ): Promise<{ ok: true; result: UiShellJobStopResult }> {
    return this.request(`${this.shellJobPath(input)}/stop`, {
      body: {
        runtimeEpoch: input.runtimeEpoch,
        bindingGeneration: input.bindingGeneration,
      },
      method: "POST",
      signal: input.signal,
    });
  }
  abandonShellJob(
    input: UiShellJobAbandonInput,
  ): Promise<{ ok: true; result: UiShellJobAbandonResult }> {
    return this.request(`${this.shellJobPath(input)}/abandon`, {
      body: {
        runtimeEpoch: input.runtimeEpoch,
        bindingGeneration: input.bindingGeneration,
        confirm: input.confirm,
      },
      method: "POST",
      signal: input.signal,
    });
  }
  private shellJobPath(input: UiShellJobTarget): string {
    return `/v1/sessions/${encodeURIComponent(input.rootSessionId)}/shell-jobs/${encodeURIComponent(input.jobId)}`;
  }
  private subagentConversationPath(input: UiSubagentConversationQuery): string {
    return `/v1/sessions/${encodeURIComponent(input.rootSessionId)}/subagents/${encodeURIComponent(input.subagentId)}/conversation`;
  }
  private subagentRead<T>(
    input: UiSubagentQuery,
    executionId?: string,
  ): Promise<T> {
    const query = scopeQuery(input);
    if (input.before !== undefined) query.set("before", input.before);
    if (input.limit !== undefined) query.set("limit", String(input.limit));
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.rootSessionId)}/subagents${executionId ? `/${encodeURIComponent(executionId)}` : ""}?${query}`,
      { signal: input.signal },
    );
  }
  getFileScope(input: FileScope): Promise<OkResponse & UiSessionFileScope> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/files/scope?${scopeQuery(input)}`,
      { signal: input.signal, manageSsh: true, filesDraft: input.draft },
    );
  }
  listFiles(
    input: FileScope & {
      readonly root: FileRoot;
      readonly dir: string;
      readonly workspace?: string;
      readonly fileGeneration: string;
    },
  ): Promise<OkResponse & DirectoryListing> {
    const query = scopeQuery(input);
    query.set("root", input.root);
    query.set("dir", input.dir);
    if (input.root === "workspace" && input.workspace !== undefined)
      query.set("workspace", input.workspace);
    query.set("fileGeneration", input.fileGeneration);
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/files?${query}`,
      { signal: input.signal, manageSsh: true, filesDraft: input.draft },
    );
  }
  /** The raw preview body: JSON (`FileContentResult`) or raster image bytes. */
  readFileContent(
    input: FileScope &
      FileAddress & {
        readonly fileGeneration: string;
      },
  ): Promise<Response> {
    const query = scopeQuery(input);
    for (const [key, value] of Object.entries(fileAddress(input)))
      query.set(key, value);
    query.set("fileGeneration", input.fileGeneration);
    return this.send(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/files/content?${query}`,
      {
        accept: "*/*",
        signal: input.signal,
        manageSsh: true,
        filesDraft: input.draft,
      },
    );
  }
  /** Authenticated file download stream (`download=1`). */
  downloadFile(
    input: FileScope &
      FileAddress & {
        readonly fileGeneration: string;
      },
  ): Promise<Response> {
    const query = scopeQuery(input);
    for (const [key, value] of Object.entries(fileAddress(input)))
      query.set(key, value);
    query.set("fileGeneration", input.fileGeneration);
    query.set("download", "1");
    return this.send(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/files/content?${query}`,
      {
        accept: "*/*",
        signal: input.signal,
        manageSsh: true,
        filesDraft: input.draft,
      },
    );
  }
  syncFileWatches(
    input: FileScope & {
      readonly fileGeneration: string;
      readonly revision: number;
      readonly watches: readonly WatchTarget[];
    },
  ): Promise<OkResponse & WatchSyncResult> {
    const query = scopeQuery(input);
    query.set("fileGeneration", input.fileGeneration);
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/files/watch?${query}`,
      {
        body: { revision: input.revision, watches: input.watches },
        method: "PUT",
        signal: input.signal,
        manageSsh: true,
        filesDraft: input.draft,
      },
    );
  }
  openFile(
    input: FileScope &
      FileAddress & {
        readonly fileGeneration: string;
        readonly target: ExternalOpenAppId;
      },
  ): Promise<OkResponse> {
    const query = scopeQuery(input);
    query.set("fileGeneration", input.fileGeneration);
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/files/open?${query}`,
      {
        body: { ...fileAddress(input), target: input.target },
        method: "POST",
        signal: input.signal,
        manageSsh: true,
        filesDraft: input.draft,
      },
    );
  }
  getOpenTargets(
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<OkResponse & ExternalOpenCapabilities> {
    return this.request("/v1/files/open-targets", {
      includeDirectory: false,
      signal: options.signal,
    });
  }
  getArchiveImpact(
    sessionId: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<UiSessionArchiveImpact> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/archive-impact`,
      {
        includeDirectory: false,
        signal: options.signal,
      },
    );
  }
  getActiveOwner(
    sessionId: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<UiSessionActiveOwner> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/active-owner`,
      { includeDirectory: false, signal: options.signal },
    );
  }
  getSessionView(
    input: UiSessionScope,
  ): Promise<{ ok: true; view: UiSessionView }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/view?${scopeQuery(input)}`,
      { signal: input.signal },
    );
  }
  getSessionHistory(
    input: UiSessionHistoryQuery,
  ): Promise<{ ok: true; history: UiSessionHistory }> {
    const query = scopeQuery(input);
    if (input.before !== undefined) query.set("before", input.before);
    if (input.anchorMessageId !== undefined)
      query.set("anchorMessageId", input.anchorMessageId);
    if (input.limit !== undefined) query.set("limit", String(input.limit));
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/history?${query}`,
      { signal: input.signal },
    );
  }
  getSessionControl(
    input: UiSessionScope,
  ): Promise<{ ok: true; control: UiSessionControl }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/control?${scopeQuery(input)}`,
      { signal: input.signal },
    );
  }
  getPromptReceipt(
    input: UiPromptReceiptQuery,
  ): Promise<{ ok: true; result: UiPromptReceiptResult }> {
    const query = scopeQuery(input);
    query.set("clientRequestId", input.clientRequestId);
    if (input.sessionId !== undefined) query.set("sessionId", input.sessionId);
    return this.request(`/v1/prompts/receipt?${query}`, {
      signal: input.signal,
    });
  }

  getSnapshot(
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<SnapshotResponse> {
    return this.request("/v1/snapshot", { signal: options.signal });
  }

  listCommands(
    surface: UiSlashCommandSurface,
  ): Promise<CommandCatalogResponse> {
    return this.request(`/v1/commands?surface=${encodeURIComponent(surface)}`);
  }

  listWorkspaceScopes(): Promise<WorkspaceScopesResponse> {
    return this.request("/v1/scopes", { includeDirectory: false });
  }

  openWorkspace(directory: string): Promise<WorkspaceOpenResponse> {
    return this.request("/v1/scopes/open", {
      body: { directory },
      includeDirectory: false,
      method: "POST",
    });
  }

  hideWorkspace(directory: string): Promise<OkResponse> {
    return this.request("/v1/scopes/hide", {
      body: { directory },
      includeDirectory: false,
      method: "POST",
    });
  }

  getDirectoryPickerRoots(): Promise<DirectoryPickerRootsResponse> {
    return this.request("/v1/directory-picker/roots", {
      includeDirectory: false,
    });
  }

  listDirectoryPicker(directory: string): Promise<DirectoryPickerListResponse> {
    return this.request("/v1/directory-picker/list", {
      body: { directory },
      includeDirectory: false,
      method: "POST",
    });
  }

  executeCommand(
    input: ExecuteCommandRequest,
    signal?: AbortSignal,
  ): Promise<import("ohbaby-sdk").UiCommandCompletion & OkResponse> {
    return this.request("/v1/commands", {
      signal,
      body: input,
      manageSsh: true,
      method: "POST",
    });
  }

  createSession(
    options?: Parameters<UiBackendClient["createSession"]>[0],
  ): Promise<
    BindingResponse & {
      readonly session: UiSessionCreationResult;
      readonly created: boolean;
    }
  > {
    return this.request("/v1/sessions", {
      body: options === undefined ? { reuseEmpty: false } : { options },
      method: "POST",
    });
  }

  async forkSession(
    input: Parameters<UiBackendClient["forkSession"]>[0],
  ): ReturnType<UiBackendClient["forkSession"]> {
    const { sessionId, runId } = parseForkSessionInput(input);
    return this.request(`/v1/sessions/${encodeURIComponent(sessionId)}/fork`, {
      method: "POST",
      body: { runId },
    });
  }

  async rewindSession(
    input: Parameters<UiBackendClient["rewindSession"]>[0],
  ): ReturnType<UiBackendClient["rewindSession"]> {
    const { sessionId, promptId, text, files, planHash } =
      parseRewindSessionInput(input);
    return this.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/rewind`,
      {
        method: "POST",
        body: { promptId, text, files, planHash },
      },
    );
  }

  previewRewind(
    input: Parameters<UiRewindClient["previewRewind"]>[0],
  ): ReturnType<UiRewindClient["previewRewind"]> {
    const { sessionId, promptId } = parsePreviewRewindInput(input);
    return this.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/rewind/preview`,
      { method: "POST", body: { promptId } },
    );
  }

  checkUndoRewind(
    input: Parameters<UiRewindClient["checkUndoRewind"]>[0],
  ): ReturnType<UiRewindClient["checkUndoRewind"]> {
    const { sessionId, revision } = parseUndoRewindInput(input);
    return this.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/rewind/undo/check`,
      { method: "POST", body: { revision } },
    );
  }

  undoRewind(
    input: Parameters<UiRewindClient["undoRewind"]>[0],
  ): ReturnType<UiRewindClient["undoRewind"]> {
    const { sessionId, revision } = parseUndoRewindInput(input);
    return this.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/rewind/undo`,
      { method: "POST", body: { revision } },
    );
  }

  selectSession(sessionId: string): Promise<BindingResponse> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/select`,
      {
        method: "PATCH",
      },
    );
  }

  updateSessionModel(
    input: Parameters<UiBackendClient["updateSessionModel"]>[0],
  ): Promise<{
    ok: true;
    session: Awaited<ReturnType<UiBackendClient["updateSessionModel"]>>;
  }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/model`,
      { method: "PATCH", body: { modelEntryId: input.modelEntryId } },
    );
  }

  updateSessionReasoning(
    input: Parameters<UiBackendClient["updateSessionReasoning"]>[0],
  ): Promise<{
    ok: true;
    session: Awaited<ReturnType<UiBackendClient["updateSessionReasoning"]>>;
  }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/reasoning`,
      { method: "PATCH", body: { reasoning: input.reasoning } },
    );
  }

  renameSession(
    input: Parameters<UiBackendClient["renameSession"]>[0],
  ): Promise<{
    ok: true;
    session: Awaited<ReturnType<UiBackendClient["renameSession"]>>;
  }> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/title`,
      { method: "PATCH", body: { title: input.title } },
    );
  }

  exportSession(
    input: Parameters<UiBackendClient["exportSession"]>[0],
  ): Promise<{
    ok: true;
    export: Awaited<ReturnType<UiBackendClient["exportSession"]>>;
  }> {
    const query = new URLSearchParams({ format: input.format });
    return this.request(
      `/v1/sessions/${encodeURIComponent(input.sessionId)}/export?${query}`,
    );
  }

  archiveSession(sessionId: string): Promise<OkResponse> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/archive`,
      {
        method: "PATCH",
      },
    );
  }

  submitPromptAccepted(
    input: SubmitPromptRequest,
  ): Promise<PromptAcceptedResponse> {
    // Image prompts take the larger-body route; a text prompt keeps its own.
    const path = input.images?.length ? "/v1/prompts/images" : "/v1/prompts";
    return this.request(path, {
      body: input,
      manageSsh: true,
      method: "POST",
    });
  }

  waitForPrompt(
    promptId: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<PromptCompletionResponse> {
    return this.request(
      `/v1/prompts/${encodeURIComponent(promptId)}/completion`,
      { signal: options.signal },
    );
  }

  /** A sent prompt image, read with the session binding; 404 is `undefined`. */
  async readPromptImage(input: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly imageId: string;
    readonly runtimeEpoch?: string;
    readonly bindingGeneration?: number;
    readonly signal?: AbortSignal;
  }): Promise<Blob | undefined> {
    let response: Response;
    try {
      response = await this.send(
        `/v1/sessions/${encodeURIComponent(input.sessionId)}/messages/${encodeURIComponent(input.messageId)}/images/${encodeURIComponent(input.imageId)}?${scopeQuery(input)}`,
        { accept: "image/*", signal: input.signal },
      );
    } catch (error) {
      if ((error as { status?: unknown }).status === 404) return undefined;
      throw error;
    }
    return response.blob();
  }

  acquirePromptEditLease(promptId: string): Promise<PromptLeaseResponse> {
    return this.request(
      `/v1/prompts/${encodeURIComponent(promptId)}/edit-lease`,
      { method: "POST" },
    );
  }

  renewPromptEditLease(
    promptId: string,
    editLeaseId: string,
  ): Promise<PromptLeaseResponse> {
    return this.request(
      `/v1/prompts/${encodeURIComponent(promptId)}/edit-lease`,
      { body: { editLeaseId }, method: "PATCH" },
    );
  }

  releasePromptEditLease(
    promptId: string,
    editLeaseId: string,
  ): Promise<PromptMutationResponse> {
    return this.request(
      `/v1/prompts/${encodeURIComponent(promptId)}/edit-lease`,
      { body: { editLeaseId }, method: "DELETE" },
    );
  }

  editQueuedPrompt(
    promptId: string,
    editLeaseId: string,
    text: string,
  ): Promise<PromptMutationResponse> {
    return this.request(`/v1/prompts/${encodeURIComponent(promptId)}`, {
      body: { editLeaseId, text },
      manageSsh: true,
      method: "PATCH",
    });
  }

  resubmitRetainedPrompt(
    input: import("ohbaby-sdk").UiResubmitRetainedPromptInput,
  ): Promise<{
    ok: true;
    receipt: import("ohbaby-sdk").UiPromptResubmissionReceipt;
  }> {
    return this.request(
      `/v1/prompts/${encodeURIComponent(input.promptId)}/resubmit`,
      {
        body: {
          editLeaseId: input.editLeaseId,
          operationId: input.operationId,
          text: input.text,
        },
        manageSsh: true,
        method: "POST",
      },
    );
  }

  resendSteerInput(
    input: import("ohbaby-sdk").UiResendSteerInput,
  ): Promise<{ ok: true; receipt: import("ohbaby-sdk").UiPromptReceipt }> {
    return this.request(
      `/v1/steer-inputs/${encodeURIComponent(input.inputId)}/resend`,
      {
        body: { operationId: input.operationId },
        manageSsh: true,
        method: "POST",
      },
    );
  }

  steerQueuedPrompt(
    promptId: string,
    expectedRunId: string,
    clientRequestId: string,
  ): Promise<{
    ok: true;
    result: import("ohbaby-sdk").UiSteerQueuedPromptResult;
  }> {
    return this.request(`/v1/prompts/${encodeURIComponent(promptId)}/steer`, {
      body: { expectedRunId, clientRequestId },
      manageSsh: true,
      method: "POST",
    });
  }

  cancelQueuedPrompt(
    promptId: string,
    editLeaseId?: string,
  ): Promise<PromptMutationResponse> {
    return this.request(`/v1/prompts/${encodeURIComponent(promptId)}`, {
      body: editLeaseId === undefined ? {} : { editLeaseId },
      method: "DELETE",
    });
  }

  respondPermission(
    requestId: string,
    response: PermissionResponseRequest,
  ): Promise<OkResponse> {
    return this.request(`/v1/permissions/${encodeURIComponent(requestId)}`, {
      body: response,
      method: "POST",
    });
  }

  respondInteraction(
    interactionId: string,
    response: UiInteractionResponse,
  ): Promise<OkResponse> {
    return this.request(
      `/v1/interactions/${encodeURIComponent(interactionId)}/respond`,
      { body: { response }, method: "POST" },
    );
  }

  setPermission(input: SetPermissionRequest): Promise<PermissionStateResponse> {
    return this.request("/v1/permission", {
      body: input,
      method: "PATCH",
    });
  }

  getCurrentModel(
    options: {
      readonly signal?: AbortSignal;
      readonly sessionId?: string;
    } = {},
  ): Promise<CurrentModelResponse> {
    const query =
      options.sessionId === undefined
        ? ""
        : `?${new URLSearchParams({ sessionId: options.sessionId })}`;
    return this.request(`/v1/model${query}`, { signal: options.signal });
  }

  getContextWindowUsage(
    sessionId: string,
  ): Promise<ContextWindowUsageResponse> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/context-window`,
    );
  }

  compactSession(
    sessionId: string,
    input: CompactSessionRequest = {},
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<CompactSessionResponse> {
    return this.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/compact`,
      {
        body: input,
        method: "POST",
        signal: options.signal,
      },
    );
  }

  abortSession(
    sessionId: string,
    input: {
      readonly runId?: string;
      readonly runtimeEpoch?: string;
      readonly bindingGeneration?: number;
    } = {},
  ): Promise<OkResponse> {
    return this.request(`/v1/sessions/${encodeURIComponent(sessionId)}/abort`, {
      body: input,
      method: "POST",
    });
  }

  /** Shared transport: auth, JSON, cancellation and error parsing. */
  async request<T>(
    path: string,
    options: {
      readonly body?: unknown;
      readonly includeDirectory?: boolean;
      readonly manageSsh?: boolean;
      readonly filesDraft?: UiWorkspaceSelection;
      readonly method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const response = await this.send(path, options);
    return (await response.json()) as T;
  }

  /**
   * The same transport for a body that is not JSON: an ok response comes back
   * unread, an error one throws as `request` does.
   */
  async send(
    path: string,
    options: {
      readonly accept?: string;
      readonly body?: unknown;
      readonly includeDirectory?: boolean;
      /** Lets the request finish after the page is gone. */
      readonly keepalive?: boolean;
      /**
       * Adds the SSH management token, if this page has one: for `/v1/ssh` and
       * for what can start or change work in a chat bound to an SSH device.
       */
      readonly manageSsh?: boolean;
      readonly filesDraft?: UiWorkspaceSelection;
      readonly method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      accept: options.accept ?? "application/json",
      authorization: `Bearer ${this.token}`,
      ...(this.directory === undefined || options.includeDirectory === false
        ? {}
        : requestDirectoryHeaders(this.directory)),
      "x-ohbaby-client-id": this.clientId,
      ...(options.filesDraft
        ? {
            [FILE_DRAFT_HEADER]: encodeURIComponent(
              JSON.stringify(options.filesDraft),
            ),
          }
        : {}),
      ...(options.manageSsh && this.sshManagementToken !== undefined
        ? { [SSH_MANAGEMENT_HEADER]: this.sshManagementToken }
        : {}),
    };
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
    }

    const response = await this.fetchImpl(requestUrl(this.baseUrl, path), {
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      headers,
      ...(options.keepalive ? { keepalive: true } : {}),
      method: options.method ?? "GET",
      signal: options.signal,
    });
    if (!response.ok) {
      let value: unknown;
      try {
        value = (await response.json()) as unknown;
      } catch {
        value = undefined;
      }
      const message =
        isErrorBody(value) && typeof value.error?.message === "string"
          ? value.error.message
          : `Daemon request failed with HTTP ${String(response.status)}`;
      const body = isErrorBody(value) ? value.error : undefined;
      const fields = fieldErrors(body?.fields);
      throw Object.assign(new Error(message), {
        code: body?.code,
        status: response.status,
        ...(typeof body?.stage === "string" ? { stage: body.stage } : {}),
        ...(typeof body?.targetDirectory === "string"
          ? { targetDirectory: body.targetDirectory }
          : {}),
        ...(fields === undefined ? {} : { fields }),
        ...(typeof body?.process === "string" ? { process: body.process } : {}),
        ...(typeof body?.lastRevision === "number" &&
        Number.isSafeInteger(body.lastRevision)
          ? { lastRevision: body.lastRevision }
          : {}),
      });
    }
    return response;
  }
}

export function createDaemonHttpClient(
  config: OhbabyBootstrapConfig,
  fetchImpl?: typeof fetch,
): DaemonHttpClient {
  return new DaemonHttpClient({
    baseUrl: config.baseUrl,
    clientId: config.clientId,
    directory: config.directory,
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
    ...(config.sshManagementToken === undefined
      ? {}
      : { sshManagementToken: config.sshManagementToken }),
    token: config.token,
  });
}

/** Keeps only well-formed `{ path, message }` entries of an error body. */
function fieldErrors(value: unknown): UiSettingsFieldError[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry: unknown): UiSettingsFieldError[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const { path, message } = entry as { path?: unknown; message?: unknown };
    if (!Array.isArray(path) || typeof message !== "string") return [];
    return [
      {
        path: path.filter(
          (part): part is string | number =>
            typeof part === "string" || typeof part === "number",
        ),
        message,
      },
    ];
  });
}

function scopeQuery(input: {
  readonly runtimeEpoch?: string;
  readonly bindingGeneration?: number;
}): URLSearchParams {
  const query = new URLSearchParams();
  if (input.runtimeEpoch !== undefined)
    query.set("runtimeEpoch", input.runtimeEpoch);
  if (input.bindingGeneration !== undefined)
    query.set("bindingGeneration", String(input.bindingGeneration));
  return query;
}

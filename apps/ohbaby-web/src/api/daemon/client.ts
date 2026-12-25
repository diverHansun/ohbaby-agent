import { t } from "../../i18n/index.js";
import {
  type SubmitPromptOptions,
  FILE_GENERATION_HEADER,
  FILE_MTIME_HEADER,
  FILE_SIZE_HEADER,
  submitPromptAndWait as composeSubmitPromptAndWait,
  type DirectoryListing,
  type ExternalOpenAppId,
  type ExternalOpenCapabilities,
  type FileContentResult,
  type FileImageMimeType,
  type FilesSseEvent,
  type UiBackendClient,
  type UiRewindClient,
  type UiEventHandler,
  type UiPermissionEvent,
  type UiPromptCompletion,
  type UiPromptReceipt,
  type UiPromptReceiptQuery,
  type UiPromptReceiptResult,
  type UiSessionControl,
  type UiSessionFileScope,
  type UiWorkspaceSelection,
  type UiSessionHistory,
  type UiSessionHistoryQuery,
  type UiSessionScope,
  type UiSessionView,
  type UiSubagentConversationQuery,
  type UiSubagentConversationSelection,
  type UiSubagentConversationUnwatchQuery,
  type UiSubagentConversationView,
  type UiSubagentExecutionList,
  type UiSubagentExecutionView,
  type UiSubagentInstanceQuery,
  type UiSubagentInstanceSnapshot,
  type UiSubagentQuery,
  type UiSubagentStopInput,
  type UiSubagentStopResult,
  type UiShellJobList,
  type UiShellJobListQuery,
  type UiShellJobOutput,
  type UiShellJobAbandonInput,
  type UiShellJobAbandonResult,
  type UiShellJobStopResult,
  type UiShellJobTarget,
  type UiUnsubscribe,
  type UiWebCommandCatalog,
  type WatchSyncResult,
  type WatchTarget,
} from "ohbaby-sdk";
import type { OhbabyWebStore } from "../../store/store.js";
import { ClientCommands } from "./client-commands.js";
import { ClientPrompts } from "./client-prompts.js";
import { ClientSync, type RestartAutoReloadOptions } from "./client-sync.js";
import { FetchDaemonEventStream } from "./events.js";
import { createDaemonHttpClient, type DaemonHttpClient } from "./http.js";
import {
  FileBindingChangedError,
  type FileDownload,
  type FilePreviewContent,
  type DirectoryRequest,
  type FileRequest,
} from "./session-files.js";
import type { OhbabyBootstrapConfig } from "./wire.js";

const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set<FileImageMimeType>([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

function stripOk<T extends { readonly ok: true }>({
  ok: _ok,
  ...rest
}: T): Omit<T, "ok"> {
  return rest;
}

function parseHeaderNumber(value: string | null, fallback: number): number {
  if (value === null || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function basenameFromPath(path: string): string {
  const slash = path.lastIndexOf("/");
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  return name || "download";
}

/** Parses RFC 5987 `filename*`, falling back to `filename="..."` and then the path basename. */
export function parseDownloadFilename(
  disposition: string | null,
  fallbackPath: string,
): string {
  if (disposition) {
    const extMatch =
      /(?:^|;)\s*filename\*\s*=\s*(?:"([^"]*)"|([^;\s]+))/iu.exec(disposition);
    const extRaw = extMatch?.[1] ?? extMatch?.[2];
    if (extRaw) {
      const parts = /^[^']*'[^']*'(.*)$/u.exec(extRaw);
      if (parts?.[1]) {
        try {
          const decoded = decodeURIComponent(parts[1]);
          if (decoded.length > 0) return decoded;
        } catch {
          // Malformed percent-encoding; fall back to ASCII filename or path.
        }
      }
    }
    const plainMatch =
      /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]+))/iu.exec(
        disposition,
      );
    const quoted = plainMatch?.[1];
    if (quoted !== undefined) {
      const unescaped = quoted.replace(/\\(.)/gu, "$1");
      if (unescaped.length > 0) return unescaped;
    } else if (plainMatch?.[2]) {
      return plainMatch[2];
    }
  }
  return basenameFromPath(fallbackPath);
}

async function parseFilePreview(
  response: Response,
  request: FileRequest,
): Promise<FilePreviewContent> {
  const rawType = response.headers.get("content-type") ?? "";
  const mimeType = rawType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mimeType === "application/json") {
    const body = (await response.json()) as {
      readonly ok?: true;
    } & FileContentResult;
    if (body.kind === "text") {
      return {
        kind: "text",
        fileGeneration: body.fileGeneration,
        path: body.path,
        size: body.size,
        modifiedAt: body.modifiedAt,
        text: body.text,
      };
    }
    return {
      kind: body.kind,
      fileGeneration: body.fileGeneration,
      path: body.path,
      size: body.size,
      modifiedAt: body.modifiedAt,
    };
  }
  if (IMAGE_MIME_TYPES.has(mimeType)) {
    const blob = await response.blob();
    const size = parseHeaderNumber(
      response.headers.get(FILE_SIZE_HEADER),
      blob.size,
    );
    const modifiedAt = parseHeaderNumber(
      response.headers.get(FILE_MTIME_HEADER),
      0,
    );
    const fileGeneration =
      response.headers.get(FILE_GENERATION_HEADER) ?? request.fileGeneration;
    return {
      kind: "image",
      fileGeneration,
      path: request.path,
      mimeType: mimeType as FileImageMimeType,
      size,
      modifiedAt,
      url: URL.createObjectURL(blob),
    };
  }
  throw new Error(
    `Unexpected file preview content type: ${mimeType || "unknown"}`,
  );
}

/**
 * The instance client for one directory. It assembles the sync core
 * (`client-sync`), prompt ledger (`client-prompts`) and commands
 * (`client-commands`) behind `UiBackendClient`; approvals, aborts and
 * subagent queries stay here because they only read the binding.
 */
export class BrowserDaemonClient implements UiBackendClient {
  private readonly http: DaemonHttpClient;
  private readonly sync: ClientSync;
  private readonly prompts: ClientPrompts;
  private readonly commands: ClientCommands;
  private subagentWatchSequence = 0;

  constructor(input: {
    readonly config: OhbabyBootstrapConfig;
    readonly events: FetchDaemonEventStream;
    readonly http: DaemonHttpClient;
    readonly store: OhbabyWebStore;
    readonly autoReloadOnRestart?: boolean | RestartAutoReloadOptions;
  }) {
    this.http = input.http;
    this.sync = new ClientSync({
      ...input,
      hooks: {
        onScopeReady: (): void => {
          void this.prompts.retryUnknownPrompts();
        },
        onCommandCatalogUpdated: (): void => {
          this.commands.clearCatalogCache();
        },
      },
    });
    this.prompts = new ClientPrompts(this.sync);
    this.commands = new ClientCommands(this.sync, this.prompts);
  }

  connect(): Promise<void> {
    return this.sync.connect();
  }

  get clientId(): string {
    return this.sync.config.clientId;
  }

  get closed(): boolean {
    return this.sync.closed;
  }

  close(): Promise<void> {
    return this.sync.close();
  }

  retrySession(): void {
    this.sync.retrySession();
  }

  reconnectNow(): void {
    this.sync.reconnectNow();
  }

  loadEarlierHistory(): Promise<boolean> {
    return this.sync.loadEarlierHistory();
  }

  retryPermissions(): void {
    this.sync.permissionSync.retry();
  }

  forgetUnknownPrompt(clientRequestId: string): void {
    this.prompts.forgetUnknownPrompt(clientRequestId);
  }

  hasUnknownPrompt(clientRequestId: string): boolean {
    return this.prompts.isUnknown(clientRequestId);
  }

  retryUnknownPrompts(): Promise<void> {
    return this.prompts.retryUnknownPrompts({ manual: true });
  }

  async listSubagentExecutions(
    input: UiSubagentQuery,
  ): Promise<UiSubagentExecutionList> {
    const binding = this.sync.permissionSync.getState().binding;
    const result = await this.http.listSubagentExecutions({
      ...input,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new Error("Session binding changed during execution query");
    return result.result;
  }
  async getSubagentExecutionView(
    input: UiSubagentQuery & { executionId: string },
  ): Promise<UiSubagentExecutionView> {
    const binding = this.sync.permissionSync.getState().binding;
    const result = await this.http.getSubagentExecutionView({
      ...input,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new Error("Session binding changed during execution query");
    return result.result;
  }
  async getSubagentConversationView(
    input: UiSubagentConversationQuery,
  ): Promise<UiSubagentConversationView> {
    if (!this.sync.subagentConversationSupported)
      throw new Error(t("client.subagents"));
    const binding = this.sync.permissionSync.getState().binding;
    const result = await this.http.getSubagentConversationView({
      ...input,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new Error("Session binding changed during conversation query");
    return result.result;
  }
  async watchSubagentConversation(
    input: UiSubagentConversationQuery,
  ): Promise<UiSubagentConversationSelection> {
    const watchSequence = ++this.subagentWatchSequence;
    if (!this.sync.subagentConversationSupported)
      throw new Error(t("client.subagents"));
    const binding = this.sync.permissionSync.getState().binding;
    const result = await this.http.watchSubagentConversation({
      ...input,
      watchSequence,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new Error("Session binding changed during conversation watch");
    return result.result;
  }
  async unwatchSubagentConversation(
    input: UiSubagentConversationUnwatchQuery,
  ): Promise<void> {
    const binding = this.sync.permissionSync.getState().binding;
    await this.http.unwatchSubagentConversation({
      ...input,
      runtimeEpoch: input.runtimeEpoch ?? binding?.permissionEpoch,
      bindingGeneration: input.bindingGeneration ?? binding?.bindingGeneration,
    });
  }
  async listSubagentInstances(
    input: UiSubagentInstanceQuery,
  ): Promise<UiSubagentInstanceSnapshot> {
    const binding = this.sync.permissionSync.getState().binding;
    const result = await this.http.listSubagentInstances({
      ...input,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new Error("Session binding changed during instance query");
    return result.result;
  }
  /** A sent prompt image, read under the current session binding. */
  async readPromptImage(
    sessionId: string,
    messageId: string,
    imageId: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<
    { readonly mimeType: string; readonly bytes: Uint8Array } | undefined
  > {
    const binding = this.sync.permissionSync.getState().binding;
    const blob = await this.http.readPromptImage({
      sessionId,
      messageId,
      imageId,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
      signal: options.signal,
    });
    if (!blob) return undefined;
    return {
      mimeType: blob.type,
      bytes: new Uint8Array(await blob.arrayBuffer()),
    };
  }
  /** Background tasks of the bound root session tree (Background tasks page). */
  async listShellJobs(input: UiShellJobListQuery): Promise<UiShellJobList> {
    const binding = this.sync.permissionSync.getState().binding;
    const result = await this.http.listShellJobs({
      ...input,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new Error("Session binding changed during task query");
    return result.result;
  }
  async getShellJobOutput(input: UiShellJobTarget): Promise<UiShellJobOutput> {
    const binding = this.sync.permissionSync.getState().binding;
    const result = await this.http.getShellJobOutput({
      ...input,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new Error("Session binding changed during task output read");
    return result.result;
  }
  /** A stop may already have happened when the binding moves on; the receipt stands. */
  async stopShellJob(input: UiShellJobTarget): Promise<UiShellJobStopResult> {
    const binding = this.sync.permissionSync.getState().binding;
    return (
      await this.http.stopShellJob({
        ...input,
        runtimeEpoch: binding?.permissionEpoch,
        bindingGeneration: binding?.bindingGeneration,
      })
    ).result;
  }
  /** Releases tracking only; the server re-checks that the owning backend exited. */
  async abandonShellJob(
    input: UiShellJobAbandonInput,
  ): Promise<UiShellJobAbandonResult> {
    const binding = this.sync.permissionSync.getState().binding;
    return (
      await this.http.abandonShellJob({
        ...input,
        runtimeEpoch: binding?.permissionEpoch,
        bindingGeneration: binding?.bindingGeneration,
      })
    ).result;
  }
  /** Authoritative Files context of the bound root session (Files page). */
  async getFileScope(
    rootSessionId: string,
    signal?: AbortSignal,
    draft?: UiWorkspaceSelection,
  ): Promise<UiSessionFileScope> {
    const binding = this.sync.permissionSync.getState().binding;
    const result = await this.http.getFileScope({
      sessionId: rootSessionId,
      draft,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
      signal,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new FileBindingChangedError("file scope read");
    return stripOk(result);
  }
  async listFiles(request: DirectoryRequest): Promise<DirectoryListing> {
    const binding = this.sync.permissionSync.getState().binding;
    const result = await this.http.listFiles({
      sessionId: request.rootSessionId,
      draft: request.draft,
      root: request.root,
      dir: request.path,
      ...(request.workspace === undefined
        ? {}
        : { workspace: request.workspace }),
      fileGeneration: request.fileGeneration,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
      signal: request.signal,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new FileBindingChangedError("file list");
    return stripOk(result);
  }
  async readFile(request: FileRequest): Promise<FilePreviewContent> {
    const binding = this.sync.permissionSync.getState().binding;
    const response = await this.http.readFileContent({
      sessionId: request.rootSessionId,
      draft: request.draft,
      root: request.root,
      path: request.path,
      ...(request.workspace === undefined
        ? {}
        : { workspace: request.workspace }),
      fileGeneration: request.fileGeneration,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
      signal: request.signal,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new FileBindingChangedError("file read");
    // Fetch has only delivered headers; the body can outlive this binding too.
    const content = await parseFilePreview(response, request);
    if (binding !== this.sync.permissionSync.getState().binding) {
      if (content.kind === "image") URL.revokeObjectURL(content.url);
      throw new FileBindingChangedError("file read");
    }
    return content;
  }
  async downloadFile(request: FileRequest): Promise<FileDownload> {
    const binding = this.sync.permissionSync.getState().binding;
    const response = await this.http.downloadFile({
      sessionId: request.rootSessionId,
      draft: request.draft,
      root: request.root,
      path: request.path,
      ...(request.workspace === undefined
        ? {}
        : { workspace: request.workspace }),
      fileGeneration: request.fileGeneration,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
      signal: request.signal,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new FileBindingChangedError("file download");
    const blob = await response.blob();
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new FileBindingChangedError("file download");
    return {
      blob,
      filename: parseDownloadFilename(
        response.headers.get("content-disposition"),
        request.path,
      ),
      fileGeneration:
        response.headers.get(FILE_GENERATION_HEADER) ?? request.fileGeneration,
    };
  }
  async watchFiles(input: {
    readonly draft?: UiWorkspaceSelection;
    readonly rootSessionId: string;
    readonly fileGeneration: string;
    readonly revision: number;
    readonly watches: readonly WatchTarget[];
    readonly signal?: AbortSignal;
  }): Promise<WatchSyncResult> {
    const binding = this.sync.permissionSync.getState().binding;
    const result = await this.http.syncFileWatches({
      sessionId: input.rootSessionId,
      draft: input.draft,
      fileGeneration: input.fileGeneration,
      revision: input.revision,
      watches: input.watches,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
      signal: input.signal,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new FileBindingChangedError("file watch sync");
    return stripOk(result);
  }
  async openFile(
    request: Omit<FileRequest, "signal"> & {
      readonly target: ExternalOpenAppId;
    },
  ): Promise<void> {
    const binding = this.sync.permissionSync.getState().binding;
    await this.http.openFile({
      sessionId: request.rootSessionId,
      draft: request.draft,
      fileGeneration: request.fileGeneration,
      root: request.root,
      path: request.path,
      ...(request.workspace === undefined
        ? {}
        : { workspace: request.workspace }),
      target: request.target,
      runtimeEpoch: binding?.permissionEpoch,
      bindingGeneration: binding?.bindingGeneration,
    });
    if (binding !== this.sync.permissionSync.getState().binding)
      throw new FileBindingChangedError("file open");
  }
  async getOpenTargets(
    signal?: AbortSignal,
  ): Promise<ExternalOpenCapabilities> {
    return stripOk(await this.http.getOpenTargets({ signal }));
  }
  subscribeFileEvents(handler: (event: FilesSseEvent) => void): () => void {
    return this.sync.subscribeFileEvents(handler);
  }
  /** A stop may already have happened when the binding moves on; the receipt stands. */
  async stopSubagent(
    input: UiSubagentStopInput,
  ): Promise<UiSubagentStopResult> {
    const binding = this.sync.permissionSync.getState().binding;
    return (
      await this.http.stopSubagent({
        ...input,
        runtimeEpoch: binding?.permissionEpoch,
        bindingGeneration: binding?.bindingGeneration,
      })
    ).result;
  }
  async getSessionView(input: UiSessionScope): Promise<UiSessionView> {
    return (await this.http.getSessionView(input)).view;
  }
  async getSessionHistory(
    input: UiSessionHistoryQuery,
  ): Promise<UiSessionHistory> {
    return (await this.http.getSessionHistory(input)).history;
  }
  async getSessionControl(input: UiSessionScope): Promise<UiSessionControl> {
    return (await this.http.getSessionControl(input)).control;
  }
  async getPromptReceipt(
    input: UiPromptReceiptQuery,
  ): Promise<UiPromptReceiptResult> {
    return (await this.http.getPromptReceipt(input)).result;
  }

  getSelectedSessionId(): ReturnType<UiBackendClient["getSelectedSessionId"]> {
    return Promise.resolve(this.sync.binding?.rootSessionId ?? null);
  }

  createSession(
    input?: Parameters<UiBackendClient["createSession"]>[0],
  ): ReturnType<UiBackendClient["createSession"]> {
    return this.sync.createSession(input);
  }

  selectSession(
    sessionId: string,
  ): ReturnType<UiBackendClient["selectSession"]> {
    return this.sync.selectSession(sessionId);
  }

  getSessionIndex(): ReturnType<UiBackendClient["getSessionIndex"]> {
    return this.sync.getSessionIndex();
  }

  async getPermissionSnapshot(
    input: Parameters<UiBackendClient["getPermissionSnapshot"]>[0],
  ): ReturnType<UiBackendClient["getPermissionSnapshot"]> {
    return (
      await this.http.getPermissionSnapshot({
        ...this.sync.permissionSync.getState().binding,
        ...input,
      })
    ).snapshot;
  }

  subscribePermissionEvents(
    handler: (event: UiPermissionEvent) => void,
    onError?: (error: unknown) => void,
  ): UiUnsubscribe {
    return this.sync.subscribePermissionEvents(handler, onError);
  }

  async getSnapshot(): ReturnType<UiBackendClient["getSnapshot"]> {
    return (await this.http.getSnapshot()).snapshot;
  }

  subscribeEvents(handler: UiEventHandler): UiUnsubscribe {
    return this.sync.subscribeEvents(handler);
  }

  submitPromptAccepted(
    text: string,
    options?: SubmitPromptOptions,
  ): Promise<UiPromptReceipt> {
    return this.prompts.submitPromptAccepted(text, options);
  }

  submitPromptAndWait(
    text: string,
    options?: Parameters<UiBackendClient["submitPromptAndWait"]>[1],
  ): Promise<UiPromptCompletion> {
    return composeSubmitPromptAndWait(this, text, options);
  }

  waitForPrompt(
    promptId: string,
    options?: Parameters<UiBackendClient["waitForPrompt"]>[1],
  ): ReturnType<UiBackendClient["waitForPrompt"]> {
    return this.prompts.waitForPrompt(promptId, options);
  }

  acquirePromptEditLease(
    input: Parameters<UiBackendClient["acquirePromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["acquirePromptEditLease"]> {
    return this.prompts.acquirePromptEditLease(input);
  }

  renewPromptEditLease(
    input: Parameters<UiBackendClient["renewPromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["renewPromptEditLease"]> {
    return this.prompts.renewPromptEditLease(input);
  }

  releasePromptEditLease(
    input: Parameters<UiBackendClient["releasePromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["releasePromptEditLease"]> {
    return this.prompts.releasePromptEditLease(input);
  }

  editQueuedPrompt(
    input: Parameters<UiBackendClient["editQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["editQueuedPrompt"]> {
    return this.prompts.editQueuedPrompt(input);
  }

  resubmitRetainedPrompt(
    input: Parameters<UiBackendClient["resubmitRetainedPrompt"]>[0],
  ): ReturnType<UiBackendClient["resubmitRetainedPrompt"]> {
    return this.prompts.resubmitRetainedPrompt(input);
  }

  resendSteerInput(
    input: Parameters<UiBackendClient["resendSteerInput"]>[0],
  ): ReturnType<UiBackendClient["resendSteerInput"]> {
    return this.prompts.resendSteerInput(input);
  }

  steerQueuedPrompt(
    input: Parameters<UiBackendClient["steerQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["steerQueuedPrompt"]> {
    return this.prompts.steerQueuedPrompt(input);
  }

  cancelQueuedPrompt(
    input: Parameters<UiBackendClient["cancelQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["cancelQueuedPrompt"]> {
    return this.prompts.cancelQueuedPrompt(input);
  }

  listCommands(
    query: Parameters<UiBackendClient["listCommands"]>[0],
  ): ReturnType<UiBackendClient["listCommands"]> {
    return this.commands.listCommands(query);
  }

  listWebCommandsForRuntime(): Promise<UiWebCommandCatalog> {
    return this.commands.listWebCommands();
  }

  getCurrentModel(
    input?: Parameters<UiBackendClient["getCurrentModel"]>[0],
  ): ReturnType<UiBackendClient["getCurrentModel"]> {
    return this.commands.getCurrentModel(input);
  }

  probeModelContextWindow(): ReturnType<
    UiBackendClient["probeModelContextWindow"]
  > {
    return this.commands.probeModelContextWindow();
  }

  connectModel(): ReturnType<UiBackendClient["connectModel"]> {
    return this.commands.connectModel();
  }

  setSearchApiKey(): ReturnType<UiBackendClient["setSearchApiKey"]> {
    return this.commands.setSearchApiKey();
  }

  getContextWindowUsage(
    input: Parameters<UiBackendClient["getContextWindowUsage"]>[0],
  ): ReturnType<UiBackendClient["getContextWindowUsage"]> {
    return this.commands.getContextWindowUsage(input);
  }

  compactSession(
    options?: Parameters<UiBackendClient["compactSession"]>[0],
  ): ReturnType<UiBackendClient["compactSession"]> {
    return this.commands.compactSession(options);
  }

  updateSessionModel(
    input: Parameters<UiBackendClient["updateSessionModel"]>[0],
  ): ReturnType<UiBackendClient["updateSessionModel"]> {
    return this.commands.updateSessionModel(input);
  }

  selectDefaultModel(
    entryId: string,
  ): ReturnType<UiBackendClient["selectDefaultModel"]> {
    return this.commands.selectDefaultModel(entryId);
  }

  selectSubagentModel(
    input: Parameters<UiBackendClient["selectSubagentModel"]>[0],
  ): ReturnType<UiBackendClient["selectSubagentModel"]> {
    return this.commands.selectSubagentModel(input);
  }

  updateSessionReasoning(
    input: Parameters<UiBackendClient["updateSessionReasoning"]>[0],
  ): ReturnType<UiBackendClient["updateSessionReasoning"]> {
    return this.commands.updateSessionReasoning(input);
  }

  renameSession(
    input: Parameters<UiBackendClient["renameSession"]>[0],
  ): ReturnType<UiBackendClient["renameSession"]> {
    return this.commands.renameSession(input);
  }

  exportSession(
    input: Parameters<UiBackendClient["exportSession"]>[0],
  ): ReturnType<UiBackendClient["exportSession"]> {
    return this.commands.exportSession(input);
  }

  forkSession(
    input: Parameters<UiBackendClient["forkSession"]>[0],
  ): ReturnType<UiBackendClient["forkSession"]> {
    return this.http.forkSession(input);
  }

  rewindSession(
    input: Parameters<UiBackendClient["rewindSession"]>[0],
  ): ReturnType<UiBackendClient["rewindSession"]> {
    return this.http.rewindSession(input);
  }

  previewRewind(
    input: Parameters<UiRewindClient["previewRewind"]>[0],
  ): ReturnType<UiRewindClient["previewRewind"]> {
    return this.http.previewRewind(input);
  }

  checkUndoRewind(
    input: Parameters<UiRewindClient["checkUndoRewind"]>[0],
  ): ReturnType<UiRewindClient["checkUndoRewind"]> {
    return this.http.checkUndoRewind(input);
  }

  undoRewind(
    input: Parameters<UiRewindClient["undoRewind"]>[0],
  ): ReturnType<UiRewindClient["undoRewind"]> {
    return this.http.undoRewind(input);
  }

  openSideChat({
    mainSessionId,
  }: Parameters<UiBackendClient["openSideChat"]>[0]): ReturnType<
    UiBackendClient["openSideChat"]
  > {
    return this.http.request(
      `/v1/sessions/${encodeURIComponent(mainSessionId)}/side-chats`,
      { method: "POST" },
    );
  }

  listSideChats({
    mainSessionId,
  }: Parameters<UiBackendClient["listSideChats"]>[0]): ReturnType<
    UiBackendClient["listSideChats"]
  > {
    return this.http.request(
      `/v1/sessions/${encodeURIComponent(mainSessionId)}/side-chats`,
    );
  }

  async closeSideChat({
    sideChatId,
  }: Parameters<UiBackendClient["closeSideChat"]>[0]): Promise<void> {
    await this.http.send(`/v1/side-chats/${encodeURIComponent(sideChatId)}`, {
      method: "DELETE",
    });
  }

  archiveSession(
    input: Parameters<UiBackendClient["archiveSession"]>[0],
  ): ReturnType<UiBackendClient["archiveSession"]> {
    return this.commands.archiveSession(input);
  }

  executeCommand(
    invocation: Parameters<UiBackendClient["executeCommand"]>[0],
    options?: Parameters<UiBackendClient["executeCommand"]>[1],
  ): ReturnType<UiBackendClient["executeCommand"]> {
    return this.commands.executeCommand(invocation, options);
  }

  createSessionForRuntime(): ReturnType<UiBackendClient["createSession"]> {
    return this.createSession({
      reuseInactiveEmpty: { excludeSessionIds: [] },
    });
  }

  selectSessionForRuntime(sessionId: string): Promise<void> {
    return this.sync.selectSession(sessionId);
  }

  async respondPermission(
    requestId: string,
    response: Parameters<UiBackendClient["respondPermission"]>[1],
    context?: Parameters<UiBackendClient["respondPermission"]>[2],
  ): ReturnType<UiBackendClient["respondPermission"]> {
    const permissionSync = this.sync.permissionSync;
    const state = permissionSync.getState();
    const binding = state.binding;
    if (
      state.status !== "ready" ||
      !binding ||
      !state.requests.some((request) => request.id === requestId)
    )
      throw new Error(t("client.approvalSync"));
    if (
      context &&
      (context.permissionEpoch !== binding.permissionEpoch ||
        context.rootSessionId !== binding.rootSessionId ||
        (context.bindingGeneration !== undefined &&
          context.bindingGeneration !== binding.bindingGeneration))
    )
      throw new Error(t("client.permissionScope"));
    try {
      await this.http.respondPermission(requestId, {
        response,
        context: binding,
      });
    } catch (error) {
      const latest = permissionSync.getState().binding;
      if (
        latest?.permissionEpoch !== binding.permissionEpoch ||
        latest.rootSessionId !== binding.rootSessionId ||
        latest.bindingGeneration !== binding.bindingGeneration
      )
        return;
      if (typeof error === "object" && error !== null && "code" in error) {
        if (error.code === "PERMISSION_NOT_PENDING") {
          permissionSync.resync();
          return;
        }
        if (error.code === "PERMISSION_UNAVAILABLE")
          permissionSync.receive({
            type: "permission.unavailable",
            ...binding,
            reason:
              error instanceof Error ? error.message : t("client.unavailable"),
          });
      }
      throw error;
    }
  }

  async respondInteraction(
    interactionId: string,
    response: Parameters<UiBackendClient["respondInteraction"]>[1],
  ): ReturnType<UiBackendClient["respondInteraction"]> {
    await this.http.respondInteraction(interactionId, response);
  }

  async setPermission(
    input: Parameters<UiBackendClient["setPermission"]>[0],
  ): ReturnType<UiBackendClient["setPermission"]> {
    const binding = this.sync.binding;
    const scope = this.sync.scopeTicket;
    const state = this.sync.sessionSync.getState();
    if (
      input.level === "auto-review" &&
      !this.sync.store.getSnapshot().autoReviewSupported
    )
      throw new Error(t("client.reviewUpgrade"));
    if (!this.sync.store.getSnapshot().sessionSettingsSupported)
      throw new Error(t("client.settingsUpgrade"));
    if (
      !binding ||
      !input.sessionId ||
      input.sessionId !== binding.rootSessionId ||
      state.status !== "ready" ||
      state.view?.session.id !== input.sessionId ||
      state.view.bindingGeneration !== binding.bindingGeneration ||
      state.view.version.runtimeEpoch !== binding.permissionEpoch ||
      (input.mode !== undefined && !state.view.session.executionMode) ||
      (input.level !== undefined && !state.view.session.permissionLevel)
    )
      throw new Error(t("client.permissions"));
    try {
      const { permission } = await this.http.setPermission({
        ...input,
        sessionId: input.sessionId,
        context: {
          permissionEpoch: binding.permissionEpoch,
          rootSessionId: binding.rootSessionId,
          bindingGeneration: binding.bindingGeneration,
        },
      });
      return permission;
    } finally {
      // Only the versioned session view can change what the composer displays.
      // If the event or write response was lost, read the scope again, once.
      if (!this.sync.closed && scope === this.sync.scopeTicket)
        this.sync.sessionSync.resync();
    }
  }

  async abortRun(runId: string): ReturnType<UiBackendClient["abortRun"]> {
    const target = this.sync.control;
    if (target?.runId !== runId) throw new Error(t("client.unverified"));
    await this.http.abortSession(target.sessionId, {
      runId,
      runtimeEpoch: target.runtimeEpoch,
      bindingGeneration: target.bindingGeneration,
    });
    await this.sync.refreshControl();
  }
  async abortSessionForRuntime(
    sessionId: string,
    runId?: string,
  ): Promise<void> {
    const target = this.sync.control;
    if (
      target?.sessionId !== sessionId ||
      !target.runId ||
      (runId !== undefined && target.runId !== runId)
    )
      throw new Error(t("client.unverified"));
    await this.abortRun(target.runId);
  }
}

export function createBrowserDaemonClient(input: {
  readonly config: OhbabyBootstrapConfig;
  readonly fetch?: typeof fetch;
  readonly store: OhbabyWebStore;
  readonly autoReloadOnRestart?: boolean | RestartAutoReloadOptions;
}): BrowserDaemonClient {
  const http = createDaemonHttpClient(input.config, input.fetch);
  const events = new FetchDaemonEventStream({
    baseUrl: input.config.baseUrl,
    clientId: input.config.clientId,
    directory: input.config.directory,
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
    token: input.config.token,
  });
  return new BrowserDaemonClient({
    config: input.config,
    events,
    http,
    store: input.store,
    ...(input.autoReloadOnRestart === undefined
      ? {}
      : { autoReloadOnRestart: input.autoReloadOnRestart }),
  });
}

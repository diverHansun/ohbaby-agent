import { createMockSsh } from "./mock-ssh.js";
import type {
  UiBackendClient,
  UiCurrentModelConfig,
  UiGlobalSession,
  UiGlobalSessionPage,
  UiSnapshot,
  UiSessionActiveOwner,
  UiSessionSearchPage,
  UiSessionHistory,
  UiSessionSearchResult,
  UiSettingsModel,
  UiWebCommandCatalog,
} from "ohbaby-sdk";
import type { OhbabyWebRuntime } from "../runtime/index.js";
import { createDraftStore } from "../store/draft.js";
import { createGlobalCatalogStore } from "../store/global-catalog.js";
import { createOhbabyWebStore } from "../store/store.js";
import { SettingsLayer } from "../runtime/settings-layer.js";
import { selectSettings } from "../store/settings-cache.js";
import { globalSessionPinsKey } from "../ui/sidebar/session-pins.js";
import { DEFAULT_WORKSPACE, mockScenarios } from "./mock-scenarios.js";
import { createMockShellJobs, isTaskScenario } from "./mock-shell-jobs.js";
import { createMockSettingsApi } from "./mock-settings.js";
import { mockSessionFiles } from "./mock-files.js";
import { startMarkdownReplay } from "./mock-markdown.js";
import { startRecallReplay } from "./mock-recall.js";
import { createMockRewind } from "./mock-rewind.js";
import { VISUAL_SAMPLE } from "./mock-visual.js";

const SEARCH_BODY =
  "A previous message about sidebar layout. <img src=x onerror=alert(1)> stays plain text.";

/** A few real-shaped commands so the slash palette can be previewed. */
const MOCK_COMMANDS: UiWebCommandCatalog = {
  version: "mock",
  commands: [
    {
      action: "compactSession",
      argumentMode: "structured",
      argsHint: "[instructions]",
      category: "session",
      description: "Compact the current session context",
      executionKind: "overlay",
      id: "compact",
      path: ["compact"],
      source: "builtin",
      surfaces: ["tui"],
    },
    {
      acceptsArguments: true,
      action: "openGoalPanel",
      argumentMode: "argv",
      argsHint: "[<objective> | status | pause | resume [<turns> turns]]",
      category: "session",
      description: "Create and control a long-running goal",
      executionKind: "overlay",
      id: "goal",
      path: ["goal"],
      source: "builtin",
      surfaces: ["tui"],
    },
    {
      action: "executeCommand",
      argumentMode: "argv",
      category: "skills",
      description: "List available skills",
      executionKind: "passthrough",
      id: "skills",
      path: ["skills"],
      source: "builtin",
      surfaces: ["tui"],
    },
    {
      action: "executeCommand",
      argumentMode: "argv",
      category: "system",
      description: "Show backend status",
      executionKind: "passthrough",
      id: "status",
      path: ["status"],
      source: "builtin",
      surfaces: ["tui"],
    },
    {
      acceptsArguments: true,
      action: "executeCommand",
      argumentMode: "raw",
      category: "skills",
      description: "Review the current diff against the repo's standards",
      executionKind: "skill",
      id: "skill.code-review",
      path: ["code-review"],
      source: "skill",
      surfaces: ["tui"],
    },
    {
      acceptsArguments: true,
      action: "executeCommand",
      argumentMode: "raw",
      category: "skills",
      description:
        "Draft release notes from merged pull requests since the last tag",
      executionKind: "skill",
      id: "skill.release-notes-from-merged-pull-requests-since-last-tag",
      path: ["release-notes-from-merged-pull-requests-since-last-tag"],
      source: "skill",
      surfaces: ["tui"],
    },
    {
      acceptsArguments: true,
      action: "executeCommand",
      argumentMode: "raw",
      category: "skills",
      description: "Write a short status report for this week",
      executionKind: "skill",
      id: "skill.status-report",
      path: ["status-report"],
      source: "skill",
      surfaces: ["tui"],
    },
  ],
};

const MOCK_PAGE = 100;
const ARCHIVED_PAGE = 50;

/** Seeds the scenario's pins once, so a viewer's own pin changes persist. */
function seedPins(pins: Readonly<Record<string, number>> | undefined): void {
  if (!pins) return;
  try {
    const key = globalSessionPinsKey(undefined);
    if (localStorage.getItem(key) === null)
      localStorage.setItem(key, JSON.stringify(pins));
  } catch {
    // Pins are decoration in the mock.
  }
}

/**
 * Dev-only runtime that renders a fixed scenario without a daemon. Mutating
 * sidebar operations update in-memory fixtures; prompts never reach a model.
 */
/** The current-model view of a settings entry, as `GET /v1/model` returns it. */
function currentModelFrom(
  entry: UiSettingsModel,
  source: UiCurrentModelConfig["source"],
): UiCurrentModelConfig {
  const {
    id,
    provider,
    model,
    baseUrl,
    interfaceProvider,
    apiKeyEnv,
    contextWindowTokens,
    detectedContextWindowTokens,
    effectiveContextWindowTokens,
    maxOutputTokens,
    detectedMaxOutputTokens,
    effectiveMaxOutputTokens,
    contextDiscovery,
    tokenBudgetIssue,
    reasoningNotice,
    reasoning,
  } = entry;
  return {
    id,
    source,
    provider,
    model,
    baseUrl: baseUrl ?? "",
    interfaceProvider: interfaceProvider ?? "openai-compatible",
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(detectedContextWindowTokens === undefined
      ? {}
      : { detectedContextWindowTokens }),
    effectiveContextWindowTokens,
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(detectedMaxOutputTokens === undefined
      ? {}
      : { detectedMaxOutputTokens }),
    effectiveMaxOutputTokens,
    contextDiscovery,
    ...(tokenBudgetIssue === undefined ? {} : { tokenBudgetIssue }),
    ...(reasoningNotice === undefined ? {} : { reasoningNotice }),
    reasoning,
  };
}

export function createMockRuntime(name: string): OhbabyWebRuntime {
  const scenario = (mockScenarios[name] ?? mockScenarios.typical)();
  const store = createOhbabyWebStore();
  installSnapshot(store, scenario.snapshot);
  if (scenario.occupied)
    store.resetSessionOccupancy(scenario.snapshot.activeSessionId, true);
  store.setCurrentModel(scenario.model);
  store.setSessionSettingsSupported(true, true);
  store.setConnectionState("live");
  if (name === "markdown") startMarkdownReplay(store, scenario.snapshot);
  if (name === "visual")
    startMarkdownReplay(store, scenario.snapshot, VISUAL_SAMPLE);
  if (name === "recall-replay") startRecallReplay(store, scenario.snapshot);
  let sessions = [...scenario.sessions];
  let workspace = scenario.workspace;
  const hidden = new Set<string>();
  const catalog = createGlobalCatalogStore();
  catalog.setWorkspaces(
    scenario.workspace.scopes,
    DEFAULT_WORKSPACE,
    scenario.remoteGroups,
  );
  const page = (offset: number): void => {
    const visible = sessions.filter(
      (row) =>
        row.status !== "archived" && !hidden.has(row.workspaceDirectory ?? ""),
    );
    const rows = visible.slice(offset, offset + MOCK_PAGE);
    const next = offset + MOCK_PAGE;
    const cursor = next < visible.length ? String(next) : undefined;
    if (offset === 0) catalog.replaceSessions(rows, cursor);
    else catalog.appendSessions(rows, cursor);
  };
  page(0);
  seedPins(scenario.pins);
  const loadMoreSessions: OhbabyWebRuntime["loadMoreSessions"] = async (
    enough,
  ) => {
    catalog.setLoadingMore(true);
    try {
      let cursor = catalog.getSnapshot().nextCursor;
      while (cursor !== undefined && !enough(catalog.getSnapshot().sessions)) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        page(Number(cursor));
        cursor = catalog.getSnapshot().nextCursor;
      }
    } finally {
      catalog.setLoadingMore(false);
    }
  };

  const resolved = (): Promise<void> => Promise.resolve();
  // `archived-error`: the first read fails, so Retry can be tried.
  let archivedReads = 0;
  // `&delay=<ms>` slows settings requests so loading states can be seen.
  const delayMs = Number(
    new URLSearchParams(location.search).get("delay") ?? 0,
  );
  const settings: SettingsLayer = new SettingsLayer(
    createMockSettingsApi(
      name,
      () => new Promise((resolve) => setTimeout(resolve, delayMs)),
      {
        // Background detection reports through `settings.changed`, as the server.
        notify: (domains) => {
          settings.invalidate(domains);
        },
      },
    ),
    () => DEFAULT_WORKSPACE,
  );
  // Stands in for `model.invalidated`: the instance model follows the default.
  settings.cache.subscribe(() => {
    const models = selectSettings(settings.cache.getSnapshot(), "models").data;
    if (!models) return;
    const active = models.models.find(
      (entry) => entry.id === models.active?.id,
    );
    if (
      (active?.model ?? null) ===
      (store.getSnapshot().currentModel?.model ?? null)
    )
      return;
    store.setCurrentModel(active ? currentModelFrom(active, "default") : null);
  });
  // `bg-*` scenarios answer the Background tasks page (background tasks 06 §6).
  const shellJobs = isTaskScenario(name)
    ? createMockShellJobs(name, delayMs)
    : undefined;
  const rewind = createMockRewind({
    read: () => store.getSnapshot().view.snapshot,
    install: (snapshot) => {
      installSnapshot(store, snapshot);
    },
    wait: () => new Promise((resolve) => setTimeout(resolve, delayMs)),
  });
  // SAFETY: the mocked members keep the client's signatures; any other call
  // rejects with "not available" instead of returning a wrong shape.
  const client = new Proxy<Record<string, unknown>>(
    {},
    {
      get(_target, key): unknown {
        if (key === "then") return undefined;
        if (key === "getSessionHistory")
          return ({
            sessionId,
            anchorMessageId,
          }: {
            sessionId: string;
            anchorMessageId?: string;
          }): Promise<UiSessionHistory> => {
            const view = store.getSnapshot().sessionSync.view;
            if (view?.version.sessionId !== sessionId)
              return Promise.reject(new Error("Session changed."));
            return Promise.resolve({
              version: view.version,
              bindingGeneration: view.bindingGeneration,
              messages:
                anchorMessageId === `${sessionId}-message`
                  ? [
                      {
                        id: anchorMessageId,
                        role: "assistant",
                        createdAt: view.session.createdAt,
                        parts: [{ type: "text", text: SEARCH_BODY }],
                      },
                    ]
                  : [],
              runs: [],
              prompts: [],
              hasMore: false,
              reasoningMissing: false,
            });
          };
        if (key === "selectDefaultModel")
          return async (
            entryId: string,
          ): ReturnType<UiBackendClient["selectDefaultModel"]> => ({
            ok: true,
            ...(await settings.selectModel(entryId)),
          });
        if (key === "selectSubagentModel")
          return async ({
            entryId,
            reasoning,
          }: Parameters<UiBackendClient["selectSubagentModel"]>[0]): ReturnType<
            UiBackendClient["selectSubagentModel"]
          > => ({
            ok: true,
            ...(await settings.selectSubagentModel({ id: entryId, reasoning })),
          });
        if (key === "updateSessionModel")
          return async (
            input: Parameters<UiBackendClient["updateSessionModel"]>[0],
          ): ReturnType<UiBackendClient["updateSessionModel"]> => {
            await settings.load("models");
            const models = selectSettings(
              settings.cache.getSnapshot(),
              "models",
            ).data;
            if (
              input.modelEntryId !== null &&
              !models?.models.some(
                (entry) =>
                  entry.id === input.modelEntryId &&
                  entry.configurationComplete,
              )
            )
              throw new Error("Model entry is unavailable");
            const snapshot = store.getSnapshot().view.snapshot;
            const current = snapshot?.sessions.find(
              (entry) => entry.id === input.sessionId,
            );
            if (!snapshot || !current) throw new Error("Session not found");
            const session = {
              ...current,
              modelEntryId: input.modelEntryId ?? undefined,
            };
            installSnapshot(store, {
              ...snapshot,
              sessions: snapshot.sessions.map((entry) =>
                entry.id === session.id ? session : entry,
              ),
            });
            return session;
          };
        if (key === "getCurrentModel")
          return async (
            input?: Parameters<UiBackendClient["getCurrentModel"]>[0],
          ): ReturnType<UiBackendClient["getCurrentModel"]> => {
            if (!input?.sessionId) return store.getSnapshot().currentModel;
            await settings.load("models");
            const models = selectSettings(
              settings.cache.getSnapshot(),
              "models",
            ).data;
            const session = store
              .getSnapshot()
              .view.snapshot?.sessions.find(
                (entry) => entry.id === input.sessionId,
              );
            const explicit = models?.models.find(
              (entry) => entry.id === session?.modelEntryId,
            );
            const entry =
              explicit ??
              models?.models.find((entry) => entry.id === models.active?.id);
            return entry
              ? currentModelFrom(entry, explicit ? "explicit" : "default")
              : null;
          };
        if (shellJobs && key === "subscribeEvents")
          return (handler: Parameters<typeof shellJobs.subscribe>[0]) =>
            shellJobs.subscribe(handler);
        if (
          shellJobs &&
          (key === "listShellJobs" ||
            key === "getShellJobOutput" ||
            key === "stopShellJob" ||
            key === "abandonShellJob")
        )
          return shellJobs[key];
        // `&skillError=rewind` makes every edit fail the way the backend
        // reports a skill that is gone, so the editor's hint line shows it.
        if (
          key === "rewindSession" &&
          new URLSearchParams(location.search).get("skillError") === "rewind"
        )
          return (): Promise<never> =>
            Promise.reject(
              Object.assign(new Error('Skill "code-review" is not available'), {
                code: "REWIND_SKILL_UNAVAILABLE",
              }),
            );
        if (
          key === "rewindSession" ||
          key === "previewRewind" ||
          key === "checkUndoRewind" ||
          key === "undoRewind"
        )
          return rewind[key];
        if (key === "listCommands")
          return (): Promise<unknown> => Promise.resolve(MOCK_COMMANDS);
        if (key === "respondPermission" || key === "abortRun") return resolved;
        // Event subscriptions are synchronous and return an unsubscribe function.
        if (typeof key === "string" && key.startsWith("subscribe"))
          return (): (() => void) => () => undefined;
        return (): Promise<never> =>
          Promise.reject(
            new Error(`mock runtime: ${String(key)} is not available`),
          );
      },
    },
  ) as unknown as UiBackendClient;

  const draft = createDraftStore();
  let openId: string | null = null;
  const openSession = (id: string): void => {
    const row = sessions.find((entry) => entry.id === id);
    if (!row) return;
    openId = id;
    const existing = scenario.snapshot.sessions.find(
      (entry) => entry.id === id,
    );
    installSnapshot(store, {
      ...scenario.snapshot,
      activeSessionId: id,
      status: { kind: "idle" },
      sessions: [{ ...row, messages: existing?.messages ?? [] }],
    });
  };
  const openMockDraft = (): void => {
    openId = null;
    installSnapshot(store, {
      ...scenario.snapshot,
      activeSessionId: null,
      status: { kind: "idle" },
    });
  };
  const ssh = createMockSsh(() => sessions);
  return {
    client,
    ready: Promise.resolve(),
    store,
    catalog,
    draft,
    settings,
    retryPermissions: () => undefined,
    retrySession: () => undefined,
    reconnectNow: () => undefined,
    loadEarlierHistory: () => Promise.resolve(false),
    retryUnknownPrompts: resolved,
    forgetUnknownPrompt: () => undefined,
    abortSession: resolved,
    archiveSession: (id): Promise<void> => {
      sessions = sessions.map((row) =>
        row.id === id
          ? { ...row, status: "archived", updatedAt: new Date().toISOString() }
          : row,
      );
      catalog.removeSession(id);
      return Promise.resolve();
    },
    renameSession: async (id, title): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      // Renaming keeps the chat's place, so updatedAt stays.
      sessions = sessions.map((row) =>
        row.id === id ? { ...row, title } : row,
      );
      const row = catalog
        .getSnapshot()
        .sessions.find((entry) => entry.id === id);
      if (row) catalog.upsertSession({ ...row, title });
      // Stands in for `session.updated`: the open chat's header follows.
      if (openId === id) openSession(id);
    },
    listArchivedSessions: async (cursor): Promise<UiGlobalSessionPage> => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (name === "archived-error" && archivedReads++ === 0)
        throw new Error(
          "Can't reach your services. Check that they're still running.",
        );
      const archived = sessions
        .filter((row) => row.status === "archived")
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const offset = Number(cursor ?? 0);
      const next = offset + ARCHIVED_PAGE;
      return {
        sessions: archived.slice(offset, next),
        ...(next < archived.length ? { nextCursor: String(next) } : {}),
      };
    },
    markSessionSeen: (id): Promise<void> => {
      // The sidebar clears the dot itself; a later read of the list agrees.
      sessions = sessions.map(({ unread, ...row }) =>
        unread && row.id !== id ? { ...row, unread } : row,
      );
      return Promise.resolve();
    },
    unarchiveSession: async (id): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const row = sessions.find((entry) => entry.id === id);
      if (row?.status !== "archived")
        throw new Error("This chat is no longer archived.");
      // A workspace folder that is gone sends the chat to Recents (D4).
      const available = workspace.scopes.some(
        (scope) => scope.directory === row.workspaceDirectory,
      );
      const restored = {
        ...row,
        status: "active" as const,
        updatedAt: new Date().toISOString(),
        workspaceDirectory: available ? row.workspaceDirectory : null,
      };
      sessions = sessions.map((entry) => (entry.id === id ? restored : entry));
      catalog.upsertSession(restored);
    },
    deleteSession: async (id): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (name === "archived-error")
        throw new Error("The chat couldn't be deleted. Try again.");
      sessions = sessions.filter((row) => row.id !== id);
    },
    deleteActiveSession: async (id): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (name === "archived-error")
        throw new Error("The chat couldn't be deleted. Try again.");
      sessions = sessions.filter((row) => row.id !== id);
      catalog.removeSession(id);
      if (store.getSnapshot().view.snapshot?.activeSessionId !== id) return;
      openId = null;
      installSnapshot(store, {
        ...scenario.snapshot,
        activeSessionId: null,
        status: { kind: "idle" },
        sessions: [],
        runs: [],
        permissions: [],
      });
    },
    archiveImpact: async (): Promise<number> => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return 3;
    },
    moveSession: (id, directory): Promise<void> => {
      const previous = sessions.find((row) => row.id === id);
      if (!previous) return Promise.reject(new Error("Chat no longer exists"));
      const moved = {
        ...previous,
        workspaceDirectory: directory,
        ...(directory === null ? {} : { pendingWorkingDirectory: directory }),
      };
      sessions = sessions.map((row) => (row.id === id ? moved : row));
      catalog.upsertSession(moved);
      return Promise.resolve();
    },
    updateSessionWorkspaces: async (
      id,
      selection,
    ): Promise<UiGlobalSession> => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const previous = sessions.find((row) => row.id === id);
      if (!previous) throw new Error("Chat no longer exists");
      const saved = {
        ...previous,
        ...selection,
        fileGeneration: globalThis.crypto.randomUUID(),
      };
      sessions = sessions.map((row) => (row.id === id ? saved : row));
      catalog.upsertSession(saved);
      return saved;
    },
    sessionOwner: (id): Promise<UiSessionActiveOwner> => {
      const row = sessions.find((entry) => entry.id === id);
      if (!row) return Promise.reject(new Error("Chat no longer exists"));
      return Promise.resolve({
        sessionId: id,
        activeRun: null,
        workingDirectory: row.workingDirectory,
        nextDirectory: row.workingDirectory,
        workspaceDirectory: row.workspaceDirectory,
        additionalWorkspaceDirectories:
          row.additionalWorkspaceDirectories ?? [],
        fileGeneration: row.fileGeneration ?? "mock",
      });
    },
    openSessionId: () => openId,
    saveDraftWorkspaces: (selection): Promise<void> => {
      draft.setSelection(selection);
      return Promise.resolve();
    },
    searchSessions: ({
      query,
      order = "desc",
      cursor,
      signal,
    }): Promise<UiSessionSearchPage> => {
      if (signal?.aborted)
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      if (query === "error")
        return Promise.reject(new Error("Search is temporarily unavailable."));
      const keywords = query.trim().toLowerCase().split(/\s+/u);
      const snippet = SEARCH_BODY;
      const found: UiSessionSearchResult[] = [];
      const ranked = sessions
        .filter((session) => session.status !== "archived")
        .sort((a, b) =>
          order === "asc"
            ? a.updatedAt.localeCompare(b.updatedAt)
            : b.updatedAt.localeCompare(a.updatedAt),
        );
      for (const session of ranked) {
        const title = session.title.toLowerCase();
        const inTitle = keywords.every((keyword) => title.includes(keyword));
        const inBody = keywords.every((keyword) =>
          snippet.toLowerCase().includes(keyword),
        );
        if (inBody)
          found.push({
            session,
            messageId: `${session.id}-message`,
            snippet,
          });
        else if (inTitle) found.push({ session });
      }
      const start = Number(cursor ?? 0);
      return Promise.resolve({
        results: found.slice(start, start + 20),
        ...(start + 20 < found.length
          ? { nextCursor: String(start + 20) }
          : {}),
      });
    },
    exportSession: () => Promise.reject(new Error("mock runtime: export")),
    forkSession: () =>
      Promise.reject(new Error("Fork needs a running ohbaby serve")),
    // The mock has no daemon to copy a chat or answer in one.
    openSideChat: () =>
      Promise.reject(new Error("Side chats need a running ohbaby serve")),
    listSideChats: () => Promise.resolve([]),
    closeSideChat: resolved,
    connectSideChat: (): never => {
      throw new Error("Side chats need a running ohbaby serve");
    },
    createSession: resolved,
    dispose: resolved,
    executeSlashCommand: () =>
      Promise.reject(new Error("mock runtime: slash commands")),
    // The mock has no daemon, so terminals report unavailable instead of faking a shell.
    terminals: {
      list: () => Promise.resolve([]),
      create: () =>
        Promise.reject(new Error("Terminals need a running ohbaby serve")),
      close: () => Promise.resolve(),
      connect: (): WebSocket => {
        throw new Error("Terminals need a running ohbaby serve");
      },
    },
    terminalDirectory: () => null,
    sessionFiles: mockSessionFiles,
    getWorkspaceSnapshot: () => workspace,
    getDirectoryPickerRoots: () =>
      Promise.resolve({ ok: true, roots: [{ directory: "/", name: "/" }] }),
    hideWorkspace: (directory): Promise<void> => {
      hidden.add(directory);
      workspace = {
        ...workspace,
        scopes: workspace.scopes.filter(
          (scope) => scope.directory !== directory,
        ),
      };
      catalog.removeWorkspace(directory);
      return Promise.resolve();
    },
    listDirectoryPicker: (directory) =>
      Promise.resolve({ ok: true, directory, parent: null, children: [] }),
    listWebCommands: () => Promise.resolve(MOCK_COMMANDS),
    openDraft: (directory): Promise<void> => {
      draft.resetWorkspace(directory ?? null);
      openMockDraft();
      return Promise.resolve();
    },
    ssh,
    saveRemoteDraft: (remote): Promise<void> => {
      draft.setRemote(remote);
      openMockDraft();
      return Promise.resolve();
    },
    useLocalDraft: (): Promise<void> => {
      draft.setSelection(draft.localSelection());
      return Promise.resolve();
    },
    confirmRemoteDraft: (): Promise<void> => {
      const { remote } = draft.getSnapshot();
      if (remote) draft.setRemote({ ...remote, loginNeeded: undefined });
      return Promise.resolve();
    },
    changeRemoteSession: async (input): Promise<UiGlobalSession> => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const row = sessions.find((entry) => entry.id === input.sessionId);
      if (!row?.remoteWorkspace) throw new Error("Chat no longer exists");
      const remote = row.remoteWorkspace;
      const saved: UiGlobalSession = {
        ...row,
        remoteWorkspace: {
          ...remote,
          accessVersion: remote.accessVersion + 1,
          disconnected: input.action === "update" ? remote.disconnected : false,
          ...(input.action === "update"
            ? {
                directories: input.directories.flatMap((item) =>
                  "id" in item
                    ? remote.directories.filter(({ id }) => id === item.id)
                    : [
                        {
                          id: item.selectionId,
                          path: item.selectionId.replace(/^[^:]*:/u, ""),
                          groupId: remote.directories[0].groupId,
                        },
                      ],
                ),
              }
            : {}),
        },
      };
      sessions = sessions.map((entry) => (entry.id === row.id ? saved : entry));
      catalog.upsertSession(saved);
      return saved;
    },
    openFolder: (folder) => Promise.resolve(folder),
    openSession: (id): Promise<void> => {
      openSession(id);
      return Promise.resolve();
    },
    refreshCatalog: resolved,
    loadMoreSessions,
    selectSession: resolved,
    getSelectionGeneration: () => 0,
    submitPrompt: () =>
      Promise.reject(new Error("mock runtime: prompts are not sent")),
    subscribeWorkspaces: (listener) => catalog.subscribe(listener),
  };
}

function installSnapshot(
  store: ReturnType<typeof createOhbabyWebStore>,
  snapshot: UiSnapshot,
): void {
  const sessionId = snapshot.activeSessionId;
  store.setSessionIndex(
    snapshot.sessions.map(({ messages: _messages, ...entry }) => entry),
  );
  const session = snapshot.sessions.find((entry) => entry.id === sessionId);
  store.setSessionSync({
    ...(session
      ? {
          view: {
            bindingGeneration: 1,
            version: {
              sessionId: session.id,
              runtimeEpoch: "mock",
              viewGeneration: "mock",
              sessionRevision: 1,
            },
            session: {
              ...session,
              executionMode: session.executionMode ?? "auto",
              permissionLevel: session.permissionLevel ?? "default",
            },
            runs: snapshot.runs.filter((run) => run.sessionId === sessionId),
            prompts: (snapshot.prompts ?? []).filter(
              (prompt) => prompt.sessionId === sessionId,
            ),
            history: { hasMore: false },
            reasoningMissing: false,
            todo: { status: "ready" as const, value: null },
            goal: { status: "ready" as const, value: null },
            context: { status: "ready" as const, value: null },
          },
        }
      : {}),
    status: sessionId ? "ready" : "idle",
    scope: sessionId
      ? { sessionId, runtimeEpoch: "mock", bindingGeneration: 1 }
      : null,
    attempts: 1,
  });
  store.setSessionControl(
    sessionId
      ? {
          sessionId,
          rootSessionId: sessionId,
          runtimeEpoch: "mock",
          bindingGeneration: 1,
          runId:
            snapshot.status.kind === "running" ? snapshot.status.runId : null,
          driver: "user",
        }
      : null,
  );
  store.setPermissionSync({
    status: "ready",
    binding: {
      permissionEpoch: "mock",
      rootSessionId: sessionId,
      bindingGeneration: 1,
    },
    requests: snapshot.permissions,
    permissionRevision: 1,
    attempts: 1,
  });
  store.replaceSnapshot(snapshot, 1);
}

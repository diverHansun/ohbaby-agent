import type {
  UiMessage,
  UiPermissionRequest,
  UiRun,
  UiRunStatus,
  UiSnapshot,
  UiSession,
  UiSessionGoal,
  UiSessionTodoList,
} from "ohbaby-sdk";
import type { UiStateStore } from "./types.js";
import { normalizeSessionReasoning } from "../../services/session/session-reasoning.js";

interface MutableUiSnapshot {
  sessions: UiSession[];
  activeSessionId: string | null;
  runs: UiRun[];
  permissions: UiPermissionRequest[];
  status: UiRunStatus;
  goals: UiSessionGoal[];
  todos: UiSessionTodoList[];
}

export function cloneMessage(message: UiMessage): UiMessage {
  return {
    ...message,
    parts: message.parts.map((part) => ({ ...part })),
  };
}

export function cloneSession(session: UiSession): UiSession {
  return {
    ...session,
    ...(session.reasoning === undefined
      ? {}
      : { reasoning: normalizeSessionReasoning(session.reasoning) }),
    executionMode: session.executionMode ?? "auto",
    permissionLevel: session.permissionLevel ?? "default",
    messages: session.messages.map(cloneMessage),
  };
}

export function cloneRun(run: UiRun): UiRun {
  return {
    ...run,
    status: { ...run.status },
    ...(run.error === undefined ? {} : { error: { ...run.error } }),
  };
}

function cloneGoal(goal: UiSessionGoal): UiSessionGoal {
  return {
    ...goal,
    goal: { ...goal.goal },
  };
}

function cloneTodoList(todoList: UiSessionTodoList): UiSessionTodoList {
  return {
    ...todoList,
    todos: todoList.todos.map((todo) => ({ ...todo })),
  };
}

export function cloneSnapshot(
  snapshot: UiSnapshot | MutableUiSnapshot,
): UiSnapshot {
  const goals = snapshot.goals ?? [];
  const todos = snapshot.todos ?? [];
  return {
    ...("serverNow" in snapshot ? { serverNow: snapshot.serverNow } : {}),
    sessions: snapshot.sessions.map(cloneSession),
    activeSessionId: snapshot.activeSessionId,
    runs: snapshot.runs.map(cloneRun),
    permissions: snapshot.permissions.map((permission) => ({
      ...permission,
      choices: permission.choices.map((choice) => ({ ...choice })),
    })),
    status: { ...snapshot.status },
    ...(goals.length > 0 ? { goals: goals.map(cloneGoal) } : {}),
    ...(todos.length > 0 ? { todos: todos.map(cloneTodoList) } : {}),
  };
}

function toMutableSnapshot(snapshot: UiSnapshot): MutableUiSnapshot {
  return {
    ...("serverNow" in snapshot ? { serverNow: snapshot.serverNow } : {}),
    sessions: snapshot.sessions.map(cloneSession),
    activeSessionId: snapshot.activeSessionId,
    runs: snapshot.runs.map(cloneRun),
    permissions: snapshot.permissions.map((permission) => ({
      ...permission,
      choices: permission.choices.map((choice) => ({ ...choice })),
    })),
    status: { ...snapshot.status },
    goals: (snapshot.goals ?? []).map(cloneGoal),
    todos: (snapshot.todos ?? []).map(cloneTodoList),
  };
}

export function createInMemoryUiStateStore(
  initialSnapshot: UiSnapshot,
): UiStateStore {
  const snapshot = toMutableSnapshot(initialSnapshot);

  return {
    hasRun(runId: string): Promise<boolean> {
      return Promise.resolve(snapshot.runs.some((run) => run.id === runId));
    },

    getActiveSessionId(): Promise<string | null> {
      return Promise.resolve(snapshot.activeSessionId);
    },

    getSessionIndex(): Promise<readonly Omit<UiSession, "messages">[]> {
      return Promise.resolve(
        snapshot.sessions.map(
          ({
            id,
            title,
            executionMode,
            permissionLevel,
            isSideChat,
            workingDirectory,
            workspaceDirectory,
            createdAt,
            updatedAt,
          }) => ({
            ...(isSideChat ? { isSideChat } : {}),
            ...(workspaceDirectory === undefined ? {} : { workspaceDirectory }),
            id,
            title,
            executionMode,
            permissionLevel,
            ...(workingDirectory === undefined ? {} : { workingDirectory }),
            createdAt,
            updatedAt,
          }),
        ),
      );
    },

    readSnapshot(): Promise<UiSnapshot> {
      return Promise.resolve(cloneSnapshot(snapshot));
    },

    getSession(sessionId: string): Promise<UiSession | undefined> {
      const session = snapshot.sessions.find((item) => item.id === sessionId);
      return Promise.resolve(session ? cloneSession(session) : undefined);
    },

    readSessionSettings(sessionId): UiSession | undefined {
      return snapshot.sessions.find((session) => session.id === sessionId);
    },
    updateSessionSettings(sessionId, patch): UiSession {
      const index = snapshot.sessions.findIndex(
        (session) => session.id === sessionId,
      );
      if (index === -1) throw new Error(`Session not found: ${sessionId}`);
      const updated = { ...snapshot.sessions[index], ...patch };
      snapshot.sessions[index] = updated;
      return cloneSession(updated);
    },
    upsertSession(session: UiSession): Promise<void> {
      const clonedSession = cloneSession(session);
      const existingIndex = snapshot.sessions.findIndex(
        (item) => item.id === clonedSession.id,
      );
      if (existingIndex === -1) {
        snapshot.sessions = [...snapshot.sessions, clonedSession];
      } else {
        snapshot.sessions = snapshot.sessions.map((item, index) =>
          index === existingIndex
            ? {
                ...clonedSession,
                executionMode: item.executionMode,
                permissionLevel: item.permissionLevel,
              }
            : item,
        );
      }
      return Promise.resolve();
    },

    removeSession(sessionId: string): Promise<void> {
      snapshot.sessions = snapshot.sessions.filter(
        (item) => item.id !== sessionId,
      );
      if (snapshot.activeSessionId === sessionId) {
        snapshot.activeSessionId = null;
      }
      return Promise.resolve();
    },

    setActiveSessionId(sessionId: string | null): Promise<void> {
      snapshot.activeSessionId = sessionId;
      return Promise.resolve();
    },

    addRun(run: UiRun): Promise<void> {
      snapshot.runs = [...snapshot.runs, cloneRun(run)];
      return Promise.resolve();
    },

    updateRun(run: UiRun): Promise<void> {
      const clonedRun = cloneRun(run);
      snapshot.runs = snapshot.runs.map((item) =>
        item.id === clonedRun.id ? clonedRun : item,
      );
      return Promise.resolve();
    },

    upsertPermission(request: UiPermissionRequest): Promise<void> {
      const clonedRequest = {
        ...request,
        choices: request.choices.map((choice) => ({ ...choice })),
      };
      const existingIndex = snapshot.permissions.findIndex(
        (item) => item.id === clonedRequest.id,
      );
      if (existingIndex === -1) {
        snapshot.permissions = [...snapshot.permissions, clonedRequest];
      } else {
        snapshot.permissions = snapshot.permissions.map((item, index) =>
          index === existingIndex ? clonedRequest : item,
        );
      }
      return Promise.resolve();
    },

    removePermission(requestId: string): Promise<void> {
      snapshot.permissions = snapshot.permissions.filter(
        (request) => request.id !== requestId,
      );
      return Promise.resolve();
    },

    setStatus(status: UiRunStatus): Promise<void> {
      snapshot.status = { ...status };
      return Promise.resolve();
    },

    updateStatusForActiveSession(
      sessionId: string | null,
      updater: (status: UiRunStatus) => UiRunStatus | undefined,
    ): UiRunStatus | undefined {
      if (snapshot.activeSessionId !== sessionId) {
        return undefined;
      }
      const updated = updater({ ...snapshot.status });
      if (updated === undefined) {
        return undefined;
      }
      snapshot.status = { ...updated };
      return { ...updated };
    },
  };
}

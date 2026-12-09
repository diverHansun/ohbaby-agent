import { useSyncExternalStore } from "react";
import { formatError } from "../format-error.js";
import type {
  UiContextWindowUsage,
  UiGoal,
  UiMessage,
  UiRun,
  UiSessionTodoList,
} from "ohbaby-sdk";
import type {
  TuiInteractionRequest,
  TuiRuntimeStatus,
  TuiStore,
  TuiStoreState,
} from "./snapshot.js";

export function selectActiveDialog(
  state: TuiStoreState,
): TuiInteractionRequest | undefined {
  return state.interactions[0];
}

export function selectHasActivePermission(state: TuiStoreState): boolean {
  return state.permissions.length > 0;
}

export function selectEffectiveRuntime(state: TuiStoreState): TuiRuntimeStatus {
  if (state.permissions.length > 0) {
    return {
      kind: "waiting-for-permission" as const,
      requestId: state.permissions[0].id,
    };
  }
  return state.runtime;
}

/**
 * History recalls still out in the running run's latest step: calls whose
 * result has not arrived. Ended runs and orphaned calls never count, so a
 * recall cut off by a crash cannot hold the spinner's label.
 */
export function activeRecallCount(
  run: UiRun | undefined,
  messages: readonly UiMessage[],
): number {
  if (run?.status.kind !== "running" || run.outcome !== undefined) return 0;
  const owned = messages.filter((message) => message.runId === run.id);
  const step = owned.filter((message) => message.role === "assistant").at(-1);
  if (!step) return 0;
  const answered = new Set(
    owned.flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "tool-result" ? [part.result.callId] : [],
      ),
    ),
  );
  return step.parts.filter(
    (part) =>
      part.type === "tool-call" &&
      part.call.name === "history" &&
      (part.call.status === "pending" || part.call.status === "running") &&
      part.endReason === undefined &&
      !answered.has(part.call.id),
  ).length;
}

/** The active session's live recall count; the transcript hides the calls. */
export function selectActiveRecallCount(state: TuiStoreState): number {
  if (state.runtime.kind !== "running") return 0;
  const runId = state.runtime.runId;
  const run = state.runs.find(
    (candidate) =>
      candidate.id === runId && candidate.sessionId === state.activeSessionId,
  );
  const session = state.sessions.find(
    (candidate) => candidate.id === state.activeSessionId,
  );
  return activeRecallCount(run, session?.messages ?? []);
}

export function selectActiveContextWindowUsage(
  state: TuiStoreState,
): UiContextWindowUsage | null {
  if (!state.activeSessionId) {
    return null;
  }

  return (
    state.contextWindowUsages.find(
      (usage) => usage.sessionId === state.activeSessionId,
    ) ?? null
  );
}

export function selectActiveGoal(state: TuiStoreState): UiGoal | null {
  if (!state.activeSessionId) {
    return null;
  }

  return (
    state.goals.find((goal) => goal.sessionId === state.activeSessionId)
      ?.goal ?? null
  );
}

/** Current session's retained facts, including hidden lists for explicit review. */
export function selectActiveRawTodoList(
  state: TuiStoreState,
): UiSessionTodoList | null {
  return (
    state.todos.find(
      (candidate) => candidate.sessionId === state.activeSessionId,
    ) ?? null
  );
}

export function selectActiveTodoList(
  state: TuiStoreState,
): UiSessionTodoList | null {
  if (!state.activeSessionId) {
    return null;
  }
  const todoList = state.todos.find(
    (candidate) => candidate.sessionId === state.activeSessionId,
  );
  return todoList?.visible === true && todoList.todos.length > 0
    ? todoList
    : null;
}

export function selectRuntimeLabel(state: TuiStoreState): string {
  const runtime = selectEffectiveRuntime(state);

  switch (runtime.kind) {
    case "idle":
      return "idle";
    case "running":
      return runtime.title ? `running: ${trimLabel(runtime.title)}` : "running";
    case "waiting-for-permission":
      return formatPermissionWaitLabel(state);
    case "error":
      return `error: ${formatError(runtime)}`;
  }
}

function formatPermissionWaitLabel(state: TuiStoreState): string {
  const request = state.permissions.at(0);
  const title =
    request?.title === undefined || request.title.trim() === ""
      ? "permission"
      : trimLabel(request.title);

  return state.permissions.length > 1
    ? `waiting: ${title} (+${String(state.permissions.length - 1)})`
    : `waiting: ${title}`;
}

function trimLabel(value: string): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  const maxLength = 48;

  if (normalized.length <= maxLength) {
    return normalized;
  }

  return `${normalized.slice(0, maxLength - 3)}...`;
}

export function useTuiStoreSelector<TSelected>(
  store: TuiStore,
  selector: (state: TuiStoreState) => TSelected,
): TSelected {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

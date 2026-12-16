import type { BusInstance } from "../bus/index.js";
import { PermissionEvent } from "./events.js";
import type {
  Level,
  Mode,
  PermissionRule,
  PermissionState,
  PermissionStateStore,
  UiPermissionState,
} from "./types.js";

export interface PermissionStateOptions {
  readonly bus: BusInstance;
  readonly readSessionSettings?: (
    sessionId: string,
  ) => Pick<UiPermissionState, "mode" | "level">;
  readonly initialMode?: Mode;
  readonly initialLevel?: Level;
}

function cloneRules(
  rules: Map<string, readonly PermissionRule[]>,
): Map<string, readonly PermissionRule[]> {
  return new Map(
    Array.from(rules.entries(), ([sessionId, sessionRules]) => [
      sessionId,
      [...sessionRules],
    ]),
  );
}

// The level belongs to the root. Legacy rules remain local to the caller.
export function permissionForCall(
  store: Pick<PermissionStateStore, "getSessionRules">,
  sessionId: string,
  level: Level,
): PermissionState {
  return {
    level,
    sessionRules: new Map([
      [
        sessionId,
        level === "full-access" ? [] : store.getSessionRules(sessionId),
      ],
    ]),
  };
}

export function createPermissionState(
  options: PermissionStateOptions,
): PermissionStateStore {
  const bus = options.bus;
  let mode: Mode = options.initialMode ?? "auto";
  let level: Level = options.initialLevel ?? "default";
  const grants = new Map<string, Set<string>>();
  const sessionRules = new Map<string, readonly PermissionRule[]>();

  function settings(
    sessionId?: string,
  ): Pick<UiPermissionState, "mode" | "level"> {
    return sessionId !== undefined && options.readSessionSettings
      ? options.readSessionSettings(sessionId)
      : { mode, level };
  }

  function rulesFor(sessionId?: string): PermissionState["sessionRules"] {
    if (sessionId === undefined) return cloneRules(sessionRules);
    const rules = sessionRules.get(sessionId);
    return new Map(rules ? [[sessionId, [...rules]]] : []);
  }

  function getState(sessionId?: string): PermissionState {
    return { level: getLevel(sessionId), sessionRules: rulesFor(sessionId) };
  }

  function getMode(sessionId?: string): Mode {
    return settings(sessionId).mode;
  }

  function setMode(nextMode: Mode): void {
    if (nextMode === mode) {
      return;
    }
    const previous = mode;
    mode = nextMode;
    bus.publish(PermissionEvent.ModeChanged, { current: mode, previous });
  }

  function toggleMode(): Mode {
    setMode(mode === "auto" ? "plan" : "auto");
    return mode;
  }

  function getLevel(sessionId?: string): Level {
    return settings(sessionId).level;
  }

  function setLevel(nextLevel: Level): void {
    if (nextLevel === level) {
      return;
    }
    const previous = level;
    level = nextLevel;
    bus.publish(PermissionEvent.LevelChanged, { current: level, previous });
  }

  function getSessionRules(sessionId: string): readonly PermissionRule[] {
    return [...(sessionRules.get(sessionId) ?? [])];
  }

  function addSessionRule(
    sessionId: string,
    rule: PermissionRule,
    options?: { readonly silent?: boolean },
  ): void {
    const rules = sessionRules.get(sessionId) ?? [];
    sessionRules.set(sessionId, [...rules, rule]);
    if (!options?.silent)
      bus.publish(PermissionEvent.RuleAdded, { rule, sessionId });
  }

  function clearSession(sessionId: string): void {
    sessionRules.delete(sessionId);
    grants.delete(sessionId);
  }

  function toSnapshot(sessionId?: string): UiPermissionState {
    return {
      ...settings(sessionId),
      sessionRules: Array.from(rulesFor(sessionId), ([id, entries]) => ({
        sessionId: id,
        rules: entries,
      })),
    };
  }

  return {
    hasGrant: (id, key) => grants.get(id)?.has(key) ?? false,
    rememberGrant(id, key) {
      const keys = grants.get(id) ?? new Set<string>();
      keys.add(key);
      grants.set(id, keys);
    },
    addSessionRule,
    clearSession,
    getLevel,
    getMode,
    getSessionRules,
    getState,
    setLevel,
    setMode,
    toggleMode,
    toSnapshot,
  };
}

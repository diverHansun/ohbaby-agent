import { randomUUID } from "node:crypto";

/** What every loaded instance learns when a root session's Files context moves. */
export interface FileScopeChange {
  readonly sessionId: string;
  readonly fileGeneration: string;
  readonly workspaceDirectory: string | null;
}

type ScopeListener = (change: FileScopeChange) => void;

/**
 * Daemon-wide Files generation per root session. A fresh opaque token on
 * first use or after a Move invalidates earlier requests, including A→B→A.
 *
 * A workspace commit runs through `commit`: while it is pending, readers wait
 * in `settled` and `isCurrent` reports false, so no request can pair the new
 * binding with the old token or deliver an old-token result after the write.
 */
export class FileGenerationRegistry {
  private readonly tokens = new Map<string, string>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<ScopeListener>();

  private issue(sessionId: string): string {
    const token = randomUUID();
    this.tokens.set(sessionId, token);
    return token;
  }

  current(sessionId: string): string {
    return this.tokens.get(sessionId) ?? this.issue(sessionId);
  }

  /** True only for the live token while no commit is in flight. */
  isCurrent(sessionId: string, token: string): boolean {
    return !this.pending.has(sessionId) && this.tokens.get(sessionId) === token;
  }

  isPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  /** Start the read in the same turn as the final check for queued Moves. */
  async whenSettled<T>(
    sessionId: string,
    read: () => T | Promise<T>,
  ): Promise<T> {
    for (;;) {
      const pending = this.pending.get(sessionId);
      if (!pending) return read();
      await pending.catch(() => undefined);
    }
  }

  settled(sessionId: string): Promise<void> {
    return this.whenSettled(sessionId, () => undefined);
  }

  /**
   * Serializes one binding write. Success issues a new generation and
   * notifies instances synchronously; failure keeps the old generation.
   */
  async commit<T>(
    sessionId: string,
    write: () => Promise<T>,
    workspaceOf: (result: T) => string | null,
  ): Promise<{ result: T; fileGeneration: string }> {
    // Reserve this session's place before yielding to another Move.
    const previous = this.pending.get(sessionId);
    const run = (async () => {
      if (previous) await previous.catch(() => undefined);
      const result = await write();
      const change = {
        sessionId,
        fileGeneration: this.issue(sessionId),
        workspaceDirectory: workspaceOf(result),
      };
      for (const listener of this.listeners) {
        try {
          listener(change);
        } catch {
          /* Continue notifying other instances. */
        }
      }
      return { result, fileGeneration: change.fileGeneration };
    })();
    this.pending.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (this.pending.get(sessionId) === run) this.pending.delete(sessionId);
    }
  }

  /** Revokes a deleted session's token; later reads get a fresh one. */
  forget(sessionId: string): void {
    this.tokens.delete(sessionId);
  }

  onChange(listener: ScopeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

import fs from "node:fs";
import path from "node:path";
import {
  FILE_ERROR_CODES,
  FILE_WATCH_MAX_TARGETS,
  type FilesChangedEvent,
  type WatchSyncResult,
  type WatchTarget,
} from "ohbaby-sdk";
import { fileError, FileServiceError, scopeChanged } from "./errors.js";

/** Resolves a target to its canonical directory, or `missing` for an absent scratch root. */
export type WatchResolver = (target: WatchTarget) => Promise<string>;

export interface WatchSyncInput {
  readonly clientId: string;
  readonly bindingGeneration: number;
  readonly sessionId: string;
  readonly fileGeneration: string;
  readonly revision: number;
  readonly watches: readonly WatchTarget[];
  /** Entry-level failures computed by the caller (invalid path, unbound workspace). */
  readonly preRejected?: readonly (WatchTarget & { readonly code: string })[];
  readonly resolve: WatchResolver;
  /** Throws when the binding or Files generation is no longer current. */
  readonly assertLive: () => void;
}

export interface FileWatchManagerOptions {
  /** Delivery checks the client's current binding before writing the frame. */
  readonly send: (
    clientId: string,
    bindingGeneration: number,
    event: FilesChangedEvent,
  ) => void;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly retryDelaysMs?: readonly number[];
  readonly now?: () => number;
  readonly watch?: (
    directory: string,
    listener: (event: string, filename: string | Buffer | null) => void,
  ) => fs.FSWatcher;
}

interface Subscriber {
  readonly key: string;
  readonly clientId: string;
  readonly bindingGeneration: number;
  readonly sessionId: string;
  readonly fileGeneration: string;
  readonly target: WatchTarget;
  readonly resolve: WatchResolver;
}

interface PathWatcher {
  readonly physical: string;
  readonly subscribers: Map<string, Subscriber>;
  handle?: fs.FSWatcher;
  identity?: { readonly dev: number; readonly ino: number };
  debounce?: ReturnType<typeof setTimeout>;
  firstEventAt?: number;
  retry?: ReturnType<typeof setTimeout>;
  attempts: number;
}

interface ClientRecord {
  readonly bindingGeneration: number;
  readonly sessionId: string;
  readonly fileGeneration: string;
  lastRevision: number;
  payloadKey: string;
  lastResult: WatchSyncResult;
  /** Physical path per accepted subscriber key. */
  accepted: Map<string, string>;
}

const DEFAULT_RETRY_DELAYS = [100, 250, 500, 1_000, 2_000];

function targetKey(target: WatchTarget): string {
  return `${target.root}\u0000${target.dir}`;
}

function payloadKey(watches: readonly WatchTarget[]): string {
  return JSON.stringify(
    [...new Set(watches.map(targetKey))].sort((a, b) => (a < b ? -1 : 1)),
  );
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof FileServiceError) return error.code;
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : undefined;
}

/**
 * Non-recursive directory watches for this instance's clients.
 * `clients` holds each client's accepted list; `paths` holds the system
 * handles they share by canonical path. Failed handles keep their
 * subscribers and are retried with bounded backoff.
 */
export class FileWatchManager {
  private readonly clients = new Map<string, ClientRecord>();
  private readonly paths = new Map<string, PathWatcher>();
  /** Includes queued PUTs and the first PUT before a client has a committed record. */
  private readonly pending = new Set<{
    clientId: string;
    sessionId: string;
    revoked: boolean;
  }>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly retryDelays: readonly number[];
  private readonly now: () => number;
  private readonly watchImpl: NonNullable<FileWatchManagerOptions["watch"]>;
  private disposed = false;

  constructor(private readonly options: FileWatchManagerOptions) {
    this.debounceMs = options.debounceMs ?? 200;
    this.maxWaitMs = options.maxWaitMs ?? 1_000;
    this.retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
    this.now = options.now ?? Date.now;
    this.watchImpl =
      options.watch ??
      ((directory, listener): fs.FSWatcher =>
        fs.watch(directory, { recursive: false, persistent: false }, listener));
  }

  /** Watchers currently holding a system handle (for tests and diagnostics). */
  get openHandleCount(): number {
    let count = 0;
    for (const watcher of this.paths.values()) if (watcher.handle) count += 1;
    return count;
  }

  get pathCount(): number {
    return this.paths.size;
  }

  /** Serialized per client so revisions commit in arrival order. */
  sync(input: WatchSyncInput): Promise<WatchSyncResult> {
    const ticket = {
      clientId: input.clientId,
      sessionId: input.sessionId,
      revoked: false,
    };
    this.pending.add(ticket);
    const previous = this.queues.get(input.clientId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() => this.syncNow(input, ticket));
    this.queues.set(input.clientId, run);
    void run
      .finally(() => {
        this.pending.delete(ticket);
        if (this.queues.get(input.clientId) === run)
          this.queues.delete(input.clientId);
      })
      .catch(() => undefined);
    return run;
  }

  private async syncNow(
    input: WatchSyncInput,
    ticket: { revoked: boolean },
  ): Promise<WatchSyncResult> {
    const assertCurrent = (): void => {
      if (ticket.revoked || this.disposed) throw scopeChanged();
      input.assertLive();
    };
    assertCurrent();
    const requested = [...input.watches, ...(input.preRejected ?? [])];
    if (requested.length > FILE_WATCH_MAX_TARGETS)
      throw fileError(
        FILE_ERROR_CODES.WATCH_LIMIT_EXCEEDED,
        `At most ${String(FILE_WATCH_MAX_TARGETS)} directories can be watched`,
      );
    const existing = this.clients.get(input.clientId);
    const sameContext =
      existing?.bindingGeneration === input.bindingGeneration &&
      existing.sessionId === input.sessionId &&
      existing.fileGeneration === input.fileGeneration;
    const record = sameContext ? existing : undefined;
    const key = payloadKey(requested);
    if (record) {
      if (input.revision === record.lastRevision && key === record.payloadKey)
        return record.lastResult;
      if (input.revision <= record.lastRevision)
        throw fileError(
          FILE_ERROR_CODES.WATCH_REVISION_CONFLICT,
          "A newer or different watch list already has this revision",
          { lastRevision: record.lastRevision },
        );
    }

    const skippedMissing: WatchTarget[] = [];
    const rejected: (WatchTarget & { code: string })[] = [
      ...(input.preRejected ?? []),
    ];
    const accepted = new Map<string, string>();
    const subscribers = new Map<string, Subscriber>();
    const seen = new Set<string>();
    for (const target of input.watches) {
      const subKey = targetKey(target);
      if (seen.has(subKey)) continue;
      seen.add(subKey);
      let physical: string;
      try {
        physical = await input.resolve(target);
      } catch (error) {
        const code = errorCode(error);
        if (!code) throw error;
        rejected.push({ ...target, code });
        continue;
      }
      if (physical === "missing") {
        skippedMissing.push(target);
        continue;
      }
      accepted.set(subKey, physical);
      subscribers.set(subKey, {
        key: `${input.clientId}\u0000${subKey}`,
        clientId: input.clientId,
        bindingGeneration: input.bindingGeneration,
        sessionId: input.sessionId,
        fileGeneration: input.fileGeneration,
        target,
        resolve: input.resolve,
      });
    }

    // Stage handles for new paths; nothing is shared until the commit below.
    const staged = new Map<string, PathWatcher>();
    assertCurrent();
    for (const physical of new Set(accepted.values())) {
      if (this.paths.has(physical) || staged.has(physical)) continue;
      const watcher: PathWatcher = {
        physical,
        subscribers: new Map(),
        attempts: 0,
      };
      this.install(watcher);
      staged.set(physical, watcher);
    }

    try {
      assertCurrent();
    } catch (error) {
      for (const watcher of staged.values()) this.closeWatcher(watcher);
      throw error;
    }

    // Commit: replace this client's subscriptions atomically.
    this.removeClientSubscriptions(input.clientId);
    for (const watcher of staged.values())
      this.paths.set(watcher.physical, watcher);
    for (const [subKey, physical] of accepted) {
      const watcher = this.paths.get(physical);
      const subscriber = subscribers.get(subKey);
      if (!watcher || !subscriber) continue;
      watcher.subscribers.set(subscriber.key, subscriber);
      if (
        watcher.handle &&
        !staged.has(physical) &&
        !this.sameDirectory(watcher)
      ) {
        this.fail(watcher);
      } else if (!watcher.handle && watcher.retry === undefined) {
        if (staged.has(physical)) this.scheduleRetry(watcher);
        else this.retryNow(watcher);
      }
    }
    this.releaseUnused();
    const result: WatchSyncResult = {
      activeCount: accepted.size,
      skippedMissing,
      rejected,
    };
    this.clients.set(input.clientId, {
      bindingGeneration: input.bindingGeneration,
      sessionId: input.sessionId,
      fileGeneration: input.fileGeneration,
      lastRevision: input.revision,
      payloadKey: key,
      lastResult: result,
      accepted,
    });
    return result;
  }

  /** The session's Files generation changed: drop every subscription to it. */
  invalidateSession(sessionId: string): void {
    for (const ticket of this.pending)
      if (ticket.sessionId === sessionId) ticket.revoked = true;
    for (const [clientId, record] of [...this.clients]) {
      if (record.sessionId === sessionId) this.clients.delete(clientId);
    }
    for (const watcher of this.paths.values())
      for (const [key, subscriber] of [...watcher.subscribers])
        if (subscriber.sessionId === sessionId) watcher.subscribers.delete(key);
    this.releaseUnused();
  }

  /** The client's last connection expired (or it was revoked). */
  releaseClient(clientId: string): void {
    for (const ticket of this.pending)
      if (ticket.clientId === clientId) ticket.revoked = true;
    this.queues.delete(clientId);
    this.clients.delete(clientId);
    this.removeClientSubscriptions(clientId);
    this.releaseUnused();
  }

  dispose(): void {
    this.disposed = true;
    for (const watcher of this.paths.values()) this.closeWatcher(watcher);
    this.paths.clear();
    this.clients.clear();
    this.queues.clear();
    this.pending.clear();
  }

  private removeClientSubscriptions(clientId: string): void {
    const prefix = `${clientId}\u0000`;
    for (const watcher of this.paths.values())
      for (const key of [...watcher.subscribers.keys()])
        if (key.startsWith(prefix)) watcher.subscribers.delete(key);
  }

  private releaseUnused(): void {
    for (const [physical, watcher] of [...this.paths]) {
      if (watcher.subscribers.size > 0) continue;
      this.closeWatcher(watcher);
      this.paths.delete(physical);
    }
  }

  private closeWatcher(watcher: PathWatcher): void {
    if (watcher.debounce) clearTimeout(watcher.debounce);
    if (watcher.retry) clearTimeout(watcher.retry);
    watcher.debounce = undefined;
    watcher.retry = undefined;
    watcher.firstEventAt = undefined;
    this.closeHandle(watcher);
  }

  private closeHandle(watcher: PathWatcher): void {
    const handle = watcher.handle;
    watcher.handle = undefined;
    watcher.identity = undefined;
    try {
      handle?.close();
    } catch {
      /* Already closed by the platform. */
    }
  }

  /** Opens the system handle; failures leave the watcher waiting for a retry. */
  private install(watcher: PathWatcher): boolean {
    let identity: fs.Stats;
    let handle: fs.FSWatcher;
    try {
      // The guard supplied a canonical path. Do not follow a component that
      // became a symlink after asynchronous resolution or during a retry.
      if (fs.realpathSync.native(watcher.physical) !== watcher.physical)
        return false;
      identity = fs.statSync(watcher.physical);
      if (!identity.isDirectory()) return false;
      handle = this.watchImpl(watcher.physical, (event, filename) => {
        this.onEvent(watcher, handle, event, filename);
      });
    } catch {
      return false;
    }
    handle.on("error", () => {
      if (watcher.handle !== handle) return;
      this.fail(watcher);
    });
    watcher.handle = handle;
    watcher.identity = { dev: identity.dev, ino: identity.ino };
    return true;
  }

  private sameDirectory(watcher: PathWatcher): boolean {
    try {
      const stat = fs.statSync(watcher.physical);
      return (
        stat.isDirectory() &&
        stat.dev === watcher.identity?.dev &&
        stat.ino === watcher.identity.ino
      );
    } catch {
      return false;
    }
  }

  private onEvent(
    watcher: PathWatcher,
    handle: fs.FSWatcher,
    event: string,
    filename: string | Buffer | null,
  ): void {
    if (watcher.handle !== handle) return;
    if (
      (event === "rename" || filename === null) &&
      !this.sameDirectory(watcher)
    ) {
      this.fail(watcher);
      return;
    }
    this.schedule(watcher);
    // A change here may have recreated a watched child that lost its handle.
    for (const child of this.paths.values())
      if (
        !child.handle &&
        child !== watcher &&
        path.dirname(child.physical) === watcher.physical
      )
        this.retryNow(child);
  }

  private schedule(watcher: PathWatcher): void {
    const now = this.now();
    watcher.firstEventAt ??= now;
    if (watcher.debounce) clearTimeout(watcher.debounce);
    const wait = Math.max(
      0,
      Math.min(this.debounceMs, watcher.firstEventAt + this.maxWaitMs - now),
    );
    watcher.debounce = setTimeout(() => {
      watcher.debounce = undefined;
      watcher.firstEventAt = undefined;
      this.notify(watcher);
    }, wait);
  }

  private notify(watcher: PathWatcher): void {
    if (this.disposed) return;
    for (const subscriber of watcher.subscribers.values()) {
      try {
        this.options.send(subscriber.clientId, subscriber.bindingGeneration, {
          type: "files.changed",
          sessionId: subscriber.sessionId,
          fileGeneration: subscriber.fileGeneration,
          root: subscriber.target.root,
          dir: subscriber.target.dir,
          timestamp: this.now(),
        });
      } catch {
        /* Delivery belongs to the SSE hub. */
      }
    }
  }

  private fail(watcher: PathWatcher): void {
    this.closeHandle(watcher);
    // Contents may have changed with the directory; let clients reread now.
    this.schedule(watcher);
    watcher.attempts = 0;
    this.scheduleRetry(watcher);
  }

  private scheduleRetry(watcher: PathWatcher): void {
    if (this.disposed || watcher.retry || watcher.handle) return;
    if (watcher.attempts >= this.retryDelays.length) return; // Exhausted; a new revision or parent event re-arms.
    watcher.retry = setTimeout(() => {
      watcher.retry = undefined;
      watcher.attempts += 1;
      void this.retry(watcher);
    }, this.retryDelays[watcher.attempts]);
  }

  private retryNow(watcher: PathWatcher): void {
    if (watcher.retry) clearTimeout(watcher.retry);
    watcher.retry = undefined;
    watcher.attempts = 0;
    void this.retry(watcher);
  }

  private async retry(watcher: PathWatcher): Promise<void> {
    if (this.disposed || this.paths.get(watcher.physical) !== watcher) return;
    // A shared physical directory may have several logical paths. A missing
    // link or revoked client must not strand the other subscriptions.
    for (const subscriber of watcher.subscribers.values()) {
      const physical = await subscriber
        .resolve(subscriber.target)
        .catch(() => undefined);
      if (this.paths.get(watcher.physical) !== watcher || watcher.handle)
        return;
      if (
        watcher.subscribers.get(subscriber.key) !== subscriber ||
        physical !== watcher.physical
      )
        continue;
      if (!this.install(watcher)) break;
      watcher.attempts = 0;
      if (watcher.debounce) clearTimeout(watcher.debounce);
      watcher.debounce = undefined;
      watcher.firstEventAt = undefined;
      this.notify(watcher);
      return;
    }
    this.scheduleRetry(watcher);
  }
}

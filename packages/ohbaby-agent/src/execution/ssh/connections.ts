import type { ExecClient } from "../remote/client.js";
import { SshLoginError, type SshLoginOptions } from "./identity.js";
import { testLogin } from "./openssh.js";
import { compareVersions } from "./release.js";
import type { SshIdentity, SshTarget } from "./target.js";

const MAX_CONNECTIONS = 16;
const MAX_WAITERS = 64;
const IDLE_MS = 5 * 60_000;
// The client allows two seconds to drain. Leave time to confirm the process exit.
const CLOSE_MS = 3_000;

export type CheckAccess = (identity: SshIdentity) => void;

export interface PreparedConnection {
  readonly client: ExecClient;
  readonly identity: SshIdentity;
  /** Bundled version considered by this preparation, even if an older one runs. */
  readonly checkedVersion: string;
  readonly warnings: string[];
  /** Resolves only once the physical channel has exited. */
  readonly closed: Promise<void>;
}

export interface SshConnectionsOptions {
  prepare(
    target: SshTarget,
    signal: AbortSignal,
    checkAccess: CheckAccess,
    started: number,
  ): Promise<PreparedConnection>;
  version(): string;
}

export interface SshLease {
  readonly client: ExecClient;
  readonly identity: SshIdentity;
  readonly warnings: string[];
  /** Call after approval and again right before dispatch. */
  readonly check: () => void;
  /** Withdraws unsent work only. Never use it to stop a running command. */
  readonly revoked: AbortSignal;
  readonly retain: () => () => void;
  readonly release: () => void;
}

interface Waiter {
  readonly signal: AbortSignal;
  readonly checkAccess: CheckAccess;
  resolve(lease: SshLease): void;
  reject(error: unknown): void;
}

interface Entry {
  readonly target: SshTarget;
  readonly version: string;
  readonly controller: AbortController;
  readonly waiters: Set<Waiter>;
  /** False once it can no longer accept callers, even while old work drains. */
  available: boolean;
  identity?: SshIdentity;
  ready?: PreparedConnection;
  uses: number;
  idleSince: number;
  idleTimer?: NodeJS.Timeout;
  /** Receives this connection's slot as soon as its process exits. */
  heir?: () => void;
  /** Its process outlived the close deadline, so do not wait for it again. */
  stuck?: boolean;
}

function busy(): SshLoginError {
  return new SshLoginError(
    "admission",
    "BUSY",
    "Too many SSH connections or callers waiting for one. Try again later.",
  );
}

function cancelled(): SshLoginError {
  return new SshLoginError(
    "admission",
    "CANCELLED",
    "SSH connection request cancelled.",
  );
}

function sameIdentity(a?: SshIdentity, b?: SshIdentity): boolean {
  return a?.fingerprint === b?.fingerprint && a?.account === b?.account;
}

/**
 * One per host process. Callers share a connection, never each other's access.
 * A lost connection is replaced only by a later acquire. Nothing is replayed.
 */
export class SshConnections {
  private readonly entries = new Set<Entry>();
  private readonly shutdown = new AbortController();
  private slots = 0;
  private onDrained?: () => void;
  private closing?: Promise<void>;

  constructor(private readonly options: SshConnectionsOptions) {}

  private readonly lost = new Set<
    (target: SshTarget & { expectedIdentity: SshIdentity }) => void
  >();

  onLost(
    handler: (target: SshTarget & { expectedIdentity: SshIdentity }) => void,
  ): () => void {
    this.lost.add(handler);
    return () => {
      this.lost.delete(handler);
    };
  }

  // A read-only snapshot for the environment reminder. Never acquire a
  // connection or inspect a new executor package while composing a prompt.
  peekInfo(target: SshTarget): ExecClient["info"] | undefined {
    if (!target.expectedIdentity) return;
    for (const entry of this.entries) {
      if (
        entry.available &&
        entry.ready &&
        !entry.ready.client.revoked.aborted &&
        entry.target.host === target.host &&
        entry.target.user === target.user &&
        entry.target.port === target.port &&
        sameIdentity(entry.ready.identity, target.expectedIdentity)
      ) {
        return entry.ready.client.info;
      }
    }
    return undefined;
  }

  async testLogin(
    target: SshTarget,
    signal?: AbortSignal,
    options?: SshLoginOptions,
  ): Promise<SshIdentity> {
    const started = performance.now();
    const combined = signal
      ? AbortSignal.any([signal, this.shutdown.signal])
      : this.shutdown.signal;
    await this.reserve(combined);
    try {
      return await testLogin(target, combined, started, options);
    } finally {
      this.freeSlot();
    }
  }

  async acquire(
    target: SshTarget,
    signal: AbortSignal,
    checkAccess: CheckAccess,
  ): Promise<SshLease> {
    if (signal.aborted || this.shutdown.signal.aborted) throw cancelled();
    const version = this.options.version();
    const found = this.find(target, version);
    if (found?.ready) {
      return this.lease(found, found.ready, signal, checkAccess);
    }
    if (found && found.waiters.size >= MAX_WAITERS) throw busy();
    return new Promise<SshLease>((resolve, reject) => {
      const entry = found ?? this.create(target, version);
      const abort = (): void => {
        this.refuse(entry, waiter, cancelled());
      };
      const waiter: Waiter = {
        signal,
        checkAccess,
        resolve(lease): void {
          signal.removeEventListener("abort", abort);
          resolve(lease);
        },
        reject(error): void {
          signal.removeEventListener("abort", abort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      };
      entry.waiters.add(waiter);
      signal.addEventListener("abort", abort, { once: true });
      if (!found) void this.connect(entry);
      // Joined after the login: this caller still needs its own access check.
      else if (entry.identity) this.admit(entry, waiter, entry.identity);
    });
  }

  /** Only the host may call this. Each channel settles sent work within one deadline. */
  close(): Promise<void> {
    this.closing ??= this.closeAll();
    return this.closing;
  }

  private async closeAll(): Promise<void> {
    this.shutdown.abort();
    const clients: Promise<void>[] = [];
    for (const entry of [...this.entries]) {
      for (const waiter of [...entry.waiters])
        this.refuse(entry, waiter, cancelled());
      if (entry.ready) {
        this.stop(entry);
        clients.push(entry.ready.client.closed);
      }
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([
        ...clients,
        new Promise<void>((resolve) => {
          this.onDrained = resolve;
          if (!this.slots) resolve();
        }),
      ]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  private find(target: SshTarget, version: string): Entry | undefined {
    const expected = target.expectedIdentity;
    let preparing: Entry | undefined;
    const ready: Entry[] = [];
    for (const entry of [...this.entries]) {
      if (
        !entry.available ||
        entry.target.host !== target.host ||
        entry.target.user !== target.user ||
        entry.target.port !== target.port
      )
        continue;
      if (!entry.ready) {
        // Until it settles, a preparation speaks only for its own expectation.
        if (
          sameIdentity(entry.target.expectedIdentity, expected) &&
          compareVersions(version, entry.version) <= 0
        )
          preparing = entry;
      } else if (!expected || sameIdentity(expected, entry.ready.identity)) {
        if (this.reusable(entry, entry.ready, version)) ready.push(entry);
        else this.retire(entry);
      }
    }
    // Without an expected identity, never guess between two known machines.
    if (
      ready.length &&
      ready.every((entry) => sameIdentity(entry.identity, ready[0].identity))
    )
      return ready[0];
    return preparing;
  }

  private reusable(
    entry: Entry,
    { client, checkedVersion }: PreparedConnection,
    version: string,
  ): boolean {
    if (!entry.uses && performance.now() - entry.idleSince >= IDLE_MS)
      return false;
    try {
      client.check();
    } catch {
      return false;
    }
    return (
      compareVersions(version, checkedVersion) <= 0 ||
      compareVersions(version, client.info.executorVersion) <= 0
    );
  }

  private create(target: SshTarget, version: string): Entry {
    const entry: Entry = {
      target,
      version,
      controller: new AbortController(),
      waiters: new Set(),
      available: true,
      uses: 0,
      idleSince: 0,
    };
    this.entries.add(entry);
    return entry;
  }

  private async connect(entry: Entry): Promise<void> {
    const { signal } = entry.controller;
    const started = performance.now();
    let reserved = false;
    try {
      await this.reserve(signal);
      reserved = true;
      if (signal.aborted) throw cancelled();
      const ready = await this.options.prepare(
        entry.target,
        signal,
        (identity) => {
          this.authorize(entry, identity);
        },
        started,
      );
      entry.ready = ready;
      entry.identity = ready.identity;
      const lost = (): void => {
        const unexpected = entry.available && !this.shutdown.signal.aborted;
        this.retire(entry);
        if (unexpected)
          for (const handler of this.lost)
            handler({ ...entry.target, expectedIdentity: ready.identity });
      };
      // An unconfirmed exit must keep its slot.
      void ready.closed.then(
        () => {
          lost();
          this.entries.delete(entry);
          this.freeSlot(entry);
        },
        () => undefined,
      );
      ready.client.revoked.addEventListener("abort", lost, { once: true });
      if (ready.client.revoked.aborted) lost();
      this.deliver(entry, ready);
    } catch (error) {
      entry.available = false;
      for (const waiter of [...entry.waiters])
        this.refuse(entry, waiter, error);
      if (entry.ready) {
        this.stop(entry);
        return;
      }
      this.entries.delete(entry);
      if (reserved) this.freeSlot();
    }
  }

  private deliver(entry: Entry, ready: PreparedConnection): void {
    for (const waiter of [...entry.waiters]) {
      try {
        const lease = this.lease(
          entry,
          ready,
          waiter.signal,
          waiter.checkAccess,
        );
        entry.waiters.delete(waiter);
        waiter.resolve(lease);
      } catch (error) {
        this.refuse(entry, waiter, error);
      }
    }
    // Nobody accepted it: close instead of keeping an unauthorized connection.
    if (!entry.uses) this.stop(entry);
  }

  /** Runs on each verified login, before anything is deployed or started. */
  private authorize(entry: Entry, identity: SshIdentity): void {
    if (entry.controller.signal.aborted) throw cancelled();
    entry.identity = identity;
    for (const waiter of [...entry.waiters])
      this.admit(entry, waiter, identity);
    if (!entry.waiters.size) throw cancelled();
  }

  private admit(entry: Entry, waiter: Waiter, identity: SshIdentity): void {
    if (!entry.waiters.has(waiter)) return;
    try {
      waiter.checkAccess(identity);
    } catch (error) {
      this.refuse(entry, waiter, error);
    }
  }

  private refuse(entry: Entry, waiter: Waiter, error: unknown): void {
    if (!entry.waiters.delete(waiter)) return;
    waiter.reject(error);
    // Unlist first, so a new caller cannot join a cancelled preparation.
    if (!entry.waiters.size && !entry.ready) {
      entry.available = false;
      entry.controller.abort();
    }
  }

  private lease(
    entry: Entry,
    { client, identity, warnings }: PreparedConnection,
    signal: AbortSignal,
    checkAccess: CheckAccess,
  ): SshLease {
    let holds = 0;
    const check = (): void => {
      if (!holds) throw cancelled();
      checkAccess(identity);
      client.check();
    };
    const hold = (): (() => void) => {
      let held = true;
      holds++;
      entry.uses++;
      clearTimeout(entry.idleTimer);
      return () => {
        if (!held) return;
        held = false;
        holds--;
        this.unuse(entry);
      };
    };
    // Host code runs first: it may cancel this caller or close the manager.
    checkAccess(identity);
    if (signal.aborted) throw cancelled();
    client.check();
    const release = hold();
    return {
      client,
      identity,
      warnings: [...warnings],
      check,
      revoked: client.revoked,
      retain: (): (() => void) => {
        // Sent work may outlive the connection's availability, not its last hold.
        if (!holds) throw cancelled();
        return hold();
      },
      release,
    };
  }

  private unuse(entry: Entry): void {
    if (--entry.uses) return;
    if (!entry.available) {
      this.stop(entry);
      return;
    }
    entry.idleSince = performance.now();
    entry.idleTimer = setTimeout(() => {
      this.retire(entry);
    }, IDLE_MS);
    entry.idleTimer.unref();
  }

  /** Stop lending this connection. Existing callers keep it until their last release. */
  private retire(entry: Entry): void {
    entry.available = false;
    if (!entry.uses) this.stop(entry);
  }

  private stop(entry: Entry): void {
    entry.available = false;
    clearTimeout(entry.idleTimer);
    void entry.ready?.client.close();
  }

  /** Take a slot, or wait once for the longest idle connection to exit. */
  private async reserve(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw cancelled();
    if (this.slots < MAX_CONNECTIONS) {
      this.slots++;
      return;
    }
    const victim = [...this.entries]
      .filter((e) => e.ready && !e.uses && !e.heir && !e.stuck)
      .sort(
        (a, b) =>
          Number(a.available) - Number(b.available) ||
          a.idleSince - b.idleSince,
      )
      .at(0);
    if (!victim) throw busy();
    await new Promise<void>((resolve, reject) => {
      const settle = (error?: Error): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        victim.heir = undefined;
        if (error) reject(error);
        else resolve();
      };
      const abort = (): void => {
        settle(cancelled());
      };
      const timer = setTimeout(() => {
        victim.stuck = true;
        // Something else may have finished meanwhile.
        if (this.slots >= MAX_CONNECTIONS) {
          settle(busy());
          return;
        }
        this.slots++;
        settle();
      }, CLOSE_MS);
      signal.addEventListener("abort", abort, { once: true });
      victim.heir = settle;
      this.stop(victim);
    });
  }

  private freeSlot(entry?: Entry): void {
    if (entry?.heir) entry.heir();
    else if (!--this.slots) this.onDrained?.();
  }
}

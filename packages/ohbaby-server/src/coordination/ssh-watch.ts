import { Ssh, type VerifiedSshTarget } from "ohbaby-agent";
import type { UiSshResult } from "ohbaby-sdk";

type Update = Extract<UiSshResult, { kind: "connection" }>;
interface Device {
  state: Update["state"];
  code?: string;
  revision: number;
  listeners: Set<() => void>;
  executor: boolean;
  attempt?: AbortController;
  failures: number;
  retryAt: number;
}

function key(target: VerifiedSshTarget): string {
  return JSON.stringify([
    Ssh.targetArgs(target),
    target.expectedIdentity.fingerprint,
    target.expectedIdentity.account,
  ]);
}

// One long poll per open conversation. No connection on subscribe, no
// permanent heartbeat, and at most one recovery attempt per verified target.
export class SshWatch {
  constructor(
    private readonly hasRunningSsh?: (target: VerifiedSshTarget) => boolean,
  ) {}
  private readonly devices = new Map<string, Device>();
  private readonly unsubscribe = Ssh.connections.onLost((target) => {
    this.lost(target, true);
  });

  close(): void {
    this.unsubscribe();
    for (const d of this.devices.values()) {
      d.attempt?.abort();
      for (const done of [...d.listeners]) done();
    }
    this.devices.clear();
  }

  lost(target: VerifiedSshTarget, executor = false): void {
    const d = this.devices.get(key(target));
    if (
      !d ||
      Ssh.connections.peekInfo(target) ||
      (executor && this.hasRunningSsh?.(target))
    )
      return;
    d.executor ||= executor;
    if (d.state !== "offline") this.emit(d, "offline");
  }

  private emit(d: Device, state: Device["state"], code?: string): void {
    d.code = code;
    d.state = state;
    d.revision++;
    for (const done of [...d.listeners]) done();
  }

  async watch(
    target: VerifiedSshTarget,
    revision: number | undefined,
    signal: AbortSignal,
    retry = false,
  ): Promise<Update> {
    signal.throwIfAborted();
    const id = key(target);
    let device = this.devices.get(id);
    if (!device) {
      device = {
        state: "idle",
        revision: 0,
        executor: false,
        failures: 0,
        retryAt: 0,
        listeners: new Set(),
      };
      this.devices.set(id, device);
    }
    const d = device;
    if (retry && d.state !== "offline") {
      d.failures = 0;
      d.retryAt = 0;
      this.emit(d, "offline");
    }
    if (d.revision === revision && !retry) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          signal.removeEventListener("abort", done);
          clearTimeout(timeout);
          d.listeners.delete(done);
          if (!d.listeners.size) {
            d.attempt?.abort();
            d.attempt = undefined;
          }
          resolve();
        };
        // An SSH handshake can take longer than an ordinary watch response.
        // Keep its subscriber until recovery or actual navigation/abort.
        const timeout =
          d.state === "offline" ? undefined : setTimeout(done, 22000);
        d.listeners.add(done);
        signal.addEventListener("abort", done, { once: true });
        if (d.state === "offline" && !d.attempt) this.retry(d, target);
      });
    }
    return {
      kind: "connection",
      state: d.state,
      revision: d.revision,
      ...(d.code && { code: d.code }),
    };
  }

  private retry(d: Device, target: VerifiedSshTarget): void {
    const attempt = new AbortController();
    d.attempt = attempt;
    const { signal } = attempt;
    const run = async (): Promise<void> => {
      try {
        if (!Ssh.connections.peekInfo(target)) {
          if (d.executor) {
            const lease = await Ssh.connections.acquire(target, signal, () => {
              signal.throwIfAborted();
            });
            lease.release();
          } else {
            await Ssh.testLogin(target, signal);
          }
        }
        if (signal.aborted) return;
        d.executor = false;
        d.failures = 0;
        d.retryAt = 0;
        this.emit(d, "online");
      } catch (error) {
        if (signal.aborted) return;
        const code =
          error instanceof Ssh.SshLoginError ||
          error instanceof Ssh.PreparationError
            ? error.code
            : "";
        if (!["NETWORK", "TIMEOUT", "DISCONNECTED", "BUSY"].includes(code)) {
          this.emit(d, "unavailable", code || "FAILED");
          return;
        }
        d.retryAt = Date.now() + Math.min(30000, 1000 * 2 ** d.failures++);
        this.retry(d, target);
      }
    };
    const timer = setTimeout(
      () => {
        void run();
      },
      Math.max(0, d.retryAt - Date.now()),
    );
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
      },
      { once: true },
    );
  }
}

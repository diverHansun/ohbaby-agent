import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, resolve, posix, win32 } from "node:path";
import { Ssh, type VerifiedSshTarget } from "ohbaby-agent";
import {
  TERMINAL_ERROR_CODES,
  type TerminalCreateRequest,
  type TerminalInfo,
} from "ohbaby-sdk";
import type { TerminalPty } from "./pty.js";
import { LINUX_PS_REQUIRED, TerminalError } from "./errors.js";
import { TerminalSession, type TerminalRecord } from "./terminal-session.js";

export interface TerminalLocation {
  directory: string;
  ssh?: { target: VerifiedSshTarget; windows: boolean; label: string };
}
interface CreateOptions extends TerminalCreateRequest, TerminalLocation {}
interface ManagerOptions {
  createPty?: (
    options: CreateOptions,
  ) => Promise<{ pty: TerminalPty; shell: string }>;
  onSshLost?: (target: VerifiedSshTarget) => void;
}

const limit = 32;

function sameDevice(a?: VerifiedSshTarget, b?: VerifiedSshTarget): boolean {
  return (
    a?.host === b?.host &&
    a?.port === b?.port &&
    a?.user === b?.user &&
    a?.expectedIdentity.account === b?.expectedIdentity.account &&
    a?.expectedIdentity.fingerprint === b?.expectedIdentity.fingerprint
  );
}

function title({ ssh, directory }: TerminalLocation): string {
  if (ssh)
    return (ssh.windows ? win32 : posix).basename(directory) || directory;
  return resolve(directory) === resolve(homedir())
    ? "~"
    : basename(directory) || directory;
}

function startupError(error: unknown, remote: boolean): TerminalError {
  if (error instanceof TerminalError) return error;
  if (error instanceof Ssh.SshLoginError)
    return new TerminalError(error.code, error.message, 503);
  return new TerminalError(
    TERMINAL_ERROR_CODES.UNAVAILABLE,
    remote
      ? "Could not open the SSH terminal."
      : error instanceof Error
        ? error.message
        : String(error),
    503,
  );
}

export class TerminalManager {
  private readonly terminals = new Map<string, TerminalSession>();
  private readonly pending = new Map<
    string,
    { controller: AbortController; task: Promise<TerminalInfo> }
  >();
  // A hidden tab needs to distinguish a normal exit from a lost SSH connection.
  // Keep only the last viewport, never a PTY or scrollback, outside the live quota.
  private readonly ended = new Map<string, TerminalRecord>();
  private stopping = false;
  private stopPromise?: Promise<void>;

  constructor(private readonly options: ManagerOptions = {}) {}

  list(): TerminalInfo[] {
    return [...this.terminals.values()].map((session) => session.info);
  }
  history(): TerminalInfo[] {
    return [...this.ended.values()].map((record) => record.info);
  }
  get(id: string): TerminalSession | undefined {
    return this.terminals.get(id);
  }
  hasRunningSsh(target: VerifiedSshTarget, id?: string): boolean {
    for (const other of this.terminals.values()) {
      if (
        other.info.id !== id &&
        other.running &&
        sameDevice(other.target, target)
      )
        return true;
    }
    return false;
  }
  private sshLost(id: string, target: VerifiedSshTarget): void {
    if (!this.hasRunningSsh(target, id)) this.options.onSshLost?.(target);
  }
  record(id: string): TerminalRecord | undefined {
    return this.ended.get(id);
  }
  private remember(record: TerminalRecord): void {
    if (this.stopping) return;
    this.ended.set(record.info.id, record);
    if (this.ended.size > limit) {
      const oldest = this.ended.keys().next().value;
      if (oldest !== undefined) this.ended.delete(oldest);
    }
  }

  private draft(draftId: string): (TerminalSession | TerminalRecord)[] {
    return [...this.terminals.values(), ...this.ended.values()].filter(
      (item) => item.info.draftId === draftId,
    );
  }
  draftTarget(draftId: string): VerifiedSshTarget | undefined {
    return this.draft(draftId)[0]?.target;
  }
  assertDraft(
    draftId: string,
    target?: VerifiedSshTarget,
    allowClosed = false,
  ): void {
    const entries = this.draft(draftId);
    if (
      (!entries.length && !allowClosed) ||
      entries.some((entry) => !sameDevice(entry.target, target))
    ) {
      throw new TerminalError(
        "TERMINAL_DRAFT_CHANGED",
        "Check the draft's terminals before changing devices.",
        409,
      );
    }
  }
  adoptDraft(
    draftId: string,
    sessionId: string,
    target?: VerifiedSshTarget,
  ): void {
    const entries = this.draft(draftId);
    if (!entries.length) return;
    this.assertDraft(draftId, target);
    for (const entry of entries) {
      if (entry instanceof TerminalSession) entry.adopt(sessionId);
      else {
        const { draftId: _draftId, ...info } = entry.info;
        entry.info = { ...info, sessionId };
      }
    }
  }

  // Registration is synchronous. The first prompt can claim a starting terminal
  // without waiting for native module loading or an SSH handshake.
  async create(
    options: CreateOptions,
    background = false,
  ): Promise<TerminalInfo> {
    if (this.stopping)
      throw new TerminalError(
        TERMINAL_ERROR_CODES.STOPPING,
        "Terminal manager is stopping",
        503,
      );
    if (this.terminals.size >= limit)
      throw new TerminalError(
        TERMINAL_ERROR_CODES.LIMIT_REACHED,
        "已经开了 32 个终端，关掉不用的再试",
        409,
      );
    if (
      !Number.isInteger(options.cols) ||
      !Number.isInteger(options.rows) ||
      options.cols < 2 ||
      options.cols > 500 ||
      options.rows < 1 ||
      options.rows > 200
    ) {
      throw new TerminalError(
        TERMINAL_ERROR_CODES.INVALID_REQUEST,
        "Invalid terminal dimensions",
        400,
      );
    }
    if (options.draftId) this.assertDraft(options.draftId, options.ssh?.target);
    const id = randomUUID();
    const info: TerminalInfo = {
      id,
      ...(options.sessionId && { sessionId: options.sessionId }),
      ...(options.draft && { draftId: options.draftId ?? randomUUID() }),
      ...(options.ssh && { remoteLabel: options.ssh.label }),
      directory: options.directory,
      title: title(options),
      // The SSH launcher is known before the asynchronous handshake completes.
      shell: options.ssh ? (options.ssh.windows ? "powershell" : "ssh") : "",
      createdAt: Date.now(),
      state: "starting",
    };
    const session = new TerminalSession(
      info,
      { cols: options.cols, rows: options.rows },
      (record) => {
        this.terminals.delete(id);
        if (record) this.remember(record);
      },
      options.ssh?.target,
      (target) => {
        this.sshLost(id, target);
      },
    );
    this.terminals.set(id, session);
    const controller = new AbortController();
    const task = this.launch(
      session,
      options,
      controller.signal,
      background,
    ).finally(() => {
      this.pending.delete(id);
    });
    this.pending.set(id, { controller, task });
    if (!background) return task;
    // Creation failures are reported to attaching viewers and in list().
    void task.catch(() => undefined);
    return info;
  }

  private async launch(
    session: TerminalSession,
    options: CreateOptions,
    signal: AbortSignal,
    background: boolean,
  ): Promise<TerminalInfo> {
    try {
      if (options.ssh && !this.options.createPty) {
        const { startSshTerminal } = await import("./ssh-pty.js");
        await startSshTerminal(session, options.ssh, options, signal);
      } else {
        const create =
          this.options.createPty ??
          (await import("./pty.js")).createTerminalPty;
        const { pty, shell } = await create(options);
        session.start(pty, shell);
      }
      signal.throwIfAborted();
      return session.info;
    } catch (error) {
      const failure = startupError(error, !!options.ssh);
      await session.close(true);
      if (background && !signal.aborted) {
        const info = {
          ...session.info,
          state: "exited" as const,
          error: failure.message,
          errorCode: failure.code,
        };
        this.remember({
          info,
          target: options.ssh?.target,
          messages: [
            { type: "error", code: failure.code, message: failure.message },
          ],
        });
      }
      throw failure;
    }
  }

  async ready(id: string): Promise<void> {
    await this.pending.get(id)?.task.catch(() => undefined);
  }

  async close(id: string, force = false): Promise<void> {
    const pending = this.pending.get(id);
    if (pending) {
      pending.controller.abort();
      await this.ready(id);
      const session = this.terminals.get(id);
      if (session?.info.state === "close_failed")
        throw new TerminalError(
          TERMINAL_ERROR_CODES.CLOSE_FAILED,
          "Terminal cleanup failed",
          500,
        );
      // Completion can race cancellation between launch() and its finally.
      await session?.close(true);
      this.ended.delete(id);
      return;
    }
    if (this.ended.delete(id)) return;
    const session = this.terminals.get(id);
    if (!session)
      throw new TerminalError(
        TERMINAL_ERROR_CODES.NOT_FOUND,
        "Terminal not found",
        404,
      );
    await session.close(force);
    this.ended.delete(id);
  }

  async closeForSession(sessionId: string): Promise<void> {
    const owned = [...this.list(), ...this.history()].filter(
      (info) => info.sessionId === sessionId,
    );
    const results = await Promise.allSettled(
      owned.map((info) => this.close(info.id, true)),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  closeAdmission(): void {
    this.stopping = true;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.closeAdmission();
    this.ended.clear();
    this.stopPromise = (async (): Promise<void> => {
      const results = await Promise.allSettled(
        [...this.terminals.keys()].map((id) => this.close(id, true)),
      );
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (failures.length) {
        // The shutdown report contains the aggregate message only. Preserve
        // actionable dependency guidance without copying arbitrary PTY errors.
        const missingPs = failures.some(
          (error) =>
            error instanceof Error && error.message === LINUX_PS_REQUIRED,
        );
        throw new AggregateError(
          failures,
          missingPs ? LINUX_PS_REQUIRED : "Terminal cleanup failed",
        );
      }
    })();
    return this.stopPromise;
  }
}

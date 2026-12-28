import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  matchRecordedProcess,
  readProcessStart,
  type ProcessStart,
} from "ohbaby-agent";
import { DaemonAlreadyRunningError } from "./errors.js";
import {
  DaemonStartupError,
  inspectDaemon,
  parsePidRecord,
  readStartupRecords,
  type MatchProcess,
  type StartupRecords,
} from "./startup-records.js";
import type { DaemonPidFile, DaemonPidLock, DaemonPidRecord } from "./types.js";

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

const PID_RECOVERY_POLL_MS = 50;
const PID_RECOVERY_WAIT_MS = 2_000;

export interface FilePidFileOptions {
  /** Defaults to daemon-state.json beside the lock. */
  readonly statePath?: string;
  readonly now?: () => number;
  readonly getPid?: () => number;
  readonly matchProcess?: MatchProcess;
  readonly readStart?: (pid: number) => Promise<ProcessStart>;
}

class FilePidLock implements DaemonPidLock {
  constructor(
    readonly record: DaemonPidRecord,
    private readonly path: string,
    private readonly handle: FileHandle,
  ) {}

  async release(): Promise<void> {
    await this.handle.close();

    const current = await this.readCurrentRecord();
    if (current?.token !== this.record.token) {
      return;
    }

    try {
      await unlink(this.path);
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") {
        throw error;
      }
    }
  }

  private async readCurrentRecord(): Promise<DaemonPidRecord | undefined> {
    try {
      const record = parsePidRecord(await readFile(this.path, "utf8"));
      if (!record) throw new Error(`Invalid daemon PID lock ${this.path}`);
      return record;
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return undefined;
      throw error;
    }
  }
}

export class FilePidFile implements DaemonPidFile {
  private readonly statePath: string;

  constructor(
    private readonly path: string,
    private readonly options: FilePidFileOptions = {},
  ) {
    this.statePath =
      options.statePath ?? join(dirname(path), "daemon-state.json");
  }

  async read(): Promise<DaemonPidRecord | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return undefined;
      throw new Error(`Cannot read daemon PID lock ${this.path}`, {
        cause: error,
      });
    }
    const record = parsePidRecord(raw);
    if (!record) throw new Error(`Invalid daemon PID lock ${this.path}.`);
    return record;
  }

  async acquire(): Promise<DaemonPidLock> {
    const pid = (this.options.getPid ?? ((): number => process.pid))();
    // Query the system first: the lock must not stay empty in the meantime.
    const start = await (this.options.readStart ?? readProcessStart)(pid);
    const record: DaemonPidRecord = {
      pid,
      startedAt: (this.options.now ?? Date.now)(),
      token: randomUUID(),
      ...(start.state === "present" ? { startToken: start.startToken } : {}),
    };
    await mkdir(dirname(this.path), { mode: 0o700, recursive: true });
    try {
      return await this.createLock(record);
    } catch (error) {
      if (!isNodeError(error) || error.code !== "EEXIST") throw error;
    }

    const stale = await this.requireExited();

    // A stale observation cannot authorize deleting the path outside this gate.
    const recoveryPath = `${this.path}.recovery`;
    const recovery = await this.acquireRecoveryLock(recoveryPath, stale);

    try {
      const current = await this.requireExited();
      if (
        JSON.stringify(await this.readRecords()) !== JSON.stringify(current)
      ) {
        throw new DaemonAlreadyRunningError((await this.readRecords()).lock);
      }
      if (current.lock) {
        try {
          await unlink(this.path);
        } catch (error) {
          if (!isNodeError(error) || error.code !== "ENOENT") throw error;
        }
      }
      try {
        return await this.createLock(record);
      } catch (error) {
        if (!isNodeError(error) || error.code !== "EEXIST") throw error;
        throw new DaemonAlreadyRunningError((await this.readRecords()).lock);
      }
    } finally {
      await recovery.close().catch(() => undefined);
      await unlink(recoveryPath).catch(() => undefined);
    }
  }

  private async acquireRecoveryLock(
    path: string,
    stale: StartupRecords,
  ): Promise<FileHandle> {
    const fileName = basename(path);
    const deadline = performance.now() + PID_RECOVERY_WAIT_MS;
    for (;;) {
      try {
        return await open(path, "wx", 0o600);
      } catch (error) {
        if (!isNodeError(error) || error.code !== "EEXIST") {
          throw new DaemonStartupError(
            "record",
            `Cannot create the ohbaby startup file ${fileName}.`,
            { fileName },
          );
        }
      }
      if (JSON.stringify(await this.readRecords()) !== JSON.stringify(stale))
        stale = await this.requireExited();
      if (performance.now() >= deadline) {
        throw new DaemonStartupError(
          "record",
          `Another ohbaby startup still holds ${fileName}.`,
          { fileName },
        );
      }
      await delay(PID_RECOVERY_POLL_MS);
    }
  }

  private readRecords(): Promise<StartupRecords> {
    return readStartupRecords({
      pidPath: this.path,
      statePath: this.statePath,
    });
  }

  /** Both records count: a stale lock can hide a service that lost its own. */
  private async requireExited(): Promise<StartupRecords> {
    const found = await inspectDaemon({
      matchProcess: this.options.matchProcess ?? matchRecordedProcess,
      pidPath: this.path,
      statePath: this.statePath,
    });
    if (found.kind !== "vacant")
      throw new DaemonAlreadyRunningError(found.records.lock);
    return found.records;
  }

  private async createLock(record: DaemonPidRecord): Promise<DaemonPidLock> {
    const handle = await open(this.path, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
      return new FilePidLock(record, this.path, handle);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(this.path).catch(() => undefined);
      throw error;
    }
  }
}

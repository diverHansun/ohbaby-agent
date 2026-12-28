import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import {
  legacyShutdownReportPath,
  parseDaemonState,
  parseShutdownReport,
  readStateForStartup,
  shutdownReportPath,
} from "./startup-records.js";
import type {
  DaemonState,
  DaemonStateFile,
  DaemonShutdownReport,
} from "./types.js";

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function readShutdownCleanup(
  path: string,
  run: { readonly pid: number; readonly token: string },
): Promise<DaemonShutdownReport["cleanup"] | undefined> {
  try {
    const report = parseShutdownReport(await readFile(path, "utf8"));
    if (report?.pid === run.pid && report.pidToken === run.token)
      return report.cleanup;
  } catch {
    // An absent or unreadable report does not prove cleanup.
  }
  return undefined;
}

export async function readMatchingCleanup(
  statePath: string,
  run: { readonly pid: number; readonly token: string },
): Promise<DaemonShutdownReport["cleanup"] | undefined> {
  return (
    (await readShutdownCleanup(shutdownReportPath(statePath), run)) ??
    (await readShutdownCleanup(
      legacyShutdownReportPath(statePath, run.token),
      run,
    ))
  );
}

export class JsonDaemonStateFile implements DaemonStateFile {
  constructor(private readonly path: string) {}

  writeShutdownReport(report: DaemonShutdownReport): Promise<void> {
    return this.publish(
      shutdownReportPath(this.path),
      `${JSON.stringify(report)}\n`,
    );
  }

  readForStartup(): Promise<DaemonState | undefined> {
    return readStateForStartup(this.path);
  }

  readCleanup(run: {
    readonly pid: number;
    readonly token: string;
  }): Promise<DaemonShutdownReport["cleanup"] | undefined> {
    return readMatchingCleanup(this.path, run);
  }

  async read(): Promise<DaemonState | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
    try {
      return parseDaemonState(raw);
    } catch {
      throw new Error(`Invalid daemon state file ${this.path}.`);
    }
  }

  async write(state: DaemonState): Promise<void> {
    await mkdir(dirname(this.path), { mode: 0o700, recursive: true });
    await this.publish(this.path, `${JSON.stringify(state, null, 2)}\n`);
  }

  /** An interrupted write leaves the old file or the new one, never a part. */
  private async publish(path: string, text: string): Promise<void> {
    // Named after the state file for both, so removeStaleFiles finds leftovers.
    const tempPath = `${this.path}.${String(process.pid)}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, text, { encoding: "utf8", mode: 0o600 });
      // A Windows reader can briefly deny replacement. Retry the same
      // atomic rename, never remove the previous record to make room.
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(tempPath, path);
          return;
        } catch (error) {
          if (
            process.platform !== "win32" ||
            attempt >= 4 ||
            !isNodeError(error) ||
            !["EPERM", "EACCES", "EBUSY"].includes(error.code ?? "")
          )
            throw error;
          await delay(15 * 2 ** attempt);
        }
      }
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  async removeStaleFiles(): Promise<void> {
    const directory = dirname(this.path);
    const base = basename(this.path);
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return;
      throw error;
    }

    const errors: unknown[] = [];
    for (const name of names) {
      const legacyReport =
        name.startsWith(`${base}.shutdown-`) && name.endsWith(".json");
      const stateTemp = name.startsWith(`${base}.`) && name.endsWith(".tmp");
      if (!legacyReport && !stateTemp) continue;
      try {
        await unlink(join(directory, name));
      } catch (error) {
        if (!isNodeError(error) || error.code !== "ENOENT") errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(
        errors,
        "Unable to remove stale daemon state files",
      );
  }
}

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
import { parseDaemonState, readStateForStartup } from "./startup-records.js";
import type {
  DaemonState,
  DaemonStateFile,
  DaemonShutdownReport,
} from "./types.js";

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export function shutdownReportPath(statePath: string): string {
  return join(dirname(statePath), "daemon-shutdown.json");
}

export function legacyShutdownReportPath(
  statePath: string,
  token: string,
): string {
  return `${statePath}.shutdown-${encodeURIComponent(token)}.json`;
}

async function readShutdownCleanup(
  path: string,
  run: { readonly pid: number; readonly token: string },
): Promise<DaemonShutdownReport["cleanup"] | undefined> {
  try {
    const report = JSON.parse(
      await readFile(path, "utf8"),
    ) as Partial<DaemonShutdownReport>;
    if (
      report.pid === run.pid &&
      report.pidToken === run.token &&
      (report.cleanup?.status === "confirmed" ||
        report.cleanup?.status === "unconfirmed") &&
      Array.isArray(report.cleanup.errors) &&
      report.cleanup.errors.every((error) => typeof error === "string")
    ) {
      return report.cleanup;
    }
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

  async writeShutdownReport(report: DaemonShutdownReport): Promise<void> {
    const path = shutdownReportPath(this.path);
    await writeFile(path, `${JSON.stringify(report)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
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
    const tempPath = `${this.path}.${String(process.pid)}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(tempPath, this.path);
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

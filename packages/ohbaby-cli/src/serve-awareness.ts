import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { matchRecordedProcess, resolveOhbabyHome } from "ohbaby-agent";

const NOTICE_TIMEOUT_MS = 500;

interface DaemonPidRecord {
  readonly pid: number;
  readonly startToken?: string;
  readonly token: string;
}

interface DaemonState {
  readonly startToken?: string;
  readonly authToken: string;
  readonly desktop?: boolean;
  readonly host: string;
  readonly packageVersion: string;
  readonly pid: number;
  readonly pidToken: string;
  readonly port: number;
  readonly status: string;
}

export interface ReadServeCoexistenceNoticeOptions {
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly fetch?: typeof fetch;
  readonly homeDirectory?: string;
  readonly packageVersion: string;
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

function isPidRecord(value: unknown): value is DaemonPidRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    "pid" in value &&
    typeof value.pid === "number" &&
    "token" in value &&
    typeof value.token === "string" &&
    (!("startToken" in value) || typeof value.startToken === "string")
  );
}

function isDaemonState(value: unknown): value is DaemonState {
  return (
    typeof value === "object" &&
    value !== null &&
    "authToken" in value &&
    typeof value.authToken === "string" &&
    (!("desktop" in value) || typeof value.desktop === "boolean") &&
    "host" in value &&
    typeof value.host === "string" &&
    "packageVersion" in value &&
    typeof value.packageVersion === "string" &&
    "pid" in value &&
    typeof value.pid === "number" &&
    "pidToken" in value &&
    typeof value.pidToken === "string" &&
    "port" in value &&
    typeof value.port === "number" &&
    "status" in value &&
    typeof value.status === "string"
  );
}

export async function readServeCoexistenceNotice(
  options: ReadServeCoexistenceNoticeOptions,
  resolveHome: typeof resolveOhbabyHome,
  matchProcess: typeof matchRecordedProcess,
): Promise<string | undefined> {
  try {
    const serverDirectory = join(resolveHome(options), "server");
    const [pidValue, stateValue] = await Promise.all([
      readJson(join(serverDirectory, "daemon.pid")),
      readJson(join(serverDirectory, "daemon-state.json")),
    ]);
    if (!isPidRecord(pidValue) || !isDaemonState(stateValue)) {
      return undefined;
    }
    if (
      stateValue.status !== "running" ||
      stateValue.pid !== pidValue.pid ||
      stateValue.pidToken !== pidValue.token ||
      stateValue.startToken !== pidValue.startToken ||
      stateValue.packageVersion !== options.packageVersion
    ) {
      return undefined;
    }
    // Never offer the token to a port whose process cannot be identified.
    const signal = AbortSignal.timeout(NOTICE_TIMEOUT_MS);
    if ((await matchProcess(pidValue, { signal })) !== "same") {
      return undefined;
    }
    const url = `http://${stateValue.host}:${String(stateValue.port)}`;
    const response = await (options.fetch ?? globalThis.fetch)(
      `${url}/api/health`,
      {
        headers: { authorization: `Bearer ${stateValue.authToken}` },
        redirect: "error",
        signal,
      },
    );
    if (!response.ok) {
      return undefined;
    }
    const health: unknown = await response.json();
    if (
      typeof health !== "object" ||
      health === null ||
      !("packageVersion" in health) ||
      health.packageVersion !== options.packageVersion
    ) {
      return undefined;
    }
    if (stateValue.desktop) {
      return "The ohbaby desktop app is also running. You can use both at once, but only one can run a prompt in the same session at a time.\n";
    }
    return `ohbaby serve is also running at ${url}. This terminal remains in-process; the same session is protected by the shared run claim.\n`;
  } catch {
    return undefined;
  }
}

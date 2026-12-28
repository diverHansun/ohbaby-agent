import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import type { CliCommandRuntime, CliGlobalOptions } from "./types.js";
import { createCliHostShutdown } from "../host-shutdown.js";

interface TerminalArgs extends CliGlobalOptions {
  readonly continue?: boolean;
  readonly remoteAuthToken?: string;
  readonly remoteHost?: string;
  readonly remotePort?: number;
  readonly resume?: string;
}

function normalizeResumeSessionId(
  resume: TerminalArgs["resume"],
  runtime: CliCommandRuntime,
): string | undefined {
  if (resume === undefined) {
    return undefined;
  }
  const sessionId = resume.trim();
  if (sessionId.length === 0) {
    runtime.failUsage("--resume requires a non-empty session id");
  }
  return sessionId;
}

function normalizeRemotePort(
  remotePort: TerminalArgs["remotePort"],
  runtime: CliCommandRuntime,
): number | undefined {
  if (remotePort === undefined) {
    return undefined;
  }
  if (!Number.isInteger(remotePort) || remotePort <= 0 || remotePort > 65_535) {
    runtime.failUsage("--remote-port must be a TCP port between 1 and 65535");
  }
  return remotePort;
}

function normalizeRemoteHost(remoteHost: TerminalArgs["remoteHost"]): string {
  const host = remoteHost?.trim();
  return host && host.length > 0 ? host : "127.0.0.1";
}

export function createTerminalCommand(
  runtime: CliCommandRuntime,
): CommandModule<CliGlobalOptions, TerminalArgs> {
  return {
    builder(yargs: Argv<CliGlobalOptions>): Argv<TerminalArgs> {
      return yargs
        .option("continue", {
          describe:
            "resume the latest primary session before starting the terminal UI",
          type: "boolean",
        })
        .option("resume", {
          describe: "resume a session by id before starting the terminal UI",
          type: "string",
        })
        .option("remote-port", {
          describe: "connect the terminal UI to an explicit server port",
          type: "number",
        })
        .option("remote-host", {
          default: "127.0.0.1",
          describe: "connect the terminal UI to an explicit server host",
          type: "string",
        })
        .option("remote-auth-token", {
          describe: "bearer token for an explicit remote server",
          type: "string",
        });
    },
    command: "$0",
    describe: "start the interactive terminal UI",
    async handler(args: ArgumentsCamelCase<TerminalArgs>): Promise<void> {
      const resume = normalizeResumeSessionId(args.resume, runtime);
      const remotePort = normalizeRemotePort(args.remotePort, runtime);
      if (resume !== undefined && args.continue === true) {
        runtime.failUsage("--resume and --continue cannot be used together");
      }
      if (remotePort === undefined) {
        await runtime.showServeCoexistenceNotice?.();
        // Replace files before the core host loads modules or opens the database.
        if ((await runtime.startupUpdate?.runAutomaticUpdate()) === "exit") {
          return;
        }
      }
      const updateNotice = runtime.startupUpdate?.readNotice();
      // Before the host: loading briefly changes the environment it would inherit.
      const terminalUi = await runtime.loadTerminalUi();
      const host = await runtime.createCoreHost({
        ...(args.continue === true ? { continue: true } : {}),
        diagnosticsRole: "tui",
        ...(remotePort === undefined ? { inProcess: true } : {}),
        ...(args.mode === undefined ? {} : { mode: args.mode }),
        ...(args.permission === undefined
          ? {}
          : { permission: args.permission }),
        ...(remotePort === undefined
          ? {}
          : {
              ...(args.remoteAuthToken === undefined
                ? {}
                : { remoteAuthToken: args.remoteAuthToken }),
              remoteHost: normalizeRemoteHost(args.remoteHost),
              remotePort,
            }),
        ...(resume === undefined ? {} : { resume }),
      });
      if (remotePort === undefined) {
        // The local host has initialized the proxy; remote TUI does not own one.
        runtime.startupUpdate?.refreshInBackground();
      }
      let unmount: (() => void) | undefined;
      const shutdown = createCliHostShutdown(host, () => {
        unmount?.();
      });
      try {
        await terminalUi.prepareTerminalUi?.();
        const instance = terminalUi.renderTerminalUi({
          ...((args.mode ?? args.permission) && {
            initialPermission: {
              ...(args.mode && { mode: args.mode }),
              ...(args.permission && { level: args.permission }),
            },
          }),
          reportDurationClockAnomaly: host.reportDurationClockAnomaly,
          clearOnStart: resume === undefined && args.continue !== true,
          client: host.core,
          pendingPromptWorkspace: process.cwd(),
          initialNotices: [
            ...(runtime.takeStartupNotices?.() ?? []),
            ...(updateNotice === undefined ? [] : [updateNotice]),
          ],
          remote: remotePort !== undefined,
          subscribeEvents: (handler) => host.callbacks.subscribeEvents(handler),
          ...(host.subscribeDiagnosticsUnavailable === undefined
            ? {}
            : {
                subscribeDiagnosticsUnavailable:
                  host.subscribeDiagnosticsUnavailable,
              }),
        });
        unmount = instance.unmount;
        if (host.remoteDisconnected?.aborted) unmount?.();
        else if (unmount)
          host.remoteDisconnected?.addEventListener("abort", unmount, {
            once: true,
          });
        const exited = instance.waitUntilExit?.();
        await Promise.race([exited, shutdown.interrupted]);
        // A signal starts unmount, but Ink still needs to restore the terminal
        // and drain the final transcript before bin.ts may exit the process.
        await exited;
      } finally {
        if (unmount)
          host.remoteDisconnected?.removeEventListener("abort", unmount);
        try {
          await shutdown.dispose();
        } finally {
          runtime.onHostShutdownComplete?.();
        }
        if (host.diagnosticsUnavailable?.() === true) {
          runtime.stderr.write(
            "Diagnostics file logging became unavailable; the session continued without it.\n",
          );
        }
      }
    },
  };
}

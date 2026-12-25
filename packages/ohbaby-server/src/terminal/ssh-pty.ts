import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { Ssh } from "ohbaby-agent";
import { TerminalError } from "./errors.js";
import { spawnTerminalPty, type TerminalPty } from "./pty.js";
import type { TerminalLocation } from "./terminal-manager.js";
import type { TerminalSession } from "./terminal-session.js";

// A PTY echoes normal input. Suppress echo while consuming the one-byte grant.
// In particular Windows OpenSSH may return zero even when Set-Location failed.
export function terminalCommand(
  windows: boolean,
  directory: string,
  tag: string,
): string {
  if (windows) {
    // PowerShell also treats typographic quotes as syntax. Keep path data out
    // of the script even when a directory contains smart quotes or backticks.
    const path = Buffer.from(directory, "utf8").toString("base64");
    // ConPTY repaints console text on resize. Use temporary title events, which
    // never enter the screen buffer. Wait for each title before replacing it
    // because ConPTY can coalesce multiple changes in one render.
    const script = `
      & {
        $ErrorActionPreference='Stop'
        function Wait-Grant([char]$key) {
          $timer=[Diagnostics.Stopwatch]::StartNew()
          while (![Console]::KeyAvailable) {
            if ($timer.Elapsed.TotalSeconds -gt 8) {exit 31}
            Start-Sleep -Milliseconds 20
          }
          if ([Console]::ReadKey($true).KeyChar -ne $key) {exit 32}
        }
        $title=[Console]::Title
        [Console]::Title='${tag}USER:' + [Security.Principal.WindowsIdentity]::GetCurrent().Name
        Wait-Grant '1'
        try {
          Set-Location -LiteralPath ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${path}')))
        } catch { [Console]::Title='${tag}CWD'; exit 43 }
        [Console]::Title='${tag}READY'
        Wait-Grant '2'
        [Console]::Title=$title
      }
    `;
    return (
      "powershell.exe -NoLogo -NoProfile -NoExit -EncodedCommand " +
      Buffer.from(script, "utf16le").toString("base64")
    );
  }
  // The requested directory is an argument to bash, never part of the script.
  const script = `
    set -e
    stty -echo
    printf "${tag}USER:%s\\n" "$(id -un)"
    IFS= read -r -n 1 -t 8 grant || exit 31
    test "$grant" = 1 || exit 32
    stty echo
    unset CDPATH
    cd -- "$1" || { echo ${tag}CWD; exit 43; }
    echo ${tag}READY
    exec "\${SHELL:-/bin/sh}" -il
  `;
  return (
    "/bin/bash -c '" +
    script +
    "' ohbaby '" +
    directory.replaceAll("'", "'\\''") +
    "'"
  );
}

// Never send a login banner, SSH diagnostics or the account handshake to xterm.
// Install the normal listeners synchronously on READY, preserving a coalesced prompt.
export function awaitTerminalReady(
  pty: Pick<TerminalPty, "write" | "onExit" | "onData">,
  login: Ssh.TerminalLogin,
  tag: string,
  signal: AbortSignal,
  ready: (tail: string) => void,
  windows = false,
): Promise<void> {
  // Windows title events (OSC 0/2) terminate with BEL or ST.
  const prefix = windows ? String.raw`\x1b\][02];` + tag : tag;
  const end = windows ? String.raw`(?:\x07|\x1b\\)` : "\\r?\\n";
  const user = new RegExp(prefix + "USER:([^\\r\\n]+?)" + end);
  const started = new RegExp(prefix + "READY" + end);
  return new Promise<void>((resolve, reject) => {
    let buffer = "";
    let granted = false;
    const expired = (): void => {
      finish(
        new Ssh.SshLoginError(
          "login",
          signal.aborted ? "CANCELLED" : "TIMEOUT",
        ),
      );
    };
    const timer = setTimeout(expired, 60_000);
    signal.addEventListener("abort", expired, { once: true });
    const data = pty.onData((chunk) => {
      try {
        buffer += chunk;
        if (buffer.length > 64 * 1024)
          throw new Ssh.SshLoginError("identity", "UNVERIFIED");
        if (!granted) {
          const account = user.exec(
            windows ? buffer : stripVTControlCharacters(buffer),
          );
          if (!account) return;
          login.verify(account[1]);
          granted = true;
          buffer = "";
          pty.write("1");
          return;
        }
        if (buffer.includes(tag + "CWD"))
          throw new TerminalError(
            "SSH_TERMINAL_DIRECTORY",
            "Could not enter the remote working directory.",
            409,
          );
        const match = started.exec(buffer);
        if (!match) return;
        if (windows) pty.write("2");
        const tail = buffer.slice(match.index + match[0].length);
        ready(tail);
        finish();
      } catch (error) {
        finish(error);
      }
    });
    const exit = pty.onExit(() => {
      try {
        finish(login.failure(stripVTControlCharacters(buffer)));
      } catch (error) {
        finish(error);
      }
    });
    function finish(error?: unknown): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", expired);
      data.dispose();
      exit.dispose();
      if (error)
        reject(
          error instanceof Error
            ? error
            : new Ssh.SshLoginError("login", "FAILED"),
        );
      else resolve();
    }
    if (signal.aborted) expired();
  });
}

export async function startSshTerminal(
  session: TerminalSession,
  ssh: NonNullable<TerminalLocation["ssh"]>,
  size: { cols: number; rows: number },
  signal: AbortSignal,
): Promise<void> {
  const tag = randomBytes(8).toString("hex");
  const command = terminalCommand(ssh.windows, session.info.directory, tag);
  await Ssh.openTerminal(ssh.target, command, signal, async (login) => {
    const launch = {
      file: process.platform === "win32" ? "ssh.exe" : "ssh",
      args: login.args,
      cwd: homedir(),
      env: { ...login.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
    };
    const pty = await spawnTerminalPty(launch, size);
    session.track(pty);
    await awaitTerminalReady(
      pty,
      login,
      tag,
      signal,
      (tail) => {
        session.start(pty, session.info.shell, tail);
      },
      ssh.windows,
    );
  });
}

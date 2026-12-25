// Opt in with: pnpm exec tsx tests/diagnostics/ssh-pty.ts <trusted SSH alias>
// Requires key authentication. No agent session, profile changes or executor deployment.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { spawnTerminalPty } from "../../packages/ohbaby-server/src/terminal/pty.js";
import {
  verifyAccount,
  withHostKey,
} from "../../packages/ohbaby-agent/src/execution/ssh/identity.js";
import {
  checkedDestination,
  sshRoute,
} from "../../packages/ohbaby-agent/src/execution/ssh/openssh.js";
import { Preparation } from "../../packages/ohbaby-agent/src/execution/ssh/preparation.js";
import { shellQuote } from "../../packages/ohbaby-agent/src/execution/ssh/probe.js";
import {
  targetArgs,
  type SshIdentity,
} from "../../packages/ohbaby-agent/src/execution/ssh/target.js";
import {
  checkKey,
  trustFor,
} from "../../packages/ohbaby-agent/src/execution/ssh/trust.js";

function report(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + "\n");
}

const host = process.argv[2];
assert(host && process.argv.length === 3, "Pass exactly one trusted SSH alias");
const args = targetArgs({ host });
const tag = randomBytes(8).toString("hex");
const name = "ohbaby 终端 " + tag;
const size = { cols: 100, rows: 30 };
const resized = { cols: 119, rows: 37 };
const psQuote = (s: string): string => "'" + s.replaceAll("'", "''") + "'";

// Report identity on this PTY. Do not touch the requested path until the host
// checks the observed key and account. Consume exactly one non-echoed byte.
function startCommand(windows: boolean, dir: string): string {
  if (!windows)
    return (
      "/bin/bash -c " +
      shellQuote(`
    set -e
    stty -echo
    printf '${tag}USER:%s\\n' "$(id -un)"
    IFS= read -r -t 8 -n 1 grant || exit 31
    test "$grant" = 1 || { echo ${tag}DENIED; exit 32; }
    stty echo
    unset CDPATH
    cd -- ${shellQuote(dir)} || { echo ${tag}CWD; exit 43; }
    export HISTFILE=/dev/null
    printf '${tag}READY\\n'
    exec "$SHELL" -il
  `)
    );
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::WriteLine('${tag}USER:' + [Security.Principal.WindowsIdentity]::GetCurrent().Name)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (![Console]::KeyAvailable) {
      if ($timer.Elapsed.TotalSeconds -gt 8) {exit 31}
      Start-Sleep -Milliseconds 20
    }
    if ([Console]::ReadKey($true).KeyChar -ne '1') { [Console]::WriteLine('${tag}DENIED'); exit 32 }
    try { Set-Location -LiteralPath ${psQuote(dir)} } catch { [Console]::WriteLine('${tag}CWD'); exit 43 }
    if (Get-Module PSReadLine) { Set-PSReadLineOption -HistorySaveStyle SaveNothing }
    [Console]::WriteLine('${tag}READY')
  `;
  return (
    "powershell.exe -NoLogo -NoProfile -NoExit -EncodedCommand " +
    Buffer.from(script, "utf16le").toString("base64")
  );
}

async function probe(
  windows: boolean,
  dir: string,
  identity: SshIdentity,
  mode: "interactive" | "busy" | "missing" | "deny",
): Promise<string[]> {
  const route = [
    "-o",
    "BatchMode=yes",
    ...sshRoute("terminal", args, startCommand(windows, dir)),
  ];
  const config = execFileSync("ssh", ["-G", ...route], {
    encoding: "utf8",
    timeout: 5000,
  });
  const dest = checkedDestination(config, args);
  const trust = await trustFor(dest);
  if (trust.fingerprint) assert.equal(trust.fingerprint, identity.fingerprint);
  return withHostKey(async (observer) => {
    const start = performance.now();
    const term = await spawnTerminalPty(
      {
        file: "ssh",
        args: [...trust.args, "-o", observer.option, ...route],
        cwd: homedir(),
        env: { ...process.env, TERM: "xterm-256color" },
      },
      size,
    );
    // No viewer or automatic terminal replies during the identity check.
    let raw = "";
    let exit: number | undefined;
    term.onData((data) => {
      raw += data;
    });
    term.onExit((e) => {
      exit = e.exitCode;
    });
    const text = (): string =>
      stripVTControlCharacters(raw).replaceAll("\r", "");
    async function wait(
      label: string,
      pattern: RegExp,
    ): Promise<RegExpExecArray> {
      const deadline = performance.now() + 12000;
      do {
        const match = pattern.exec(text());
        if (match) return match;
        if (exit !== undefined) break;
        await delay(10);
      } while (performance.now() < deadline);
      throw new Error(
        label +
          " not observed (exit=" +
          String(exit) +
          ", bytes=" +
          String(raw.length) +
          ")",
      );
    }
    async function closed(): Promise<void> {
      for (let n = 0; exit === undefined && n < 250; n++) await delay(20);
      assert.notEqual(exit, undefined, "local SSH did not exit");
    }
    try {
      const account = (
        await wait("account", new RegExp(tag + "USER:([^\\n]+)\\n"))
      )[1];
      const observed = checkKey(
        observer.observation(),
        dest,
        identity.fingerprint,
      );
      assert(!text().includes(tag + "READY"));
      const verify = (expected: SshIdentity): void => {
        verifyAccount("ohbaby-ssh " + account + "\n", observed, expected);
      };
      if (mode === "deny") {
        assert.throws(() => checkKey(observed, dest, "wrong"), {
          code: "MISMATCH",
        });
        assert.throws(
          () => {
            verify({ ...identity, account: account + "-wrong" });
          },
          { code: "MISMATCH" },
        );
        term.write("0");
      } else {
        verify(identity);
        term.write("1");
      }
      if (mode === "deny" || mode === "missing") {
        // Windows OpenSSH can report zero for a nonzero remote PTY exit.
        // Require a positive indication of the error, not just a missing prompt.
        const reason = mode === "deny" ? "DENIED" : "CWD";
        await wait(reason, new RegExp(tag + reason));
        await closed();
        if (!windows) assert.equal(exit, mode === "deny" ? 32 : 43);
        assert(!text().includes(tag + "READY"));
        report({ rejected: reason, exit });
        return [];
      }
      await wait("ready", new RegExp(tag + "READY"));
      const readyMs = Math.round(performance.now() - start);
      assert(
        new RegExp(tag + "USER:[^\\n]+\\n\\s*" + tag + "READY").test(text()),
        "grant leaked into terminal",
      );
      // Split markers so local echo cannot satisfy any assertion.
      term.write(
        windows
          ? "Write-Output ('OH_'+'FIRST:'+$PID+':'+(Get-Location).Path)\r"
          : "printf 'OH_%s:%s:%s\\n' FIRST $$ \"$PWD\"\r",
      );
      const first = await wait("first input", /OH_FIRST:(\d+):([^\n]+)\n/);
      assert.equal(first[2], dir);
      const pid = first[1];
      const checkSize = async ({ cols, rows }: typeof size): Promise<void> => {
        term.write(
          windows
            ? "Write-Output ('OH_'+'SIZE:'+[Console]::WindowHeight+' '+[Console]::WindowWidth)\r"
            : "printf 'OH_%s:%s\\n' SIZE \"$(stty size)\"\r",
        );
        await wait(
          "dimensions",
          new RegExp("OH_SIZE:" + String(rows) + " " + String(cols) + "\\b"),
        );
      };
      await checkSize(size);
      term.resize(resized.cols, resized.rows);
      await checkSize(resized);
      term.write(
        windows
          ? "Write-Output ('OH_'+'BUSY'); Start-Sleep 30; Write-Output ('OH_'+'DONE')\r"
          : "printf 'OH_%s\\n' BUSY; sleep 30; printf 'OH_%s\\n' DONE\r",
      );
      await wait("foreground", /OH_BUSY/);
      await delay(150);
      const children = await term.inspectChildren();
      report({
        mode,
        readyMs,
        localChildrenDuringRemoteSleep: children.length,
      });
      if (mode === "busy") return [pid];
      // Close a second PTY during its own foreground command, then prove that
      // the first one still receives input and owns its original shell.
      const [other] = await probe(windows, dir, identity, "busy");
      assert.notEqual(pid, other);
      term.write("\x03");
      await delay(120);
      term.write(
        windows
          ? "Write-Output ('OH_'+'BACK:'+$PID)\r"
          : "printf 'OH_%s:%s\\n' BACK $$\r",
      );
      await wait(
        "same shell after Ctrl+C",
        new RegExp("OH_BACK:" + pid + "\\b"),
      );
      assert(!text().includes("OH_DONE"));
      report({
        independent: true,
        initial: size,
        resized,
        firstInput: true,
        unicodeCwd: true,
        ctrlC: true,
      });
      return [pid, other];
    } finally {
      await term.terminate();
      await closed();
    }
  });
}

// Give cleanup its own deadline. The PTY tests can outlive the login budget.
async function setup(): Promise<{
  identity: SshIdentity;
  win: boolean;
  dir: string;
}> {
  const prep = new Preparation(
    { host },
    new AbortController().signal,
    () => undefined,
  );
  try {
    const identity = await prep.login();
    const win = prep.windows;
    report({ platform: win ? "Windows" : "POSIX", trustedLogin: true });
    const dir = (
      await prep.run(
        win
          ? `$p=Join-Path ([IO.Path]::GetTempPath()) '${name}'; New-Item -ItemType Directory -Path $p -ErrorAction Stop | Out-Null; [Console]::WriteLine($p)`
          : `p=/tmp/${shellQuote(name)}; mkdir -m 700 -- "$p"; printf '%s\\n' "$p"`,
      )
    ).trimEnd();
    assert(dir.endsWith(name));
    return { identity, win, dir };
  } finally {
    await prep.finish(false);
  }
}

const { identity, win, dir } = await setup();
let pids: string[] = [];
try {
  pids = await probe(win, dir, identity, "interactive");
  await probe(win, dir + (win ? "\\missing" : "/missing"), identity, "missing");
  await probe(win, dir, identity, "deny");
} finally {
  const cleanup = new Preparation(
    { host, expectedIdentity: identity },
    new AbortController().signal,
    () => undefined,
  );
  try {
    await cleanup.login();
    assert.equal(cleanup.windows, win);
    await cleanup.run(
      win
        ? `[IO.Directory]::Delete(${psQuote(dir)})`
        : `rmdir -- ${shellQuote(dir)}`,
    );
    // Check only these two shells. Never signal remote processes by name.
    if (pids.length) {
      const status = await cleanup.run(
        win
          ? `if (Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue) {exit 51} else {[Console]::WriteLine('gone')}`
          : `for pid in ${pids.join(" ")}; do if kill -0 "$pid" 2>/dev/null; then exit 51; fi; done; echo gone`,
      );
      assert.equal(status.trim(), "gone");
      report("Both remote shells exited after their local PTYs closed");
    }
  } finally {
    await cleanup.finish(false);
  }
}

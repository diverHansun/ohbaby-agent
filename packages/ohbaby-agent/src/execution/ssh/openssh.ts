import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { killTree, manageWithWindowsJob } from "../../shell/process.js";
import {
  SshLoginError,
  verifyAccount,
  withHostKey,
  type HostKeyObserver,
  type SshLoginOptions,
} from "./identity.js";
import { credentialId } from "./credentials.js";
import { askpass, supportsSshPassword, type Password } from "./password.js";
import {
  destination,
  checkKey,
  promptKey,
  trustFor,
  type Destination,
} from "./trust.js";
import { PassThrough } from "node:stream";
import type { ExecChannel } from "../remote/client.js";
import { gatedCommand, unixProbe, windowsProbe } from "./probe.js";
import { targetArgs, type SshIdentity, type SshTarget } from "./target.js";

const options = [
  "StrictHostKeyChecking=yes",
  "NoHostAuthenticationForLocalhost=no",
  "UpdateHostKeys=no",
  "VerifyHostKeyDNS=no",
  "FingerprintHash=sha256",
  "ControlMaster=no",
  "ControlPath=none",
  "ForwardAgent=no",
  "ClearAllForwardings=yes",
  "RemoteCommand=none",
  "PermitLocalCommand=no",
  "ForkAfterAuthentication=no",
  "StdinNull=no",
  "SessionType=default",
].flatMap((setting) => ["-o", setting]);

// The two transports use the same trust and forwarding policy. Interactive
// shells need their own PTY and must not interpret local SSH escapes.
export function sshRoute(
  mode: "pipe" | "terminal",
  args: string[],
  command: string,
): string[] {
  const flags =
    mode === "pipe"
      ? ["-T"]
      : [
          "-tt",
          "-e",
          "none",
          "-o",
          "ServerAliveInterval=15",
          "-o",
          "ServerAliveCountMax=3",
        ];
  return [...flags, "-a", "-x", ...options, ...args, command];
}

export function checkedDestination(
  config: string,
  args: string[],
): Destination {
  if (
    !/^hostname \S+/im.test(config) ||
    /^knownhostscommand\b(?![ \t]+none[ \t]*\r?$)/im.test(config)
  )
    throw new SshLoginError(
      "identity",
      "UNVERIFIED",
      "Cannot verify SSH identity without overriding KnownHostsCommand.",
    );

  return destination(config, args);
}

const loginMs = 60_000;
const maxLogins = 16;
let active = 0;

interface Attempt {
  readonly deadline: number;
  readonly signal?: AbortSignal;
  readonly expected?: SshIdentity;
  readonly auth?: SshLoginOptions;
  readonly terminal?: boolean;
  priorKey?: string;
  windows?: boolean;
}

interface Login {
  readonly observer: HostKeyObserver;
  readonly dest: Destination;
  readonly password?: Password;
  readonly fingerprint?: string;
}

function loginFailure(text: string, login: Login): SshLoginError {
  const { observer, dest, password, fingerprint } = login;
  if (/^Host key verification failed\.?\s*$/m.test(text)) {
    if (
      /REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY|^Offending /m.test(
        text,
      )
    )
      return new SshLoginError("identity", "MISMATCH");
    // OpenSSH must have classified this host as new, not just unverifiable.
    if (
      /^No \S+ host key is known for .+ and you have requested strict checking\.\s*$/m.test(
        text,
      )
    ) {
      const key = checkKey(observer.observation(), dest, fingerprint);
      return new SshLoginError(
        "identity",
        "UNKNOWN_HOST",
        undefined,
        promptKey(dest, key, true),
      );
    }
    return new SshLoginError("identity", "UNVERIFIED");
  }
  const denied = /^(.+): Permission denied \(([^)]+)\)\.\s*$/m.exec(text);
  if (
    supportsSshPassword() &&
    dest.direct &&
    denied?.[1] === `${dest.user}@${dest.host}` &&
    denied[2].split(",").includes("password")
  ) {
    const key = checkKey(observer.observation(), dest, fingerprint);
    if (password && !password.used())
      return new SshLoginError("login", "FAILED");
    return new SshLoginError(
      "login",
      password ? "PASSWORD_REJECTED" : "PASSWORD_REQUIRED",
      undefined,
      promptKey(dest, key, false),
      dest.user,
    );
  }
  // Only classify explicit transport failures. Authentication can also exit 255.
  if (
    /^ssh: Could not resolve hostname \S+: .+$/im.test(text) ||
    /^ssh: connect to host .+ port \d+: (?:Connection (?:refused|timed out)|Operation timed out|No route to host|Network is unreachable|Host is down)\s*$/im.test(
      text,
    )
  )
    return new SshLoginError("login", "NETWORK");
  return new SshLoginError("login", "FAILED");
}

export interface VerifiedChannel extends ExecChannel {
  readonly exited: Promise<number | null>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

// Attach readers before granting access. SSH can already produce bytes
// while the temporary observer files are being removed.
function takeChannel(child: ChildProcessWithoutNullStreams): VerifiedChannel {
  const readable = new PassThrough();
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", resolve),
  );
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async (): Promise<void> => {
      if (!child.stdout.readableEnded) readable.destroy();
      child.stdin.destroy();
      // EOF can arrive before the SSH exit status. Preserve a confirmed
      // preflight refusal without waiting indefinitely for a broken channel.
      if (
        child.stdout.readableEnded &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          exited,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 200);
          }),
        ]);
        clearTimeout(timer);
      }
      child.stdout.destroy();
      child.stderr.destroy();
      await killTree(child);
    })());
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      void close().then(resolve, resolve);
    }),
  );
  child.stdout.on("error", () => readable.destroy());
  child.stdout.pipe(readable);
  child.stdin.write("1");
  return { readable, writable: child.stdin, exited, closed, close };
}

interface Result {
  readonly channel?: VerifiedChannel;
  readonly code: number | null;
  readonly text: string;
  readonly identity?: SshIdentity;
}

function checkDeadline(attempt: Attempt, stage: "login" | "identity"): void {
  if (attempt.signal?.aborted) throw new SshLoginError(stage, "CANCELLED");
  if (performance.now() >= attempt.deadline)
    throw new SshLoginError(stage, "TIMEOUT");
}

// Both configuration lookup and the short login own their child until close.
// No terminal or inherited multiplexed sessions.
async function runSsh(
  args: string[],
  attempt: Attempt,
  login?: Login,
  grant?: (identity: SshIdentity) => void,
): Promise<Result> {
  const observer = login?.observer;
  checkDeadline(attempt, "login");
  // Guard physical processes as well as pool slots. A failed kill cannot
  // admit a replacement until the operating system confirms the old exit.
  if (!attempt.terminal && active >= maxLogins)
    throw new SshLoginError("admission", "BUSY");
  const child = spawn("ssh", args, {
    env: login?.password?.env,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: "pipe",
  });
  // Terminal probes are counted by the terminal manager, not the executor pool.
  if (!attempt.terminal) {
    active++;
    child.once("close", () => {
      active--;
    });
  }
  manageWithWindowsJob(child);

  let stage: "login" | "identity" = "login";
  let output = Buffer.alloc(0);
  let diagnostic = Buffer.alloc(0);
  let channel: VerifiedChannel | undefined;
  let identity: SshIdentity | undefined;
  let timer: NodeJS.Timeout | undefined;
  let cancel: (() => void) | undefined;
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const expire = (): void => {
        reject(new SshLoginError(stage, "TIMEOUT"));
      };
      timer = setTimeout(expire, attempt.deadline - performance.now());
      cancel = (): void => {
        reject(new SshLoginError(stage, "CANCELLED"));
      };
      attempt.signal?.addEventListener("abort", cancel, { once: true });
      const onError = (): void => {
        reject(new SshLoginError(stage, "FAILED"));
      };
      child.once("error", onError);
      child.stdin.on("error", onError);
      child.stdout.on("error", onError);
      child.stderr.on("error", onError);
      // Keep only a bounded tail for classification. Never expose raw diagnostics.
      child.stderr.on("data", (chunk: Buffer) => {
        diagnostic = Buffer.concat([diagnostic, chunk]).subarray(-64 * 1024);
      });
      child.once("close", resolve);
      const onData = (chunk: Buffer): void => {
        if (output.length + chunk.length > (observer ? 4096 : 256 * 1024)) {
          child.stdout.pause();
          reject(new SshLoginError("identity", "UNVERIFIED"));
          return;
        }
        output = Buffer.concat([output, chunk]);
        if (!observer || identity) return;
        stage = "identity";
        const end = output.indexOf(10);
        if (end < 0) return;
        try {
          if (end + 1 !== output.length)
            throw new SshLoginError("identity", "UNVERIFIED");
          const key = checkKey(
            observer.observation(),
            login.dest,
            login.fingerprint,
          );
          if (login.password && !login.password.used())
            throw new SshLoginError("login", "FAILED");
          identity = verifyAccount(output.toString(), key, attempt.expected);
          checkDeadline(attempt, stage);
          if (grant) {
            grant(identity);
            checkDeadline(attempt, stage);
            child.stdout.off("data", onData);
            channel = takeChannel(child);
            resolve(null);
            return;
          }
          child.stdin.end("1");
          clearTimeout(timer);
          timer = setTimeout(
            expire,
            Math.min(2000, attempt.deadline - performance.now()),
          );
        } catch (error) {
          child.stdout.pause();
          reject(
            error instanceof Error
              ? error
              : new SshLoginError("identity", "UNVERIFIED"),
          );
        }
      };
      child.stdout.on("data", onData);
    });
    if (channel) return { code, text: "", identity, channel };
    checkDeadline(attempt, stage);
    if (login && code === 255)
      throw identity
        ? new SshLoginError("login", "FAILED")
        : loginFailure(diagnostic.toString(), login);
    return { code, text: output.toString(), identity };
  } catch (error) {
    // The server key can already be known when authentication or a later step fails.
    const expected = login?.fingerprint;
    if (expected && observer && !attempt.signal?.aborted) {
      const key = observer.observation()?.fingerprint;
      if (key && key !== expected)
        throw new SshLoginError("identity", "MISMATCH");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (cancel) attempt.signal?.removeEventListener("abort", cancel);
    if (!channel) {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      // Also close the Windows Job on a normal exit.
      await killTree(child);
    }
  }
}

// Use exactly the same host-key observer and askpass policy for both paths.
// The PTY owner supplies the launcher; this module never retains a user shell.
async function withLogin<T>(
  args: string[],
  command: string,
  attempt: Attempt,
  run: (argv: string[], login: Login) => Promise<T>,
): Promise<T> {
  const route = sshRoute(attempt.terminal ? "terminal" : "pipe", args, command);
  const config = await runSsh(["-G", "-o", "BatchMode=yes", ...route], attempt);
  if (config.code !== 0)
    throw new SshLoginError(
      "login",
      "FAILED",
      "Check your OpenSSH version and SSH client configuration.",
    );
  const dest = checkedDestination(config.text, args);
  const expected = attempt.expected?.fingerprint ?? attempt.priorKey;
  if (
    expected &&
    attempt.auth?.trust &&
    attempt.auth.trust.fingerprint !== expected
  )
    throw new SshLoginError("identity", "MISMATCH");
  const trust = await trustFor(dest, attempt.auth?.trust, attempt.signal);
  if (expected && trust.fingerprint && expected !== trust.fingerprint)
    throw new SshLoginError("identity", "MISMATCH");
  const fingerprint = expected ?? trust.fingerprint;
  return withHostKey(async (observer) => {
    const password = await askpass(
      dest,
      credentialId(args),
      observer,
      fingerprint,
      attempt.expected,
      attempt.auth?.password,
    );
    try {
      checkDeadline(attempt, "login");
      return await run(
        [
          ...(password?.args ?? ["-o", "BatchMode=yes"]),
          ...trust.args,
          "-o",
          observer.option,
          ...route,
        ],
        {
          observer,
          dest,
          password,
          fingerprint: password?.fingerprint ?? fingerprint,
        },
      );
    } catch (error) {
      if (
        error instanceof SshLoginError &&
        (error.code === "PASSWORD_REJECTED" || error.code === "MISMATCH")
      )
        await password?.discard();
      throw error;
    } finally {
      password?.close();
    }
  });
}

export interface TerminalLogin {
  args: string[];
  env: NodeJS.ProcessEnv;
  verify(account: string): void;
  failure(diagnostic: string): SshLoginError;
}

export async function openTerminal(
  target: SshTarget & { expectedIdentity: SshIdentity },
  command: string,
  signal: AbortSignal,
  launch: (login: TerminalLogin) => Promise<void>,
): Promise<void> {
  const attempt: Attempt = {
    expected: target.expectedIdentity,
    signal,
    terminal: true,
    deadline: performance.now() + loginMs,
  };
  await withLogin(targetArgs(target), command, attempt, (args, login) =>
    launch({
      args,
      env: login.password?.env ?? process.env,
      verify(account) {
        checkDeadline(attempt, "identity");
        const key = checkKey(
          login.observer.observation(),
          login.dest,
          login.fingerprint,
        );
        if (login.password && !login.password.used())
          throw new SshLoginError("login", "FAILED");
        verifyAccount("ohbaby-ssh " + account + "\n", key, attempt.expected);
      },
      failure(diagnostic) {
        const seen = login.observer.observation();
        if (seen && seen.fingerprint !== target.expectedIdentity.fingerprint)
          return new SshLoginError("identity", "MISMATCH");
        return loginFailure(diagnostic, login);
      },
    }),
  );
}

async function connect(
  args: string[],
  command: string,
  attempt: Attempt,
  grant?: (identity: SshIdentity) => void,
): Promise<Result> {
  return withLogin(args, command, attempt, async (argv, login) => {
    const { observer, dest, password, fingerprint } = login;
    const result = await runSsh(argv, attempt, login, grant);
    if (result.code === 31 && result.identity)
      throw new SshLoginError("identity", "TIMEOUT");
    if (grant) {
      if (!result.channel) throw new SshLoginError("identity", "UNVERIFIED");
      return result;
    }
    // cmd.exe and PowerShell cannot launch /bin/bash. Only try their fixed
    // probe on a clean command-not-found exit, never after an identity reply.
    if (
      command === unixProbe &&
      !result.text &&
      (result.code === 1 || result.code === 127)
    ) {
      const key = checkKey(observer.observation(), dest, fingerprint);
      attempt.priorKey = key.fingerprint;
      attempt.windows = true;
      return connect(args, windowsProbe, attempt);
    }
    if (
      !result.identity ||
      !/^ohbaby-ssh [^\r\n]+\r?\nok\r?\n$/.test(result.text) ||
      result.code !== 0
    )
      throw new SshLoginError("identity", "UNVERIFIED");
    if (
      password &&
      !(await password.remember(
        result.identity,
        attempt.auth?.rememberPassword === true,
        attempt.auth?.deferPassword,
      ))
    )
      attempt.auth?.onPasswordSaveFailed?.();
    return result;
  });
}

export async function testLogin(
  target: SshTarget,
  signal?: AbortSignal,
  started = performance.now(),
  auth?: SshLoginOptions,
): Promise<SshIdentity> {
  const args = targetArgs(target);
  const attempt: Attempt = {
    auth,
    signal,
    expected: target.expectedIdentity,
    deadline: started + loginMs,
  };
  checkDeadline(attempt, "login");
  try {
    const { identity } = await connect(args, unixProbe, attempt);
    if (!identity) throw new SshLoginError("identity", "UNVERIFIED");
    checkDeadline(attempt, "identity");
    return identity;
  } catch (error) {
    if (error instanceof SshLoginError) throw error;
    throw new SshLoginError("login", "FAILED");
  }
}

/** The manager already holds an admission slot during preparation. */
export async function identify(
  target: SshTarget,
  signal: AbortSignal,
): Promise<{ identity: SshIdentity; windows: boolean }> {
  const attempt: Attempt = {
    signal,
    expected: target.expectedIdentity,
    deadline: performance.now() + loginMs,
  };
  const { identity } = await connect(targetArgs(target), unixProbe, attempt);
  if (!identity) throw new SshLoginError("identity", "UNVERIFIED");
  return { identity, windows: attempt.windows === true };
}

export async function openVerified(
  target: SshTarget & { expectedIdentity: SshIdentity },
  windows: boolean,
  script: string,
  signal: AbortSignal,
  grant: (identity: SshIdentity) => void,
): Promise<VerifiedChannel> {
  const { channel } = await connect(
    targetArgs(target),
    gatedCommand(windows, script),
    {
      signal,
      expected: target.expectedIdentity,
      deadline: performance.now() + loginMs,
    },
    grant,
  );
  if (!channel) throw new SshLoginError("identity", "UNVERIFIED");
  return channel;
}

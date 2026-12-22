import { spawn, type ChildProcess } from "node:child_process";
import { killTree, manageWithWindowsJob } from "../../shell/process.js";
import {
  SshLoginError,
  verifyAccount,
  withHostKey,
  type HostKeyObserver,
} from "./identity.js";
import { unixProbe, windowsProbe } from "./probe.js";
import { targetArgs, type SshIdentity, type SshTarget } from "./target.js";

const options = [
  "BatchMode=yes",
  "StrictHostKeyChecking=yes",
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

const loginMs = 60_000;
const maxLogins = 8;
let active = 0;

interface Attempt {
  readonly deadline: number;
  readonly signal?: AbortSignal;
  readonly expected?: SshIdentity;
  priorKey?: string;
  child?: ChildProcess;
}

interface Result {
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
// No shell, SSH password prompts, or inherited multiplexed sessions.
async function runSsh(
  args: string[],
  attempt: Attempt,
  observer?: HostKeyObserver,
): Promise<Result> {
  checkDeadline(attempt, "login");
  const child = spawn("ssh", args, {
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: "pipe",
  });
  attempt.child = child;
  manageWithWindowsJob(child);

  let stage: "login" | "identity" = "login";
  let output = Buffer.alloc(0);
  let diagnostic = Buffer.alloc(0);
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
      child.stdout.on("data", (chunk: Buffer) => {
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
          identity = verifyAccount(
            output.toString(),
            observer,
            attempt.expected,
          );
          if (attempt.priorKey && identity.fingerprint !== attempt.priorKey)
            throw new SshLoginError("identity", "MISMATCH");
          checkDeadline(attempt, stage);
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
      });
    });
    checkDeadline(attempt, stage);
    if (observer && code === 255) {
      if (/^Host key verification failed\.?\s*$/m.test(diagnostic.toString()))
        throw new SshLoginError(
          "identity",
          "UNVERIFIED",
          "Verify the fingerprint and establish SSH trust on the agent host first.",
        );
      throw new SshLoginError("login", "FAILED");
    }
    return { code, text: output.toString(), identity };
  } catch (error) {
    // The server key can already be known when authentication or a later step fails.
    const expected = attempt.expected?.fingerprint ?? attempt.priorKey;
    if (expected && observer && !attempt.signal?.aborted) {
      const key = observer.fingerprint();
      if (key && key !== expected)
        throw new SshLoginError("identity", "MISMATCH");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (cancel) attempt.signal?.removeEventListener("abort", cancel);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    // Also close the Windows Job on a normal exit.
    await killTree(child);
  }
}

async function probe(
  args: string[],
  command: string,
  attempt: Attempt,
): Promise<SshIdentity> {
  const route = ["-T", "-a", "-x", ...options, ...args, command];
  const config = await runSsh(["-G", ...route], attempt);
  if (config.code !== 0)
    throw new SshLoginError(
      "login",
      "FAILED",
      "Check your OpenSSH version and SSH client configuration.",
    );
  if (
    !/^hostname \S+/im.test(config.text) ||
    /^knownhostscommand\b(?![ \t]+none[ \t]*\r?$)/im.test(config.text)
  )
    throw new SshLoginError(
      "identity",
      "UNVERIFIED",
      "Cannot verify SSH identity without overriding KnownHostsCommand.",
    );

  return withHostKey(async (observer) => {
    const result = await runSsh(
      ["-o", observer.option, ...route],
      attempt,
      observer,
    );
    if (result.code === 31 && result.identity)
      throw new SshLoginError("identity", "TIMEOUT");
    // cmd.exe and PowerShell cannot launch /bin/bash. Only try their fixed
    // probe on a clean command-not-found exit, never after an identity reply.
    if (
      command === unixProbe &&
      !result.text &&
      (result.code === 1 || result.code === 127)
    ) {
      const key = observer.fingerprint();
      if (!key) throw new SshLoginError("identity", "UNVERIFIED");
      if (attempt.expected && key !== attempt.expected.fingerprint)
        throw new SshLoginError("identity", "MISMATCH");
      attempt.priorKey = key;
      return probe(args, windowsProbe, attempt);
    }
    if (
      !result.identity ||
      !/^ohbaby-ssh [^\r\n]+\r?\nok\r?\n$/.test(result.text) ||
      result.code !== 0
    )
      throw new SshLoginError("identity", "UNVERIFIED");
    return result.identity;
  });
}

export async function testLogin(
  target: SshTarget,
  signal?: AbortSignal,
): Promise<SshIdentity> {
  const args = targetArgs(target);
  const attempt: Attempt = {
    signal,
    expected: target.expectedIdentity,
    deadline: performance.now() + loginMs,
  };
  checkDeadline(attempt, "login");
  if (active >= maxLogins) throw new SshLoginError("admission", "BUSY");
  active++;
  try {
    const identity = await probe(args, unixProbe, attempt);
    checkDeadline(attempt, "identity");
    return identity;
  } catch (error) {
    if (error instanceof SshLoginError) throw error;
    throw new SshLoginError("login", "FAILED");
  } finally {
    const child = attempt.child;
    // A failed termination must not let an extra SSH process take this slot.
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.once("exit", () => {
        active--;
      });
    } else active--;
  }
}

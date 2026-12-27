import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SshIdentity } from "./target.js";

const messages = {
  BUSY: "Too many SSH login attempts. Try again later.",
  NETWORK: "Could not reach the SSH device.",
  CANCELLED: "SSH login cancelled.",
  TIMEOUT: "SSH login timed out.",
  FAILED:
    "SSH login failed. Verify the host fingerprint and trust record, SSH configuration and credentials on the agent host.",
  UNVERIFIED: "Could not verify the SSH host and account.",
  MISMATCH: "The SSH host or account differs from the expected identity.",
  UNKNOWN_HOST: "Check this SSH host key before connecting.",
  SSH_FORGET_FAILED: "Could not clear the saved SSH password.",
  PASSWORD_REQUIRED: "Enter the remote SSH account password.",
  PASSWORD_REJECTED: "The SSH account password was rejected.",
};

export interface SshHostKey {
  readonly host: string;
  readonly port: number;
  readonly keyType: string;
  readonly fingerprint: string;
}

export interface SshLoginOptions {
  readonly password?: string;
  readonly rememberPassword?: boolean;
  readonly onPasswordSaveFailed?: () => void;
  /** Original in-process observation, never a key supplied by a client. */
  readonly trust?: SshHostKey;
}

export class SshLoginError extends Error {
  readonly login?: { host: string; account: string };
  get publicMessage(): string {
    return messages[this.code];
  }
  constructor(
    readonly stage: "login" | "identity" | "admission",
    readonly code: keyof typeof messages,
    message: string = messages[code],
    readonly hostKey?: SshHostKey,
    account?: string,
  ) {
    super(message);
    this.name = "SshLoginError";
    if (hostKey && account) this.login = { host: hostKey.host, account };
  }
}

// OpenSSH runs the command several times. Its stdout must stay empty: this
// observer reports the host key, it never supplies a trusted key to ssh.
const observer = `
if (process.argv[2] === "HOSTNAME") {
  const fs = require("node:fs");
  const path = require("node:path");
  fs.appendFileSync(path.join(__dirname, "key"), JSON.stringify(process.argv.slice(3)) + "\\n");
}
`;

export interface ObservedKey extends SshHostKey {
  readonly publicKey: string;
  readonly name: string;
  readonly user: string;
}

export function keyFingerprint(publicKey: string): string {
  return (
    "SHA256:" +
    createHash("sha256")
      .update(Buffer.from(publicKey, "base64"))
      .digest("base64")
      .replace(/=+$/, "")
  );
}

export interface HostKeyObserver {
  readonly option: string;
  readonly dir: string;
  observation(): ObservedKey | undefined;
}

export async function withHostKey<T>(
  run: (observer: HostKeyObserver) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "ohbaby-login-"));
  try {
    const file = join(dir, "observe.cjs");
    await writeFile(file, observer);
    const quote = (value: string): string =>
      JSON.stringify(value.replaceAll("%", "%%"));
    return await run({
      option: `KnownHostsCommand=${quote(process.execPath)} ${quote(file)} %I %f %t %K %H %h %p %r`,
      dir,
      observation(): ObservedKey | undefined {
        // The callback has exited before OpenSSH can start our remote command.
        try {
          const text = readFileSync(join(dir, "key"), "utf8");
          const keys = new Set(text.trimEnd().split("\n"));
          const [key] = keys;
          if (keys.size !== 1) return undefined;
          const [fingerprint, keyType, publicKey, name, host, port, user] =
            JSON.parse(key) as string[];
          if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) return undefined;
          return {
            fingerprint,
            keyType,
            publicKey,
            name,
            host,
            port: Number(port),
            user,
          };
        } catch {
          return undefined;
        }
      },
    });
  } finally {
    // A busy temporary file must not replace a confirmed identity mismatch.
    await rm(dir, { force: true, recursive: true, maxRetries: 2 }).catch(
      () => undefined,
    );
  }
}

export function verifyAccount(
  line: string,
  { fingerprint }: ObservedKey,
  expected?: SshIdentity,
): SshIdentity {
  const account = /^ohbaby-ssh ([^\p{Cc}\uFFFD]+)\r?\n$/u.exec(line)?.[1];
  if (!account?.trim()) throw new SshLoginError("identity", "UNVERIFIED");
  if (
    expected &&
    (expected.fingerprint !== fingerprint || expected.account !== account)
  )
    throw new SshLoginError("identity", "MISMATCH");
  return { account, fingerprint };
}

import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SshIdentity } from "./target.js";

const messages = {
  BUSY: "Too many SSH login attempts. Try again later.",
  CANCELLED: "SSH login cancelled.",
  TIMEOUT: "SSH login timed out.",
  FAILED:
    "SSH login failed. Verify the host fingerprint and trust record, SSH configuration and credentials on the agent host.",
  UNVERIFIED: "Could not verify the SSH host and account.",
  MISMATCH: "The SSH host or account differs from the expected identity.",
};

export class SshLoginError extends Error {
  constructor(
    readonly stage: "login" | "identity" | "admission",
    readonly code: keyof typeof messages,
    message: string = messages[code],
  ) {
    super(message);
    this.name = "SshLoginError";
  }
}

// OpenSSH runs the command several times. Its stdout must stay empty: this
// observer reports the host key, it never supplies a trusted key to ssh.
const observer = `
if (process.argv[2] === "HOSTNAME") {
  const fs = require("node:fs");
  const path = require("node:path");
  fs.appendFileSync(path.join(__dirname, "key"), process.argv[3] + "\\n");
}
`;

export interface HostKeyObserver {
  readonly option: string;
  fingerprint(): string | undefined;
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
      option: `KnownHostsCommand=${quote(process.execPath)} ${quote(file)} %I %f`,
      fingerprint(): string | undefined {
        // The callback has exited before OpenSSH can start our remote command.
        let text: string;
        try {
          text = readFileSync(join(dir, "key"), "utf8");
        } catch {
          return undefined;
        }
        const keys = new Set(text.trimEnd().split("\n"));
        const [key] = keys;
        if (keys.size !== 1 || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(key))
          return undefined;
        return key;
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
  key: HostKeyObserver,
  expected?: SshIdentity,
): SshIdentity {
  const account = /^ohbaby-ssh ([^\p{Cc}\uFFFD]+)\r?\n$/u.exec(line)?.[1];
  if (!account?.trim()) throw new SshLoginError("identity", "UNVERIFIED");
  const fingerprint = key.fingerprint();
  if (!fingerprint) throw new SshLoginError("identity", "UNVERIFIED");
  if (
    expected &&
    (expected.fingerprint !== fingerprint || expected.account !== account)
  )
    throw new SshLoginError("identity", "MISMATCH");
  return { account, fingerprint };
}

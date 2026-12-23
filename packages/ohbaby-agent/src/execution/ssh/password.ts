import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { SshLoginError, type HostKeyObserver } from "./identity.js";
import { shellQuote } from "./probe.js";
import type { SshIdentity } from "./target.js";
import { checkKey, type Destination } from "./trust.js";

// The helper is a POSIX executable. Windows OpenSSH needs a verified native helper.
export function supportsSshPassword(): boolean {
  return process.platform === "darwin" || process.platform === "linux";
}

interface Credential {
  readonly route: string;
  readonly identity: SshIdentity;
  readonly password: string;
}
// The host process owns verified credentials independently of idle SSH channels.
const passwords = new Map<string, Credential>();

export interface Password {
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly fingerprint?: string;
  used(): boolean;
  remember(identity: SshIdentity): void;
  discard(): void;
  close(): void;
}

// The socket is inside the observer's private temporary directory. The helper
// has neither a password nor the ability to grant trust to an unknown host.
const helper = `
const socket = require("node:net").connect(require("node:path").join(__dirname,"prompt"));
socket.on("error", () => process.exit(1));
socket.on("connect", () => socket.write(process.env.OHBABY_ASKPASS_ID + " " + process.argv[2] + "\\n"));
socket.pipe(process.stdout);
`;

export async function askpass(
  dest: Destination,
  entry: string,
  observer: HostKeyObserver,
  fingerprint?: string,
  expected?: SshIdentity,
  input?: string,
): Promise<Password | undefined> {
  let saved = passwords.get(entry);
  if (
    saved &&
    (saved.route !== dest.route ||
      !dest.direct ||
      (fingerprint && saved.identity.fingerprint !== fingerprint) ||
      (expected && saved.identity.account !== expected.account))
  ) {
    passwords.delete(entry);
    saved = undefined;
  }
  const value = input ?? saved?.password;
  if (!value) return;
  if (
    !dest.direct ||
    !supportsSshPassword() ||
    /[\r\n\0]/.test(value) ||
    Buffer.byteLength(value) > 1023
  )
    throw new SshLoginError(
      "login",
      "FAILED",
      "This login requires a direct SSH connection and a supported password helper.",
    );

  const bound = input ? fingerprint : saved?.identity.fingerprint;
  const file = join(observer.dir, "askpass");
  const script = join(observer.dir, "askpass.cjs");
  await writeFile(script, helper);
  await writeFile(
    file,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
    { mode: 0o700 },
  );
  const sockets = new Set<Socket>();
  const id = randomUUID();
  let used = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.once("data", (data: Buffer) => {
      try {
        if (
          used ||
          data.toString().trimEnd() !==
            `${id} ${dest.user}@${dest.promptHost}'s password:`
        ) {
          socket.destroy();
          return;
        }
        checkKey(observer.observation(), dest, bound);
        used = true;
        socket.end(value + "\n");
      } catch {
        socket.destroy();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(join(observer.dir, "prompt"), resolve);
  });
  return {
    fingerprint: bound,
    args: [
      "BatchMode=no",
      "PreferredAuthentications=password",
      "NumberOfPasswordPrompts=1",
      "PubkeyAuthentication=no",
      "KbdInteractiveAuthentication=no",
    ].flatMap((o) => ["-o", o]),
    env: {
      ...process.env,
      SSH_ASKPASS: file,
      SSH_ASKPASS_REQUIRE: "force",
      OHBABY_ASKPASS_ID: id,
    },
    used: () => used,
    remember(identity): void {
      if (!used) throw new SshLoginError("login", "FAILED");
      if (!input && saved && identity.account !== saved.identity.account)
        throw new SshLoginError("identity", "MISMATCH");
      if (input)
        passwords.set(entry, { route: dest.route, identity, password: value });
    },
    discard(): void {
      // A bad test password must not evict another session's working credential.
      if (passwords.get(entry) === saved && value === saved?.password)
        passwords.delete(entry);
    },
    close(): void {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

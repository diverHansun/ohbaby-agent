import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import {
  loadCredential,
  saveCredential,
  rejectCredential,
} from "./credentials.js";
import {
  SshLoginError,
  type SshLoginOptions,
  type HostKeyObserver,
} from "./identity.js";
import { shellQuote } from "./probe.js";
import type { SshIdentity } from "./target.js";
import { checkKey, type Destination } from "./trust.js";

export function supportsSshPassword(): boolean {
  return ["darwin", "linux", "win32"].includes(process.platform);
}

export interface Password {
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly fingerprint?: string;
  used(): boolean;
  remember(
    identity: SshIdentity,
    persist: boolean,
    defer?: SshLoginOptions["deferPassword"],
  ): Promise<boolean>;
  discard(): Promise<void>;
  close(): void;
}

// The socket is inside the observer's private temporary directory. The helper
// has neither a password nor the ability to grant trust to an unknown host.
const helper = `
const socket = require("node:net").connect(process.env.OHBABY_ASKPASS_PIPE);
socket.on("error", () => process.exit(1));
socket.on("connect", () => socket.write(process.env.OHBABY_ASKPASS_ID + " " + process.argv[2] + "\\n"));
socket.pipe(process.stdout);
`;

// Windows OpenSSH starts an executable with the prompt as its sole argument.
// Use the same Node executable as the host-key observer. Node resolves argv[1]
// as a path; intercept it before loading main and only accept the exact prompt.
// The observer (with its own arguments) must continue normally.
const windowsPrompt = `
const path = require("node:path");
if (process.argv[1] !== path.join(__dirname, "observe.cjs")) {
  const prompt = process.env.OHBABY_ASKPASS_PROMPT;
  if (process.argv.length !== 2 || process.argv[1].trimEnd() !== path.resolve(prompt)) process.exit(1);
  delete process.env.NODE_OPTIONS;
  const child = require("node:child_process").spawnSync(process.execPath,
    [path.join(__dirname, "askpass.cjs"), prompt],
    {stdio: ["ignore", "inherit", "ignore"], windowsHide: true, timeout: 10000});
  process.exit(child.status ?? 1);
}
`;

export async function askpass(
  dest: Destination,
  entry: string,
  observer: HostKeyObserver,
  fingerprint?: string,
  expected?: SshIdentity,
  input?: string,
): Promise<Password | undefined> {
  let saved = input || !dest.direct ? undefined : await loadCredential(entry);
  if (
    saved &&
    (saved.route !== dest.route ||
      !dest.direct ||
      (fingerprint && saved.identity.fingerprint !== fingerprint) ||
      (expected && saved.identity.account !== expected.account))
  ) {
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
  const windows = process.platform === "win32";
  const file = windows ? process.execPath : join(observer.dir, "askpass");
  const script = join(observer.dir, "askpass.cjs");
  const id = randomUUID();
  const pipe = windows
    ? "\\\\.\\pipe\\ohbaby-" + randomUUID()
    : join(observer.dir, "prompt");
  await writeFile(script, helper);
  const preload = join(observer.dir, "prompt.cjs");
  if (windows) {
    await writeFile(preload, windowsPrompt);
  } else {
    await writeFile(
      file,
      `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
      { mode: 0o700 },
    );
  }
  const sockets = new Set<Socket>();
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
    server.listen(pipe, resolve);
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
      OHBABY_ASKPASS_PIPE: pipe,
      ...(windows && {
        NODE_OPTIONS:
          "--require " + JSON.stringify(preload.replaceAll("\\", "/")),
        OHBABY_ASKPASS_PROMPT: `${dest.user}@${dest.promptHost}'s password:`,
      }),
    },
    used: () => used,
    async remember(identity, persist, defer): Promise<boolean> {
      if (!used) throw new SshLoginError("login", "FAILED");
      if (saved && identity.account !== saved.identity.account)
        throw new SshLoginError("identity", "MISMATCH");
      if (!input) return true;
      const credential = { route: dest.route, identity, password: value };
      const save = (): Promise<boolean> =>
        saveCredential(entry, credential, persist);
      if (!defer) return save();
      defer(save);
      return true;
    },
    async discard(): Promise<void> {
      // A failed explicit test must not evict another working password.
      if (used && saved) await rejectCredential(entry, saved);
    },
    close(): void {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

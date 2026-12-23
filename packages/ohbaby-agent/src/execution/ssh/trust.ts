import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { resolveOhbabyHome } from "../../paths/ohbaby-home.js";
import {
  keyFingerprint,
  SshLoginError,
  type ObservedKey,
  type SshHostKey,
} from "./identity.js";

// Only the object issued to the host for this operation can authorize a write.
// A password prompt pins a previously trusted key, without granting new trust.
const observations = new WeakMap<
  SshHostKey,
  { route: string; key: ObservedKey; unknown: boolean }
>();

export interface Destination {
  readonly host: string;
  readonly promptHost: string;
  readonly port: number;
  readonly user: string;
  readonly name: string;
  readonly route: string;
  readonly direct: boolean;
  readonly paths: string[];
}

export function destination(config: string, args: string[]): Destination {
  const fields = new Map<string, string>();
  for (const line of config.split(/\r?\n/)) {
    const i = line.indexOf(" ");
    if (i > 0) fields.set(line.slice(0, i), line.slice(i + 1));
  }
  const host = fields.get("hostname") ?? "";
  const port = Number(fields.get("port"));
  const user = fields.get("user") ?? "";
  const name =
    fields.get("hostkeyalias") ??
    (port === 22 ? host : `[${host}]:${String(port)}`);
  const direct = !["proxycommand", "proxyjump"].some(
    (k) => (fields.get(k) ?? "none") !== "none",
  );
  // Even strict checking can update the user's known_hosts with an IP.
  if (fields.get("checkhostip") === "yes")
    throw new SshLoginError(
      "identity",
      "UNVERIFIED",
      "CheckHostIP can write to your SSH files. Use a compatible SSH profile.",
    );
  const paths = ["userknownhostsfile", "globalknownhostsfile"].flatMap(
    (k) =>
      fields
        .get(k)
        ?.split(/\s+(?=\/|[A-Za-z]:[\\/]|~\/)/)
        .filter((p) => p && p !== "none") ?? [],
  );
  const route = JSON.stringify([
    resolveOhbabyHome(),
    args,
    host,
    port,
    user,
    name,
  ]);
  return {
    host,
    port,
    user,
    name,
    route,
    direct,
    paths,
    promptHost: fields.get("hostkeyalias") ?? host,
  };
}

export function checkKey(
  key: ObservedKey | undefined,
  dest: Destination,
  fingerprint?: string,
): ObservedKey {
  if (
    !key?.host ||
    !key.user ||
    !Number.isInteger(key.port) ||
    !/^[\p{L}\p{N}_.+:[\]%-]+$/u.test(key.name) ||
    !/^[A-Za-z0-9@._+-]+$/.test(key.keyType) ||
    !/^[A-Za-z0-9+/]+=*$/.test(key.publicKey)
  )
    throw new SshLoginError("identity", "UNVERIFIED");
  if (
    key.host !== dest.host ||
    key.user !== dest.user ||
    key.port !== dest.port ||
    key.name !== dest.name ||
    (fingerprint && key.fingerprint !== fingerprint)
  )
    throw new SshLoginError("identity", "MISMATCH");
  return key;
}

export function promptKey(
  dest: Destination,
  key: ObservedKey,
  unknown: boolean,
): SshHostKey {
  if (
    unknown &&
    (key.keyType.includes("-cert-") ||
      keyFingerprint(key.publicKey) !== key.fingerprint)
  )
    throw new SshLoginError("identity", "UNVERIFIED");
  const { host, port, keyType, fingerprint } = key;
  const prompt = Object.freeze({ host, port, keyType, fingerprint });
  observations.set(prompt, { route: dest.route, key, unknown });
  return prompt;
}

// If a system/user trust entry appeared meanwhile, let OpenSSH evaluate it
// alone (including revoked keys). A private pin must never mask a conflict.
const lookup = promisify(execFile);
async function knownElsewhere(
  dest: Destination,
  signal?: AbortSignal,
): Promise<boolean> {
  for (const file of dest.paths) {
    try {
      await stat(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    try {
      await lookup("ssh-keygen", ["-F", dest.name, "-f", file], {
        signal,
        timeout: 2000,
        windowsHide: true,
      });
      return true;
    } catch (e) {
      if (
        (e as { code?: number }).code !== 1 ||
        (e as { stderr?: string }).stderr
      )
        throw new SshLoginError("identity", "UNVERIFIED");
    }
  }
  return false;
}

export interface Trust {
  readonly fingerprint?: string;
  readonly args: string[];
}

export async function trustFor(
  dest: Destination,
  accepted?: SshHostKey,
  signal?: AbortSignal,
): Promise<Trust> {
  const prior = accepted && observations.get(accepted);
  if (accepted && prior?.route !== dest.route)
    throw new SshLoginError("identity", "MISMATCH");
  // Exclusive creation per destination also covers concurrent TUI and serve.
  const directory = join(resolveOhbabyHome(), "ssh");
  const id = createHash("sha256")
    .update(JSON.stringify([dest.name, dest.port]))
    .digest("hex");
  const file = join(directory, id + ".known_hosts");
  if (prior?.unknown) {
    const { name, keyType, publicKey } = prior.key;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await knownElsewhere(dest, signal))) {
      try {
        if (signal?.aborted) throw new SshLoginError("login", "CANCELLED");
        await writeFile(file, `${name} ${keyType} ${publicKey}\n`, {
          flag: "wx",
          mode: 0o600,
        });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
  }
  let line: string;
  try {
    line = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { fingerprint: accepted?.fingerprint, args: [] };
    throw new SshLoginError("identity", "UNVERIFIED");
  }
  const [name, keyType, publicKey, extra] = line.trim().split(/\s+/);
  if (!publicKey || !keyType || extra || name !== dest.name)
    throw new SshLoginError("identity", "UNVERIFIED");
  const fingerprint = keyFingerprint(publicKey);
  if (accepted && accepted.fingerprint !== fingerprint)
    throw new SshLoginError("identity", "MISMATCH");
  if (await knownElsewhere(dest, signal)) return { fingerprint, args: [] };
  return {
    fingerprint,
    args: [
      "-o",
      "UserKnownHostsFile=" + JSON.stringify(file.replaceAll("%", "%%")),
    ],
  };
}

import { readFile } from "node:fs/promises";
import { isIPv6 } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SshIdentity {
  readonly fingerprint: string;
  readonly account: string;
}

export interface SshTarget {
  readonly host: string;
  readonly user?: string;
  readonly port?: number;
  readonly expectedIdentity?: SshIdentity;
}

function isHost(value: string): boolean {
  return (
    typeof value === "string" &&
    (/^(?!-)[\p{L}\p{N}\p{M}_.+-]+$/u.test(value) || isIPv6(value))
  );
}

// Discovery is passive. Leave Include, Match and all option evaluation to OpenSSH at login.
export async function listTargets(
  configPath = join(homedir(), ".ssh", "config"),
): Promise<string[]> {
  let config: string;
  try {
    config = await readFile(configPath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return [];
    throw error;
  }

  const aliases = new Set<string>();
  for (const line of config.split("\n")) {
    const hosts = /^\s*Host(?:\s*=\s*|\s+)(.*)$/i.exec(line.trimEnd())?.[1];
    if (!hosts) continue;
    for (const word of hosts.match(/(?:"[^"]*"|'[^']*'|\S+)(?=\s|$)/g) ?? []) {
      if (word.startsWith("#")) break;
      const alias = word.replace(/^(["'])(.*)\1$/, "$2");
      if (isHost(alias)) aliases.add(alias);
    }
  }
  return [...aliases];
}

export function targetArgs({ host, user, port }: SshTarget): string[] {
  if (!isHost(host)) throw new TypeError("Invalid SSH host");
  const args: string[] = [];
  if (user !== undefined) {
    if (
      typeof user !== "string" ||
      user.trim() !== user ||
      !/^(?!-)(?:[\p{L}\p{N}_.-]+\\)?[\p{L}\p{N}\p{M}_.+@ -]+$/u.test(user)
    ) {
      throw new TypeError("Invalid SSH user");
    }
    args.push("-l", user);
  }
  if (port !== undefined) {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new TypeError("Invalid SSH port");
    args.push("-p", String(port));
  }
  return [...args, "--", host];
}

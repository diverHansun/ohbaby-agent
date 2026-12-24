import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { UiSshConnection, UiSshRequest, UiSshTarget } from "ohbaby-sdk";
import { coordinateModelConfig } from "../config/llm/config-coordination.js";
import { writeFileAtomically } from "../config/secrets/atomic-file.js";
import {
  credentialId,
  forgetCredential,
} from "../execution/ssh/credentials.js";
import { SshRequestError } from "./ssh-requests.js";
import { resolveOhbabyHome } from "../paths/ohbaby-home.js";
import {
  listTargets,
  targetArgs,
  type SshTarget,
} from "../execution/ssh/index.js";

const name = z.string().min(1).max(512);
const port = z.number().int().min(1).max(65535).optional();
const manual = z.object({ host: name, user: name.optional(), port }).strict();
export function parseSshTarget(input: UiSshTarget): SshTarget {
  const raw = input.host.trim();
  const at = raw.lastIndexOf("@");
  if (at >= 0 && input.user !== undefined)
    throw new SshRequestError(
      "INVALID_SSH_REQUEST",
      "Specify the SSH account only once",
    );
  const target = manual.parse({
    host: raw.slice(at + 1),
    user: at < 0 ? input.user : raw.slice(0, at),
    port: input.port,
  });
  targetArgs(target);
  return target;
}
export function displayTarget({ host, user, port }: SshTarget): UiSshTarget {
  return {
    host: user ? user + "@" + host : host,
    ...(port !== undefined ? { port } : {}),
  };
}
function connection(
  target: SshTarget,
  source: UiSshConnection["source"],
): UiSshConnection {
  const id = Buffer.from(JSON.stringify(targetArgs(target))).toString(
    "base64url",
  );
  const { host, user, port } = target;
  return { host, user, port, id, source, label: displayTarget(target).host };
}

export async function sshConnections(
  change: Extract<
    UiSshRequest,
    { action: "list" | "save" | "delete" | "forgetPassword" }
  >,
  home = resolveOhbabyHome(),
  aliases = listTargets,
): Promise<UiSshConnection[]> {
  const file = join(home, "ssh-connections.json");
  return coordinateModelConfig(file, async () => {
    const config = (await aliases()).map((host) =>
      connection({ host }, "config"),
    );
    const content = await readFile(file, "utf8").catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return "[]";
      throw error;
    });
    const saved = manual.array().parse(JSON.parse(content));
    const manualRows = new Map(
      saved.map((row) => [connection(row, "manual").id, row]),
    );
    const result = new Map(config.map((row) => [row.id, row]));
    const clear = async (row: SshTarget): Promise<void> => {
      try {
        await forgetCredential(credentialId(targetArgs(row), home), home);
      } catch {
        throw new SshRequestError(
          "SSH_FORGET_FAILED",
          "Could not clear the saved SSH password. Unlock the system credential store and try again.",
        );
      }
    };
    if (change.action === "forgetPassword") {
      const row = result.get(change.id) ?? manualRows.get(change.id);
      if (!row)
        throw new SshRequestError(
          "INVALID_SSH_REQUEST",
          "Unknown SSH connection",
        );
      await clear(row);
    } else if (change.action !== "list") {
      const next =
        change.action === "save" ? parseSshTarget(change) : undefined;
      const id = next && connection(next, "manual").id;
      if (change.id !== undefined) {
        const old = manualRows.get(change.id);
        if (!old) throw new Error("Unknown manual SSH connection");
        if (change.id !== id) await clear(old);
        manualRows.delete(change.id);
      }
      if (next && id && !result.has(id)) manualRows.set(id, next);
      await writeFileAtomically(
        file,
        JSON.stringify([...manualRows.values()], null, 2) + "\n",
      );
    }
    for (const [id, row] of manualRows)
      if (!result.has(id)) result.set(id, connection(row, "manual"));
    return [...result.values()];
  });
}

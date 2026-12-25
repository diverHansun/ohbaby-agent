import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { UiSshConnection, UiSshRequest, UiSshTarget } from "ohbaby-sdk";
import { coordinateModelConfig } from "../config/llm/config-coordination.js";
import { writeFileAtomically } from "../config/secrets/atomic-file.js";
import {
  credentialId,
  forgetCredential,
  hasSavedCredential,
} from "../execution/ssh/credentials.js";
import { SshRequestError } from "./ssh-requests.js";
import { resolveOhbabyHome } from "../paths/ohbaby-home.js";
import { targetArgs, type SshTarget } from "../execution/ssh/index.js";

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
  try {
    const target = manual.parse({
      host: raw.slice(at + 1),
      user: at < 0 ? input.user : raw.slice(0, at),
      port: input.port,
    });
    targetArgs(target);
    return target;
  } catch {
    throw new SshRequestError(
      "INVALID_SSH_REQUEST",
      "Check the host and port.",
    );
  }
}
export function displayTarget({ host, user, port }: SshTarget): UiSshTarget {
  return {
    host: user ? user + "@" + host : host,
    ...(port !== undefined ? { port } : {}),
  };
}

const savedConnection = manual.extend({ hidden: z.boolean().optional() });
type SavedConnection = z.infer<typeof savedConnection>;

function connectionId(target: SshTarget): string {
  return Buffer.from(JSON.stringify(targetArgs(target))).toString("base64url");
}

async function connection(
  row: SavedConnection,
  home: string,
): Promise<UiSshConnection> {
  return {
    ...row,
    id: connectionId(row),
    label: displayTarget(row).host,
    hasSavedPassword: await hasSavedCredential(
      credentialId(targetArgs(row), home),
      home,
    ),
  };
}

export async function sshConnections(
  change: Extract<
    UiSshRequest,
    { action: "list" | "save" | "setHidden" | "delete" | "forgetPassword" }
  >,
  home = resolveOhbabyHome(),
): Promise<UiSshConnection[]> {
  const file = join(home, "ssh-connections.json");
  return coordinateModelConfig(file, async () => {
    const content = await readFile(file, "utf8").catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return "[]";
      throw error;
    });
    const rows = savedConnection.array().parse(JSON.parse(content));
    if (change.action !== "list") {
      const index = rows.findIndex((row) => connectionId(row) === change.id);
      const old = rows[index];
      if (change.id !== undefined && index < 0)
        throw new SshRequestError(
          "INVALID_SSH_REQUEST",
          "Unknown SSH connection",
        );

      if (change.action === "forgetPassword") {
        try {
          await forgetCredential(credentialId(targetArgs(old), home), home);
        } catch {
          throw new SshRequestError(
            "SSH_FORGET_FAILED",
            "Could not clear the saved SSH password. Unlock the system credential store and try again.",
          );
        }
      } else {
        if (change.action === "save") {
          const next = parseSshTarget(change);
          const id = connectionId(next);
          if (rows.some((row, i) => i !== index && connectionId(row) === id))
            throw new SshRequestError(
              "SSH_CONNECTION_EXISTS",
              "This SSH connection has already been added.",
            );
          if (index >= 0)
            rows[index] = { ...next, ...(old.hidden && { hidden: true }) };
          else rows.push(next);
        } else if (change.action === "setHidden") {
          if (change.hidden) old.hidden = true;
          else delete old.hidden;
        } else {
          rows.splice(index, 1);
        }
        await writeFileAtomically(file, JSON.stringify(rows, null, 2) + "\n");
      }
    }
    return Promise.all(rows.map((row) => connection(row, home)));
  });
}

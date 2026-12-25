import { createHash } from "node:crypto";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { KeyLockManager } from "../../services/storage/lock-manager.js";
import { resolveOhbabyHome } from "../../paths/ohbaby-home.js";
import { SshLoginError } from "./identity.js";

// The key must be computable offline, including for an alias without a user.
// The resolved endpoint, account and host key are checked separately at use.
export function credentialId(
  args: string[],
  home = resolveOhbabyHome(),
): string {
  return createHash("sha256")
    .update(JSON.stringify([home, args]))
    .digest("hex");
}

const credential = z.object({
  route: z.string(),
  identity: z.object({ account: z.string(), fingerprint: z.string() }),
  password: z.string().min(1),
});
export type Credential = z.infer<typeof credential>;

// A missing native module or a locked keyring must not break key-based SSH.
async function entry(
  id: string,
): Promise<import("@napi-rs/keyring").AsyncEntry> {
  const { AsyncEntry } = await import("@napi-rs/keyring");
  return new AsyncEntry("ohbaby.ssh", id, {
    linux: { store: "secret-service" },
  });
}

// An empty marker keeps key-only connections independent of the keyring:
// even a lookup can prompt to unlock it. Never write a secret to this path.
function marker(id: string, home = resolveOhbabyHome()): string {
  return join(home, "ssh", id + ".remembered");
}

async function marked(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// A best-effort hint for Edit. Never open the keyring or block the device list.
export function hasSavedCredential(id: string, home: string): Promise<boolean> {
  return marked(marker(id, home)).catch(() => false);
}

// Only temporary passwords are cached. Saved credentials must reflect
// explicit removal in another ohbaby process on the next connection.
// Serialize changes from concurrent dialogs before touching the marker and store.
const changes = new KeyLockManager();
const temporary = new Map<string, Credential | null>();

export async function loadCredential(
  id: string,
): Promise<Credential | undefined> {
  if (temporary.has(id)) return temporary.get(id) ?? undefined;
  try {
    if (!(await marked(marker(id)))) return undefined;
    const value = await (await entry(id)).getPassword();
    return value ? credential.parse(JSON.parse(value)) : undefined;
  } catch {
    return undefined;
  }
}

export async function saveCredential(
  id: string,
  value: Credential,
  persist: boolean,
): Promise<boolean> {
  return changes.exclusive(id, async () => {
    if (persist) {
      try {
        const file = marker(id);
        const exists = await marked(file);
        if (!exists) {
          await mkdir(join(resolveOhbabyHome(), "ssh"), {
            recursive: true,
            mode: 0o700,
          });
          await writeFile(file, "", { flag: "wx", mode: 0o600 });
        }
        try {
          await (await entry(id)).setPassword(JSON.stringify(value));
        } catch (error) {
          if (!exists) await rm(file, { force: true });
          throw error;
        }
        temporary.delete(id);
        return true;
      } catch {
        // Never include native error text or the secret in a UI response.
      }
    } else {
      // An explicit password with Remember unchecked replaces any earlier save.
      try {
        await clear(id, resolveOhbabyHome());
      } catch {
        throw new SshLoginError("login", "SSH_FORGET_FAILED");
      }
    }
    temporary.set(id, value);
    return !persist;
  });
}

export async function forgetCredential(
  id: string,
  home = resolveOhbabyHome(),
): Promise<void> {
  return changes.exclusive(id, () => clear(id, home));
}

async function clear(id: string, home: string): Promise<void> {
  // Do not reuse a rejected password even if the store is currently locked.
  temporary.set(id, null);
  const file = marker(id, home);
  if (await marked(file)) {
    await (await entry(id)).deleteCredential();
    await rm(file, { force: true });
  }
  temporary.delete(id);
}

export async function rejectCredential(
  id: string,
  saved: Credential,
): Promise<void> {
  await changes.exclusive(id, async () => {
    const current = await loadCredential(id);
    if (current?.password !== saved.password || current.route !== saved.route)
      return;
    if (temporary.has(id)) temporary.set(id, null);
    else await clear(id, resolveOhbabyHome()).catch(() => undefined);
  });
}

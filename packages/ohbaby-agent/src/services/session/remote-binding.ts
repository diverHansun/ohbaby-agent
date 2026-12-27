import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { z } from "zod";
import type { UiRemoteWorkspace } from "ohbaby-sdk";
import {
  targetArgs,
  type SshIdentity,
  type SshTarget,
} from "../../execution/ssh/target.js";
import { pathKey } from "../../utils/path-canonicalize.js";
import type { Session } from "./types.js";

export type VerifiedSshTarget = SshTarget & {
  readonly expectedIdentity: SshIdentity;
};
export interface RemoteDirectory {
  readonly path: string;
  readonly key: string;
}
export interface RemoteSessionWorkspace {
  readonly target: VerifiedSshTarget;
  readonly directories: readonly (RemoteDirectory & { readonly id: string })[];
  readonly nextId: number;
  readonly disconnected: boolean;
  readonly accessVersion: number;
}

export function invalidBinding(): never {
  throw Object.assign(
    new Error("Invalid or stale SSH workspace. Refresh the session."),
    {
      code: "WORKSPACE_MOVE_STALE",
    },
  );
}

const text = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"));
const workspaceSchema = z
  .object({
    target: z
      .object({
        host: text,
        user: text.optional(),
        port: z.number().optional(),
        expectedIdentity: z
          .object({ account: text, fingerprint: text })
          .strict(),
      })
      .strict(),
    directories: z.array(
      z
        .object({
          id: z.string().regex(/^w[1-9]\d*$/u),
          path: text,
          key: text,
        })
        .strict(),
    ),
    nextId: z.number().int().positive().safe(),
    disconnected: z.boolean(),
    accessVersion: z.number().int().nonnegative().safe(),
  })
  .strict();

/** The comparison key comes from the target, never from the host's path rules. */
export function validateBinding(input: unknown): RemoteSessionWorkspace {
  const parsed = workspaceSchema.safeParse(input);
  if (!parsed.success) invalidBinding();
  const workspace = parsed.data;
  targetArgs(workspace.target);
  // Keep an omitted port/user identical before and after JSON persistence.
  if (workspace.target.user === undefined) delete workspace.target.user;
  if (workspace.target.port === undefined) delete workspace.target.port;
  const keys = new Set<string>();
  const ids = new Set<string>();
  for (const { id, path, key } of workspace.directories) {
    const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(path);
    const rules = {
      platform: windows ? ("win32" as const) : ("posix" as const),
      home: "",
      caseSensitive: true,
    };
    const normalized = pathKey(path, rules);
    if (
      !(windows ? win32 : posix).isAbsolute(path) ||
      normalized !== path ||
      (key !== normalized && key !== normalized.toLowerCase()) ||
      Number(id.slice(1)) >= workspace.nextId ||
      ids.has(id) ||
      keys.has(key)
    )
      invalidBinding();
    keys.add(key);
    ids.add(id);
  }
  return workspace;
}

/** Only list projections may skip an unreadable binding. Never route it as local. */
export function listedBinding(
  encoded: string,
): RemoteSessionWorkspace | undefined {
  try {
    return validateBinding(JSON.parse(encoded));
  } catch {
    return undefined;
  }
}

export function createRemoteWorkspace(
  target: VerifiedSshTarget,
  directories: readonly RemoteDirectory[],
): RemoteSessionWorkspace {
  if (!directories.length) invalidBinding();
  return replaceDirectories(
    {
      target,
      directories: [],
      nextId: 1,
      disconnected: false,
      accessVersion: 0,
    },
    directories,
  );
}

/** Only the host can supply new, verified directories. Existing grants use their IDs. */
export function replaceDirectories(
  current: RemoteSessionWorkspace,
  selection: readonly (string | RemoteDirectory)[],
): RemoteSessionWorkspace {
  const byId = new Map(current.directories.map((d) => [d.id, d]));
  const byKey = new Map(current.directories.map((d) => [d.key, d]));
  const chosen = new Map<
    string,
    RemoteSessionWorkspace["directories"][number]
  >();
  let nextId = current.nextId;
  for (const item of selection) {
    if (typeof item === "string") {
      const existing = byId.get(item);
      if (!existing) invalidBinding();
      chosen.set(existing.key, existing);
    } else if (!chosen.has(item.key)) {
      if (current.disconnected) invalidBinding();
      chosen.set(
        item.key,
        byKey.get(item.key) ?? {
          id: `w${String(nextId++)}`,
          path: item.path,
          key: item.key,
        },
      );
    }
  }
  return validateBinding({
    ...current,
    directories: [...chosen.values()],
    nextId,
  });
}

/** Ordinary session patches can never replace a grant or choose another host. */
export function checkSessionPatch(
  session: Session,
  patch: Partial<Session>,
): void {
  if (
    "workspaceGrantIds" in patch ||
    "remoteWorkspace" in patch ||
    (session.remoteWorkspace &&
      ("workspaceDirectory" in patch ||
        "additionalWorkspaceDirectories" in patch ||
        "pendingWorkingDirectory" in patch ||
        "workingDirectory" in patch))
  )
    invalidBinding();
}

function digest(...fields: string[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function remoteFsId({ fingerprint, account }: SshIdentity): string {
  return "ssh:" + digest(fingerprint, account);
}

export function remoteWorkspaceGroup(fsId: string, key: string): string {
  return "ssh:" + digest(fsId, key);
}

/** Display only. An omitted port is resolved by OpenSSH. */
export function remoteTargetLabel({ user, host, port }: SshTarget): string {
  const address = user ? `${user}@${host}` : host;
  return port === undefined ? address : `${address}:${String(port)}`;
}

export function remoteWorkspaceSummary(
  workspace: RemoteSessionWorkspace,
): UiRemoteWorkspace {
  const { target, disconnected, accessVersion } = workspace;
  const fsId = remoteFsId(target.expectedIdentity);
  return {
    label: remoteTargetLabel(target),
    disconnected,
    accessVersion,
    directories: workspace.directories.map(({ id, path, key }) => ({
      id,
      path,
      groupId: remoteWorkspaceGroup(fsId, key),
    })),
  };
}

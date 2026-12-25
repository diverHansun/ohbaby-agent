import type {
  UiGlobalSession,
  UiSshConnection,
  UiSshGroup,
  UiSshResult,
  UiSshTarget,
} from "ohbaby-sdk";
import type { SshApi } from "../runtime/index.js";
import { sshAddress } from "../ui/ssh/ssh-text.js";

const HOME = "/home/pi";

/** Folders of every mock device; `/srv/private` refuses, `deploy.sh` is a file. */
const FOLDERS: Readonly<Record<string, readonly string[]>> = {
  [HOME]: [".cache", ".config", "Documents", "Projects", "deploy.sh", "web"],
  [`${HOME}/.cache`]: [],
  [`${HOME}/.config`]: ["systemd"],
  [`${HOME}/.config/systemd`]: [],
  [`${HOME}/Documents`]: [],
  [`${HOME}/Projects`]: ["camera", "garden-sensors", "home-dashboard", "web"],
  [`${HOME}/Projects/camera`]: [],
  [`${HOME}/Projects/garden-sensors`]: ["firmware", "server"],
  [`${HOME}/Projects/garden-sensors/firmware`]: [],
  [`${HOME}/Projects/garden-sensors/server`]: [],
  [`${HOME}/Projects/home-dashboard`]: ["src"],
  [`${HOME}/Projects/home-dashboard/src`]: [],
  [`${HOME}/Projects/web`]: [],
  [`${HOME}/web`]: ["public", "src"],
  [`${HOME}/web/public`]: [],
  [`${HOME}/web/src`]: [],
  "/": ["home", "srv"],
  "/home": ["pi"],
  "/srv": ["app", "private"],
  "/srv/app": ["releases"],
  "/srv/app/releases": [],
};

export const mockSshGroups: readonly UiSshGroup[] = [
  {
    groupId: "ssh:pi-web",
    label: "hansun-pi",
    path: `${HOME}/web`,
    updatedAt: 2,
  },
  {
    groupId: "ssh:build-app",
    label: "build-box-with-a-rather-long-name",
    path: "/srv/app",
    updatedAt: 1,
  },
];

export function mockRemoteWorkspace(
  group: UiSshGroup,
  disconnected = false,
): NonNullable<UiGlobalSession["remoteWorkspace"]> {
  return {
    label: group.label,
    disconnected,
    accessVersion: 1,
    directories: [
      { id: "dir_1", path: group.path, groupId: group.groupId },
      ...(group.groupId === "ssh:pi-web"
        ? [
            {
              id: "dir_2",
              path: `${HOME}/Projects/garden-sensors`,
              groupId: "ssh:pi-garden",
            },
          ]
        : []),
    ],
  };
}

interface Secret {
  readonly password?: string;
  readonly rememberPassword?: boolean;
}

function fail(stage: string, code: string, status = 422): never {
  throw Object.assign(new Error(`SSH ${stage} failed`), {
    status,
    stage,
    code,
  });
}

/**
 * `?mock=ssh`: a host without a network. `hansun-pi` logs in at once,
 * `build-box…` asks for its fingerprint and a password (`demo`), and
 * `offline-nas` never answers a login. `&ssh=off` takes management away;
 * `&relogin` makes the device ask for the password again on Projects, and
 * `&keychain=off` can't store a password.
 */
export function createMockSsh(
  sessions: () => readonly UiGlobalSession[],
): SshApi {
  let connections: UiSshConnection[] = [
    { id: "c1", label: "hansun-pi", host: "hansun-pi" },
    {
      id: "c2",
      label: "build-box-with-a-rather-long-name",
      host: "build-box-with-a-rather-long-name",
      hasSavedPassword: true,
    },
    {
      id: "m1",
      label: "admin@offline-nas",
      host: "offline-nas",
      user: "admin",
      port: 2222,
      hidden: true,
    },
  ];
  /** What `~/.ssh/config` names; the first two are added already. */
  const aliases = [
    "hansun-pi",
    "build-box-with-a-rather-long-name",
    "github.com",
    "hansun-pi-ts",
    "hansun-desktop",
    "hansun-desktop-ts",
    "bandwagon-la",
    "offline-nas",
  ];
  const trusted = new Set<string>();
  const unsaved =
    new URLSearchParams(location.search).get("keychain") === "off";
  let relogin = new URLSearchParams(location.search).has("relogin");
  /** What an operation was doing when the device asked for a login. */
  const paused = new Map<string, () => UiSshResult>();
  const interrupted = (
    operationId: string,
    path: string,
    resume: () => UiSshResult,
  ): UiSshResult => {
    const operation = operations.get(operationId);
    if (!relogin || !operation || !path.endsWith("/Projects")) return resume();
    relogin = false;
    paused.set(operationId, resume);
    return {
      kind: "password",
      operationId,
      host: operation.target.host,
      account: "pi",
    };
  };
  const operations = new Map<
    string,
    { target: UiSshTarget; directory: string; login: boolean }
  >();
  let next = 1; // m1 is the preconfigured connection.
  const list = (): UiSshResult => ({
    kind: "connections",
    connections,
  });
  const change = (
    id: string,
    edit: (entry: UiSshConnection) => UiSshConnection,
  ): UiSshResult => {
    connections = connections.map((entry) =>
      entry.id === id ? edit(entry) : entry,
    );
    return list();
  };
  const directory = (operationId: string, path: string): UiSshResult => {
    const operation = operations.get(operationId);
    if (!operation) return fail("browse", "SSH_SELECTION_EXPIRED", 409);
    if (path === "/srv/private") fail("browse", "EACCES");
    if (path.endsWith(".sh")) fail("browse", "ENOTDIR");
    if (!path.startsWith("/")) fail("browse", "EINVAL");
    if (!Object.hasOwn(FOLDERS, path)) fail("browse", "ENOENT");
    const base = path === "/" ? "" : path;
    return {
      kind: "directory",
      operationId,
      label: sshAddress(operation.target),
      deviceId: `device:${operation.target.host}`,
      target: operation.target,
      directory: path,
      home: HOME,
      parent:
        path === HOME || path === "/"
          ? null
          : base.replace(/\/[^/]*$/u, "") || "/",
      children: FOLDERS[path].map((name) => ({
        name,
        directory: `${base}/${name}`,
      })),
      skipped: path === "/srv" ? 1 : 0,
    };
  };
  const connect = (
    { user, ...rest }: UiSshTarget,
    path: string,
    login: boolean,
    { password, rememberPassword }: Secret = {},
  ): UiSshResult => {
    // Like the host: a user goes back as part of the address.
    const target =
      user === undefined ? rest : { ...rest, host: `${user}@${rest.host}` };
    if (target.host.includes("offline")) fail("login", "FAILED");
    const operationId = `op_${String(++next)}`;
    operations.set(operationId, { target, directory: path, login });
    if (target.host.startsWith("build-box")) {
      if (!trusted.has(target.host))
        return {
          kind: "fingerprint",
          operationId,
          host: target.host,
          port: target.port ?? 22,
          keyType: "ssh-ed25519",
          fingerprint: "SHA256:Jm3Q1uY0oZ1xS8q7V0nK5c2bT9wE4rL6pD8hF3gA7sM",
        };
      if (password !== "demo") {
        if (password !== undefined) {
          operations.delete(operationId);
          fail("login", "PASSWORD_REJECTED");
        }
        return {
          kind: "password",
          operationId,
          host: target.host,
          account: "hansun",
        };
      }
    }
    const saved =
      unsaved && password !== undefined && rememberPassword
        ? { passwordSaveFailed: true }
        : {};
    if (!login) return { ...directory(operationId, path), ...saved };
    operations.delete(operationId);
    return { kind: "login", account: user ?? "pi", ...saved };
  };
  return {
    available: new URLSearchParams(location.search).get("ssh") !== "off",
    release: (operationId): void => {
      operations.delete(operationId);
    },
    request: async (input, signal): Promise<UiSshResult> => {
      const slow = ["browse", "test", "login", "continue"].includes(
        input.action,
      );
      await new Promise((resolve) => setTimeout(resolve, slow ? 900 : 80));
      signal?.throwIfAborted();
      if (
        (input.action === "login" || input.action === "browse") &&
        "sessionId" in input &&
        sessions().find((row) => row.id === input.sessionId)?.remoteWorkspace
          ?.disconnected
      )
        fail("workspace", "SSH_DISCONNECTED", 409);
      switch (input.action) {
        case "list":
          return list();
        case "save": {
          const at = input.host.lastIndexOf("@");
          const old = connections.find(({ id }) => id === input.id);
          const item: UiSshConnection = {
            id: old?.id ?? `m${String(++next)}`,
            host: input.host.slice(at + 1),
            label: input.host,
            ...(old?.hidden ? { hidden: true } : {}),
            ...(at < 0 ? {} : { user: input.host.slice(0, at) }),
            ...(input.port === undefined ? {} : { port: input.port }),
          };
          if (
            connections.some(
              (entry) =>
                entry.id !== item.id &&
                sshAddress(labelled(entry)) === sshAddress(labelled(item)),
            )
          )
            fail("connections", "SSH_CONNECTION_EXISTS", 409);
          if (old) return change(old.id, () => item);
          connections = [...connections, item];
          return list();
        }
        case "aliases":
          return { kind: "aliases", aliases };
        case "setHidden":
          return change(input.id, (entry) => ({
            ...entry,
            hidden: input.hidden,
          }));
        case "delete":
          connections = connections.filter((entry) => entry.id !== input.id);
          return list();
        case "forgetPassword":
          return change(input.id, (entry) => ({
            ...entry,
            hasSavedPassword: false,
          }));
        case "test":
          return connect(input, HOME, true, input);
        case "login":
          return connect(
            { host: deviceOf(sessions(), input.sessionId) },
            HOME,
            true,
            input,
          );
        case "browse": {
          const group =
            "groupId" in input
              ? mockSshGroups.find((entry) => entry.groupId === input.groupId)
              : undefined;
          const target: UiSshTarget =
            "sessionId" in input
              ? { host: deviceOf(sessions(), input.sessionId) }
              : group
                ? { host: group.label }
                : "host" in input
                  ? {
                      host: input.host,
                      ...(input.user === undefined ? {} : { user: input.user }),
                      ...(input.port === undefined ? {} : { port: input.port }),
                    }
                  : fail("connections", "INVALID_SSH_REQUEST", 400);
          return connect(
            target,
            input.directory ?? group?.path ?? HOME,
            false,
            input,
          );
        }
        case "continue": {
          const operation = operations.get(input.operationId);
          if (!operation) return fail("login", "SSH_SELECTION_EXPIRED", 409);
          const resume = paused.get(input.operationId);
          paused.delete(input.operationId);
          if (resume && input.password === "demo") return resume();
          if (resume) fail("login", "PASSWORD_REJECTED");
          operations.delete(input.operationId);
          if (input.trust) trusted.add(operation.target.host);
          return connect(
            operation.target,
            operation.directory,
            operation.login,
            input,
          );
        }
        case "listDirectory":
          return directory(input.operationId, input.directory);
        case "confirm":
          return interrupted(input.operationId, input.directory, () => {
            directory(input.operationId, input.directory);
            return {
              kind: "selection",
              operationId: input.operationId,
              // The mock runtime reads the folder back from it.
              selectionId: `sel_${String(++next)}:${input.directory}`,
              directory: input.directory,
            };
          });
        default:
          return { kind: "cancelled" };
      }
    },
  };
}

function labelled({ label, port }: UiSshConnection): UiSshTarget {
  return { host: label, port };
}

function deviceOf(sessions: readonly UiGlobalSession[], id: string): string {
  return (
    sessions.find((row) => row.id === id)?.remoteWorkspace?.label ?? "hansun-pi"
  );
}

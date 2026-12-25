import { randomUUID } from "node:crypto";
import type {
  UiSshRequest,
  UiSshResult,
  UiWorkspaceSelection,
} from "ohbaby-sdk";
import {
  connections,
  testLogin,
  SshLoginError,
  type SshTarget,
  type SshHostKey,
  type SshIdentity,
  supportsSshPassword,
  targetArgs,
} from "../execution/ssh/index.js";
import { getGlobalSession } from "../services/session/global-query.js";
import {
  createRemoteWorkspace,
  listRemoteGroups,
  remoteFsId,
  remoteWorkspaceSummary,
  commitRemoteWorkspace,
  type RemoteWorkspaceChange,
  type RemoteSessionWorkspace,
  type RemoteDirectory,
  type VerifiedSshTarget,
} from "../services/session/remote-workspace.js";
import {
  sshConnections,
  parseSshTarget,
  displayTarget,
} from "./ssh-connections.js";
import { ExecError } from "../execution/remote/protocol.js";
import { sshDirectory } from "./ssh-directory.js";
import { SshRequestError, parseSshRequest } from "./ssh-requests.js";
import {
  invalidBinding,
  remoteTargetLabel,
} from "../services/session/remote-binding.js";
import type { Session } from "../services/session/types.js";

const runtime = {
  testLogin,
  acquire: (
    ...args: Parameters<typeof connections.acquire>
  ): ReturnType<typeof connections.acquire> => connections.acquire(...args),
  get: getGlobalSession,
  groups: listRemoteGroups,
  commit: commitRemoteWorkspace,
  connections: sshConnections,
};
type Start = Extract<UiSshRequest, { action: "test" | "browse" | "login" }>;
type Edit = Extract<UiSshRequest, { action: "update" | "restoreAccess" }>;
interface Operation {
  id: string;
  kind: Start["action"];
  draftId?: string;
  sessionId?: string;
  accessVersion?: number;
  deviceId?: string;
  target: SshTarget;
  directory?: string;
  controller: AbortController;
  timeout?: NodeJS.Timeout;
  challenge?: {
    key: SshHostKey;
    mode: "fingerprint" | "password";
    password?: string;
    rememberPassword?: boolean;
  };
  deferSave?: boolean;
  savePassword?: () => Promise<boolean>;
  busy?: boolean;
  ready?: boolean;
  confirming?: boolean;
}
interface Selection extends RemoteDirectory {
  op: Operation;
  input: string;
  target: VerifiedSshTarget;
  requestId?: string;
}
function stale(): never {
  throw new SshRequestError(
    "SSH_SELECTION_EXPIRED",
    "Select the SSH device and directory again",
  );
}
function sameTarget(a: VerifiedSshTarget, b: VerifiedSshTarget): boolean {
  return (
    remoteFsId(a.expectedIdentity) === remoteFsId(b.expectedIdentity) &&
    JSON.stringify(targetArgs(a)) === JSON.stringify(targetArgs(b))
  );
}

// The transport can send a reference but never an authorized target or raw path.
// The proof follows the same in-process object through prompt and skill admission.
interface VerifiedSelection {
  workspace: RemoteSessionWorkspace;
  readonly check: () => void;
  readonly commit: () => void;
}
const verified = new WeakMap<UiWorkspaceSelection, VerifiedSelection>();
export function verifiedSshSelection(
  input?: UiWorkspaceSelection,
): VerifiedSelection | undefined {
  if (!input?.ssh) return undefined;
  return verified.get(input) ?? stale();
}

// Keep the handoff on the same object as the other in-process admission
// proof. A transport field alone cannot claim a terminal or change its owner.
interface DraftAdmission {
  readonly check: () => void;
  readonly commit: (sessionId: string) => void;
}
const admissions = new WeakMap<UiWorkspaceSelection, DraftAdmission>();
export function bindTerminalDraft(
  selection: UiWorkspaceSelection,
  hooks: {
    check(target?: VerifiedSshTarget): void;
    commit(sessionId: string, target?: VerifiedSshTarget): void;
  },
): void {
  const target = verifiedSshSelection(selection)?.workspace.target;
  admissions.set(selection, {
    check: () => {
      hooks.check(target);
    },
    commit: (id) => {
      hooks.commit(id, target);
    },
  });
}
export function initialWorkspaceAdmission(
  selection?: UiWorkspaceSelection,
): DraftAdmission | undefined {
  const remote = verifiedSshSelection(selection);
  const terminals = selection && admissions.get(selection);
  if (!terminals) return remote;
  return {
    check(): void {
      remote?.check();
      terminals.check();
    },
    commit(id): void {
      remote?.commit();
      terminals.commit(id);
    },
  };
}

/** One instance per trusted page or in-process host. Only leases use the shared pool. */
export class SshWorkspacePage {
  private readonly operations = new Map<string, Operation>();
  private readonly selections = new Map<string, Selection>();
  private closed = false;
  constructor(private readonly host = runtime) {}
  get idle(): boolean {
    return this.operations.size === 0;
  }
  close(): void {
    this.closed = true;
    for (const op of this.operations.values()) this.cancel(op);
  }
  private cancel(op: Operation): void {
    clearTimeout(op.timeout);
    op.challenge = undefined;
    op.savePassword = undefined;
    this.operations.delete(op.id);
    op.controller.abort();
    for (const [id, selection] of this.selections)
      if (selection.op === op) this.selections.delete(id);
  }
  private touch(op: Operation): void {
    clearTimeout(op.timeout);
    op.timeout = setTimeout(
      () => {
        this.cancel(op);
      },
      op.challenge || op.savePassword ? 120000 : 30 * 60000,
    );
    op.timeout.unref();
  }
  private bound(id: string): RemoteSessionWorkspace {
    const session = this.host.get(id);
    if (
      session?.status !== "active" ||
      session.parentId ||
      session.sideChat ||
      !session.remoteWorkspace
    )
      return stale();
    return session.remoteWorkspace;
  }
  private start(input: Start): Operation {
    if (this.operations.size >= 64)
      throw new SshRequestError("BUSY", "Close unused SSH pickers");
    let target: SshTarget,
      directory = input.action === "browse" ? input.directory : undefined;
    let accessVersion: number | undefined;
    if ("sessionId" in input) {
      const current = this.bound(input.sessionId);
      if (current.disconnected)
        throw new SshRequestError(
          "SSH_DISCONNECTED",
          "Resume this session first",
        );
      target = current.target;
      accessVersion = current.accessVersion;
    } else if ("groupId" in input) {
      const group =
        this.host.groups().find((x) => x.groupId === input.groupId) ?? stale();
      const current = this.bound(group.sessionId);
      if (
        remoteWorkspaceSummary(current).directories[0]?.groupId !==
        input.groupId
      )
        stale();
      target = current.target;
      directory ??= group.path;
    } else target = parseSshTarget(input);
    const op: Operation = {
      id: randomUUID(),
      kind: input.action,
      deferSave: input.action === "test" && input.deferSave,
      controller: new AbortController(),
      target,
      directory,
      accessVersion,
      sessionId: "sessionId" in input ? input.sessionId : undefined,
      draftId: "draftId" in input ? input.draftId : undefined,
      deviceId: "deviceId" in input ? input.deviceId : undefined,
    };
    this.operations.set(op.id, op);
    this.touch(op);
    return op;
  }
  private check(op: Operation, identity?: SshIdentity): void {
    if (this.closed || this.operations.get(op.id) !== op) stale();
    if (op.sessionId) {
      const current = this.bound(op.sessionId);
      if (
        current.disconnected ||
        current.accessVersion !== op.accessVersion ||
        !op.target.expectedIdentity ||
        !sameTarget(current.target, {
          ...op.target,
          expectedIdentity: op.target.expectedIdentity,
        })
      )
        stale();
    }
    if (identity) {
      if (op.deviceId && remoteFsId(identity) !== op.deviceId)
        throw new SshLoginError("identity", "MISMATCH");
      if (
        op.target.expectedIdentity &&
        remoteFsId(identity) !== remoteFsId(op.target.expectedIdentity)
      )
        throw new SshLoginError("identity", "MISMATCH");
    }
  }
  private async directory(
    op: Operation,
    input: string | undefined,
    signal: AbortSignal,
    list: boolean,
  ): Promise<
    Awaited<ReturnType<typeof sshDirectory>> & { target: VerifiedSshTarget }
  > {
    const lease = await this.host.acquire(op.target, signal, (id) => {
      this.check(op, id);
    });
    try {
      this.check(op, lease.identity);
      const target = { ...op.target, expectedIdentity: lease.identity };
      op.target = target;
      op.deviceId = remoteFsId(lease.identity);
      const result = await sshDirectory(lease, input, signal, list);
      this.check(op, lease.identity);
      return { ...result, target };
    } catch (error) {
      if (error instanceof ExecError) {
        const code = [
          "ENOENT",
          "EACCES",
          "ENOTDIR",
          "EINVAL",
          "DISCONNECTED",
          "UNSUPPORTED",
          "TIMEOUT",
        ].includes(error.code)
          ? error.code
          : "SSH_BROWSE_FAILED";
        throw new SshRequestError(
          code,
          "Could not open the remote directory",
          "browse",
        );
      }
      throw error;
    } finally {
      lease.release();
    }
  }
  async request(
    body: unknown,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Exclude<UiSshResult, { kind: "session" }>> {
    if (this.closed) stale();
    signal.throwIfAborted();
    const input = parseSshRequest(body);
    if (input.action === "watch") stale();
    if (
      input.action === "list" ||
      input.action === "save" ||
      input.action === "delete" ||
      input.action === "forgetPassword"
    ) {
      // A test belongs to this page and this exact target. Only Save may
      // consume the verified password, without making a second SSH connection.
      let test: Operation | undefined;
      if (input.action === "save" && input.testId) {
        test = this.operations.get(input.testId);
        if (
          !test?.savePassword ||
          test.busy ||
          JSON.stringify(targetArgs(test.target)) !==
            JSON.stringify(targetArgs(parseSshTarget(input)))
        )
          stale();
        test.busy = true;
      }
      let rows;
      try {
        rows = await this.host.connections(input);
      } finally {
        if (test) test.busy = false;
      }
      let passwordSaveFailed = false;
      if (test) {
        const save = test.savePassword ?? stale();
        this.cancel(test);
        passwordSaveFailed = !(await save());
      }
      return {
        kind: "connections",
        connections: rows,
        ...(passwordSaveFailed && { passwordSaveFailed }),
        passwordSupported: supportsSshPassword(),
      };
    }
    if (
      !(
        "operationId" in input ||
        input.action === "test" ||
        input.action === "browse" ||
        input.action === "login"
      )
    )
      throw new SshRequestError(
        "INVALID_SSH_REQUEST",
        "Expected a connection operation",
      );
    // Saving a move may already have closed its picker before the UI unmounts.
    if (input.action === "cancel") {
      const pending = this.operations.get(input.operationId);
      if (pending) this.cancel(pending);
      return { kind: "cancelled" };
    }
    const op =
      "operationId" in input
        ? (this.operations.get(input.operationId) ?? stale())
        : this.start(input);
    if (op.busy) throw new SshRequestError("BUSY", "SSH operation in progress");
    const prompt = op.challenge;
    if (input.action === "continue") {
      if (
        !prompt ||
        (prompt.mode === "fingerprint"
          ? !input.trust || input.password !== undefined
          : !!input.trust || !input.password)
      )
        stale();
    } else if (
      prompt ||
      ((input.action === "listDirectory" || input.action === "confirm") &&
        !op.ready)
    )
      stale();
    const password =
      prompt?.password ?? ("password" in input ? input.password : undefined);
    const rememberPassword = prompt?.password
      ? prompt.rememberPassword
      : "rememberPassword" in input && input.rememberPassword;
    const warning: { passwordSaveFailed?: true } = {};
    op.challenge = undefined;
    op.busy = true;
    const combined = AbortSignal.any([signal, op.controller.signal]);
    try {
      this.check(op);
      if (op.kind !== "browse" || password !== undefined || prompt) {
        const identity = await this.host.testLogin(op.target, combined, {
          password,
          trust: prompt?.key,
          ...(op.deferSave && {
            deferPassword: (save: () => Promise<boolean>): void => {
              op.savePassword = save;
            },
          }),
          ...(rememberPassword && {
            rememberPassword,
            onPasswordSaveFailed: (): void => {
              warning.passwordSaveFailed = true;
            },
          }),
        });
        combined.throwIfAborted();
        this.check(op, identity);
        if (op.kind !== "browse") {
          const binding = op.sessionId
            ? remoteWorkspaceSummary(this.bound(op.sessionId))
            : undefined;
          if (!op.savePassword) this.cancel(op);
          return {
            kind: "login",
            ...(op.savePassword && { testId: op.id }),
            ...warning,
            account: identity.account,
            ...(binding && { remoteWorkspace: binding }),
          };
        }
        op.target = { ...op.target, expectedIdentity: identity };
      }
      if (input.action === "confirm" || input.action === "listDirectory") {
        op.directory = input.directory;
        op.confirming = input.action === "confirm";
      }
      const { directory, key, target, ...listing } = await this.directory(
        op,
        op.directory,
        combined,
        !op.confirming,
      );
      if (op.confirming && op.directory !== undefined) {
        const selectionId = randomUUID();
        this.selections.set(selectionId, {
          op,
          input: op.directory,
          target,
          path: directory,
          key,
        });
        return {
          kind: "selection",
          ...warning,
          operationId: op.id,
          directory,
          selectionId,
        };
      }
      op.ready = true;
      return {
        kind: "directory",
        ...warning,
        operationId: op.id,
        label: remoteTargetLabel(target),
        deviceId: remoteFsId(target.expectedIdentity),
        target: displayTarget(target),
        directory,
        ...listing,
      };
    } catch (error) {
      if (combined.aborted) {
        this.cancel(op);
        combined.throwIfAborted();
      }
      if (error instanceof SshLoginError && error.hostKey) {
        const key = error.hostKey;
        if (error.code === "UNKNOWN_HOST" && !prompt?.key) {
          op.challenge = {
            mode: "fingerprint",
            key,
            password,
            rememberPassword,
          };
          return {
            kind: "fingerprint",
            operationId: op.id,
            host: key.host,
            port: key.port,
            keyType: key.keyType,
            fingerprint: key.fingerprint,
          };
        }
        if (
          (error.code === "PASSWORD_REQUIRED" ||
            error.code === "PASSWORD_REJECTED") &&
          error.login &&
          !password
        ) {
          op.challenge = { mode: "password", key };
          return { kind: "password", operationId: op.id, ...error.login };
        }
      }
      if (!op.ready || error instanceof SshLoginError) this.cancel(op);
      throw error;
    } finally {
      op.busy = false;
      if (this.operations.has(op.id)) this.touch(op);
    }
  }

  private async recheck(
    selection: Selection,
    signal: AbortSignal,
  ): Promise<RemoteDirectory> {
    const { op } = selection;
    const current = await this.directory(
      op,
      selection.input,
      AbortSignal.any([signal, op.controller.signal]),
      false,
    );
    if (
      !sameTarget(selection.target, current.target) ||
      selection.path !== current.directory ||
      selection.key !== current.key
    )
      stale();
    return { path: current.directory, key: current.key };
  }

  // Side panels may read a page's live selection without consuming the
  // single-use claim reserved for first prompt admission.
  private chosen(
    input: UiWorkspaceSelection,
    signal: AbortSignal,
    requestId?: string,
  ): {
    chosen: Selection[];
    target: VerifiedSshTarget;
    check: () => void;
  } {
    const draft = input.ssh ?? stale();
    if (
      input.workspaceDirectory !== null ||
      input.additionalWorkspaceDirectories.length ||
      !draft.selections.length
    )
      stale();
    const chosen = draft.selections.map(
      (id) => this.selections.get(id) ?? stale(),
    );
    const target = chosen[0].target;
    const check = (): void => {
      signal.throwIfAborted();
      for (const s of chosen) {
        this.check(s.op);
        if (
          s.op.draftId !== draft.draftId ||
          s.op.sessionId ||
          !sameTarget(s.target, target) ||
          (s.requestId && s.requestId !== requestId)
        )
          stale();
      }
    };
    check();
    return { chosen, target, check };
  }

  sessionTarget(id: string): VerifiedSshTarget {
    const workspace = this.bound(id);
    if (workspace.disconnected)
      throw new SshRequestError(
        "SSH_DISCONNECTED",
        "Restore access to this SSH session first",
      );
    return workspace.target;
  }

  sidebar(
    input: UiWorkspaceSelection,
    signal: AbortSignal,
  ): Pick<VerifiedSelection, "workspace" | "check"> {
    const { chosen, target, check } = this.chosen(input, signal);
    return { workspace: createRemoteWorkspace(target, chosen), check };
  }

  async authorizeInitial(
    input: UiWorkspaceSelection,
    requestId: string,
    signal: AbortSignal,
  ): Promise<UiWorkspaceSelection> {
    if (!requestId) stale();
    const { chosen, target, check } = this.chosen(input, signal, requestId);
    const dirs: RemoteDirectory[] = [];
    for (const s of chosen) dirs.push(await this.recheck(s, signal));
    check();
    const selection: UiWorkspaceSelection = {
      workspaceDirectory: null,
      additionalWorkspaceDirectories: [],
      ssh: input.ssh,
      ...(input.terminalDraftId && { terminalDraftId: input.terminalDraftId }),
    };
    verified.set(selection, {
      workspace: createRemoteWorkspace(target, dirs),
      check,
      // No claim on rejection. SQLite invokes this before the next write turn.
      commit() {
        for (const s of chosen) s.requestId = requestId;
      },
    });
    return selection;
  }

  // Network checks run before entering either the SQLite or Files commit.
  async prepareChange(
    input: Edit,
    signal: AbortSignal,
  ): Promise<() => Promise<Session>> {
    const current = this.bound(input.sessionId);
    if (input.accessVersion !== current.accessVersion) invalidBinding();
    const selected: Selection[] = [];
    let change: RemoteWorkspaceChange;
    if (input.action === "update") {
      if (
        JSON.stringify(input.expectedIds) !==
        JSON.stringify(current.directories.map((d) => d.id))
      )
        invalidBinding();
      const directories: (RemoteDirectory | string)[] = [];
      for (const item of input.directories) {
        if ("id" in item) {
          directories.push(item.id);
          continue;
        }
        const s = this.selections.get(item.selectionId) ?? stale();
        if (
          s.op.sessionId !== input.sessionId ||
          !sameTarget(s.target, current.target)
        )
          stale();
        selected.push(s);
        directories.push(await this.recheck(s, signal));
      }
      change = { directories };
    } else {
      if (!current.disconnected) invalidBinding();
      change = { restoreAccess: true };
    }
    return async () => {
      signal.throwIfAborted();
      if (this.closed) stale();
      for (const s of selected) this.check(s.op);
      const saved = await this.host.commit(
        input.sessionId,
        current,
        change,
        () => {
          signal.throwIfAborted();
          if (this.closed) stale();
          for (const s of selected) this.check(s.op);
        },
      );
      for (const op of this.operations.values())
        if (op.sessionId === input.sessionId) this.cancel(op);
      return saved;
    };
  }
}

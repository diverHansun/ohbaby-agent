import type {
  TerminalInfo,
  UiSshTarget,
  UiWorkspaceSelection,
} from "ohbaby-sdk";
import { t } from "../i18n/index.js";
import type { TerminalApi } from "../api/daemon/terminals.js";
import type { RemoteDraft } from "../store/draft.js";

const KEY = "ohbaby:draft-terminal:new";

function remembered(): string | undefined {
  try {
    return sessionStorage.getItem(KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The picker shows user@host. Terminal metadata carries user and host separately. */
export function sameSshAddress(left: UiSshTarget, right: UiSshTarget): boolean {
  const address = ({ host, user }: UiSshTarget): string =>
    user ? user + "@" + host : host;
  return address(left) === address(right) && left.port === right.port;
}

export function panelSelection(remote: RemoteDraft): UiWorkspaceSelection {
  return {
    workspaceDirectory: null,
    additionalWorkspaceDirectories: [],
    ssh: {
      draftId: remote.draftId,
      selections: remote.folders.flatMap((folder) =>
        folder.confirmed ? [folder.confirmed.selectionId] : [],
      ),
    },
  };
}

/**
 * The server's terminal owner survives reloads. Files-only drafts need no
 * server owner. Keep a separate in-page key to transfer exactly the tabs
 * present when a given first request was accepted, even after navigation.
 */
export class DraftPanels {
  private current = {
    key: crypto.randomUUID(),
    id: undefined as string | undefined,
  };
  private readonly listeners = new Set<() => void>();
  private readonly transfers = new Set<
    (key: string, sessionId?: string) => void
  >();
  private creating?: Promise<unknown>;
  private readonly requests = new Map<string, string>();

  readonly snapshot = (): typeof this.current => this.current;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  onTransfer(listener: (key: string, sessionId?: string) => void): () => void {
    this.transfers.add(listener);
    return () => {
      this.transfers.delete(listener);
    };
  }

  private publish(id?: string, key = this.current.key): void {
    this.current = { key, id };
    try {
      if (id) sessionStorage.setItem(KEY, id);
      else sessionStorage.removeItem(KEY);
    } catch {
      // A page without storage can still use its running terminals.
    }
    for (const listener of this.listeners) listener();
  }

  /** The terminal ID and device are separate storage records. Never attach
   * from the ID alone if one was lost or restored from another draft. */
  async restore(api: TerminalApi, remote?: RemoteDraft): Promise<void> {
    const id = remembered();
    if (!id) return;
    const before = this.current;
    const records = await api.listDrafts?.().catch(() => []);
    if (this.current !== before || this.creating) return;
    const active = records?.find(
      (item) => item.draftId === id && item.state !== "exited",
    );
    const matches =
      active &&
      (remote
        ? active.deviceId === remote.deviceId &&
          active.target &&
          sameSshAddress(active.target, remote.target)
        : !active.remoteLabel && !active.deviceId && !active.target);
    this.publish(matches ? id : undefined);
  }

  register(create: () => Promise<TerminalInfo>): Promise<TerminalInfo> {
    const pending = create()
      .then((terminal) => {
        if (terminal.draftId) this.publish(terminal.draftId);
        return terminal;
      })
      .finally(() => {
        this.creating = undefined;
      });
    this.creating = pending;
    return pending;
  }

  async beforeSend(): Promise<void> {
    // Only wait for registration; the SSH handshake runs independently.
    await this.creating?.catch(() => undefined);
  }

  sent(clientRequestId: string): void {
    this.requests.set(clientRequestId, this.current.key);
  }

  forget(clientRequestId: string): void {
    this.requests.delete(clientRequestId);
  }

  accepted(clientRequestId: string, sessionId: string): void {
    const key = this.requests.get(clientRequestId);
    if (!key) return;
    this.transfer(key, sessionId);
  }

  /** A second draft may start before a first send gets its receipt. */
  detachSubmitted(): void {
    if ([...this.requests.values()].includes(this.current.key))
      this.publish(undefined, crypto.randomUUID());
  }

  private transfer(key: string, sessionId?: string): void {
    for (const [id, owner] of this.requests)
      if (key === owner) this.requests.delete(id);
    for (const listener of this.transfers) listener(key, sessionId);
    if (key === this.current.key) this.publish(undefined, crypto.randomUUID());
  }

  changeDevice(): void {
    if (this.current.id || this.creating)
      throw new Error(t("panel.term.switchDevice"));
    this.transfer(this.current.key);
  }

  released(id: string): void {
    if (!this.creating && this.current.id === id) this.publish();
  }
}

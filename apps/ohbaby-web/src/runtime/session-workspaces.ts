import type {
  FilesSseEvent,
  UiGlobalSession,
  UiSessionActiveOwner,
  UiWorkspaceSelection,
} from "ohbaby-sdk";
import { normalizeSelection, sameSelection } from "../store/draft.js";

export interface SessionWorkspacesApi {
  updateSessionWorkspaces(
    sessionId: string,
    selection: UiWorkspaceSelection,
  ): Promise<UiGlobalSession>;
  sessionOwner(sessionId: string): Promise<UiSessionActiveOwner>;
  refreshCatalog(): Promise<void>;
}

export interface SessionWorkspacesState {
  /** The saved folders; absent until something names them. */
  readonly selection?: UiWorkspaceSelection;
  /** Saved folders that cannot be used now; may include the primary one. */
  readonly unavailable: readonly string[];
  readonly fileGeneration?: string;
}

export type WorkspaceSaveResult =
  | { readonly status: "saved" }
  /** Another page's save stands; `selection` is what is saved now. */
  | { readonly status: "changed"; readonly selection: UiWorkspaceSelection }
  | { readonly status: "failed"; readonly error: unknown };

/**
 * The folders saved for one open chat, shared by every page that has it open.
 * `files.scope-changed` applies at once; `active-owner` is the authority for
 * missed events, for availability and whenever a save reply and the events
 * disagree. Generations are opaque, so an answer is never ordered by them:
 * only the newest read may land.
 */
export class SessionWorkspaces {
  private state: SessionWorkspacesState;
  private readonly listeners = new Set<() => void>();
  private ticket = 0;
  private reading: Promise<boolean> = Promise.resolve(false);

  constructor(
    private readonly api: SessionWorkspacesApi,
    readonly sessionId: string,
    /** What the page already knows, shown until the first read answers. */
    seed?: UiWorkspaceSelection,
  ) {
    this.state = {
      ...(seed ? { selection: normalizeSelection(seed) } : {}),
      unavailable: [],
    };
  }

  readonly getSnapshot = (): SessionWorkspacesState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Reads the saved selection; resolves to whether the newest read answered. */
  refresh(): Promise<boolean> {
    const ticket = ++this.ticket;
    const read = async (): Promise<boolean> => {
      let owner: UiSessionActiveOwner;
      try {
        owner = await this.api.sessionOwner(this.sessionId);
      } catch {
        return ticket === this.ticket ? false : this.reading;
      }
      if (ticket !== this.ticket) return this.reading;
      this.apply(
        owner,
        owner.fileGeneration,
        owner.unavailableWorkspaceDirectories ?? [],
      );
      return true;
    };
    this.reading = read();
    return this.reading;
  }

  receive(event: FilesSseEvent): void {
    if (
      event.type !== "files.scope-changed" ||
      event.sessionId !== this.sessionId ||
      event.fileGeneration === this.state.fileGeneration
    )
      return;
    const primary = this.state.selection?.workspaceDirectory;
    this.apply(event, event.fileGeneration, this.state.unavailable);
    void this.refresh();
    // The sidebar group and the instance to follow come from the list.
    if (primary !== event.workspaceDirectory)
      void this.api.refreshCatalog().catch(() => undefined);
  }

  async save(selection: UiWorkspaceSelection): Promise<WorkspaceSaveResult> {
    const before = this.state;
    let saved: UiGlobalSession;
    try {
      saved = await this.api.updateSessionWorkspaces(this.sessionId, selection);
    } catch (error) {
      await this.refresh();
      const current = this.state.selection;
      if (
        !current ||
        this.state.fileGeneration === before.fileGeneration ||
        (before.selection && sameSelection(current, before.selection))
      )
        return { status: "failed", error };
      // The reply was lost, but the save itself stands.
      return sameSelection(current, normalizeSelection(selection))
        ? { status: "saved" }
        : { status: "changed", selection: current };
    }
    const result = normalizeSelection({
      workspaceDirectory: saved.workspaceDirectory,
      additionalWorkspaceDirectories:
        saved.additionalWorkspaceDirectories ?? [],
    });
    if (this.state.fileGeneration === saved.fileGeneration)
      return { status: "saved" };
    if (this.state.fileGeneration === before.fileGeneration) {
      // Nothing else arrived meanwhile: this reply is the newest word.
      this.apply(result, saved.fileGeneration, []);
      void this.refresh();
      return { status: "saved" };
    }
    // Another save was announced while this one waited. Which came last is
    // the server's to say, not the order the answers arrived in.
    await this.refresh();
    const current = this.state.selection ?? result;
    return this.state.fileGeneration === saved.fileGeneration ||
      sameSelection(current, result)
      ? { status: "saved" }
      : { status: "changed", selection: current };
  }

  private apply(
    next: {
      readonly workspaceDirectory: string | null;
      readonly additionalWorkspaceDirectories?: readonly string[];
    },
    fileGeneration: string | undefined,
    unavailable: readonly string[],
  ): void {
    const selection = normalizeSelection({
      workspaceDirectory: next.workspaceDirectory,
      additionalWorkspaceDirectories: next.additionalWorkspaceDirectories ?? [],
    });
    const previous = this.state.selection;
    this.state = {
      // An unchanged selection keeps its identity, and with it any edits.
      selection:
        previous && sameSelection(previous, selection) ? previous : selection,
      unavailable: unavailable.filter(
        (directory) =>
          directory === selection.workspaceDirectory ||
          selection.additionalWorkspaceDirectories.includes(directory),
      ),
      ...(fileGeneration === undefined ? {} : { fileGeneration }),
    };
    for (const listener of this.listeners) listener();
  }
}

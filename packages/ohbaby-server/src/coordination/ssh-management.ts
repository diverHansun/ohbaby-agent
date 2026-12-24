import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import {
  SshWorkspacePage,
  SshRequestError,
  parseSshRequest,
  invalidateSessionTargets,
  Ssh,
  type CoreSession,
} from "ohbaby-agent";
import {
  SSH_MANAGEMENT_HEADER,
  type UiWorkspaceSelection,
  type UiSshResult,
} from "ohbaby-sdk";
import { readJsonWithLimit } from "../protocols/web/request-helpers.js";
import { toUiGlobalSession } from "../protocols/global-sessions.js";
import type { FileGenerationRegistry } from "../files/generation.js";

type Commit = (
  id: string,
  write: () => Promise<CoreSession>,
) => Promise<CoreSession>;

export function sshFailure(ctx: Context, error: unknown): Response {
  // Only these fields may leave the host. Never serialize SSH stderr, the
  // observed key, an error cause, or a failed request's validation details.
  if (
    error instanceof SshRequestError ||
    error instanceof Ssh.SshLoginError ||
    error instanceof Ssh.PreparationError
  ) {
    const { stage, code } = error;
    const message =
      error instanceof Ssh.PreparationError
        ? "SSH " + stage + " failed"
        : error.message;
    return ctx.json(
      { ok: false, error: { stage, code, message } },
      code === "SSH_MANAGEMENT_REQUIRED" ? 403 : 400,
    );
  }
  const stale =
    error instanceof Error &&
    "code" in error &&
    error.code === "WORKSPACE_MOVE_STALE";
  return ctx.json(
    {
      ok: false,
      error: {
        stage: "workspace",
        code: stale ? "WORKSPACE_MOVE_STALE" : "SSH_OPERATION_FAILED",
        message: stale
          ? "Refresh this session before editing its directories"
          : "Could not complete this SSH operation",
      },
    },
    stale ? 409 : 400,
  );
}

// This is shared across scoped instances. A page can reconnect with a new
// clientId. Another page, a transport token or a JSON-RPC client cannot
// resume a pending authentication prompt or submit an unverified directory.
export class SshManagement {
  private pages = new Map<string, SshWorkspacePage>();
  issue(): string | undefined {
    if (this.pages.size >= 64) {
      // A new HTML load must not cancel a picker or password prompt in another tab.
      const idle = [...this.pages].find(([, page]) => page.idle);
      if (!idle) return undefined;
      idle[1].close();
      this.pages.delete(idle[0]);
    }
    const key = randomUUID();
    this.pages.set(key, new SshWorkspacePage());
    return key;
  }
  close(): void {
    for (const page of this.pages.values()) page.close();
    this.pages.clear();
  }
  authorized(context: Context): boolean {
    const token = context.req.header(SSH_MANAGEMENT_HEADER);
    return !!token && this.pages.has(token);
  }
  private page(context: Context): SshWorkspacePage {
    const token = context.req.header(SSH_MANAGEMENT_HEADER);
    const page = token && this.pages.get(token);
    if (!token || !page)
      throw new SshRequestError(
        "SSH_MANAGEMENT_REQUIRED",
        "Reload this page on the local host to manage SSH connections",
      );
    this.pages.delete(token);
    this.pages.set(token, page);
    return page;
  }
  async handle(
    context: Context,
    generations: FileGenerationRegistry,
    commit: Commit,
    notify: (saved: CoreSession) => Promise<void>,
  ): Promise<Response> {
    context.header("Cache-Control", "no-store");
    try {
      const page = this.page(context);
      const body = await readJsonWithLimit(context.req.raw, 64 * 1024);
      if (!body.ok)
        return context.json(
          {
            ok: false,
            error: {
              stage: "workspace",
              code: "INVALID_SSH_REQUEST",
              message: "Invalid SSH request",
            },
          },
          body.status as 400 | 413,
        );
      const input = parseSshRequest(body.value);
      let result: UiSshResult;
      if (
        input.action === "disconnect" ||
        input.action === "resume" ||
        input.action === "update"
      ) {
        const write = await page.prepareChange(input, context.req.raw.signal);
        const id = input.sessionId;
        const { result: saved, fileGeneration } = await generations.commit(
          id,
          () => commit(id, write),
        );
        invalidateSessionTargets(id, saved.remoteWorkspace);
        try {
          await notify(saved);
        } catch {
          /* A closed subscriber cannot roll back an accepted change. */
        }
        result = {
          kind: "session",
          session: toUiGlobalSession(saved, fileGeneration),
        };
      } else {
        result = await page.request(input, context.req.raw.signal);
      }
      return context.json({ ok: true, ...result });
    } catch (error) {
      return sshFailure(context, error);
    }
  }
  async initial(
    context: Context,
    selection: UiWorkspaceSelection,
    requestId: string,
  ): Promise<UiWorkspaceSelection> {
    return this.page(context).authorizeInitial(
      selection,
      requestId,
      context.req.raw.signal,
    );
  }
}

import { homedir } from "node:os";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { Hono, type Context } from "hono";
import WebSocket, { WebSocketServer } from "ws";
import {
  isLoopbackHost,
  isUiWorkspaceSelection,
  SSH_MANAGEMENT_HEADER,
  REQUEST_DIRECTORY_HEADER,
  REQUEST_DIRECTORY_ENCODING_HEADER,
  REQUEST_DIRECTORY_ENCODING_PERCENT_UTF8,
  TERMINAL_PROTOCOL,
  TERMINAL_TOKEN_PREFIX,
  TERMINAL_SSH_PREFIX,
  TERMINAL_MAX_INPUT_BYTES,
  TERMINAL_MAX_BUFFER_BYTES,
  TERMINAL_CLOSE_CODES,
  TERMINAL_ERROR_CODES,
  type TerminalCreateRequest,
  type TerminalInfo,
  type TerminalOwner,
  type UiWorkspaceSelection,
  type TerminalServerMessage,
} from "ohbaby-sdk";
import {
  remoteFsId,
  SessionArchiveError,
  Ssh,
  SshRequestError,
} from "ohbaby-agent";
import { sshFailure } from "../../../coordination/ssh-management.js";
import { globalSessionErrorStatus } from "../../global-sessions.js";
import { isAuthorizedDaemonRequest } from "../../../auth/token.js";
import {
  isAllowedDaemonHost,
  isAllowedTerminalOrigin,
} from "../../../auth/host-check.js";
import {
  resolveWorkspaceScope,
  WorkspaceScopeError,
} from "../../../runtime/workspace-scope.js";
import { TerminalError } from "../../../terminal/errors.js";
import type {
  TerminalManager,
  TerminalLocation,
} from "../../../terminal/terminal-manager.js";
import type { NodeWebSocketTransport } from "../../../transport/node-listen.js";

interface TerminalRouteOptions {
  readonly manager: TerminalManager;
  readonly host: string;
  readonly authToken?: string;
  readonly authorizedSsh?: (token?: string) => boolean;
  readonly authorizedOwner?: (
    clientId: string | undefined,
    owner: TerminalOwner,
  ) => boolean;
  readonly resolveDraft?: (
    context: Context,
    draft: UiWorkspaceSelection,
  ) => Promise<TerminalLocation>;
  readonly createForSession?: (
    sessionId: string,
    size: TerminalCreateRequest,
    context: Context,
  ) => Promise<TerminalInfo>;
}

function ownerOf(url: string): TerminalOwner {
  const params = new URL(url, "http://localhost").searchParams;
  return {
    sessionId: params.get("sessionId") ?? undefined,
    draftId: params.get("draftId") ?? undefined,
  };
}
function canAccess(
  info: TerminalInfo | undefined,
  owner: TerminalOwner,
  manage: boolean,
  options: TerminalRouteOptions,
  clientId: string | undefined,
): boolean {
  return (
    !!info &&
    info.sessionId === owner.sessionId &&
    info.draftId === owner.draftId &&
    (info.remoteLabel === undefined ||
      (manage && (options.authorizedOwner?.(clientId, owner) ?? true)))
  );
}

function validSize(cols: unknown, rows: unknown): boolean {
  return (
    typeof cols === "number" &&
    Number.isInteger(cols) &&
    cols >= 2 &&
    cols <= 500 &&
    typeof rows === "number" &&
    Number.isInteger(rows) &&
    rows >= 1 &&
    rows <= 200
  );
}

function failure(context: Context, error: unknown): Response {
  if (
    error instanceof SshRequestError ||
    error instanceof Ssh.SshLoginError ||
    error instanceof Ssh.PreparationError
  )
    return sshFailure(context, error);
  if (error instanceof TerminalError) {
    return context.json(
      {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          ...(error.process === undefined ? {} : { process: error.process }),
        },
      },
      error.status,
    );
  }
  if (error instanceof SessionArchiveError)
    return context.json(
      { ok: false, error: { code: error.code, message: error.message } },
      globalSessionErrorStatus(error),
    );
  if (error instanceof WorkspaceScopeError) {
    return context.json(
      { ok: false, error: { code: error.code, message: error.message } },
      400,
    );
  }
  throw error;
}

export function registerTerminalRoutes(
  app: Hono,
  options: TerminalRouteOptions,
): void {
  const guard = (context: Context): Response | undefined => {
    if (!isLoopbackHost(options.host))
      return context.json(
        {
          ok: false,
          error: {
            code: TERMINAL_ERROR_CODES.LOOPBACK_ONLY,
            message: "Terminals are available only on loopback hosts",
          },
        },
        403,
      );
    if (
      !isAuthorizedDaemonRequest(
        context.req.header("authorization"),
        options.authToken,
      )
    ) {
      return context.json(
        { ok: false, error: { message: "Unauthorized" } },
        401,
      );
    }
    return undefined;
  };
  const authorized = (context: Context): boolean =>
    options.authorizedSsh?.(context.req.header(SSH_MANAGEMENT_HEADER)) ?? false;
  const requireOwner = (context: Context, owner: TerminalOwner): void => {
    if (
      options.authorizedOwner?.(
        context.req.header("x-ohbaby-client-id"),
        owner,
      ) === false
    )
      throw new TerminalError(
        TERMINAL_ERROR_CODES.NOT_FOUND,
        "Terminal owner is not active",
        404,
      );
  };
  app.get("/v1/terminals", (context) => {
    const denied = guard(context);
    if (denied) return denied;
    context.header("Cache-Control", "no-store");
    const manage = authorized(context);
    const sessions = options.manager.list();
    if (context.req.query("drafts") === "1") {
      if (!manage)
        return context.json(
          {
            ok: false,
            error: {
              code: "SSH_MANAGEMENT_REQUIRED",
              message: "This action requires a trusted page.",
            },
          },
          403,
        );
      const terminals = sessions
        .filter((item) => item.draftId)
        .map((info) => {
          const target = options.manager.get(info.id)?.target;
          if (!target) return info;
          return {
            ...info,
            deviceId: remoteFsId(target.expectedIdentity),
            target: { host: target.host, user: target.user, port: target.port },
          };
        });
      return context.json({ ok: true, terminals });
    }
    const owner = ownerOf(context.req.url);
    const clientId = context.req.header("x-ohbaby-client-id");
    if (
      clientId &&
      (owner.sessionId || owner.draftId) &&
      options.authorizedOwner?.(clientId, owner) === false
    )
      return context.json(
        {
          ok: false,
          error: {
            code: "TERMINAL_OWNER_CHANGED",
            message: "Terminal owner is not active",
          },
        },
        409,
      );
    const terminals = [...sessions, ...options.manager.history()].filter(
      (info) => canAccess(info, owner, manage, options, clientId),
    );
    return context.json({ ok: true, terminals });
  });
  app.post("/v1/terminals", async (context) => {
    const denied = guard(context);
    if (denied) return denied;
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json(
        {
          ok: false,
          error: {
            code: TERMINAL_ERROR_CODES.INVALID_REQUEST,
            message: "Expected a JSON body",
          },
        },
        400,
      );
    }
    if (
      !body ||
      typeof body !== "object" ||
      !("cols" in body) ||
      !("rows" in body) ||
      !validSize(body.cols, body.rows)
    ) {
      return context.json(
        {
          ok: false,
          error: {
            code: TERMINAL_ERROR_CODES.INVALID_REQUEST,
            message: "Expected integer cols (2–500) and rows (1–200)",
          },
        },
        400,
      );
    }
    try {
      const size = { cols: body.cols as number, rows: body.rows as number };
      if ("draft" in body || "draftId" in body) {
        const draftId = "draftId" in body ? body.draftId : undefined;
        if (
          "sessionId" in body ||
          !("draft" in body) ||
          !isUiWorkspaceSelection(body.draft) ||
          (draftId !== undefined &&
            (typeof draftId !== "string" || !draftId.trim())) ||
          !options.resolveDraft
        )
          throw new TerminalError(
            TERMINAL_ERROR_CODES.INVALID_REQUEST,
            "Invalid terminal draft.",
            400,
          );
        if (body.draft.ssh && !authorized(context))
          throw new SshRequestError(
            "SSH_MANAGEMENT_REQUIRED",
            "Reload this page on the local host to access SSH terminals.",
          );
        if (body.draft.ssh) requireOwner(context, { draftId });
        const location = await options.resolveDraft(context, body.draft);
        if (
          !!location.ssh !== !!body.draft.ssh ||
          (location.ssh && !authorized(context))
        )
          throw new TerminalError(
            TERMINAL_ERROR_CODES.INVALID_REQUEST,
            "The draft target changed.",
            409,
          );
        if (location.ssh) requireOwner(context, { draftId });
        const terminal = await options.manager.create(
          { ...location, ...size, draft: body.draft, draftId },
          true,
        );
        return context.json({ ok: true, terminal }, 201);
      }
      if ("sessionId" in body) {
        if (typeof body.sessionId !== "string" || !body.sessionId.trim())
          throw new TerminalError(
            TERMINAL_ERROR_CODES.INVALID_REQUEST,
            "Expected a nonempty sessionId",
            400,
          );
        if (!options.createForSession)
          return context.json(
            {
              ok: false,
              error: {
                code: "SESSION_CATALOG_UNAVAILABLE",
                message: "Global session catalog is not configured",
              },
            },
            501,
          );
        // A direct local caller has no Web view. The catalog handler checks
        // the resolved root again before starting any SSH terminal.
        if (context.req.header("x-ohbaby-client-id"))
          requireOwner(context, { sessionId: body.sessionId });
        const terminal = await options.createForSession(
          body.sessionId,
          size,
          context,
        );
        return context.json({ ok: true, terminal }, 201);
      }
      let requested = context.req.header(REQUEST_DIRECTORY_HEADER);
      if (
        requested !== undefined &&
        context.req.header(REQUEST_DIRECTORY_ENCODING_HEADER) ===
          REQUEST_DIRECTORY_ENCODING_PERCENT_UTF8
      ) {
        try {
          requested = decodeURIComponent(requested);
        } catch {
          return context.json(
            {
              ok: false,
              error: {
                code: "INVALID_DIRECTORY",
                message: "x-ohbaby-directory percent encoding is invalid",
              },
            },
            400,
          );
        }
      }
      const directory =
        requested === undefined
          ? homedir()
          : await resolveWorkspaceScope(requested);
      const terminal = await options.manager.create({
        directory,
        ...size,
      });
      return context.json({ ok: true, terminal }, 201);
    } catch (error) {
      return failure(context, error);
    }
  });
  app.delete("/v1/terminals/:id", async (context) => {
    const denied = guard(context);
    if (denied) return denied;
    try {
      const id = context.req.param("id");
      const terminal = options.manager.get(id) ?? options.manager.record(id);
      if (
        !canAccess(
          terminal?.info,
          ownerOf(context.req.url),
          authorized(context),
          options,
          context.req.header("x-ohbaby-client-id"),
        )
      )
        throw new TerminalError(
          TERMINAL_ERROR_CODES.NOT_FOUND,
          "Terminal not found",
          404,
        );
      await options.manager.close(id, context.req.query("force") === "1");
      return context.json({ ok: true });
    } catch (error) {
      return failure(context, error);
    }
  });
}

function bearerAuthorization(request: IncomingMessage): string | undefined {
  const offered =
    request.headers["sec-websocket-protocol"]
      ?.split(",")
      .map((value) => value.trim()) ?? [];
  const tokens = offered.filter((value) =>
    value.startsWith(TERMINAL_TOKEN_PREFIX),
  );
  if (tokens.length !== 1) return undefined;
  const encoded = tokens[0]?.slice(TERMINAL_TOKEN_PREFIX.length) ?? "";
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) return undefined;
  const decoded = Buffer.from(encoded, "base64url");
  if (decoded.toString("base64url") !== encoded) return undefined;
  return `Bearer ${decoded.toString("utf8")}`;
}

function rejectUpgrade(socket: Duplex, status: 403 | 404): void {
  socket.end(
    `HTTP/1.1 ${String(status)} ${status === 403 ? "Forbidden" : "Not Found"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

/** Snapshots are bounded by the screen; realtime output has a separate backlog cap. */
export class TerminalWebSocketViewer {
  private timeout?: NodeJS.Timeout;
  private snapshotTimeout?: NodeJS.Timeout;
  private snapshotSending = false;
  private queued: string[] = [];
  private queuedBytes = 0;
  constructor(
    private readonly socket: WebSocket,
    private readonly authorized: () => boolean = () => true,
  ) {
    socket.once("close", () => {
      clearTimeout(this.timeout);
      this.clearSnapshot();
    });
    socket.on("error", () => {
      this.boundClose();
    });
  }
  get open(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }
  get bufferedAmount(): number {
    if (!this.open) return 0;
    return (
      this.queuedBytes + (this.snapshotSending ? 0 : this.socket.bufferedAmount)
    );
  }
  send(message: TerminalServerMessage): void {
    if (!this.open) return;
    if (!this.authorized()) {
      this.close(TERMINAL_CLOSE_CODES.UNAUTHORIZED);
      return;
    }
    const encoded = JSON.stringify(message);
    if (message.type === "snapshot") {
      this.snapshotSending = true;
      this.snapshotTimeout = setTimeout(() => {
        this.close(TERMINAL_CLOSE_CODES.OVERFLOW);
      }, 10000);
      this.snapshotTimeout.unref();
      this.socket.send(encoded, (error) => {
        clearTimeout(this.snapshotTimeout);
        if (error) {
          this.clearSnapshot();
          this.socket.terminate();
          return;
        }
        if (!this.snapshotSending || !this.open) return;
        this.snapshotSending = false;
        const pending = this.queued;
        this.queued = [];
        for (const item of pending) {
          this.queuedBytes -= Buffer.byteLength(item);
          this.sendEncoded(item);
          if (this.socket.readyState !== WebSocket.OPEN) break;
        }
      });
      return;
    }
    this.sendEncoded(encoded);
  }
  private sendEncoded(encoded: string): void {
    if (!this.open) return;
    if (!this.authorized()) {
      this.close(TERMINAL_CLOSE_CODES.UNAUTHORIZED);
      return;
    }
    if (
      this.bufferedAmount + Buffer.byteLength(encoded) >
      TERMINAL_MAX_BUFFER_BYTES
    ) {
      this.close(TERMINAL_CLOSE_CODES.OVERFLOW);
      return;
    }
    if (this.snapshotSending) {
      this.queued.push(encoded);
      this.queuedBytes += Buffer.byteLength(encoded);
      return;
    }
    this.socket.send(encoded, (error) => {
      if (error) this.socket.terminate();
    });
  }
  close(code: number): void {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    // Preserve output and the final exit frame before a normal close, including
    // when the snapshot is still in ws. Overflow closes discard that backlog.
    if (
      code === TERMINAL_CLOSE_CODES.NORMAL &&
      this.snapshotSending &&
      this.open
    ) {
      for (const encoded of this.queued) {
        this.socket.send(encoded, (error) => {
          if (error) this.socket.terminate();
        });
      }
    }
    this.clearSnapshot();
    this.socket.close(code);
    this.boundClose();
  }
  private clearSnapshot(): void {
    clearTimeout(this.snapshotTimeout);
    this.snapshotSending = false;
    this.queued = [];
    this.queuedBytes = 0;
  }
  private boundClose(): void {
    // A peer that never reads the close frame must not retain a viewer indefinitely.
    this.timeout ??= setTimeout(() => {
      this.socket.terminate();
    }, 1000);
    this.timeout.unref();
  }
}

export function createTerminalWebSocketTransport(
  options: TerminalRouteOptions,
): NodeWebSocketTransport {
  const server = new WebSocketServer({
    noServer: true,
    maxPayload: TERMINAL_MAX_INPUT_BYTES,
    handleProtocols: (protocols): string | false =>
      protocols.has(TERMINAL_PROTOCOL) ? TERMINAL_PROTOCOL : false,
  });
  let stopping = false;
  let stopPromise: Promise<void> | undefined;
  return {
    handleUpgrade(request, socket, head): void {
      if (
        !isAllowedDaemonHost(request.headers.host, options.host) ||
        !isLoopbackHost(options.host) ||
        !isAllowedTerminalOrigin(request.headers.origin, options.host)
      ) {
        rejectUpgrade(socket, 403);
        return;
      }
      const match = /^\/v1\/terminals\/([^/?]+)\/attach(?:\?.*)?$/u.exec(
        request.url ?? "",
      );
      if (stopping || !match) {
        rejectUpgrade(socket, 404);
        return;
      }
      server.handleUpgrade(request, socket, head, (webSocket) => {
        const id = match[1];
        const owner = ownerOf(request.url ?? "");
        const clientId =
          new URL(request.url ?? "", "http://localhost").searchParams.get(
            "clientId",
          ) ?? undefined;
        const page = request.headers["sec-websocket-protocol"]
          ?.split(",")
          .map((value) => value.trim())
          .find((value) => value.startsWith(TERMINAL_SSH_PREFIX))
          ?.slice(TERMINAL_SSH_PREFIX.length);
        const authorized = (): boolean => {
          const terminal =
            options.manager.get(id) ?? options.manager.record(id);
          return canAccess(
            terminal?.info,
            owner,
            options.authorizedSsh?.(page) ?? false,
            options,
            clientId,
          );
        };
        const viewer = new TerminalWebSocketViewer(webSocket, authorized);
        if (
          !isAuthorizedDaemonRequest(
            bearerAuthorization(request),
            options.authToken,
          )
        ) {
          viewer.close(TERMINAL_CLOSE_CODES.UNAUTHORIZED);
          return;
        }
        if (!authorized()) {
          viewer.close(TERMINAL_CLOSE_CODES.NOT_FOUND);
          return;
        }
        // The terminal may still be logging in or change owner while we wait.
        // Ignore input before SSH is ready. A running terminal already accepts
        // keys while its initial snapshot is draining.
        void options.manager
          .ready(id)
          .then(async () => {
            if (!viewer.open) return;
            if (!authorized()) {
              viewer.close(TERMINAL_CLOSE_CODES.NOT_FOUND);
              return;
            }
            const record = options.manager.record(id);
            if (record) {
              for (const message of record.messages) viewer.send(message);
              viewer.close(TERMINAL_CLOSE_CODES.NORMAL);
              return;
            }
            const session = options.manager.get(id);
            if (session?.info.state !== "running") {
              viewer.close(TERMINAL_CLOSE_CODES.NOT_FOUND);
              return;
            }
            webSocket.once("close", () => {
              session.detach(viewer);
            });
            const attaching = session.attach(viewer, authorized);
            webSocket.on("message", (data, binary) => {
              if (!authorized()) {
                viewer.close(TERMINAL_CLOSE_CODES.UNAUTHORIZED);
                return;
              }
              if (binary || !viewer.open || !Buffer.isBuffer(data)) return;
              let message: unknown;
              try {
                message = JSON.parse(data.toString());
              } catch {
                return;
              }
              if (
                !message ||
                typeof message !== "object" ||
                !("type" in message)
              )
                return;
              if (
                message.type === "input" &&
                "data" in message &&
                typeof message.data === "string"
              ) {
                session.input(message.data);
              } else if (
                message.type === "resize" &&
                "cols" in message &&
                "rows" in message &&
                validSize(message.cols, message.rows)
              ) {
                void session
                  .resize(message.cols as number, message.rows as number)
                  .catch(() => {
                    viewer.close(TERMINAL_CLOSE_CODES.NOT_FOUND);
                  });
              }
            });
            await attaching;
          })
          .catch(() => {
            viewer.close(TERMINAL_CLOSE_CODES.NOT_FOUND);
          });
      });
    },
    stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      stopping = true;
      for (const socket of server.clients) socket.terminate();
      stopPromise = new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      return stopPromise;
    },
  };
}

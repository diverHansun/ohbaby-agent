import { createHash, randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import type { Hono } from "hono";
import { isAuthorizedDaemonRequest, matchesSecret } from "../../auth/token.js";
import type { MaintenanceAdmission } from "../../coordination/maintenance-admission.js";
import {
  isRecord,
  readJsonWithLimit,
  scheduleAfterResponse,
} from "../../protocols/web/request-helpers.js";
import type { NodeWebSocketTransport } from "../../transport/node-listen.js";

export interface SharedServiceStatus {
  readonly desktop: boolean;
  readonly foreground: boolean;
  readonly web: number;
  readonly tui: number;
  readonly reasons: readonly string[];
  readonly confirmation: string;
  readonly packageVersion: string;
}

/** The category decides what quitting does to an item. */
export interface ExitItem {
  readonly id: string;
  readonly category:
    | "runs"
    | "backgroundJobs"
    | "terminals"
    | "interactions"
    | "queued";
}

type Role = "desktop" | "foreground";
type ClientKind = "desktop" | "web" | "tui";
interface Lease {
  readonly id: string;
  readonly key: string;
  /** What this desktop was last asked to confirm. */
  shown?: {
    readonly confirmation: string;
    readonly items: ReadonlySet<string>;
  };
  close(stopped: boolean): void;
}
interface ServiceOptions {
  readonly pidToken: string;
  readonly authToken: string;
  readonly packageVersion: string;
  readonly admission: MaintenanceAdmission;
  readonly reasons: (
    includeOtherProcesses: boolean,
  ) => Promise<readonly string[]>;
  /** Resolves to a synchronous read of what is live at that very moment.
   * It returns undefined when current activity cannot be told apart. */
  readonly prepareExitItems: () => Promise<
    () => readonly ExitItem[] | undefined
  >;
  readonly closeAdmission: () => boolean;
  readonly shutdown: () => void | Promise<void>;
}

const encoder = new TextEncoder();

/** Only the two long-lived control connections keep access open. The desktop
 * renderer and browser tabs are clients, never owners of the daemon process. */
export class SharedService {
  private readonly leases = new Map<Role, Lease>();
  private readonly clients = new Map<
    AbortSignal,
    {
      readonly id: string;
      readonly kind: ClientKind;
      readonly expire: () => void;
    }
  >();
  private readonly sockets = new Map<Duplex, Role>();
  private readonly requests = new WeakMap<AbortSignal, ClientKind>();
  private readonly registrationLeases = new WeakMap<AbortSignal, Lease>();
  private readonly registrations = new Map<
    string,
    { readonly lease: Lease; readonly expire: () => void }
  >();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  constructor(private readonly options: ServiceOptions) {}

  start(): void {
    // A launcher can disappear between spawning the daemon and attaching.
    this.scheduleIdleCheck(30_000);
  }

  connected(signal: AbortSignal, id: string, expire: () => void): void {
    const kind = this.requests.get(signal) ?? "web";
    this.clients.set(signal, { id, kind, expire });
  }

  disconnected(signal: AbortSignal): void {
    this.clients.delete(signal);
  }

  // Registrations outlive streams during the reconnect grace period. An RPC
  // client can also own a session before it has opened its first stream.
  registered(signal: AbortSignal, id: string, expire: () => void): void {
    const lease = this.registrationLeases.get(signal);
    if (!lease || ![...this.leases.values()].includes(lease)) {
      expire();
      return;
    }
    this.registrations.set(id, { lease, expire });
  }

  expired(id: string): void {
    this.registrations.delete(id);
  }

  private scheduleIdleCheck(delay: number): void {
    clearTimeout(this.timer);
    if (this.stopped || this.leases.size) return;
    this.timer = setTimeout(() => {
      void this.stop("idle", new AbortController().signal).then((reasons) => {
        if (reasons.length) this.scheduleIdleCheck(1_000);
      });
    }, delay);
    this.timer.unref();
  }

  private detach(role: Role, lease: Lease): void {
    if (this.leases.get(role) !== lease) return;
    this.leases.delete(role);
    lease.close(this.stopped);
    for (const [socket, owner] of this.sockets)
      if (role === owner) socket.destroy();
    for (const [signal, client] of [...this.clients]) {
      if (
        (client.kind === "desktop") === (role === "desktop") &&
        this.clients.has(signal)
      )
        client.expire();
    }
    for (const registration of this.registrations.values()) {
      if (registration.lease === lease) registration.expire();
    }
    this.scheduleIdleCheck(400);
  }

  dispose(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const [role, lease] of this.leases) this.detach(role, lease);
  }

  private attach(role: Role, key: string, signal: AbortSignal): Response {
    if (this.leases.has(role))
      return Response.json(
        {
          ok: false,
          alreadyRunning: true,
          packageVersion: this.options.packageVersion,
          protocol: 1,
        },
        { status: 409 },
      );
    const id = randomUUID();
    let lease: Lease;
    const detach = (): void => {
      this.detach(role, lease);
    };
    const body = new ReadableStream<Uint8Array>({
      start: (controller): void => {
        const timer = setInterval(() => {
          controller.enqueue(encoder.encode("\n"));
        }, 15_000);
        timer.unref();
        lease = {
          key,
          id,
          close(stopped): void {
            clearInterval(timer);
            signal.removeEventListener("abort", detach);
            try {
              if (stopped)
                controller.enqueue(encoder.encode('{"stopped":true}\n'));
              controller.close();
            } catch {
              /* the socket already closed */
            }
          },
        };
        clearTimeout(this.timer);
        this.leases.set(role, lease);
        controller.enqueue(
          encoder.encode(
            JSON.stringify({
              ok: true,
              protocol: 1,
              packageVersion: this.options.packageVersion,
            }) + "\n",
          ),
        );
        if (signal.aborted) detach();
        else signal.addEventListener("abort", detach, { once: true });
      },
      cancel: detach,
    });
    return new Response(body, {
      headers: {
        "content-type": "application/x-ndjson",
        "cache-control": "no-store",
      },
    });
  }

  private snapshot(reasons: readonly string[]): SharedServiceStatus {
    const ids = (kind: ClientKind): string[] =>
      [
        ...new Set(
          [...this.clients.values()]
            .filter((client) => client.kind === kind)
            .map((client) => client.id),
        ),
      ].sort();
    const web = ids("web"),
      tui = ids("tui");
    const desktop = this.leases.get("desktop")?.id;
    const foreground = this.leases.get("foreground")?.id;
    const confirmation = createHash("sha256")
      .update(
        JSON.stringify([
          this.options.pidToken,
          desktop,
          foreground,
          web,
          tui,
          [...reasons].sort(),
        ]),
      )
      .digest("hex");
    return {
      desktop: !!desktop,
      foreground: !!foreground,
      web: web.length,
      tui: tui.length,
      reasons,
      confirmation,
      packageVersion: this.options.packageVersion,
    };
  }

  private async stop(
    mode: "manual" | "maintenance" | "update" | "idle",
    signal: AbortSignal,
    confirmation?: string,
  ): Promise<readonly string[]> {
    const options = this.options;
    const reasons = await options.admission.check(
      signal,
      async () => {
        const status = this.snapshot(
          await options.reasons(mode === "maintenance" || mode === "update"),
        );
        if (mode === "idle" && this.leases.size)
          return ["The service is in use."];
        if (mode === "maintenance" && status.desktop)
          return ["The ohbaby desktop app is running. Quit it and try again."];
        if (mode === "update" && !status.desktop)
          return ["The desktop app is no longer connected."];
        if (mode !== "manual" && status.reasons.length) return status.reasons;
        const needsConfirmation =
          mode === "manual"
            ? status.desktop || status.tui > 0 || status.reasons.length > 0
            : mode === "update" &&
              (status.foreground || status.web > 0 || status.tui > 0);
        if (
          (needsConfirmation || confirmation !== undefined) &&
          status.confirmation !== confirmation
        )
          return [
            "Service activity or connections changed. Check again before stopping.",
          ];
        return [];
      },
      () => this.closeAdmission(),
    );
    if (!reasons.length) this.shutdown();
    return reasons;
  }

  private closeAdmission(): boolean {
    const accepted = this.options.closeAdmission();
    // A refusal means that something else is already stopping the service.
    this.stopped = true;
    return accepted;
  }

  private shutdown(): void {
    this.dispose();
    scheduleAfterResponse(this.options.shutdown);
  }

  /** The last frontend cannot silently end work or a PTY. It may only stop
   * what the user was last shown, so anything new is asked about again. */
  private async releaseLastDesktop(
    lease: Lease,
    signal: AbortSignal,
    confirmation?: string,
  ): Promise<Response> {
    const { admission, reasons, prepareExitItems } = this.options;
    const key = ({ category, id }: ExitItem): string =>
      `${category}\u0000${id}`;
    const seen = matchesSecret(confirmation, lease.shown?.confirmation)
      ? lease.shown?.items
      : undefined;
    // Every request starts a new round. A failed check voids the answer too.
    lease.shown = undefined;
    let items: readonly ExitItem[] | undefined;
    const review = await admission.review(
      signal,
      async () => ({
        reasons: await reasons(false),
        readItems: await prepareExitItems(),
      }),
      ({ readItems }) => {
        // Queued messages and jobs start on their own, even while admission is
        // paused. Never yield between this read and closing admission.
        items = readItems();
        return (
          this.leases.get("desktop") === lease &&
          !!items?.every((item) => seen?.has(key(item))) &&
          this.closeAdmission()
        );
      },
    );
    if (review.accepted) this.shutdown();
    if (this.stopped) return Response.json({ ok: true, stopping: true });
    const failed = "failure" in review;
    const busy = {
      ok: false,
      busy: true,
      reasons: failed ? [review.failure] : review.value.reasons,
    };
    if (failed || !items || this.leases.get("desktop") !== lease)
      return Response.json({ ...busy, checkFailed: true }, { status: 409 });
    const unique = new Map(items.map((item) => [key(item), item.category]));
    const impact: Record<ExitItem["category"], number> = {
      runs: 0,
      backgroundJobs: 0,
      terminals: 0,
      interactions: 0,
      queued: 0,
    };
    for (const category of unique.values()) impact[category] += 1;
    lease.shown = {
      confirmation: randomUUID(),
      items: new Set(unique.keys()),
    };
    return Response.json(
      {
        ...busy,
        confirmation: lease.shown.confirmation,
        ...(confirmation === undefined ? {} : { changed: true }),
        impact,
      },
      { status: 409 },
    );
  }

  private desktop(header?: string): boolean {
    return matchesSecret(header, this.leases.get("desktop")?.key);
  }

  wrapWebSocket(transport: NodeWebSocketTransport): NodeWebSocketTransport {
    return {
      handleUpgrade: (request, socket, head): void => {
        const key = request.headers["x-ohbaby-desktop-key"];
        const owner =
          typeof key === "string" && this.desktop(key)
            ? "desktop"
            : "foreground";
        if (
          this.stopped ||
          !this.leases.has(owner) ||
          (key && owner !== "desktop")
        ) {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          return;
        }
        this.sockets.set(socket, owner);
        socket.once("close", () => this.sockets.delete(socket));
        transport.handleUpgrade(request, socket, head);
      },
      stop: () => transport.stop(),
    };
  }

  mount(app: Hono): void {
    const options = this.options;
    app.post("/api/service/:action", async (c) => {
      if (
        !isAuthorizedDaemonRequest(
          c.req.header("authorization"),
          options.authToken,
        )
      )
        return c.json({ ok: false }, 401);
      const parsed = await readJsonWithLimit(c.req.raw);
      if (!parsed.ok || !isRecord(parsed.value))
        return c.json({ ok: false }, 400);
      const body = parsed.value;
      if (
        !matchesSecret(
          typeof body.pidToken === "string" ? body.pidToken : undefined,
          options.pidToken,
        )
      )
        return c.json(
          { ok: false, reasons: ["The daemon identity changed."] },
          409,
        );
      const action = c.req.param("action");
      const { role } = body;
      const key =
        typeof body.key === "string" && /^[a-f0-9]{64}$/.test(body.key)
          ? body.key
          : undefined;
      const confirmation =
        typeof body.confirmation === "string" ? body.confirmation : undefined;
      if (action === "status") {
        const exiting = body.mode === "desktop-exit";
        if (exiting && !key) return c.json({ ok: false }, 400);
        const status = this.snapshot(
          await options.reasons(body.mode === "update"),
        );
        // A desktop that lost its answer learns whether it is still attached.
        // False says nothing about whether the service is stopping.
        return c.json(
          exiting ? { ...status, desktopAttached: this.desktop(key) } : status,
        );
      }
      if (action === "stop") {
        const mode = body.mode;
        if (mode !== "manual" && mode !== "maintenance" && mode !== "update")
          return c.json({ ok: false }, 400);
        if (
          mode === "update" &&
          !this.desktop(c.req.header("x-ohbaby-desktop-key"))
        )
          return c.json({ ok: false }, 403);
        const reasons = await this.stop(mode, c.req.raw.signal, confirmation);
        return reasons.length
          ? c.json({ ok: false, reasons }, 409)
          : c.json({ ok: true });
      }
      if ((role !== "desktop" && role !== "foreground") || !key)
        return c.json({ ok: false }, 400);
      if (action === "release") {
        const current = this.leases.get(role);
        if (!current || !matchesSecret(key, current.key))
          return c.json({ ok: false }, 403);
        if (role === "desktop" && !this.leases.has("foreground"))
          return this.releaseLastDesktop(
            current,
            c.req.raw.signal,
            confirmation,
          );
        this.detach(role, current);
        return c.json({ ok: true, detached: true });
      }
      if (
        action !== "attach" ||
        body.protocol !== 1 ||
        body.packageVersion !== options.packageVersion ||
        this.stopped
      )
        return c.json({ ok: false }, 409);
      // Only this refusal passes by itself.
      if (options.admission.isPaused)
        return c.json({ ok: false, checking: true }, 409);
      return this.attach(role, key, c.req.raw.signal);
    });

    app.use("*", async (c, next) => {
      const { path } = c.req;
      const remoteTui = c.req.header("x-ohbaby-client-kind") === "tui";
      if ((path === "/api/health" && !remoteTui) || path === "/v1/connections")
        return next();
      // Old shutdown routes must not bypass the shared service's recheck.
      if (path === "/api/shutdown" || path === "/api/shutdown/idle")
        return c.json(
          {
            ok: false,
            reasons: ["Use ohbaby serve stop to stop the shared service."],
          },
          409,
        );
      const key = c.req.header("x-ohbaby-desktop-key");
      const desktop = this.desktop(key);
      if (!desktop && (key !== undefined || !this.leases.has("foreground")))
        return c.text(
          "Run ohbaby serve to enable Web and remote TUI access.",
          403,
          { "cache-control": "no-store" },
        );
      if (path === "/api/health") return next();
      const tui =
        path === "/api/events" || path.startsWith("/api/rpc") || remoteTui;
      if (tui && c.req.header("x-ohbaby-version") !== options.packageVersion)
        return c.json(
          {
            ok: false,
            error: {
              message: "Update the remote TUI to match the daemon version.",
            },
          },
          409,
        );
      const owner = desktop ? "desktop" : "foreground";
      const lease = this.leases.get(owner);
      if (lease && (path === "/api/rpc" || path === "/v1/clients"))
        this.registrationLeases.set(c.req.raw.signal, lease);
      if (path === "/api/events" || path === "/v1/events") {
        if (options.admission.isPaused) return c.json({ ok: false }, 503);
        const signal = c.req.raw.signal;
        this.requests.set(signal, desktop ? "desktop" : tui ? "tui" : "web");
        await next();
        // Loading a workspace can finish after the command that admitted
        // this stream has exited, even if another terminal has since joined.
        if (this.leases.get(owner) !== lease)
          this.clients.get(signal)?.expire();
        return;
      }
      return next();
    });
  }
}

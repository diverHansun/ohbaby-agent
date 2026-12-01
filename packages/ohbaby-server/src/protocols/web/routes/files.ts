import path from "node:path";
import type { Context, Hono } from "hono";
import {
  FILE_ERROR_CODES,
  FILE_GENERATION_HEADER,
  FILE_MTIME_HEADER,
  FILE_SIZE_HEADER,
  isFileRoot,
  isValidFilePath,
  type DirectoryListing,
  type ExternalOpenAppId,
  type FileContentResult,
  type FileRoot,
  type UiSessionFileScope,
  type WatchSyncResult,
  type WatchTarget,
} from "ohbaby-sdk";
import {
  parseSessionQuery,
  sessionFilesForClient,
} from "../../../coordination/session-access.js";
import { asFileError, fileError } from "../../../files/errors.js";
import type { ExternalOpenService } from "../../../files/external-open.js";
import {
  contentDisposition,
  listDirectory,
  openDownload,
  readPreview,
} from "../../../files/file-browser.js";
import type { FileWatchManager } from "../../../files/file-watch-manager.js";
import type { FileGenerationRegistry } from "../../../files/generation.js";
import {
  parseRelativePath,
  resolveDirectory,
  resolveEntry,
  resolveScratchRoot,
  resolveWorkspaceRoot,
  sameFile,
  scratchDisplayPath,
  type ResolvedRoot,
} from "../../../files/path-guard.js";
import { isRecord, readJsonWithLimit } from "../request-helpers.js";
import type { DaemonRouteContext } from "./context.js";

export interface FileRouteDeps {
  readonly generations: FileGenerationRegistry;
  readonly watches: FileWatchManager;
  readonly externalOpen: ExternalOpenService;
  /** False unless the daemon listens on loopback only. */
  readonly allowExternalOpen: boolean;
  /** The root session's authoritative workspace binding. */
  readonly workspaceOf?: (sessionId: string) => string | null;
}

const FILE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

const OPEN_TARGETS: readonly ExternalOpenAppId[] = [
  "vscode",
  "grok-build",
  "reveal",
];

/** Typed Files failures get their status; binding failures keep the app's mapping. */
function failure(context: Context, error: unknown): Response {
  const typed = asFileError(error);
  if (typed)
    return context.json(
      {
        ok: false,
        error: { code: typed.code, message: typed.message, ...typed.details },
      },
      typed.status,
    );
  throw error;
}

function parseRoot(value: string | undefined): FileRoot {
  if (value === undefined || value === "") return "session";
  if (!isFileRoot(value))
    throw fileError(
      FILE_ERROR_CODES.INVALID_FILE_PATH,
      "root must be workspace or session",
    );
  return value;
}

function requireGeneration(raw: Record<string, string | undefined>): string {
  const generation = raw.fileGeneration;
  if (!generation)
    throw Object.assign(new Error("fileGeneration is required"), {
      code: "INVALID_SESSION_QUERY",
    });
  return generation;
}

export function registerFileRoutes(
  app: Hono,
  ctx: DaemonRouteContext,
  deps: FileRouteDeps,
): void {
  /** Physical root for this request; absent only for a never-created scratch. */
  const rootFor = async (
    sessionId: string,
    root: FileRoot,
    workspace: string | null,
  ): Promise<ResolvedRoot | undefined> => {
    if (root === "session") return resolveScratchRoot(sessionId);
    if (workspace === null)
      throw fileError(
        FILE_ERROR_CODES.WORKSPACE_NOT_BOUND,
        "This session is not bound to a workspace",
      );
    return resolveWorkspaceRoot(workspace);
  };

  const begin = (
    context: Context,
  ):
    | { readonly response: Response }
    | {
        readonly clientId: string;
        readonly raw: Record<string, string | undefined>;
        readonly query: ReturnType<typeof parseSessionQuery>;
      } => {
    context.header("Cache-Control", "no-store");
    context.header("X-Content-Type-Options", "nosniff");
    const authorization = ctx.authorizePromptMutation(context);
    if ("response" in authorization) return authorization;
    const raw: Record<string, string | undefined> = context.req.query();
    const query = parseSessionQuery({
      runtimeEpoch: raw.runtimeEpoch,
      sessionId: context.req.param("id"),
      bindingGeneration: Number(raw.bindingGeneration),
    });
    return { clientId: authorization.clientId, raw, query };
  };

  const access = <T>(
    clientId: string,
    query: ReturnType<typeof parseSessionQuery>,
    fileGeneration: string | undefined,
    run: (
      check: () => Promise<void>,
      workspace: string | null,
      generation: string,
    ) => Promise<T>,
    discard?: (result: T) => void | Promise<void>,
  ): Promise<T> =>
    sessionFilesForClient({
      backend: ctx.options.backend,
      views: ctx.clientViews,
      clientId,
      epoch: ctx.permissionEpoch,
      query,
      fileGeneration,
      generations: deps.generations,
      run: (check, generation, sessionWorkspace) =>
        run(
          check,
          deps.workspaceOf
            ? deps.workspaceOf(query.sessionId)
            : sessionWorkspace,
          generation,
        ),
      discard,
    });

  // Authoritative Files context; the only read that does not need a generation.
  app.get("/v1/sessions/:id/files/scope", async (context) => {
    const request = begin(context);
    if ("response" in request) return request.response;
    try {
      const sessionId = request.query.sessionId;
      const scope = await access(
        request.clientId,
        request.query,
        undefined,
        async (
          _check,
          workspaceDirectory,
          fileGeneration,
        ): Promise<UiSessionFileScope> => {
          const scratch = await resolveScratchRoot(sessionId);
          return {
            sessionId,
            workspaceBound: workspaceDirectory !== null,
            workspaceDirectory,
            fileGeneration,
            sessionRootPath: scratch?.path ?? scratchDisplayPath(sessionId),
          };
        },
      );
      context.header(FILE_GENERATION_HEADER, scope.fileGeneration);
      return context.json({ ok: true, ...scope });
    } catch (error) {
      return failure(context, error);
    }
  });

  app.get("/v1/sessions/:id/files", async (context) => {
    const request = begin(context);
    if ("response" in request) return request.response;
    try {
      const fileGeneration = requireGeneration(request.raw);
      const root = parseRoot(request.raw.root);
      const dir = parseRelativePath(request.raw.dir ?? "", true);
      const sessionId = request.query.sessionId;
      const listing = await access(
        request.clientId,
        request.query,
        fileGeneration,
        async (_check, workspace): Promise<DirectoryListing> => {
          const workspaceBound = workspace !== null;
          const resolved = await rootFor(sessionId, root, workspace);
          if (!resolved && dir !== "")
            throw fileError(FILE_ERROR_CODES.FILE_NOT_FOUND, "File not found");
          const read = resolved
            ? await listDirectory(resolved, dir, context.req.raw.signal)
            : { entries: [], truncated: false };
          const rootPath = resolved?.path ?? scratchDisplayPath(sessionId);
          return {
            root,
            dir,
            workspaceBound,
            fileGeneration,
            rootLabel: root === "session" ? "Session" : path.basename(rootPath),
            rootPath,
            entries: read.entries,
            truncated: read.truncated,
          };
        },
      );
      context.header(FILE_GENERATION_HEADER, fileGeneration);
      return context.json({ ok: true, ...listing });
    } catch (error) {
      return failure(context, error);
    }
  });

  app.get("/v1/sessions/:id/files/content", async (context) => {
    const request = begin(context);
    if ("response" in request) return request.response;
    try {
      const fileGeneration = requireGeneration(request.raw);
      const root = parseRoot(request.raw.root);
      const relative = parseRelativePath(request.raw.path ?? "", false);
      const sessionId = request.query.sessionId;
      const missing = (): never => {
        throw fileError(FILE_ERROR_CODES.FILE_NOT_FOUND, "File not found");
      };
      if (request.raw.download === "1") {
        const download = await access(
          request.clientId,
          request.query,
          fileGeneration,
          async (check, workspace) => {
            const resolved =
              (await rootFor(sessionId, root, workspace)) ?? missing();
            return openDownload(
              resolved,
              relative,
              check,
              context.req.raw.signal,
            );
          },
          (prepared) => prepared.stream.cancel(),
        );
        context.header(FILE_GENERATION_HEADER, fileGeneration);
        context.header(FILE_SIZE_HEADER, String(download.size));
        context.header(FILE_MTIME_HEADER, String(download.modifiedAt));
        context.header("Content-Type", "application/octet-stream");
        context.header("Content-Length", String(download.size));
        context.header(
          "Content-Disposition",
          contentDisposition(path.posix.basename(relative)),
        );
        return context.body(download.stream);
      }
      const preview = await access(
        request.clientId,
        request.query,
        fileGeneration,
        async (_check, workspace) => {
          const resolved =
            (await rootFor(sessionId, root, workspace)) ?? missing();
          return readPreview(resolved, relative, context.req.raw.signal);
        },
      );
      context.header(FILE_GENERATION_HEADER, fileGeneration);
      if (preview.kind === "image") {
        context.header("Content-Type", preview.mimeType);
        context.header(FILE_SIZE_HEADER, String(preview.size));
        context.header(FILE_MTIME_HEADER, String(preview.modifiedAt));
        return context.body(preview.bytes);
      }
      const body: FileContentResult = {
        ...preview,
        path: relative,
        fileGeneration,
      };
      return context.json({ ok: true, ...body });
    } catch (error) {
      return failure(context, error);
    }
  });

  app.put("/v1/sessions/:id/files/watch", async (context) => {
    const request = begin(context);
    if ("response" in request) return request.response;
    try {
      const fileGeneration = requireGeneration(request.raw);
      const parsed = await readJsonWithLimit(context.req.raw);
      if (!parsed.ok)
        return context.json(
          { ok: false, error: { message: parsed.message } },
          parsed.status === 413 ? 413 : 400,
        );
      const body = isRecord(parsed.value) ? parsed.value : {};
      if (
        !Number.isSafeInteger(body.revision) ||
        (body.revision as number) < 1 ||
        !Array.isArray(body.watches) ||
        !body.watches.every(
          (item) =>
            isRecord(item) &&
            isFileRoot(item.root) &&
            typeof item.dir === "string",
        )
      )
        return context.json(
          {
            ok: false,
            error: {
              code: FILE_ERROR_CODES.INVALID_WATCH_REQUEST,
              message:
                "Expected a positive revision and watches of { root, dir }",
            },
          },
          400,
        );
      const all = (body.watches as WatchTarget[]).map(({ root, dir }) => ({
        root,
        dir,
      }));
      const sessionId = request.query.sessionId;
      const result = await access(
        request.clientId,
        request.query,
        fileGeneration,
        (check, workspace): Promise<WatchSyncResult> =>
          deps.watches.sync({
            clientId: request.clientId,
            bindingGeneration: request.query.bindingGeneration,
            sessionId,
            fileGeneration,
            revision: body.revision as number,
            // The limit counts every requested entry; invalid ones are rejected per entry.
            watches: all,
            resolve: async (target) => {
              if (!isValidFilePath(target.dir, true))
                throw fileError(
                  FILE_ERROR_CODES.INVALID_FILE_PATH,
                  "Invalid directory",
                );
              const resolved = await rootFor(sessionId, target.root, workspace);
              if (!resolved) {
                if (target.dir === "") return "missing";
                throw fileError(
                  FILE_ERROR_CODES.FILE_NOT_FOUND,
                  "Directory not found",
                );
              }
              return (await resolveDirectory(resolved, target.dir)).physical;
            },
            assertLive: check,
          }),
      );
      context.header(FILE_GENERATION_HEADER, fileGeneration);
      return context.json({ ok: true, ...result });
    } catch (error) {
      return failure(context, error);
    }
  });

  app.post("/v1/sessions/:id/files/open", async (context) => {
    if (!deps.allowExternalOpen) {
      return externalOpenDenied(
        ctx.isAuthorized(context.req.header("authorization")),
      );
    }
    const request = begin(context);
    if ("response" in request) return request.response;
    try {
      const fileGeneration = requireGeneration(request.raw);
      const parsed = await readJsonWithLimit(context.req.raw);
      if (!parsed.ok)
        return context.json(
          { ok: false, error: { message: parsed.message } },
          parsed.status === 413 ? 413 : 400,
        );
      const body = isRecord(parsed.value) ? parsed.value : {};
      if (
        typeof body.target !== "string" ||
        !OPEN_TARGETS.includes(body.target as ExternalOpenAppId)
      )
        throw fileError(
          FILE_ERROR_CODES.OPEN_TARGET_UNAVAILABLE,
          "Unknown external application",
        );
      if (!isFileRoot(body.root))
        throw fileError(
          FILE_ERROR_CODES.INVALID_FILE_PATH,
          "root must be workspace or session",
        );
      const root = body.root;
      const relative = parseRelativePath(body.path, true);
      const sessionId = request.query.sessionId;
      await access(
        request.clientId,
        request.query,
        fileGeneration,
        async (check, workspace) => {
          const resolved = await rootFor(sessionId, root, workspace);
          if (!resolved)
            throw fileError(FILE_ERROR_CODES.FILE_NOT_FOUND, "File not found");
          const entry = await resolveEntry(resolved, relative);
          await deps.externalOpen.open({
            target: body.target as ExternalOpenAppId,
            physicalPath: entry.physical,
            isDirectory: entry.stats.isDirectory(),
            // The GUI process re-resolves the path itself; check it just before.
            beforeSpawn: async () => {
              await check();
              const again = await resolveEntry(resolved, relative);
              await check();
              if (
                again.physical !== entry.physical ||
                !sameFile(again.stats, entry.stats)
              )
                throw fileError(
                  FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
                  "Path changed before it could be opened",
                );
            },
          });
        },
      );
      context.header(FILE_GENERATION_HEADER, fileGeneration);
      return context.json({ ok: true });
    } catch (error) {
      return failure(context, error);
    }
  });
}

export function externalOpenGate(
  authorized: boolean,
  allowExternalOpen: boolean,
): Response | undefined {
  return authorized && allowExternalOpen
    ? undefined
    : externalOpenDenied(authorized);
}

function externalOpenDenied(authorized: boolean): Response {
  if (!authorized)
    return Response.json(
      { ok: false, error: { message: "Unauthorized" } },
      { status: 401, headers: FILE_HEADERS },
    );
  return Response.json(
    {
      ok: false,
      error: {
        code: FILE_ERROR_CODES.EXTERNAL_OPEN_LOOPBACK_ONLY,
        message: "External apps can be opened only on loopback hosts",
      },
    },
    { status: 403, headers: FILE_HEADERS },
  );
}

/** Daemon-wide editor detection shared by every instance (loopback only). */
export function registerOpenTargetsRoute(
  app: Hono,
  options: {
    readonly isAuthorized: (authorization: string | undefined) => boolean;
    readonly allowExternalOpen: boolean;
    readonly externalOpen: ExternalOpenService;
  },
): void {
  app.get("/v1/files/open-targets", async (context) => {
    context.header("Cache-Control", "no-store");
    context.header("X-Content-Type-Options", "nosniff");
    const denied = externalOpenGate(
      options.isAuthorized(context.req.header("authorization")),
      options.allowExternalOpen,
    );
    if (denied) return denied;
    return context.json({
      ok: true,
      ...(await options.externalOpen.capabilities()),
    });
  });
}

import path from "node:path";
import type { Context, Hono } from "hono";
import {
  Ssh,
  SshRequestError,
  type RemoteSessionWorkspace,
} from "ohbaby-agent";
import { sshFailure } from "../../../coordination/ssh-management.js";
import {
  listRemote,
  previewRemote,
  remoteScope,
  type RemoteFileAccess,
} from "../../../files/remote-browser.js";
import {
  FILE_ERROR_CODES,
  FILE_DRAFT_HEADER,
  isUiWorkspaceSelection,
  type UiWorkspaceSelection,
  FILE_GENERATION_HEADER,
  FILE_MTIME_HEADER,
  FILE_SIZE_HEADER,
  FILE_WORKSPACE_HEADER,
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
import type {
  FileGenerationRegistry,
  FileWorkspaces,
} from "../../../files/generation.js";
import {
  parseAbsolutePath,
  parseRelativePath,
  resolveDirectory,
  resolveEntry,
  resolveHostFile,
  resolveScratchRoot,
  resolveWorkspaceRoot,
  sameFile,
  scratchDisplayPath,
  type ResolvedRoot,
} from "../../../files/path-guard.js";
import { isRecord, readJsonWithLimit } from "../request-helpers.js";
import type { DaemonRouteContext } from "./context.js";

interface SidebarSelection extends FileWorkspaces {
  readonly remoteWorkspace?: RemoteSessionWorkspace;
  readonly check: () => void;
}

interface FileRequest {
  readonly context: Context;
  readonly clientId: string;
  readonly raw: Record<string, string | undefined>;
  readonly query: ReturnType<typeof parseSessionQuery>;
}

export interface FileRouteDeps {
  readonly resolveSidebar?: (
    context: Context,
    owner: string | UiWorkspaceSelection,
  ) => Promise<SidebarSelection>;
  readonly generations: FileGenerationRegistry;
  readonly watches: FileWatchManager;
  readonly externalOpen: ExternalOpenService;
  /** False unless the daemon listens on loopback only. */
  readonly allowExternalOpen: boolean;
  /** The root session's authoritative workspace binding. */
  readonly workspaceOf?: (sessionId: string) => FileWorkspaces;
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
  if (
    error instanceof SshRequestError ||
    error instanceof Ssh.SshLoginError ||
    error instanceof Ssh.PreparationError
  )
    return sshFailure(context, error);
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
  return requireRoot(value);
}

function requireRoot(value: unknown): FileRoot {
  if (!isFileRoot(value))
    throw fileError(
      FILE_ERROR_CODES.INVALID_FILE_PATH,
      "root must be workspace or session",
    );
  return value;
}

type FileAddress =
  | {
      readonly root: FileRoot;
      readonly relative: string;
      readonly workspace?: unknown;
    }
  | { readonly absolutePath: string };

function parseHostPath(
  input: Readonly<Record<string, unknown>>,
  allowExternalOpen: boolean,
): string | undefined {
  if (!("absolutePath" in input)) return undefined;
  if ("root" in input || "path" in input || "workspace" in input)
    throw fileError(
      FILE_ERROR_CODES.INVALID_FILE_PATH,
      "absolutePath cannot be combined with root, path or workspace",
    );
  if (!allowExternalOpen)
    throw fileError(
      FILE_ERROR_CODES.EXTERNAL_OPEN_LOOPBACK_ONLY,
      "Absolute paths can be read only on loopback hosts",
    );
  return parseAbsolutePath(input.absolutePath);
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
    selection: FileWorkspaces,
    requested?: unknown,
  ): Promise<ResolvedRoot | undefined> => {
    if (
      requested !== undefined &&
      (root !== "workspace" ||
        typeof requested !== "string" ||
        requested === "")
    )
      throw fileError(
        FILE_ERROR_CODES.INVALID_FILE_PATH,
        "workspace requires a selected directory and root=workspace",
      );
    if (root === "session") return resolveScratchRoot(sessionId);
    if (selection.workspaceDirectory === null)
      throw fileError(
        FILE_ERROR_CODES.WORKSPACE_NOT_BOUND,
        "This session is not bound to a workspace",
      );
    // Compare against the saved selection before touching the filesystem.
    const workspace = requested ?? selection.workspaceDirectory;
    if (
      workspace !== selection.workspaceDirectory &&
      !selection.additionalWorkspaceDirectories.includes(workspace)
    )
      throw fileError(
        FILE_ERROR_CODES.WORKSPACE_NOT_SELECTED,
        "This workspace is not selected for the session",
      );
    const resolved = await resolveWorkspaceRoot(workspace);
    // Stored roots are canonical. A replacement symlink must not redirect a grant.
    if (path.relative(workspace, resolved.path) !== "")
      throw fileError(
        FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
        "Workspace root changed",
      );
    return resolved;
  };

  const fileFor = async (
    sessionId: string,
    selection: FileWorkspaces,
    address: FileAddress,
  ): ReturnType<typeof resolveHostFile> => {
    if ("absolutePath" in address) return resolveHostFile(address.absolutePath);
    const root = await rootFor(
      sessionId,
      address.root,
      selection,
      address.workspace,
    );
    if (!root)
      throw fileError(FILE_ERROR_CODES.FILE_NOT_FOUND, "File not found");
    return { root, relative: address.relative };
  };

  const begin = (
    context: Context,
  ): { readonly response: Response } | FileRequest => {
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
    return { context, clientId: authorization.clientId, raw, query };
  };

  const access = async <T>(
    { context, clientId, query }: FileRequest,
    fileGeneration: string | undefined,
    run: (
      check: () => Promise<void>,
      workspaces: FileWorkspaces,
      generation: string,
      remote?: RemoteFileAccess,
      draft?: boolean,
    ) => Promise<T>,
    discard?: (result: T) => void | Promise<void>,
  ): Promise<T> => {
    const raw = context.req.header(FILE_DRAFT_HEADER);
    let draft: UiWorkspaceSelection | undefined;
    if (raw !== undefined) {
      let selection: unknown;
      try {
        selection = JSON.parse(decodeURIComponent(raw));
      } catch {
        /* rejected below */
      }
      if (!isUiWorkspaceSelection(selection))
        throw fileError("INVALID_FILE_PATH", "Invalid draft workspace");
      draft = selection;
    }
    return sessionFilesForClient({
      backend: ctx.options.backend,
      views: ctx.clientViews,
      clientId,
      epoch: ctx.permissionEpoch,
      query,
      draft,
      fileGeneration,
      generations: deps.generations,
      run: async (check, generation, sessionWorkspace, remote) => {
        if (!draft && !remote)
          return run(
            check,
            deps.workspaceOf?.(query.sessionId) ?? {
              workspaceDirectory: sessionWorkspace,
              additionalWorkspaceDirectories: [],
            },
            generation,
          );
        if (!deps.resolveSidebar)
          throw fileError(
            "FILE_ACCESS_DENIED",
            "Files are unavailable for this selection",
          );
        const selection = await deps.resolveSidebar(
          context,
          draft ?? query.sessionId,
        );
        if (
          !!selection.remoteWorkspace !== remote ||
          selection.remoteWorkspace?.disconnected
        )
          throw fileError(
            "FILE_ACCESS_DENIED",
            "This SSH workspace is unavailable",
          );
        const guarded = async (): Promise<void> => {
          await check();
          selection.check();
        };
        await guarded();
        const {
          workspaceDirectory,
          additionalWorkspaceDirectories,
          remoteWorkspace,
        } = selection;
        // Never serialize internal SSH targets, identities or permission proofs.
        return run(
          guarded,
          { workspaceDirectory, additionalWorkspaceDirectories },
          generation,
          remoteWorkspace && {
            remote: remoteWorkspace,
            sessionId: draft ? undefined : query.sessionId,
            check: selection.check,
            signal: context.req.raw.signal,
          },
          !!draft,
        );
      },
      discard,
    });
  };

  // Authoritative Files context; the only read that does not need a generation.
  app.get("/v1/sessions/:id/files/scope", async (context) => {
    const request = begin(context);
    if ("response" in request) return request.response;
    try {
      const sessionId = request.query.sessionId;
      const scope = await access(
        request,
        undefined,
        async (
          _check,
          workspaces,
          fileGeneration,
          remote,
          draft,
        ): Promise<UiSessionFileScope> => {
          const scratch =
            remote || draft ? undefined : await resolveScratchRoot(sessionId);
          return {
            sessionId,
            workspaceBound: workspaces.workspaceDirectory !== null,
            ...workspaces,
            fileGeneration,
            ...(remote
              ? remoteScope(remote)
              : {
                  sessionRootPath: draft
                    ? ""
                    : (scratch?.path ?? (await scratchDisplayPath(sessionId))),
                }),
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
        request,
        fileGeneration,
        async (
          _check,
          selection,
          _generation,
          remote,
          draft,
        ): Promise<DirectoryListing> => {
          if (remote)
            return listRemote(
              remote,
              root,
              request.raw.workspace,
              dir,
              fileGeneration,
            );
          if (draft && root !== "workspace")
            throw fileError(
              "FILE_ACCESS_DENIED",
              "Drafts have no session files",
            );
          const workspaceBound = selection.workspaceDirectory !== null;
          const resolved = await rootFor(
            sessionId,
            root,
            selection,
            request.raw.workspace,
          );
          if (!resolved && dir !== "")
            throw fileError(FILE_ERROR_CODES.FILE_NOT_FOUND, "File not found");
          const read = resolved
            ? await listDirectory(resolved, dir, context.req.raw.signal)
            : { entries: [], truncated: false };
          const rootPath =
            resolved?.path ?? (await scratchDisplayPath(sessionId));
          return {
            root,
            dir,
            workspaceBound,
            ...(root === "workspace" ? { workspace: rootPath } : {}),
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
      const absolutePath = parseHostPath(request.raw, deps.allowExternalOpen);
      const address: FileAddress = absolutePath
        ? { absolutePath }
        : {
            root: parseRoot(request.raw.root),
            workspace: request.raw.workspace,
            relative: parseRelativePath(request.raw.path ?? "", false),
          };
      const sessionId = request.query.sessionId;
      if (request.raw.download === "1") {
        const download = await access(
          request,
          fileGeneration,
          async (check, selection, _generation, remote, draft) => {
            if (
              remote ||
              (draft && (!("root" in address) || address.root !== "workspace"))
            )
              throw fileError(
                "FILE_ACCESS_DENIED",
                "Download unavailable for this selection",
              );
            const { root, relative } = await fileFor(
              sessionId,
              selection,
              address,
            );
            const prepared = await openDownload(
              root,
              relative,
              check,
              context.req.raw.signal,
            );
            return {
              ...prepared,
              workspace: root.kind === "workspace" ? root.path : undefined,
              filename: path.posix.basename(relative),
            };
          },
          (prepared) => prepared.stream.cancel(),
        );
        context.header(FILE_GENERATION_HEADER, fileGeneration);
        if (download.workspace)
          context.header(
            FILE_WORKSPACE_HEADER,
            encodeURIComponent(download.workspace),
          );
        context.header(FILE_SIZE_HEADER, String(download.size));
        context.header(FILE_MTIME_HEADER, String(download.modifiedAt));
        context.header("Content-Type", "application/octet-stream");
        context.header("Content-Length", String(download.size));
        context.header(
          "Content-Disposition",
          contentDisposition(download.filename),
        );
        return context.body(download.stream);
      }
      const { preview, relative, workspace } = await access(
        request,
        fileGeneration,
        async (_check, selection, _generation, remote, draft) => {
          if ((remote || draft) && "absolutePath" in address)
            throw fileError(
              "FILE_ACCESS_DENIED",
              "Host files are unavailable here",
            );
          if (draft && "root" in address && address.root !== "workspace")
            throw fileError(
              "FILE_ACCESS_DENIED",
              "Drafts have no session files",
            );
          if (remote && "root" in address)
            return previewRemote(
              remote,
              address.root,
              address.workspace,
              address.relative,
            );
          const { root, relative } = await fileFor(
            sessionId,
            selection,
            address,
          );
          const preview = await readPreview(
            root,
            relative,
            context.req.raw.signal,
          );
          return {
            preview,
            relative,
            workspace: root.kind === "workspace" ? root.path : undefined,
          };
        },
      );
      context.header(FILE_GENERATION_HEADER, fileGeneration);
      if (preview.kind === "image") {
        if (workspace)
          context.header(FILE_WORKSPACE_HEADER, encodeURIComponent(workspace));
        context.header("Content-Type", preview.mimeType);
        context.header(FILE_SIZE_HEADER, String(preview.size));
        context.header(FILE_MTIME_HEADER, String(preview.modifiedAt));
        return context.body(preview.bytes);
      }
      const body: FileContentResult = {
        ...preview,
        path: relative,
        workspace,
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
            (item.workspace === undefined ||
              (item.root === "workspace" &&
                typeof item.workspace === "string" &&
                item.workspace !== "")) &&
            typeof item.dir === "string",
        )
      )
        return context.json(
          {
            ok: false,
            error: {
              code: FILE_ERROR_CODES.INVALID_WATCH_REQUEST,
              message:
                "Expected a positive revision and watches of { root, dir, workspace? }",
            },
          },
          400,
        );
      const all = body.watches as WatchTarget[];
      const sessionId = request.query.sessionId;
      const result = await access(
        request,
        fileGeneration,
        (
          check,
          selection,
          _generation,
          remote,
          draft,
        ): Promise<WatchSyncResult> => {
          if (remote || draft)
            throw fileError(
              "FILE_ACCESS_DENIED",
              "File watches are unavailable for this selection",
            );
          return deps.watches.sync({
            clientId: request.clientId,
            bindingGeneration: request.query.bindingGeneration,
            sessionId,
            fileGeneration,
            revision: body.revision as number,
            // The limit counts every requested entry; invalid ones are rejected per entry.
            watches: all.map(({ root, dir, workspace }) => ({
              root,
              dir,
              ...(root === "workspace"
                ? {
                    workspace:
                      workspace ?? selection.workspaceDirectory ?? undefined,
                  }
                : {}),
            })),
            resolve: async (target) => {
              if (!isValidFilePath(target.dir, true))
                throw fileError(
                  FILE_ERROR_CODES.INVALID_FILE_PATH,
                  "Invalid directory",
                );
              const resolved = await rootFor(
                sessionId,
                target.root,
                selection,
                target.workspace,
              );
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
          });
        },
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
      const absolutePath = parseHostPath(body, deps.allowExternalOpen);
      const address: FileAddress = absolutePath
        ? { absolutePath }
        : {
            root: requireRoot(body.root),
            workspace: body.workspace,
            relative: parseRelativePath(body.path, true),
          };
      const sessionId = request.query.sessionId;
      const workspace = await access(
        request,
        fileGeneration,
        async (check, selection, _generation, remote, draft) => {
          if (
            remote ||
            (draft && (!("root" in address) || address.root !== "workspace"))
          )
            throw fileError(
              "FILE_ACCESS_DENIED",
              "External apps are unavailable for this selection",
            );
          const { root, relative } = await fileFor(
            sessionId,
            selection,
            address,
          );
          const entry = await resolveEntry(root, relative);
          if (root.kind === "host" && !entry.stats.isFile())
            throw fileError(
              FILE_ERROR_CODES.FILE_NOT_FOUND,
              "Not a regular file",
            );
          await deps.externalOpen.open({
            target: body.target as ExternalOpenAppId,
            physicalPath: entry.physical,
            isDirectory: entry.stats.isDirectory(),
            // The GUI process re-resolves the path itself; check it just before.
            beforeSpawn: async () => {
              await check();
              const again = await resolveEntry(root, relative);
              await check();
              if (
                again.physical !== entry.physical ||
                !sameFile(again.stats, entry.stats) ||
                (root.kind === "host" && !again.stats.isFile())
              )
                throw fileError(
                  FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
                  "Path changed before it could be opened",
                );
            },
          });
          return root.kind === "workspace" ? root.path : undefined;
        },
      );
      context.header(FILE_GENERATION_HEADER, fileGeneration);
      return context.json({ ok: true, workspace });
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

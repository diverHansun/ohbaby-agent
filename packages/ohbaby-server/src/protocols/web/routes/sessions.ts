import { SessionRunBusyError } from "ohbaby-agent";
import { Hono } from "hono";
import {
  FORK_TARGET_INVALID_ERROR_CODE,
  isUiReasoningConfig,
  parseForkSessionInput,
  parsePreviewRewindInput,
  parseUndoRewindInput,
  parseRewindSessionInput,
  REWIND_TARGET_INVALID_ERROR_CODE,
  type UiBackendClient,
} from "ohbaby-sdk";
import { selectPermissionSession } from "../../../coordination/permission-access.js";
import {
  abortForClient,
  createOrReuseClientSession,
  parseSessionCreationOptions,
  parseSessionQuery,
  readBoundSession,
  sessionReadForClient,
  sessionRecoveryCapability,
} from "../../../coordination/session-access.js";
import { createDaemonRpcFailure } from "../../jsonrpc/protocol.js";
import {
  parseSessionExportInput,
  sessionExportErrorStatus,
} from "../../session-export.js";
import { CLIENT_ID_HEADER } from "../request-helpers.js";

import {
  asNonEmptyString,
  isRecord,
  mutationErrorStatus,
  readJsonWithLimit,
  webErrorBody,
} from "../request-helpers.js";

import { globalSessionErrorStatus } from "../../global-sessions.js";
import type { Context } from "hono";
import type { DaemonRouteContext } from "./context.js";

function sessionFailure(
  context: Context,
  error: unknown,
  fallback: 400 | 404 | 409 | 500 = 500,
): Response {
  const status = globalSessionErrorStatus(error);
  const failure = createDaemonRpcFailure("http", error);
  if (failure.ok) throw new Error("Expected session failure");
  return context.json(
    { ok: false, error: failure.error },
    status === 500 ? fallback : status,
  );
}

export function registerSessionReadRoutes(
  app: Hono,
  ctx: DaemonRouteContext,
): void {
  app.get(
    "/v1/sessions/:id/messages/:messageId/images/:imageId",
    async (context) => {
      const authorization = ctx.authorizePromptMutation(context);
      if ("response" in authorization) return authorization.response;
      const query = parseSessionQuery({
        sessionId: context.req.param("id"),
        runtimeEpoch: context.req.query("runtimeEpoch"),
        bindingGeneration: Number(context.req.query("bindingGeneration")),
      });
      const backend = ctx.options.backend;
      const { result } = await readBoundSession(
        {
          backend,
          clientId: authorization.clientId,
          epoch: ctx.permissionEpoch,
          query,
          views: ctx.clientViews,
        },
        async () =>
          backend.readPromptImage?.(
            query.sessionId,
            context.req.param("messageId"),
            context.req.param("imageId"),
          ),
      );
      if (!result) return context.json(webErrorBody("Image not found"), 404);
      context.header("Content-Type", result.mimeType);
      context.header("X-Content-Type-Options", "nosniff");
      context.header("Cache-Control", "no-store");
      return context.body(new Uint8Array(result.bytes));
    },
  );
  app.get("/v1/sessions/:id/side-chats", async (context) => {
    const authorization = ctx.authorizePromptMutation(context);
    if ("response" in authorization) return authorization.response;
    try {
      return context.json(
        await ctx.options.backend.listSideChats({
          mainSessionId: context.req.param("id"),
        }),
      );
    } catch (error) {
      return sessionFailure(context, error);
    }
  });
  app.get("/v1/sessions/index", async (context) => {
    const authorization = ctx.authorizePromptMutation(context);
    if ("response" in authorization) return authorization.response;
    return context.json({
      ok: true,
      sessions: ctx.clientViews.sessionIndexForClient(
        authorization.clientId,
        await ctx.options.backend.getSessionIndex(),
      ),
    });
  });

  app.get("/v1/sessions/:id/export", async (context) => {
    if (!ctx.isAuthorized(context.req.header("authorization"))) {
      return context.json(webErrorBody("Unauthorized"), 401);
    }
    const clientId = asNonEmptyString(context.req.header(CLIENT_ID_HEADER));
    if (!clientId) {
      return context.json(webErrorBody("clientId is required"), 400);
    }
    if (!ctx.clientViews.isRegistered(clientId)) {
      return context.json(webErrorBody("client is not registered"), 409);
    }
    try {
      const input = parseSessionExportInput({
        sessionId: context.req.param("id"),
        format: context.req.query("format"),
      });
      const artifact = await ctx.options.backend.exportSession(input);
      return context.json({ ok: true, export: artifact });
    } catch (error) {
      const failure = createDaemonRpcFailure("http", error);
      if (failure.ok) throw new Error("Expected export failure");
      return context.json(
        { ok: false, error: failure.error },
        sessionExportErrorStatus(error),
      );
    }
  });

  for (const [suffix, kind, field] of [
    ["view", "getSessionView", "view"],
    ["history", "getSessionHistory", "history"],
    ["control", "getSessionControl", "control"],
  ] as const) {
    app.get(`/v1/sessions/:id/${suffix}`, async (context) => {
      const authorization = ctx.authorizePromptMutation(context);
      if ("response" in authorization) return authorization.response;
      const raw: Record<string, string | undefined> = context.req.query();
      const query = parseSessionQuery({
        ...raw,
        sessionId: context.req.param("id"),
        bindingGeneration: Number(raw.bindingGeneration),
        ...(raw.limit === undefined ? {} : { limit: Number(raw.limit) }),
      });
      const result = await sessionReadForClient({
        backend: ctx.options.backend,
        views: ctx.clientViews,
        clientId: authorization.clientId,
        epoch: ctx.permissionEpoch,
        kind,
        query: { ...query, signal: context.req.raw.signal },
      });
      return context.json({ ok: true, [field]: result });
    });
  }
}

export function registerSessionMutationRoutes(
  app: Hono,
  ctx: DaemonRouteContext,
): void {
  for (const action of [
    "fork",
    "rewind",
    "rewind/preview",
    "rewind/undo/check",
    "rewind/undo",
  ] as const) {
    app.post(`/v1/sessions/:id/${action}`, async (context) => {
      const authorization = ctx.authorizePromptMutation(context);
      if ("response" in authorization) return authorization.response;
      const parsed = await readJsonWithLimit(context.req.raw);
      if (!parsed.ok) {
        if (parsed.status === 413)
          return context.json(webErrorBody(parsed.message), 413);
        return context.json(
          {
            ok: false,
            error: {
              code:
                action !== "fork"
                  ? REWIND_TARGET_INVALID_ERROR_CODE
                  : FORK_TARGET_INVALID_ERROR_CODE,
              message: parsed.message,
            },
          },
          400,
        );
      }
      try {
        const sessionId = context.req.param("id");
        const { backend } = ctx.options;
        if (action === "rewind/preview") {
          if (!backend.previewRewind)
            throw new Error("Rewind preview unavailable");
          return context.json(
            await backend.previewRewind(
              parsePreviewRewindInput(parsed.value, sessionId),
            ),
          );
        }
        if (action === "rewind/undo/check" || action === "rewind/undo") {
          const input = parseUndoRewindInput(parsed.value, sessionId);
          if (action === "rewind/undo/check") {
            if (!backend.checkUndoRewind) throw new Error("Undo unavailable");
            return context.json(await backend.checkUndoRewind(input));
          }
          const undo = backend.undoRewind?.bind(backend);
          if (!undo) throw new Error("Undo unavailable");
          return context.json(
            await ctx.clientViews.ownership.operate(
              authorization.clientId,
              input.sessionId,
              () => undo(input),
              { long: true },
            ),
          );
        }
        if (action === "rewind") {
          const input = parseRewindSessionInput(parsed.value, sessionId);
          return context.json(
            await ctx.clientViews.ownership.operate(
              authorization.clientId,
              input.sessionId,
              () =>
                backend.rewindSessionForOwner(input, authorization.clientId),
              { long: true },
            ),
          );
        }
        return context.json(
          await ctx.options.backend.forkSession(
            parseForkSessionInput(parsed.value, sessionId),
          ),
        );
      } catch (error) {
        return sessionFailure(context, error);
      }
    });
  }
  app.post("/v1/sessions/:id/side-chats", async (context) => {
    const authorization = ctx.authorizePromptMutation(context);
    if ("response" in authorization) return authorization.response;
    try {
      return context.json(
        await ctx.options.backend.openSideChat({
          mainSessionId: context.req.param("id"),
        }),
      );
    } catch (error) {
      return sessionFailure(context, error);
    }
  });
  app.delete("/v1/side-chats/:id", async (context) => {
    const authorization = ctx.authorizePromptMutation(context);
    if ("response" in authorization) return authorization.response;
    try {
      await ctx.options.backend.closeSideChat({
        sideChatId: context.req.param("id"),
      });
      return context.body(null, 204);
    } catch (error) {
      return sessionFailure(context, error);
    }
  });
  app.patch("/v1/sessions/:id/model", async (context) => {
    if (!ctx.isAuthorized(context.req.header("authorization")))
      return context.json(webErrorBody("Unauthorized"), 401);
    const clientId = ctx.clientIdFromRequest(context);
    if (!clientId)
      return context.json(webErrorBody("clientId is required"), 400);
    if (!ctx.isRegisteredWebClient(clientId))
      return context.json(webErrorBody("client is not registered"), 409);
    const parsed = await readJsonWithLimit(context.req.raw);
    if (!parsed.ok)
      return context.json(
        webErrorBody(parsed.message),
        parsed.status as 400 | 413,
      );
    const body = isRecord(parsed.value) ? parsed.value : {};
    if (
      body.modelEntryId !== null &&
      (typeof body.modelEntryId !== "string" || !body.modelEntryId.trim())
    )
      return context.json(webErrorBody("Invalid model entry id"), 400);
    try {
      const sessionId = context.req.param("id");
      const { modelEntryId } = body;
      const session = await ctx.clientViews.ownership.operate(
        clientId,
        sessionId,
        () =>
          ctx
            .commandBackend("server-rest", { clientId })
            .updateSessionModel({ sessionId, modelEntryId }),
      );
      return context.json({ ok: true, session });
    } catch (error) {
      return sessionFailure(context, error, 400);
    }
  });

  app.patch("/v1/sessions/:id/reasoning", async (context) => {
    if (!ctx.isAuthorized(context.req.header("authorization")))
      return context.json(webErrorBody("Unauthorized"), 401);
    const clientId = ctx.clientIdFromRequest(context);
    if (!clientId)
      return context.json(webErrorBody("clientId is required"), 400);
    if (!ctx.isRegisteredWebClient(clientId))
      return context.json(webErrorBody("client is not registered"), 409);
    const parsed = await readJsonWithLimit(context.req.raw);
    if (!parsed.ok)
      return context.json(
        webErrorBody(parsed.message),
        parsed.status as 400 | 413,
      );
    const body = isRecord(parsed.value) ? parsed.value : {};
    if (body.reasoning !== null && !isUiReasoningConfig(body.reasoning))
      return context.json(webErrorBody("Invalid reasoning preference"), 400);
    try {
      const sessionId = context.req.param("id");
      const { reasoning } = body;
      const session = await ctx.clientViews.ownership.operate(
        clientId,
        sessionId,
        () =>
          ctx
            .commandBackend("server-rest", { clientId })
            .updateSessionReasoning({ sessionId, reasoning }),
      );
      return context.json({ ok: true, session });
    } catch (error) {
      return sessionFailure(context, error, 400);
    }
  });

  app.patch("/v1/sessions/:id/title", async (context) => {
    if (!ctx.isAuthorized(context.req.header("authorization")))
      return context.json(webErrorBody("Unauthorized"), 401);
    const clientId = ctx.clientIdFromRequest(context);
    if (!clientId)
      return context.json(webErrorBody("clientId is required"), 400);
    if (!ctx.isRegisteredWebClient(clientId))
      return context.json(webErrorBody("client is not registered"), 409);
    const parsed = await readJsonWithLimit(context.req.raw);
    if (!parsed.ok)
      return context.json(
        webErrorBody(parsed.message),
        parsed.status as 400 | 413,
      );
    const body = isRecord(parsed.value) ? parsed.value : {};
    if (typeof body.title !== "string")
      return context.json(webErrorBody("title is required"), 400);
    try {
      const session = await ctx
        .commandBackend("server-rest", { clientId })
        .renameSession({
          sessionId: context.req.param("id"),
          title: body.title,
        });
      return context.json({ ok: true, session });
    } catch (error) {
      return sessionFailure(context, error, 400);
    }
  });

  app.post("/v1/sessions", async (context) => {
    if (!ctx.isAuthorized(context.req.header("authorization"))) {
      return context.json(webErrorBody("Unauthorized"), 401);
    }
    const clientId = ctx.clientIdFromRequest(context);
    if (!clientId) {
      return context.json(webErrorBody("clientId is required"), 400);
    }
    if (!ctx.isRegisteredWebClient(clientId)) {
      return context.json(webErrorBody("client is not registered"), 409);
    }

    const parsed = await readJsonWithLimit(context.req.raw);
    if (!parsed.ok)
      return context.json(
        webErrorBody(parsed.message),
        parsed.status as 400 | 413,
      );
    const body = parsed.value;
    if (
      !isRecord(body) ||
      (body.reuseEmpty !== undefined && typeof body.reuseEmpty !== "boolean")
    )
      return context.json(webErrorBody("reuseEmpty must be a boolean"), 400);
    if (body.options !== undefined && body.reuseEmpty !== undefined)
      return context.json(
        webErrorBody("Use either options or reuseEmpty, not both"),
        400,
      );
    let options: Parameters<UiBackendClient["createSession"]>[0];
    try {
      options =
        body.options !== undefined
          ? parseSessionCreationOptions(body.options)
          : body.reuseEmpty === true
            ? { reuseInactiveEmpty: { excludeSessionIds: [] } }
            : undefined;
    } catch {
      return context.json(
        webErrorBody("Invalid session creation options"),
        400,
      );
    }
    const { session, binding, changed, created } =
      await createOrReuseClientSession(
        ctx.options.backend,
        ctx.clientViews,
        clientId,
        ctx.permissionEpoch,
        options,
      );
    if (changed) ctx.notifyBinding(clientId);
    ctx.clientViews.assertBinding(clientId, binding, ctx.permissionEpoch);
    return context.json({
      ok: true,
      session,
      created,
      ...binding,
      ...sessionRecoveryCapability(ctx.options.backend, ctx.permissionEpoch),
    });
  });

  app.patch("/v1/sessions/:id/select", async (context) => {
    if (!ctx.isAuthorized(context.req.header("authorization"))) {
      return context.json(webErrorBody("Unauthorized"), 401);
    }
    const clientId = ctx.clientIdFromRequest(context);
    if (!clientId) {
      return context.json(webErrorBody("clientId is required"), 400);
    }
    if (!ctx.isRegisteredWebClient(clientId)) {
      return context.json(webErrorBody("client is not registered"), 409);
    }
    const sessionId = asNonEmptyString(context.req.param("id"));
    if (!sessionId) {
      return context.json(webErrorBody("sessionId is required"), 400);
    }

    const binding = await selectPermissionSession(
      ctx.options.backend,
      ctx.clientViews,
      clientId,
      sessionId,
      ctx.permissionEpoch,
    );
    ctx.notifyBinding(clientId);
    return context.json({
      ok: true,
      ...binding,
      ...sessionRecoveryCapability(ctx.options.backend, ctx.permissionEpoch),
    });
  });

  app.patch("/v1/sessions/:id/archive", async (context) => {
    if (!ctx.isAuthorized(context.req.header("authorization"))) {
      return context.json(webErrorBody("Unauthorized"), 401);
    }
    const clientId = ctx.clientIdFromRequest(context);
    if (!clientId) {
      return context.json(webErrorBody("clientId is required"), 400);
    }
    if (!ctx.isRegisteredWebClient(clientId)) {
      return context.json(webErrorBody("client is not registered"), 409);
    }
    const sessionId = asNonEmptyString(context.req.param("id"));
    if (!sessionId) {
      return context.json(webErrorBody("sessionId is required"), 400);
    }

    try {
      await ctx.commandBackend("server-rest", { clientId }).archiveSession({
        sessionId,
      });
      return context.json({ ok: true });
    } catch (error) {
      if (error instanceof SessionRunBusyError)
        return context.json(
          { ok: false, error: { code: error.code, message: error.message } },
          409,
        );
      return sessionFailure(context, error, mutationErrorStatus(error));
    }
  });

  app.get("/v1/sessions/:id/context-window", async (context) => {
    if (!ctx.isAuthorized(context.req.header("authorization"))) {
      return context.json(webErrorBody("Unauthorized"), 401);
    }
    const clientId = ctx.clientIdFromRequest(context);
    if (!clientId) {
      return context.json(webErrorBody("clientId is required"), 400);
    }
    if (!ctx.isRegisteredWebClient(clientId)) {
      return context.json(webErrorBody("client is not registered"), 409);
    }

    const usage = await ctx.options.backend.getContextWindowUsage({
      sessionId: context.req.param("id"),
    });
    return context.json({ ok: true, usage });
  });

  app.post("/v1/sessions/:id/compact", async (context) => {
    if (!ctx.isAuthorized(context.req.header("authorization"))) {
      return context.json(webErrorBody("Unauthorized"), 401);
    }
    const clientId = ctx.clientIdFromRequest(context);
    if (!clientId) {
      return context.json(webErrorBody("clientId is required"), 400);
    }
    if (!ctx.isRegisteredWebClient(clientId)) {
      return context.json(webErrorBody("client is not registered"), 409);
    }

    const parsed = await readJsonWithLimit(context.req.raw);
    if (!parsed.ok) {
      return context.json(
        webErrorBody(parsed.message),
        parsed.status as 400 | 413,
      );
    }
    const body = isRecord(parsed.value) ? parsed.value : {};
    const force = typeof body.force === "boolean" ? body.force : undefined;
    const instructions =
      typeof body.instructions === "string" ? body.instructions : undefined;
    try {
      const sessionId = context.req.param("id");
      const compact = await ctx.clientViews.ownership.operate(
        clientId,
        sessionId,
        () =>
          ctx.commandBackend("server-rest", { clientId }).compactSession({
            ...(force === undefined ? {} : { force }),
            ...(instructions === undefined ? {} : { instructions }),
            signal: context.req.raw.signal,
            sessionId,
          }),
        { long: true },
      );
      return context.json({ compact, ok: true });
    } catch (error) {
      return sessionFailure(context, error, 400);
    }
  });
}

export function registerSessionAbortRoutes(
  app: Hono,
  ctx: DaemonRouteContext,
): void {
  app.post("/v1/sessions/:id/abort", async (context) => {
    if (!ctx.isAuthorized(context.req.header("authorization"))) {
      return context.json(webErrorBody("Unauthorized"), 401);
    }
    const clientId = ctx.clientIdFromRequest(context);
    if (!clientId) {
      return context.json(webErrorBody("clientId is required"), 400);
    }
    if (!ctx.isRegisteredWebClient(clientId)) {
      return context.json(webErrorBody("client is not registered"), 409);
    }
    const parsed = await readJsonWithLimit(context.req.raw);
    if (!parsed.ok) {
      return context.json(
        webErrorBody(parsed.message),
        parsed.status as 400 | 413,
      );
    }
    if (!isRecord(parsed.value)) {
      return context.json(webErrorBody("request body must be an object"), 400);
    }
    const body = parsed.value;
    const hasRunId = Object.hasOwn(body, "runId");
    const requestedRunId = asNonEmptyString(body.runId);
    if (hasRunId && requestedRunId === undefined) {
      return context.json(
        webErrorBody("runId must be a non-empty string"),
        400,
      );
    }
    if (!requestedRunId)
      return context.json(webErrorBody("An exact runId is required"), 400);
    await abortForClient({
      backend: ctx.commandBackend("server-rest", { clientId }),
      views: ctx.clientViews,
      clientId,
      epoch: ctx.permissionEpoch,
      query: parseSessionQuery({
        ...body,
        sessionId: context.req.param("id"),
      }),
      runId: requestedRunId,
    });
    return context.json({ ok: true });
  });
}

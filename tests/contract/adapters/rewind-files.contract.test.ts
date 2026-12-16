import { mkdtemp, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import {
  createPersistentUiBackendClient,
  type LLMClientInstance,
} from "ohbaby-agent";
import { createRemoteUiBackendClient } from "../../../packages/ohbaby-server/src/protocols/jsonrpc/client.js";
import { createDaemonHttpServer } from "../../../packages/ohbaby-server/src/runtime/daemon/server.js";
import {
  closeDatabase,
  getDatabase,
} from "../../../packages/ohbaby-agent/src/services/database/index.js";
import { recordFileWrite } from "../../../packages/ohbaby-agent/src/services/file-history/store.js";
import { contentHash } from "../../../packages/ohbaby-agent/src/services/file-history/blobs.js";
import type { UiRewindSessionResult, UiPreviewRewindResult } from "ohbaby-sdk";

const llmClient: LLMClientInstance<{ readonly kind: "fixture" }> = {
  provider: {
    id: "fixture",
    kind: "openai-compatible",
    client: { kind: "fixture" },
    isAbortError: () => false,
    streamResponse: () =>
      Promise.resolve(
        (async function* (): AsyncGenerator<
          { textDelta: string; finishReason: "stop" },
          void,
          unknown
        > {
          yield await Promise.resolve({
            textDelta: "done",
            finishReason: "stop",
          });
        })(),
      ),
  },
  config: {
    provider: "fixture",
    model: "fixture",
    modelProfiles: [
      {
        model: "fixture",
        contextWindowTokens: 128000,
        reasoningCapabilities: {
          mode: "none",
          wire: "none",
          supportsDisabled: true,
        },
      },
    ],
    apiKeyEnv: "FIXTURE_UNUSED",
    baseUrl: "https://example.invalid",
    interfaceProvider: "openai-compatible",
    temperature: 0,
    maxTokens: 128,
  },
};

it.each(["HTTP", "JSON-RPC"] as const)(
  "round trips file rewind and Undo over a live %s daemon",
  async (transport) => {
    const workdir = await realpath(
      await mkdtemp(join(tmpdir(), "rewind-contract-")),
    );
    vi.stubEnv("OHBABY_HOME", join(workdir, "home"));
    const backend = createPersistentUiBackendClient({
      dbPath: join(workdir, "db"),
      workdir,
      enableSnapshots: false,
      llmClient,
    });
    const authToken = "contract-token",
      clientId = "rewind_client",
      host = "127.0.0.1";
    const server = createDaemonHttpServer({
      host,
      port: 0,
      backend,
      authToken,
    });
    await server.start();
    const remote = createRemoteUiBackendClient({
      host,
      port: server.port,
      clientId,
      authToken,
    });
    try {
      await remote.getSnapshot();
      const { id: sessionId } = await backend.createSession();
      const http = transport === "HTTP";
      const post = async (
        method: string,
        route: string,
        input: Record<string, unknown>,
        status = 200,
      ): Promise<unknown> => {
        const url = http
          ? `/v1/sessions/${sessionId}/rewind${route}`
          : "/api/rpc";
        const response = await fetch(
          `http://${host}:${String(server.port)}${url}`,
          {
            method: "POST",
            headers: {
              authorization: "Bearer " + authToken,
              "content-type": "application/json",
              "x-ohbaby-client-id": clientId,
            },
            body: JSON.stringify(
              http
                ? input
                : {
                    id: "command",
                    clientId,
                    method,
                    params: [{ sessionId, ...input }],
                  },
            ),
          },
        );
        const json = (await response.json()) as Record<string, unknown>;
        expect(response.status, JSON.stringify(json)).toBe(status);
        return http || status !== 200 ? json : json.result;
      };
      for (const files of [undefined, "restore"] as const)
        for (const text of [undefined, "replacement"]) {
          const { prompt } = await backend.submitPromptAndWait("original", {
            sessionId,
          });
          const { promptId } = prompt;
          if (!prompt.runId) throw new Error("Missing completed run");
          const file = join(workdir, "file");
          await writeFile(file, "tracked");
          await recordFileWrite(
            getDatabase(),
            { sessionId, rootRunId: prompt.runId, path: file },
            contentHash("tracked"),
            { backupState: "absent", beforeHash: null, createdAt: Date.now() },
          );
          const preview = http
            ? ((await post("previewRewind", "/preview", {
                promptId,
              })) as UiPreviewRewindResult)
            : await remote.previewRewind({ sessionId, promptId });
          expect(preview).toEqual({
            direction: "rewind",
            revision: expect.any(Number) as unknown,
            sensitiveAccess: [],
            directDeletes: [{ path: file, sensitive: false }],
            conditionalDeletes: [],
            planHash: expect.any(String) as unknown,
            changedFileCount: 1,
            conflicts: [],
            unavailable: [],
          });
          const input = {
            promptId,
            text,
            files,
            planHash: files ? preview.planHash : undefined,
            confirmed: files ? (true as const) : undefined,
          };
          for (const invalid of [
            { files: "restore" },
            { files: "other", planHash: preview.planHash },
            { planHash: preview.planHash },
          ]) {
            expect(
              await post("rewindSession", "", { promptId, ...invalid }, 400),
            ).toMatchObject({ error: { code: "REWIND_TARGET_INVALID" } });
          }
          expect(
            await post(
              "rewindSession",
              "",
              {
                promptId,
                files: "force",
                planHash: "a".repeat(64),
                confirmed: true,
              },
              409,
            ),
          ).toMatchObject({ error: { code: "REWIND_FILES_CONFLICT" } });
          for (const mode of ["restore", "force"]) {
            expect(
              await post(
                "rewindSession",
                "",
                { promptId, files: mode, planHash: preview.planHash },
                409,
              ),
            ).toMatchObject({
              error: { code: "REWIND_CONFIRMATION_REQUIRED" },
            });
            expect(await readFile(file, "utf8")).toBe("tracked");
          }
          if (files && !text) {
            const db = getDatabase();
            db.exec(
              "CREATE TRIGGER prevent_commit BEFORE UPDATE OF rewind_revision ON session BEGIN SELECT RAISE(ABORT,'failed transaction'); END",
            );
            try {
              expect(await post("rewindSession", "", input, 500)).toMatchObject(
                { error: { code: "REWIND_FILES_FAILED" } },
              );
              expect(await readFile(file, "utf8")).toBe("tracked");
            } finally {
              db.exec("DROP TRIGGER prevent_commit");
            }
            // Compensation recreates the file, so a new version must be confirmed.
            const refreshed = await backend.previewRewind({
              sessionId,
              promptId,
            });
            input.planHash = refreshed.planHash;
          }
          const result = http
            ? ((await post(
                "rewindSession",
                "",
                input,
              )) as UiRewindSessionResult)
            : await remote.rewindSession({ sessionId, ...input });
          expect(result.restoredText).toBe("original");
          expect(Boolean(result.prompt)).toBe(text !== undefined);
          if (result.prompt)
            await backend.waitForPrompt(result.prompt.promptId);
          if (!files) {
            expect(result.undoRewindRevision).toBeUndefined();
            expect(await readFile(file, "utf8")).toBe("tracked");
            continue;
          }
          const revision = result.undoRewindRevision;
          if (!revision) throw new Error("Missing Undo revision");
          const check = (): Promise<unknown> =>
            http
              ? post("checkUndoRewind", "/undo/check", { revision })
              : remote.checkUndoRewind({ sessionId, revision });
          expect(await check()).toEqual({ available: true });
          await writeFile(file, "user");
          expect(await check()).toEqual({ available: false });
          expect(
            await post("undoRewind", "/undo", { revision }, 409),
          ).toMatchObject({ error: { code: "REWIND_UNDO_EXPIRED" } });
          await rm(file);
          const reverse = http
            ? ((await post("previewUndoRewind", "/undo/preview", {
                revision,
              })) as UiPreviewRewindResult)
            : await remote.previewUndoRewind({ sessionId, revision });
          expect(reverse).toMatchObject({
            direction: "undo",
            revision,
            directDeletes: [],
            conditionalDeletes: [
              { path: file, sensitive: false, condition: "restore_failed" },
            ],
          });
          expect(
            await post(
              "previewUndoRewind",
              "/undo/preview",
              { revision, confirmed: true, planHash: reverse.planHash },
              400,
            ),
          ).toMatchObject({ error: { code: "REWIND_TARGET_INVALID" } });
          expect(
            await post("undoRewind", "/undo", { revision }, 409),
          ).toMatchObject({ error: { code: "REWIND_CONFIRMATION_REQUIRED" } });
          expect(
            await post(
              "undoRewind",
              "/undo",
              { revision, confirmed: true, planHash: input.planHash },
              409,
            ),
          ).toMatchObject({ error: { code: "REWIND_FILES_CONFLICT" } });
          const confirmation = {
            revision,
            planHash: reverse.planHash,
            confirmed: true as const,
          };
          const resultUndo = http
            ? await post("undoRewind", "/undo", confirmation)
            : await remote.undoRewind({ sessionId, ...confirmation });
          expect(resultUndo).toEqual({ sessionId, revision: revision + 1 });
          expect(await readFile(file, "utf8")).toBe("tracked");
          expect(
            await post("undoRewind", "/undo", { revision }, 409),
          ).toMatchObject({ error: { code: "REWIND_UNDO_EXPIRED" } });
        }
    } finally {
      await remote.dispose();
      await server.stop();
      await backend.dispose();
      closeDatabase();
      vi.unstubAllEnvs();
      await rm(workdir, { force: true, recursive: true });
    }
  },
);

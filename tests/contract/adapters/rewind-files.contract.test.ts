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
import { createRewindReminderProvider } from "../../../packages/ohbaby-agent/src/services/reminder/rewind.js";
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
      const db = getDatabase();
      const seedRemote = db.prepare(
        `INSERT INTO remote_write (id,session_id,run_id,call_id,workspace,fs_id,path,previous,size_bytes,sha256,status)
         VALUES (?,?,?,?,'pi','device',?,NULL,1,'hash',?)`,
      );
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
          const mixed = files && text;
          if (mixed)
            seedRemote.run(
              "mixed",
              sessionId,
              prompt.runId,
              "other-call",
              file,
              "committed",
            );
          const preview = http
            ? ((await post("previewRewind", "/preview", {
                promptId,
              })) as UiPreviewRewindResult)
            : await remote.previewRewind({ sessionId, promptId });
          expect(preview).toEqual({
            planHash: expect.any(String) as unknown,
            changedFileCount: 1,
            ...(mixed ? { remoteWrites: { retained: 1, pending: 0 } } : {}),
            conflicts: [],
            unavailable: [],
          });
          const input = {
            promptId,
            text,
            files,
            planHash: files ? preview.planHash : undefined,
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
              { promptId, files: "force", planHash: "a".repeat(64) },
              409,
            ),
          ).toMatchObject({ error: { code: "REWIND_FILES_CONFLICT" } });
          if (files && !text) {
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
          expect(result.remoteWrites).toEqual(preview.remoteWrites);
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
          const resultUndo = http
            ? await post("undoRewind", "/undo", { revision })
            : await remote.undoRewind({ sessionId, revision });
          expect(resultUndo).toEqual({ sessionId, revision: revision + 1 });
          if (mixed)
            expect(
              db
                .prepare("SELECT status FROM remote_write WHERE id='mixed'")
                .get(),
            ).toEqual({ status: "committed" });
          expect(await readFile(file, "utf8")).toBe("tracked");
          expect(
            await post("undoRewind", "/undo", { revision }, 409),
          ).toMatchObject({ error: { code: "REWIND_UNDO_EXPIRED" } });
        }
      // A released remote job retains its cleanup uncertainty. Rewinding
      // messages cannot reopen it, even with a same-named local file.
      const { prompt } = await backend.submitPromptAndWait("remote only", {
        sessionId,
      });
      if (!prompt.runId) throw new Error("Missing remote turn");
      const { promptId, runId } = prompt;
      const twin = join(workdir, "file");
      await writeFile(twin, "local");
      seedRemote.run("remote", sessionId, runId, "first", twin, "committed");
      seedRemote.run("unknown", sessionId, runId, "second", twin, "pending");
      db.prepare(
        `INSERT INTO shell_job(job_id,session_id,root_session_id,root_run_id,mode,command,cwd,shell,
         created_at,status,cleanup,tracking_released_at,settled_at,remote_fs_id,remote_workspace,remote_delivery)
         VALUES('disconnected',?,?,?,'background','sleep','/tmp','/bin/sh',1,'lost','unconfirmed',2,2,'device','pi','unknown')`,
      ).run(sessionId, sessionId, runId);
      const preview = http
        ? ((await post("previewRewind", "/preview", {
            promptId,
          })) as UiPreviewRewindResult)
        : await remote.previewRewind({ sessionId, promptId });
      expect(preview).toMatchObject({
        changedFileCount: 0,
        conflicts: [],
        unavailable: [],
        remoteWrites: { retained: 1, pending: 1 },
      });
      const result = http
        ? ((await post("rewindSession", "", {
            promptId,
          })) as UiRewindSessionResult)
        : await remote.rewindSession({
            sessionId,
            promptId,
            files: "force",
            planHash: preview.planHash,
          });
      expect(result.remoteWrites).toEqual(preview.remoteWrites);
      expect(await readFile(twin, "utf8")).toBe("local");
      if (!http) {
        if (!result.undoRewindRevision)
          throw new Error("Expected an Undo revision");
        await remote.undoRewind({
          sessionId,
          revision: result.undoRewindRevision,
        });
        expect(await readFile(twin, "utf8")).toBe("local");
      }
      expect(
        db.prepare("SELECT status FROM remote_write WHERE id='unknown'").get(),
      ).toEqual({ status: "pending" });
      if (http) {
        const provider = createRewindReminderProvider(db);
        const ctx = {
          sessionId,
          isSubagent: false,
          history: [],
          fullHistory: [],
          protectedInputs: [],
        };
        expect((await provider.collect(ctx))?.text).toContain(
          "1 remote write remains unconfirmed.",
        );
        db.prepare(
          "UPDATE remote_write SET status='verified' WHERE id='unknown'",
        ).run();
        const reminder = await provider.collect(ctx);
        expect(reminder?.text).toContain("Remote file changes were kept.");
        expect(reminder?.text).not.toContain("unconfirmed");
      }
      expect(
        db
          .prepare(
            "SELECT status,cleanup FROM shell_job WHERE job_id='disconnected'",
          )
          .get(),
      ).toEqual({ status: "lost", cleanup: "unconfirmed" });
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

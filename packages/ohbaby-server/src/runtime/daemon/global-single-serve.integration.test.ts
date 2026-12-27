import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { requestDirectoryHeaders } from "ohbaby-sdk";
import type {
  UiSessionActiveOwner,
  UiPermissionBinding,
  UiPermissionSnapshot,
  UiPromptReceipt,
  UiPromptResubmissionReceipt,
  UiPromptSubmission,
  UiSessionExport,
} from "ohbaby-sdk";
import { NodeSqliteConnection } from "../../../../ohbaby-agent/src/services/database/connection.js";
import { createRemoteUiBackendClient } from "../../protocols/jsonrpc/client.js";

interface ChildReady {
  readonly pid: number;
  readonly reused: boolean;
  readonly url: string;
}

const children: ChildProcessWithoutNullStreams[] = [];
const cleanupDirectories: string[] = [];
// A cold tsx child can take longer to load on Windows.
const CHILD_READY_TIMEOUT_MS = process.platform === "win32" ? 30_000 : 10_000;
const PROCESS_TEST_TIMEOUT_MS = process.platform === "win32" ? 60_000 : 20_000;

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child).catch(() => undefined);
    }
  }
  await Promise.all(
    cleanupDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

function spawnServe(input: {
  readonly authToken?: string;
  readonly blockingProvider?: {
    readonly gatePath: string;
    readonly startedPath: string;
    readonly movedSessionTools?: boolean;
    readonly backgroundDirectory?: string;
  };
  readonly failingProvider?: {
    readonly message: string;
    readonly status: number;
  };
  readonly dataHome?: string;
  readonly dbPath?: string;
  readonly homeDirectory: string;
  readonly ohbabyHome?: string;
  readonly workdir: string;
}): ChildProcessWithoutNullStreams {
  const mainUrl = pathToFileURL(
    resolve("packages/ohbaby-server/src/runtime/daemon/main.ts"),
  ).href;
  const approvalCommand = `node -e "require('node:fs').writeFileSync('approved.txt','ran in A')"`;
  const script = `
    const { startDaemonServer } = await import(${JSON.stringify(mainUrl)});
    const options = JSON.parse(process.env.OHBABY_TEST_INPUT);
    const { blockingProvider, failingProvider, ...serverOptions } = options;
    let llmClient;
    if (blockingProvider) {
      const { appendFileSync, existsSync } = await import("node:fs");
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const sentTools = new Set();
      llmClient = {
        config: {
          modelProfiles:[{model:"fake-model",contextWindowTokens:128000,reasoningCapabilities:{mode:"none",wire:"none",supportsDisabled:true}}],
          apiKeyEnv: "FAKE_API_KEY",
          baseUrl: "https://example.invalid/v1",
          interfaceProvider: "openai-compatible",
          maxTokens: 128,
          model: "fake-model",
          provider: "fake",
          temperature: 0,
        },
        provider: {
          client: { kind: "fake" },
          id: "fake",
          isAbortError: (error) => error instanceof Error && error.name === "AbortError",
          kind: "openai-compatible",
          async streamResponse(request) {
            if (JSON.stringify(request.messages).includes("Write a short conversation title")) {
              return (async function* () {
                yield { textDelta: "Process E2E", finishReason: "stop" };
              })();
            }
            if (blockingProvider.backgroundDirectory && request.purpose === "agent-step" && sentTools.size < 2) {
              const id = "job-" + sentTools.size;
              sentTools.add(id);
              return (async function* () {
                yield { finishReason: "tool_calls", toolCallDeltas: [{
                  index: 0, id, name: "bash",
                  argumentsDelta: JSON.stringify({command:"bash heartbeat.sh",cwd:blockingProvider.backgroundDirectory,run_in_background:true,timeout:30000}),
                }] };
              })();
            }
            if (blockingProvider.movedSessionTools && request.purpose === "agent-step") {
              const next = JSON.stringify(request.messages).includes("WRITE_NEXT_IN_B");
              const id = next ? "next-write" : "waiting-shell";
              if (!sentTools.has(id)) {
                sentTools.add(id);
                return (async function* () {
                  yield { finishReason: "tool_calls", toolCallDeltas: [{
                    index: 0, id, name: next ? "write" : "bash",
                    argumentsDelta: JSON.stringify(next
                      ? { file_path: "next-turn.txt", content: "ran in B" }
                      : { command: ${JSON.stringify(approvalCommand)} }),
                  }] };
                })();
              }
            }
            appendFileSync(blockingProvider.startedPath, "started\\n");
            return (async function* () {
              while (!existsSync(blockingProvider.gatePath)) {
                if (request.signal?.aborted) {
                  const error = new Error("provider request aborted");
                  error.name = "AbortError";
                  throw error;
                }
                await delay(10);
              }
              yield { textDelta: "done", finishReason: "stop" };
            })();
          },
        },
      };
    } else if (failingProvider) {
      llmClient = {
        config: {
          modelProfiles:[{model:"fake-model",contextWindowTokens:128000,reasoningCapabilities:{mode:"none",wire:"none",supportsDisabled:true}}],
          apiKeyEnv: "FAKE_API_KEY",
          baseUrl: "https://example.invalid/v1",
          interfaceProvider: "openai-compatible",
          maxTokens: 128,
          model: "fake-model",
          provider: "fake",
          temperature: 0,
        },
        provider: {
          client: { kind: "fake" },
          id: "fake",
          isAbortError: () => false,
          kind: "openai-compatible",
          async streamResponse(request) {
            if (JSON.stringify(request.messages).includes("Write a short conversation title")) {
              return (async function* () {
                yield { textDelta: "Process failure", finishReason: "stop" };
              })();
            }
            const error = new Error(failingProvider.message);
            error.status = failingProvider.status;
            error.headers = { "retry-after-ms": "0" };
            throw error;
          },
        },
      };
    }
    const server = await startDaemonServer({ ...serverOptions, ...(llmClient ? { llmClient } : {}), defaultPort: 0, packageVersion: "0.1.7" });
    process.stdout.write("OHBABY_TEST_READY " + JSON.stringify({ pid: process.pid, reused: server.reused, url: server.url }) + "\\n");
    if (!server.reused) {
      await new Promise((resolveStop) => {
        process.once("SIGTERM", () => {
          void server.stop().finally(resolveStop);
        });
      });
    }
  `;
  const childEnvironment: NodeJS.ProcessEnv = {
    ...process.env,
    OHBABY_TEST_INPUT: JSON.stringify(input),
    ...(input.ohbabyHome === undefined
      ? {}
      : { OHBABY_HOME: input.ohbabyHome }),
  };
  if (input.dataHome !== undefined) {
    delete childEnvironment.OHBABY_DB_PATH;
    if (process.platform === "win32") {
      childEnvironment.APPDATA = input.dataHome;
      childEnvironment.LOCALAPPDATA = input.dataHome;
      delete childEnvironment.XDG_DATA_HOME;
    } else {
      childEnvironment.XDG_DATA_HOME = input.dataHome;
    }
  }
  const child = spawn(process.execPath, ["--import", "tsx", "--eval", script], {
    env: childEnvironment,
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  return child;
}

function waitForReady(
  child: ChildProcessWithoutNullStreams,
): Promise<ChildReady> {
  return new Promise((resolveReady, reject) => {
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for child serve: ${stderr}`));
    }, CHILD_READY_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const line = stdout
        .split("\n")
        .find((candidate) => candidate.startsWith("OHBABY_TEST_READY "));
      if (!line) {
        return;
      }
      clearTimeout(timeout);
      try {
        resolveReady(
          JSON.parse(line.slice("OHBABY_TEST_READY ".length)) as ChildReady,
        );
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      if (stdout.trim().length === 0) {
        clearTimeout(timeout);
        reject(
          new Error(
            `Child serve exited before ready (code ${String(code)}): ${stderr}`,
          ),
        );
      }
    });
  });
}

function waitForExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolveExit, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("Timed out waiting for child process to exit"));
    }, 10_000);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolveExit();
    });
  });
}

async function waitForStarted(path: string, count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const started = await readFile(path, "utf8").catch(() => "");
    if (started.trim().split("\n").filter(Boolean).length >= count) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${String(count)} prompt starts`);
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
}

async function createServerSession(
  origin: string,
  headers: Record<string, string>,
): Promise<string> {
  const response = await fetch(`${origin}/v1/sessions`, {
    body: JSON.stringify({}),
    headers,
    method: "POST",
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    readonly session: { readonly id: string };
  };
  return body.session.id;
}

async function snapshotPrompts(
  origin: string,
  headers: Record<string, string>,
): Promise<readonly UiPromptSubmission[]> {
  const response = await fetch(`${origin}/v1/snapshot`, { headers });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    readonly snapshot: { readonly prompts?: readonly UiPromptSubmission[] };
  };
  return body.snapshot.prompts ?? [];
}

async function waitForPromptStatus(
  origin: string,
  headers: Record<string, string>,
  promptId: string,
  status: UiPromptSubmission["status"],
): Promise<UiPromptSubmission> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const prompt = (await snapshotPrompts(origin, headers)).find(
      (candidate) => candidate.promptId === promptId,
    );
    if (prompt?.status === status) return prompt;
    if (Date.now() >= deadline)
      throw new Error(
        `Timed out waiting for ${promptId} ${status}: ${prompt?.status ?? "missing"}`,
      );
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
}

async function acquirePromptLease(
  origin: string,
  headers: Record<string, string>,
  promptId: string,
): Promise<string> {
  const response = await fetch(
    `${origin}/v1/prompts/${encodeURIComponent(promptId)}/edit-lease`,
    {
      headers,
      method: "POST",
      body: JSON.stringify({}),
    },
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    readonly lease: { readonly editLeaseId: string };
  };
  return body.lease.editLeaseId;
}

async function resubmitRetained(
  origin: string,
  headers: Record<string, string>,
  promptId: string,
  input: {
    readonly editLeaseId: string;
    readonly operationId: string;
    readonly text: string;
  },
): Promise<UiPromptResubmissionReceipt> {
  const response = await fetch(
    `${origin}/v1/prompts/${encodeURIComponent(promptId)}/resubmit`,
    {
      headers,
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  const body = (await response.json()) as {
    readonly receipt: UiPromptResubmissionReceipt;
  };
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body.receipt;
}

async function startedCount(path: string): Promise<number> {
  return (await readFile(path, "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean).length;
}

describe("global single serve across real processes", () => {
  it.skipIf(process.platform === "win32").each([false, true])(
    "S3-10 keeps A-owned jobs controllable after removal and verifies cleanup on restart (switch primary to B: %s)",
    async (switchPrimary) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "ohbaby-job-ownership-")),
      );
      cleanupDirectories.push(root);
      const primary = join(root, "a");
      const other = join(root, "b");
      await mkdir(primary);
      await mkdir(other);
      await writeFile(
        join(other, "heartbeat.sh"),
        'while true; do echo "$OHBABY_WORKDIR"; sleep 0.1; done',
      );
      const gatePath = join(root, "gate");
      await writeFile(gatePath, "");
      const common = {
        authToken: "job-ownership",
        dbPath: join(root, "agent.db"),
        homeDirectory: join(root, "home"),
        ohbabyHome: join(root, "config"),
        workdir: primary,
      };
      const child = spawnServe({
        ...common,
        blockingProvider: {
          gatePath,
          startedPath: join(root, "started"),
          backgroundDirectory: other,
        },
      });
      const url = new URL((await waitForReady(child)).url);
      const open = (
        endpoint: URL,
        directory: string,
        sessionId?: string,
      ): ReturnType<typeof createRemoteUiBackendClient> =>
        createRemoteUiBackendClient({
          authToken: common.authToken,
          directory,
          host: endpoint.hostname,
          port: Number(endpoint.port),
          ...(sessionId
            ? { startupIntent: { resumeSessionId: sessionId } }
            : {}),
        });
      let client = open(url, primary);
      const { id: rootSessionId } = await client.createSession();
      const select = async (
        workspaceDirectory: string,
        additionalWorkspaceDirectories: string[],
      ): Promise<void> => {
        const response = await fetch(
          url.origin + "/v1/sessions/" + rootSessionId + "/workspace",
          {
            method: "POST",
            headers: {
              authorization: "Bearer " + common.authToken,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              workspaceDirectory,
              additionalWorkspaceDirectories,
            }),
          },
        );
        expect(response.status, await response.text()).toBe(200);
      };
      try {
        await select(primary, [other]);
        const accepted = await client.submitPromptAccepted("Launch two jobs", {
          sessionId: rootSessionId,
        });
        for (const callId of ["job-0", "job-1"]) {
          await expect
            .poll(
              async () => (await client.getSnapshot()).permissions[0]?.callId,
              { timeout: 6000 },
            )
            .toBe(callId);
          const [request] = (await client.getSnapshot()).permissions;
          expect(request.description).toContain(
            "execute " + join(other, "heartbeat.sh"),
          );
          expect(request.choices.map((c) => c.id)).toEqual([
            "allow_once",
            "reject",
          ]);
          await client.respondPermission(request.id, {
            choiceId: "allow_once",
          });
        }
        const completion = await client.waitForPrompt(accepted.promptId);
        expect(completion.prompt.status).toBe("succeeded");
        const jobs = await client.listShellJobs({ rootSessionId });
        expect(jobs.rows).toHaveLength(2);
        if (switchPrimary) {
          await select(other, [primary]);
          await client.dispose();
          client = open(url, other, rootSessionId);
          const moved = await client.submitPromptAndWait("continue in B", {
            sessionId: rootSessionId,
          });
          expect(moved.prompt.status).toBe("succeeded");
        }
        await select(switchPrimary ? other : primary, []);
        const remaining = await client.listShellJobs({ rootSessionId });
        expect(remaining.rows).toHaveLength(2);
        for (const row of remaining.rows) {
          expect(row).toMatchObject({
            canStop: true,
            managedByCurrentBackend: true,
            status: "running",
          });
        }
        const [first, second] = jobs.rows;
        const query = { rootSessionId, jobId: first.jobId };
        await expect
          .poll(async () => (await client.getShellJobOutput(query)).output)
          .toContain(other);
        const output = await client.getShellJobOutput(query);
        expect(output.job).toMatchObject({
          canStop: true,
          managedByCurrentBackend: true,
          status: "running",
        });
        await expect
          .poll(async () => (await client.getShellJobOutput(query)).outputBytes)
          .toBeGreaterThan(output.outputBytes);
        await client.stopShellJob(query);
        await expect
          .poll(async () => (await client.getShellJobOutput(query)).job.cleanup)
          .toBe("confirmed");
        expect(
          (
            await client.getShellJobOutput({
              rootSessionId,
              jobId: second.jobId,
            })
          ).job.status,
        ).toBe("running");
      } finally {
        await client.dispose();
      }
      child.kill("SIGTERM");
      await waitForExit(child);
      const restarted = spawnServe({ ...common, workdir: other });
      const after = new URL((await waitForReady(restarted)).url);
      const owner = open(after, switchPrimary ? other : primary, rootSessionId);
      try {
        const rows = (await owner.listShellJobs({ rootSessionId })).rows;
        expect(rows).toHaveLength(2);
        for (const row of rows)
          expect(row).toMatchObject({ cleanup: "confirmed", canStop: false });
        const db = new NodeSqliteConnection(common.dbPath);
        try {
          const jobs = db
            .prepare(
              "SELECT workspace_key, cwd FROM shell_job WHERE root_session_id=?",
            )
            .all(rootSessionId);
          expect(jobs).toEqual(
            Array.from({ length: 2 }, () => ({
              workspace_key: primary,
              cwd: other,
            })),
          );
        } finally {
          db.close();
        }
      } finally {
        await owner.dispose();
      }
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it.each(["approve", "stop"] as const)(
    "recovers the waiting run in A to %s after moving its session to B, and starts its next run in B",
    async (action) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "ohbaby-move-control-")),
      );
      cleanupDirectories.push(root);
      const source = join(root, "a");
      const target = join(root, "b");
      const gatePath = join(root, "release");
      await Promise.all([
        mkdir(source),
        mkdir(target),
        writeFile(gatePath, ""),
      ]);
      const child = spawnServe({
        authToken: "move-control",
        dbPath: join(root, "agent.db"),
        ohbabyHome: join(root, "config"),
        homeDirectory: join(root, "home"),
        workdir: source,
        blockingProvider: {
          gatePath,
          startedPath: join(root, "started"),
          movedSessionTools: true,
        },
      });
      const origin = new URL((await waitForReady(child)).url).origin;
      const globalHeaders = {
        authorization: "Bearer move-control",
        "content-type": "application/json",
      };
      async function register(
        directory: string,
        clientId: string,
        sessionId?: string,
      ) {
        const headers = {
          ...globalHeaders,
          "x-ohbaby-directory": directory,
          "x-ohbaby-client-id": clientId,
        };
        const response = await fetch(`${origin}/v1/clients`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            clientId,
            ...(sessionId
              ? { startupIntent: { resumeSessionId: sessionId } }
              : {}),
          }),
        });
        expect(response.status, await response.clone().text()).toBe(200);
        const binding = (await response.json()) as UiPermissionBinding;
        return { headers, binding };
      }
      const original = await register(source, "original");
      const sessionId = await createServerSession(origin, original.headers);
      const sessionUrl = `${origin}/v1/sessions/${sessionId}`;
      const submit = async (
        headers: Record<string, string>,
        text: string,
      ): Promise<string> => {
        const response = await fetch(`${origin}/v1/prompts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ sessionId, text, clientRequestId: text }),
        });
        expect(response.status, await response.clone().text()).toBe(202);
        return ((await response.json()) as UiPromptReceipt).promptId;
      };
      const permissions = async (
        client: Awaited<ReturnType<typeof register>>,
      ): Promise<UiPermissionSnapshot> => {
        const query = new URLSearchParams({
          rootSessionId: sessionId,
          permissionEpoch: client.binding.permissionEpoch,
          bindingGeneration: String(client.binding.bindingGeneration),
        });
        const response = await fetch(
          `${origin}/v1/permissions?${query.toString()}`,
          {
            headers: client.headers,
          },
        );
        expect(response.status, await response.clone().text()).toBe(200);
        return ((await response.json()) as { snapshot: UiPermissionSnapshot })
          .snapshot;
      };
      const firstPrompt = await submit(original.headers, "ASK_TO_RUN_IN_A");
      const sourceView = await register(source, "original", sessionId);
      await expect
        .poll(async () => (await permissions(sourceView)).requests.length, {
          timeout: 6000,
        })
        .toBe(1);
      const [waiting] = (await permissions(sourceView)).requests;
      const queued =
        action === "approve"
          ? await submit(original.headers, "queued while waiting for A")
          : undefined;
      if (queued)
        await waitForPromptStatus(origin, original.headers, queued, "queued");
      const move = await fetch(`${sessionUrl}/workspace`, {
        method: "POST",
        headers: globalHeaders,
        body: JSON.stringify({ workspaceDirectory: target }),
      });
      expect(move.status, await move.clone().text()).toBe(200);

      // A fresh client discovers the control target using just the session ID.
      const getOwner = async (): Promise<UiSessionActiveOwner> => {
        const response = await fetch(`${sessionUrl}/active-owner`, {
          headers: globalHeaders,
        });
        expect(response.status, await response.clone().text()).toBe(200);
        return (await response.json()) as UiSessionActiveOwner;
      };
      expect((await fetch(`${sessionUrl}/active-owner`)).status).toBe(401);
      if (queued) {
        const firstB = (await getOwner()).fileGeneration;
        for (const destination of [source, target]) {
          const again = await fetch(sessionUrl + "/workspace", {
            method: "POST",
            headers: globalHeaders,
            body: JSON.stringify({ workspaceDirectory: destination }),
          });
          expect(again.status, await again.clone().text()).toBe(200);
        }
        const query = new URLSearchParams({
          runtimeEpoch: sourceView.binding.permissionEpoch,
          bindingGeneration: String(sourceView.binding.bindingGeneration),
          root: "workspace",
          fileGeneration: firstB,
        });
        const stale = await fetch(sessionUrl + "/files?" + query.toString(), {
          headers: sourceView.headers,
        });
        expect(stale.status).toBe(409);
        expect(await stale.json()).toMatchObject({
          error: { code: "FILE_SCOPE_CHANGED" },
        });
      }
      const owner = await getOwner();
      expect(owner).toMatchObject({
        sessionId,
        nextDirectory: target,
        activeRun: { runId: waiting.runId, directory: source },
      });
      if (!owner.activeRun)
        throw new Error("No active owner for pending approval");
      const recovered = await register(
        owner.activeRun.directory,
        "fresh-tab",
        sessionId,
      );
      expect(recovered.binding.rootSessionId).toBe(sessionId);
      expect(
        (await permissions(recovered)).requests.map(({ id }) => id),
      ).toEqual([waiting.id]);
      const activeRun = owner.activeRun;
      const takeOver = async (requestId = waiting.id): Promise<Response> =>
        action === "approve"
          ? await fetch(`${origin}/v1/permissions/${requestId}`, {
              method: "POST",
              headers: recovered.headers,
              body: JSON.stringify({
                choiceId: "allow_once",
                context: recovered.binding,
              }),
            })
          : await fetch(`${sessionUrl}/abort`, {
              method: "POST",
              headers: recovered.headers,
              body: JSON.stringify({
                runId: activeRun.runId,
                runtimeEpoch: recovered.binding.permissionEpoch,
                bindingGeneration: recovered.binding.bindingGeneration,
              }),
            });
      const busy = await takeOver();
      expect(busy.status).toBe(409);
      expect(await busy.json()).toMatchObject({
        error: { code: "SESSION_OCCUPIED" },
      });
      const release = await fetch(`${origin}/v1/clients/current`, {
        method: "DELETE",
        headers: original.headers,
      });
      expect(release.status, await release.clone().text()).toBe(200);
      const control = await takeOver();
      expect(control.status, await control.clone().text()).toBe(200);
      if (action === "approve") {
        // Moving the workspace changed the approval context while the run stayed in A.
        await expect
          .poll(
            async () =>
              (await permissions(recovered)).requests.find(
                (r) => r.id !== waiting.id,
              )?.callId,
            { timeout: 6000 },
          )
          .toBe(waiting.callId);
        const { requests } = await permissions(recovered);
        expect(requests).toHaveLength(1);
        const [updated] = requests;
        expect(updated.sessionId).toBe(sessionId);
        expect(updated.choices.map((c) => c.id)).toEqual([
          "allow_once",
          "reject",
        ]);
        expect(updated.id).not.toBe(waiting.id);
        expect(updated.runId).toBe(waiting.runId);
        expect(updated.command).toBe(waiting.command);
        expect(updated.description).toContain(source);
        await expect(
          readFile(join(source, "approved.txt")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        const approval = await takeOver(updated.id);
        expect(approval.status, await approval.clone().text()).toBe(200);
        await waitForPromptStatus(
          origin,
          recovered.headers,
          firstPrompt,
          "succeeded",
        );
        expect(await readFile(join(source, "approved.txt"), "utf8")).toBe(
          "ran in A",
        );
      } else {
        await waitForPromptStatus(
          origin,
          recovered.headers,
          firstPrompt,
          "interrupted",
        );
        await expect(
          readFile(join(source, "approved.txt")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }
      await expect(
        readFile(join(target, "approved.txt")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect
        .poll(async () => (await getOwner()).activeRun, { timeout: 6000 })
        .toBeNull();
      const finished = await getOwner();
      expect(finished.nextDirectory).toBe(target);
      const next = await register(
        finished.nextDirectory,
        "fresh-tab",
        sessionId,
      );
      if (queued)
        await waitForPromptStatus(origin, next.headers, queued, "succeeded");
      const permission = await fetch(`${origin}/v1/permission`, {
        method: "PATCH",
        headers: next.headers,
        body: JSON.stringify({
          sessionId,
          context: next.binding,
          level: "full-access",
        }),
      });
      expect(permission.status).toBe(200);
      const followup = await submit(next.headers, "WRITE_NEXT_IN_B");
      await waitForPromptStatus(origin, next.headers, followup, "succeeded");
      expect(await readFile(join(target, "next-turn.txt"), "utf8")).toBe(
        "ran in B",
      );
      await expect(
        readFile(join(source, "next-turn.txt")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it.each([
    ["into another workspace", true],
    ["out of every workspace", false],
  ])(
    "keeps a chat in the catalog after its workspace is deleted and preserves its history when moved %s",
    async (_into, intoTarget) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "ohbaby-real-missing-chat-workspace-")),
      );
      cleanupDirectories.push(root);
      const source = join(root, "项目 A");
      const target = join(root, "target");
      await mkdir(source);
      await mkdir(target);
      const gatePath = join(root, "release");
      await writeFile(gatePath, "");
      const child = spawnServe({
        authToken: "missing-chat-e2e",
        blockingProvider: { gatePath, startedPath: join(root, "started.log") },
        dbPath: join(root, "agent.db"),
        homeDirectory: join(root, "home"),
        ohbabyHome: join(root, "config"),
        workdir: source,
      });
      const { url } = await waitForReady(child);
      const origin = new URL(url).origin;
      const globalHeaders = {
        authorization: "Bearer missing-chat-e2e",
        "content-type": "application/json",
      };
      const register = async (
        directory: string,
      ): Promise<Record<string, string>> => {
        const headers = {
          ...globalHeaders,
          ...requestDirectoryHeaders(directory),
          "x-ohbaby-client-id": "missing-chat-client",
        };
        const response = await fetch(`${origin}/v1/clients`, {
          method: "POST",
          headers,
          body: JSON.stringify({ clientId: "missing-chat-client" }),
        });
        expect(response.status).toBe(200);
        return headers;
      };
      const sourceHeaders = await register(source);
      const created = await fetch(`${origin}/v1/sessions`, {
        method: "POST",
        headers: sourceHeaders,
        body: "{}",
      });
      expect(created.status).toBe(200);
      const {
        session: { id },
        runtimeEpoch,
        bindingGeneration,
      } = (await created.json()) as {
        session: { id: string };
        runtimeEpoch: string;
        bindingGeneration: number;
      };
      const sessionUrl = `${origin}/v1/sessions/${id}`;
      const query = new URLSearchParams({
        runtimeEpoch,
        bindingGeneration: String(bindingGeneration),
      });
      const scope = await fetch(
        `${sessionUrl}/files/scope?${query.toString()}`,
        {
          headers: sourceHeaders,
        },
      );
      expect(scope.status).toBe(200);
      const { fileGeneration, sessionRootPath } = (await scope.json()) as {
        fileGeneration: string;
        sessionRootPath: string;
      };
      query.set("fileGeneration", fileGeneration);
      const listFiles = (area: "workspace" | "session"): Promise<Response> =>
        fetch(`${sessionUrl}/files?${query.toString()}&root=${area}`, {
          headers: sourceHeaders,
        });
      const prompt = "A message saved before deleting the folder";
      const accepted = await fetch(`${origin}/v1/prompts`, {
        method: "POST",
        headers: sourceHeaders,
        body: JSON.stringify({
          clientRequestId: "saved-prompt",
          sessionId: id,
          text: prompt,
        }),
      });
      expect(accepted.status).toBe(202);
      const { promptId } = (await accepted.json()) as UiPromptReceipt;
      await waitForPromptStatus(origin, sourceHeaders, promptId, "succeeded");
      await writeFile(join(sessionRootPath, "report.csv"), "session output");
      await rm(source, { recursive: true });

      const missing = await listFiles("workspace");
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({
        error: { code: "FILE_NOT_FOUND" },
      });
      const scratch = await listFiles("session");
      expect(scratch.status).toBe(200);
      expect(await scratch.json()).toMatchObject({
        entries: [{ name: "report.csv" }],
        fileGeneration,
      });
      // Retry the same root and generation after the project folder is restored.
      await mkdir(source);
      await writeFile(join(source, "restored.txt"), "back online");
      const restored = await listFiles("workspace");
      expect(restored.status).toBe(200);
      expect(await restored.json()).toMatchObject({
        entries: [{ name: "restored.txt" }],
        fileGeneration,
      });
      await rm(source, { recursive: true });

      const catalog = await fetch(`${origin}/v1/sessions`, {
        headers: globalHeaders,
      });
      expect(await catalog.json()).toMatchObject({ sessions: [{ id }] });
      const unavailable = await fetch(`${sessionUrl}/select`, {
        method: "PATCH",
        headers: sourceHeaders,
      });
      expect(unavailable.status).toBe(400);
      expect(await unavailable.json()).toMatchObject({
        error: {
          code: "directory-unavailable",
          message: `The workspace folder is missing or unreadable: ${source}`,
        },
      });
      // Out of every workspace, the chat runs where new chats without one do.
      const destination = intoTarget
        ? target
        : join(root, "config", "workspace", "default");
      const move = await fetch(`${sessionUrl}/workspace`, {
        method: "POST",
        headers: globalHeaders,
        body: JSON.stringify({
          workspaceDirectory: intoTarget ? target : null,
        }),
      });
      expect(move.status).toBe(200);
      expect(await move.json()).toMatchObject({
        session: { id, pendingWorkingDirectory: destination },
      });

      const targetHeaders = await register(destination);
      const select = await fetch(`${sessionUrl}/select`, {
        method: "PATCH",
        headers: targetHeaders,
      });
      expect(select.status).toBe(200);
      const exported = await fetch(`${sessionUrl}/export?format=jsonl`, {
        headers: targetHeaders,
      });
      expect(exported.status).toBe(200);
      const artifact = (await exported.json()) as { export: UiSessionExport };
      expect(artifact.export.content).toContain(prompt);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "archives, restores, restarts and permanently deletes sessions through the real daemon",
    async () => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "ohbaby-real-archive-")),
      );
      cleanupDirectories.push(root);
      const repo = join(root, "repo");
      await mkdir(repo);
      const common = {
        authToken: "archive-e2e",
        dbPath: join(root, "agent.db"),
        homeDirectory: join(root, "home"),
        ohbabyHome: join(root, "config"),
        workdir: repo,
      };
      const child = spawnServe(common);
      const ready = await waitForReady(child);
      let origin = new URL(ready.url).origin;
      const headers = {
        authorization: `Bearer ${common.authToken}`,
        "content-type": "application/json",
        "x-ohbaby-directory": repo,
        "x-ohbaby-client-id": "archive-client",
      };
      const globalHeaders = {
        authorization: headers.authorization,
        "content-type": "application/json",
      };
      expect(
        (
          await fetch(`${origin}/v1/clients`, {
            method: "POST",
            headers,
            body: JSON.stringify({ clientId: "archive-client" }),
          })
        ).status,
      ).toBe(200);
      const id = await createServerSession(origin, headers);
      const url = (): string => `${origin}/v1/sessions/${id}`;
      expect(
        (await fetch(url(), { method: "DELETE", headers: globalHeaders }))
          .status,
      ).toBe(409);
      expect(
        (await fetch(`${url()}/archive`, { method: "PATCH", headers })).status,
      ).toBe(200);
      const archived = await (
        await fetch(`${origin}/v1/sessions?status=archived`, {
          headers: globalHeaders,
        })
      ).json();
      expect(archived).toMatchObject({
        sessions: [{ id, status: "archived" }],
      });
      expect(
        (
          await fetch(`${origin}/v1/scopes/hide`, {
            method: "POST",
            headers: globalHeaders,
            body: JSON.stringify({ directory: repo }),
          })
        ).status,
      ).toBe(200);
      const restored = await fetch(`${url()}/unarchive`, {
        method: "POST",
        headers: globalHeaders,
      });
      expect(restored.status).toBe(200);
      expect(await restored.json()).toMatchObject({
        session: { id, status: "active" },
      });
      const scopes = await (
        await fetch(`${origin}/v1/scopes`, { headers: globalHeaders })
      ).json();
      expect(scopes).toMatchObject({
        scopes: [expect.objectContaining({ available: true })],
      });
      expect(
        (await fetch(`${url()}/archive`, { method: "PATCH", headers })).status,
      ).toBe(200);
      child.kill("SIGTERM");
      await waitForExit(child);
      await rm(repo, { recursive: true });
      const defaultDirectory = join(common.ohbabyHome, "workspace", "default");
      await mkdir(defaultDirectory, { recursive: true });
      const restarted = spawnServe({ ...common, workdir: defaultDirectory });
      origin = new URL((await waitForReady(restarted)).url).origin;
      const missingFolderRestore = await fetch(`${url()}/unarchive`, {
        method: "POST",
        headers: globalHeaders,
      });
      expect(missingFolderRestore.status).toBe(200);
      expect(await missingFolderRestore.json()).toMatchObject({
        session: {
          id,
          workspaceDirectory: null,
          pendingWorkingDirectory: await realpath(defaultDirectory),
        },
      });
      const defaultHeaders = {
        ...headers,
        "x-ohbaby-directory": defaultDirectory,
      };
      expect(
        (
          await fetch(`${origin}/v1/clients`, {
            method: "POST",
            headers: defaultHeaders,
            body: JSON.stringify({ clientId: "archive-client" }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${url()}/archive`, {
            method: "PATCH",
            headers: defaultHeaders,
          })
        ).status,
      ).toBe(200);
      const deleted = await fetch(url(), {
        method: "DELETE",
        headers: globalHeaders,
      });
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toMatchObject({ deletedSessionIds: [id] });
      const listed = await (
        await fetch(`${origin}/v1/sessions?status=archived`, {
          headers: globalHeaders,
        })
      ).json();
      expect(listed).toMatchObject({ sessions: [] });
      expect(
        (
          await fetch(`${url()}/unarchive`, {
            method: "POST",
            headers: globalHeaders,
          })
        ).status,
      ).toBe(404);
      restarted.kill("SIGTERM");
      await waitForExit(restarted);
    },
    Math.max(30_000, PROCESS_TEST_TIMEOUT_MS),
  );

  it(
    "reuses the default workspace without registering it as a project",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "ohbaby-real-default-reuse-"));
      cleanupDirectories.push(root);
      const ohbabyHome = join(root, "config");
      const workdir = join(ohbabyHome, "workspace", "default");
      await mkdir(workdir, { recursive: true });
      const common = {
        authToken: "default_workspace_reuse_test",
        dbPath: join(root, "agent.db"),
        homeDirectory: join(root, "home"),
        ohbabyHome,
        workdir,
      };

      const firstChild = spawnServe(common);
      const first = await waitForReady(firstChild);
      expect(first.reused).toBe(false);
      const secondChild = spawnServe(common);
      const second = await waitForReady(secondChild);
      await waitForExit(secondChild);

      expect(second.reused).toBe(true);
      expect(new URL(second.url).origin).toBe(new URL(first.url).origin);
      const scopes = await fetch(`${new URL(first.url).origin}/v1/scopes`, {
        headers: { authorization: `Bearer ${common.authToken}` },
      });
      expect(scopes.status).toBe(200);
      expect(await scopes.json()).toMatchObject({ scopes: [] });
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "opens an empty current database and leaves the legacy database untouched",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "ohbaby-real-data-root-"));
      cleanupDirectories.push(root);
      const repo = join(root, "repo");
      const dataHome = join(root, "data");
      const legacyDataRoot = join(dataHome, "ohbaby-agent");
      const legacyDatabasePath = join(legacyDataRoot, "ohbaby-agent.db");
      await mkdir(join(repo, ".git"), { recursive: true });
      await mkdir(legacyDataRoot, { recursive: true });
      const legacyDatabase = new NodeSqliteConnection(legacyDatabasePath);
      legacyDatabase.exec("CREATE TABLE migration_probe (value TEXT NOT NULL)");
      legacyDatabase.exec(
        "INSERT INTO migration_probe (value) VALUES ('preserved')",
      );
      legacyDatabase.close();
      const originalBytes = await readFile(legacyDatabasePath);

      const child = spawnServe({
        dataHome,
        homeDirectory: join(root, "home"),
        workdir: repo,
      });
      await waitForReady(child);

      const database = new NodeSqliteConnection(
        join(dataHome, "ohbaby", "ohbaby.db"),
      );
      try {
        expect(
          database.prepare("SELECT id FROM session LIMIT 1").get(),
        ).toBeUndefined();
        expect(
          database
            .prepare(
              "SELECT name FROM sqlite_schema WHERE name = 'migration_probe'",
            )
            .get(),
        ).toBeUndefined();
      } finally {
        database.close();
      }
      await expect(readFile(legacyDatabasePath)).resolves.toEqual(
        originalBytes,
      );
      child.kill("SIGTERM");
      await waitForExit(child);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "reuses the first listener when started from another repository",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "ohbaby-real-global-serve-"));
      cleanupDirectories.push(root);
      const repoA = join(root, "repo-a");
      const repoB = join(root, "repo-b");
      await mkdir(join(repoA, ".git"), { recursive: true });
      await mkdir(join(repoB, ".git"), { recursive: true });
      const common = {
        dbPath: join(root, "agent.db"),
        homeDirectory: join(root, "home"),
      };

      const firstChild = spawnServe({ ...common, workdir: repoA });
      const first = await waitForReady(firstChild);
      expect(first.reused).toBe(false);

      const secondChild = spawnServe({ ...common, workdir: repoB });
      const second = await waitForReady(secondChild);
      await waitForExit(secondChild);

      expect(second.reused).toBe(true);
      expect(second.pid).not.toBe(first.pid);
      expect(new URL(second.url).origin).toBe(new URL(first.url).origin);
      expect(new URL(second.url).hash).toContain("directory=");
      expect(firstChild.exitCode).toBeNull();

      firstChild.kill("SIGTERM");
      await waitForExit(firstChild);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "admits ten concurrent sessions and keeps the eleventh durable through a real daemon process",
    async () => {
      const root = await mkdtemp(
        join(tmpdir(), "ohbaby-real-prompt-concurrency-"),
      );
      cleanupDirectories.push(root);
      const repo = join(root, "repo");
      await mkdir(join(repo, ".git"), { recursive: true });
      const authToken = "process-e2e-token";
      const gatePath = join(root, "release");
      const startedPath = join(root, "started.log");
      const child = spawnServe({
        authToken,
        blockingProvider: { gatePath, startedPath },
        dbPath: join(root, "agent.db"),
        homeDirectory: join(root, "home"),
        workdir: repo,
      });
      const ready = await waitForReady(child);
      const origin = new URL(ready.url).origin;
      const headers = {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
        "x-ohbaby-client-id": "process_client",
        "x-ohbaby-directory": repo,
      };
      const registered = await fetch(`${origin}/v1/clients`, {
        body: JSON.stringify({ clientId: "process_client" }),
        headers,
        method: "POST",
      });
      expect(registered.status).toBe(200);

      const receipts: {
        readonly clientRequestId: string;
        readonly promptId: string;
      }[] = [];
      const sessionIds: string[] = [];
      for (let index = 1; index <= 11; index += 1) {
        const sessionId = await createServerSession(origin, headers);
        sessionIds.push(sessionId);
        const response = await fetch(`${origin}/v1/prompts`, {
          body: JSON.stringify({
            clientRequestId: `process_request_${String(index)}`,
            sessionId,
            text: `process prompt ${String(index)}`,
          }),
          headers,
          method: "POST",
        });
        expect(response.status).toBe(202);
        const receipt = (await response.json()) as {
          readonly clientRequestId: string;
          readonly promptId: string;
        };
        expect(receipt.clientRequestId).toBe(
          `process_request_${String(index)}`,
        );
        receipts.push(receipt);
      }

      const retried = await fetch(`${origin}/v1/prompts`, {
        body: JSON.stringify({
          clientRequestId: "process_request_11",
          sessionId: sessionIds[10],
          text: "process prompt 11",
        }),
        headers,
        method: "POST",
      });
      expect(retried.status).toBe(202);
      await expect(retried.json()).resolves.toMatchObject({
        clientRequestId: "process_request_11",
        promptId: receipts[10]?.promptId,
      });

      await waitForStarted(startedPath, 10);
      const queuedSnapshot = await fetch(`${origin}/v1/snapshot`, { headers });
      const queuedBody = (await queuedSnapshot.json()) as {
        readonly snapshot: {
          readonly prompts?: readonly {
            readonly promptId: string;
            readonly clientRequestId: string;
            readonly status: string;
          }[];
        };
      };
      expect(
        queuedBody.snapshot.prompts?.find(
          (prompt) => prompt.promptId === receipts[10]?.promptId,
        ),
      ).toMatchObject({
        clientRequestId: "process_request_11",
        status: "queued",
      });

      await writeFile(gatePath, "release", "utf8");
      await waitForStarted(startedPath, 11);
      child.kill("SIGTERM");
      await waitForExit(child);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "retains queued work after a crash and explicitly resubmits one original prompt idempotently",
    async () => {
      const root = await mkdtemp(
        join(tmpdir(), "ohbaby-real-prompt-recovery-"),
      );
      cleanupDirectories.push(root);
      const repo = join(root, "repo");
      await mkdir(join(repo, ".git"), { recursive: true });
      const authToken = "process-recovery-token";
      const gatePath = join(root, "release");
      const startedPath = join(root, "started.log");
      const common = {
        authToken,
        blockingProvider: { gatePath, startedPath },
        dbPath: join(root, "agent.db"),
        homeDirectory: join(root, "home"),
        workdir: repo,
      };
      const firstChild = spawnServe(common);
      const first = await waitForReady(firstChild);
      const firstOrigin = new URL(first.url).origin;
      const headers = {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
        "x-ohbaby-client-id": "recovery_client",
        "x-ohbaby-directory": repo,
      };
      await fetch(`${firstOrigin}/v1/clients`, {
        body: JSON.stringify({ clientId: "recovery_client" }),
        headers,
        method: "POST",
      });
      const sessionIds: string[] = [];
      let activePromptId = "";
      let queuedPromptId = "";
      let queuedReceipt: UiPromptReceipt | undefined;
      for (let index = 1; index <= 11; index += 1) {
        const sessionId = await createServerSession(firstOrigin, headers);
        sessionIds.push(sessionId);
        const response = await fetch(`${firstOrigin}/v1/prompts`, {
          body: JSON.stringify({
            clientRequestId: `recovery_request_${String(index)}`,
            sessionId,
            text: `recovery prompt ${String(index)}`,
          }),
          headers,
          method: "POST",
        });
        expect(response.status).toBe(202);
        const receipt = (await response.json()) as UiPromptReceipt;
        if (index === 1) {
          activePromptId = receipt.promptId;
        }
        if (index === 11) {
          queuedPromptId = receipt.promptId;
          queuedReceipt = receipt;
        }
      }
      await waitForStarted(startedPath, 10);
      firstChild.kill("SIGKILL");
      await waitForExit(firstChild);

      await writeFile(gatePath, "release", "utf8");
      const secondChild = spawnServe(common);
      const second = await waitForReady(secondChild);
      const secondOrigin = new URL(second.url).origin;
      await fetch(`${secondOrigin}/v1/clients`, {
        body: JSON.stringify({ clientId: "recovery_client" }),
        headers,
        method: "POST",
      });
      const sessionHeaders: Record<string, Record<string, string>> = {};
      for (let index = 1; index <= 11; index += 1) {
        const sessionId = sessionIds[index - 1];
        const clientId = `recovery_view_${String(index)}`;
        const scopedHeaders = {
          ...headers,
          "x-ohbaby-client-id": clientId,
        };
        sessionHeaders[sessionId] = scopedHeaders;
        const registered = await fetch(`${secondOrigin}/v1/clients`, {
          body: JSON.stringify({
            clientId,
            startupIntent: { resumeSessionId: sessionId },
          }),
          headers: scopedHeaders,
          method: "POST",
        });
        expect(registered.status).toBe(200);
      }
      const deadline = Date.now() + 10_000;
      let statuses: string[] = [];
      for (;;) {
        statuses = await Promise.all(
          Array.from({ length: 11 }, async (_unused, zeroBasedIndex) => {
            const sessionId = sessionIds[zeroBasedIndex];
            const response = await fetch(`${secondOrigin}/v1/snapshot`, {
              headers: sessionHeaders[sessionId],
            });
            const body = (await response.json()) as {
              readonly snapshot: {
                readonly prompts?: readonly {
                  readonly promptId: string;
                  readonly status: string;
                }[];
              };
            };
            const prompt = body.snapshot.prompts?.[0];
            if (zeroBasedIndex === 10) {
              expect(prompt?.promptId).toBe(queuedPromptId);
            }
            return prompt?.status ?? "missing";
          }),
        );
        if (
          statuses[10] === "retained" &&
          statuses.filter((status) => status === "interrupted").length === 10
        ) {
          break;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for recovery statuses: ${statuses.join(",")}`,
          );
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      }
      expect(statuses[10]).toBe("retained");
      expect(
        statuses.filter((status) => status === "interrupted"),
      ).toHaveLength(10);

      expect(await startedCount(startedPath)).toBe(10);
      if (!queuedReceipt) throw new Error("Missing durable queued receipt");
      const queuedHeaders = sessionHeaders[queuedReceipt.sessionId];
      const retained = await waitForPromptStatus(
        secondOrigin,
        queuedHeaders,
        queuedPromptId,
        "retained",
      );
      expect(retained).toMatchObject({
        userMessageId: queuedReceipt.userMessageId,
        createdAt: queuedReceipt.createdAt,
      });
      const editLeaseId = await acquirePromptLease(
        secondOrigin,
        queuedHeaders,
        queuedPromptId,
      );
      const retryInput = {
        editLeaseId,
        operationId: "recovered-send-11",
        text: retained.text,
      };
      const [receipt, duplicate] = await Promise.all([
        resubmitRetained(
          secondOrigin,
          queuedHeaders,
          queuedPromptId,
          retryInput,
        ),
        resubmitRetained(
          secondOrigin,
          queuedHeaders,
          queuedPromptId,
          retryInput,
        ),
      ]);
      expect(duplicate).toEqual(receipt);
      expect(receipt).toMatchObject({
        promptId: queuedPromptId,
        userMessageId: queuedReceipt.userMessageId,
        sessionId: queuedReceipt.sessionId,
      });
      const sent = await waitForPromptStatus(
        secondOrigin,
        queuedHeaders,
        queuedPromptId,
        "succeeded",
      );
      expect(sent).toMatchObject({
        createdAt: queuedReceipt.createdAt,
        userMessageId: queuedReceipt.userMessageId,
      });
      expect(
        await resubmitRetained(
          secondOrigin,
          queuedHeaders,
          queuedPromptId,
          retryInput,
        ),
      ).toEqual(receipt);
      expect(await startedCount(startedPath)).toBe(11);
      const database = new NodeSqliteConnection(common.dbPath);
      try {
        expect(
          database
            .prepare<{
              count: number;
            }>(
              "SELECT COUNT(*) AS count FROM message WHERE id = ? AND session_id = ?",
            )
            .get(queuedReceipt.userMessageId, queuedReceipt.sessionId)?.count,
        ).toBe(1);
        expect(
          database
            .prepare<{
              count: number;
            }>(
              "SELECT COUNT(*) AS count FROM run_ledger WHERE session_id = ? AND context_scope_id IS NULL",
            )
            .get(queuedReceipt.sessionId)?.count,
        ).toBe(1);
        expect(
          database
            .prepare<{
              count: number;
            }>(
              "SELECT COUNT(*) AS count FROM prompt_resubmission WHERE operation_id = ?",
            )
            .get(retryInput.operationId)?.count,
        ).toBe(1);
      } finally {
        database.close();
      }

      const endpoint = new URL(second.url);
      const recoveredClient = createRemoteUiBackendClient({
        authToken,
        clientId: "recovery_client",
        directory: repo,
        host: endpoint.hostname,
        port: Number(endpoint.port),
        startupIntent: { resumeSessionId: sessionIds[0] },
      });
      try {
        const completion = await recoveredClient.waitForPrompt(activePromptId);
        expect(completion.prompt.promptId).toBe(activePromptId);
        expect(completion.prompt.status).toBe("interrupted");
        expect(completion.prompt.endedAt).toBeTypeOf("string");
        expect(completion.prompt.error).toMatchObject({
          code: "PROCESS_INTERRUPTED",
          source: "runtime",
        });
      } finally {
        await recoveredClient.dispose();
      }

      secondChild.kill("SIGTERM");
      await waitForExit(secondChild);
      const thirdChild = spawnServe(common);
      const third = await waitForReady(thirdChild);
      const thirdOrigin = new URL(third.url).origin;
      const reconnected = await fetch(`${thirdOrigin}/v1/clients`, {
        body: JSON.stringify({
          clientId: queuedHeaders["x-ohbaby-client-id"],
          startupIntent: { resumeSessionId: queuedReceipt.sessionId },
        }),
        headers: queuedHeaders,
        method: "POST",
      });
      expect(reconnected.status).toBe(200);
      expect(
        await resubmitRetained(
          thirdOrigin,
          queuedHeaders,
          queuedPromptId,
          retryInput,
        ),
      ).toEqual(receipt);
      const persisted = await waitForPromptStatus(
        thirdOrigin,
        queuedHeaders,
        queuedPromptId,
        "succeeded",
      );
      expect(persisted).toMatchObject({
        runId: sent.runId,
        userMessageId: sent.userMessageId,
        createdAt: sent.createdAt,
      });
      expect(await startedCount(startedPath)).toBe(11);
      thirdChild.kill("SIGTERM");
      await waitForExit(thirdChild);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "preserves queued edit and cancel decisions across a real daemon restart",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "ohbaby-real-prompt-edit-"));
      cleanupDirectories.push(root);
      const repo = join(root, "repo");
      await mkdir(join(repo, ".git"), { recursive: true });
      const authToken = "process-edit-token";
      const gatePath = join(root, "release");
      const startedPath = join(root, "started.log");
      const common = {
        authToken,
        blockingProvider: { gatePath, startedPath },
        dbPath: join(root, "agent.db"),
        homeDirectory: join(root, "home"),
        workdir: repo,
      };
      const firstChild = spawnServe(common);
      const first = await waitForReady(firstChild);
      const firstOrigin = new URL(first.url).origin;
      const headers = {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
        "x-ohbaby-client-id": "edit_client",
        "x-ohbaby-directory": repo,
      };
      await fetch(`${firstOrigin}/v1/clients`, {
        body: JSON.stringify({ clientId: "edit_client" }),
        headers,
        method: "POST",
      });
      const sessionId = await createServerSession(firstOrigin, headers);
      const receipts: { readonly promptId: string }[] = [];
      for (const [index, text] of [
        "active",
        "before edit",
        "cancel me",
      ].entries()) {
        const response = await fetch(`${firstOrigin}/v1/prompts`, {
          body: JSON.stringify({
            clientRequestId: `edit_request_${String(index)}`,
            sessionId,
            text,
          }),
          headers,
          method: "POST",
        });
        expect(response.status).toBe(202);
        receipts.push((await response.json()) as { promptId: string });
      }
      await waitForStarted(startedPath, 1);
      const snapshotResponse = await fetch(`${firstOrigin}/v1/snapshot`, {
        headers,
      });
      const snapshotBody = (await snapshotResponse.json()) as {
        readonly snapshot: {
          readonly prompts?: readonly {
            readonly promptId: string;
            readonly updatedAt: string;
          }[];
        };
      };
      const editable = snapshotBody.snapshot.prompts?.find(
        (prompt) => prompt.promptId === receipts[1]?.promptId,
      );
      const cancellable = snapshotBody.snapshot.prompts?.find(
        (prompt) => prompt.promptId === receipts[2]?.promptId,
      );
      if (!editable || !cancellable) {
        throw new Error("Expected queued prompts before process restart");
      }
      const leaseResponse = await fetch(
        `${firstOrigin}/v1/prompts/${encodeURIComponent(editable.promptId)}/edit-lease`,
        {
          body: JSON.stringify({ ownerClientId: "edit_client" }),
          headers,
          method: "POST",
        },
      );
      expect(leaseResponse.status).toBe(200);
      const leaseBody = (await leaseResponse.json()) as {
        readonly lease: { readonly editLeaseId: string };
      };
      const edited = await fetch(
        `${firstOrigin}/v1/prompts/${encodeURIComponent(editable.promptId)}`,
        {
          body: JSON.stringify({
            editLeaseId: leaseBody.lease.editLeaseId,
            text: "after edit",
          }),
          headers,
          method: "PATCH",
        },
      );
      expect(edited.status).toBe(200);
      const cancelled = await fetch(
        `${firstOrigin}/v1/prompts/${encodeURIComponent(cancellable.promptId)}`,
        {
          body: JSON.stringify({}),
          headers,
          method: "DELETE",
        },
      );
      expect(cancelled.status).toBe(200);

      firstChild.kill("SIGKILL");
      await waitForExit(firstChild);
      await writeFile(gatePath, "release", "utf8");

      const secondChild = spawnServe(common);
      const second = await waitForReady(secondChild);
      const secondOrigin = new URL(second.url).origin;
      await fetch(`${secondOrigin}/v1/clients`, {
        body: JSON.stringify({
          clientId: "edit_client",
          startupIntent: { resumeSessionId: sessionId },
        }),
        headers,
        method: "POST",
      });
      const retained = await waitForPromptStatus(
        secondOrigin,
        headers,
        editable.promptId,
        "retained",
      );
      expect(retained.text).toBe("after edit");
      expect(
        (await snapshotPrompts(secondOrigin, headers)).find(
          (prompt) => prompt.promptId === cancellable.promptId,
        )?.status,
      ).toBe("cancelled");
      expect(await startedCount(startedPath)).toBe(1);
      const newLease = await acquirePromptLease(
        secondOrigin,
        headers,
        editable.promptId,
      );
      await resubmitRetained(secondOrigin, headers, editable.promptId, {
        editLeaseId: newLease,
        operationId: "send-edited-retained",
        text: retained.text,
      });
      await waitForStarted(startedPath, 2);
      const deadline = Date.now() + 10_000;
      for (;;) {
        const response = await fetch(`${secondOrigin}/v1/snapshot`, {
          headers,
        });
        const body = (await response.json()) as {
          readonly snapshot: {
            readonly prompts?: readonly {
              readonly promptId: string;
              readonly status: string;
              readonly text: string;
            }[];
          };
        };
        const prompts = body.snapshot.prompts ?? [];
        const active = prompts.find(
          (prompt) => prompt.promptId === receipts[0]?.promptId,
        );
        const editedPrompt = prompts.find(
          (prompt) => prompt.promptId === receipts[1]?.promptId,
        );
        const cancelledPrompt = prompts.find(
          (prompt) => prompt.promptId === receipts[2]?.promptId,
        );
        if (
          active?.status === "interrupted" &&
          editedPrompt?.status === "succeeded" &&
          cancelledPrompt?.status === "cancelled"
        ) {
          expect(editedPrompt.text).toBe("after edit");
          break;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for edited prompt recovery`);
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      }
      secondChild.kill("SIGTERM");
      await waitForExit(secondChild);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "atomically rejects the 101st queued prompt with scheduler fields in a real process",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "ohbaby-real-prompt-limit-"));
      cleanupDirectories.push(root);
      const repo = join(root, "repo");
      await mkdir(join(repo, ".git"), { recursive: true });
      const authToken = "process-limit-token";
      const gatePath = join(root, "release");
      const startedPath = join(root, "started.log");
      const child = spawnServe({
        authToken,
        blockingProvider: { gatePath, startedPath },
        dbPath: join(root, "agent.db"),
        homeDirectory: join(root, "home"),
        workdir: repo,
      });
      const ready = await waitForReady(child);
      const origin = new URL(ready.url).origin;
      const headers = {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
        "x-ohbaby-client-id": "limit_client",
        "x-ohbaby-directory": repo,
      };
      await fetch(`${origin}/v1/clients`, {
        body: JSON.stringify({ clientId: "limit_client" }),
        headers,
        method: "POST",
      });
      const sessionId = await createServerSession(origin, headers);
      const active = await fetch(`${origin}/v1/prompts`, {
        body: JSON.stringify({
          clientRequestId: "limit_request_active",
          sessionId,
          text: "active",
        }),
        headers,
        method: "POST",
      });
      expect(active.status).toBe(202);
      await waitForStarted(startedPath, 1);
      const admissionResponses = await Promise.all(
        Array.from({ length: 101 }, async (_unused, zeroBasedIndex) => {
          const index = zeroBasedIndex + 1;
          return fetch(`${origin}/v1/prompts`, {
            body: JSON.stringify({
              clientRequestId: `limit_request_${String(index)}`,
              sessionId,
              text: `queued ${String(index)}`,
            }),
            headers,
            method: "POST",
          });
        }),
      );
      expect(
        admissionResponses.filter((response) => response.status === 202),
      ).toHaveLength(100);
      const rejected = admissionResponses.filter(
        (response) => response.status === 429,
      );
      expect(rejected).toHaveLength(1);
      await expect(rejected[0]?.json()).resolves.toMatchObject({
        error: {
          code: "QUEUE_FULL",
          limit: 100,
          source: "scheduler",
        },
        ok: false,
      });
      const database = new NodeSqliteConnection(join(root, "agent.db"));
      try {
        const row = database
          .prepare(
            `SELECT COUNT(*) AS count
             FROM prompt_submission
            WHERE status = 'queued'`,
          )
          .get() as { readonly count: number };
        expect(row.count).toBe(100);
      } finally {
        database.close();
      }
      child.kill("SIGKILL");
      await waitForExit(child);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "retains queued work on graceful stop and sends only an explicitly resubmitted item after newer work",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "ohbaby-real-graceful-stop-"));
      cleanupDirectories.push(root);
      const repo = join(root, "repo");
      await mkdir(join(repo, ".git"), { recursive: true });
      const authToken = "process-graceful-token";
      const gatePath = join(root, "release");
      const startedPath = join(root, "started.log");
      const dbPath = join(root, "agent.db");
      const common = {
        authToken,
        blockingProvider: { gatePath, startedPath },
        dbPath,
        homeDirectory: join(root, "home"),
        workdir: repo,
      };
      const firstChild = spawnServe(common);
      const first = await waitForReady(firstChild);
      const origin = new URL(first.url).origin;
      const headers = {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
        "x-ohbaby-client-id": "graceful_client",
        "x-ohbaby-directory": repo,
      };
      await fetch(`${origin}/v1/clients`, {
        body: JSON.stringify({ clientId: "graceful_client" }),
        headers,
        method: "POST",
      });
      const sessionId = await createServerSession(origin, headers);
      const receipts: UiPromptReceipt[] = [];
      for (const [index, text] of [
        "active",
        "retained B",
        "retained C",
      ].entries()) {
        const response = await fetch(`${origin}/v1/prompts`, {
          body: JSON.stringify({
            clientRequestId: `graceful_request_${String(index)}`,
            sessionId,
            text,
          }),
          headers,
          method: "POST",
        });
        expect(response.status).toBe(202);
        receipts.push((await response.json()) as UiPromptReceipt);
        if (index === 0) {
          await waitForStarted(startedPath, 1);
        }
      }
      await waitForStarted(startedPath, 1);

      const state = JSON.parse(
        await readFile(
          join(common.homeDirectory, ".ohbaby", "server", "daemon-state.json"),
          "utf8",
        ),
      ) as { pidToken: string };
      const idleStop = await fetch(`${origin}/api/shutdown/idle`, {
        method: "POST",
        headers,
        body: JSON.stringify({ pidToken: state.pidToken }),
      });
      expect(idleStop.status).toBe(409);
      const refusal = (await idleStop.json()) as { reasons: string[] };
      expect(refusal.reasons).toEqual(
        expect.arrayContaining([
          expect.stringContaining("Active run"),
          expect.stringContaining(`queued prompt ${receipts[1]?.promptId}`),
          expect.stringContaining(`queued prompt ${receipts[2]?.promptId}`),
        ]),
      );
      expect(firstChild.exitCode).toBeNull();

      const stop = await fetch(`${origin}/api/shutdown`, {
        method: "POST",
        headers,
      });
      expect(stop.status).toBe(200);
      await waitForExit(firstChild);
      expect(firstChild.exitCode).toBe(0);

      const stoppedDatabase = new NodeSqliteConnection(dbPath);
      try {
        const rows = stoppedDatabase
          .prepare(
            `SELECT prompt_id, status
             FROM prompt_submission
            WHERE session_id = ?
            ORDER BY created_at ASC`,
          )
          .all(sessionId) as unknown as readonly {
          readonly prompt_id: string;
          readonly status: string;
        }[];
        expect(rows).toEqual([
          { prompt_id: receipts[0]?.promptId, status: "interrupted" },
          { prompt_id: receipts[1]?.promptId, status: "retained" },
          { prompt_id: receipts[2]?.promptId, status: "retained" },
        ]);
      } finally {
        stoppedDatabase.close();
      }

      const secondChild = spawnServe(common);
      const second = await waitForReady(secondChild);
      const secondOrigin = new URL(second.url).origin;
      await fetch(`${secondOrigin}/v1/clients`, {
        body: JSON.stringify({
          clientId: "graceful_client",
          startupIntent: { resumeSessionId: sessionId },
        }),
        headers,
        method: "POST",
      });
      const bReceipt = receipts[1];
      const cReceipt = receipts[2];
      const retainedB = await waitForPromptStatus(
        secondOrigin,
        headers,
        bReceipt.promptId,
        "retained",
      );
      const retainedC = await waitForPromptStatus(
        secondOrigin,
        headers,
        cReceipt.promptId,
        "retained",
      );
      expect(await startedCount(startedPath)).toBe(1);
      const dResponse = await fetch(`${secondOrigin}/v1/prompts`, {
        body: JSON.stringify({
          clientRequestId: "new-D-after-restart",
          sessionId,
          text: "new D",
        }),
        headers,
        method: "POST",
      });
      expect(dResponse.status).toBe(202);
      const dReceipt = (await dResponse.json()) as UiPromptReceipt;
      await waitForStarted(startedPath, 2);
      expect(
        await waitForPromptStatus(
          secondOrigin,
          headers,
          cReceipt.promptId,
          "retained",
        ),
      ).toEqual(retainedC);
      const lease = await acquirePromptLease(
        secondOrigin,
        headers,
        bReceipt.promptId,
      );
      const resend = await resubmitRetained(
        secondOrigin,
        headers,
        bReceipt.promptId,
        {
          editLeaseId: lease,
          operationId: "graceful-send-B",
          text: "edited B",
        },
      );
      expect(resend).toMatchObject({
        promptId: bReceipt.promptId,
        userMessageId: bReceipt.userMessageId,
        sessionId,
      });
      const queuedB = await waitForPromptStatus(
        secondOrigin,
        headers,
        bReceipt.promptId,
        "queued",
      );
      const runningD = await waitForPromptStatus(
        secondOrigin,
        headers,
        dReceipt.promptId,
        "running",
      );
      expect(queuedB.admissionOrder).toBeGreaterThan(
        runningD.admissionOrder ?? 0,
      );
      expect(queuedB.createdAt).toBe(retainedB.createdAt);
      expect(queuedB.acceptedAt).not.toBe(retainedB.acceptedAt);
      expect(await startedCount(startedPath)).toBe(2);
      await writeFile(gatePath, "release", "utf8");
      await waitForPromptStatus(
        secondOrigin,
        headers,
        dReceipt.promptId,
        "succeeded",
      );
      const completedB = await waitForPromptStatus(
        secondOrigin,
        headers,
        bReceipt.promptId,
        "succeeded",
      );
      expect(completedB).toMatchObject({
        text: "edited B",
        createdAt: bReceipt.createdAt,
        userMessageId: bReceipt.userMessageId,
      });
      expect(
        await waitForPromptStatus(
          secondOrigin,
          headers,
          cReceipt.promptId,
          "retained",
        ),
      ).toEqual(retainedC);
      expect(await startedCount(startedPath)).toBe(3);
      const completedDatabase = new NodeSqliteConnection(dbPath);
      try {
        expect(
          completedDatabase
            .prepare<{
              count: number;
            }>("SELECT COUNT(*) AS count FROM message WHERE id = ?")
            .get(bReceipt.userMessageId)?.count,
        ).toBe(1);
        expect(
          completedDatabase
            .prepare<{
              count: number;
            }>("SELECT COUNT(*) AS count FROM message WHERE id = ?")
            .get(cReceipt.userMessageId)?.count,
        ).toBe(0);
      } finally {
        completedDatabase.close();
      }
      secondChild.kill("SIGTERM");
      await waitForExit(secondChild);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "keeps provider 429 distinct from local queue-full in a real process",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "ohbaby-real-provider-error-"));
      cleanupDirectories.push(root);
      const repo = join(root, "repo");
      await mkdir(join(repo, ".git"), { recursive: true });
      const authToken = "process-provider-token";
      const child = spawnServe({
        authToken,
        dbPath: join(root, "agent.db"),
        failingProvider: {
          message: "Authorization: Bearer secret-token response body",
          status: 429,
        },
        homeDirectory: join(root, "home"),
        workdir: repo,
      });
      const ready = await waitForReady(child);
      const origin = new URL(ready.url).origin;
      const headers = {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
        "x-ohbaby-client-id": "provider_client",
        "x-ohbaby-directory": repo,
      };
      await fetch(`${origin}/v1/clients`, {
        body: JSON.stringify({ clientId: "provider_client" }),
        headers,
        method: "POST",
      });
      const sessionId = await createServerSession(origin, headers);
      const accepted = await fetch(`${origin}/v1/prompts`, {
        body: JSON.stringify({
          clientRequestId: "provider_request_1",
          sessionId,
          text: "fail with provider 429",
        }),
        headers,
        method: "POST",
      });
      expect(accepted.status).toBe(202);
      const receipt = (await accepted.json()) as { readonly promptId: string };
      const deadline = Date.now() + 10_000;
      for (;;) {
        const response = await fetch(`${origin}/v1/snapshot`, { headers });
        const body = (await response.json()) as {
          readonly snapshot: {
            readonly prompts?: readonly {
              readonly error?: {
                readonly code: string;
                readonly message: string;
                readonly source: string;
                readonly statusCode?: number;
              };
              readonly promptId: string;
              readonly status: string;
            }[];
          };
        };
        const prompt = body.snapshot.prompts?.find(
          (candidate) => candidate.promptId === receipt.promptId,
        );
        if (prompt?.status === "failed") {
          expect(prompt.error).toMatchObject({
            code: "PROVIDER_RETRY_EXHAUSTED",
            source: "provider",
            statusCode: 429,
          });
          expect(prompt.error?.message).not.toContain("secret-token");
          break;
        }
        if (Date.now() >= deadline) {
          throw new Error("Timed out waiting for provider failure");
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      }
      child.kill("SIGTERM");
      await waitForExit(child);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "keeps retained input while its workspace is unavailable and sends only after restoration",
    async () => {
      const root = await mkdtemp(
        join(tmpdir(), "ohbaby-real-workspace-unavailable-"),
      );
      cleanupDirectories.push(root);
      const missingRepo = join(root, "missing-repo");
      const fallbackRepo = join(root, "fallback-repo");
      await mkdir(join(missingRepo, ".git"), { recursive: true });
      await mkdir(join(fallbackRepo, ".git"), { recursive: true });
      const authToken = "process-unavailable-token";
      const dbPath = join(root, "agent.db");
      const gatePath = join(root, "release");
      const startedPath = join(root, "started.log");
      const common = {
        authToken,
        blockingProvider: { gatePath, startedPath },
        dbPath,
        homeDirectory: join(root, "home"),
        workdir: missingRepo,
      };
      const firstChild = spawnServe(common);
      const first = await waitForReady(firstChild);
      const origin = new URL(first.url).origin;
      const headers = {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
        "x-ohbaby-client-id": "unavailable_client",
        "x-ohbaby-directory": missingRepo,
      };
      await fetch(`${origin}/v1/clients`, {
        body: JSON.stringify({ clientId: "unavailable_client" }),
        headers,
        method: "POST",
      });
      const sessionId = await createServerSession(origin, headers);
      let queuedPromptId = "";
      for (const [index, text] of ["active", "queued"].entries()) {
        const response = await fetch(`${origin}/v1/prompts`, {
          body: JSON.stringify({
            clientRequestId: `unavailable_request_${String(index)}`,
            sessionId,
            text,
          }),
          headers,
          method: "POST",
        });
        const receipt = (await response.json()) as {
          readonly promptId: string;
        };
        if (text === "queued") {
          queuedPromptId = receipt.promptId;
        }
      }
      await waitForStarted(startedPath, 1);
      firstChild.kill("SIGKILL");
      await waitForExit(firstChild);
      await rm(missingRepo, { force: true, recursive: true });

      const secondChild = spawnServe({
        authToken,
        dbPath,
        homeDirectory: join(root, "home"),
        workdir: fallbackRepo,
      });
      await waitForReady(secondChild);

      const database = new NodeSqliteConnection(dbPath);
      try {
        const row = database
          .prepare(
            "SELECT status, error_data FROM prompt_submission WHERE prompt_id = ?",
          )
          .get(queuedPromptId) as
          | { readonly error_data: string | null; readonly status: string }
          | undefined;
        expect(row?.status).toBe("retained");
        expect(row?.error_data).toBeNull();
      } finally {
        database.close();
      }
      expect(await startedCount(startedPath)).toBe(1);
      secondChild.kill("SIGTERM");
      await waitForExit(secondChild);
      await mkdir(join(missingRepo, ".git"), { recursive: true });
      const restoredChild = spawnServe(common);
      const restored = await waitForReady(restoredChild);
      const restoredOrigin = new URL(restored.url).origin;
      const registered = await fetch(`${restoredOrigin}/v1/clients`, {
        body: JSON.stringify({
          clientId: "unavailable_client",
          startupIntent: { resumeSessionId: sessionId },
        }),
        headers,
        method: "POST",
      });
      expect(registered.status).toBe(200);
      const retained = await waitForPromptStatus(
        restoredOrigin,
        headers,
        queuedPromptId,
        "retained",
      );
      expect(await startedCount(startedPath)).toBe(1);
      const lease = await acquirePromptLease(
        restoredOrigin,
        headers,
        queuedPromptId,
      );
      await resubmitRetained(restoredOrigin, headers, queuedPromptId, {
        editLeaseId: lease,
        operationId: "restored-workspace-send",
        text: retained.text,
      });
      await writeFile(gatePath, "release", "utf8");
      const completed = await waitForPromptStatus(
        restoredOrigin,
        headers,
        queuedPromptId,
        "succeeded",
      );
      expect(completed).toMatchObject({
        userMessageId: retained.userMessageId,
        createdAt: retained.createdAt,
      });
      expect(await startedCount(startedPath)).toBe(2);
      restoredChild.kill("SIGTERM");
      await waitForExit(restoredChild);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );
});

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRemoteUiBackendClient } from "../../packages/ohbaby-server/src/protocols/jsonrpc/client.js";
import { loadEnvFile } from "../../packages/ohbaby-agent/src/config/llm/loaders.js";
import { NodeSqliteConnection } from "../../packages/ohbaby-agent/src/services/database/connection.js";
import { readSystemProxy } from "../../packages/ohbaby-agent/src/utils/network-proxy/system.js";
import type { ToolPart } from "../../packages/ohbaby-agent/src/core/message/types.js";

const enabled = process.env.OHBABY_RUN_REAL_PROCESS_TOOLS === "1";
const batch = process.env.OHBABY_REAL_PROCESS_BATCH ?? "network";
const magpie = process.env.OHBABY_REAL_PROCESS_GATEWAY === "magpie";
const model = magpie ? "auto/claude-sonnet-5-5" : "openai/gpt-5.6-luna";
const baseUrl = magpie
  ? "http://127.0.0.1:3425/v1"
  : "https://zenmux.ai/api/v1";
const hash = (value: string): string =>
  createHash("sha256").update(value).digest("hex");
interface WireRow {
  sequence: number;
  childReports: { executionId: string; markers: string[] }[];
  toolResults: {
    callIdHash: string;
    role: string;
    tool?: string;
    argumentsHash?: string;
    characters: number;
    markers: string[];
  }[];
}

function ready(child: ChildProcessWithoutNullStreams): Promise<number> {
  return new Promise((resolveReady, reject) => {
    let output = "";
    const timer = setTimeout(
      () => finish(new Error("CLI_START_TIMEOUT")),
      30_000,
    );
    const onData = (chunk: Buffer): void => {
      output += chunk.toString();
      const match = /ohbaby web ready: http:\/\/127\.0\.0\.1:(\d+)/u.exec(
        output,
      );
      if (match) finish(undefined, Number(match[1]));
    };
    const onExit = (): void => finish(new Error("CLI_EXIT_BEFORE_READY"));
    const finish = (error?: Error, port?: number): void => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
      if (error) reject(error);
      else resolveReady(port!);
    };
    child.stdout.on("data", onData);
    child.once("exit", onExit);
  });
}

describe.runIf(enabled)("real compiled CLI tool transport", () => {
  it(`verifies ${batch} tools, default approvals and next provider requests`, async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-real-process-tools-"));
    const profile = join(root, "profile");
    const workspace = join(root, "workspace");
    const dbPath = join(root, "state.db");
    const wirePath = join(root, "wire.jsonl");
    const markers =
      batch === "network"
        ? ["NETWORK_PARENT_OK_7261", "NETWORK_CHILD_OK_7261"]
        : [
            "COMPOUND_alpha_7261",
            "COMPOUND_beta_7261",
            "COMPOUND_CHILD_gamma_7261",
            "glob-alpha-7261.txt",
            "glob-beta-7261.txt",
          ];
    const commands =
      batch === "network"
        ? markers.map(
            (marker) =>
              `curl -fsSI --max-time 30 https://example.com && printf '${marker}\\n'`,
          )
        : [
            "for value in alpha beta; do printf 'COMPOUND_%s_7261\\n' \"$value\"; done",
            "printf 'COMPOUND_CHILD_%s_7261\\n' \"$(printf gamma)\"",
          ];
    const approvals: {
      sessionId: string;
      rootSessionId: string;
      callIdHash: string;
      marker: string;
      allowed: boolean;
      choices: string[];
    }[] = [];
    const permissionErrors: string[] = [];
    const pending = new Set<Promise<void>>();
    const evidence: Record<string, unknown> = {
      checkedAt: new Date().toISOString(),
      batch,
      model,
      transport: "compiled CLI child process / HTTP",
      passed: false,
      approvals,
      permissionErrors,
      explicitProxy: false,
    };
    let child: ChildProcessWithoutNullStreams | undefined;
    let client: ReturnType<typeof createRemoteUiBackendClient> | undefined;
    let database: NodeSqliteConnection | undefined;
    let off = (): void => undefined;
    let phase = "setup";
    try {
      await mkdir(profile);
      await mkdir(workspace);
      const environment = await loadEnvFile(resolve(".env"));
      const key = magpie
        ? (process.env.MAGPIE_API_KEY ?? "magpie")
        : (process.env.ZENMUX_API_KEY ?? environment.ZENMUX_API_KEY);
      if (!key) throw new Error("MISSING_REAL_MODEL_KEY");
      const system = await readSystemProxy();
      const httpProxy = system.httpProxy;
      const httpsProxy = system.httpsProxy ?? httpProxy;
      if (!httpProxy || !httpsProxy)
        throw new Error("SYSTEM_PROXY_ENDPOINT_REQUIRED");
      evidence.explicitProxy = true;
      await writeFile(
        join(profile, "model.json"),
        JSON.stringify({
          schemaVersion: 2,
          activeProfileId: "process-tools",
          models: [
            {
              id: "process-tools",
              provider: magpie ? "magpie" : "zenmux",
              model,
              apiKeyEnv: "PROCESS_TOOLS_API_KEY",
              baseUrl,
              interfaceProvider: "openai-compatible",
              contextWindowTokens: 128_000,
              maxOutputTokens: 4096,
              reasoningCapabilities: {
                mode: "effort",
                wire: "reasoning",
                supportsDisabled: true,
                efforts: ["low", "medium", "high"],
                temperature: "unsupported",
              },
              reasoning: { enabled: true, effort: "medium" },
            },
          ],
        }),
        { mode: 0o600 },
      );
      if (batch !== "network") {
        await mkdir(join(workspace, "fixtures"));
        for (const marker of markers.filter((value) =>
          value.startsWith("glob-"),
        ))
          await writeFile(join(workspace, "fixtures", marker), "fixture\n");
      }
      child = spawn(
        process.execPath,
        [
          "--no-warnings",
          "--import",
          resolve("tests/smoke/process-tools-provider-observer.mjs"),
          resolve("packages/ohbaby-cli/dist/bin.js"),
          "serve",
          "--port",
          "0",
          "--no-open",
          "--db-path",
          dbPath,
        ],
        {
          cwd: workspace,
          env: {
            ...process.env,
            OHBABY_HOME: profile,
            OHBABY_STORAGE_ROOT: join(root, "storage"),
            OHBABY_DB_PATH: dbPath,
            PROCESS_TOOLS_API_KEY: key,
            OHBABY_REAL_PROCESS_BASE_URL: baseUrl,
            NO_COLOR: "1",
            HTTP_PROXY: httpProxy,
            http_proxy: httpProxy,
            HTTPS_PROXY: httpsProxy,
            https_proxy: httpsProxy,
            ALL_PROXY: "",
            all_proxy: "",
            NO_PROXY: "localhost,127.0.0.1,::1",
            no_proxy: "localhost,127.0.0.1,::1",
            OHBABY_REAL_WIRE_PATH: wirePath,
            OHBABY_REAL_TOOL_MARKERS: JSON.stringify(markers),
          },
          stdio: "pipe",
        },
      );
      // Drain diagnostics without exposing raw errors or unexpected provider content.
      let stderrCharacters = 0;
      let stdoutCharacters = 0;
      child.stderr.on("data", (chunk: Buffer) => {
        stderrCharacters += chunk.length;
      });
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutCharacters += chunk.length;
      });
      phase = "start-cli";
      const port = await ready(child);
      const state = JSON.parse(
        await readFile(join(profile, "server", "daemon-state.json"), "utf8"),
      ) as { authToken: string };
      client = createRemoteUiBackendClient({
        port,
        authToken: state.authToken,
        directory: workspace,
        startupIntent: {
          startupSessionMode: { type: "fresh" },
          initialPermission: { level: "default", mode: "auto" },
        },
      });
      database = new NodeSqliteConnection(dbPath);
      const parts = (): ToolPart[] =>
        database!
          .prepare<{ data: string }>(
            "SELECT data FROM part WHERE type = 'tool'",
          )
          .all()
          .map((row) => JSON.parse(row.data) as ToolPart);
      off = client.subscribePermissionEvents((event) => {
        if (event.type !== "permission.requested") return;
        const task = (async (): Promise<void> => {
          const part = parts().find(
            (item) =>
              item.callId === event.request.callId &&
              item.sessionId === event.request.sessionId,
          );
          const command = String(part?.state.input.command);
          const allowed = part?.tool === "bash" && commands.includes(command);
          approvals.push({
            sessionId: event.request.sessionId,
            rootSessionId: event.request.rootSessionId,
            callIdHash: hash(event.request.callId),
            marker:
              markers.find((marker) => command.includes(marker)) ?? "compound",
            allowed,
            choices: event.request.choices.map((choice) => choice.id),
          });
          if (
            batch === "shell-glob" &&
            allowed &&
            event.request.choices.some((choice) => choice.id === "allow_always")
          )
            permissionErrors.push("INCOMPLETE_COMMAND_OFFERED_ALWAYS");
          const choice = event.request.choices.find((item) =>
            allowed ? item.id === "allow_once" : item.intent === "deny",
          );
          if (!choice) throw new Error("NO_SCOPED_PERMISSION_CHOICE");
          if (!allowed) permissionErrors.push("UNEXPECTED_PERMISSION_TOOL");
          await client!.respondPermission(event.request.id, {
            choiceId: choice.id,
            remember: false,
          });
        })().catch(() => {
          permissionErrors.push("PERMISSION_RESPONSE_FAILED");
        });
        pending.add(task);
        void task.finally(() => pending.delete(task));
      });
      const snapshot = await client.getSnapshot();
      expect(snapshot.permission).toMatchObject({
        level: "default",
        mode: "auto",
      });
      phase = "model-tools";
      const timeout = batch === "network" ? 45000 : 5000;
      const prompt = [
        "Controlled acceptance. Use only bash, glob and agent. Use select_tools if needed. Do not load skills or retry commands.",
        `First execute bash exactly ${JSON.stringify(commands[0])} with timeout=${timeout}.`,
        ...(batch === "network"
          ? []
          : ["Next call glob with pattern=fixtures/*.txt in this workspace."]),
        `Then call agent exactly once with action=spawn, role=generic. Tell the child to run bash exactly ${JSON.stringify(commands[1])} with timeout=${timeout} and report its actual output. The child may use only select_tools and bash, with no skills or retries.`,
        "After the spawn receipt briefly report what you did and end your turn. The child result arrives automatically. At that point report the actual parent and child outputs. Do not poll or run the delegated command in the parent.",
      ].join(" ");
      const completion = await client.submitPromptAndWait(prompt, {
        signal: AbortSignal.timeout(360000),
      });
      evidence.completionStatus = completion.prompt.status;
      const rootSessionId = completion.prompt.sessionId;
      evidence.rootSessionId = rootSessionId;
      expect(completion.prompt.status).toBe("succeeded");
      expect(parts().filter((part) => part.tool === "agent")).toMatchObject([
        {
          sessionId: rootSessionId,
          state: { status: "completed", input: { action: "spawn" } },
        },
      ]);
      // The root prompt can finish before the child's permission request and next model turn.
      const executions = await vi.waitUntil(
        async () => {
          const { executions } = await client!.listSubagentExecutions({
            rootSessionId,
          });
          return executions.length === 1 &&
            executions[0].delivery === "processed"
            ? executions
            : undefined;
        },
        { timeout: 180_000, interval: 500 },
      );
      expect(executions).toMatchObject([
        { status: "completed", rootSessionId, delivery: "processed" },
      ]);
      const childSessionId = executions[0].childSessionId;
      expect(childSessionId).toBeTruthy();
      expect(childSessionId).not.toBe(rootSessionId);
      evidence.childSessionId = childSessionId;
      evidence.delivery = executions[0].delivery;
      await Promise.all([...pending]);
      const toolParts = parts();
      const safeParts = toolParts.map((part) => ({
        tool: part.tool,
        sessionId: part.sessionId,
        callIdHash: hash(part.callId),
        argumentsHash: hash(JSON.stringify(part.state.input)),
        status: part.state.status,
        failureFlags: [
          ["download-execute-preflight", /downloads a file and executes it/iu],
          ["shell-syntax", /unsupported shell syntax/iu],
          ["trusted-owner", /trusted execution owner/iu],
          ["permission-denied", /permission.*denied|denied.*permission/iu],
          ["timeout", /timed out|timeout/iu],
          ["curl-connect", /curl: \(7\)/u],
          ["curl-certificate", /curl: \(60\)/u],
        ].flatMap(([name, pattern]) =>
          (pattern as RegExp).test(
            ("error" in part.state ? part.state.error : "") +
              ("output" in part.state ? part.state.output : ""),
          )
            ? [name as string]
            : [],
        ),
        markers: markers.filter(
          (marker) =>
            "output" in part.state &&
            typeof part.state.output === "string" &&
            part.state.output.includes(marker),
        ),
      }));
      evidence.tools = safeParts;
      const wire = (await readFile(wirePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as WireRow);
      evidence.providerRequests = wire;
      evidence.stdoutCharacters = stdoutCharacters;
      evidence.stderrCharacters = stderrCharacters;
      const spawnPart = safeParts.find(
        (part) => part.tool === "agent" && part.sessionId === rootSessionId,
      );
      expect(
        wire.some(
          (request) =>
            request.toolResults.some(
              (result) =>
                result.tool === "agent" &&
                result.argumentsHash === spawnPart?.argumentsHash,
            ) &&
            request.childReports.some(
              (report) =>
                report.executionId === executions[0].executionId &&
                report.markers.some((marker) => marker.includes("CHILD")),
            ),
        ),
        "parent request replays spawn receipt and receives the child report",
      ).toBe(true);
      for (const marker of markers) {
        const expectedTool = marker.startsWith("glob-") ? "glob" : "bash";
        const part = safeParts.find(
          (item) =>
            item.tool === expectedTool &&
            item.sessionId ===
              (marker.includes("CHILD") ? childSessionId : rootSessionId) &&
            item.status === "completed" &&
            item.markers.includes(marker),
        );
        expect(Boolean(part), `persisted tool result: ${marker}`).toBe(true);
        expect(
          wire.some((request) =>
            request.toolResults.some(
              (result) =>
                result.tool === expectedTool &&
                result.argumentsHash === part?.argumentsHash &&
                result.role === "tool" &&
                result.markers.includes(marker),
            ),
          ),
          `next provider request: ${marker}`,
        ).toBe(true);
      }
      expect(permissionErrors).toEqual([]);
      expect(
        new Set(
          approvals
            .filter((item) => item.allowed)
            .map((item) => item.callIdHash),
        ).size,
      ).toBe(commands.length);
      expect(new Set(approvals.map((item) => item.sessionId)).size).toBe(2);
      expect(
        approvals.every(
          (item) => item.rootSessionId === completion.prompt.sessionId,
        ),
      ).toBe(true);
      expect(
        approvals.some(
          (item) => item.sessionId === completion.prompt.sessionId,
        ),
      ).toBe(true);
      evidence.passed = true;
      phase = "verified";
    } finally {
      evidence.phase = phase;
      off();
      await client?.dispose().catch(() => {
        permissionErrors.push("REMOTE_CLIENT_DISPOSE_FAILED");
      });
      database?.close();
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((done) => {
          const deadline = setTimeout(() => {
            child!.kill("SIGKILL");
            done();
          }, 10000);
          child!.once("exit", () => {
            clearTimeout(deadline);
            done();
          });
        });
      }
      const report = resolve(
        `.ohbaby/test-evidence/process-tools/${batch}.json`,
      );
      await mkdir(join(report, ".."), { recursive: true });
      await writeFile(report, JSON.stringify(evidence, null, 2), {
        mode: 0o600,
      });
      await rm(root, { recursive: true, force: true });
    }
  });
});

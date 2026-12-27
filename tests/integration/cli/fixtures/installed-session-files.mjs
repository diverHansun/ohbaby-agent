import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Run the installed daemon and its real agent/PTY. Only the model is scripted.
const bin = resolve(process.argv[2]);
const root = await realpath(
  await mkdtemp(join(tmpdir(), "installed-session-files-")),
);
const home = join(root, "profile");
let metadataReads = 0;
const model = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/v1/models") {
    metadataReads++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        data: [
          { id: "fixture", context_length: 32_768, max_output_tokens: 256 },
        ],
      }),
    );
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const { messages, tools } = JSON.parse(Buffer.concat(chunks).toString());
  const marker = JSON.stringify(messages).match(/fixture-row-[AB]/)?.[0];
  const write =
    marker &&
    tools?.some((tool) => tool.function?.name === "write") &&
    !messages.some((m) => m.role === "tool");
  const delta = write
    ? {
        tool_calls: [
          {
            index: 0,
            id: "call_write",
            type: "function",
            function: {
              name: "write",
              arguments: JSON.stringify({
                file_path: "result.csv",
                content: marker + "\n",
              }),
            },
          },
        ],
      }
    : { content: "Done" };
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (delta, finish_reason) =>
    "data: " +
    JSON.stringify({
      id: "fixture",
      object: "chat.completion.chunk",
      created: 1,
      model: "fixture",
      choices: [{ index: 0, delta, finish_reason }],
    }) +
    "\n\n";
  res.end(
    chunk(delta, null) +
      chunk({}, write ? "tool_calls" : "stop") +
      "data: [DONE]\n\n",
  );
});
let daemon;
let output = "";
async function until(read, description) {
  const deadline = Date.now() + 20_000;
  do {
    const value = await read();
    if (value) return value;
    if (daemon && (daemon.exitCode !== null || daemon.signalCode !== null))
      throw Error("daemon exited: " + output);
    await delay(50);
  } while (Date.now() < deadline);
  throw Error("Timed out: " + description + "\n" + output);
}
async function startDaemon(env) {
  output = "";
  daemon = spawn(process.execPath, [bin, "serve", "--no-open", "--port", "0"], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [daemon.stdout, daemon.stderr])
    stream.on("data", (v) => {
      output += v;
    });
  const { port, authToken, pidToken, pid } = await until(async () => {
    try {
      const state = JSON.parse(
        await readFile(join(home, "server/daemon-state.json"), "utf8"),
      );
      // The foreground command and shared daemon are separate processes.
      const lock = JSON.parse(
        await readFile(join(home, "server/daemon.pid"), "utf8"),
      );
      return state.status === "running" &&
        state.pid === lock.pid &&
        state.pidToken === lock.token &&
        output.includes("ohbaby web ready: http://127.0.0.1:" + state.port) &&
        state.port &&
        state.authToken
        ? state
        : null;
    } catch {
      return null;
    }
  }, "daemon readiness");
  const origin = "http://127.0.0.1:" + port;
  const auth = { authorization: "Bearer " + authToken };
  const request = async (url, headers = auth, body) => {
    const response = await fetch(origin + url, {
      headers: { ...headers, "content-type": "application/json" },
      method: body ? "POST" : "GET",
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    assert.ok(response.ok, url + " " + response.status + " " + text);
    return JSON.parse(text);
  };
  assert.ok(Number.isInteger(pid) && pid > 0, "invalid daemon PID");
  return { origin, auth, authToken, pidToken, pid, request };
}

async function stopDaemon(service) {
  if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
  const exited = once(daemon, "exit");
  if (service) {
    // This isolated fixture owns both open PTYs. Confirm their shutdown and
    // wait for the same daemon's cleanup, not just the foreground CLI exit.
    const { request, pidToken, pid } = service;
    const { confirmation } = await request("/api/service/status", undefined, {
      pidToken,
    });
    await request("/api/service/stop", undefined, {
      mode: "manual",
      pidToken,
      confirmation,
    });
    const [code] = await exited;
    assert.equal(code, 0, "foreground command did not exit cleanly: " + output);
    daemon = undefined;
    await until(
      async () => {
        const report = await readFile(
          join(home, "server/daemon-shutdown.json"),
          "utf8",
        ).catch(() => undefined);
        if (!report) return false;
        const {
          pid: stoppedPid,
          pidToken: stopped,
          cleanup,
        } = JSON.parse(report);
        if (stopped !== pidToken) return false;
        assert.equal(stoppedPid, pid);
        assert.equal(cleanup.status, "confirmed");
        if (
          await readFile(join(home, "server/daemon.pid"), "utf8").catch(
            () => undefined,
          )
        )
          return false;
        // The report and PID lock are finalized before the detached daemon
        // exits. Windows can still hold its working directory until then.
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
          return true;
        }
      },
      "daemon cleanup and process exit (PID " + pid + ")",
    );
  } else {
    daemon.kill("SIGTERM");
    await exited;
  }
}

try {
  await mkdir(home);
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  await writeFile(
    join(home, "model.json"),
    JSON.stringify({
      apiConfig: {
        apiKeyEnv: "FILES_TEST_KEY",
        baseUrl: "http://127.0.0.1:" + model.address().port + "/v1",
        interfaceProvider: "openai-compatible",
      },
      provider: "test",
      defaultModel: "fixture",
      llmParams: { contextWindowTokens: 32768, maxTokens: 256 },
    }),
  );
  const env = {
    ...process.env,
    FILES_TEST_KEY: "fixture",
    HOME: root,
    USERPROFILE: root,
    OHBABY_HOME: home,
    OHBABY_DB_PATH: join(root, "test.db"),
    OHBABY_STORAGE_ROOT: join(root, "storage"),
    OHBABY_LOG_DIR: join(root, "logs"),
    XDG_DATA_HOME: root,
    XDG_CONFIG_HOME: root,
    LOCALAPPDATA: root,
    APPDATA: root,
    OHBABY_NO_UPDATE_CHECK: "1",
  };
  const initial = await startDaemon(env);
  const { origin, auth, authToken, request } = initial;
  await until(() => metadataReads > 0, "startup model metadata GET");
  const { defaultDirectory } = await request("/v1/scopes");
  const sessions = [];
  for (const letter of ["A", "B"]) {
    const clientId = "files-" + letter;
    const headers = {
      ...auth,
      "x-ohbaby-directory": defaultDirectory.directory,
      "x-ohbaby-client-id": clientId,
    };
    await request("/v1/clients", headers, { clientId });
    const { session, bindingGeneration, runtimeEpoch, permissionEpoch } =
      await request("/v1/sessions", headers, {});
    const dir = join(home, "sessions", session.id, "scratch");
    const { promptId } = await request("/v1/prompts", headers, {
      sessionId: session.id,
      clientRequestId: clientId,
      text: "write fixture-row-" + letter,
    });
    await until(async () => {
      const { snapshot } = await request("/v1/snapshot", headers);
      const prompt = snapshot.prompts?.find((p) => p.promptId === promptId);
      const pending = snapshot.permissions.find(
        (p) => p.rootSessionId === session.id,
      );
      if (pending) {
        const choice = pending.choices.find((c) => c.intent === "allow");
        assert.ok(choice);
        await request("/v1/permissions/" + pending.id, headers, {
          response: { choiceId: choice.id },
          context: {
            rootSessionId: session.id,
            bindingGeneration,
            permissionEpoch,
          },
        });
      }
      if (prompt?.status === "failed") throw Error(JSON.stringify(prompt));
      return prompt?.status === "succeeded";
    }, "agent writing row " + letter);
    sessions.push({
      letter,
      session,
      headers,
      dir,
      bindingGeneration,
      runtimeEpoch,
    });
  }
  for (const {
    letter,
    session,
    headers,
    dir,
    bindingGeneration,
    runtimeEpoch,
  } of sessions) {
    const row = "fixture-row-" + letter;
    assert.equal(await readFile(join(dir, "result.csv"), "utf8"), row + "\n");
    const { terminal } = await request("/v1/terminals", headers, {
      cols: 80,
      rows: 24,
      sessionId: session.id,
    });
    assert.equal(await realpath(terminal.directory), dir);
    const ws = new WebSocket(
      origin.replace("http:", "ws:") +
        "/v1/terminals/" +
        terminal.id +
        "/attach?sessionId=" +
        encodeURIComponent(session.id),
      [
        "ohbaby.bearer." + Buffer.from(authToken).toString("base64url"),
        "ohbaby.terminal.v1",
      ],
    );
    let received = "";
    ws.binaryType = "arraybuffer";
    ws.addEventListener("message", ({ data }) => {
      const frame = JSON.parse(
        typeof data === "string" ? data : Buffer.from(data).toString(),
      );
      if (frame.type === "snapshot")
        ws.send(
          JSON.stringify({
            type: "input",
            data:
              (process.platform === "win32" ? "type" : "cat") + " result.csv\r",
          }),
        );
      if (frame.type === "output") received += frame.data;
    });
    try {
      await until(() => received.includes(row), "terminal reading " + row);
    } finally {
      ws.close();
    }
    const metadata = await request(
      "/v1/sessions/" + session.id + "/active-owner",
    );
    assert.ok(metadata.fileGeneration);
    const query = new URLSearchParams({
      bindingGeneration,
      runtimeEpoch,
      fileGeneration: metadata.fileGeneration,
      root: "session",
      path: "result.csv",
    });
    const content = await request(
      "/v1/sessions/" + session.id + "/files/content?" + query,
      headers,
    );
    assert.equal(content.text, row + "\n");
  }
  const { scopes } = await request("/v1/scopes");
  assert.ok(!JSON.stringify(scopes).includes("/scratch"));
  console.log(
    "Two agents, two terminals and the Files API returned their own result.csv",
  );

  const first = sessions[0];
  const sessionPath = "/v1/sessions/" + first.session.id;
  const previous = await request(sessionPath + "/active-owner");
  await stopDaemon(initial);
  const restarted = await startDaemon(env);
  const clientId = "files-restarted";
  const headers = {
    ...restarted.auth,
    "x-ohbaby-directory": defaultDirectory.directory,
    "x-ohbaby-client-id": clientId,
  };
  const binding = await restarted.request("/v1/clients", headers, {
    clientId,
    startupIntent: { resumeSessionId: first.session.id },
  });
  assert.equal(binding.rootSessionId, first.session.id);
  const current = await restarted.request(sessionPath + "/active-owner");
  assert.ok(current.fileGeneration);
  assert.notEqual(current.fileGeneration, previous.fileGeneration);
  const query = new URLSearchParams({
    bindingGeneration: String(binding.bindingGeneration),
    runtimeEpoch: binding.runtimeEpoch,
    fileGeneration: previous.fileGeneration,
    root: "session",
    path: "result.csv",
  });
  const contentPath = sessionPath + "/files/content?";
  const stale = await fetch(restarted.origin + contentPath + query, {
    headers,
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, "FILE_SCOPE_CHANGED");
  query.set("fileGeneration", current.fileGeneration);
  const restored = await restarted.request(contentPath + query, headers);
  assert.equal(restored.fileGeneration, current.fileGeneration);
  assert.equal(restored.text, "fixture-row-" + first.letter + "\n");
  await stopDaemon(restarted);
  console.log(
    "Restart rejected the previous Files generation and served the original result.csv",
  );
} finally {
  await stopDaemon();
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  await rm(root, { force: true, recursive: true });
}

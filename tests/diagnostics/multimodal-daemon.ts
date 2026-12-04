// Opt-in test with an isolated real daemon, database, workspace, MCP process and live model.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLLMClientFromConfig,
  type InterfaceProviderKind,
} from "../../packages/ohbaby-llm/src/index.js";
import {
  createRemoteUiBackendClient,
  startDaemonServer,
} from "../../packages/ohbaby-server/src/index.js";

const [protocol, model, directory, mode] = process.argv.slice(2);
assert.ok(
  ["view", "compact", "image", "audio", "video", "links", "smoke"].includes(
    mode,
  ),
);
const fixtures = resolve(directory);
const project = mkdtempSync(join(tmpdir(), "ohbaby-live-media-"));
const workdir = join(project, "workspace");
mkdirSync(workdir);
process.env.OHBABY_HOME = join(project, "home");
process.env.OHBABY_STORAGE_ROOT = join(project, "storage");
const configDir = join(process.env.OHBABY_HOME, "mcp");
mkdirSync(configDir, { recursive: true });
const log = join(project, "mcp-events");
const serverFile = fileURLToPath(
  new URL("./media-mcp-fixture.mjs", import.meta.url),
);
writeFileSync(
  join(configDir, "settings.json"),
  JSON.stringify({
    mcpServers: {
      media: {
        type: "stdio",
        command: process.execPath,
        args: [serverFile, fixtures, log],
        enabled: true,
        trust: true,
      },
    },
  }),
);
copyFileSync(join(fixtures, "card0.png"), join(workdir, "sample.png"));
const expected = JSON.parse(
  readFileSync(join(fixtures, "expected.json"), "utf8"),
) as Record<string, string>;
const digits = expected.image ?? expected.video.split(" ")[0];
const authToken = randomUUID();
const llmClient = createLLMClientFromConfig({
  provider: process.env.MEDIA_PROVIDER!,
  interfaceProvider: protocol as InterfaceProviderKind,
  baseUrl: process.env.MEDIA_BASE_URL!,
  apiKey: process.env[process.env.MEDIA_KEY_ENV!]!,
  model,
  promptCache: "auto",
  maxTokens: 1600,
});
const steps: { roles: string[]; cacheRead?: number; input?: number }[] = [];
const openStream = llmClient.provider.streamResponse.bind(llmClient.provider);
llmClient.provider.streamResponse = async (request) => {
  const stream = await openStream(request);
  if (request.purpose !== "agent-step") return stream;
  const step: (typeof steps)[number] = {
    roles: request.messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content
            .filter((p) =>
              ["image_url", "input_audio", "video_url"].includes(p.type),
            )
            .map((p) => message.role + "/" + p.type)
        : [],
    ),
  };
  steps.push(step);
  return (async function* () {
    for await (const event of stream) {
      if (event.tokenUsage) {
        step.input = event.tokenUsage.inputTokens;
        if (event.tokenUsage.inputBreakdown?.observed.cacheRead)
          step.cacheRead = event.tokenUsage.inputBreakdown.cacheRead;
      }
      yield event;
    }
  })();
};
async function start() {
  const daemon = await startDaemonServer({
    host: "127.0.0.1",
    port: 0,
    authToken,
    dbPath: join(project, "agent.db"),
    workdir,
    llmClient,
    pidFilePath: join(project, "daemon.pid"),
    stateFilePath: join(project, "daemon.json"),
  });
  const client = createRemoteUiBackendClient({
    authToken,
    host: daemon.host,
    port: daemon.port,
    directory: workdir,
  });
  return { daemon, client };
}
let live = await start();
const observations: unknown[] = [];
try {
  const { id } = await live.client.createSession();
  await live.client.setPermission({
    mode: "auto",
    level: "full-access",
  });
  let authorizedSnapshot: string | undefined;
  async function ask(prompt: string) {
    const signal = AbortSignal.timeout(110000);
    let finished = false;
    const completion = live.client
      .submitPromptAndWait(prompt, { sessionId: id, signal })
      .finally(() => {
        finished = true;
      });
    async function approveFixtureRead() {
      if (!authorizedSnapshot) return;
      while (!finished && !signal.aborted) {
        const pending = await live.client.getPermissionSnapshot({
          rootSessionId: id,
        });
        for (const req of pending.requests) {
          const view = await live.client.getSessionView({ sessionId: id });
          const parts = view.session.messages.flatMap((m) => m.parts);
          const call = parts.find(
            (p) => p.type === "tool-call" && p.call.id === req.callId,
          );
          assert.ok(
            call?.type === "tool-call" &&
              call.call.name === "view_image" &&
              call.call.input.file_path === authorizedSnapshot,
            "Only allow a view_image read of this test's original snapshot",
          );
          await live.client.respondPermission(
            req.id,
            { choiceId: "allow_once" },
            pending,
          );
          observations.push({ allowedRead: "own test snapshot" });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    await Promise.all([completion, approveFixtureRead()]);
    const { session } = await live.client.getSessionView({ sessionId: id });
    const lastUser = session.messages.findLastIndex((m) => m.role === "user");
    const turns = session.messages.slice(lastUser + 1);
    const parts = turns.flatMap((m) => m.parts);
    const answer = parts
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join(" ")
      .trim();
    const tools = parts
      .filter((p) => p.type === "tool-call")
      .map((p) => ({ name: p.call.name, status: p.call.status }));
    observations.push({
      answer: answer.slice(0, 150),
      tools,
      finish: turns.at(-1)?.finishReason,
    });
    return { answer, tools };
  }
  if (mode === "smoke") {
    assert.match((await ask("Reply exactly READY.")).answer, /READY/);
  } else if (mode === "view" || mode === "compact") {
    const first = await ask(
      "Call view_image on sample.png. Reply with only the LAST two digits in the picture. Omit the other digits.",
    );
    assert.ok(
      first.tools.some(
        (t) => t.name === "view_image" && t.status === "completed",
      ),
    );
    assert.equal(first.answer.replace(/\D/g, ""), digits.slice(-2));
    copyFileSync(join(fixtures, "card1.png"), join(workdir, "sample.png"));
    await live.client.dispose();
    await live.daemon.stop();
    live = await start();
    await live.client.selectSession(id);
    if (mode === "compact") {
      for (const size of [3500, 23500]) {
        await ask(
          "Synthetic history padding. Reply only OK.\n" +
            " sample".repeat(size),
        );
      }
      const result = await live.client.compactSession({
        sessionId: id,
        force: true,
        signal: AbortSignal.timeout(120000),
      });
      observations.push({ compaction: result.status });
      assert.equal(result.status, "compacted");
      const db = new DatabaseSync(join(project, "agent.db"), {
        readOnly: true,
      });
      try {
        const summary = db
          .prepare(
            "SELECT data FROM part WHERE session_id=? AND type='text' AND data LIKE '%<image-snapshots>%'",
          )
          .all(id);
        assert.ok(
          summary.length > 0,
          "saved summary contains snapshot reference",
        );
        const tool = db
          .prepare(
            "SELECT data FROM part WHERE session_id=? AND type='tool' ORDER BY created_at LIMIT 1",
          )
          .get(id);
        authorizedSnapshot = JSON.parse(String(tool?.data)).state.media[0].path;
      } finally {
        db.close();
      }
    }
    const next = await ask(
      mode === "compact"
        ? "Use view_image on the saved image snapshot referenced in the conversation summary (the original file changed). Return ONLY the FIRST two digits from that snapshot."
        : "From the image you already examined, what were the FIRST two digits? Reply only with those digits. Use the previous picture in this conversation.",
    );
    if (mode === "compact")
      assert.ok(
        next.tools.some(
          (t) => t.name === "view_image" && t.status === "completed",
        ),
      );

    assert.equal(next.answer.replace(/\D/g, ""), digits.slice(0, 2));
  } else {
    const name = "mcp_s5_media_t" + mode.length + "_" + mode;
    const request = {
      image: "Return only the digits in the picture.",
      audio: "Return only the spoken digits in order.",
      video:
        "Return only the two four-digit numbers on the video cards, in order.",
      links:
        "List the two resource links. Just list their names; read neither resource.",
    }[mode];
    const first = await ask(
      "Use only the media MCP server for this task. Process its inline response directly. Do not run bash or local file tools. Find and call its tool " +
        name +
        " (" +
        mode +
        "). " +
        request,
    );
    assert.ok(
      first.tools.every(
        (t) => t.name.startsWith("mcp") || t.name === "tool_search",
      ),
      "unexpected helper tool used",
    );
    const events = () =>
      existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    assert.ok(events().includes("call:" + mode), "MCP tool was not invoked");
    if (mode === "links") {
      assert.ok(
        !events().some((e) => e.startsWith("read:")),
        "link listing fetched content",
      );
      const next = await ask(
        "Now read ONLY frame://chosen from server media using the MCP resource tool. Return only the digits in the picture.",
      );
      assert.deepEqual(
        events().filter((e) => e.startsWith("read:")),
        ["read:chosen"],
      );
      assert.equal(next.answer.replace(/\D/g, ""), digits);
    } else if (mode === "video")
      assert.equal(
        first.answer.match(/\b[0-9]{4}\b/g)?.join(" "),
        expected.video,
      );
    else
      assert.equal(
        first.answer.replace(/\D/g, ""),
        mode === "image" ? digits : expected.audio,
      );
  }
  if (mode !== "smoke") {
    assert.ok(
      steps.some((s) => s.roles.some((r) => r.startsWith("tool/"))),
      "model request contains inline tool media",
    );
    const db = new DatabaseSync(join(project, "agent.db"), { readOnly: true });
    try {
      const parts = db
        .prepare("SELECT type, data FROM part WHERE session_id = ?")
        .all(id);
      const refs = parts
        .filter((row) => row.type === "tool")
        .flatMap((row) => {
          const part = JSON.parse(String(row.data));
          return (part.state?.media ?? []) as {
            path: string;
            mimeType: string;
          }[];
        });
      assert.ok(
        refs.length,
        "SQLite must keep the snapshot on its original tool result",
      );
      assert.ok(
        refs.every((ref) => existsSync(ref.path)),
        "snapshot file exists after reply",
      );
      const file =
        mode === "audio"
          ? "fixture.wav"
          : mode === "video"
            ? "fixture.mp4"
            : "card0.png";
      const bytes = readFileSync(join(fixtures, file));
      const prefix = bytes.toString("base64").slice(0, 100);
      assert.ok(
        parts.every((row) => !String(row.data).includes(prefix)),
        "no inline media in SQLite",
      );
      observations.push({
        snapshots: refs.length,
        types: refs.map((ref) => ref.mimeType),
        inlineBytes: false,
      });
    } finally {
      db.close();
    }
  }
  console.log(
    JSON.stringify({ model, protocol, mode, pass: true, steps, observations }),
  );
} catch (error) {
  console.log(
    JSON.stringify({
      model,
      protocol,
      mode,
      pass: false,
      steps,
      error: (error as Error).message.slice(0, 200),
      observations,
    }),
  );
  process.exitCode = 1;
} finally {
  await live.client.dispose();
  await live.daemon.stop();
  rmSync(project, { recursive: true, force: true });
}

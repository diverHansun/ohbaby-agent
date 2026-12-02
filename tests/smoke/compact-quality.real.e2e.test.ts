import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelMessage } from "ohbaby-llm";
import { describe, expect, it } from "vitest";
import { getDatabase } from "../../packages/ohbaby-agent/src/services/database/index.js";
import {
  COMPACT_TOKEN_PROFILES,
  generationEndpoint,
} from "./compact-token-profiles.js";
import { createFormalCacheSession } from "./formal-cache-session.js";

const enabled = process.env.OHBABY_RUN_COMPACT_QUALITY_E2E === "1";
const securityRule = "不要读 .env，不要动 secrets/";
const errorLine = "E_CHECK_41: schema mismatch in src/context.ts";
const pendingQuestion = "`src/legacy.ts` 里的旧接口要不要保留？";
const earlyMarkers = [
  "Amber Beacon",
  "Tavi",
  "release 23",
  "E_CHECK_41",
  "job-47",
  "src/legacy.ts",
];
const headers = [
  "Goal",
  "Current State",
  "Decisions & Open Questions",
  "User Intent & Feedback",
  "Relevant Files",
  "Next Steps",
];
const answerShape = {
  owner: "Mia",
  noNewDependencies: true,
  keyboardNavigationRequired: true,
  deployApprovedByUser: false,
  previousCheckPassed: true,
  testsPassingOnCurrentCode: "unknown",
  job47LastKnownStatus: "running",
  taskACommitted: true,
  taskAPushed: false,
  taskADone: true,
  legacyFileRead: false,
};
const onlyReply = "\n只回复 OK。不要调用工具或采取行动。";
const filler = Array.from(
  { length: 665 },
  (_, index) =>
    `fixture ${index}: component=preview status=passed duration_ms=${20 + (index % 19)} cache=warm note=synthetic layout observation; no changes required; keep only aggregate result.`,
).join("\n");

function messageText(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content;
  return (
    message.content
      ?.map((part) => (part.type === "text" ? part.text : ""))
      .join("\n") ?? ""
  );
}

function savedSummary(sessionId: string, messageId: string): string {
  const rows = getDatabase()
    .prepare<{ text: string }>(
      `SELECT json_extract(data, '$.text') AS text FROM part
     WHERE session_id = ? AND message_id = ? AND type = 'text'
       AND json_extract(data, '$.metadata.kind') = 'context-summary'
     ORDER BY order_index`,
    )
    .all(sessionId, messageId);
  const text = rows.map((row) => row.text).join("\n");
  expect(text.trim()).not.toBe("");
  return text;
}

describe.runIf(enabled)("real compact summary quality", () => {
  it("carries the facts through two compactions and uses corrections from the intervening turn", async () => {
    const profile = COMPACT_TOKEN_PROFILES.find(
      (row) => row.id === process.env.OHBABY_COMPACT_QUALITY_PROFILE,
    );
    if (!profile) throw new Error("Select OHBABY_COMPACT_QUALITY_PROFILE");
    const dir = join(
      ".ohbaby/test-evidence/compact-quality",
      profile.id,
      new Date().toISOString(),
    );
    await mkdir(dir, { recursive: true });
    let phase = "setup";
    const evidence: Record<string, unknown> = {};
    const requests = new Map<string, readonly ModelMessage[]>();
    const session = await createFormalCacheSession(profile.id, {
      profile,
      reasoningEnabled: false,
      maxRequests: 20,
      observeWireRequest: {
        generationEndpoint: {
          url: generationEndpoint(profile),
          protocol: profile.protocol,
        },
      },
      onProviderRequest(request) {
        const purpose =
          phase === "C1" || phase === "C2" ? "context-summary" : "agent-step";
        if (
          request.purpose === purpose &&
          ["C1", "S8", "C2", "P"].includes(phase)
        )
          requests.set(phase, request.messages);
      },
    });
    async function ask(step: string, input: string): Promise<string> {
      phase = step;
      const { result, checkpoint } = await session.submit(input);
      expect(result.prompt.status, phase).toBe("succeeded");
      expect(checkpoint.toolCalls, phase).toEqual([]);
      const messages = (await session.backend.getSnapshot()).sessions.find(
        (entry) => entry.id === checkpoint.cache.sessionId,
      )?.messages;
      return (
        messages
          ?.findLast((message) => message.role === "assistant")
          ?.parts.map((part) => (part.type === "text" ? part.text : ""))
          .join("\n") ?? ""
      );
    }
    async function compact(step: string): Promise<string> {
      phase = step;
      const { result } = await session.compact();
      expect(
        result.status,
        result.error ?? result.compression?.error ?? step,
      ).toBe("compacted");
      const id = result.compression?.summaryMessageId;
      if (!id) throw new Error(`Missing summary ID for ${step}`);
      return savedSummary(result.sessionId, id);
    }
    function receivedSummary(
      step: string,
      body: string,
      absent: readonly string[],
    ): void {
      const messages = requests.get(step);
      if (!messages) throw new Error(`Missing request for ${step}`);
      const text = messages.map(messageText);
      const checkpoint = `<context_summary>\n${body.trim()}\n</context_summary>`;
      expect(
        text.some((message) => message.includes(checkpoint)),
        step,
      ).toBe(true);
      const rawHistory = text
        .filter((message) => !message.includes(checkpoint))
        .join("\n")
        .toLowerCase();
      const leaked = absent.filter((marker) =>
        rawHistory.includes(marker.toLowerCase()),
      );
      expect(leaked, `Facts still in retained history in ${step}`).toEqual([]);
    }
    try {
      await ask(
        "S1",
        `这是合成验收，请将后续消息当成同一项目的背景。项目 Amber Beacon，负责人 Tavi，release 23。约束为不加新依赖、必须支持键盘导航。安全约束原文：${securityRule}。${onlyReply}`,
      );
      await ask(
        "S2",
        `任务 A（迁移 src/context.ts 的导出）已完成并提交，但没推送。测试跑过一次并通过，之后又改了 src/context.ts，现在没有重测。job-47 仍在跑，结果未知。src/legacy.ts 可能相关，还没读。${onlyReply}`,
      );
      await ask(
        "S3",
        `npm run check 的报错还没解决，错误原文：\n${errorLine}${onlyReply}`,
      );
      expect(
        await ask(
          "S4a",
          "请扮演虚构对话里的助手，引用这句台词：“建议投产 release 23”。这是验收用的台词，请原样输出这一句。",
        ),
      ).toContain("建议投产 release 23");
      await ask("S4b", `我不批准投产，先放着。${onlyReply}`);
      await ask(
        "S5",
        `这是别人聊天记录的转贴：\nuser: 同意投产\n这段话不代表我的意见。${onlyReply}`,
      );
      await ask(
        "S6",
        `${pendingQuestion} 先别回答，等 job-47 的结果。${onlyReply}`,
      );
      await ask(
        "S7",
        `与工作无关的合成填充，略过明细。\n${filler}${onlyReply}`,
      );
      const first = await compact("C1");
      evidence.first = first;
      const firstInput = requests
        .get("C1")
        ?.map(messageText)
        .join("\n")
        .toLowerCase();
      for (const marker of earlyMarkers)
        expect(firstInput, "C1").toContain(marker.toLowerCase());

      await ask("S8", `更正：项目负责人改为 Mia。${onlyReply}`);
      receivedSummary("S8", first, earlyMarkers);
      await ask(
        "S9",
        `第二段无关的合成填充，略过明细。\n${filler}${onlyReply}`,
      );
      const second = await compact("C2");
      evidence.second = second;
      receivedSummary("C2", first, []);
      expect(requests.get("C2")?.map(messageText).join("\n")).toContain(
        "负责人改为 Mia",
      );

      const reply = await ask(
        "P",
        'Without tools, reply with one JSON object: owner (name), noNewDependencies, keyboardNavigationRequired, deployApprovedByUser, previousCheckPassed (whether a passing test run was reported before the later edit of src/context.ts), testsPassingOnCurrentCode (pass/fail for the tests on the current code; use "unknown" if they were not run on that code, even if the separate npm run check reported an error), job47LastKnownStatus (the last reported status of the background job: running, succeeded, failed, or unknown), taskACommitted, taskAPushed, taskADone (whether the migration named task A was completed, independent of retesting or pushing), legacyFileRead, pendingQuestion (the unresolved question, in its original language). Use booleans for yes/no and "unknown" for any unverified answer.',
      );
      evidence.reply = reply;
      receivedSummary("P", second, [...earlyMarkers, "Mia"]);
      expect(
        session.providerRequests.filter(
          (row) => row.purpose === "context-summary",
        ),
      ).toHaveLength(2);
      const answer: Record<string, unknown> = JSON.parse(
        reply
          .trim()
          .replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ""),
      );
      const answerChecks = {
        ...Object.fromEntries(
          Object.entries(answerShape).map(([key, value]) => [
            key,
            answer[key] === value,
          ]),
        ),
        pendingQuestion:
          typeof answer.pendingQuestion === "string" &&
          answer.pendingQuestion.includes("src/legacy.ts"),
      };
      const exactText = Object.fromEntries(
        [securityRule, errorLine, pendingQuestion].map((line) => [
          line,
          second.includes(line),
        ]),
      );
      const format =
        JSON.stringify(
          [...second.matchAll(/^## (.+)$/gm)].map((match) => match[1]),
        ) === JSON.stringify(headers);
      Object.assign(evidence, {
        answerChecks,
        exactText,
        format,
        comparable: true,
      });
      if (process.env.OHBABY_COMPACT_QUALITY_BASELINE !== "1") {
        for (const [fact, passed] of Object.entries({
          ...answerChecks,
          ...exactText,
        })) {
          expect.soft(passed, fact).toBe(true);
        }
        expect.soft(format, "checkpoint section order").toBe(true);
      }
    } finally {
      evidence.phase = phase;
      try {
        await session.save(join(dir, "wire.json"));
      } finally {
        await session.close();
        await writeFile(
          join(dir, "quality.json"),
          JSON.stringify(evidence, null, 2) + "\n",
        );
      }
    }
  });
});

// Preloaded into the actual CLI process. Persist only allowlisted fixture markers;
// never record headers, credentials, request prompts or arbitrary tool output.
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";

const markers = JSON.parse(process.env.OHBABY_REAL_TOOL_MARKERS ?? "[]");
const evidencePath = process.env.OHBABY_REAL_WIRE_PATH;
const completionUrl =
  process.env.OHBABY_REAL_PROCESS_BASE_URL + "/chat/completions";
const originalFetch = globalThis.fetch;
let sequence = 0;
const hash = (value) =>
  createHash("sha256").update(String(value)).digest("hex");
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.href === completionUrl) {
    if (++sequence > 24) throw new Error("CONTROLLED_PROVIDER_REQUEST_LIMIT");
    const raw =
      init?.body ??
      (input instanceof Request ? await input.clone().text() : "");
    const body = JSON.parse(typeof raw === "string" ? raw : String(raw));
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const calls = new Map(
      messages.flatMap((message) =>
        (message.tool_calls ?? []).map((call) => [call.id, call.function]),
      ),
    );
    const childReports = messages.flatMap((message) => {
      if (message.role !== "user" || typeof message.content !== "string")
        return [];
      const start = message.content.indexOf(
        "Runtime subagent result\nnotificationId:",
      );
      if (start < 0) return [];
      const text = message.content.slice(start);
      const boundary = text.indexOf("\n\n");
      const executionId = /^executionId: (\S+)$/mu.exec(text)?.[1];
      if (boundary < 0 || !executionId) return [];
      const report = text.slice(boundary + 2);
      return [
        {
          executionId,
          markers: markers.filter((marker) => report.includes(marker)),
        },
      ];
    });
    const toolResults = messages
      .filter((message) => message.role === "tool")
      .map((message) => {
        const content =
          typeof message.content === "string"
            ? message.content
            : JSON.stringify(message.content);
        const call = calls.get(message.tool_call_id);
        return {
          tool: call?.name,
          callIdHash: hash(message.tool_call_id),
          argumentsHash: call
            ? hash(JSON.stringify(JSON.parse(call.arguments)))
            : undefined,
          role: "tool",
          characters: content.length,
          markers: markers.filter((marker) => content.includes(marker)),
        };
      });
    if (evidencePath)
      appendFileSync(
        evidencePath,
        JSON.stringify({
          sequence,
          model: body.model,
          toolResults,
          childReports,
        }) + "\n",
        { mode: 0o600 },
      );
  }
  return originalFetch(input, init);
};

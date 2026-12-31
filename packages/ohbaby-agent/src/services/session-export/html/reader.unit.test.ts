import { describe, expect, it, vi } from "vitest";
import type { SessionMediaRef } from "../../../core/message/types.js";
import type {
  CollectedExport,
  ExportMedia,
  ExportMessage,
  ExportPart,
} from "../types.js";
import { prepareReaderPage, type ReaderPage } from "./reader.js";

function message(
  id: string,
  overrides: Partial<ExportMessage> = {},
): ExportMessage {
  return {
    type: "message",
    id,
    role: "assistant",
    time: { created: "2026-12-30T00:00:00.000Z" },
    status: "completed",
    parts: [{ type: "text", text: id }],
    ...overrides,
  };
}

function collected(
  messages: readonly ExportMessage[],
  extra: Partial<Omit<CollectedExport, "document">> = {},
): CollectedExport {
  return {
    document: {
      header: {
        type: "session",
        format: "ohbaby.session-export",
        version: 1,
        exportedAt: "2026-12-30T00:00:00.000Z",
        app: { name: "ohbaby-agent", version: "1.0.0" },
        session: {
          id: "session",
          title: "title",
          projectRoot: "/repo",
          agent: "build",
          status: "active",
          createdAt: "2026-12-30T00:00:00.000Z",
          updatedAt: "2026-12-30T00:00:00.000Z",
        },
        stats: {
          messageCount: messages.length,
          models: [],
          tokens: { input: 3, output: 4, total: 7 },
          usageCoverage: { known: 1, unknown: 0 },
        },
      },
      messages,
    },
    mediaRefs: new Map(),
    runIds: new Map(),
    ...extra,
  };
}

const ids = (page: ReaderPage): string[] =>
  page.document.messages.map(({ id }) => id);

function image(
  path: string,
  overrides: Partial<SessionMediaRef> = {},
): [ExportMedia, SessionMediaRef] {
  const media = {
    name: "shot.png",
    mimeType: "image/png",
    byteLength: 3,
    ...overrides,
  };
  return [media, { ...media, path }];
}

function tool(
  fields: Partial<Extract<ExportPart, { type: "tool" }>>,
): ExportPart {
  return {
    type: "tool",
    tool: "mcp_shot",
    callId: "call",
    status: "completed",
    input: {},
    ...fields,
  };
}

describe("prepareReaderPage", () => {
  it("removes internal notices but keeps messages and session-wide usage", async () => {
    const page = await prepareReaderPage(
      collected([
        message("prompt", { role: "user" }),
        ...(
          [
            "subagent-result",
            "subagent-status",
            "background-task-result",
          ] as const
        ).map((runtimeInput) =>
          message(runtimeInput, { role: "system", runtimeInput }),
        ),
        message("peer", { role: "system", runtimeInput: "subagent-message" }),
      ]),
      undefined,
    );
    expect(ids(page)).toEqual(["prompt", "peer"]);
    expect(page.document.header.stats).toMatchObject({
      messageCount: 2,
      tokens: { total: 7 },
    });
  });

  it("reports an empty session when nothing readable remains", async () => {
    await expect(
      prepareReaderPage(
        collected([
          message("notice", {
            role: "system",
            runtimeInput: "subagent-status",
          }),
        ]),
        undefined,
      ),
    ).rejects.toMatchObject({ code: "EMPTY_SESSION" });
  });

  it("removes a failed attempt only after its retry produced a message", async () => {
    const failed = {
      status: "error" as const,
      error: { name: "MessageStreamInterruptedError", retried: true as const },
    };
    const page = await prepareReaderPage(
      collected(
        [
          message("replaced", failed),
          message("retry"),
          message("never-retried", failed),
          message("other-run"),
          message("unknown-run", failed),
        ],
        {
          runIds: new Map([
            ["replaced", "a"],
            ["retry", "a"],
            ["never-retried", "b"],
            ["other-run", "c"],
          ]),
        },
      ),
      undefined,
    );
    expect(ids(page)).toEqual([
      "retry",
      "never-retried",
      "other-run",
      "unknown-run",
    ]);
  });

  it.each([
    [
      { name: "MessageAbortedError", message: "Lifecycle aborted" },
      { note: "Stopped by you" },
    ],
    [
      { name: "Unknown", message: "Lifecycle aborted" },
      { note: "Stopped by you" },
    ],
    [
      { name: "MessageOutputLengthError" },
      { failure: "Response incomplete: output limit reached." },
    ],
    [
      { name: "MessageContentFilterError" },
      { failure: "Response incomplete: content was filtered." },
    ],
    [
      { name: "MessageStreamInterruptedError" },
      { failure: "Response interrupted. The text may be incomplete." },
    ],
    [
      {
        name: "APIError",
        message:
          "Bad gateway (request_id: req_1) [prompt-cache strategy=explicit]",
      },
      { failure: "Bad gateway" },
    ],
    [
      {
        name: "Unknown",
        message:
          '400 {"type":"error","error":{"message":"prompt is too long"},"request_id":"req_1"} [prompt-cache strategy=explicit]',
      },
      { failure: "prompt is too long" },
    ],
    [
      {
        name: "Unknown",
        message: '500 {"detail":"down","request_id":"req_1"}',
      },
      { failure: '500 {"detail":"down"}' },
    ],
    [
      { name: "Unknown", message: "[prompt-cache strategy=auto]" },
      { failure: "The request failed." },
    ],
    [
      { name: "ProviderAuthError", message: "Key (expired) rejected" },
      { failure: "Key (expired) rejected" },
    ],
  ])("explains %s in one sentence", async (error, expected) => {
    const page = await prepareReaderPage(
      collected([
        message("failed", {
          error,
          parts: [
            { type: "text", text: "partial" },
            {
              type: "text",
              text: "[Response cancelled by the user.]",
              notice: "interruption",
            },
          ],
        }),
      ]),
      undefined,
    );
    const [result] = page.document.messages;
    expect(result).not.toHaveProperty("error");
    expect({
      ...(result.failure ? { failure: result.failure } : {}),
      ...(result.note ? { note: result.note } : {}),
    }).toEqual(expected);
    expect(result.parts).toEqual([{ type: "text", text: "partial" }]);
  });

  it.each([
    ["[Response cancelled by the user.]", "Stopped by you"],
    ["[An older notice.]", "An older notice."],
  ])("turns a notice without an error into a note (%s)", async (text, note) => {
    const page = await prepareReaderPage(
      collected([
        message("stopped", {
          parts: [{ type: "text", text, notice: "interruption" }],
        }),
      ]),
      undefined,
    );
    expect(page.document.messages[0]).toMatchObject({ note, parts: [] });
  });

  it.each([
    ["length", "Response incomplete: output limit reached."],
    ["content_filter", "Response incomplete: content was filtered."],
    ["stop", undefined],
  ])("explains an older reply that ended with %s", async (finish, note) => {
    const page = await prepareReaderPage(
      collected([message("old", { finish })]),
      undefined,
    );
    expect(page.document.messages[0].note).toBe(note);
  });

  it("embeds images and drops only the path lines they replace", async () => {
    const [shown, shownRef] = image("/media/shown.png");
    const [lost, lostRef] = image("/media/lost.png");
    const [upload, uploadRef] = image("/media/upload.png");
    const page = await prepareReaderPage(
      collected(
        [
          message("prompt", {
            role: "user",
            parts: [{ type: "text", text: "look", media: [upload] }],
          }),
          message("reply", {
            parts: [
              tool({
                media: [shown, lost],
                output:
                  "before\n[Media: /media/shown.png]\n[Media: /media/lost.png]",
              }),
              tool({ media: [shown], output: "[Media: /media/shown.png]" }),
            ],
          }),
        ],
        {
          mediaRefs: new Map([
            [shown, shownRef],
            [lost, lostRef],
            [upload, uploadRef],
          ]),
        },
      ),
      {
        readImage: (ref) =>
          ref === lostRef
            ? Promise.reject(new Error("outside this session"))
            : Promise.resolve(Buffer.from(ref.path)),
      },
    );
    expect(
      page.images.map((data) => Buffer.from(data, "base64").toString()),
    ).toEqual(["/media/upload.png", "/media/shown.png", "/media/shown.png"]);
    const [prompt, reply] = page.document.messages;
    expect(prompt.parts[0]).toMatchObject({ media: [{ image: 0 }] });
    expect(reply.parts[0]).toMatchObject({
      output: "before",
      media: [{ image: 1 }, lost],
    });
    expect(reply.parts[1]).not.toHaveProperty("output");
  });

  it("does not read media the page cannot show", async () => {
    const read = vi.fn(() => Promise.resolve(Buffer.from("x")));
    const refs = ["image/svg+xml", "audio/mpeg", "video/mp4"].map((mimeType) =>
      image("/media/file", { mimeType }),
    );
    const page = await prepareReaderPage(
      collected(
        [
          message("files", {
            parts: [
              { type: "text", text: "", media: refs.map(([item]) => item) },
            ],
          }),
        ],
        { mediaRefs: new Map(refs) },
      ),
      { readImage: read },
    );
    expect(read).not.toHaveBeenCalled();
    expect(page.images).toEqual([]);
    expect(page.document.messages[0].parts[0]).toMatchObject({
      media: refs.map(([item]) => item),
    });
  });

  it("numbers replies by run without exposing run IDs or splitting on a summary", async () => {
    const page = await prepareReaderPage(
      collected(
        [
          message("prompt", { role: "user" }),
          message("first"),
          message("summary", { kind: "compaction-summary" }),
          message("second"),
          message("woken"),
        ],
        {
          runIds: new Map([
            ["prompt", "run-a"],
            ["first", "run-a"],
            ["second", "run-a"],
            ["woken", "run-b"],
          ]),
        },
      ),
      undefined,
    );
    expect(page.document.messages.map(({ segment }) => segment)).toEqual([
      undefined,
      1,
      undefined,
      1,
      2,
    ]);
    expect(JSON.stringify(page)).not.toContain("run-a");
  });

  it("draws only what an answer shows, reading each linked image once", async () => {
    const text =
      "![图](/s/a.png) ![图二](/s/a.png) ![缺](/s/gone.png)\n\n```mermaid\nflowchart TD\nA --> B\n```";
    const read = vi.fn((href: string) =>
      href === "/s/a.png"
        ? Promise.resolve({
            mimeType: "image/png",
            bytes: Buffer.from("png"),
          })
        : Promise.reject(new Error("missing")),
    );
    const page = await prepareReaderPage(
      collected([
        message("prompt", { role: "user", parts: [{ type: "text", text }] }),
        message("answer", { parts: [{ type: "text", text }] }),
      ]),
      { readLinkedImage: read },
    );
    expect(read.mock.calls).toEqual([["/s/a.png"], ["/s/gone.png"]]);
    const [prompt, answer] = page.document.messages;
    expect(prompt.parts[0]).not.toHaveProperty("visuals");
    expect(answer.parts[0].visuals).toEqual([
      { raw: "![图](/s/a.png)", image: 0, mimeType: "image/png" },
      { raw: "![图二](/s/a.png)", image: 0, mimeType: "image/png" },
      {
        raw: "```mermaid\nflowchart TD\nA --> B\n```",
        image: 1,
        mimeType: "image/svg+xml",
      },
    ]);
    expect(page).not.toHaveProperty("formulaStyles");
  });
});

import type {
  UiMessage,
  UiPromptSubmission,
  UiRun,
  UiToolCall,
} from "ohbaby-sdk";

export type WakeTurnStage = "done" | "failed";

const SESSION = "wake_session";
const start = Date.now() - 10 * 60_000;
const at = (seconds: number): string =>
  new Date(start + seconds * 1000).toISOString();

const think = (text: string): UiMessage["parts"][number] => ({
  type: "reasoning",
  text,
  endReason: "normal",
});
const say = (text: string): UiMessage["parts"][number] => ({
  type: "text",
  text,
});
const tool = (
  id: string,
  name: string,
  input: UiToolCall["input"],
  output: string,
  jobId?: string,
): UiMessage["parts"] => [
  { type: "tool-call", call: { id, name, input, status: "completed" } },
  {
    type: "tool-result",
    result: {
      callId: id,
      output,
      ...(jobId
        ? {
            details: {
              kind: "bash" as const,
              mode: "background" as const,
              jobId,
              status: "running" as const,
            },
          }
        : {}),
    },
  },
];

/** One request whose three background tasks finish one after another. */
export function wakeTurnChat(stage: WakeTurnStage): {
  readonly messages: UiMessage[];
  readonly runs: UiRun[];
  readonly prompts: UiPromptSubmission[];
} {
  const message = (
    run: number,
    id: string,
    seconds: number,
    parts: UiMessage["parts"],
  ): UiMessage => ({
    id,
    role: "assistant",
    runId: `wake_run_${String(run)}`,
    createdAt: at(seconds),
    parts,
  });
  const run = (
    index: number,
    from: number,
    to: number,
    extra: Partial<UiRun> = {},
  ): UiRun => ({
    id: `wake_run_${String(index)}`,
    sessionId: SESSION,
    status: { kind: "idle" },
    outcome: "succeeded",
    trigger: index === 1 ? "user" : "background-task",
    startedAt: at(from),
    endedAt: at(to),
    updatedAt: at(to),
    ...extra,
  });
  const command = (id: string, name: string): UiMessage["parts"] =>
    tool(
      id,
      "bash",
      { command: `pnpm ${name}`, description: name, run_in_background: true },
      `Started background task job_${name}.`,
      `job_${name}`,
    );
  const messages = [
    {
      id: "wake-user",
      role: "user" as const,
      createdAt: at(0),
      parts: [say("同时跑一下测试、类型检查和构建")],
    },
    message(1, "wake-1-work", 2, [
      think("三个命令互不依赖，可以一起放到后台跑。"),
      ...command("wake-c1", "test"),
      ...command("wake-c2", "typecheck"),
      ...command("wake-c3", "build"),
    ]),
    message(1, "wake-1-answer", 7, [
      say("三个任务都已经在后台启动，有结果我会告诉你。"),
    ]),
    message(2, "wake-2-answer", 44, [
      think("类型检查先结束，没有报错，另外两个还在跑。"),
      say("类型检查通过了，没有报错。测试和构建还在跑。"),
    ]),
  ];
  const runs = [run(1, 0, 8), run(2, 40, 46)];
  messages.push(
    ...(stage === "done"
      ? [message(3, "wake-3-answer", 93, [say("构建也完成了，产物正常生成。")])]
      : []),
    message(4, "wake-4-work", 151, [
      think("有一个用例失败，先看用例和对应的实现。"),
      ...tool("wake-r1", "read", { file_path: "src/date.test.ts" }, "…"),
      ...tool("wake-r2", "read", { file_path: "src/date.ts" }, "…"),
    ]),
    message(4, "wake-4-answer", 160, [
      say(
        "三个任务都跑完了。类型检查和构建没有问题，测试有 1 个用例失败：`date.ts` 没有处理跨年的情况。\n\n要我修吗？",
      ),
    ]),
  );
  runs.push(
    run(
      3,
      90,
      95,
      stage === "failed"
        ? {
            outcome: "failed",
            error: {
              code: "PROVIDER_ERROR",
              message: "模型请求失败，连接中断。",
              source: "provider",
              retryable: false,
            },
          }
        : {},
    ),
    run(4, 150, 162),
  );
  return {
    messages,
    runs,
    prompts: [
      {
        promptId: "wake_prompt",
        clientRequestId: "wake_request",
        scopeKey: SESSION,
        sessionId: SESSION,
        userMessageId: "wake-user",
        text: "同时跑一下测试、类型检查和构建",
        status: "succeeded",
        runId: "wake_run_1",
        createdAt: at(0),
        acceptedAt: at(0),
        updatedAt: at(8),
        endedAt: at(8),
      },
    ],
  };
}

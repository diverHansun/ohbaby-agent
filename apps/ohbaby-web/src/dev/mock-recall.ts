import type {
  UiMessage,
  UiMessagePart,
  UiModelActivity,
  UiRun,
  UiSnapshot,
} from "ohbaby-sdk";
import type { createOhbabyWebStore } from "../store/store.js";

/**
 * Dev-only samples for history recall (history recall display 04 E1):
 * `?mock=recall` and `?mock=recall-multi` hold one and three recalls still
 * out; `?mock=recall-replay` loops Thinking, two recalls finishing one by one,
 * and the next Thinking, to check the hand-over never blinks.
 */
const SESSION_ID = "session_1";
const RUN_ID = "run_1";

function recallCall(
  id: string,
  query: string,
  status: "pending" | "running" | "completed",
): UiMessagePart {
  return {
    type: "tool-call",
    call: { id, name: "history", input: { query }, status },
  };
}

function recallResult(id: string): UiMessagePart {
  return {
    type: "tool-result",
    result: { callId: id, output: "Earlier page of this session." },
  };
}

const QUERIES = [
  "sidebar row height tokens",
  "active row style decision",
  "sidebar test failures before compaction",
];

/** The running session's last step, recalling `count` memories at once. */
export function recallStep(
  base: UiMessage,
  count: number,
  status: "pending" | "running" = "running",
): UiMessage {
  return {
    ...base,
    parts: [
      ...base.parts.filter(
        (part) => part.type !== "tool-call" || part.call.status === "completed",
      ),
      ...QUERIES.slice(0, count).map((query, index) =>
        recallCall(`recall_${String(index + 1)}`, query, status),
      ),
    ],
  };
}

function requesting(messageId: string): UiModelActivity {
  return {
    requestId: `req_${messageId}`,
    runId: RUN_ID,
    messageId,
    step: 3,
    attempt: 1,
    purpose: "agent-step",
    startedAt: Date.now(),
    outcome: "running",
    phase: "requesting",
  };
}

export function startRecallReplay(
  store: ReturnType<typeof createOhbabyWebStore>,
  snapshot: UiSnapshot,
): void {
  const session = snapshot.sessions.find((entry) => entry.id === SESSION_ID) as
    | { messages: readonly UiMessage[] }
    | undefined;
  const run = snapshot.runs.find((entry) => entry.id === RUN_ID);
  if (!session || !run) return;
  const last = session.messages.at(-1);
  if (!last) return;
  let seq = 2;
  let loop = 0;
  const put = (message: UiMessage): void => {
    session.messages = [
      ...session.messages.filter((entry) => entry.id !== message.id),
      message,
    ];
    store.applyEvent(
      { type: "message.updated", sessionId: SESSION_ID, message },
      seq++,
    );
  };
  const setRun = (activity: UiModelActivity | undefined): void => {
    const next: UiRun = { ...run, modelActivity: activity };
    store.applyEvent({ type: "run.updated", run: next }, seq++);
  };
  const step = (id: string, parts: readonly UiMessagePart[]): UiMessage => ({
    id,
    role: "assistant",
    runId: RUN_ID,
    createdAt: new Date().toISOString(),
    status: "completed",
    parts,
  });
  const id = (name: string): string => `${name}_${String(loop)}`;
  const calls = (
    first: "running" | "completed",
    second: "running" | "completed",
  ): UiMessagePart[] => [
    recallCall(id("recall_a"), QUERIES[0], first),
    ...(first === "completed" ? [recallResult(id("recall_a"))] : []),
    recallCall(id("recall_b"), QUERIES[1], second),
    ...(second === "completed" ? [recallResult(id("recall_b"))] : []),
  ];
  const timeline: readonly (readonly [number, () => void])[] = [
    [
      0,
      (): void => {
        loop += 1;
        put(step(id("m_recall"), []));
        setRun(requesting(id("m_recall")));
      },
    ],
    [
      1800,
      (): void => {
        put(step(id("m_recall"), calls("running", "running")));
        setRun(undefined);
      },
    ],
    [
      3600,
      (): void => {
        put(step(id("m_recall"), calls("completed", "running")));
      },
    ],
    [
      5000,
      (): void => {
        put(step(id("m_recall"), calls("completed", "completed")));
      },
    ],
    // The next request opens inside the hold, as on a fast local recall.
    [
      5150,
      (): void => {
        put({ ...step(id("m_next"), []), status: "streaming" });
        setRun(requesting(id("m_next")));
      },
    ],
    [
      7400,
      (): void => {
        put(
          step(id("m_next"), [
            {
              type: "text",
              text: "The earlier pass set rows to 30px; I'll tighten them to 28px.",
            },
          ]),
        );
        setRun(undefined);
      },
    ],
  ];
  // The running bash call in the shared sample would sit beside the recalls.
  put(recallStep(last, 0));
  const loopMs = 9000;
  const play = (): void => {
    for (const [at, action] of timeline) window.setTimeout(action, at);
    window.setTimeout(play, loopMs);
  };
  play();
}

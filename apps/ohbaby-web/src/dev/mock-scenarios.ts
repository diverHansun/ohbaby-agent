import { mockRemoteWorkspace, mockSshGroups } from "./mock-ssh.js";
import type { UiSshGroup } from "ohbaby-sdk";
import type {
  UiGlobalSession,
  UiCurrentModelConfig,
  UiMessage,
  UiPermissionRequest,
  UiSession,
  UiSnapshot,
} from "ohbaby-sdk";
import type { WorkspaceSnapshot } from "../api/daemon/wire.js";
import { markdownMessages } from "./mock-markdown.js";
import { recallStep } from "./mock-recall.js";
import { wakeTurnChat, type WakeTurnStage } from "./mock-wake-turns.js";
import { skillMessages, skillPrompts } from "./mock-skill-messages.js";
import { VISUAL_LOOP_SAMPLE, visualMessages } from "./mock-visual.js";
import VISUAL_THREE_SAMPLE from "./mock-visual-three.md?raw";

/**
 * Dev-only scenarios for `vite dev` with `?mock=<name>` (06 §5). improve-1 ships
 * the current-behaviour samples; improve-2 upgrades them to global data.
 */
export interface MockScenario {
  readonly snapshot: UiSnapshot;
  readonly workspace: WorkspaceSnapshot;
  readonly model: UiCurrentModelConfig | null;
  /** Folders on SSH devices that have chats. */
  readonly remoteGroups?: readonly UiSshGroup[];
  /** The global list, newest first; the mock pages it 100 rows at a time. */
  readonly sessions: readonly UiGlobalSession[];
  /** Another window runs the open chat. */
  readonly occupied?: boolean;
  /** Seeded into the global pin set when this browser has none yet. */
  readonly pins?: Readonly<Record<string, number>>;
}

export const DEFAULT_WORKSPACE = "/Users/demo/.ohbaby/workspace";
export const MOCK_DETECTED_OUTPUT = 16_384;

const now = Date.now();
const iso = (minutesAgo: number): string =>
  new Date(now - minutesAgo * 60_000).toISOString();

const model: UiCurrentModelConfig = {
  id: "m1",
  source: "default",
  provider: "deepseek",
  baseUrl: "https://api.deepseek.com/v1",
  interfaceProvider: "openai-compatible",
  model: "deepseek-v4.1-flash",
  detectedContextWindowTokens: 128_000,
  effectiveContextWindowTokens: 128_000,
  detectedMaxOutputTokens: MOCK_DETECTED_OUTPUT,
  effectiveMaxOutputTokens: MOCK_DETECTED_OUTPUT,
  contextDiscovery: { status: "identified" },
};

const workspace: WorkspaceSnapshot = {
  scopes: [
    {
      available: true,
      directory: "/Users/demo/Projects/ohbaby-agent",
      lastOpenedAt: 3,
      loaded: true,
      position: 0,
    },
    {
      available: true,
      directory: "/Users/demo/Projects/pi-web",
      lastOpenedAt: 2,
      loaded: false,
      position: 1,
    },
    {
      available: true,
      directory: "/Users/demo/notes",
      lastOpenedAt: 1,
      loaded: false,
      position: 2,
    },
  ],
  selectedDirectory: "/Users/demo/Projects/ohbaby-agent",
};

const titles = [
  "Refactor the session sidebar",
  "Why does the composer jump on resize?",
  "Add JSONL export to the session menu",
  "Review the settings backend contract",
  "Fix flaky reconnect test",
  "Explain the steer queue lease",
  "Draft release notes for 0.9",
  "Compare pi-web and Claude layouts",
];

function session(
  id: string,
  title: string,
  minutesAgo: number,
  messages: readonly UiMessage[] = [],
): UiSession {
  return {
    id,
    title,
    createdAt: iso(minutesAgo + 30),
    updatedAt: iso(minutesAgo),
    messages,
  };
}

const history = titles.map((title, index) =>
  session(`session_${String(index + 2)}`, title, (index + 1) * 600),
);

const runningMessages: readonly UiMessage[] = [
  {
    id: "m1",
    role: "user",
    createdAt: iso(4),
    parts: [
      {
        type: "text",
        text: "The sidebar feels cramped. Tighten the rows and make the active session obvious without adding colour.",
      },
    ],
  },
  {
    id: "m2",
    role: "assistant",
    runId: "run_1",
    createdAt: iso(4),
    parts: [
      {
        type: "reasoning",
        text: "Look at the row height tokens and the active-row style first.",
      },
      {
        type: "text",
        text: "I'll start by reading the sidebar styles and the row component, then propose a tighter layout.",
      },
      {
        type: "tool-call",
        call: {
          id: "call_1",
          name: "read_file",
          input: { path: "apps/ohbaby-web/src/ui/sidebar/sidebar.css" },
          status: "completed",
        },
      },
      {
        type: "tool-result",
        result: {
          callId: "call_1",
          output: ".ohb-session-row { min-height: var(--row-height); }",
          details: { kind: "read", startLine: 1, shownLineCount: 258 },
        },
      },
      {
        type: "tool-call",
        call: {
          id: "call_2",
          name: "grep",
          input: { pattern: "ohb-session-active", path: "apps/ohbaby-web/src" },
          status: "completed",
        },
      },
      {
        type: "tool-result",
        result: {
          callId: "call_2",
          output: "sidebar/SessionRow.tsx:117",
          details: { kind: "search", unit: "matches", count: 1 },
        },
      },
      {
        type: "text",
        text: "The rows use a 30px minimum height and the active row only changes its background. Next I'll run the sidebar tests before editing.",
      },
      {
        type: "tool-call",
        call: {
          id: "call_3",
          name: "bash",
          input: {
            command: "pnpm exec vitest run apps/ohbaby-web/src/ui/sidebar",
          },
          status: "running",
        },
      },
    ],
  },
];

const runningSession = session(
  "session_1",
  "Tighten the sidebar rows",
  1,
  runningMessages,
);

const approval: UiPermissionRequest = {
  id: "perm_1",
  sessionId: "session_1",
  rootSessionId: "session_1",
  callId: "call_3",
  messageId: "m2",
  runId: "run_1",
  createdAt: now,
  title: "Shell commands need your approval unless Full access is on.",
  description: "bash(pnpm exec vitest run apps/ohbaby-web/src/ui/sidebar)",
  command: "pnpm exec vitest run apps/ohbaby-web/src/ui/sidebar",
  choices: [
    { id: "allow_once", label: "Allow once", intent: "allow" },
    { id: "allow_always", label: "Always allow", intent: "allow" },
    { id: "reject", label: "Reject", intent: "deny" },
  ],
};

const base = {
  permission: { level: "default", mode: "auto", sessionRules: [] },
  permissions: [],
  runs: [],
  status: { kind: "idle" },
} satisfies Partial<UiSnapshot>;

const parallelTodos = {
  sessionId: "session_1",
  visible: true,
  todos: [
    { content: "Read the dock and composer styles", status: "completed" },
    { content: "Rewrite the todo prompt rules", status: "completed" },
    { content: "Regenerate the prompt templates", status: "completed" },
    { content: "Hide the dock once a Goal stops", status: "completed" },
    { content: "Add the stop and failure contract tests", status: "completed" },
    { content: "Add the progress tokens", status: "completed" },
    { content: "Restyle the dock as floating glass", status: "pending" },
    { content: "Run the web unit tests", status: "in_progress" },
    {
      content:
        "Check the dock over a dark code block, at phone width, with a tall composer and the Goal strip showing",
      status: "pending",
    },
    { content: "Update the design docs", status: "in_progress" },
  ],
} satisfies NonNullable<UiSnapshot["todos"]>[number];

function running(withApproval: boolean): UiSnapshot {
  return {
    ...base,
    activeSessionId: "session_1",
    sessions: [runningSession, ...history],
    status: { kind: "running", runId: "run_1" },
    runs: [
      {
        id: "run_1",
        sessionId: "session_1",
        startedAt: iso(4),
        updatedAt: iso(0),
        status: { kind: "running", runId: "run_1" },
      },
    ],
    permissions: withApproval
      ? [
          approval,
          {
            ...approval,
            id: "perm_2",
            title:
              "This command is too complex to check automatically, so it can only be allowed once.",
            description: "",
            command: `cd /tmp && python3 -c "
lines=open('dl.txt').read().split('\\n')
print('\\n'.join(lines[1139:1750]))" | grep -v "^\\s*$" | head -400`,
            choices: approval.choices.filter(
              (choice) => choice.id !== "allow_always",
            ),
          },
          {
            ...approval,
            id: "perm_3",
            title: "Write tool requires confirmation: write",
            description: "write(apps/ohbaby-web/src/ui/sidebar/**)",
            command: undefined,
          },
        ]
      : [],
    todos: [
      {
        sessionId: "session_1",
        visible: true,
        todos: [
          {
            content: "Read sidebar styles and row component",
            status: "completed",
          },
          { content: "Run the sidebar tests", status: "in_progress" },
          { content: "Tighten row height and active style", status: "pending" },
        ],
      },
    ],
    contextWindowUsages: [
      {
        sessionId: "session_1",
        modelId: model.model,
        currentTokens: 92_000,
        contextWindowTokens: 128_000,
        contextWindowRatio: 0.72,
        reservedOutputTokens: 16_000,
        safetyMarginTokens: 1_024,
        composition: {
          "system-prompt": 9_000,
          "builtin-tools": 14_000,
          mcp: 0,
          skills: 3_000,
          conversation: 58_000,
          "summarized-conversation": 8_000,
          "subagent-exchanges": 0,
          breakdown: {
            systemReminders: 2_000,
            messages: {
              user: 6_000,
              assistant: 12_000,
              replayedReasoning: 5_000,
              userAttachments: 0,
            },
            toolActivity: {
              toolCalls: 5_000,
              toolResults: 27_000,
              toolAttachments: 0,
              backgroundResults: 1_000,
            },
          },
        },
        estimatedAt: iso(0),
      },
    ],
  };
}

/** Two calls waiting on the AI reviewer under Auto-review; the UI stays silent. */
function autoReviewing(): UiSnapshot {
  const snapshot = running(false);
  const reviewing = (createdAt: number) =>
    ({
      phase: "preparing",
      phaseStartedAt: createdAt,
      createdAt,
      review: { round: 1, status: "reviewing" },
    }) as const;
  const [user, assistant] = runningMessages;
  const parts = assistant.parts.map((part) =>
    part.type === "tool-call" && part.call.id === "call_3"
      ? {
          ...part,
          call: {
            ...part.call,
            status: "pending" as const,
            execution: reviewing(now),
          },
        }
      : part,
  );
  const write = {
    type: "tool-call" as const,
    call: {
      id: "call_4",
      name: "write",
      input: {
        file_path:
          "apps/ohbaby-web/src/ui/sidebar/session-row-density-and-active-state.css",
        content: ".ohb-session-row { min-height: 28px; }",
      },
      status: "pending" as const,
      execution: reviewing(now),
    },
  };
  return {
    ...snapshot,
    permission: { level: "auto-review", mode: "auto", sessionRules: [] },
    sessions: [
      {
        ...runningSession,
        permissionLevel: "auto-review",
        messages: [user, { ...assistant, parts: [...parts, write] }],
      },
      ...history,
    ],
  };
}

/** The running chat, its latest step recalling `count` memories. */
function recalling(count: number, status: "pending" | "running"): UiSnapshot {
  const [prompt, step] = runningMessages;
  return {
    ...running(false),
    sessions: [
      session("session_1", runningSession.title, 1, [
        prompt,
        recallStep(step, count, status),
      ]),
      ...history,
    ],
  };
}

/**
 * A user turn that starts a subagent, then the turn its result woke up
 * (turn-projection): each folds on its own, and the second is labelled.
 */
function wakeUp(): UiSnapshot {
  const sessionId = "session_w";
  const messages: UiMessage[] = [
    {
      id: "w-user",
      role: "user",
      createdAt: iso(12),
      parts: [
        {
          type: "text",
          text: "Ask a subagent to check the docs for broken links, then summarise what it finds.",
        },
      ],
    },
    {
      id: "w-start",
      role: "assistant",
      runId: "run_w1",
      createdAt: iso(12),
      parts: [
        {
          type: "reasoning",
          text: "A link check is self-contained work.",
          endReason: "normal",
        },
        {
          type: "tool-call",
          call: {
            id: "call_w1",
            name: "task",
            input: { description: "Check docs links" },
            status: "completed",
          },
        },
        {
          type: "tool-result",
          result: { callId: "call_w1", output: "Started subagent docs-links" },
        },
      ],
    },
    {
      id: "w-ack",
      role: "assistant",
      runId: "run_w1",
      createdAt: iso(11.9),
      parts: [
        {
          type: "text",
          text: "I've started a subagent to check the docs links. I'll summarise once it reports back.",
        },
      ],
    },
    {
      id: "w-status",
      role: "user",
      runId: "run_w2",
      runtimeInputKind: "subagent-status",
      createdAt: iso(8),
      parts: [{ type: "text", text: "docs-links finished" }],
    },
    {
      id: "w-read",
      role: "assistant",
      runId: "run_w2",
      createdAt: iso(8),
      parts: [
        {
          type: "reasoning",
          text: "Read the subagent's report first.",
          endReason: "normal",
        },
        {
          type: "tool-call",
          call: {
            id: "call_w2",
            name: "task_output",
            input: { id: "docs-links" },
            status: "completed",
          },
        },
        {
          type: "tool-result",
          result: { callId: "call_w2", output: "2 broken links" },
        },
      ],
    },
    {
      id: "w-answer",
      role: "assistant",
      runId: "run_w2",
      createdAt: iso(7.9),
      parts: [
        {
          type: "text",
          text: "The subagent found **2 broken links**:\n\n- `docs/setup.md` points to a removed `install.md`.\n- `README.md` links an old release page.\n\nEverything else resolves.",
        },
      ],
    },
  ];
  const ended = {
    sessionId,
    status: { kind: "idle" },
    outcome: "succeeded",
  } as const;
  return {
    ...base,
    activeSessionId: sessionId,
    sessions: [
      session(sessionId, "Check the docs links", 7, messages),
      ...history,
    ],
    runs: [
      {
        ...ended,
        id: "run_w1",
        trigger: "user",
        startedAt: iso(12),
        endedAt: iso(11.9),
        updatedAt: iso(11.9),
      },
      {
        ...ended,
        id: "run_w2",
        trigger: "subagent",
        startedAt: iso(8),
        endedAt: iso(7.85),
        updatedAt: iso(7.85),
      },
    ],
    prompts: [
      {
        promptId: "prompt_w1",
        clientRequestId: "request_w1",
        scopeKey: sessionId,
        sessionId,
        userMessageId: "w-user",
        text: "Ask a subagent to check the docs for broken links, then summarise what it finds.",
        status: "succeeded",
        runId: "run_w1",
        createdAt: iso(12),
        acceptedAt: iso(12),
        updatedAt: iso(11.9),
        endedAt: iso(11.9),
      },
    ],
  };
}

/**
 * A chat whose agent started two background tasks and ran one foreground
 * command, then was woken by a task result (background tasks 06 §6).
 */
function taskChat(): UiSnapshot {
  const sessionId = "session_bg";
  const bash = (
    id: string,
    command: string,
    result: UiMessage["parts"][number],
    description?: string,
  ): UiMessage["parts"] => [
    {
      type: "tool-call",
      call: {
        id,
        name: "bash",
        input: {
          command,
          ...(description ? { description, run_in_background: true } : {}),
        },
        status: "completed",
      },
    },
    result,
  ];
  const messages: UiMessage[] = [
    {
      id: "b-user",
      role: "user",
      createdAt: iso(14),
      parts: [
        {
          type: "text",
          text: "Start the dev server and keep the tests watching while I edit the sidebar.",
        },
      ],
    },
    {
      id: "b-start",
      role: "assistant",
      runId: "run_b1",
      createdAt: iso(14),
      parts: [
        ...bash(
          "call_b1",
          "pnpm --filter ohbaby-web exec vite --port 5173",
          {
            type: "tool-result",
            result: {
              callId: "call_b1",
              output: "Started background task job_dev.",
              details: {
                kind: "bash",
                mode: "background",
                jobId: "job_dev",
                status: "running",
              },
            },
          },
          "Dev server",
        ),
        ...bash(
          "call_b2",
          "pnpm exec vitest --watch apps/ohbaby-web",
          {
            type: "tool-result",
            result: {
              callId: "call_b2",
              output: "Started background task job_watch.",
              details: {
                kind: "bash",
                mode: "background",
                jobId: "job_watch",
                status: "running",
              },
            },
          },
          "Watch tests",
        ),
        ...bash("call_b3", "git status --short", {
          type: "tool-result",
          result: {
            callId: "call_b3",
            output: " M apps/ohbaby-web/src/ui/sidebar/sidebar.css",
            details: { kind: "bash", mode: "foreground", exitCode: 0 },
          },
        }),
        {
          type: "text",
          text: "The dev server is up on http://localhost:5173 and the tests are watching. I'll build once you're done editing.",
        },
      ],
    },
    {
      id: "b-result",
      role: "user",
      runId: "run_b2",
      runtimeInputKind: "background-task-result",
      createdAt: iso(5),
      parts: [
        {
          type: "text",
          text: "Background task job_build (Build) failed: exit 1 after 3m 12s.",
        },
      ],
    },
    {
      id: "b-answer",
      role: "assistant",
      runId: "run_b2",
      createdAt: iso(5),
      parts: [
        {
          type: "text",
          text: "The build failed on a type error in `src/ui/App.tsx` line 12: a string is passed where a number is expected. I'll fix it next.",
        },
      ],
    },
  ];
  const ended = {
    sessionId,
    status: { kind: "idle" },
    outcome: "succeeded",
  } as const;
  return {
    ...base,
    activeSessionId: sessionId,
    sessions: [
      session(sessionId, "Edit the sidebar with live preview", 5, messages),
      ...wakeUp().sessions.slice(0, 1),
      ...history,
    ],
    runs: [
      {
        ...ended,
        id: "run_b1",
        trigger: "user",
        startedAt: iso(14),
        endedAt: iso(13.8),
        updatedAt: iso(13.8),
      },
      {
        ...ended,
        id: "run_b2",
        trigger: "background-task",
        startedAt: iso(5),
        endedAt: iso(4.9),
        updatedAt: iso(4.9),
      },
    ],
  };
}

const agentWorkspace = "/Users/demo/Projects/ohbaby-agent";
const piWorkspace = "/Users/demo/Projects/pi-web";
const notesWorkspace = "/Users/demo/notes";
const archiveWorkspace = "/Users/demo/Projects/archive-tool";

function globalRow(
  id: string,
  title: string,
  minutesAgo: number,
  workspaceDirectory: string | null,
  extra: Partial<UiGlobalSession> = {},
): UiGlobalSession {
  return {
    id,
    title,
    status: "active",
    createdAt: iso(minutesAgo + 30),
    updatedAt: iso(minutesAgo),
    lastTurnEndedAt: iso(minutesAgo),
    messageCount: 4,
    workspaceDirectory,
    workingDirectory: workspaceDirectory ?? DEFAULT_WORKSPACE,
    ...extra,
  };
}

function byRecency(
  rows: readonly UiGlobalSession[],
): readonly UiGlobalSession[] {
  return [...rows].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  );
}

/** 3 workspaces (one with 30 chats), 5 chats without a workspace, 2 pinned (06 §5). */
function typicalSessions(): readonly UiGlobalSession[] {
  const rows: UiGlobalSession[] = history.map((entry, index) =>
    globalRow(entry.id, entry.title, (index + 1) * 600, agentWorkspace),
  );
  for (let index = rows.length; index < 30; index++)
    rows.push(
      globalRow(
        `agent_${String(index)}`,
        `Earlier agent task ${String(index + 1)}`,
        (index + 1) * 900,
        agentWorkspace,
      ),
    );
  ["Port the session tree", "Search snippet styling", "Pinned layout"].forEach(
    (title, index) => {
      rows.push(
        globalRow(
          `pi_${String(index)}`,
          title,
          45 + index * 400,
          piWorkspace,
          index === 0 ? { unread: true } : {},
        ),
      );
    },
  );
  ["Reading list", "Meeting notes"].forEach((title, index) => {
    rows.push(
      globalRow(
        `notes_${String(index)}`,
        title,
        3000 + index * 2000,
        notesWorkspace,
      ),
    );
  });
  [
    "Quick question",
    "Translate a paragraph",
    "Regex for ISO dates",
    "What is a CRDT?",
    "Weekend plan",
  ].forEach((title, index) => {
    rows.push(
      globalRow(
        `loose_${String(index)}`,
        title,
        5 + index * 700,
        null,
        index === 0 ? { unread: true } : {},
      ),
    );
  });
  return byRecency(rows);
}

/** 600 chats across 4 workspaces, so Show more has to page (06 §5 many). */
function manySessions(): readonly UiGlobalSession[] {
  const workspaces = [agentWorkspace, piWorkspace, notesWorkspace];
  return byRecency(
    Array.from({ length: 600 }, (_, index) =>
      globalRow(
        `many_${String(index)}`,
        `Chat ${String(index + 1)}`,
        index * 37,
        // The fourth workspace's chats are old and rare, so it fills late.
        index % 20 === 0
          ? archiveWorkspace
          : (workspaces[index % 3] ?? agentWorkspace),
      ),
    ),
  );
}

/**
 * 8 archived chats (D9 mock): one per kind of row, including a workspace
 * whose folder is gone, so Restore sends it to Recents.
 */
function archivedSessions(): readonly UiGlobalSession[] {
  const archived = { status: "archived" as const };
  return byRecency([
    globalRow(
      "arch_0",
      "Implement improve-1 phase optimisations",
      50,
      agentWorkspace,
      archived,
    ),
    globalRow(
      "arch_1",
      "Investigate subagent dispatch and message blocking (improve-3)",
      1_500,
      agentWorkspace,
      archived,
    ),
    globalRow(
      "arch_2",
      "Sketch the old prototype's onboarding",
      4_000,
      "/Users/demo/Projects/old-prototype",
      archived,
    ),
    globalRow("arch_3", "Port the session tree", 9_000, piWorkspace, archived),
    globalRow(
      "arch_4",
      "Optimise the system-prompt module",
      20_000,
      agentWorkspace,
      archived,
    ),
    globalRow(
      "arch_5",
      "Generate a file named AGENTS.md that serves as a contributor guide for this repository, covering layout, commands and style",
      40_000,
      null,
      archived,
    ),
    globalRow(
      "arch_6",
      "Reading list for the week",
      90_000,
      notesWorkspace,
      archived,
    ),
    globalRow("arch_7", "", 200_000, null, archived),
  ]);
}

const typicalPins = { agent_12: now - 2, pi_1: now - 1 };

export const mockScenarios: Readonly<Record<string, () => MockScenario>> = {
  fresh: () => ({
    snapshot: { ...base, activeSessionId: null, sessions: [] },
    workspace: { scopes: [], selectedDirectory: DEFAULT_WORKSPACE },
    model,
    sessions: [],
  }),
  typical: () => ({
    snapshot: { ...base, activeSessionId: null, sessions: history },
    workspace,
    model,
    sessions: typicalSessions(),
    pins: typicalPins,
  }),
  // SSH devices: chats on two of them, one disconnected (09 remote workspaces).
  ssh: () => ({
    snapshot: { ...base, activeSessionId: null, sessions: history },
    workspace,
    model,
    sessions: byRecency([
      ...typicalSessions().slice(0, 14),
      globalRow("ssh_1", "Fix the nginx redirect loop", 12, null, {
        remoteWorkspace: mockRemoteWorkspace(mockSshGroups[0]),
      }),
      globalRow("ssh_2", "Move the site to Astro", 900, null, {
        remoteWorkspace: mockRemoteWorkspace(mockSshGroups[0], true),
      }),
      globalRow("ssh_3", "Nightly build keeps failing", 60, null, {
        remoteWorkspace: mockRemoteWorkspace(mockSshGroups[1]),
      }),
      globalRow("ssh_4", "Old deploy notes", 9000, null, {
        remoteWorkspace: mockRemoteWorkspace(mockSshGroups[1]),
        status: "archived",
      }),
    ]),
    remoteGroups: mockSshGroups,
    pins: { ssh_3: 1 },
  }),
  many: () => ({
    snapshot: { ...base, activeSessionId: null, sessions: [] },
    workspace: {
      ...workspace,
      scopes: [
        ...workspace.scopes,
        {
          available: true,
          directory: "/Users/demo/Projects/archive-tool",
          lastOpenedAt: 0,
          loaded: false,
          position: 3,
        },
      ],
    },
    model,
    sessions: manySessions(),
  }),
  search: () => ({
    snapshot: { ...base, activeSessionId: null, sessions: [] },
    workspace: {
      ...workspace,
      scopes: [
        ...workspace.scopes,
        ...Array.from({ length: 7 }, (_, index) => ({
          available: true,
          directory: `/Users/demo/Projects/sample-${String(index + 1)}`,
          lastOpenedAt: 0,
          loaded: false,
          position: index + 3,
        })),
      ],
    },
    model,
    sessions: [...typicalSessions(), ...manySessions()],
  }),
  running: () => ({
    snapshot: running(false),
    workspace,
    model,
    sessions: byRecency([
      globalRow("session_1", runningSession.title, 1, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  /** History recall in the activity slot (history recall display 04 E1). */
  recall: () => ({
    snapshot: recalling(1, "pending"),
    workspace,
    model,
    sessions: byRecency([
      globalRow("session_1", runningSession.title, 1, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  "recall-multi": () => ({
    snapshot: recalling(3, "running"),
    workspace,
    model,
    sessions: byRecency([
      globalRow("session_1", runningSession.title, 1, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  /** Loops Thinking → two recalls ending → Thinking (mock-recall). */
  "recall-replay": () => ({
    snapshot: running(false),
    workspace,
    model,
    sessions: byRecency([
      globalRow("session_1", runningSession.title, 1, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  /** A full todo list with two tasks in progress, far apart and below the fold. */
  todos: () => ({
    snapshot: { ...running(false), todos: [parallelTodos] },
    workspace,
    model,
    sessions: byRecency([
      globalRow("session_1", runningSession.title, 1, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  /** The same list under a running Goal, with a prompt queued behind it. */
  "todos-goal": () => ({
    snapshot: {
      ...running(false),
      todos: [parallelTodos],
      goals: [
        {
          sessionId: "session_1",
          goal: {
            objective: "Ship the floating todo dock",
            status: "active",
            turnsUsed: 3,
            wallClockMs: 420_000,
          },
        },
      ],
      prompts: [
        {
          promptId: "prompt_queued",
          clientRequestId: "request_queued",
          scopeKey: "session_1",
          sessionId: "session_1",
          userMessageId: "queued-user",
          text: "After this, update the design docs too.",
          status: "queued",
          createdAt: iso(0),
          updatedAt: iso(0),
        },
      ],
    },
    workspace,
    model,
    sessions: byRecency([
      globalRow("session_1", runningSession.title, 1, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  "auto-review": () => ({
    snapshot: autoReviewing(),
    workspace,
    model,
    sessions: byRecency([
      globalRow("session_1", runningSession.title, 1, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  approval: () => ({
    snapshot: running(true),
    workspace,
    model,
    sessions: byRecency([
      globalRow("session_1", runningSession.title, 1, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  // Another window runs the chat and waits for an approval there.
  occupied: () => ({
    ...mockScenarios.approval(),
    occupied: true,
  }),
  "occupied-goal": () => ({
    ...mockScenarios["todos-goal"](),
    occupied: true,
  }),
  "wake-up": () => ({
    snapshot: wakeUp(),
    workspace,
    model,
    sessions: byRecency([
      globalRow("session_w", "Check the docs links", 7, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  // Moved to pi-web while running: this turn stays in ohbaby-agent (06 §5).
  "pending-move": () => ({
    snapshot: running(false),
    workspace,
    model,
    sessions: byRecency([
      globalRow("session_1", runningSession.title, 1, piWorkspace, {
        workingDirectory: agentWorkspace,
        pendingWorkingDirectory: piWorkspace,
      }),
      ...typicalSessions(),
    ]),
  }),
  // Settings data comes from mock-settings.ts under the same names (06 §5).
  settings: () => ({
    snapshot: { ...base, activeSessionId: null, sessions: history },
    workspace,
    model,
    sessions: typicalSessions(),
    pins: typicalPins,
  }),
  "settings-empty": () => ({
    snapshot: { ...base, activeSessionId: null, sessions: [] },
    workspace: { scopes: [], selectedDirectory: DEFAULT_WORKSPACE },
    model: null,
    sessions: [],
  }),
  // A keyless legacy model and no default: completing it sets the default.
  "settings-legacy": () => ({
    snapshot: { ...base, activeSessionId: null, sessions: [] },
    workspace: { scopes: [], selectedDirectory: DEFAULT_WORKSPACE },
    model: null,
    sessions: [],
  }),
  "settings-errors": () => ({
    snapshot: { ...base, activeSessionId: null, sessions: history },
    workspace,
    model,
    sessions: typicalSessions(),
  }),
  // Settings › Models: one model per Thinking shape (reasoning-toggle).
  "settings-thinking": () => ({
    snapshot: { ...base, activeSessionId: null, sessions: history },
    workspace,
    model,
    sessions: typicalSessions(),
    pins: typicalPins,
  }),
  // Settings › Archived (D9): restore, delete, and a folder that is gone.
  archived: () => ({
    snapshot: { ...base, activeSessionId: null, sessions: history },
    workspace,
    model,
    sessions: [...typicalSessions(), ...archivedSessions()],
    pins: typicalPins,
  }),
  // 120 archived chats, so Show more pages.
  "archived-many": () => ({
    snapshot: { ...base, activeSessionId: null, sessions: [] },
    workspace,
    model,
    sessions: manySessions()
      .slice(0, 120)
      .map((row) => ({ ...row, status: "archived" as const })),
  }),
  // The first read and every delete fail.
  "archived-error": () => ({
    snapshot: { ...base, activeSessionId: null, sessions: history },
    workspace,
    model,
    sessions: [...typicalSessions(), ...archivedSessions()],
  }),
  // Twenty models, so the composer's model menu scrolls (04 T19c).
  "models-many": () => ({
    snapshot: { ...base, activeSessionId: null, sessions: history },
    workspace,
    model,
    sessions: typicalSessions(),
  }),
  ...Object.fromEntries(
    [
      "bg-running",
      "bg-chat",
      "bg-two-chats",
      "bg-subagents",
      "bg-subagents-only",
      "bg-many-done",
      "bg-special",
      "bg-cancel-errors",
      "bg-output-fail",
      "bg-unconfirmed",
    ].map((name) => [
      name,
      (): MockScenario => ({
        snapshot: taskChat(),
        workspace,
        model,
        sessions: byRecency([
          globalRow(
            "session_bg",
            "Edit the sidebar with live preview",
            5,
            agentWorkspace,
          ),
          globalRow("session_w", "Check the docs links", 7, agentWorkspace),
          ...typicalSessions(),
        ]),
      }),
    ]),
  ),
  "bg-none": () => ({
    snapshot: running(false),
    workspace,
    model,
    sessions: byRecency([
      globalRow("session_1", runningSession.title, 1, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  "no-model": () => ({
    snapshot: { ...base, activeSessionId: null, sessions: history },
    workspace,
    model: null,
    sessions: typicalSessions(),
  }),
  /** Three background tasks report back in turn; one wake-up may fail. */
  ...Object.fromEntries(
    (["done", "failed"] as const).map((stage: WakeTurnStage) => [
      `wake-${stage}`,
      (): MockScenario => {
        const chat = wakeTurnChat(stage);
        return {
          snapshot: {
            ...base,
            activeSessionId: "wake_session",
            sessions: [
              session(
                "wake_session",
                "跑测试、类型检查和构建",
                1,
                chat.messages,
              ),
              ...history,
            ],
            runs: chat.runs,
            prompts: chat.prompts,
          },
          workspace,
          model,
          sessions: byRecency([
            globalRow(
              "wake_session",
              "跑测试、类型检查和构建",
              1,
              agentWorkspace,
            ),
            ...typicalSessions(),
          ]),
        };
      },
    ]),
  ),
  /** Every Markdown element; `&stream=1` replays a second answer (mock-markdown). */
  "skill-messages": () => ({
    snapshot: {
      ...base,
      activeSessionId: "skill_session",
      sessions: [
        session("skill_session", "Skill 消息", 1, skillMessages()),
        ...history,
      ],
      prompts: skillPrompts("skill_session"),
    },
    workspace,
    model,
    sessions: byRecency([
      globalRow("skill_session", "Skill 消息", 1, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  markdown: () => ({
    snapshot: {
      ...base,
      activeSessionId: "md_session",
      sessions: [
        session("md_session", "Markdown 渲染", 1, markdownMessages()),
        ...history,
      ],
    },
    workspace,
    model,
    sessions: byRecency([
      globalRow("md_session", "Markdown 渲染", 1, agentWorkspace),
      ...typicalSessions(),
    ]),
  }),
  /** Interactive visuals and their failures; `&stream=1` replays them. */
  ...Object.fromEntries(
    [
      { name: "visual", messages: visualMessages },
      {
        name: "visual-loop",
        messages: (): readonly UiMessage[] =>
          markdownMessages(VISUAL_LOOP_SAMPLE),
      },
      {
        name: "visual-three",
        messages: (): readonly UiMessage[] =>
          markdownMessages(VISUAL_THREE_SAMPLE),
      },
    ].map(({ name, messages }) => [
      name,
      (): MockScenario => ({
        snapshot: {
          ...base,
          activeSessionId: "visual_session",
          sessions: [
            session("visual_session", "可交互的图", 1, messages()),
            ...history,
          ],
        },
        workspace,
        model,
        sessions: byRecency([
          globalRow("visual_session", "可交互的图", 1, agentWorkspace),
          ...typicalSessions(),
        ]),
      }),
    ]),
  ),
};

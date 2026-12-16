import type {
  UiMessage,
  UiPreviewRewindResult,
  UiRewindClient,
  UiRewindSessionInput,
  UiRewindSessionResult,
  UiSnapshot,
} from "ohbaby-sdk";
import { DEFAULT_WORKSPACE } from "./mock-scenarios.js";

/** Any 64-hex value: the real backend hashes the plan, the mock has one. */
const MOCK_PLAN_HASH = "0".repeat(64);

function rewindError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Edit, rewind and Undo revert without a daemon (rewind files 02 Stage 3).
 * `&rewindFiles=<n>` reports n changed files on Send; `&rewindConflict=1`
 * adds a modified and a lost-backup file; `&undoStale=1` fails the Undo check
 * and Undo itself, as a hand edit to a restored file would. It is read on each
 * request, so adding it after the icon shows mimics an edit made since.
 */
export function createMockRewind(options: {
  readonly read: () => UiSnapshot | null;
  readonly install: (snapshot: UiSnapshot) => void;
  readonly wait: () => Promise<void>;
}): Omit<UiRewindClient, "previewUndoRewind"> & {
  rewindSession(input: UiRewindSessionInput): Promise<UiRewindSessionResult>;
} {
  const params = new URLSearchParams(location.search);
  const changedFileCount = Number(params.get("rewindFiles") ?? 0);
  const conflict = params.get("rewindConflict") === "1";
  const stale = (): boolean =>
    new URLSearchParams(location.search).get("undoStale") === "1";
  let revision = 0;
  let undo: { revision: number; snapshot: UiSnapshot } | null = null;
  const preview = (): UiPreviewRewindResult => ({
    changedFileCount,
    planHash: MOCK_PLAN_HASH,
    conflicts: conflict
      ? [{ path: `${DEFAULT_WORKSPACE}/src/button.css`, reason: "modified" }]
      : [],
    unavailable: conflict
      ? [
          {
            path: `${DEFAULT_WORKSPACE}/assets/logo.png`,
            reason: "backup-lost",
          },
        ]
      : [],
  });
  return {
    async previewRewind(): Promise<UiPreviewRewindResult> {
      await options.wait();
      return preview();
    },
    async rewindSession(input): Promise<UiRewindSessionResult> {
      await options.wait();
      const snapshot = options.read();
      const session = snapshot?.sessions.find(
        (entry) => entry.id === input.sessionId,
      );
      const prompt = snapshot?.prompts?.find(
        (entry) => entry.promptId === input.promptId,
      );
      const cut = session?.messages.findIndex(
        (message) => message.id === prompt?.userMessageId,
      );
      if (!snapshot || !session || !prompt || cut === undefined || cut < 0)
        throw rewindError(
          "REWIND_TARGET_INVALID",
          "This message can no longer be edited",
        );
      if (
        input.files !== undefined &&
        (input.planHash !== MOCK_PLAN_HASH ||
          (input.files === "restore" &&
            (preview().conflicts.length > 0 ||
              preview().unavailable.length > 0)))
      )
        throw rewindError(
          "REWIND_FILES_CONFLICT",
          "Files or turns changed. Review the updated preview before retrying.",
        );
      revision += 1;
      const at = new Date().toISOString();
      const runId = `mock_rewind_run_${String(revision)}`;
      const original = session.messages[cut];
      const removed = new Set(
        session.messages.slice(cut).map((message) => message.id),
      );
      const replacement: readonly UiMessage[] =
        input.text === undefined
          ? []
          : [
              {
                id: `${runId}_user`,
                role: "user",
                createdAt: at,
                parts: [
                  ...(input.text === ""
                    ? []
                    : [{ type: "text" as const, text: input.text }]),
                  ...original.parts.filter((part) => part.type === "image"),
                ],
              },
              {
                id: `${runId}_answer`,
                role: "assistant",
                runId,
                createdAt: at,
                status: "completed",
                parts: [
                  { type: "text", text: "(mock) An answer to the edit." },
                ],
              },
            ];
      const joint = input.files !== undefined;
      undo = joint ? { revision, snapshot } : null;
      options.install({
        ...snapshot,
        sessions: snapshot.sessions.map((entry) =>
          entry.id === session.id
            ? {
                ...entry,
                rewindRevision: revision,
                undoRewindRevision: joint ? revision : undefined,
                undoRewindRunId:
                  joint && input.text !== undefined ? runId : undefined,
                messages: [...session.messages.slice(0, cut), ...replacement],
              }
            : entry,
        ),
        prompts: [
          ...(snapshot.prompts ?? []).filter(
            (entry) => !removed.has(entry.userMessageId),
          ),
          ...(input.text === undefined
            ? []
            : [
                {
                  promptId: `prompt_${runId}`,
                  clientRequestId: `request_${runId}`,
                  scopeKey: session.id,
                  sessionId: session.id,
                  userMessageId: `${runId}_user`,
                  text: input.text,
                  status: "succeeded" as const,
                  runId,
                  createdAt: at,
                  acceptedAt: at,
                  updatedAt: at,
                  endedAt: at,
                },
              ]),
        ],
        runs: [
          ...snapshot.runs,
          ...(input.text === undefined
            ? []
            : [
                {
                  id: runId,
                  sessionId: session.id,
                  trigger: "user" as const,
                  status: { kind: "idle" as const },
                  outcome: "succeeded" as const,
                  startedAt: at,
                  endedAt: at,
                  updatedAt: at,
                },
              ]),
        ],
      });
      return {
        sessionId: session.id,
        restoredText: prompt.text,
        ...(joint ? { undoRewindRevision: revision } : {}),
        ...(joint && input.files === "force" && conflict
          ? { files: { skipped: preview().unavailable } }
          : {}),
      };
    },
    async checkUndoRewind(input): Promise<{ available: boolean }> {
      await options.wait();
      return { available: !stale() && undo?.revision === input.revision };
    },
    async undoRewind(input): Promise<{ sessionId: string; revision: number }> {
      await options.wait();
      if (stale())
        throw rewindError(
          "REWIND_UNDO_EXPIRED",
          "Files changed or a backup is unavailable.",
        );
      if (undo?.revision !== input.revision)
        throw rewindError(
          "REWIND_UNDO_EXPIRED",
          "This rewind can no longer be undone.",
        );
      revision += 1;
      const { snapshot } = undo;
      undo = null;
      options.install({
        ...snapshot,
        sessions: snapshot.sessions.map((entry) =>
          entry.id === input.sessionId
            ? {
                ...entry,
                rewindRevision: revision,
                undoRewindRevision: undefined,
                undoRewindRunId: undefined,
              }
            : entry,
        ),
      });
      return { sessionId: input.sessionId, revision };
    },
  };
}

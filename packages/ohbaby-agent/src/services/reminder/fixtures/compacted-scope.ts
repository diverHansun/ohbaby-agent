import type { MessageWithParts } from "../../../core/message/index.js";
import type { ReminderContext } from "../index.js";

export const summary: MessageWithParts = {
  info: {
    id: "summary",
    role: "user",
    sessionId: "s",
    agent: "main",
    time: { created: 1 },
  },
  parts: [
    {
      id: "summary-text",
      messageId: "summary",
      sessionId: "s",
      orderIndex: 0,
      type: "text",
      text: "Previous state",
      metadata: { kind: "context-summary", compactionId: "c1" },
    },
  ],
};
export const anchor: MessageWithParts = {
  info: {
    sessionId: "s",
    agent: "main",
    time: { created: 2 },
    role: "assistant",
    id: "reply",
  },
  parts: [
    {
      id: "reply-text",
      messageId: "reply",
      sessionId: "s",
      orderIndex: 0,
      type: "text",
      text: "Answer",
    },
  ],
};
export const compactedScope: ReminderContext = {
  sessionId: "s",
  sessionOwnerId: "owner",
  sessionScratchDirectory: "/scratch",
  directory: "/project",
  isSubagent: false,
  reminderAnchorId: "reply",
  history: [summary],
  fullHistory: [summary],
  protectedInputs: [],
};

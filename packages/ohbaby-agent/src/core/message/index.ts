import { MessageEvent } from "./events.js";

export { MessageEvent } from "./events.js";
export { createMessageManager } from "./manager.js";
export { createDatabaseMessageStore } from "./database-store.js";
export { createInMemoryMessageStore } from "./store.js";
export { buildRuntimeInputMessage } from "./runtime-input.js";
export {
  escapeReminderValue,
  getMessageOrigin,
  getReminderAnchorId,
  isContextSummaryPart,
  isSkillBodyPart,
  isTranscriptPart,
  transcriptText,
  isModelContextPart,
  isSystemReminderMessage,
  isSystemReminderPart,
  MODEL_CONTEXT_RUNTIME_KIND,
  renderReminderText,
  SYSTEM_REMINDER_KIND,
} from "./origin.js";
export { toModelMessages } from "./converter.js";
export {
  createTokenUsageMetadata,
  readTokenUsageMetadata,
} from "./token-usage-metadata.js";
export type { MessageOrigin } from "./origin.js";
export type {
  RuntimeInputOrigin,
  MessagePageOptions,
  MessagePage,
  SaveReasoningPartInput,
  MessageCommitCoordinator,
  MessageCommittedChange,
  AssistantMessage,
  CreateMessageInput,
  CreatePartInput,
  Message as CoreMessage,
  MessageError,
  MessageIdGenerator,
  MessageManager,
  MessageRole,
  MessageStore,
  MessageTime,
  MessageWithParts,
  Part,
  PartBase,
  PartMetadata,
  PartTime,
  ReasoningPart,
  SystemMessage,
  TextPart,
  SessionMediaRef,
  ToolPart,
  ToolState,
  UpdateMessagePatch,
  UpdatePartPatch,
  UpdatePartCondition,
  UserMessage,
} from "./types.js";

export const Message: { readonly Event: typeof MessageEvent } = {
  Event: MessageEvent,
};

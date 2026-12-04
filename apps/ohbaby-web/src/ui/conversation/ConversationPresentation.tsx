import { createContext } from "react";
import type { ReactNode } from "react";
import type {
  UiMessage,
  UiSubagentExecution,
  UiToolCall,
  UiToolResult,
} from "ohbaby-sdk";

/** Optional presentation shared by the normal and read-only transcripts. */
export const ConversationPresentation = createContext<{
  readonly executions?: readonly UiSubagentExecution[];
  readonly fromParent?: boolean;
  readonly tools?: Map<string, boolean>;
  /**
   * Reads a sent image of this conversation's session as a Blob; `undefined`
   * when the daemon has none. Absent, image parts show without a picture.
   */
  readonly loadPromptImage?: (
    messageId: string,
    imageId: string,
    signal: AbortSignal,
  ) => Promise<Blob | undefined>;
  readonly renderTool?: (
    message: UiMessage,
    call: UiToolCall,
    result: UiToolResult | undefined,
  ) => ReactNode;
}>({});

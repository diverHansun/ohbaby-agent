import { createContext, useMemo } from "react";
import type { ReactNode } from "react";
import type {
  UiBackendClient,
  UiMessage,
  UiSessionScope,
  UiSubagentExecution,
  UiToolCall,
  UiToolResult,
} from "ohbaby-sdk";

type PromptImageLoader = (
  messageId: string,
  imageId: string,
  signal: AbortSignal,
) => Promise<Blob | undefined>;

/** The web client also accepts an abort signal. */
type PromptImageReader = (
  ...args: [
    ...Parameters<NonNullable<UiBackendClient["readPromptImage"]>>,
    { readonly signal?: AbortSignal }?,
  ]
) => ReturnType<NonNullable<UiBackendClient["readPromptImage"]>>;

/** Each new session binding gives failed image loads a fresh reader to retry. */
export function usePromptImageLoader(
  client: UiBackendClient,
  sessionId: string | null,
  scope: UiSessionScope | null,
): PromptImageLoader | undefined {
  return useMemo(() => {
    if (scope?.sessionId !== sessionId || !client.readPromptImage)
      return undefined;
    const read: PromptImageReader = client.readPromptImage.bind(client);
    return async (messageId, imageId, signal) => {
      const image = await read(scope.sessionId, messageId, imageId, { signal });
      return image === undefined
        ? undefined
        : new Blob([image.bytes as BlobPart], { type: image.mimeType });
    };
  }, [client, sessionId, scope]);
}

/** Optional presentation shared by the normal and read-only transcripts. */
export const ConversationPresentation = createContext<{
  readonly executions?: readonly UiSubagentExecution[];
  readonly fromParent?: boolean;
  readonly tools?: Map<string, boolean>;
  /**
   * Reads a sent image of this conversation's session as a Blob; `undefined`
   * when the daemon has none. Absent, image parts show without a picture.
   */
  readonly loadPromptImage?: PromptImageLoader;
  readonly renderTool?: (
    message: UiMessage,
    call: UiToolCall,
    result: UiToolResult | undefined,
  ) => ReactNode;
}>({});

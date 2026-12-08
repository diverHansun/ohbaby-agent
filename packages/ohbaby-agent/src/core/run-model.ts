import type {
  InterfaceProviderKind,
  LLMClientInstance,
  MediaCapabilities,
  ModelOrigin,
} from "ohbaby-llm";
import type { ContextLLMClient, TokenCounter } from "./context/types.js";

/** Immutable model dependencies captured for one execution. */
export interface ContextModel {
  readonly entryId: string;
  readonly mediaCapabilities?: MediaCapabilities;
  readonly mediaProtocol?: InterfaceProviderKind;
  readonly tokenCounter: TokenCounter;
  readonly summaryClient: ContextLLMClient;
  readonly summaryOutputLimit?: {
    readonly model: string;
    readonly maxTokens: number;
  };
}

export interface RunModel extends ContextModel {
  readonly client: LLMClientInstance;
  readonly modelOrigin: ModelOrigin;
}

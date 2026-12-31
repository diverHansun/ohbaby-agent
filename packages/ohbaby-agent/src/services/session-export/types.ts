import type {
  Message,
  MessageManager,
  SessionMediaRef,
} from "../../core/message/types.js";
import type { SessionManager } from "../session/types.js";

export type ExportFormat = "html" | "jsonl";

export interface ExportInput {
  readonly sessionId: string;
  readonly format: ExportFormat;
}

export interface ExportResult {
  readonly filename: string;
  readonly mimeType: string;
  readonly content: string;
  readonly messageCount: number;
}

export interface ExportDependencies {
  readonly sessionManager: Pick<SessionManager, "get">;
  readonly messageManager: Pick<MessageManager, "listBySession">;
  readonly appVersion: string;
  /** False for queued input that no model request has used. Same rule as the UI. */
  readonly isPositioned?: (message: Message) => boolean;
  /** Reads a stored image for the HTML page. Rejects when it is unavailable. */
  readonly readImage?: (ref: SessionMediaRef) => Promise<Uint8Array>;
  /** Reads a local image an answer shows by path. Rejects when it may not. */
  readonly readLinkedImage?: (
    href: string,
  ) => Promise<{ readonly mimeType: string; readonly bytes: Uint8Array }>;
  readonly now?: () => Date;
}

export interface ExportUsage {
  readonly input: number;
  readonly output: number;
  readonly reasoning?: number;
  readonly total: number;
  /** Present only when a provider reported it. Already included in `input`. */
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

/** A stored image, audio or video file. Its bytes and path are not exported. */
export interface ExportMedia {
  readonly name?: string;
  readonly mimeType: string;
  readonly byteLength: number;
}

export type ExportPart = (
  | {
      readonly type: "text";
      readonly text: string;
      /** Written by ohbaby when a reply was cut short, not by the model. */
      readonly notice?: "interruption";
      readonly media?: readonly ExportMedia[];
    }
  | {
      readonly type: "reasoning";
      readonly text: string;
      readonly endReason?: "normal" | "interrupted" | "failed";
    }
  | {
      readonly type: "tool";
      readonly tool: string;
      readonly callId: string;
      readonly status:
        | "pending"
        | "running"
        | "completed"
        | "error"
        | "aborted";
      readonly input: Record<string, unknown>;
      readonly output?: string;
      readonly error?: string;
      /** What `write` changed in an existing file. */
      readonly diff?: string;
      readonly media?: readonly ExportMedia[];
    }
) & { readonly compacted?: true };

export interface ExportMessage {
  readonly type: "message";
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly kind?: "compaction-summary" | "abort" | "error" | "info";
  readonly runtimeInput?:
    | "background-task-result"
    | "subagent-result"
    | "subagent-status"
    | "subagent-message";
  readonly time: { readonly created: string; readonly completed?: string };
  readonly model?: { readonly providerId?: string; readonly modelId?: string };
  readonly status?: "running" | "completed" | "error" | "aborted";
  readonly finish?: string;
  readonly error?: {
    readonly name: string;
    readonly message?: string;
    /** An automatic retry was scheduled after this failure. */
    readonly retried?: true;
  };
  readonly usage?: ExportUsage;
  /** Absent when no request succeeded or the reply is still running. */
  readonly usageComplete?: boolean;
  readonly parts: readonly ExportPart[];
}

export interface ExportHeader {
  readonly type: "session";
  readonly format: "ohbaby.session-export";
  readonly version: 1;
  readonly exportedAt: string;
  readonly app: { readonly name: "ohbaby-agent"; readonly version: string };
  readonly session: {
    readonly id: string;
    readonly title: string;
    readonly projectRoot: string;
    readonly agent: string;
    readonly status: "active" | "archived";
    readonly createdAt: string;
    readonly updatedAt: string;
  };
  readonly stats: {
    readonly messageCount: number;
    readonly models: readonly string[];
    readonly tokens?: ExportUsage & {
      /** Input of the requests that reported cache reads. */
      readonly cacheReportedInput?: number;
    };
    readonly usageCoverage: {
      readonly known: number;
      readonly unknown: number;
    };
  };
}

export interface ExportDocument {
  readonly header: ExportHeader;
  readonly messages: readonly ExportMessage[];
}

/** The document plus facts the page needs but no exported file may contain. */
export interface CollectedExport {
  readonly document: ExportDocument;
  readonly mediaRefs: ReadonlyMap<ExportMedia, SessionMediaRef>;
  /** Run of each message, by message ID. */
  readonly runIds: ReadonlyMap<string, string>;
}

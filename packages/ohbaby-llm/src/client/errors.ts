import { ProviderStreamFailureError } from "../providers/stream-errors.js";
import { APIUserAbortError as AnthropicUserAbortError } from "@anthropic-ai/sdk/error";
import { APIUserAbortError as OpenAIUserAbortError } from "openai";

/**
 * Whether the error is a user-initiated abort from any supported provider SDK.
 *
 * Each SDK throws its own `APIUserAbortError` class, so a single `instanceof`
 * check against one of them misses aborts from the others.
 */
export function isAbortError(error: unknown): boolean {
  return (
    error instanceof OpenAIUserAbortError ||
    error instanceof AnthropicUserAbortError
  );
}

/** Marks a terminal failure caught at the provider boundary without exposing its payload. */
export class ProviderRequestError extends Error {
  constructor(override readonly cause: unknown) {
    super("The response could not be completed. Please try again.");
    this.name = "ProviderRequestError";
  }
}

/**
 * The model produced tool call arguments that are not valid JSON.
 *
 * This is a model output defect, not a transport failure: retrying the same
 * request or resuming the stream cannot fix it, so it must not be classified
 * as a provider interruption.
 */
export class ToolCallParseError extends Error {
  constructor(
    readonly toolName: string,
    override readonly cause: unknown,
  ) {
    super(
      `Model produced malformed tool call arguments for "${toolName}": ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = "ToolCallParseError";
  }
}

function errorStringField(error: unknown, key: string): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

const INPUT_TOKEN_LIMIT_PATTERN =
  /(?:\b(?:context|input|prompt)\b[^\n]{0,80}\btoken limit\b|\btoken limit\b[^\n]{0,80}\b(?:context|input|prompt)\b)/u;

export function isContextOverflowError(error: unknown): boolean {
  if (error instanceof ProviderStreamFailureError) error = error.error;
  const candidates = [
    errorStringField(error, "code"),
    errorStringField(error, "type"),
    errorStringField(error, "message"),
    error instanceof Error ? error.message : undefined,
  ]
    .filter((value): value is string => value !== undefined)
    .map((value) => value.toLowerCase());

  return candidates.some(
    (value) =>
      value.includes("context_length_exceeded") ||
      /\b(?:prompt|input) is too long\b/u.test(value) ||
      value.includes("context length") ||
      value.includes("context window") ||
      value.includes("maximum context") ||
      value.includes("too many tokens") ||
      INPUT_TOKEN_LIMIT_PATTERN.test(value),
  );
}

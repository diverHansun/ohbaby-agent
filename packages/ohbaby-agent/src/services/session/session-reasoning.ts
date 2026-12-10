import type { ReasoningConfig } from "ohbaby-llm";

/** The model owns the switch. A chat session may only override its effort. */
export function normalizeSessionReasoning(
  reasoning: ReasoningConfig | null | undefined,
): { readonly effort: string } | undefined {
  return reasoning?.effort === undefined
    ? undefined
    : { effort: reasoning.effort };
}

import type { UiToolCall, UiToolResult } from "ohbaby-sdk";
import { t } from "../../i18n/index.js";

/** What a tool does, in the reader's terms; the rest count as other. */
export type ToolKind =
  | "read"
  | "search"
  | "webSearch"
  | "webFetch"
  | "edit"
  | "command"
  | "other";

const KINDS: Readonly<Partial<Record<string, ToolKind>>> = {
  bash: "command",
  edit: "edit",
  glob: "search",
  grep: "search",
  list: "read",
  read: "read",
  web_fetch: "webFetch",
  web_search: "webSearch",
  write: "edit",
};

export function toolKind(name: string): ToolKind {
  return KINDS[name] ?? "other";
}

/** What a call did, or is doing. Tools the app does not know keep their name. */
export function toolLabel(name: string, doing: boolean): string {
  const kind = toolKind(name);
  if (kind !== "other")
    return t(`conversation.tool.${kind}.${doing ? "doing" : "done"}`);
  const shown = name.trim() === "" ? t("conversation.unnamed") : name;
  return doing ? t("conversation.tool.other.doing", { name: shown }) : shown;
}

/** A call that hands work to a subagent, read from the call itself. */
export function isDelegation(call: UiToolCall): boolean {
  return (
    call.name === "subagent_run" ||
    (call.name === "agent" &&
      (call.input.action === "spawn" || call.input.action === "send"))
  );
}

/** Whether a call is over, by its result or by its own record. */
export function toolEnded(
  call: UiToolCall | undefined,
  result: UiToolResult | undefined,
): boolean {
  const execution = result?.execution ?? call?.execution;
  return (
    result !== undefined ||
    call?.status === "completed" ||
    call?.status === "failed" ||
    execution?.endedAt !== undefined ||
    execution?.phase === "ended"
  );
}

/** The one input worth showing beside a call. */
export function toolSummary(input: Record<string, unknown>): string {
  for (const key of [
    "command",
    "file_path",
    "pattern",
    "path",
    "query",
    "url",
    "prompt",
  ]) {
    const value = input[key];
    if (typeof value === "string" && value.trim() !== "") {
      return truncate(value.replaceAll(/\s+/g, " ").trim(), 120);
    }
  }
  for (const [key, value] of Object.entries(input)) {
    const rendered = typeof value === "string" ? value : JSON.stringify(value);
    return truncate(`${key}: ${rendered}`, 120);
  }
  return "";
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

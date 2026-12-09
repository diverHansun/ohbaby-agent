import type { ToolCategory, ToolSchedulerConfig } from "./types.js";

export const DEFAULT_TOOL_SCHEDULER_CONFIG: ToolSchedulerConfig = {
  concurrency: {
    maxReadConcurrency: 10,
  },
  timeout: {
    defaultTimeout: 120_000,
    byTool: { grep: 30_000 },
  },
};

export const BUILTIN_TOOL_CATEGORIES: Record<string, ToolCategory> = {
  read: "readonly",
  view_image: "readonly",
  glob: "readonly",
  grep: "readonly",
  list: "readonly",
  todo_read: "readonly",
  write: "write",
  edit: "write",
  todo_write: "write",
  bash: "dangerous",
  web_fetch: "network",
  web_search: "network",
  skill: "skill",
  agent: "subagent",
};

export const HOST_FILE_OP_KEY = "__hostFileOp";
export const FILE_PATH_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "write",
  "edit",
]);

export const SUBAGENT_DISABLED_TOOLS = new Set(["agent", "history"]);

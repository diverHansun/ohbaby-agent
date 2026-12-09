import { FileVersions } from "./utils/file-versions.js";
import type { Tool } from "../core/tool-scheduler/index.js";
import {
  createBashTool,
  type BashShell,
  type BashToolOptions,
} from "./bash.js";
import { createEditTool } from "./edit.js";
import { createGlobTool } from "./glob.js";
import { createGrepTool } from "./grep.js";
import { createHistoryTool } from "./history.js";
import { createListTool } from "./list.js";
import { createViewImageTool } from "./view-image.js";
import { createReadTool } from "./read.js";
import { createWriteTool } from "./write.js";
import {
  createTodoTools,
  InMemoryTodoStore,
  type TodoStore,
  type TodoToolOptions,
} from "./todo.js";
import { createSubagentTools, type SubagentToolHost } from "./subagent.js";
import { createWebTools, type WebToolsOptions } from "./web.js";
import { createGoalTools, type GoalToolBackend } from "../goals/tools.js";
import { ShellJobRegistry } from "../shell-jobs/registry.js";
import { createTaskTool } from "./task.js";
import { Shell } from "../shell/index.js";

export interface BuiltinToolsOptions extends Pick<
  BashToolOptions,
  "autoBackground" | "defaultForegroundWaitMs" | "shell" | "spawn"
> {
  readonly fileVersions?: FileVersions;
  readonly history?: boolean;
  readonly searchProvider?: WebToolsOptions;
  readonly todoStore?: TodoStore;
  readonly todoToolOptions?: TodoToolOptions;
  readonly subagentHost?: SubagentToolHost;
  readonly goalBackend?: GoalToolBackend;
  readonly shellJobRegistry?: ShellJobRegistry;
}

export function createBuiltinTools(options: BuiltinToolsOptions = {}): Tool[] {
  const versions = options.fileVersions ?? new FileVersions();
  const todoStore = options.todoStore ?? new InMemoryTodoStore();
  const shellJobRegistry =
    options.shellJobRegistry ??
    new ShellJobRegistry({
      terminationManagesObservation: !options.shell || options.shell === Shell,
      killTree: (child): ReturnType<BashShell["killTree"]> =>
        (options.shell ?? Shell).killTree(child),
    });
  // Shared permission for tool-results/. Only read itself admits a file read fact.
  const readOptions = { toolResultsReadOnly: true };
  const tools = [
    createReadTool(versions, readOptions),
    createViewImageTool(readOptions),
    createListTool(readOptions),
    createGlobTool(readOptions),
    createGrepTool(readOptions),
    createWriteTool(versions),
    createEditTool(versions),
    ...createTodoTools(todoStore, options.todoToolOptions),
    ...createWebTools(options.searchProvider),
    createBashTool({
      fileVersions: versions,
      autoBackground: options.autoBackground,
      defaultForegroundWaitMs: options.defaultForegroundWaitMs,
      registry: shellJobRegistry,
      shell: options.shell,
      spawn: options.spawn,
    }),
    createTaskTool(shellJobRegistry),
  ];
  if (options.subagentHost) {
    tools.push(...createSubagentTools(options.subagentHost));
  }
  if (options.goalBackend) {
    tools.push(...createGoalTools(options.goalBackend));
  }
  if (options.history) tools.push(createHistoryTool());
  return tools;
}

export const BUILTIN_TOOLS: readonly Tool[] = createBuiltinTools();

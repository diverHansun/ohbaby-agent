import { createHostLocalEnvironment } from "../../adapters/ui-runtime/host-local-environment.js";
import { createBus } from "../../bus/index.js";
import { createToolScheduler } from "../../core/tool-scheduler/scheduler.js";
import type {
  ToolCallRequest,
  ToolSchedulerOptions,
} from "../../core/tool-scheduler/types.js";
import { createPermissionManager } from "../../permission/index.js";
import { ShellJobRegistry } from "../../shell-jobs/registry.js";
import { InMemoryShellJobStore } from "../../shell-jobs/store.js";
import { createTaskTool } from "../../tools/task.js";
import { createBashTool } from "../../tools/bash.js";
import { createEditTool } from "../../tools/edit.js";
import { createGlobTool } from "../../tools/glob.js";
import { createGrepTool } from "../../tools/grep.js";
import { createListTool } from "../../tools/list.js";
import { createReadTool } from "../../tools/read.js";
import { createViewImageTool } from "../../tools/view-image.js";
import { createWriteTool } from "../../tools/write.js";
import { FileVersions } from "../../tools/utils/file-versions.js";
import type { ExecutionTargets } from "../types.js";

/** Shared by the pipe suite and SSH deployment acceptance. No transport fallback. */
export function createToolHost(
  hostDirectory: string,
  targets: ExecutionTargets,
  options: Partial<ToolSchedulerOptions> = {},
) {
  const bus = options.bus ?? createBus();
  const manager = createPermissionManager({
    bus,
    state: options.permissionState,
  });
  const scheduler = createToolScheduler({
    bus,
    permission: {
      state: manager.state,
      ask: (input) =>
        manager.ask({
          ...input,
          category:
            input.category === "subagent-control" ? "subagent" : input.category,
          source: { rootSessionId: input.sessionId, ancestorSessionIds: [] },
        }),
    },
    ...options,
  });
  const store = new InMemoryShellJobStore();
  const registry = new ShellJobRegistry({
    store,
    terminationManagesObservation: true,
  });
  const versions = new FileVersions();
  for (const tool of [
    createReadTool(versions),
    createEditTool(versions),
    createWriteTool(versions),
    createListTool(),
    createGlobTool(),
    createGrepTool(),
    createViewImageTool(),
    createBashTool({ fileVersions: versions, registry }),
    createTaskTool(registry),
  ])
    scheduler.register(tool);
  const environment = { ...createHostLocalEnvironment(hostDirectory), targets };
  function request(
    callId: string,
    toolName: string,
    params: Record<string, unknown>,
    sessionId = "host",
  ): ToolCallRequest {
    return {
      callId,
      toolName,
      params,
      sessionId,
      environment,
      messageId: "message",
      runId: "run",
    };
  }
  return {
    scheduler,
    store,
    registry,
    manager,
    request,
    execute: (...args: Parameters<typeof request>) =>
      scheduler.execute(request(...args)),
  };
}

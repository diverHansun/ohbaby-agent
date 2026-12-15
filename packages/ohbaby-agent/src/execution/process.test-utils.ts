import type {
  ChildProcess,
  SpawnOptionsWithoutStdio,
} from "node:child_process";
import type { Tool } from "../core/tool-scheduler/types.js";
import {
  ShellJobRegistry,
  type ShellJobRegistryOptions,
  type ShellJobSnapshot,
  type ShellJobStartInput,
} from "../shell-jobs/registry.js";
import { createBashTool, type BashToolOptions } from "../tools/bash.js";
import {
  createBuiltinTools,
  type BuiltinToolsOptions,
} from "../tools/builtin.js";
import { localProcessHandle, localSpawnOptions } from "./local-process.js";
import type { ProcessHandle, ProcessTreeState, StopResult } from "./types.js";
export type { ShellJobSnapshot };

export type SpawnCommand = (
  file: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcess;

// A test may signal without returning proof that the tree stopped.
// eslint-disable-next-line @typescript-eslint/no-invalid-void-type
type TestStop = StopResult | void;

export interface TestRegistryOptions extends ShellJobRegistryOptions {
  killTree: (child: ChildProcess) => TestStop | Promise<TestStop>;
  probeTree?: (child: ChildProcess) => ProcessTreeState;
}

// EventEmitter fixtures exercise the real local event adapter, with test-owned
// stop and probe functions so fake pids never receive signals.
function fixtureHandle(
  child: ChildProcess,
  options: Partial<TestRegistryOptions>,
): ProcessHandle {
  const handle = localProcessHandle(child);
  const probeTree = (): ProcessTreeState =>
    options.probeTree?.(child) ?? handle.probeTree();
  const identity = options.readProcessIdentity;
  const local = handle.local;
  return {
    ...handle,
    local:
      local && identity
        ? { ...local, readIdentity: () => identity(local.pid) }
        : local,
    probeTree,
    async stop(): Promise<StopResult> {
      const result = await options.killTree?.(child);
      if (result) return result;
      if (probeTree() === "stopped") return { status: "confirmed" };
      // A signal-only mock leaves confirmation to a later event or the timeout.
      return new Promise<StopResult>(() => undefined);
    },
  };
}

export class TestShellJobRegistry extends ShellJobRegistry {
  constructor(readonly fixture: TestRegistryOptions) {
    super(fixture);
  }

  override start(
    input:
      | ShellJobStartInput
      | (Omit<ShellJobStartInput, "spawn"> & { child(): ChildProcess }),
  ): Promise<ShellJobSnapshot> {
    if ("spawn" in input) return super.start(input);
    return super.start({
      ...input,
      spawn: () => fixtureHandle(input.child(), this.fixture),
    });
  }
}

interface BashFixtureOptions extends BashToolOptions {
  shell?: { acceptable(): string; killTree: TestRegistryOptions["killTree"] };
  spawn?: SpawnCommand;
}

function injectProcess(tool: Tool, options: BashFixtureOptions): Tool {
  const { spawn, registry, shell } = options;
  if (!spawn) return tool;
  const execute = tool.execute.bind(tool);
  tool.execute = (params, context): ReturnType<Tool["execute"]> => {
    const { environment } = context;
    if (!environment) throw new Error("Missing test environment");
    return execute(params, {
      ...context,
      environment: {
        ...environment,
        process: {
          spawn(input): ProcessHandle {
            const child = spawn(
              input.file,
              input.args,
              localSpawnOptions(input),
            );
            return fixtureHandle(
              child,
              registry instanceof TestShellJobRegistry
                ? registry.fixture
                : { killTree: shell?.killTree },
            );
          },
        },
      },
    });
  };
  return tool;
}

export function createBashFixture(options: BashFixtureOptions = {}): Tool {
  return injectProcess(createBashTool(options), options);
}

export function createBuiltinFixture(
  options: BuiltinToolsOptions & BashFixtureOptions = {},
): Tool[] {
  const tools = createBuiltinTools(options);
  for (const tool of tools)
    if (tool.name === "bash") injectProcess(tool, options);
  return tools;
}

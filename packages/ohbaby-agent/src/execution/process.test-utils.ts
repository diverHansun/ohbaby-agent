import { createBus } from "../bus/index.js";
import { trustedToolAdmission } from "../core/tool-scheduler/tool-admission.js";
import { createPermissionState } from "../permission/state.js";
import { admit, decideTool } from "../permission/evaluator.js";
import { authorizeShell } from "../permission/shell.js";
import {
  ChildProcess,
  type SpawnOptionsWithoutStdio,
} from "node:child_process";
import type {
  Tool,
  ToolExecutionResult,
} from "../core/tool-scheduler/types.js";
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

// A synthetic child has no OS process group. Tests with descendants provide
// their own probe. Register before the adapter forwards synchronous events.
function syntheticProbe(child: ChildProcess): () => ProcessTreeState {
  let state: ProcessTreeState = "running";
  const stopped = (): void => {
    state = "stopped";
  };
  child.once("exit", stopped);
  child.once("close", stopped);
  return () => state;
}

function fixtureHandle(
  child: ChildProcess,
  options: Partial<TestRegistryOptions>,
): ProcessHandle {
  const probe =
    options.probeTree ??
    (child instanceof ChildProcess ? undefined : syntheticProbe(child));
  const handle = localProcessHandle(child);
  const probeTree = (): ProcessTreeState =>
    probe?.(child) ?? handle.probeTree();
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
  shell?: { acceptable(): string; killTree?: TestRegistryOptions["killTree"] };
  spawn?: SpawnCommand;
}

function injectProcess(tool: Tool, options: BashFixtureOptions): Tool {
  const { spawn, registry, shell } = options;
  const execute = tool.execute.bind(tool);
  tool.execute = async (params, context): Promise<ToolExecutionResult> => {
    const { environment } = context;
    if (!environment) return execute(params, context);
    // Standalone process tests supply their own trusted Full access session.
    // A scheduled call must always consume its original one-shot decision.
    if (!("shellExecution" in context)) {
      const prepare = trustedToolAdmission(tool)?.prepareShell;
      if (!prepare) throw new Error("Missing Bash fixture preparation");
      const { shellAnalysis, shellExecution } = await prepare(params, context);
      const state = createPermissionState({
        bus: createBus(),
        initialLevel: "full-access",
      });
      const policy = decideTool(state, admit(state, context.sessionId), {
        ...context,
        toolName: "bash",
        params,
        shellAnalysis,
        facts: shellExecution.facts,
      });
      if (policy.decision.type !== "allow")
        throw new Error("Test command not approved");
      context = {
        ...context,
        shellExecution: authorizeShell(
          shellExecution,
          context,
          context.signal,
          policy,
          environment,
        ),
      };
    }
    if (!spawn) return execute(params, context);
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

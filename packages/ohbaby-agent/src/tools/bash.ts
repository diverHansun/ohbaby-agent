import { verifyWorkdir } from "../execution/workdir.js";
import { resolveToolPath } from "../utils/path-canonicalize.js";
import { consumeShell, preflightShellCommand } from "../permission/shell.js";
import {
  currentRoots,
  assertSupportedTargets,
  inspectBoundary,
  recheckBoundary,
  type BoundaryReview,
} from "../sandbox/facts.js";
import type { FileVersions } from "./utils/file-versions.js";
import { simpleReadPath, observeShellFile } from "./utils/bash-read.js";
import { sliceHeadSafe } from "../utils/truncate.js";
import { isShellTrustedRootKind } from "../sandbox/trusted-roots.js";
import { mergeChildProxyEnvironment } from "../utils/network-proxy/child-environment.js";
import { prepareToolOutputDirectory } from "../services/session-storage.js";
import {
  AdmissionChangedError,
  withToolAdmission,
} from "../core/tool-scheduler/tool-admission.js";
import {
  DEFAULT_AUTO_BACKGROUND,
  DEFAULT_FOREGROUND_WAIT_MS,
  MAX_FOREGROUND_WAIT_MS,
} from "../config/tools/shell/index.js";
import type {
  Tool,
  ToolExecutionResult,
  ToolExecutionContext,
} from "../core/tool-scheduler/index.js";
import { detectShellKind, shellArgs, Shell } from "../shell/index.js";
import { analyzeShellCommand } from "../shell/analysis/index.js";
import { localCommandContext, localExecution } from "../execution/local.js";
import type { BashPreparation } from "../shell/execution.js";
import { preflightSandboxShellAnalysis } from "../sandbox/preflight.js";
import { resolveCommandContext } from "./utils/context.js";
import {
  ShellJobRegistry,
  type ShellJobSnapshot,
} from "../shell-jobs/registry.js";
import {
  getNumberParam,
  getStringParam,
  ToolParameterError,
} from "./utils/params.js";

const DEFAULT_FOREGROUND_TIMEOUT_MS = 120_000;
const MAX_FOREGROUND_TIMEOUT_MS = 600_000;
const MAX_BACKGROUND_TIMEOUT_MS = 86_400_000;

export interface BashShell {
  acceptable(): string;
}

export interface BashToolOptions {
  readonly fileVersions?: FileVersions;
  readonly autoBackground?: boolean;
  readonly defaultForegroundWaitMs?: number;
  readonly preflight?: typeof preflightShellCommand;
  readonly shell?: BashShell;
  readonly registry?: ShellJobRegistry;
}

function stateEnvironment(input: {
  readonly local: boolean;
  readonly callId: string;
  readonly cwd: string;
  readonly env?: Record<string, string>;
  readonly messageId: string;
  readonly sessionId: string;
  readonly shellPath: string;
}): NodeJS.ProcessEnv {
  return {
    ...(input.local
      ? mergeChildProxyEnvironment(
          {
            ...process.env,
            GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT ?? "0",
            NO_COLOR: "1",
            SHELL: input.shellPath,
            TERM: "dumb",
          },
          input.env,
        )
      : input.env),
    OHBABY_CALL_ID: input.callId,
    OHBABY_MESSAGE_ID: input.messageId,
    OHBABY_SESSION_ID: input.sessionId,
    OHBABY_WORKDIR: input.cwd,
  };
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new Error("Command was cancelled.");
  }
}

export function createBashTool(options: BashToolOptions = {}): Tool {
  const autoBackgroundEnabled =
    options.autoBackground ?? DEFAULT_AUTO_BACKGROUND;
  const defaultWaitMs =
    options.defaultForegroundWaitMs ?? DEFAULT_FOREGROUND_WAIT_MS;

  const shell = options.shell ?? Shell;
  const registry =
    options.registry ??
    new ShellJobRegistry({ terminationManagesObservation: true });

  function commandContextFor(
    context: ToolExecutionContext,
    preparedCwd?: string,
  ): ReturnType<typeof resolveCommandContext> {
    if (!context.environment && context.owner)
      throw new Error(
        "Bash requires a tool execution environment for a managed run.",
      );
    if (!context.environment && !("resolveCommandContext" in context))
      return localCommandContext(preparedCwd);
    const base = resolveCommandContext(context);
    return preparedCwd === undefined ? base : { ...base, cwd: preparedCwd };
  }
  async function prepareShell(
    params: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<BashPreparation> {
    throwIfCancelled(context.signal);
    const target:
      | {
          fs?: Partial<import("../execution/types.js").WorkspaceFiles>;
          process?: Partial<import("../execution/types.js").WorkspaceProcess>;
        }
      | undefined = context.environment;
    if (
      target &&
      (!target.fs?.id || !target.fs.paths || !target.process?.spawn)
    )
      throw new Error("Missing target command capabilities");
    const command = getStringParam(params, "command");
    const base = commandContextFor(context);
    const baseCwd = base.cwd;
    const files = (context.environment ?? localExecution).fs;
    const requestedCwd =
      params.cwd === undefined
        ? undefined
        : resolveToolPath(baseCwd, getStringParam(params, "cwd"), files.paths);
    const commandContext = structuredClone(
      requestedCwd === undefined
        ? base
        : commandContextFor(context, await verifyWorkdir(requestedCwd, files)),
    );
    const shellPath = shell.acceptable();
    const shellAnalysis = await analyzeShellCommand(
      command,
      detectShellKind(shellPath),
      commandContext.cwd,
      context.environment?.fs.paths,
    );
    const environment = context.environment;
    const refresh = (): ReturnType<typeof preflightSandboxShellAnalysis> => {
      const roots = environment ? currentRoots(environment) : undefined;
      return preflightSandboxShellAnalysis({
        readGit: (environment ?? localExecution).process.readGit,
        env: commandContext.env,
        files: environment?.fs,
        shellAnalysis,
        workdir: commandContext.cwd,
        sessionRoots: roots,
        explicitRoots: !!environment?.workspaces || requestedCwd !== undefined,
        trustedRoots: roots
          ?.filter((r) => isShellTrustedRootKind(r.kind))
          .map((r) => r.path),
      });
    };
    const assertBinding = (): void => {
      throwIfCancelled(context.signal);
      const current = commandContextFor(context);
      if (
        current.cwd !== baseCwd ||
        JSON.stringify(current.commandPrefix) !==
          JSON.stringify(commandContext.commandPrefix) ||
        JSON.stringify(current.env) !== JSON.stringify(commandContext.env)
      )
        throw new Error("Shell command binding changed");
    };
    async function verifyCwd(): Promise<void> {
      if (
        requestedCwd !== undefined &&
        (await verifyWorkdir(requestedCwd, files)) !== commandContext.cwd
      )
        throw new Error("Bash cwd changed before launch");
    }
    async function refreshPreparation(): Promise<BashPreparation> {
      assertBinding();
      const check = {
        files: context.environment?.fs,
        command,
        cwd: commandContext.cwd,
        shellAnalysis,
      };
      const shellPreflight = await preflightShellCommand(check);
      await options.preflight?.(check);
      const sandboxPreflight = await refresh();
      const facts = environment
        ? await inspectBoundary(environment, [], sandboxPreflight)
        : undefined;
      if (facts) assertSupportedTargets(facts);
      const review =
        environment && facts
          ? async (): Promise<BoundaryReview> => {
              assertBinding();
              await preflightShellCommand(check);
              const checked = await recheckBoundary(
                environment,
                facts,
                await refresh(),
              );
              await verifyCwd();
              assertSupportedTargets(checked.current);
              return checked;
            }
          : undefined;
      throwIfCancelled(context.signal);
      return {
        refreshPreparation,
        shellAnalysis,
        shellPreflight,
        sandboxPreflight,
        shellExecution: {
          review,
          facts,
          readPath: simpleReadPath(command, shellAnalysis),
          command,
          shell: shellPath,
          args: shellArgs(shellPath, command),
          cwd: commandContext.cwd,
          commandPrefix: [...(commandContext.commandPrefix ?? [])],
          metadata: {
            cdTargets: shellPreflight.cdTargets,
            resolvedPaths: shellPreflight.resolvedPaths,
            paths: shellAnalysis.commands.flatMap((item) => item.pathArgs),
            roots: shellAnalysis.commands.map((item) => item.root),
          },
        },
      };
    }
    return refreshPreparation();
  }
  let interpreterDescription: string;
  let dialectNote = "";
  try {
    const interpreter = shell.acceptable();
    interpreterDescription = `${interpreter} (${process.platform})`;
    // The tool keeps its bash name; say plainly when commands run in PowerShell.
    if (detectShellKind(interpreter) === "powershell")
      dialectNote =
        "The interpreter is PowerShell, not bash: route PowerShell equivalents (Get-Content -> read, Get-ChildItem -> list/glob, Select-String -> grep, Set-Content/Out-File -> write/edit) and write PowerShell syntax ($null, no grep/head). Use run_in_background, not Start-Process (outside ohbaby's cleanup).";
  } catch (error) {
    interpreterDescription = `unavailable (${error instanceof Error ? error.message : String(error)})`;
  }

  const routingDescription = [
    "Use bash for builds, tests, git, package managers, scripts, output pipelines (| grep, | tail, wc -l, sort | uniq -c, du), binary/non-UTF-8 files, or when dedicated tools cannot do the job or the user asks for shell.",
    "For file operations, read offers line numbers and pagination; shell reads can also provide editing context. Other dedicated tools: list (ls), glob (find, ls -R), grep (grep, rg), write/edit (echo >, cat <<EOF, sed -i).",
    "When the main process exits, the tool stops remaining managed child processes. Verify that a service responds before reporting it as available.",
    "Run independent lookups as parallel dedicated-tool calls; use && only for dependent commands.",
  ].join("\n");

  function describe(canManageBackground: boolean): string {
    const interpreterIntro = `Run a shell command using ${interpreterDescription} in the execution workspace.`;
    const executionNote = `${dialectNote ? `${dialectNote} ` : ""}Commands execute unchanged with no interpreter fallback after preparation. On Windows, select Git Bash only with a usable native full SHELL path. WSL launchers are unsupported.`;
    const commandDescription = `${interpreterIntro}\n${routingDescription}\n${executionNote}`;
    const foregroundTimeout = `For pure foreground execution, timeout defaults to ${String(DEFAULT_FOREGROUND_TIMEOUT_MS)}ms and has a maximum of ${String(MAX_FOREGROUND_TIMEOUT_MS)}ms.`;
    if (!canManageBackground)
      return `${commandDescription} This role can only run foreground commands. Background task management is unavailable. Omit run_in_background, auto_background and wait_ms. ${foregroundTimeout}`;
    const backgroundDescription = `Set run_in_background=true to start a background job immediately. Keep the service in the foreground (e.g. npm run dev) instead of using nohup or &. Completion is reported automatically. Do not poll or sleep for completion. Use task with action=list to find your jobs, action=output to read or wait for a result, and action=stop to stop one. Background jobs end when their managing service stops.`;
    const automaticDescription = autoBackgroundEnabled
      ? `By default, a foreground command still running after ${String(defaultWaitMs)}ms moves to the background and returns its job_id. Use wait_ms to set this wait for one call, or set auto_background=false for pure foreground execution. Omit both options when starting an explicit background job.`
      : "Automatic backgrounding is disabled. Omit wait_ms and leave auto_background unset or false.";
    return `${commandDescription} ${backgroundDescription} ${automaticDescription} timeout is the process lifetime in milliseconds and its deadline stays fixed if the command moves to the background. Jobs allowed to run in the background have no default timeout and accept up to ${String(MAX_BACKGROUND_TIMEOUT_MS)}ms. ${foregroundTimeout}`;
  }

  return withToolAdmission(
    {
      name: "bash",
      description: describe(true),
      parametersJsonSchema: {
        additionalProperties: false,
        properties: {
          auto_background: { type: "boolean" },
          command: {
            type: "string",
            description: "Shell command to run.",
          },
          cwd: {
            type: "string",
            description:
              "Working directory for this call only. Relative paths start at the current working directory. Use an absolute path to run in another workspace.",
          },
          description: {
            type: "string",
            description: "Short summary of the command.",
          },
          timeout: {
            maximum: MAX_BACKGROUND_TIMEOUT_MS,
            minimum: 1,
            type: "integer",
            description: "Process lifetime in milliseconds.",
          },
          run_in_background: { default: false, type: "boolean" },
          wait_ms: {
            maximum: MAX_FOREGROUND_WAIT_MS,
            minimum: 1,
            type: "integer",
          },
        },
        required: ["command"],
        type: "object",
      },
      source: "builtin",
      category: "dangerous",
      timeoutOwner: "tool",
      async execute(params, context): Promise<ToolExecutionResult> {
        const command = getStringParam(params, "command");
        const { run_in_background: runInBackground = false } = params;
        if (typeof runInBackground !== "boolean") {
          throw new ToolParameterError(
            'Expected parameter "run_in_background" to be a boolean.',
          );
        }
        const requestedAuto = params.auto_background;
        if (requestedAuto !== undefined && typeof requestedAuto !== "boolean")
          throw new ToolParameterError(
            'Expected parameter "auto_background" to be a boolean.',
          );
        const hasWait = params.wait_ms !== undefined;
        if (runInBackground && (requestedAuto !== undefined || hasWait))
          throw new ToolParameterError(
            'Parameters "auto_background" and "wait_ms" cannot be used with "run_in_background=true".',
          );
        const canManageBackground =
          context.canManageBackgroundShellJobs ?? true;
        if (
          !canManageBackground &&
          (runInBackground || requestedAuto === true || hasWait)
        )
          throw new ToolParameterError(
            "This role lacks background task management. Run Bash in the foreground.",
          );
        if (!autoBackgroundEnabled && (requestedAuto === true || hasWait))
          throw new ToolParameterError(
            'Automatic backgrounding is disabled in shell configuration. Omit "wait_ms" and leave "auto_background" unset or false.',
          );
        const canAutoBackground =
          !runInBackground &&
          canManageBackground &&
          autoBackgroundEnabled &&
          requestedAuto !== false;
        if (hasWait && !canAutoBackground)
          throw new ToolParameterError(
            'Parameter "wait_ms" requires automatic backgrounding.',
          );
        if (params.wait_ms === null)
          throw new ToolParameterError(
            'Expected parameter "wait_ms" to be an integer.',
          );
        if (params.timeout === null)
          throw new ToolParameterError(
            'Expected parameter "timeout" to be an integer.',
          );
        const waitMs = canAutoBackground
          ? getNumberParam(params, "wait_ms", {
              defaultValue: defaultWaitMs,
              integer: true,
              max: MAX_FOREGROUND_WAIT_MS,
              min: 1,
            })
          : undefined;
        const canRunInBackground = runInBackground || canAutoBackground;
        const timeout =
          canRunInBackground && params.timeout === undefined
            ? null
            : getNumberParam(params, "timeout", {
                defaultValue: DEFAULT_FOREGROUND_TIMEOUT_MS,
                integer: true,
                max: canRunInBackground
                  ? MAX_BACKGROUND_TIMEOUT_MS
                  : MAX_FOREGROUND_TIMEOUT_MS,
                min: 1,
              });
        throwIfCancelled(context.signal);

        if (
          !context.owner &&
          (context.runId !== undefined || context.contextScopeId !== undefined)
        ) {
          throw new Error(
            "Bash requires a trusted execution owner for interactive or scoped execution.",
          );
        }
        const binding = consumeShell(context);
        if (binding.command !== command)
          throw new Error(
            "Bash command differs from its prepared original command.",
          );
        const commandContext = commandContextFor(context, binding.cwd);
        const shellPath = binding.shell;
        const shellKind = detectShellKind(shellPath);
        const args = binding.args;
        const commandPrefix = binding.commandPrefix;
        const spawnFile = commandPrefix[0] ?? shellPath;
        const spawnArgs =
          commandPrefix.length > 0
            ? [...commandPrefix.slice(1), shellPath, ...args]
            : args;
        const outputDirectory = await prepareToolOutputDirectory(
          context.environment,
        );
        const environment = context.environment;
        const readPath = !runInBackground ? binding.readPath : undefined;
        const before =
          readPath && environment
            ? await observeShellFile(environment, binding.cwd, readPath)
            : undefined;

        environment?.assertCurrent?.();
        const release = environment?.retain?.();
        let snapshot: ShellJobSnapshot;
        const releaseOwnership = { registry: false };
        try {
          throwIfCancelled(context.signal);
          const env = stateEnvironment({
            local: !environment || environment.fs.id === "local",
            callId: context.callId,
            cwd: binding.cwd,
            env: commandContext.env,
            messageId: context.messageId,
            sessionId: context.sessionId,
            shellPath,
          });
          snapshot = await registry.start({
            outputDirectory,
            background: runInBackground,
            signal: context.signal,
            beforeSpawn: async () => {
              if (binding.review && !(await binding.review()).valid)
                throw new AdmissionChangedError(
                  "Shell execution boundary changed before launch",
                );
            },
            onReserved: () => {
              releaseOwnership.registry = true;
              if (runInBackground) context.detachCleanupOwnership?.();
            },
            owner: context.owner ?? {
              sessionId: context.sessionId,
              rootSessionId: context.sessionId,
              workspaceKey: environment?.workdir ?? binding.cwd,
              scopeKey: context.environment?.scopeKey,
              runId: context.runId,
              messageId: context.messageId,
              callId: context.callId,
              contextScopeId: context.contextScopeId,
            },
            release,
            reportCleanup: context.reportCleanup,
            reportCleanupError: context.reportCleanupError,
            spawn: () => {
              environment?.assertCurrent?.();
              return (environment ?? localExecution).process.spawn({
                file: spawnFile,
                args: spawnArgs,
                cwd: binding.cwd,
                env,
              });
            },
            contextScopeId: context.contextScopeId,
            metadata: {
              ...binding.metadata,
              command,
              description:
                typeof params.description === "string"
                  ? params.description
                  : undefined,
              cwd: binding.cwd,
              shell: shellPath,
              shellKind,
            },
            sessionId: context.sessionId,
            timeoutMs: timeout,
          });
        } catch (error) {
          if (!releaseOwnership.registry) await release?.();
          throw error;
        }
        if (runInBackground) {
          return { metadata: snapshot.metadata, output: snapshot.output };
        }

        const { snapshot: result, promotion } =
          await registry.waitForForeground(
            snapshot.jobId,
            context.sessionId,
            {
              waitMs,
              signal: context.signal,
              onBackground: () => context.detachCleanupOwnership?.(),
            },
            context.contextScopeId,
          );
        const { outputBytes } = result.metadata;
        const outputSuffix =
          typeof outputBytes === "number" && outputBytes > 0
            ? `\n\n${result.output}`
            : "";
        if (promotion === "converted") {
          const summary = command.trim().replace(/\s+/gu, " ");
          const preview =
            summary.length > 120 ? `${sliceHeadSafe(summary, 120)}…` : summary;
          const deadline = result.metadata.deadline;
          const timeLimit =
            typeof deadline === "number"
              ? ` Hard deadline ${new Date(deadline).toISOString()}.`
              : " No hard deadline.";
          const receipt = `Shell job ${result.jobId} moved to the background automatically. Command ${JSON.stringify(preview)}. Status ${result.status}.${timeLimit} Completion is reported separately.`;
          return {
            metadata: result.metadata,
            output: `${receipt}${outputSuffix}`,
          };
        }
        let observedReadPath: string | undefined;
        if (
          readPath &&
          environment &&
          before &&
          result.status === "completed" &&
          result.metadata.outputComplete === true &&
          !result.truncated &&
          (Number(outputBytes) > 0 || before.version[2] === "0")
        ) {
          const after = await observeShellFile(
            environment,
            binding.cwd,
            readPath,
          );
          if (
            after?.path === before.path &&
            before.version.every((field, i) => field === after.version[i])
          ) {
            observedReadPath = after.path;
            options.fileVersions?.remember(context, after.path, after.version);
          }
        }
        return {
          metadata:
            observedReadPath === undefined
              ? result.metadata
              : { ...result.metadata, observedReadPath },
          output: result.output,
          executionOutcome:
            result.status === "timed_out"
              ? "timed-out"
              : result.status === "cancelled"
                ? "cancelled"
                : result.status === "failed"
                  ? "error"
                  : "success",
        };
      },
    },
    {
      cleanupOwner: "tool",
      fileOpKind: "bash-read",
      bashBackground: { registry, describe },
      prepareShell,
    },
  );
}

import type {
  ToolCommandContext,
  ToolCommandContextOptions,
  ToolExecutionContext,
  ToolExecutionEnvironment,
} from "../../core/tool-scheduler/index.js";

export function requireEnvironment(
  context: ToolExecutionContext,
): ToolExecutionEnvironment {
  if (!context.environment)
    throw new Error("File access requires a tool execution environment");
  if (!context.environment.fs?.id || !context.environment.fs.paths)
    throw new Error("Missing filesystem identity or path rules");
  return context.environment;
}

export interface ToolRuntimeContext extends ToolExecutionContext {
  resolvePath?(inputPath: string): string;
  resolveCommandContext?(
    options?: ToolCommandContextOptions,
  ): ToolCommandContext;
}

function missingContextMethod(methodName: string): Error {
  return new Error(
    `ToolExecutionContext is missing ${methodName}; wire the tool execution context bridge before running builtin tools.`,
  );
}

export function resolvePath(
  context: ToolExecutionContext,
  inputPath: string,
): string {
  if (context.environment) {
    return context.environment.resolvePath(inputPath);
  }

  const resolver = (context as Partial<ToolRuntimeContext>).resolvePath;
  if (!resolver) {
    throw missingContextMethod("resolvePath()");
  }

  return resolver.call(context, inputPath);
}

export function resolveCommandContext(
  context: ToolExecutionContext,
  options?: ToolCommandContextOptions,
): ToolCommandContext {
  if (context.environment) {
    return context.environment.resolveCommandContext(options);
  }

  const resolver = (context as Partial<ToolRuntimeContext>)
    .resolveCommandContext;
  if (!resolver) {
    throw missingContextMethod("resolveCommandContext()");
  }

  return resolver.call(context, options);
}

import type { FileAccessKind } from "../../sandbox/authorized-files.js";
import type { BashPreparation } from "../../shell/execution.js";
import type { CapacityKind } from "./concurrency.js";
import {
  resourcePathFor,
  withResources,
  type ResourceAccess,
} from "./resources.js";
import type {
  Tool,
  ToolCategory,
  ToolExecutionContext,
  ToolExecutionResult,
} from "./types.js";

/** Retry only before the tool has performed the requested operation. */
export class AdmissionChangedError extends Error {}

export interface ResolvedToolAccess {
  readonly resources: readonly ResourceAccess[];
  readonly params?: Record<string, unknown>;
}
export interface ToolAdmission {
  readonly localParameters?: Tool["parametersJsonSchema"];
  readonly fileOpKind?: "read" | "modified" | "bash-read";
  readonly toolResultsReadOnly?: boolean;
  readonly fileAccess?: FileAccessKind;
  /** Registered by the built-in text mutations only. */
  readonly preview?: true;
  readonly pathParam?: "file_path" | "path";
  readonly readsRegisteredSkill?: true;
  /** Builtin Bash only: bind its actual injected interpreter and mature analysis. */
  readonly prepareShell?: (
    params: Record<string, unknown>,
    context: ToolExecutionContext,
  ) => Promise<BashPreparation>;
  readonly cleanupOwner?: "tool";
  /** Bash and task must share the same job registry. */
  readonly bashBackground?: {
    readonly registry: object;
    readonly describe: (
      canManageBackground: boolean,
      hasExecutionTargets?: boolean,
    ) => string;
  };
  readonly shellJobController?: object;
  /** Retired task names only preserve explicit denies; never grant old allows. */
  readonly legacyDenyToolName?: (params: Record<string, unknown>) => string;
  /** After cancellation, local request settlement cannot prove remote work stopped. */
  readonly settlementConfirmsCleanup?: false;
  readonly capacity?:
    | CapacityKind
    | ((params: Record<string, unknown>) => CapacityKind);
  readonly category?: (params: Record<string, unknown>) => ToolCategory;
  /** No existence, permission or content checks here: predecessors have not run. */
  readonly plan?: (
    params: Record<string, unknown>,
    context: ToolExecutionContext,
  ) => readonly ResourceAccess[] | Promise<readonly ResourceAccess[]>;
  readonly resolve?: (
    params: Record<string, unknown>,
    context: ToolExecutionContext,
  ) => ResolvedToolAccess | Promise<ResolvedToolAccess>;
}

// Registration is keyed by the actual implementation object, never by model input,
// tool name, source label, category, or a serialized capability claim.
const admissions = new WeakMap<Tool, ToolAdmission>();
export function trustedToolAdmission(tool: Tool): ToolAdmission | undefined {
  return admissions.get(tool);
}
export function withToolAdmission(tool: Tool, admission: ToolAdmission): Tool {
  if (
    tool.source === "builtin" &&
    ((admission.fileAccess && admission.pathParam) || admission.prepareShell)
  ) {
    const schema = tool.parametersJsonSchema;
    // Keep the full schema for validation. A local turn has no workspace IDs or write receipts.
    const properties = { ...(schema.properties as Record<string, unknown>) };
    delete properties.verify_write;
    admission = { ...admission, localParameters: { ...schema, properties } };
    schema.properties = {
      ...(schema.properties as Record<string, unknown>),
      workspace: {
        type: "string",
        minLength: 1,
        description:
          "Selected workspace ID from the environment reminder. Omit to use the turn default.",
      },
    };
  }
  admissions.set(tool, admission);
  if (admission.resolve) {
    const execute = tool.execute.bind(tool);
    const resolve = admission.resolve;
    tool.execute = async (params, context): Promise<ToolExecutionResult> => {
      const access = await resolve(params, context);
      return withResources(
        access.resources,
        (lease) =>
          Promise.resolve(
            execute(access.params ?? params, {
              ...context,
              resourceLease: lease,
            }),
          ),
        {
          signal: context.signal,
          lease: context.resourceLease,
          resourcePath: resourcePathFor(context.environment),
        },
      );
    };
  }
  return tool;
}

export const independentToolAdmission: ToolAdmission = { plan: () => [] };

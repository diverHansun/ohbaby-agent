import type { ShellCommandClass } from "../command-classifier.js";
import type { ShellKind } from "../preflight.js";

export type ShellPathOperation = "read" | "write" | "execute";
export interface CopyTarget {
  readonly sources: readonly string[];
  readonly recursive: boolean;
}
export interface ShellCommandAnalysis {
  readonly operations?: readonly {
    original: string;
    operation: ShellPathOperation;
    /** Shell redirects resolve before Git applies -C. */
    redirect?: boolean;
    copy?: CopyTarget;
  }[];
  /** Unqualified diff/log arguments may be revisions or file paths. */
  readonly gitPathCandidates?: readonly string[];
  readonly incompleteGit?: boolean;
  readonly gitEnvironment?: Readonly<Record<string, string>>;

  readonly source: string;
  readonly tokens: readonly string[];
  readonly root: string;
  readonly executedScript?: string;
  readonly inlineEval?: boolean;
  readonly interpreter?: string;
  readonly pathArgs: readonly string[];
  readonly arityKey: string;
  readonly danger: ShellCommandClass;
  readonly hasDynamic: boolean;
  /** Lexical cwd relative to the initial cwd; absent when control flow makes it unknown. */
  readonly cwd?: string;
  readonly cdTarget?: string;
  readonly pipelineId?: number;
  readonly downloadTargets?: readonly string[];
}

export interface ShellAnalysisResult {
  /** Simple, fully parsed syntax of the original command before normalization. */
  readonly simpleSyntax: boolean;
  /** Initial working directory for resolving command-relative cwd values. */
  readonly workdir?: string;
  readonly shellKind: ShellKind;
  readonly commands: readonly ShellCommandAnalysis[];
  readonly completeness: "complete" | "incomplete";
  readonly incompleteReasons: readonly string[];
}

import { lazy } from "../utils/index.js";
import { resolveAcceptableShell, resolvePreferredShell } from "./detector.js";
import { killTree } from "./process.js";

const preferred = lazy(() => resolvePreferredShell());
const acceptable = lazy(() => resolveAcceptableShell());

export { BLACKLISTED_SHELLS, SIGKILL_TIMEOUT_MS } from "./constants.js";
export {
  detectShellKind,
  preflightShellCommand,
  shellArgs,
  ShellPreflightError,
  ShellPreflightError as ShellCommandPolicyError,
  type ShellKind,
  type ShellPreflightInput,
  type ShellPreflightResult,
} from "./preflight.js";
export {
  classifyShellCommand,
  type ShellCommandClass,
} from "./command-classifier.js";
export {
  analyzeShellCommand,
  computeShellArityKey,
  type ShellAnalysisResult,
  type ShellCommandAnalysis,
} from "./analysis/index.js";
export {
  isBlacklistedShell,
  resolveAcceptableShell,
  resolvePreferredShell,
  type ShellDetectionInput,
} from "./detector.js";
export {
  killTree,
  killTreeWithPlatform,
  probeProcessTree,
  type KillTreeResult,
  type ProcessTreeState,
  type ProcessTreeProbeOptions,
  type KillTreeOptions,
  type KillTreePlatformOptions,
} from "./process.js";
export {
  matchRecordedProcess,
  readProcessStart,
  type ProcessMatch,
  type ProcessStart,
  type RecordedProcess,
} from "./process-identity.js";

export const Shell = {
  acceptable,
  killTree,
  preferred,
} as const;

export { loadWindowsJobApi, observeWindowsTree } from "./windows-job.js";

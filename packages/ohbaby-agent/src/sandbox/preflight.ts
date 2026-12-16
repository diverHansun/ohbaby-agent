import {
  externalPermissionAskPattern,
  localPathQueries,
} from "../utils/path-canonicalize.js";
import {
  analyzeShellCommand,
  type ShellCommandAnalysis,
} from "../shell/index.js";
import { resolveAnalyzedPath } from "../shell/preflight.js";
import { isSessionSystemPath } from "./trusted-roots.js";
import { classifySandboxPath } from "./boundary.js";
import { classifyDenylistedPath, classifySensitivePath } from "./denylist.js";
import type {
  PreflightCommand,
  PreflightDenylistHit,
  PreflightExternalPath,
  PreflightInternalPath,
  PreflightSensitivePath,
  PreflightResult,
  SandboxPreflightInput,
  SandboxShellAnalysisPreflightInput,
} from "./types.js";

const DANGER_RANK: Record<PreflightCommand["danger"], number> = {
  readonly: 0,
  mutating: 1,
  dangerous: 2,
};

function maxDanger(
  current: PreflightCommand["danger"],
  next: PreflightCommand["danger"],
): PreflightCommand["danger"] {
  return DANGER_RANK[next] > DANGER_RANK[current] ? next : current;
}

interface CommandPathFact {
  readonly original: string;
  readonly isExecutedScript?: boolean;
}

function toPreflightCommand(command: ShellCommandAnalysis): PreflightCommand {
  return { ...command };
}

function commandPathFacts(
  command: ShellCommandAnalysis,
): readonly CommandPathFact[] {
  const facts: CommandPathFact[] = [];
  const seen = new Set<string>();
  if (command.executedScript) {
    facts.push({
      isExecutedScript: true,
      original: command.executedScript,
    });
    seen.add(command.executedScript);
  }
  for (const pathArg of command.pathArgs) {
    if (seen.has(pathArg)) {
      continue;
    }
    facts.push({ original: pathArg });
    seen.add(pathArg);
  }
  return facts;
}

export async function preflightSandboxShellAnalysis(
  input: SandboxShellAnalysisPreflightInput,
): Promise<PreflightResult> {
  const files = input.files ?? localPathQueries;
  const commands = input.shellAnalysis.commands.map(toPreflightCommand);
  const internalPaths: PreflightInternalPath[] = [];
  const externalPaths: PreflightExternalPath[] = [];
  const denylistHits: PreflightDenylistHit[] = [];
  const sensitivePaths: PreflightSensitivePath[] = [];
  const canonicalWorkdir = await files.targetPath(input.workdir);
  const trustedRoots = [
    canonicalWorkdir,
    ...(await Promise.all(
      (input.trustedRoots ?? []).map((root) => files.targetPath(root)),
    )),
  ];
  let overallDanger: PreflightCommand["danger"] = "readonly";

  for (const command of commands) {
    overallDanger = maxDanger(overallDanger, command.danger);
    for (const fact of commandPathFacts(command)) {
      const resolvedPath = resolveAnalyzedPath(
        command,
        fact.original,
        input.workdir,
        input.shellAnalysis.shellKind,
        files.paths,
      );
      if (!resolvedPath) {
        continue;
      }
      const absolutePath = await files.targetPath(resolvedPath);

      const reason =
        classifyDenylistedPath(resolvedPath) ??
        classifyDenylistedPath(absolutePath);
      if (reason) {
        denylistHits.push({
          absolutePath,
          ...(fact.isExecutedScript ? { isExecutedScript: true } : {}),
          original: fact.original,
          reason,
        });
        continue;
      }

      const sensitiveReason =
        classifySensitivePath(resolvedPath) ??
        classifySensitivePath(absolutePath);
      if (sensitiveReason) {
        sensitivePaths.push({
          absolutePath,
          askPattern: absolutePath,
          ...(fact.isExecutedScript ? { isExecutedScript: true } : {}),
          original: fact.original,
          reason: sensitiveReason,
        });
      }

      if (
        (isSessionSystemPath(input.sessionRoots ?? [], absolutePath) &&
          !(input.sessionRoots ?? []).some(
            (root) =>
              root.kind === "external-approved" &&
              classifySandboxPath({
                absolutePath,
                trustedRoots: [root.path],
              }) === "inside",
          )) ||
        classifySandboxPath({
          absolutePath,
          trustedRoots,
          paths: files.paths,
        }) === "outside"
      ) {
        externalPaths.push({
          absolutePath,
          askPattern: await externalPermissionAskPattern(absolutePath, files),
          ...(fact.isExecutedScript ? { isExecutedScript: true } : {}),
          original: fact.original,
        });
        continue;
      }

      internalPaths.push({
        absolutePath,
        ...(fact.isExecutedScript ? { isExecutedScript: true } : {}),
        original: fact.original,
      });
    }
  }

  return {
    commands,
    denylistHits,
    externalPaths,
    internalPaths,
    overallDanger,
    completeness: input.shellAnalysis.completeness,
    incompleteReasons: input.shellAnalysis.incompleteReasons,
    sensitivePaths,
    shellKind: input.shellAnalysis.shellKind,
  };
}

export async function preflightSandboxCommand(
  input: SandboxPreflightInput,
): Promise<PreflightResult> {
  const shell = await analyzeShellCommand(
    input.command,
    input.shellKind,
    undefined,
    input.files?.paths,
  );
  return preflightSandboxShellAnalysis({
    files: input.files,
    sessionRoots: input.sessionRoots,
    shellAnalysis: shell,
    trustedRoots: input.trustedRoots,
    workdir: input.workdir,
  });
}

import { inspectGit, redactGit, type GitTarget } from "./git.js";
import type { ShellOperationFact } from "./types.js";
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
import {
  classifyDenylistedPath,
  classifyResources,
  sensitiveResources,
} from "./denylist.js";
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
  readonly operation?: ShellOperationFact["operation"];
  readonly isExecutedScript?: boolean;
}

function toPreflightCommand(command: ShellCommandAnalysis): PreflightCommand {
  return { ...command };
}

function commandPathFacts(
  command: ShellCommandAnalysis,
): readonly CommandPathFact[] {
  if (command.operations)
    return command.operations.map((f) => ({
      ...f,
      isExecutedScript:
        f.operation === "execute" && f.original === command.executedScript,
    }));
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
  const resources = await sensitiveResources(
    files,
    input.sessionRoots ?? [{ kind: "workspace", path: input.workdir }],
  );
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

  const git: GitTarget[] = [];
  const operations: ShellOperationFact[] = [];
  const reasons = new Set(input.shellAnalysis.incompleteReasons);
  let changed = false;
  for (const command of commands) {
    const cwd = resolveAnalyzedPath(
      command,
      ".",
      input.workdir,
      input.shellAnalysis.shellKind,
      files.paths,
    );
    const facts = [...commandPathFacts(command)];
    if (command.root === "git") {
      const target = await inspectGit(
        command,
        cwd ?? input.workdir,
        files,
        input.readGit,
        input.env,
      );
      git.push(target);
      if (changed || !target.complete)
        reasons.add("Git repository or effective target cannot be guaranteed.");
      for (const original of target.localPaths)
        facts.push({ original, operation: "write" });
    }
    changed ||= command.danger !== "readonly" && !command.cdTarget;

    overallDanger = maxDanger(overallDanger, command.danger);
    for (const fact of facts) {
      const resolvedPath = resolveAnalyzedPath(
        command,
        fact.original,
        input.workdir,
        input.shellAnalysis.shellKind,
        files.paths,
      );
      if (!resolvedPath) {
        reasons.add("Unresolved operation target");
        continue;
      }
      const absolutePath = await files.targetPath(resolvedPath);

      operations.push({
        operation:
          fact.operation ?? (fact.isExecutedScript ? "execute" : "read"),
        original: fact.original,
        absolutePath,
        lexical: resolvedPath,
        cwd: cwd ?? input.workdir,
        inside:
          !isSessionSystemPath(input.sessionRoots ?? [], absolutePath) &&
          classifySandboxPath({
            absolutePath,
            trustedRoots,
            paths: files.paths,
          }) === "inside",
        sensitive: classifyResources(resources, resolvedPath, absolutePath),
      });
      const reason =
        classifyDenylistedPath(resolvedPath, files.paths) ??
        classifyDenylistedPath(absolutePath, files.paths);
      if (reason) {
        denylistHits.push({
          absolutePath,
          ...(fact.isExecutedScript ? { isExecutedScript: true } : {}),
          original: fact.original,
          reason,
        });
        continue;
      }

      const sensitiveReason = classifyResources(
        resources,
        resolvedPath,
        absolutePath,
      )[0]?.reason;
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
        isSessionSystemPath(input.sessionRoots ?? [], absolutePath) ||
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
    commands: commands.map((c) =>
      c.root === "git"
        ? {
            ...c,
            source: redactGit(c.source),
            tokens: c.tokens.map(redactGit),
            gitEnvironment: undefined,
          }
        : c,
    ),
    git,
    operations,
    denylistHits,
    externalPaths,
    internalPaths,
    overallDanger,
    completeness: reasons.size
      ? "incomplete"
      : input.shellAnalysis.completeness,
    incompleteReasons: [...reasons],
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
    readGit: input.readGit,
    env: input.env,
    sessionRoots: input.sessionRoots,
    shellAnalysis: shell,
    trustedRoots: input.trustedRoots,
    workdir: input.workdir,
  });
}

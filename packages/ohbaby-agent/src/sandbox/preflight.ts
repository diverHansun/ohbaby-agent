import { inspectGit, displayCommand, type GitTarget } from "./git.js";
import { localFiles } from "../execution/local.js";
import { gitGlobalPathArgs, normalizeGitArgs } from "../shell/git-args.js";
import { explicitToolName, systemQueryName } from "../shell/path-args.js";
import { resolveProgram } from "./program.js";
import type { ShellOperationFact, ShellProgram } from "./types.js";
import { pathFor } from "../utils/path-canonicalize.js";
import {
  analyzeShellCommand,
  type ShellCommandAnalysis,
} from "../shell/index.js";
import { physicalShellPath, resolveAnalyzedPath } from "../shell/preflight.js";
import { isSessionSystemPath } from "./trusted-roots.js";
import { classifySandboxPath, containsOrEqualPath } from "./boundary.js";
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
  readonly copy?: ShellOperationFact["copy"];
  readonly original: string;
  readonly operation?: ShellOperationFact["operation"];
  readonly isExecutedScript?: boolean;
  readonly redirect?: boolean;
  readonly possibleRevision?: boolean;
  readonly cwd?: string;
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
  const files = input.files ?? localFiles;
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
    ...(input.explicitRoots ? [] : [canonicalWorkdir]),
    ...(await Promise.all(
      (input.trustedRoots ?? []).map((root) => files.targetPath(root)),
    )),
  ];
  let overallDanger: PreflightCommand["danger"] = "readonly";

  const git: GitTarget[] = [];
  const operations: ShellOperationFact[] = [];
  const reasons = new Set(input.shellAnalysis.incompleteReasons);
  const p = pathFor(files.paths);
  const programs: ShellProgram[] = [];
  const programRoots = [...trustedRoots, ...(input.programRoots ?? [])];
  const inherited = files.id === "local" ? process.env.PATH : undefined;
  const builtin = (name: string): boolean =>
    ["pwd", "cd", "echo", "printf", "exit"].includes(name);
  const explicitPath =
    files.paths.platform === "win32"
      ? Object.entries(input.env ?? {}).find(
          ([name]) => name.toUpperCase() === "PATH",
        )?.[1]
      : input.env?.PATH;
  const search =
    explicitPath ??
    inherited ??
    (commands.some(
      ({ tokens: [name] }) => name && !name.includes("/") && !builtin(name),
    )
      ? await input.searchPath?.()
      : undefined);
  const knownEnv =
    files.id === "local" ? { ...process.env, ...input.env } : (input.env ?? {});
  const runtimeOverride = [
    "NODE_OPTIONS",
    "PYTHONPATH",
    "RUBYOPT",
    "PERL5OPT",
  ].some((key) => knownEnv[key] !== undefined);
  const overridden =
    Object.keys(knownEnv).some((key) => {
      if (/^(?:(?:BASH_ENV|ENV|ZDOTDIR)$|BASH_FUNC_|LD_|DYLD_)/u.test(key))
        return true;
      return key === "CDPATH" && commands.some((c) => c.cdTarget);
    }) ||
    (runtimeOverride &&
      commands.some(
        (c) =>
          !!c.interpreter ||
          !!c.executedScript ||
          ["npm", "pnpm", "yarn", "bun"].includes(c.root),
      ));
  if (
    overridden ||
    search?.split(p.delimiter).some((dir) => !p.isAbsolute(dir))
  )
    reasons.add("Shell program resolution is overridden.");
  let changed = false;
  const combined = commands.some((c) =>
    c.operations?.some((o) => o.operation !== "read"),
  );
  for (const [index, command] of commands.entries()) {
    const cwd = resolveAnalyzedPath(
      command,
      ".",
      input.workdir,
      input.shellAnalysis.shellKind,
      files.paths,
    );
    const facts = [...commandPathFacts(command)];
    if (index === 0 && input.requestedCwd)
      facts.unshift({
        original: input.requestedCwd,
        operation: "read",
        cwd: input.workdir,
      });
    const manager = ["npm", "pnpm", "yarn", "bun"].includes(command.root);
    const needsProgram =
      manager || command.root === "git" || !!command.interpreter;
    const token = command.tokens[0];
    // A login shell can select a different command than the parent PATH.
    // Keep the observed candidate for rechecks, never treat it as proof.
    if (needsProgram && !token.includes("/"))
      reasons.add(
        "The login shell may select a different program. Approval applies only to this run.",
      );
    const inWorkspace = (file: string): boolean =>
      programRoots.some((root) => containsOrEqualPath(root, file, files.paths));
    const knownOverride =
      !token.includes("/") &&
      !builtin(token) &&
      search?.split(p.delimiter).some(inWorkspace);
    if (["source", "."].includes(token))
      reasons.add("Shell loads a script into the current environment.");
    if (explicitPath !== undefined && !needsProgram && !token.includes("/"))
      reasons.add("Explicit PATH overrides login program lookup.");
    if (
      cwd &&
      !overridden &&
      !command.hasDynamic &&
      (needsProgram ||
        knownOverride ||
        // A PATH directory outside the workspace may be a symlink into it.
        (!builtin(token) &&
          !command.executedScript &&
          (combined ||
            // Without a remote PATH, simple queries trust the login shell.
            // Once a candidate is visible, a failed check stays inconclusive.
            (command.danger === "readonly" &&
              !token.includes("/") &&
              (files.id === "local" || search !== undefined)))))
    ) {
      const program = await resolveProgram(
        files,
        index,
        token,
        cwd,
        search,
        input.executable,
      );
      if (program) {
        programs.push(program);
        const queryName = systemQueryName(token) ?? token;
        if (
          !needsProgram &&
          (inWorkspace(program.candidate) || inWorkspace(program.path)) &&
          (systemQueryName(program.candidate) !== queryName ||
            systemQueryName(program.path) !== queryName)
        ) {
          facts.push({ operation: "execute", original: program.candidate });
          reasons.add("Command name resolves to a workspace program.");
        }
        if (
          classifyResources(resources, program.candidate, program.path).length
        )
          reasons.add("Sensitive executable path.");
      } else if (
        needsProgram ||
        // A failed lookup can hide a later symlink into the workspace.
        (program === undefined &&
          (knownOverride ||
            (files.paths.platform === "posix" &&
              (files.id === "local" || !!input.searchPath))))
      )
        reasons.add("Program identity could not be confirmed.");
    }

    if (
      ["rg", "find"].includes(command.root) ||
      facts.some((fact) => fact.copy?.recursive) ||
      (command.root === "grep" &&
        command.tokens
          .slice(1)
          .some((arg) => /^-[^-]*[rR]|^--recursive/u.test(arg))) ||
      (command.root === "ls" &&
        command.tokens
          .slice(1)
          .some((arg) => /^-[^-]*R|^--recursive/u.test(arg)))
    )
      reasons.add("Search or recursive scope may include sensitive files.");
    if (command.root === "git") {
      const program = programs.find((p) => p.index === index);
      // A project shim must not be executed even for discovery. An inline
      // wrapper or assignment can change lookup before Git receives argv.
      const trusted =
        token.includes("/") &&
        program &&
        explicitToolName(program.candidate) === "git" &&
        !/(?:^|\s)(?:PATH=|env\s|sudo\s)/u.test(command.source);
      const target = await inspectGit(
        command,
        cwd ?? input.workdir,
        files,
        input.readGit,
        Object.fromEntries(
          Object.entries(knownEnv).filter(
            (pair): pair is [string, string] =>
              pair[1] !== undefined &&
              /^(?:HOME$|XDG_CONFIG_HOME$|GIT_)/u.test(pair[0]) &&
              pair[0] !== "GIT_TERMINAL_PROMPT",
          ),
        ),
        trusted ? program.path : undefined,
      );
      git.push(target);
      const args = command.tokens.slice(1);
      const globals = args.slice(
        0,
        args.length - normalizeGitArgs(args).length,
      );
      const selectors = gitGlobalPathArgs(globals);
      let gitCwd = cwd;
      for (let i = 0; i < globals.length; i++)
        if (globals[i] === "-C" && gitCwd && globals[i + 1]) {
          const dir = globals[++i];
          const index = facts.findIndex((f) => f.original === dir);
          if (index >= 0) facts[index] = { ...facts[index], cwd: gitCwd };
          gitCwd = pathFor(files.paths).resolve(gitCwd, dir);
        }
      for (const [i, fact] of facts.entries()) {
        if (fact.redirect || selectors.includes(fact.original)) continue;
        facts[i] = {
          ...fact,
          cwd: gitCwd,
          operation:
            fact.operation === "write" ||
            ["rm", "mv", "restore", "worktree"].includes(target.operation)
              ? "write"
              : "read",
        };
      }
      for (const original of command.gitPathCandidates ?? [])
        facts.push({
          original,
          operation: "read",
          cwd: gitCwd,
          possibleRevision: true,
        });
      if (target.hooks?.length && runtimeOverride)
        reasons.add("Git hook runtime settings are overridden.");
      for (const original of target.hooks ?? [])
        facts.push({ original, operation: "execute" });
      const readOnly = [
        "status",
        "log",
        "diff",
        "branch",
        "show",
        "ls-files",
      ].includes(target.operation);
      if (target.operation === "show") {
        const spec = normalizeGitArgs(args)[1];
        const match = spec && /^([\w./-]+):([^:]+)$/u.exec(spec);
        if (
          !match ||
          !target.repository ||
          match[2].startsWith("/") ||
          /^\.{1,2}\//u.test(match[2])
        )
          reasons.add("Git object path cannot be verified.");
        else
          facts.push({
            original: match[2],
            cwd: target.repository,
            operation: "read",
          });
      }
      if (target.repository)
        facts.push({
          original: target.repository,
          operation: readOnly ? "read" : "write",
        });
      for (const key of [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
      ]) {
        const original = command.gitEnvironment?.[key] ?? input.env?.[key];
        if (original)
          facts.push({
            original,
            operation: readOnly ? "read" : "write",
            cwd: gitCwd,
          });
      }
      if (changed || !target.complete)
        reasons.add("Git repository or effective target cannot be guaranteed.");
      for (const original of target.localPaths)
        facts.push({ original, operation: "write" });
    }
    changed ||= command.danger !== "readonly" && !command.cdTarget;

    overallDanger = maxDanger(overallDanger, command.danger);
    for (const fact of facts) {
      const logical = resolveAnalyzedPath(
        fact.cwd ? { ...command, cwd: fact.cwd } : command,
        fact.original,
        input.workdir,
        input.shellAnalysis.shellKind,
        files.paths,
      );
      const resolvedPath =
        logical && (fact.redirect || fact.original !== command.cdTarget)
          ? await physicalShellPath(
              files,
              fact.cwd ?? cwd ?? input.workdir,
              fact.original,
              logical,
            )
          : logical;
      if (!resolvedPath) {
        reasons.add("Unresolved operation target");
        continue;
      }
      const absolutePath = await files.targetPath(resolvedPath);
      const sensitive = classifyResources(
        resources,
        resolvedPath,
        absolutePath,
      );
      if (fact.possibleRevision && !sensitive.length) {
        try {
          await files.stat(resolvedPath);
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            (error.code === "ENOENT" || error.code === "ENOTDIR")
          )
            continue;
          throw error;
        }
      }

      const inside =
        !isSessionSystemPath(input.sessionRoots ?? [], absolutePath) &&
        classifySandboxPath({
          absolutePath,
          trustedRoots,
          paths: files.paths,
        }) === "inside";
      operations.push({
        ...(fact.copy ? { copy: fact.copy } : {}),
        operation:
          fact.operation ?? (fact.isExecutedScript ? "execute" : "read"),
        original: fact.original,
        absolutePath,
        lexical: resolvedPath,
        cwd: fact.cwd ?? cwd ?? input.workdir,
        inside,
        sensitive,
      });

      // Retain the public diagnostic groups without computing permission patterns.
      const entry = {
        absolutePath,
        original: fact.original,
        ...(fact.isExecutedScript ? { isExecutedScript: true } : {}),
      };
      const reason =
        classifyDenylistedPath(resolvedPath, files.paths) ??
        classifyDenylistedPath(absolutePath, files.paths);
      if (reason) {
        denylistHits.push({ ...entry, reason });
        continue;
      }
      if (sensitive.length)
        sensitivePaths.push({ ...entry, reason: sensitive[0].reason });
      (inside ? internalPaths : externalPaths).push(entry);
    }
  }

  return {
    programs,
    shellPath: input.shellPath,
    commands: commands.map(displayCommand),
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
    explicitRoots: input.explicitRoots,
    readGit: input.readGit,
    env: input.env,
    sessionRoots: input.sessionRoots,
    shellAnalysis: shell,
    trustedRoots: input.trustedRoots,
    workdir: input.workdir,
  });
}

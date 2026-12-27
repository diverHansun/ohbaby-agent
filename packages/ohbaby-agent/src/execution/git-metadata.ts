import { safeGitMetadata, gitMetadataEnvironment } from "../shell/git-args.js";
import type { GitQuery } from "../sandbox/git.js";
import type { PreparedCommand } from "./types.js";

export const metadataLimit = 128 * 1024;
export const metadataTimeout = 3000;

// Git resolves includes (including includeIf). Do not read or transmit unrelated configuration.
const common =
  "core\\.hookspath|extensions\\.partialclone|remote\\..*\\.promisor";
const index = "core\\.fsmonitor|filter\\..*\\.(clean|process|smudge)";
const diff = "diff\\.external|diff\\..*\\.(command|textconv)";
const history = "log\\.showsignature|gpg\\..*program";
const configPatterns = new Map(
  Object.entries({
    status: [index, "status\\.submodulesummary"],
    add: [index],
    commit: [index, diff, "commit\\.gpgsign|maintenance\\.auto|gc\\.auto"],
    diff: [index, diff],
    log: [index, diff, history],
    show: [index, diff, history],
    "ls-files": [index],
    branch: [],
    push: [
      "core\\.(sshcommand|alternaterefscommand)|credential(\\..*)?\\.helper|remote\\..*\\.vcs",
    ],
  }).map(([op, keys]) => [op, "^(" + [common, ...keys].join("|") + ")$"]),
);
export function externalConfig(operation: string): string | undefined {
  return configPatterns.get(operation);
}

export function systemGit(path: string): boolean {
  return /^\/(?:(?:usr\/)?bin|(?:opt\/homebrew|usr\/local)\/Cellar\/git\/[\w.-]+\/bin)\/git$/u.test(
    path,
  );
}
export function gitMetadataCommand({
  cwd,
  program,
  globals,
  args,
  env,
}: GitQuery): PreparedCommand {
  const [verb, option, ...rest] = args;
  const allowed =
    (verb === "rev-parse" &&
      ((option === "--show-toplevel" && !rest.length) ||
        (option === "--path-format=absolute" &&
          rest.length === 2 &&
          rest[0] === "--git-path" &&
          rest[1] === "hooks"))) ||
    (verb === "symbolic-ref" &&
      option === "--short" &&
      rest.length === 1 &&
      rest[0] === "HEAD") ||
    (verb === "remote" &&
      option === "get-url" &&
      rest.length === 3 &&
      rest[0] === "--push" &&
      rest[1] === "--all" &&
      /^[\w.][\w./-]*$/u.test(rest[2])) ||
    (verb === "config" &&
      option === "--bool" &&
      rest.length === 2 &&
      rest[0] === "--get" &&
      /^remote\.[\w./-]+\.mirror$/u.test(rest[1])) ||
    (verb === "config" &&
      ["--get", "--get-all"].includes(option) &&
      rest.length === 1 &&
      /^(?:remote\.pushDefault|push\.default|branch\.[\w./-]+\.(?:pushRemote|remote|merge)|remote\.[\w./-]+\.push)$/u.test(
        rest[0],
      )) ||
    (verb === "config" &&
      option === "-z" &&
      rest.length === 2 &&
      rest[0] === "--get-regexp" &&
      [...configPatterns.values()].includes(rest[1]));
  if (
    !allowed ||
    !program ||
    !systemGit(program) ||
    !safeGitMetadata(globals, env)
  )
    throw new Error("Unsupported Git metadata query");
  const clean: Record<string, string | undefined> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_CONFIG: undefined,
    GIT_CONFIG_PARAMETERS: undefined,
    GIT_CONFIG_COUNT: undefined,
    GIT_TRACE: undefined,
    GIT_TRACE2: undefined,
    GIT_TRACE2_EVENT: undefined,
    GIT_TRACE2_PERF: undefined,
    GIT_TRACE_SETUP: undefined,
    GIT_TRACE_PERFORMANCE: undefined,
    GIT_TRACE_PACKET: undefined,
    GIT_TRACE_PACK_ACCESS: undefined,
    GIT_TRACE_REFS: undefined,
    GIT_TRACE_CURL: undefined,
    GIT_TRACE_SHALLOW: undefined,
    GIT_TRACE_FSMONITOR: undefined,
    GIT_TRACE_PACKFILE: undefined,
    GIT_EXEC_PATH: undefined,
  };
  for (const key of gitMetadataEnvironment)
    if (Object.hasOwn(env, key)) clean[key] = env[key];
  // Probe original settings. Only suppress potential helpers for metadata that
  // does not itself describe them. Never pass these options to the user's Git.
  const extra =
    verb === "config"
      ? ["config", "--includes", ...args.slice(1)]
      : [
          "-c",
          "core.fsmonitor=false",
          ...(option === "--path-format=absolute"
            ? []
            : ["-c", "core.hooksPath=/dev/null"]),
          ...args,
        ];
  return {
    file: program,
    cwd,
    env: clean,
    args: ["--no-pager", ...globals, ...extra],
  };
}

export function gitMetadataResult(
  { args }: GitQuery,
  code: number,
  stdout: string,
  stderr: string,
): string[] {
  const config = args[0] === "config";
  if (config && code === 1 && !stdout && !stderr) return [];
  if (code !== 0 || stderr || !stdout || stdout.includes("\uFFFD"))
    throw new Error("Git metadata query failed");
  if (config && args[1] === "-z") {
    if (!stdout.endsWith("\0")) throw new Error("Invalid Git configuration");
    return stdout.slice(0, -1).split("\0");
  }
  const values = stdout.replace(/\r?\n$/u, "").split(/\r?\n/u);
  if (
    values.some((v) => !v) ||
    (values.length > 1 && !["--get-all", "get-url"].includes(args[1]))
  )
    throw new Error("Invalid Git metadata");
  return values;
}

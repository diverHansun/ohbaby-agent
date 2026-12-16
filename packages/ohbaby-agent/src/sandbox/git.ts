import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ShellCommandAnalysis } from "../shell/analysis/types.js";
import { normalizeGitArgs, safeGitMetadata } from "../shell/git-args.js";
import { pathFor, type PathQueries } from "../utils/path-canonicalize.js";
export interface GitQuery {
  readonly cwd: string;
  readonly globals: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly args: readonly string[];
}
export type GitReader = (input: GitQuery) => Promise<readonly string[]>;
export interface GitTarget {
  readonly repository?: string;
  readonly operation: string;
  readonly configured: boolean;
  readonly urls: readonly string[];
  readonly localPaths: readonly string[];
  readonly refs: readonly string[];
  readonly fingerprint: string;
  readonly complete: boolean;
}
export function displayCommand(
  command: ShellCommandAnalysis,
): ShellCommandAnalysis {
  return {
    ...command,
    source: redactGit(command.source),
    tokens: command.tokens.map(redactGitToken),
    gitEnvironment: undefined,
  };
}
function redactGitToken(value: string): string {
  const secret = /(?:extraheader|password|token|GIT_CONFIG_VALUE_\d+)=/iu.exec(
    value,
  );
  if (secret)
    value = value.slice(0, secret.index + secret[0].length) + "[redacted]";
  return value
    .replace(/([a-z][\w+.-]*:\/\/)(?:[^/\s]*@)/giu, "$1")
    .replace(/([a-z][\w+.-]*:\/\/[^\s?#]*)[?#][^\s]*/giu, "$1")
    .replace(/(^|\s)[^\s/@]+@(?=[^\s/:]+:)/gu, "$1");
}

export function redactGit(value: string): string {
  // Match one shell word at a time, including quoted and escaped fragments.
  return value.replace(
    /(?:[^\s;&|<>()"'\\]|\\[\s\S]|'(?:[^']*)'|"(?:[^"\\]|\\[\s\S])*")+/gu,
    (word) => {
      const quote = word[0];
      if ((quote === "'" || quote === '"') && word.endsWith(quote))
        return quote + redactGitToken(word.slice(1, -1)) + quote;
      return redactGitToken(word);
    },
  );
}
/** Never run a user subcommand for discovery. Only the target backend can answer. */
export async function inspectGit(
  command: ShellCommandAnalysis,
  cwd: string,
  files: Pick<PathQueries, "targetPath" | "paths">,
  read?: GitReader,
  env: Record<string, string> = {},
): Promise<GitTarget> {
  const raw = command.tokens.slice(1);
  const normalized = normalizeGitArgs(raw);
  const [operation = "", ...args] = normalized;
  const globals = raw.slice(0, raw.length - normalized.length);
  const overrides = { ...env, ...command.gitEnvironment };
  const query = (...args: string[]): Promise<readonly string[]> =>
    read ? read({ cwd, globals, args, env: overrides }) : Promise.resolve([]);
  let complete =
    !!read &&
    safeGitMetadata(globals, overrides) &&
    !command.hasDynamic &&
    command.cwd !== undefined;
  let repository: string | undefined;
  let configured = false;
  let urls: readonly string[] = [];
  let refs: string[] = [];
  const localPaths: string[] = [];
  if (complete) {
    const [root] = await query("rev-parse", "--show-toplevel");
    if (root) repository = await files.targetPath(root);
    else complete = false;
  }
  if (command.incompleteGit) complete = false;
  if (operation === "push") {
    const positionals = args.filter((arg) => !arg.startsWith("-"));
    if (positionals.some((ref) => /^\+?:/u.test(ref))) complete = false;
    let remote = positionals.shift();
    refs = positionals.map((ref) => ref.split(":").at(-1) ?? "");
    if (
      args.some(
        (arg) =>
          arg.startsWith("-") &&
          !["-u", "--set-upstream", "--porcelain", "--"].includes(arg),
      ) ||
      positionals.some((ref) => !ref || /[*+^]/u.test(ref))
    )
      complete = false;
    if (repository) {
      const [branch] = await query("symbolic-ref", "--short", "HEAD");
      if (!remote && branch)
        remote =
          (
            await query("config", "--get", "branch." + branch + ".pushRemote")
          ).at(0) ??
          (await query("config", "--get", "remote.pushDefault")).at(0) ??
          (await query("config", "--get", "branch." + branch + ".remote")).at(
            0,
          ) ??
          "origin";
      if (remote && !remote.startsWith("-")) {
        urls = await query("remote", "get-url", "--push", "--all", remote);
        configured = urls.length > 0;
        if (!configured) urls = [remote];
        if (!refs.length) {
          const specs = await query(
            "config",
            "--get-all",
            "remote." + remote + ".push",
          );
          if (specs.length) {
            if (specs.some((spec) => /^[:+]/u.test(spec))) complete = false;
            refs = specs.map((spec) => spec.split(":").at(-1) ?? "");
          } else if (branch) {
            const mode =
              (await query("config", "--get", "push.default")).at(0) ??
              "simple";
            const merge = (
              await query("config", "--get", "branch." + branch + ".merge")
            ).at(0);
            if (mode === "current") refs = [branch];
            else if (
              merge &&
              (mode === "upstream" ||
                (mode === "simple" && merge === "refs/heads/" + branch))
            )
              refs = [merge];
          }
        }
        refs = refs.map((ref) => (ref === "HEAD" && branch ? branch : ref));
      }
    }
    if (
      !repository &&
      remote &&
      (/^(?:[./~]|[a-z]:[\\/]|file:)/iu.test(remote) || remote.includes("/"))
    )
      urls = [remote];
    if (
      !configured ||
      !refs.length ||
      refs.some((ref) => !ref || ref === "HEAD" || ref.includes("*"))
    )
      complete = false;
    const p = pathFor(files.paths);
    for (const value of urls) {
      if (/^file:\/\//iu.test(value))
        localPaths.push(
          await files.targetPath(
            fileURLToPath(value, { windows: files.paths.platform === "win32" }),
          ),
        );
      else if (p.isAbsolute(value) || !/^([^/:]+:|\w+::)/u.test(value))
        localPaths.push(
          await files.targetPath(p.resolve(repository ?? cwd, value)),
        );
    }
  }
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([raw, overrides, repository, urls, refs]))
    .digest("hex");
  return {
    operation,
    repository,
    configured,
    urls: urls.map(redactGitToken),
    localPaths,
    refs,
    fingerprint,
    complete,
  };
}

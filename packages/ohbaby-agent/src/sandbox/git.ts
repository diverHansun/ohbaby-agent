import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ShellCommandAnalysis } from "../shell/analysis/types.js";
import { externalConfig, systemGit } from "../execution/git-metadata.js";
import {
  gitMetadataEnvironment,
  normalizeGitArgs,
  safeGitMetadata,
} from "../shell/git-args.js";
import { pathFor, type PathQueries } from "../utils/path-canonicalize.js";
export interface GitQuery {
  readonly operation?: string;
  readonly program: string;
  readonly cwd: string;
  readonly globals: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly args: readonly string[];
}
export type GitReader = (input: GitQuery) => Promise<readonly string[]>;
export interface GitTarget {
  readonly repository?: string;
  readonly operation: string;
  readonly hooks?: readonly string[];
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
    tokens: command.tokens.map((token, i, tokens) =>
      redactWord(token, tokens[i - 1] ?? "", command.root === "curl"),
    ),
    gitEnvironment: undefined,
  };
}

// Only short options taking no argument can precede b or u (curl/src/tool_getparam.c).
const CURL_NO_ARG_FLAGS = "#:012346aBfgGiIjJklLMnNOpqRsSvVZ";
const CURL_SEPARATE = new RegExp(`^-[${CURL_NO_ARG_FLAGS}]*[bu]$`, "u");
const CURL_ATTACHED = new RegExp(
  `^(-[${CURL_NO_ARG_FLAGS}]*[bu]|--cookie=)(.+)$`,
  "su",
);

function quoted(value: string): string {
  const first = value[0];
  return value.length > 1 &&
    (first === "'" || first === '"') &&
    value.endsWith(first)
    ? first
    : "";
}

function mask(value: string): string {
  const quote = quoted(value);
  return value.length > 2 * quote.length ? quote + "[redacted]" + quote : value;
}

function redactCookie(value: string): string {
  const data = quoted(value) ? value.slice(1, -1) : value;
  return data.includes("=") ? mask(value) : value;
}

function redactWord(word: string, previous = "", curl = false): string {
  if (
    /^(?:--(?:user|oauth2-bearer|password|token|access-token|api-key)|bearer)$/iu.test(
      previous,
    )
  )
    return mask(word);
  const quote = quoted(word);
  const value = quote ? word.slice(1, -1) : word;
  if (curl) {
    if (previous === "--cookie" || CURL_SEPARATE.test(previous))
      return previous.endsWith("u") ? mask(word) : redactCookie(word);
    const header = /^(-H|--header=)(.+)$/su.exec(value);
    if (header) return quote + header[1] + redactWord(header[2]) + quote;
    const attached = CURL_ATTACHED.exec(value);
    if (attached) {
      const [, option, data] = attached;
      const masked = option.endsWith("u") ? mask(data) : redactCookie(data);
      return quote + option + masked + quote;
    }
  }
  return quote + redactValue(value) + quote;
}

function redactValue(word: string): string {
  const assignment = /^([\w.-]+|http\..*?\.extraheader)=(.*)$/isu.exec(word);
  if (assignment) {
    const [, key, value] = assignment;
    const sensitive = key.startsWith("--")
      ? /^--(?:user|oauth2-bearer|password|token|access-token|api-key|secret)$/iu.test(
          key,
        )
      : /token|secret|pass(word|wd)?|pat|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|extraheader|GIT_CONFIG_VALUE_\d+|^(?:key|sig)$/iu.test(
          key,
        );
    if (sensitive) return key + "=" + mask(value);
    if (quoted(value) && value.includes("://"))
      return key + "=" + redactWord(value);
  }

  const header =
    /^((?:[\w-]+-)?(?:authorization|proxy-authorization|cookie|set-cookie|password|token|api[_-]?key|secret)\s*:\s*(?:bearer\s+)?|bearer\s+)(\S.*)$/isu.exec(
      word,
    );
  if (header) return header[1] + mask(header[2]);

  // Avoid scanning every suffix of a long log token for a URL scheme.
  const url = word.includes("://")
    ? word.replace(/([a-z][\w+.-]*:\/\/)[^/\s?#]*@/giu, "$1")
    : word;
  return url
    .replace(
      /([?&](?:token|key|secret|sig|password|passwd|auth|access[_-]token|api[_-]?key|pat)=)((?:[^&#\\]|\\(?![&#]))+)/giu,
      (_, key: string, value: string) => key + mask(value),
    )
    .replace(/(^|\s)[^\s/@]+@(?=[^\s/:]+:)/gu, "$1");
}

export function redactGit(value: string): string {
  // Preserve shell separators verbatim. An option only consumes the next word
  // of this command, never a redirect target or the following command.
  let curl = false;
  let previous = "";
  let end = 0;
  return value.replace(
    /(?:[^\s;&|<>()"'\\]|\\[\s\S]|'(?:[^']*)'|"(?:[^"\\]|\\[\s\S])*")+/gu,
    (word: string, offset: number) => {
      const gap = value.slice(end, offset);
      if (/\S|\n/u.test(gap)) {
        curl = false;
        previous = "";
      }
      const option = quoted(word) ? word.slice(1, -1) : word;
      const result = redactWord(word, previous, curl);
      if (/(?:^|[/\\])curl(?:\.exe)?$/iu.test(option)) curl = true;
      previous = result === word ? option : "";
      end = offset + word.length;
      return result;
    },
  );
}
const hookNames: Readonly<Record<string, readonly string[]>> = {
  status: ["post-index-change"],
  add: ["post-index-change"],
  commit: [
    "pre-commit",
    "prepare-commit-msg",
    "commit-msg",
    "post-commit",
    "post-index-change",
    "reference-transaction",
    "pre-auto-gc",
  ],
  push: ["pre-push", "reference-transaction"],
};
/** Never run a user subcommand for discovery. Only the target backend can answer. */
export async function inspectGit(
  command: ShellCommandAnalysis,
  cwd: string,
  files: Pick<PathQueries, "targetPath" | "paths" | "stat">,
  read?: GitReader,
  env: Record<string, string> = {},
  program?: string,
): Promise<GitTarget> {
  const raw = command.tokens.slice(1);
  const normalized = normalizeGitArgs(raw);
  const [operation = "", ...args] = normalized;
  const globals = raw.slice(0, raw.length - normalized.length);
  const overrides = { ...env, ...command.gitEnvironment };
  let complete =
    !!program &&
    systemGit(program) &&
    safeGitMetadata(globals, overrides) &&
    !command.hasDynamic &&
    command.cwd !== undefined;
  if (operation === "--version" && !args.length && !globals.length)
    return {
      operation,
      configured: false,
      urls: [],
      localPaths: [],
      refs: [],
      fingerprint: "version",
      complete,
    };
  complete &&= !!read;
  let failed = false;
  const query = async (...args: string[]): Promise<readonly string[]> => {
    if (!program || !read || failed) return [];
    try {
      return await read({
        cwd,
        program,
        globals,
        args,
        env: overrides,
        operation,
      });
    } catch {
      failed = true;
      return [];
    }
  };
  const hooks: string[] = [];
  let settings: readonly string[] = [];
  let hookDir: string | undefined;
  let repository: string | undefined;
  let configured = false;
  let urls: readonly string[] = [];
  let refs: string[] = [];
  const localPaths: string[] = [];
  if (complete) {
    // Git starts in the physical directory even after a logical cd via a symlink.
    cwd = await files.targetPath(cwd);
    const [root] = await query("rev-parse", "--show-toplevel");
    if (root && pathFor(files.paths).isAbsolute(root))
      repository = await files.targetPath(root);
    else complete = false;
    if (repository) {
      // An initialized submodule may have its own helpers. Do not walk
      // nested repositories or run their configuration during admission.
      if (["status", "diff", "add", "commit", "push"].includes(operation)) {
        try {
          await files.stat(
            pathFor(files.paths).join(repository, ".gitmodules"),
          );
          complete = false;
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              "code" in error &&
              error.code === "ENOENT"
            )
          )
            complete = false;
        }
      }
      const pattern = externalConfig(operation);
      if (pattern)
        settings = await query("config", "-z", "--get-regexp", pattern);
      for (const setting of settings) {
        const [name, value, ...extra] = setting.split("\n");
        if (extra.length || typeof value !== "string") {
          complete = false;
          continue;
        }
        if (name === "core.hookspath") continue;
        if (
          [
            "core.fsmonitor",
            "commit.gpgsign",
            "status.submodulesummary",
            "log.showsignature",
          ].includes(name) &&
          /^(?:false|off|no|0)$/iu.test(value)
        )
          continue;
        // A configured helper can itself be a shell command. Never execute
        // it during discovery or infer its entry point from its first word.
        complete = false;
      }
      const names = Object.hasOwn(hookNames, operation)
        ? hookNames[operation]
        : [];
      if (names.length) {
        [hookDir] = await query(
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "hooks",
        );
        const p = pathFor(files.paths);
        if (!hookDir || !p.isAbsolute(hookDir)) complete = false;
        else if (hookDir !== "/dev/null") {
          for (const name of names) {
            const file = p.join(hookDir, name);
            try {
              const stat = await files.stat(file);
              if (stat.isDirectory()) complete = false;
              else hooks.push(file);
            } catch (error) {
              if (
                !(
                  error instanceof Error &&
                  "code" in error &&
                  error.code === "ENOENT"
                )
              )
                complete = false;
            }
          }
        }
      }
    }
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
        configured =
          urls.length > 0 &&
          !globals.includes("-c") &&
          !Object.keys(command.gitEnvironment ?? {}).length;
        if (!urls.length) urls = [remote];
        const mirrorKey = `remote.${remote}.mirror`;
        const [mirror] = await query("config", "--bool", "--get", mirrorKey);
        if (mirror === "true") complete = false;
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
  complete &&= !failed;
  const selectors = [...gitMetadataEnvironment].map((k) => overrides[k]);
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        raw,
        selectors,
        repository,
        urls,
        refs,
        settings,
        hookDir,
      ]),
    )
    .digest("hex");
  return {
    operation,
    hooks,
    repository,
    configured,
    urls: urls.map((url) => redactWord(url)),
    localPaths,
    refs,
    fingerprint,
    complete,
  };
}

import { safeGitMetadata, gitMetadataEnvironment } from "../shell/git-args.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sessionGitEnvironment } from "../paths/default-directory.js";
import type { GitReader } from "../sandbox/git.js";
export const readLocalGit: GitReader = async ({ cwd, globals, args, env }) => {
  const [verb, option, ...rest] = args;
  if (
    !(
      (verb === "rev-parse" && option === "--show-toplevel" && !rest.length) ||
      (verb === "symbolic-ref" &&
        option === "--short" &&
        rest.length === 1 &&
        rest[0] === "HEAD") ||
      (verb === "remote" &&
        option === "get-url" &&
        rest.length === 3 &&
        rest[0] === "--push" &&
        rest[1] === "--all" &&
        !rest[2].startsWith("-")) ||
      (verb === "config" &&
        option === "--bool" &&
        rest.length === 2 &&
        rest[0] === "--get" &&
        /^remote\..+\.mirror$/u.test(rest[1])) ||
      (verb === "config" &&
        ["--get", "--get-all"].includes(option) &&
        rest.length === 1 &&
        !rest[0].startsWith("-"))
    )
  )
    throw new Error("Unsupported Git metadata query");
  if (!safeGitMetadata(globals, env)) return [];
  const clean: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
  };
  for (const key of gitMetadataEnvironment) {
    clean[key] = env[key] ?? process.env[key];
  }
  try {
    const { stdout } = await promisify(execFile)(
      "git",
      ["--no-pager", ...globals, ...args],
      {
        cwd,
        env: sessionGitEnvironment(cwd, {
          ...clean,
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
        }),
        timeout: 3000,
        maxBuffer: 128 * 1024,
        windowsHide: true,
      },
    );
    return stdout.trimEnd().split(/\r?\n/u).filter(Boolean);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "number" &&
      (option !== "--bool" || error.code === 1)
    )
      return [];
    throw new Error("Git metadata query failed");
  }
};

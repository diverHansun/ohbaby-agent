import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sessionGitEnvironment } from "../paths/default-directory.js";
import type { GitReader } from "../sandbox/git.js";
export const readLocalGit: GitReader = async ({ cwd, globals, args, env }) => {
  if (!["rev-parse", "symbolic-ref", "remote", "config"].includes(args[0]))
    throw new Error("Unsupported Git metadata query");
  for (let i = 0; i < globals.length; i++) {
    if (
      ["-C", "-c", "--git-dir", "--work-tree", "--config-env"].includes(
        globals[i],
      )
    )
      i++;
    else if (
      !/^(?:--(?:git-dir|work-tree|config-env)=.+|--no-pager|--bare)$/u.test(
        globals[i],
      )
    )
      return [];
  }
  try {
    const { stdout } = await promisify(execFile)(
      "git",
      ["--no-pager", ...globals, ...args],
      {
        cwd,
        env: sessionGitEnvironment(cwd, {
          ...process.env,
          ...env,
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
      typeof error.code === "number"
    )
      return [];
    throw new Error("Git metadata query failed");
  }
};

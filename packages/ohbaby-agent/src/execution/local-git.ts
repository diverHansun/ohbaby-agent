import { execFile } from "node:child_process";
import { sessionGitEnvironment } from "../paths/default-directory.js";
import type { GitReader } from "../sandbox/git.js";
import { gitMetadataEnvironment } from "../shell/git-args.js";
import {
  gitMetadataCommand,
  gitMetadataResult,
  metadataLimit,
  metadataTimeout,
} from "./git-metadata.js";

export const readLocalGit: GitReader = async (query) => {
  const { file, args, cwd, env } = gitMetadataCommand(query);
  const clean: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
  };
  for (const key of gitMetadataEnvironment) clean[key] = process.env[key];
  const { code, stdout, stderr } = await new Promise<{
    code: number;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    execFile(
      file,
      args,
      {
        cwd,
        env: sessionGitEnvironment(cwd, { ...clean, ...env }),
        timeout: metadataTimeout,
        maxBuffer: metadataLimit,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, out, err) => {
        if (
          error &&
          (error.killed || error.signal || typeof error.code !== "number")
        )
          reject(new Error("Git metadata query failed"));
        else
          resolve({ code: Number(error?.code ?? 0), stdout: out, stderr: err });
      },
    );
  });
  return gitMetadataResult(query, code, stdout, stderr);
};

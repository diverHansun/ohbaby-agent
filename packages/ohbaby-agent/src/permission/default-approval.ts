import path from "node:path";
import type { ShellCommandAnalysis } from "../shell/analysis/types.js";

export function isDefaultApprovalCommand(
  command: ShellCommandAnalysis,
  followedByCommand: boolean,
  workdir?: string,
): boolean {
  const [name, ...args] = command.tokens;
  if (command.cwd === undefined || command.root !== name) return false;
  const operand = args.at(-1);
  // Only approve file operands that are represented in the existing path preflight.
  const hasPath =
    !!operand && !operand.startsWith("-") && command.pathArgs.includes(operand);
  // File utilities open .. relative to the physical directory, even after a logical cd.
  if (
    !(name === "cd" && operand === "..") &&
    command.cwd !== "." &&
    operand &&
    /^(?:\.\/)*\.\.(?:\/|$)/u.test(operand)
  )
    return false;
  switch (name) {
    case "pwd":
      return args.length === 0;
    case "cd":
      return (
        followedByCommand &&
        args.length === 1 &&
        hasPath &&
        !operand.startsWith("+")
      );
    case "cat":
      return args.length === 1 && hasPath;
    case "ls":
      return (
        args.length === 0 ||
        (args.length === 1 && (args[0] === "-la" || hasPath)) ||
        (args.length === 2 && args[0] === "-la" && hasPath)
      );
    case "head":
    case "tail":
      return (
        args.length === 3 &&
        args[0] === "-n" &&
        /^\d+$/u.test(args[1]) &&
        hasPath
      );
    case "wc":
      return (
        args[0] === "-l" &&
        (args.length === 1 || (args.length === 2 && hasPath))
      );
    case "git":
      if (
        command.cwd !== "." &&
        (!workdir ||
          path.resolve(workdir, command.cwd) !== path.resolve(workdir))
      )
        return false;
      return (
        args[0] === "status" &&
        (args.length === 1 ||
          (args.length === 2 &&
            (args[1] === "--short" || args[1] === "--porcelain")) ||
          (args.length === 3 &&
            args[1] === "--short" &&
            args[2] === "--branch"))
      );
    default:
      return false;
  }
}

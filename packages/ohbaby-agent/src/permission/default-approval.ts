import { systemQueryName } from "../shell/path-args.js";
import type { ShellCommandAnalysis } from "../shell/analysis/types.js";

export function isDefaultApprovalCommand(
  command: ShellCommandAnalysis,
  followedByCommand: boolean,
  verifiedTargets = false,
): boolean {
  const [program, ...args] = command.tokens;
  const name = verifiedTargets
    ? (systemQueryName(program) ?? program)
    : program;
  if (command.cwd === undefined || command.root !== program) return false;
  if (!verifiedTargets && command.operations?.some((o) => o.redirect))
    return false;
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
      return (
        (args.length === 1 && hasPath) ||
        (args.length === 0 &&
          (command.pipelineId !== undefined ||
            !!command.operations?.some(
              (o) => o.redirect && o.operation === "read",
            )))
      );
    case "ls":
    case "df": {
      const flag = name === "ls" ? /^-(?:l|la)$/u : /^-h$/u;
      return (
        !args.length ||
        (args.length === 1 && (flag.test(args[0]) || hasPath)) ||
        (args.length === 2 && flag.test(args[0]) && hasPath)
      );
    }
    case "free":
      return !args.length || (args.length === 1 && args[0] === "-h");
    case "uname":
      return !args.length || (args.length === 1 && args[0] === "-a");
    case "hostname":
    case "whoami":
    case "uptime":
      return !args.length;
    case "head":
    case "tail":
      return (
        ((args.length === 3 && hasPath) ||
          (args.length === 2 && command.pipelineId !== undefined)) &&
        args[0] === "-n" &&
        /^\d+$/u.test(args[1])
      );
    case "wc":
      return (
        args[0] === "-l" &&
        (args.length === 1 || (args.length === 2 && hasPath))
      );
    default:
      return false;
  }
}

const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--namespace",
  "--super-prefix",
  "--work-tree",
  "-C",
  "-c",
]);
const GIT_GLOBAL_PATH_OPTIONS_WITH_VALUE = new Set([
  "--git-dir",
  "--work-tree",
  "-C",
]);
const GIT_GLOBAL_INLINE_PATH_OPTIONS = new Set(["--exec-path"]);

function optionHasInlineValue(option: string): boolean {
  return option.includes("=");
}

function optionName(option: string): string {
  return option.split("=", 1)[0];
}

function inlineOptionValue(option: string): string | undefined {
  const equalsIndex = option.indexOf("=");
  return equalsIndex > 0 ? option.slice(equalsIndex + 1) : undefined;
}

export function normalizeGitArgs(args: readonly string[]): readonly string[] {
  let index = 0;
  for (; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("-")) break;
    const name = optionName(arg);
    if (GIT_GLOBAL_OPTIONS_WITH_VALUE.has(name)) {
      if (!optionHasInlineValue(arg)) {
        index += 1;
      }
      continue;
    }
    if (arg === "--no-pager" || arg === "--bare") {
      continue;
    }
    break;
  }

  return args.slice(index);
}

export function gitGlobalPathArgs(args: readonly string[]): readonly string[] {
  const paths: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("-")) break;
    const name = optionName(arg);
    const inlineValue = inlineOptionValue(arg);
    if (GIT_GLOBAL_PATH_OPTIONS_WITH_VALUE.has(name)) {
      if (inlineValue !== undefined) {
        paths.push(inlineValue);
        continue;
      }
      if (args[index + 1]) {
        paths.push(args[index + 1]);
        index += 1;
      }
      continue;
    }
    if (GIT_GLOBAL_INLINE_PATH_OPTIONS.has(name) && inlineValue !== undefined) {
      paths.push(inlineValue);
    }
  }

  return paths;
}

export function gitSubcommand(args: readonly string[]): string | undefined {
  return normalizeGitArgs(args)
    .find((arg) => !arg.startsWith("-"))
    ?.toLowerCase();
}

// Only selectors and inert configuration are safe to replay during discovery.
export const gitMetadataEnvironment: ReadonlySet<string> = new Set([
  "HOME",
  "XDG_CONFIG_HOME",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_OBJECT_DIRECTORY",
  "GIT_INDEX_FILE",
]);
export function safeGitMetadata(
  globals: readonly string[],
  env: Readonly<Record<string, string>>,
): boolean {
  if (
    Object.keys(env).some(
      (key) => /^GIT_/iu.test(key) && !gitMetadataEnvironment.has(key),
    )
  )
    return false;
  for (let i = 0; i < globals.length; i++) {
    const option = globals[i];
    if (option === "-c") {
      if (
        !/^(?:push\.default|remote\.pushDefault|branch\..+\.(?:remote|pushRemote|merge)|remote\..+\.(?:url|pushurl|push)|url\..+\.(?:insteadOf|pushInsteadOf))=/iu.test(
          globals[++i] ?? "",
        )
      )
        return false;
    } else if (
      ["-C", "--git-dir", "--work-tree", "--namespace"].includes(option)
    ) {
      if (!globals[++i]) return false;
    } else if (
      !/^(?:--(?:git-dir|work-tree|namespace)=.+|--no-pager|--bare)$/u.test(
        option,
      )
    )
      return false;
  }
  return true;
}

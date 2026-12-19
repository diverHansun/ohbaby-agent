import type { FileRoot } from "ohbaby-sdk";

export interface FileRefScope {
  readonly workspaceDirectory: string | null;
  readonly additionalWorkspaceDirectories?: readonly string[];
  readonly sessionRootPath?: string;
}

export type ResolvedFileRef =
  | {
      readonly kind: "in-root";
      readonly root: FileRoot;
      readonly path: string;
      /** The selected folder an absolute `workspace` path fell in. */
      readonly workspace?: string;
      readonly line?: number;
    }
  | {
      readonly kind: "outside";
      readonly path: string;
      readonly line?: number;
    };

export interface ParsedFileLinkTarget {
  readonly absolute: boolean;
  readonly windowsDrive?: string;
  readonly segments: readonly string[];
  /** Normalized display path (POSIX `/a/b` or Windows `C:/a/b` or relative `a/b`). */
  readonly path: string;
  readonly line?: number;
}

const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/u;
const URI_SCHEME = /^[a-z][a-z0-9+.-]*:/iu;
const COLON_LINE_COL = /^(.+):([1-9]\d*):[1-9]\d*$/u;
const COLON_LINE = /^(.+):([1-9]\d*)$/u;
const HASH_LINE = /^(.+)#L([1-9]\d*)(?:C[1-9]\d*)?$/u;
const INLINE_CODE_FORBIDDEN = /[\s{}<>"'`;=|&*,?]/u;
// Brackets belong to route folders (`app/[id]/page.tsx`); alone they are code.
const BRACKETS = /[()[\]]/u;

// Backtick paths are recognized by name alone, with no existence check, so the
// last segment has to be a file name we know. Markdown links are not limited.
const FILE_EXTENSIONS = new Set(
  (
    "ts tsx js jsx mjs cjs mts cts vue svelte astro py pyi ipynb rb go rs java " +
    "kt kts swift c h cc cpp cxx hpp cs php scala clj ex exs erl hs ml lua " +
    "dart zig sol html htm css scss sass less json jsonc json5 jsonl yaml yml " +
    "toml ini cfg conf xml csv tsv sql graphql gql proto prisma tf gradle " +
    "properties plist lock log sh bash zsh fish ps1 bat md mdx markdown txt " +
    "rst adoc pdf docx xlsx pptx png jpg jpeg gif webp avif bmp svg ico zip " +
    "tar gz tgz patch diff"
  ).split(" "),
);
// Without a folder these read as member access (`console.log`, `mu.lock`).
const NEEDS_FOLDER = new Set(["log", "lock", "patch", "properties"]);
const FILE_NAMES = new Set(
  (
    "CHANGELOG CODEOWNERS Containerfile Dockerfile Gemfile Jenkinsfile " +
    "Justfile LICENSE Makefile Procfile README Rakefile Vagrantfile " +
    "yarn.lock Cargo.lock Gemfile.lock poetry.lock " +
    ".env .gitignore .gitattributes .gitmodules .dockerignore .editorconfig " +
    ".npmrc .npmignore .nvmrc .yarnrc .prettierrc .prettierignore .eslintrc " +
    ".eslintignore .babelrc .bashrc .bash_profile .zshrc .profile"
  ).split(" "),
);

// Written on their own, these name a library or a method, not a file.
const NOT_FILES = new Set(
  (
    "node.js vue.js next.js nuxt.js nest.js react.js express.js three.js " +
    "chart.js d3.js req.json res.json resp.json response.json"
  ).split(" "),
);

function isKnownFileName(name: string, inFolder: boolean): boolean {
  if (FILE_NAMES.has(name) || name.startsWith(".env.")) return true;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  const extension = name.slice(dot + 1).toLowerCase();
  return (
    FILE_EXTENSIONS.has(extension) && (inFolder || !NEEDS_FOLDER.has(extension))
  );
}

function hasControlChar(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Strips a trailing `:line`, `:line:col`, or `#Lline` suffix.
 * Only matches at the end so Windows drive colons (`C:/`) and mid-name `#`
 * (`src/a#b.ts`) stay intact.
 */
function stripLineSuffix(raw: string): {
  readonly target: string;
  readonly line?: number;
} {
  const colon = COLON_LINE_COL.exec(raw) ?? COLON_LINE.exec(raw);
  if (colon) {
    const line = Number.parseInt(colon[2], 10);
    if (Number.isSafeInteger(line) && line >= 1) {
      return { target: colon[1], line };
    }
  }
  const hash = HASH_LINE.exec(raw);
  if (hash) {
    const line = Number.parseInt(hash[2], 10);
    if (Number.isSafeInteger(line) && line >= 1) {
      return { target: hash[1], line };
    }
  }
  return { target: raw };
}

function decodeTarget(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

interface NormalizedAbsolute {
  readonly windowsDrive?: string;
  readonly segments: readonly string[];
  readonly path: string;
}

function normalizeAbsolute(raw: string): NormalizedAbsolute | undefined {
  const unified = raw.replaceAll("\\", "/");
  if (WINDOWS_DRIVE.test(unified)) {
    const drive = unified[0];
    const rest = unified.slice(3);
    const segments: string[] = [];
    for (const part of rest.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") segments.pop();
      else segments.push(part);
    }
    return {
      windowsDrive: drive,
      segments,
      path: `${drive}:/${segments.join("/")}`,
    };
  }
  if (unified.startsWith("/") && !unified.startsWith("//")) {
    const segments: string[] = [];
    for (const part of unified.slice(1).split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") segments.pop();
      else segments.push(part);
    }
    return {
      segments,
      path: `/${segments.join("/")}`,
    };
  }
  return undefined;
}

function normalizeRelative(raw: string): readonly string[] | undefined {
  const unified = raw.replaceAll("\\", "/");
  const segments: string[] = [];
  for (const part of unified.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return undefined;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.length > 0 ? segments : undefined;
}

/**
 * Pure text-only parser for a chat file link target (no scope required).
 * Order (02 Stage 2): strip trailing line -> recognize Windows drive ->
 * reject URI schemes and non-file targets -> normalize `.` / `..`.
 */
export function parseFileLinkTarget(
  raw: string,
): ParsedFileLinkTarget | undefined {
  let text = raw.trim();
  if (text.startsWith("<") && text.endsWith(">")) {
    text = text.slice(1, -1);
  }
  if (
    text === "" ||
    hasControlChar(text) ||
    text.startsWith("#") ||
    text.startsWith("~") ||
    text.startsWith("//") ||
    text.startsWith("\\\\") ||
    text.includes("?")
  ) {
    return undefined;
  }

  const { target, line } = stripLineSuffix(text);
  if (target === "" || target.endsWith("/") || target.endsWith("\\")) {
    return undefined;
  }

  const decoded = decodeTarget(target);
  if (
    decoded === "" ||
    hasControlChar(decoded) ||
    decoded.startsWith("~") ||
    decoded.startsWith("//") ||
    decoded.startsWith("\\\\") ||
    decoded.endsWith("/") ||
    decoded.endsWith("\\")
  ) {
    return undefined;
  }

  const isWinDrive = WINDOWS_DRIVE.test(decoded);
  if (!isWinDrive && URI_SCHEME.test(decoded)) {
    return undefined;
  }

  const absolute = normalizeAbsolute(decoded);
  if (absolute) {
    if (absolute.segments.length === 0) return undefined;
    return {
      absolute: true,
      windowsDrive: absolute.windowsDrive,
      segments: absolute.segments,
      path: absolute.path,
      line,
    };
  }

  const relative = normalizeRelative(decoded);
  if (!relative) return undefined;
  return {
    absolute: false,
    segments: relative,
    path: relative.join("/"),
    line,
  };
}

/** Whether a Markdown link target is a candidate file reference. */
export function isFileLinkTarget(raw: string): boolean {
  return parseFileLinkTarget(raw) !== undefined;
}

/**
 * Whether an inline-code span is a standalone file path (A1/A4):
 * no whitespace or code-syntax punctuation, a valid file target, and a last
 * segment with a known extension or file name. `/help`, `TCP/IP`,
 * `process.env`, `Node.js` and `res.json` stay plain code.
 */
export function isInlineCodeFilePath(raw: string): boolean {
  if (raw === "" || INLINE_CODE_FORBIDDEN.test(raw) || raw.includes("//")) {
    return false;
  }
  const parsed = parseFileLinkTarget(raw);
  if (!parsed) return false;
  const name = parsed.segments[parsed.segments.length - 1];
  const inFolder = parsed.segments.length > 1;
  if (!inFolder && BRACKETS.test(raw)) return false;
  // A folder or a line number says it is a file after all.
  if (NOT_FILES.has(raw.toLowerCase())) return false;
  return isKnownFileName(name, inFolder);
}

function relativeInsideRoot(
  target: ParsedFileLinkTarget,
  rootPath: string,
): { readonly path: string; readonly depth: number } | undefined {
  const root = normalizeAbsolute(rootPath);
  if (!root) return undefined;
  const targetIsWin = target.windowsDrive !== undefined;
  const rootIsWin = root.windowsDrive !== undefined;
  if (targetIsWin !== rootIsWin) return undefined;
  if (
    target.windowsDrive !== undefined &&
    root.windowsDrive !== undefined &&
    target.windowsDrive.toLowerCase() !== root.windowsDrive.toLowerCase()
  ) {
    return undefined;
  }
  if (target.segments.length <= root.segments.length) return undefined;
  for (let index = 0; index < root.segments.length; index++) {
    const left = target.segments[index];
    const right = root.segments[index];
    if (
      targetIsWin ? left.toLowerCase() !== right.toLowerCase() : left !== right
    ) {
      return undefined;
    }
  }
  return {
    path: target.segments.slice(root.segments.length).join("/"),
    depth: root.segments.length,
  };
}

/**
 * Maps a raw file reference target against the root session's file scope (A2).
 * Absolute paths match the longest containing root (Workspace or Session) or
 * become `{ kind: "outside" }`; relative paths resolve from the default root.
 */
export function resolveFileRefTarget(
  raw: string,
  scope: FileRefScope,
): ResolvedFileRef | undefined {
  const parsed = parseFileLinkTarget(raw);
  if (!parsed) return undefined;

  if (!parsed.absolute) {
    const root: FileRoot =
      scope.workspaceDirectory !== null ? "workspace" : "session";
    return {
      kind: "in-root",
      root,
      path: parsed.path,
      ...(parsed.line !== undefined ? { line: parsed.line } : {}),
    };
  }

  let best:
    | {
        readonly root: FileRoot;
        readonly path: string;
        readonly depth: number;
        readonly workspace?: string;
      }
    | undefined;
  // The primary folder first: on a tie (same folder twice) it wins.
  const candidates: readonly {
    readonly root: FileRoot;
    readonly directory: string | null | undefined;
  }[] = [
    { root: "workspace", directory: scope.workspaceDirectory },
    ...(scope.workspaceDirectory === null
      ? []
      : (scope.additionalWorkspaceDirectories ?? []).map((directory) => ({
          root: "workspace" as const,
          directory,
        }))),
    { root: "session", directory: scope.sessionRootPath },
  ];
  for (const candidate of candidates) {
    if (!candidate.directory) continue;
    const match = relativeInsideRoot(parsed, candidate.directory);
    if (!match) continue;
    if (!best || match.depth > best.depth) {
      best = {
        root: candidate.root,
        path: match.path,
        depth: match.depth,
        ...(candidate.root === "workspace" &&
        candidate.directory !== scope.workspaceDirectory
          ? { workspace: candidate.directory }
          : {}),
      };
    }
  }
  if (best) {
    return {
      kind: "in-root",
      root: best.root,
      path: best.path,
      ...(best.workspace === undefined ? {} : { workspace: best.workspace }),
      ...(parsed.line !== undefined ? { line: parsed.line } : {}),
    };
  }
  return {
    kind: "outside",
    path: parsed.path,
    ...(parsed.line !== undefined ? { line: parsed.line } : {}),
  };
}

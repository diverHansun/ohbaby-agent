import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  FILE_ERROR_CODES,
  hasFileControlCharacter,
  type ExternalOpenAppId,
  type ExternalOpenCapabilities,
} from "ohbaby-sdk";
import { fileError } from "./errors.js";

type Platform = ExternalOpenCapabilities["platform"];
type EditorId = "vscode" | "grok-build";

/** A launcher verified on this machine; only `id`/`label` reach the client. */
interface Launcher {
  readonly executable: string;
  /** Arguments for one absolute target path. */
  readonly args: (target: string, isDirectory: boolean) => readonly string[];
  readonly windowsVerbatimArguments?: boolean;
}

interface Detected {
  readonly capabilities: ExternalOpenCapabilities;
  readonly launchers: ReadonlyMap<ExternalOpenAppId, Launcher>;
}

export interface ExternalOpenDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly homeDirectory?: string;
  readonly now?: () => number;
  readonly cacheMs?: number;
  /** Resolves when the path exists with the wanted kind. */
  readonly exists?: (
    target: string,
    kind: "file" | "directory",
  ) => Promise<boolean>;
  readonly isExecutable?: (target: string) => Promise<boolean>;
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ReturnType<typeof nodeSpawn>;
}

const LABELS: Record<EditorId, "VS Code" | "Grok Build"> = {
  vscode: "VS Code",
  "grok-build": "Grok Build",
};

/**
 * macOS bundles and their main executable, newest name first. Cursor was
 * renamed Grok Build in November 2026; an in-place update keeps the old
 * bundle name, so both are recognised. Windows, Linux and the CLI still ship
 * as Cursor.
 */
const MAC_BUNDLES: Record<EditorId, readonly (readonly [string, string])[]> = {
  vscode: [["Visual Studio Code.app", "Code"]],
  "grok-build": [
    ["Grok Build.app", "Grok Build"],
    ["Cursor.app", "Cursor"],
  ],
};
const CLI: Record<EditorId, string> = {
  vscode: "code",
  "grok-build": "cursor",
};
const WINDOWS: Record<EditorId, { folder: string; exe: string }> = {
  vscode: { folder: "Microsoft VS Code", exe: "Code.exe" },
  "grok-build": { folder: "cursor", exe: "Cursor.exe" },
};

async function defaultExists(
  target: string,
  kind: "file" | "directory",
): Promise<boolean> {
  try {
    const stats = await fs.stat(target);
    return kind === "file" ? stats.isFile() : stats.isDirectory();
  } catch {
    return false;
  }
}

async function defaultIsExecutable(target: string): Promise<boolean> {
  try {
    const stats = await fs.stat(target);
    if (!stats.isFile()) return false;
    await fs.access(target, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function absoluteOnPlatform(value: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return path.posix.isAbsolute(value);
  // A single leading slash resolves on the process's current drive.
  return (
    path.win32.isAbsolute(value) && path.win32.parse(value).root.length > 1
  );
}

/**
 * Detects VS Code, Grok Build (formerly Cursor) and the file manager, and
 * launches them with a fixed argument array and `shell: false`. Detection is
 * cached briefly so a newly installed editor appears without restarting the
 * daemon.
 */
export class ExternalOpenService {
  private cache?: { readonly at: number; readonly value: Promise<Detected> };
  private readonly platform: NodeJS.Platform;
  private readonly env: Readonly<NodeJS.ProcessEnv>;
  private readonly home: string;
  private readonly now: () => number;
  private readonly cacheMs: number;
  private readonly exists: NonNullable<ExternalOpenDeps["exists"]>;
  private readonly isExecutable: NonNullable<ExternalOpenDeps["isExecutable"]>;
  private readonly spawnImpl: NonNullable<ExternalOpenDeps["spawn"]>;

  constructor(deps: ExternalOpenDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.env = deps.env ?? process.env;
    this.home = deps.homeDirectory ?? os.homedir();
    this.now = deps.now ?? Date.now;
    this.cacheMs = deps.cacheMs ?? 60_000;
    this.exists = deps.exists ?? defaultExists;
    this.isExecutable = deps.isExecutable ?? defaultIsExecutable;
    this.spawnImpl =
      deps.spawn ??
      ((command, args, options): ReturnType<typeof nodeSpawn> =>
        nodeSpawn(command, [...args], options));
  }

  async capabilities(): Promise<ExternalOpenCapabilities> {
    return (await this.detected()).capabilities;
  }

  /**
   * Launches `target` on an absolute path. `beforeSpawn` runs after every
   * asynchronous lookup, immediately before the process starts.
   */
  async open(input: {
    readonly target: ExternalOpenAppId;
    readonly physicalPath: string;
    readonly isDirectory: boolean;
    readonly beforeSpawn: () => Promise<void>;
  }): Promise<void> {
    const pending = this.detected();
    const launcher = (await pending).launchers.get(input.target);
    if (!launcher) {
      if (this.cache?.value === pending) this.cache = undefined;
      throw fileError(
        FILE_ERROR_CODES.OPEN_TARGET_UNAVAILABLE,
        "This application is not available on this machine",
      );
    }
    if (
      !absoluteOnPlatform(input.physicalPath, this.platform) ||
      hasFileControlCharacter(input.physicalPath) ||
      (this.platform === "win32" && input.physicalPath.includes('"'))
    )
      throw fileError(
        FILE_ERROR_CODES.INVALID_FILE_PATH,
        "This path cannot be passed to an external application",
      );
    const args = launcher.args(input.physicalPath, input.isDirectory);
    await input.beforeSpawn();
    try {
      await new Promise<void>((resolve, reject) => {
        const child = this.spawnImpl(launcher.executable, args, {
          shell: false,
          detached: true,
          stdio: "ignore",
          windowsHide: false,
          ...(launcher.windowsVerbatimArguments
            ? { windowsVerbatimArguments: true }
            : {}),
        });
        child.once("error", reject);
        if (
          this.platform === "darwin" &&
          launcher.executable === "/usr/bin/open"
        ) {
          // open exits after Launch Services accepts or rejects the request.
          child.once("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error("macOS open failed"));
          });
          return;
        }
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
    } catch {
      if (this.cache?.value === pending) this.cache = undefined;
      throw fileError(
        FILE_ERROR_CODES.OPEN_TARGET_UNAVAILABLE,
        "Could not start the selected application",
      );
    }
  }

  private detected(): Promise<Detected> {
    const now = this.now();
    if (this.cache && now - this.cache.at < this.cacheMs)
      return this.cache.value;
    const value = this.detect();
    this.cache = { at: now, value };
    value.catch(() => {
      if (this.cache?.value === value) this.cache = undefined;
    });
    return value;
  }

  private async detect(): Promise<Detected> {
    const platform: Platform =
      this.platform === "darwin" || this.platform === "win32"
        ? this.platform
        : "linux";
    const launchers = new Map<ExternalOpenAppId, Launcher>();
    for (const id of ["vscode", "grok-build"] as const) {
      const launcher = await this.detectEditor(platform, id);
      if (launcher) launchers.set(id, launcher);
    }
    const reveal = await this.detectReveal(platform);
    if (reveal) launchers.set("reveal", reveal.launcher);
    return {
      launchers,
      capabilities: {
        platform,
        editors: (["vscode", "grok-build"] as const)
          .filter((id) => launchers.has(id))
          .map((id) => ({ id, label: LABELS[id] })),
        revealLabel: reveal?.label ?? null,
      },
    };
  }

  /** Absolute executables named `name` on PATH, in PATH order. */
  private async onPath(names: readonly string[]): Promise<string[]> {
    const api = this.platform === "win32" ? path.win32 : path.posix;
    const delimiter = this.platform === "win32" ? ";" : ":";
    const found: string[] = [];
    for (const directory of (this.env.PATH ?? this.env.Path ?? "").split(
      delimiter,
    )) {
      if (!directory || !absoluteOnPlatform(directory, this.platform)) continue;
      for (const name of names) {
        const candidate = api.join(directory, name);
        if (
          this.platform === "win32"
            ? await this.exists(candidate, "file")
            : await this.isExecutable(candidate)
        )
          found.push(candidate);
      }
    }
    return found;
  }

  private async detectEditor(
    platform: Platform,
    id: EditorId,
  ): Promise<Launcher | undefined> {
    if (platform === "darwin") {
      if (await this.isExecutable("/usr/bin/open")) {
        for (const [bundle, main] of MAC_BUNDLES[id])
          for (const parent of [
            "/Applications",
            path.posix.join(this.home, "Applications"),
          ]) {
            const app = path.posix.join(parent, bundle);
            const macOS = path.posix.join(app, "Contents", "MacOS");
            // Older Electron builds use Electron as their bundle executable.
            if (
              (await this.isExecutable(path.posix.join(macOS, main))) ||
              (await this.isExecutable(path.posix.join(macOS, "Electron")))
            ) {
              return {
                executable: "/usr/bin/open",
                args: (target) => ["-a", app, target],
              };
            }
          }
      }
      const binary = (await this.onPath([CLI[id]]))[0];
      return binary
        ? { executable: binary, args: (target) => ["--", target] }
        : undefined;
    }
    if (platform === "win32") {
      const api = path.win32;
      const { folder, exe } = WINDOWS[id];
      const candidates = [
        this.env.LOCALAPPDATA &&
          api.join(this.env.LOCALAPPDATA, "Programs", folder, exe),
        this.env.ProgramFiles && api.join(this.env.ProgramFiles, folder, exe),
      ];
      candidates.push(...(await this.onPath([exe])));
      // `code.cmd` cannot start with shell: false; use the Code.exe it wraps.
      for (const script of await this.onPath([`${CLI[id]}.cmd`]))
        candidates.push(api.join(api.dirname(api.dirname(script)), exe));
      for (const candidate of candidates)
        if (
          candidate &&
          absoluteOnPlatform(candidate, this.platform) &&
          (await this.isExecutable(candidate))
        )
          return { executable: candidate, args: (target) => ["--", target] };
      return undefined;
    }
    const binary = (await this.onPath([CLI[id]]))[0];
    if (!binary) return undefined;
    // Preserve the launcher name: multi-call binaries such as snap dispatch by argv[0].
    return { executable: binary, args: (target) => ["--", target] };
  }

  private async detectReveal(
    platform: Platform,
  ): Promise<{ launcher: Launcher; label: string } | undefined> {
    if (platform === "darwin")
      return (await this.isExecutable("/usr/bin/open"))
        ? {
            label: "Show in Finder",
            launcher: {
              executable: "/usr/bin/open",
              args: (target, isDirectory) =>
                isDirectory ? [target] : ["-R", target],
            },
          }
        : undefined;
    if (platform === "win32") {
      const root = this.env.SystemRoot ?? this.env.windir ?? "C:\\Windows";
      const explorer = path.win32.join(root, "explorer.exe");
      return absoluteOnPlatform(explorer, this.platform) &&
        (await this.isExecutable(explorer))
        ? {
            label: "Show in Explorer",
            launcher: {
              executable: explorer,
              windowsVerbatimArguments: true,
              args: (target, isDirectory) =>
                isDirectory ? [`"${target}"`] : [`/select,"${target}"`],
            },
          }
        : undefined;
    }
    if (!this.env.DISPLAY && !this.env.WAYLAND_DISPLAY) return undefined;
    const opener = (await this.onPath(["xdg-open"]))[0];
    return opener
      ? {
          label: "Open Containing Folder",
          launcher: {
            executable: opener,
            args: (target, isDirectory) => [
              isDirectory ? target : path.posix.dirname(target),
            ],
          },
        }
      : undefined;
  }
}

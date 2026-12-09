import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  isDefaultDirectory,
  resolveOhbabyHome,
  resolveProjectOhbabyRoot,
} from "../../paths/index.js";
import { getModelJsonPath } from "./loaders.js";
import { getGlobalEnvPath } from "../../utils/project-env.js";
import { getSearchJsonPath } from "../tools/search/loaders.js";
import { getHistoryJsonPath } from "../tools/history/paths.js";

// Coordination is process-local. Atomic file replacement protects each file;
// cross-process writers and crashes across two files are not transactions.
const queues = new Map<string, Promise<void>>();
const heldPaths = new AsyncLocalStorage<{ key: string; active: boolean }>();
const inconsistentPaths = new Set<string>();

export async function coordinateModelConfig<T>(
  _path: string | undefined,
  work: () => Promise<T>,
): Promise<T> {
  // Every model path can share the global secret file. One publication queue
  // also covers search and rollback; path-specific queues can lose saved keys.
  const key = "settings-publication";
  const held = heldPaths.getStore();
  if (held?.key === key && held.active) return work();
  const previous = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((done) => {
    release = done;
  });
  queues.set(key, current);
  await previous;
  const token = { key, active: true };
  try {
    return await heldPaths.run(token, work);
  } finally {
    token.active = false;
    release();
    if (queues.get(key) === current) queues.delete(key);
  }
}

export function markModelConfigInconsistent(path: string): void {
  inconsistentPaths.add(resolve(path));
}
export function markModelConfigConsistent(path: string): void {
  inconsistentPaths.delete(resolve(path));
}
export function assertModelConfigConsistent(path = getModelJsonPath()): void {
  if (inconsistentPaths.has(resolve(path))) {
    throw new Error(
      "Model configuration was partially saved and rollback failed; save a repaired configuration before starting new work.",
    );
  }
}
export async function readOptionalConfigFile(
  path: string,
): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
export function modelConfigVersion(
  modelPath = getModelJsonPath(),
  envPath = getGlobalEnvPath(),
): Promise<string> {
  return coordinateModelConfig(modelPath, async () => {
    assertModelConfigConsistent(modelPath);
    const [model, env] = await Promise.all([
      readOptionalConfigFile(modelPath),
      readOptionalConfigFile(envPath),
    ]);
    return createHash("sha256")
      .update(JSON.stringify([model, env]))
      .digest("hex");
  });
}

export type SettingsDomain =
  | "model"
  | "env"
  | "search"
  | "history"
  | "mcp"
  | "agents"
  | "skills";
export type SettingsConfigVersions = Readonly<Record<SettingsDomain, string>>;

export function settingsConfigVersion(
  projectDirectory?: string | null,
): Promise<SettingsConfigVersions> {
  return coordinateModelConfig(undefined, async () => {
    assertModelConfigConsistent();
    const globalRoot = resolveOhbabyHome();
    const projectRoot =
      projectDirectory && !isDefaultDirectory(projectDirectory)
        ? resolveProjectOhbabyRoot(projectDirectory)
        : null;
    const hash = (values: readonly (string | undefined)[]): string =>
      createHash("sha256").update(JSON.stringify(values)).digest("hex");
    const layered = async (directory: string): Promise<string> =>
      hash(
        await Promise.all([
          readOptionalConfigFile(join(globalRoot, directory, "settings.json")),
          projectRoot === null
            ? Promise.resolve(undefined)
            : readOptionalConfigFile(
                join(projectRoot, directory, "settings.json"),
              ),
        ]),
      );
    const [model, env, search, history, mcp, agents, skills] =
      await Promise.all([
        readOptionalConfigFile(getModelJsonPath()).then((value) =>
          hash([value]),
        ),
        readOptionalConfigFile(getGlobalEnvPath()).then((value) =>
          hash([value]),
        ),
        readOptionalConfigFile(getSearchJsonPath()).then((value) =>
          hash([value]),
        ),
        readOptionalConfigFile(getHistoryJsonPath()).then(
          (value) => hash([value]),
          // An optional tool must not block admission. The runtime loader
          // logs the read failure and leaves recall disabled.
          () => "unreadable",
        ),
        layered("mcp"),
        layered("agents"),
        layered("skills"),
      ]);
    return { model, env, search, history, mcp, agents, skills };
  });
}

/** Network callbacks must not inherit reentrant publication ownership. */
export function outsideModelConfigCoordination<T>(work: () => T): T {
  return heldPaths.exit(work);
}

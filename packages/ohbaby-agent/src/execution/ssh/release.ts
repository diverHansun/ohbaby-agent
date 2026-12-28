import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { unpackedPath } from "../../utils/paths.js";

const version = z
  .string()
  .regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/u);
export function compareVersions(a: string, b: string): number {
  const x = version.parse(a).split(".").map(Number);
  const y = version.parse(b).split(".").map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}
export const artifact = z.object({
  platform: z.enum(["linux", "darwin", "win32"]),
  arch: z.enum(["x64", "arm64"]),
  path: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type Artifact = z.infer<typeof artifact>;
export interface Release {
  version: string;
  targets: Artifact[];
  root: string;
}
export function binaryName(platform: string): string {
  return platform === "win32" ? "ohbaby-exec.exe" : "ohbaby-exec";
}
export function readRelease(
  root = unpackedPath(
    dirname(createRequire(import.meta.url).resolve("ohbaby-exec/package.json")),
  ),
): Release {
  const data = z
    .object({ version, targets: z.array(artifact).min(1).max(4) })
    .parse(
      JSON.parse(readFileSync(join(root, "bin", "manifest.json"), "utf8")),
    );
  const seen = new Set<string>();
  for (const item of data.targets) {
    const key = item.platform + "-" + item.arch;
    if (
      seen.has(key) ||
      item.path !== "bin/" + key + "/" + binaryName(item.platform)
    )
      throw new Error("Invalid release path");
    seen.add(key);
  }
  return { ...data, root };
}

const copyId = z.string().regex(/^[a-f0-9]{32}$/u);
const copy = artifact.extend({ id: copyId, version }).strict();
export type Copy = z.infer<typeof copy>;
const record = z
  .object({
    format: z.literal(1),
    current: copy.nullable(),
    previous: copy.nullable(),
    pendingCleanup: z.array(copyId),
  })
  .strict();
export type Installation = z.infer<typeof record>;

export function readInstallation(
  text: string,
  target: Pick<Artifact, "platform" | "arch">,
): Installation {
  if (!text)
    return { format: 1, current: null, previous: null, pendingCleanup: [] };
  const result = record.parse(JSON.parse(text));
  const ids = new Set(result.pendingCleanup);
  if (
    (!result.current && result.previous) ||
    ids.size !== result.pendingCleanup.length
  )
    throw new Error("Duplicate cleanup entry");
  for (const entry of [result.current, result.previous]) {
    if (!entry) continue;
    if (
      entry.platform !== target.platform ||
      entry.arch !== target.arch ||
      ids.has(entry.id) ||
      entry.path !== "copies/" + entry.id + "/" + binaryName(entry.platform)
    )
      throw new Error("Invalid installed copy");
    ids.add(entry.id);
  }
  return result;
}

export function makeCopy(item: Artifact, version: string): Copy {
  const id = randomBytes(16).toString("hex");
  return {
    ...item,
    version,
    id,
    path: "copies/" + id + "/" + binaryName(item.platform),
  };
}

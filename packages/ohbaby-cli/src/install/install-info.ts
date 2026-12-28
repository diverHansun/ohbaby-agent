import { realpathSync } from "node:fs";
// eslint-disable-next-line no-restricted-imports -- Audited light entry: path rules only, without the agent runtime.
import { resolveOhbabyHome } from "ohbaby-agent/home";
import { getCliPackageVersion } from "../package-version.js";
import { detectInstallMethod } from "./install-method.js";

/** Printed as JSON by --install-info for the desktop app. Paths are real paths. */
export interface InstallInfo {
  readonly kind: "script" | "npm" | "other";
  readonly version: string;
  /** Architecture of the Node running this CLI. */
  readonly arch: string;
  /** Present only for installations made by the official scripts. */
  readonly installDir?: string;
  /** The data directory shared with the app, not the user's home directory. */
  readonly home: string;
}

function realHome(): string {
  const home = resolveOhbabyHome();
  try {
    return realpathSync.native(home);
  } catch (error) {
    // Nothing has created it yet.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return home;
    throw error;
  }
}

/** Reads the installation without changing it or loading the agent runtime. */
export function readInstallInfo(
  method = detectInstallMethod(),
  version = getCliPackageVersion(),
): InstallInfo {
  return {
    kind: method.kind,
    version,
    arch: process.arch,
    ...(method.kind === "script" ? { installDir: method.installDir } : {}),
    home: realHome(),
  };
}

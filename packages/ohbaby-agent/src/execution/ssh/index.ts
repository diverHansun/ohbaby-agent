import { SshConnections } from "./connections.js";
import { bundled, prepareExecutor } from "./deploy.js";
import type { SshIdentity, SshTarget } from "./target.js";
export { listTargets, type SshIdentity, type SshTarget } from "./target.js";
export { SshLoginError } from "./identity.js";
export { PreparationError } from "./preparation.js";
export type { SshLease, CheckAccess } from "./connections.js";

// The host owns a single pool. Creating it never reads a package or opens SSH.
let lastVersion: string | undefined;
export const connections = new SshConnections({
  version: (): string => {
    // Keep healthy channels during an in-place package update. Fresh
    // preparations always read and validate the actual package again.
    try {
      lastVersion = bundled().version;
    } catch (error) {
      if (!lastVersion) throw error;
    }
    return lastVersion;
  },
  prepare: (
    target,
    signal,
    check,
    started,
  ): ReturnType<typeof prepareExecutor> =>
    prepareExecutor(target, signal, check, undefined, undefined, started),
});

export function testLogin(
  target: SshTarget,
  signal?: AbortSignal,
): Promise<SshIdentity> {
  return connections.testLogin(target, signal);
}

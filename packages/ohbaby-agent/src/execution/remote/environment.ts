import type {
  ExecutionCapabilities,
  ReadTarget,
  FileWriteScope,
} from "../types.js";
import { ExecError, type ExecClient } from "./client.js";
import { remoteFiles } from "./files.js";
import { remoteProcess } from "./process.js";
import { remoteSearch } from "./search.js";

export interface RemoteBinding {
  readonly fsId: string;
  readonly workspace?: string;
  readonly workspaceGrant?: string;
  readonly root: string;
  readonly scratch?: string;
  readonly write?: FileWriteScope;
  readonly planningWrite?: boolean;
  readonly read?: "metadata" | ReadTarget;
  /** Only the Shell admission path can supply a separately approved cwd. */
  readonly handoffShell?: () => void;
  /** Choose only between the authorized workspace and this turn's scratch. */
  readonly rootFor?: (path: string) => string;
  readonly ensureScratch?: () => Promise<string>;
  readonly revoked?: AbortSignal;
  readonly disconnected?: AbortSignal;
  readonly check?: () => void;
  readonly retain?: ExecutionCapabilities["retain"];
}

// The connection is shared, but the authorized root belongs to this invocation.
// The caller owns the lease and combines these capabilities with its boundary.
export function remoteExecution(
  client: ExecClient,
  binding: RemoteBinding,
): ExecutionCapabilities {
  const { root, fsId, retain, check, revoked } = binding;
  return {
    fs: remoteFiles(client, binding),
    bindWrite:
      binding.read === "metadata"
        ? (write): ExecutionCapabilities["fs"] =>
            remoteFiles(client, {
              ...binding,
              write,
              check: write.assertCurrent,
            })
        : undefined,
    bindRead:
      binding.read === "metadata"
        ? (read): Pick<ExecutionCapabilities, "fs" | "search"> => ({
            fs: remoteFiles(client, { ...binding, read }),
            search: remoteSearch(client, { ...binding, read }),
          })
        : undefined,
    process: remoteProcess(client, binding),
    search: remoteSearch(client, binding),
    workspaces: () => [{ fsId, path: root }],
    retain:
      retain &&
      ((): (() => void | Promise<void>) => {
        check?.();
        if (revoked?.aborted)
          throw new ExecError(
            "CANCELLED",
            "Remote binding no longer available",
          );
        return retain();
      }),
  };
}

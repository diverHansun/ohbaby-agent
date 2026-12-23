import { randomInt } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { copyScript, inspectScript } from "./bootstrap.js";
import type { CheckAccess, PreparedConnection } from "./connections.js";
import {
  Preparation,
  PreparationError,
  type Connection,
} from "./preparation.js";
import {
  compareVersions,
  makeCopy,
  readInstallation,
  readRelease,
  type Artifact,
  type Copy,
  type Installation,
  type Release,
} from "./release.js";
import type { SshTarget } from "./target.js";

const reply = z.object({ status: z.enum(["ok", "changed", "busy"]) }).strict();
type Device = Pick<Artifact, "platform" | "arch">;
export interface MemoryLimits {
  minimumKiB: number;
  recommendedKiB: number;
}

export function preflight(
  header: string,
  warnings: Set<string>,
  limits?: MemoryLimits,
): Device {
  const [system, cpu, mem] = header.trim().split(" ");
  const arch = /^(x86_64|AMD64)$/.test(cpu)
    ? "x64"
    : /^(aarch64|arm64|ARM64)$/.test(cpu)
      ? "arm64"
      : null;
  const platform =
    system === "Linux"
      ? "linux"
      : system === "Darwin"
        ? "darwin"
        : system === "Windows"
          ? "win32"
          : null;
  if (
    !arch ||
    !platform ||
    (platform === "win32" && arch !== "x64") ||
    (platform === "darwin" && arch !== "arm64")
  )
    throw new PreparationError(
      "preflight",
      "UNSUPPORTED",
      "Unsupported executor platform or architecture",
    );
  if (!/^\d+$/.test(mem))
    warnings.add("Available memory could not be estimated.");
  else if (limits && Number(mem) < limits.minimumKiB)
    throw new PreparationError(
      "preflight",
      "LOW_MEMORY",
      "Not enough memory. Free memory or use ordinary SSH.",
    );
  else if (limits && Number(mem) < limits.recommendedKiB)
    warnings.add("Available memory is low.");
  return { arch, platform };
}

function damaged(error: unknown): boolean {
  return (
    error instanceof PreparationError &&
    ["ABSENT", "DAMAGED", "UNAVAILABLE"].includes(error.code)
  );
}

function missingArtifact(error: PreparationError): boolean {
  return (
    error.code === "EXEC_TARGET_MISSING" || error.code === "EXEC_BINARY_MISSING"
  );
}

export function bundled(root?: string): Release {
  try {
    return readRelease(root);
  } catch {
    throw new PreparationError(
      "deploy",
      "EXEC_MANIFEST_INVALID",
      "Missing or invalid ohbaby-exec manifest",
    );
  }
}

export async function prepareExecutor(
  target: SshTarget,
  signal: AbortSignal,
  checkAccess: CheckAccess,
  root?: string,
  limits?: MemoryLimits,
  started = performance.now(),
): Promise<PreparedConnection> {
  const prep = new Preparation(target, signal, checkAccess, started);
  let delivered = false;
  try {
    const identity = await prep.login();
    const release = bundled(root);
    const deployment = new Deployment(prep, release, limits);
    const connection = await deployment.connect();
    prep.check();
    checkAccess(identity);
    prep.check();
    delivered = true;
    return {
      ...connection,
      identity,
      checkedVersion: release.version,
      warnings: [...deployment.warnings],
    };
  } catch (error) {
    throw prep.error(error);
  } finally {
    await prep.finish(delivered);
  }
}

class Deployment {
  readonly warnings = new Set<string>();
  private device?: Device;
  private local?: Artifact;
  constructor(
    private readonly prep: Preparation,
    private readonly release: Release,
    private readonly limits?: MemoryLimits,
  ) {}

  private async inspect(): Promise<Installation> {
    this.prep.stage = "preflight";
    const text = await this.prep.run(
      inspectScript(this.prep.windows),
      undefined,
      1024 * 1024 + 256,
    );
    const line = text.indexOf("\n");
    if (line < 0) throw new PreparationError("preflight", "INVALID_OUTPUT");
    const device = preflight(text.slice(0, line), this.warnings, this.limits);
    if (
      (device.platform === "win32") !== this.prep.windows ||
      (this.device &&
        (device.platform !== this.device.platform ||
          device.arch !== this.device.arch))
    )
      throw new PreparationError("preflight", "MISMATCH");
    this.device = device;
    this.local = this.release.targets.find(
      (t) => t.platform === device.platform && t.arch === device.arch,
    );
    this.prep.stage = "deploy";
    try {
      return readInstallation(text.slice(line + 1), device);
    } catch {
      throw new PreparationError(
        "deploy",
        "INVALID_RECORD",
        "Cannot safely read the installed executor record",
      );
    }
  }

  private trusted(item: Copy): boolean {
    return (
      !this.local ||
      item.version !== this.release.version ||
      item.sha256 === this.local.sha256
    );
  }
  private async healthy(item: Copy | null): Promise<Copy | null> {
    if (!item || !this.trusted(item)) return null;
    try {
      await this.prep.run(copyScript(item, "verify"));
      return item;
    } catch (error) {
      if (damaged(error)) return null;
      throw error;
    }
  }

  private async maintain(
    item: Copy,
    action: object,
  ): Promise<"ok" | "busy" | "changed"> {
    this.prep.stage = "deploy";
    const text = await this.prep.run(
      copyScript(item, "maintain"),
      JSON.stringify(action),
    );
    return reply.parse(JSON.parse(text)).status;
  }
  private async upload(): Promise<Copy> {
    this.prep.stage = "deploy";
    if (!this.local || !this.device)
      throw new PreparationError(
        "deploy",
        "EXEC_TARGET_MISSING",
        "No bundled executor for " +
          (this.device?.platform ?? "unknown") +
          "-" +
          (this.device?.arch ?? "unknown"),
      );
    const file = join(this.release.root, this.local.path);
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile())
      throw new PreparationError(
        "deploy",
        "EXEC_BINARY_MISSING",
        "Missing " + this.local.path,
      );
    const item = makeCopy(this.local, this.release.version);
    await this.prep.run(copyScript(item, "upload", info.size), { file });
    return item;
  }
  private async fallback(
    previous: Copy | null,
    protocol = false,
  ): Promise<Connection> {
    this.warnings.add("Using a compatible executor for this connection only.");
    const same = this.local && previous?.version === this.release.version;
    if (same && (await this.healthy(previous)))
      return this.prep.start(previous);
    try {
      const candidate = await this.upload();
      // Exit 46 means no registration happened. Retry this exact copy,
      // under the original preparation deadline, without another upload.
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.prep.start(candidate, true);
        } catch (error) {
          const busy =
            error instanceof PreparationError && error.code === "LOCK_BUSY";
          if (busy && attempt < 3) {
            await delay(100);
            this.prep.check();
            continue;
          }
          if (busy || damaged(error))
            await this.prep.run(copyScript(candidate, "discard"));
          throw error;
        }
      }
    } catch (error) {
      if (
        !protocol &&
        error instanceof PreparationError &&
        missingArtifact(error) &&
        previous &&
        (await this.healthy(previous))
      )
        return this.prep.start(previous);
      throw error;
    }
  }

  private async publish(
    record: Installation,
    keep: Copy | null,
  ): Promise<void> {
    const candidate = await this.upload();
    // Never issue a business request on a trial connection.
    await this.inspect();
    let trial: Connection;
    try {
      trial = await this.prep.start(candidate);
    } catch (error) {
      // These refusals happen before the executable takes ownership. A
      // transport error or missing handshake cannot establish that fact.
      if (damaged(error)) await this.prep.run(copyScript(candidate, "discard"));
      throw error;
    }
    await trial.client.close();
    await this.prep.wait(trial.closed);
    const request = {
      op: "publish",
      candidate,
      current: record.current?.id ?? null,
      previous: record.previous?.id ?? null,
      keep: keep?.id ?? null,
    };
    for (;;) {
      const result = await this.maintain(candidate, request);
      if (result === "ok") return;
      if (result === "changed") {
        // The CAS explicitly declined this unique copy. A lost reply, by
        // contrast, must leave the files untouched until the next inspection.
        await this.prep.run(copyScript(candidate, "discard"));
        return;
      }
      await delay(75);
      this.prep.check();
    }
  }

  async connect(): Promise<Connection> {
    let reselected = false;
    for (;;) {
      const record = await this.inspect();
      const { current, previous } = record;
      const cmp = current
        ? compareVersions(current.version, this.release.version)
        : -1;
      if (current && cmp >= 0 && this.trusted(current)) {
        try {
          // Do bounded cleanup on fresh connections, never wait on a busy copy.
          const pending = record.pendingCleanup;
          const start = pending.length > 2 ? randomInt(pending.length) : 0;
          for (let i = 0; i < Math.min(2, pending.length); i++) {
            const id = pending[(start + i) % pending.length];
            try {
              await this.maintain(current, { op: "collect", id });
            } catch (error) {
              if (
                !(
                  error instanceof PreparationError &&
                  error.stage === "deploy" &&
                  error.code === "FAILED"
                )
              )
                throw error;
              this.warnings.add("An unused executor could not be removed.");
            }
          }
          return await this.prep.start(current);
        } catch (error) {
          if (
            error instanceof PreparationError &&
            error.code === "PROTOCOL_MISMATCH" &&
            cmp > 0
          )
            return this.fallback(previous, true);
          if (!(error instanceof PreparationError)) throw error;
          // A concurrent collector can win after the shell digest check but
          // before exec or before the managed process takes its usage lock.
          let absent = error.code === "ABSENT";
          if (
            error.stage === "start" &&
            ["UNAVAILABLE", "FAILED"].includes(error.code)
          ) {
            try {
              await this.prep.run(copyScript(current, "verify"));
            } catch (verify) {
              if (!damaged(verify)) throw verify;
              absent =
                verify instanceof PreparationError && verify.code === "ABSENT";
            }
          }
          if (absent) {
            const latest = await this.inspect();
            if (
              latest.current?.id !== current.id &&
              latest.previous?.id !== current.id &&
              !latest.pendingCleanup.includes(current.id)
            ) {
              if (reselected) throw error;
              reselected = true;
              continue;
            }
          }
          if (!damaged(error)) throw error;
          if (cmp > 0) return this.fallback(previous);
        }
      }
      const old = cmp < 0 ? await this.healthy(current) : null;
      const keep = old ?? (await this.healthy(previous));
      try {
        await this.publish(record, keep);
      } catch (error) {
        if (
          !(error instanceof PreparationError) ||
          (!damaged(error) && !missingArtifact(error))
        )
          throw error;
        if (!keep) throw error;
        this.warnings.add(
          "Upgrade failed. Using verified executor " + keep.version + ".",
        );
        return this.prep.start(keep);
      }
      // Always re-read after publication, including a competing successful repair.
    }
  }
}

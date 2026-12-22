import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SshLoginError } from "./identity.js";
import { identify, openVerified, type VerifiedChannel } from "./openssh.js";
import type { SshIdentity, SshTarget } from "./target.js";
import { ExecClient, ExecError } from "../remote/client.js";
import type { Copy } from "./release.js";
import { copyScript } from "./bootstrap.js";

type Stage = "login" | "preflight" | "deploy" | "start" | "handshake";
export class PreparationError extends Error {
  constructor(
    readonly stage: Stage,
    readonly code = "FAILED",
    message = "SSH " + stage + " failed",
  ) {
    super(message);
    this.name = "PreparationError";
  }
}

export interface Connection {
  client: ExecClient;
  closed: Promise<void>;
}

// One clock covers all preparation steps. Only streaming to the verified
// upload pipe pauses the shorter clock, never the wall-clock budget.
export class Preparation {
  private readonly expiry = new AbortController();
  private readonly total: number;
  private deadline: number;
  private timer?: NodeJS.Timeout;
  private channel?: VerifiedChannel;
  private readonly signal: AbortSignal;
  private readonly cancel = (): void => {
    void this.channel?.close();
  };
  private bound?: SshTarget & { expectedIdentity: SshIdentity };
  windows = false;
  stage: Stage = "login";
  constructor(
    private readonly target: SshTarget,
    private readonly caller: AbortSignal,
    private readonly checkAccess: (identity: SshIdentity) => void,
    started = performance.now(),
  ) {
    this.total = started + 300_000;
    this.deadline = started + 60_000;
    this.signal = AbortSignal.any([caller, this.expiry.signal]);
    this.signal.addEventListener("abort", this.cancel);
    this.schedule(this.deadline);
  }

  private schedule(until: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.expiry.abort();
      },
      Math.min(this.total, until) - performance.now(),
    );
  }
  check(): void {
    if (this.caller.aborted)
      throw new PreparationError(this.stage, "CANCELLED");
    if (
      this.expiry.signal.aborted ||
      performance.now() >= Math.min(this.deadline, this.total)
    )
      throw new PreparationError(this.stage, "TIMEOUT");
  }
  async login(): Promise<SshIdentity> {
    this.check();
    const { identity, windows } = await identify(this.target, this.signal);
    this.check();
    this.checkAccess(identity);
    this.bound = { ...this.target, expectedIdentity: identity };
    this.windows = windows;
    return identity;
  }
  private async open(script: string): Promise<VerifiedChannel> {
    this.check();
    if (!this.bound) throw new PreparationError("login");
    this.channel = await openVerified(
      this.bound,
      this.windows,
      script,
      this.signal,
      this.checkAccess,
    );
    this.check();
    return this.channel;
  }
  async wait<T>(pending: Promise<T>): Promise<T> {
    const { signal } = this;
    this.check();
    let cancel = (): void => undefined;
    const interrupted = new Promise<never>((_, reject) => {
      cancel = (): void => {
        reject(new PreparationError(this.stage, "CANCELLED"));
      };
      signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      return await Promise.race([pending, interrupted]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  // Ignore EPIPE only when the remote already provided a specific refusal.
  async run(
    script: string,
    input?: { file: string } | string,
    limit = 4096,
  ): Promise<string> {
    const ch = await this.open(script);
    const send = async (): Promise<void> => {
      if (input === undefined) {
        ch.writable.end();
        return;
      }
      const upload = typeof input === "object";
      const start = performance.now();
      if (upload) this.schedule(this.total);
      try {
        await pipeline(
          upload ? createReadStream(input.file) : Readable.from([input]),
          ch.writable,
          { signal: this.signal },
        );
      } finally {
        if (upload) {
          this.deadline += performance.now() - start;
          this.schedule(this.deadline);
        }
      }
    };
    const receive = async (): Promise<string> => {
      let bytes = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of ch.readable) {
        if (!Buffer.isBuffer(chunk) || (bytes += chunk.length) > limit)
          throw new PreparationError(this.stage, "INVALID_OUTPUT");
        chunks.push(chunk);
      }
      return new TextDecoder("utf8", { fatal: true }).decode(
        Buffer.concat(chunks),
      );
    };
    try {
      if (typeof input === "object") {
        // The target checks space and opens the temporary file before accepting any bytes.
        let ack: unknown;
        for await (const byte of ch.readable.iterator({
          destroyOnReturn: false,
        })) {
          ack = byte;
          break;
        }
        if (ack === undefined) throw this.exitError(await this.wait(ch.exited));
        if (!Buffer.isBuffer(ack) || !ack.equals(Buffer.from("1")))
          throw new PreparationError("deploy", "INVALID_OUTPUT");
        this.check();
      }
      const [sent, text, code] = await this.wait(
        Promise.all([
          send().then(
            () => true,
            () => false,
          ),
          receive(),
          ch.exited,
        ]),
      );
      this.check();
      if (code !== 0) throw this.exitError(code);
      if (!sent) throw new PreparationError(this.stage);
      return text;
    } finally {
      await ch.close();
      this.channel = undefined;
    }
  }

  private exitError(code: number | null): PreparationError {
    if (code === 42)
      return new PreparationError(
        "preflight",
        "NO_SPACE",
        "Not enough disk space for the executor",
      );
    if (code === 40)
      return new PreparationError(
        "preflight",
        "UNSUPPORTED",
        "Check the installation directory and SHA-256 support",
      );
    if (code === 41) return new PreparationError("deploy", "INVALID_RECORD");
    if (code === 43 || code === 44)
      return new PreparationError(
        this.stage,
        code === 44 ? "ABSENT" : "DAMAGED",
      );
    if (code === 45 || code === 126 || code === 127)
      return new PreparationError("start", "UNAVAILABLE");
    if (code === 255 || code === null)
      return new PreparationError(this.stage, "DISCONNECTED");
    return new PreparationError(this.stage);
  }

  async start(item: Copy, fallback = false): Promise<Connection> {
    this.stage = "start";
    const ch = await this.open(
      copyScript(item, fallback ? "fallback" : "managed"),
    );
    this.stage = "handshake";
    try {
      const client = await ExecClient.connect(ch, {
        executorVersion: item.version,
        platform: item.platform,
        arch: item.arch,
        handshakeTimeoutMs: 10_000,
      });
      this.check();
      return { client, closed: ch.closed };
    } catch (e) {
      await ch.close();
      this.channel = undefined;
      this.check();
      if (e instanceof ExecError && e.code !== "DISCONNECTED")
        throw new PreparationError("handshake", e.code);
      this.stage = "start";
      const status = await this.wait(ch.exited);
      if (fallback && status === 46)
        throw new PreparationError("deploy", "LOCK_BUSY");
      throw this.exitError(status);
    }
  }
  error(error: unknown): Error {
    this.check();
    return error instanceof SshLoginError || error instanceof PreparationError
      ? error
      : new PreparationError(this.stage);
  }
  async finish(delivered: boolean): Promise<void> {
    clearTimeout(this.timer);
    this.signal.removeEventListener("abort", this.cancel);
    if (!delivered) await this.channel?.close();
  }
}

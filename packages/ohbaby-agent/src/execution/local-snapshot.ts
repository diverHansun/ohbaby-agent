import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readRelease } from "./ssh/release.js";
import {
  ExecError,
  FrameDecoder,
  ResponseState,
  type Reply,
} from "./remote/protocol.js";
import {
  isSnapshotTarget,
  snapshotPage,
  type SnapshotIdentity,
  type SnapshotReader,
} from "./snapshot.js";
import type { FilePage, PageRequest } from "./types.js";

const unsupported = (): Error =>
  Object.assign(
    new Error(
      "Linux snapshots need a compatible bundled ohbaby-exec. Upgrade the application.",
    ),
    { code: "UNSUPPORTED" },
  );
function readerError(code: unknown): Error {
  if (code === "ENOENT" || code === "ENOEXEC") return unsupported();
  if (code === "EACCES" || code === "EPERM")
    return Object.assign(
      new Error("Access to the snapshot reader was denied."),
      { code: "EACCES" },
    );
  if (code === "EAGAIN" || code === "ETXTBSY")
    return Object.assign(new Error("The snapshot reader is busy."), {
      code: "BUSY",
    });
  return Object.assign(new Error("Snapshot reader failed."), { code: "EIO" });
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: "PROTOCOL_ERROR" });
}

async function executable(signal: AbortSignal): Promise<string> {
  try {
    const release = readRelease();
    const target = release.targets.find(
      (t) => t.platform === "linux" && t.arch === process.arch,
    );
    if (!target) throw unsupported();
    const file = join(release.root, target.path);
    const bytes = await readFile(file, { signal });
    if (createHash("sha256").update(bytes).digest("hex") !== target.sha256)
      throw unsupported();
    // execvp can send unrecognized text to a shell. Require an ELF image
    // or an explicit interpreter, in addition to the bundle's checksum.
    if (
      !(bytes.length >= 64 && bytes.toString("latin1", 0, 4) === "\x7fELF") &&
      bytes.toString("latin1", 0, 2) !== "#!"
    )
      throw unsupported();
    return file;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && "syscall" in error && "code" in error)
      throw readerError(error.code);
    throw unsupported();
  }
}

let active: AbortSignal | undefined;

// The CLI's private worker writes exactly the same framed replies as a remote
// snapshot. Hold the single local slot through close, even after abort.
const localReader: SnapshotReader = async (params, signal, receive) => {
  const file = await executable(signal);
  while (active) await once(active, "abort", { signal });
  signal.throwIfAborted();
  const data = await new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      file,
      ["--read-snapshot", "1"],
      {
        encoding: "buffer",
        maxBuffer: 80 * 1024,
        killSignal: "SIGKILL",
        signal,
      },
      (error, output, stderr) => {
        if (signal.aborted)
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error("Snapshot cancelled"),
          );
        // Older bundles reject the private flag at the installer entry point.
        else if (
          error?.code === 1 &&
          stderr.includes("Invalid executor installation")
        )
          reject(unsupported());
        else if (error) reject(readerError(error.code));
        else resolve(output);
      },
    );
    const released = new AbortController();
    active = released.signal;
    child.once("close", () => {
      active = undefined;
      released.abort();
    });
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      // An old or failed worker may exit before reading. Let its exit decide.
      if (error.code !== "EPIPE") reject(readerError(error.code));
    });
    child.stdin?.end(JSON.stringify(params));
  });
  signal.throwIfAborted();
  const state = new ResponseState("fs.readSnapshot", undefined);
  const replies: Reply[] = [];
  try {
    const decoder = new FrameDecoder();
    decoder.push(data, (reply) => {
      replies.push(reply);
    });
    decoder.finish();
    const terminal = replies.pop();
    for (const reply of replies) {
      if (reply.type !== "event" || reply.id !== 1)
        invalid("Invalid snapshot chunk");
      state.event(reply.kind, reply.data);
      receive(reply.data);
    }
    if (terminal?.type === "error" && terminal.id === 1)
      throw new ExecError(terminal.code, terminal.message);
    if (terminal?.type !== "result" || terminal.id !== 1)
      invalid("Missing snapshot receipt");
    state.result(terminal.value);
    return terminal.value;
  } catch (error) {
    if (error instanceof ExecError) throw error;
    invalid("Invalid snapshot response");
  }
};

export async function readLocalSnapshot(
  input: PageRequest,
  identity: SnapshotIdentity,
): Promise<FilePage> {
  if (!isSnapshotTarget(process.platform, input.filePath)) throw unsupported();
  try {
    return await snapshotPage(input, identity, localReader, invalid);
  } catch (error) {
    // Some spawn failures (e.g. ETXTBSY) throw before the callback.
    if (
      error instanceof Error &&
      "syscall" in error &&
      error.syscall === "spawn" &&
      "code" in error
    )
      throw readerError(error.code);
    // Keep a local system error local. The scheduler reserves ExecError for SSH.
    if (error instanceof ExecError)
      throw Object.assign(new Error(error.message), { code: error.code });
    throw error;
  }
}

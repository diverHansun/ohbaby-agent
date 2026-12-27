import { pathFor } from "../../utils/path-canonicalize.js";
import type { ToolExecutionEnvironment } from "../../execution/types.js";

export function splitTextLines(content: string): string[] {
  const lines = content.split(/\r?\n/u);
  if (lines.at(-1) === "") {
    lines.pop();
  }

  return lines;
}

export function isProbablyBinary(buffer: Buffer): boolean {
  return buffer.includes(0);
}

export async function ensureWritableParent(
  environment: ToolExecutionEnvironment,
  inputPath: string,
  signal: AbortSignal,
): Promise<void> {
  const path = pathFor(environment.fs.paths);
  const approved = environment.approvedWrite;
  if (approved?.scopedParents) {
    for (const dir of approved.missingParents) {
      signal.throwIfAborted();
      await approved.check();
      signal.throwIfAborted();
      await environment.fs.mkdir(dir, {
        recursive: false,
        signal,
        progress: approved.progress,
      });
    }
    return;
  }
  try {
    const resolvedTarget = await environment.resolvePathForWrite(inputPath);
    signal.throwIfAborted();
    environment.assertCurrent?.();
    await environment.fs.mkdir(path.dirname(resolvedTarget), {
      recursive: true,
      signal,
      progress: environment.approvedWrite?.progress,
    });
    return;
  } catch (error) {
    if (!isNodeErrorCode(error, "ENOENT")) {
      throw error;
    }
  }

  const parent = path.dirname(inputPath);
  await ensureWritableDirectory(environment, parent, signal);
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

async function ensureWritableDirectory(
  environment: ToolExecutionEnvironment,
  inputPath: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const path = pathFor(environment.fs.paths);
  if (
    inputPath === "." ||
    inputPath === "" ||
    inputPath === path.dirname(inputPath)
  ) {
    return;
  }

  let resolved: string;
  try {
    resolved = await environment.resolvePathForWrite(inputPath);
  } catch (error) {
    if (!isNodeErrorCode(error, "ENOENT")) throw error;
    await ensureWritableDirectory(environment, path.dirname(inputPath), signal);
    signal.throwIfAborted();
    resolved = await environment.resolvePathForWrite(inputPath);
  }

  signal.throwIfAborted();
  await environment.fs
    .mkdir(resolved, { signal, progress: environment.approvedWrite?.progress })
    .catch((error: unknown) => {
      if (!isNodeErrorCode(error, "EEXIST")) throw error;
    });
}

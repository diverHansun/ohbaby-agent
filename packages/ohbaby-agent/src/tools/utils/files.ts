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
): Promise<void> {
  const path = pathFor(environment.fs.paths);
  try {
    const resolvedTarget = await environment.resolvePathForWrite(inputPath);
    if (environment.approvedWrite?.missingParents.length)
      environment.approvedWrite.progress.parents = "creating";
    await environment.fs.mkdir(path.dirname(resolvedTarget), {
      recursive: true,
    });
    return;
  } catch (error) {
    if (!isNodeErrorCode(error, "ENOENT")) {
      throw error;
    }
  }

  const parent = path.dirname(inputPath);
  await ensureWritableDirectory(environment, parent);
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
): Promise<void> {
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
    await ensureWritableDirectory(environment, path.dirname(inputPath));
    resolved = await environment.resolvePathForWrite(inputPath);
  }

  await environment.fs.mkdir(resolved).catch((error: unknown) => {
    if (!isNodeErrorCode(error, "EEXIST")) throw error;
  });
}

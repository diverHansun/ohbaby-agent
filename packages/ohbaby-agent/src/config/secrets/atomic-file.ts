import fs from "node:fs/promises";
import path from "node:path";

export async function writeFileAtomically(
  filePath: string,
  content: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${String(process.pid)}-${String(Date.now())}`;
  await fs.writeFile(tempPath, content, "utf-8");
  if (signal?.aborted) {
    await fs.rm(tempPath, { force: true });
    signal.throwIfAborted();
  }
  await fs.rename(tempPath, filePath);
}

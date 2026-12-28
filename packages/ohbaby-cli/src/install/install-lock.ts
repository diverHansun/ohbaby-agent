import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

// The desktop main process loads this file on its own: directly from source in
// development, from dist when packaged. Keep it free of relative imports and of
// TypeScript syntax that Node cannot strip.

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * Takes the lock that the install scripts use for this directory. Rejects if
 * anyone else holds or recovers it. Only the scripts recover an expired lock.
 */
export async function acquireInstallLock(
  installDir: string,
): Promise<() => Promise<void>> {
  const lock = `${installDir}.lock`;
  await mkdir(lock, { mode: 0o700 }).catch((error: unknown) => {
    if (errorCode(error) === "EEXIST") {
      throw new Error(
        `Another installation operation owns ${lock}. Check that operation or run the installer to recover an expired lock.`,
      );
    }
    throw error;
  });
  const release = (): Promise<void> =>
    rm(lock, { recursive: true, force: true });
  try {
    await writeFile(join(lock, "pid"), `${String(process.pid)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    try {
      await lstat(`${lock}.reclaim`);
      throw new Error(`Lock recovery is in progress at ${lock}.reclaim.`);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

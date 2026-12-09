import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Logger } from "../../../observability/logger.js";
import { historyConfigReadFailed } from "../../../observability/events.js";
import { resolveOhbabyHome } from "../../../paths/index.js";

const HistoryFileSchema = z.object({ enabled: z.boolean().default(false) });

function historyConfigPath(): string {
  return join(resolveOhbabyHome(), "tools", "history.json");
}

async function readHistoryFile(file: string): Promise<{ enabled: boolean }> {
  let content: string;
  try {
    content = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { enabled: false };
    throw new Error("Failed to read history configuration: " + file, {
      cause: error,
    });
  }
  try {
    const parsed: unknown = JSON.parse(content.replace(/^\uFEFF/u, ""));
    return HistoryFileSchema.parse(parsed);
  } catch (error) {
    throw new Error("Invalid history configuration: " + file, { cause: error });
  }
}

export async function loadHistoryConfig(logger?: Logger): Promise<boolean> {
  try {
    return (await readHistoryFile(historyConfigPath())).enabled;
  } catch (error) {
    logger?.emit(historyConfigReadFailed, { error });
    return false;
  }
}

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Logger } from "../../../observability/logger.js";
import { historyConfigReadFailed } from "../../../observability/events.js";
import { resolveOhbabyHome } from "../../../paths/index.js";
import { coordinateModelConfig } from "../../llm/config-coordination.js";
import { writeFileAtomically } from "../../secrets/atomic-file.js";
import type { UiSettingsHistory } from "ohbaby-sdk";

const HistoryFileSchema = z.object({ enabled: z.boolean().default(false) });
export const HistorySettingsPatchSchema = z
  .object({ enabled: z.boolean() })
  .strict();

function historyConfigPath(): string {
  return join(resolveOhbabyHome(), "tools", "history.json");
}

async function readHistoryFile(file: string): Promise<UiSettingsHistory> {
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
    return (await readHistorySettings()).enabled;
  } catch (error) {
    logger?.emit(historyConfigReadFailed, { error });
    return false;
  }
}

export function readHistorySettings(): Promise<UiSettingsHistory> {
  const file = historyConfigPath();
  return coordinateModelConfig(file, () => readHistoryFile(file));
}

export function updateHistorySettings(
  patch: UiSettingsHistory,
): Promise<UiSettingsHistory> {
  const file = historyConfigPath();
  return coordinateModelConfig(file, async () => {
    const settings = { enabled: patch.enabled };
    await writeFileAtomically(file, JSON.stringify(settings, null, 2) + "\n");
    return settings;
  });
}

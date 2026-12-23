import { renderReminderText } from "../../core/message/origin.js";
import { listSessionScratchManifest } from "../session-storage.js";
import {
  pendingSample,
  recordEmptySample,
  type ReminderEmptySampleStore,
} from "./empty-sample-store.js";
import {
  sanitizeReminderLine,
  type ReminderBody,
  type ReminderProvider,
} from "./index.js";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 ** 2)
    return `${String(Number((bytes / 1024).toFixed(1)))} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}
const fits = (text: string): boolean =>
  Buffer.byteLength(renderReminderText(text)) <= 2048;

export function createScratchManifestReminderProvider(
  store: ReminderEmptySampleStore,
  scan = listSessionScratchManifest,
): ReminderProvider {
  return {
    type: "scratch-manifest",
    kind: "snapshot",
    audience: "both",
    async collect(context, previousKey): Promise<ReminderBody | undefined> {
      if (context.targets?.ssh) return;
      const scratch = context.sessionScratchDirectory;
      if (!scratch || !context.sessionOwnerId) return;
      const key = pendingSample(
        context,
        "scratch-manifest",
        previousKey,
        store,
      );
      if (!key) return;
      const manifest = await scan({
        ownerSessionId: context.sessionOwnerId,
        cwd: context.directory,
        scratchIsWorkingDirectory: context.scratchIsWorkingDirectory,
        signal: context.signal,
      });
      if (manifest.aborted || context.signal?.aborted) return;
      if (!manifest.entries.length) {
        if (!manifest.partialFailure && !manifest.truncated)
          await recordEmptySample(store, key, context);
        return;
      }
      let header = `Session scratch files (under ${sanitizeReminderLine(scratch)}):`;
      const lines = manifest.entries
        .slice(0, 20)
        .map(
          (e) => `- ${sanitizeReminderLine(e.path)} (${formatSize(e.size)})`,
        );
      function render(selected: readonly string[]): string {
        const omitted = manifest.entries.length - selected.length;
        const limited = manifest.truncated || omitted > 0;
        return [
          header,
          ...selected,
          ...(manifest.truncated
            ? ["... more files omitted (scan or size limit reached)."]
            : omitted
              ? [
                  `... ${String(omitted)} more ${omitted === 1 ? "file" : "files"} omitted (size limit reached).`,
                ]
              : []),
          limited
            ? "These notes and handoff files remain from earlier work in this session. Use read on paths you need, or list the scratch directory for more."
            : "These notes and handoff files remain from earlier work in this session. Use read on paths you need instead of repeating finished work.",
        ].join("\n");
      }
      if (!fits(render([])) || !lines.some((line) => fits(render([line]))))
        header = "Session scratch files:";
      let text = render(lines);
      if (!fits(text)) {
        const selected: string[] = [];
        for (const line of lines)
          if (fits(render([...selected, line]))) selected.push(line);
        text = render(selected);
      }
      return { key: JSON.stringify(key), text };
    },
  };
}

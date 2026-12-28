import { join } from "node:path";

/** Structural, because the error may come from ohbaby-server or its child process. */
export interface StartupFailure {
  readonly startupReason: "identity" | "record" | "timeout";
  readonly pid?: number;
  readonly fileName?: string;
}

const REASONS: readonly unknown[] = ["identity", "record", "timeout"];

export function readStartupFailure(value: unknown): StartupFailure | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { startupReason, pid, fileName } = value as Partial<StartupFailure>;
  if (!startupReason || !REASONS.includes(startupReason)) return undefined;
  return {
    startupReason,
    ...(typeof pid === "number" ? { pid } : {}),
    ...(typeof fileName === "string" ? { fileName } : {}),
  };
}

const GUIDANCE: Record<StartupFailure["startupReason"], readonly string[]> = {
  identity: [
    "Save your work and quit the original ohbaby app, or press Ctrl+C in the terminal running ohbaby serve. Then run this command again.",
    "Ctrl+C disconnects Web and remote TUI clients. Work that has already started may keep running.",
    "If you cannot find that app or terminal, save your other work, restart the computer and try again.",
  ],
  record: [
    "Run this command again in a moment. If it keeps failing, note the file name and the log location. Do not delete or share the file.",
  ],
  timeout: [
    "The service may still be starting. Run this command again in a moment.",
  ],
};

/** Adds what the user can do next. Other errors keep their own message. */
export function explainStartupFailure(error: Error, logRoot: string): Error {
  const failure = readStartupFailure(error);
  if (!failure) return error;
  return Object.assign(
    new Error(
      [
        error.message,
        ...GUIDANCE[failure.startupReason],
        `Service logs: ${join(logRoot, "serve")}`,
      ].join("\n"),
    ),
    failure,
  );
}

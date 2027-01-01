import { getLocale } from "../../../i18n/index.js";
import {
  File,
  FileCode,
  FileImage,
  FileText,
  type LucideIcon,
} from "lucide-react";

/**
 * Sizes in 1,024-byte units, the units the server's preview limits use, so a
 * file shown as 1.0 MB is the most a text preview takes.
 */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ["KB", "MB", "GB"] as const;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1023.95 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toLocaleString(getLocale(), { minimumFractionDigits: value < 10 ? 1 : 0, maximumFractionDigits: value < 10 ? 1 : 0, useGrouping: false })} ${units[unit] ?? "GB"}`;
}

// The server previews these as images; SVG comes back as its source text.
const IMAGE = /\.(png|jpe?g|gif|webp)$/iu;
const CODE =
  /\.(ts|tsx|js|jsx|mjs|cjs|json|py|rb|go|rs|java|kt|swift|c|h|cpp|cs|php|sh|zsh|bash|sql|html|svg|css|scss|ya?ml|toml|xml|mmd|mermaid)$/iu;
const TEXT = /\.(md|markdown|txt|log|csv|tsv|output|diff|patch)$/iu;

/** A row icon guessed from the name; the server decides what can be shown. */
export function fileIcon(name: string): LucideIcon {
  if (IMAGE.test(name)) return FileImage;
  if (CODE.test(name)) return FileCode;
  if (TEXT.test(name)) return FileText;
  return File;
}

/**
 * A page the model made for this chat: an HTML file under the session root's
 * own `visuals/`. The place decides, never the name or the content, so other
 * HTML is never run.
 */
export function isVisualFile(ref: {
  readonly root: string;
  readonly path: string;
}): boolean {
  const parts = ref.path.split("/");
  return (
    ref.root === "session" &&
    parts.length > 1 &&
    parts[0] === "visuals" &&
    parts.every((part) => part !== "" && part !== "." && part !== "..") &&
    ref.path.endsWith(".html")
  );
}

/**
 * Text files that render by default; their source stays one click away.
 * Anything else, HTML included, shows as source.
 */
export function renderedKind(
  name: string,
): "markdown" | "svg" | "mermaid" | undefined {
  if (/\.(md|markdown)$/iu.test(name)) return "markdown";
  if (/\.svg$/iu.test(name)) return "svg";
  if (/\.(mmd|mermaid)$/iu.test(name)) return "mermaid";
  return undefined;
}

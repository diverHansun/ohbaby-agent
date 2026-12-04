import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve, win32 } from "node:path";
import {
  PROMPT_IMAGE_MAX_BYTES,
  PROMPT_IMAGES_TOTAL_MAX_BYTES,
  type UiPromptImage,
} from "ohbaby-sdk";
import type {
  TuiCommandCatalog,
  TuiCommandSpec,
} from "../../store/snapshot.js";

export const UPLOAD_COMMAND_ID = "upload";

/** Runs in the TUI: files are read on this machine, never by the daemon. */
export const UPLOAD_COMMAND: TuiCommandSpec = {
  id: UPLOAD_COMMAND_ID,
  path: ["upload"],
  aliases: [],
  acceptsArguments: true,
  argsHint: "[image path…]",
  argumentMode: "raw",
  category: "session",
  description: "Attach PNG/JPEG/WebP/GIF images (no path opens a file picker)",
  source: "builtin",
  surfaces: ["tui"],
  title: "Upload Images",
};

export function withUploadCommand(
  catalog: TuiCommandCatalog,
): TuiCommandCatalog {
  if (catalog.commands.some((command) => command.id === UPLOAD_COMMAND_ID))
    return catalog;
  return { ...catalog, commands: [...catalog.commands, UPLOAD_COMMAND] };
}

export function detectImageMimeType(bytes: Uint8Array): string | undefined {
  const ascii = (start: number, end: number): string =>
    String.fromCharCode(...bytes.subarray(start, end));
  if (
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every(
      (byte, index) => bytes[index] === byte,
    )
  )
    return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

export function expandImagePath(
  path: string,
  cwd = process.cwd(),
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\"))
    return join(home, path.slice(2));
  if (platform === "win32")
    return win32.isAbsolute(path) ? path : win32.resolve(cwd, path);
  return isAbsolute(path) ? path : resolve(cwd, path);
}

/**
 * Splits `/upload` raw arguments. Quotes group a path with spaces. On Windows
 * a backslash is a path separator; elsewhere it escapes the next character, as
 * terminals do when a file is dropped in (`My\ Pic.png`).
 */
export function splitUploadArgs(
  rawArgs: string,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const paths: string[] = [];
  let current = "";
  let started = false;
  let quote: string | undefined;
  for (let index = 0; index < rawArgs.length; index += 1) {
    const char = rawArgs.charAt(index);
    const next = rawArgs.charAt(index + 1);
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (
        char === "\\" &&
        platform !== "win32" &&
        quote === '"' &&
        next === '"'
      ) {
        current += next;
        index += 1;
      } else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (char === " " || char === "\t" || char === "\n") {
      if (started) paths.push(current);
      current = "";
      started = false;
    } else if (char === "\\" && platform !== "win32" && next !== "") {
      current += next;
      started = true;
      index += 1;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) paths.push(current);
  return paths;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** An unquoted path with spaces is accepted when it names one existing file. */
export async function uploadPaths(
  rawArgs: string,
  cwd = process.cwd(),
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): Promise<readonly string[]> {
  const whole = rawArgs.trim();
  const split = splitUploadArgs(whole, platform);
  if (
    split.length > 1 &&
    (await isFile(expandImagePath(whole, cwd, home, platform)))
  )
    return [whole];
  return split;
}

const TOTAL_LIMIT_MESSAGE = "Images must total 20 MiB or less";

/** Rejects a file before reading it when it cannot fit; re-checks the bytes read. */
export async function readImageAttachment(
  path: string,
  cwd = process.cwd(),
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
  remaining = PROMPT_IMAGES_TOTAL_MAX_BYTES,
): Promise<UiPromptImage> {
  const absolute = expandImagePath(path, cwd, home, platform);
  const name =
    platform === "win32" ? win32.basename(absolute) : basename(absolute);
  const checkSize = (size: number): void => {
    if (size > PROMPT_IMAGE_MAX_BYTES)
      throw new Error(`${name} is larger than 10 MiB`);
    if (size > remaining) throw new Error(TOTAL_LIMIT_MESSAGE);
  };
  let size: number;
  try {
    const info = await stat(absolute);
    if (!info.isFile()) throw new Error("not a file");
    size = info.size;
  } catch {
    throw new Error(`Cannot read image: ${path}`);
  }
  checkSize(size);
  let bytes: Buffer;
  try {
    bytes = await readFile(absolute);
  } catch {
    throw new Error(`Cannot read image: ${path}`);
  }
  // The file may have grown between stat and read.
  checkSize(bytes.length);
  const mimeType = detectImageMimeType(bytes);
  if (mimeType === undefined)
    throw new Error(`${name} is not a PNG, JPEG, WebP or GIF image`);
  return { name, mimeType, data: bytes.toString("base64") };
}

export function imageBytes(image: UiPromptImage): number {
  const padding = image.data.endsWith("==")
    ? 2
    : image.data.endsWith("=")
      ? 1
      : 0;
  return (image.data.length / 4) * 3 - padding;
}

/** Throws when the images together exceed the 20 MiB total. */
export function checkImagesTotal(images: readonly UiPromptImage[]): void {
  const total = images.reduce((sum, image) => sum + imageBytes(image), 0);
  if (total > PROMPT_IMAGES_TOTAL_MAX_BYTES)
    throw new Error(TOTAL_LIMIT_MESSAGE);
}

/**
 * Reads files one at a time and stops at the first that fails or no longer
 * fits beside `attached`, so one bad file attaches nothing and a large
 * selection is never held in memory past the 20 MiB total.
 */
export async function loadUploadImages(
  rawArgs: string,
  attached: readonly UiPromptImage[] = [],
  options: {
    readonly pick?: () => Promise<readonly string[]>;
    readonly cwd?: string;
    readonly home?: string;
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<readonly UiPromptImage[]> {
  const { cwd, home, platform } = options;
  const paths =
    rawArgs.trim() === ""
      ? await (options.pick ?? pickImageFiles)()
      : await uploadPaths(rawArgs, cwd, home, platform);
  let remaining =
    PROMPT_IMAGES_TOTAL_MAX_BYTES -
    attached.reduce((sum, image) => sum + imageBytes(image), 0);
  const images: UiPromptImage[] = [];
  for (const path of paths) {
    const image = await readImageAttachment(
      path,
      cwd,
      home,
      platform,
      remaining,
    );
    remaining -= imageBytes(image);
    images.push(image);
  }
  return images;
}

type PickerRun = (
  file: string,
  args: readonly string[],
) => Promise<{ readonly code: number; readonly stdout: string }>;

const runPicker: PickerRun = (file, args) =>
  new Promise((resolvePicker, reject) => {
    execFile(file, [...args], { windowsHide: true }, (error, stdout) => {
      if (error === null) resolvePicker({ code: 0, stdout });
      else if (typeof error.code === "number")
        resolvePicker({ code: error.code, stdout });
      else reject(new Error(error.message));
    });
  });

const MAC_PICKER = [
  'set picked to choose file with prompt "Attach images" of type {"public.png", "public.jpeg", "org.webmproject.webp", "com.compuserve.gif"} with multiple selections allowed',
  'set out to ""',
  "repeat with f in picked",
  "set out to out & POSIX path of f & linefeed",
  "end repeat",
  "return out",
];
const WINDOWS_PICKER =
  "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Multiselect = $true; $d.Filter = 'Images|*.png;*.jpg;*.jpeg;*.webp;*.gif'; if ($d.ShowDialog() -eq 'OK') { $d.FileNames -join \"`n\" }";

/** The system file picker on this machine; cancel returns no paths. */
export async function pickImageFiles(
  platform: NodeJS.Platform = process.platform,
  run: PickerRun = runPicker,
): Promise<readonly string[]> {
  const command =
    platform === "darwin"
      ? { file: "osascript", args: MAC_PICKER.flatMap((line) => ["-e", line]) }
      : platform === "win32"
        ? {
            file: "powershell.exe",
            args: ["-NoProfile", "-STA", "-Command", WINDOWS_PICKER],
          }
        : {
            file: "zenity",
            args: [
              "--file-selection",
              "--multiple",
              "--separator=\n",
              "--title=Attach images",
              "--file-filter=Images | *.png *.jpg *.jpeg *.webp *.gif",
            ],
          };
  let result: Awaited<ReturnType<PickerRun>>;
  try {
    result = await run(command.file, command.args);
  } catch {
    throw new Error("No file picker available; use /upload <path>");
  }
  // Cancelling exits with 1 on macOS and zenity.
  if (result.code !== 0) return [];
  return result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export function formatImageNames(names: readonly string[]): string {
  return `${String(names.length)} image${names.length === 1 ? "" : "s"}: ${names.join(" · ")}`;
}

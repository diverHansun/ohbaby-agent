import figlet from "figlet";
import ansiShadowFont from "figlet/importable-fonts/ANSI Shadow.js";

const LOGO_TEXT = "OHBABY";
const AGENT_TEXT = "AGENT";
const LOGO_FONT = "OHBABY ANSI Shadow";
const COMPACT_LOGO_WIDTH = LOGO_TEXT.length;

let registered = false;
const cachedLogos = new Map<string, readonly string[]>();

export interface LogoRenderOptions {
  readonly maxWidth?: number;
}

export function renderOhbabyLogo(
  options: LogoRenderOptions = {},
): readonly string[] {
  const maxWidth = normalizeWidth(options.maxWidth);
  const logo = getGeneratedLogo(LOGO_TEXT);
  const logoWidth = measureWidth(logo);

  if (maxWidth < logoWidth && maxWidth < 64) {
    return [LOGO_TEXT.slice(0, maxWidth || COMPACT_LOGO_WIDTH)];
  }

  return logo;
}

/** “AGENT” beside the logo: same font when it fits, else a small word, else nothing. */
export function renderAgentLogo(maxWidth: number): readonly string[] {
  const logo = getGeneratedLogo(AGENT_TEXT);
  if (measureWidth(logo) <= maxWidth) return logo;
  return AGENT_TEXT.length <= maxWidth ? [AGENT_TEXT] : [];
}

function getGeneratedLogo(text: string): readonly string[] {
  const cached = cachedLogos.get(text);
  if (cached) {
    return cached;
  }

  ensureFontRegistered();
  const logo = figlet
    .textSync(text, {
      font: LOGO_FONT,
      horizontalLayout: "fitted",
      verticalLayout: "fitted",
    })
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  cachedLogos.set(text, logo);

  return logo;
}

function ensureFontRegistered(): void {
  if (registered) {
    return;
  }

  figlet.parseFont(LOGO_FONT, ansiShadowFont);
  registered = true;
}

function normalizeWidth(width: number | undefined): number {
  if (typeof width !== "number" || !Number.isFinite(width)) {
    return Number.MAX_SAFE_INTEGER;
  }

  return Math.max(0, Math.floor(width));
}

export function measureWidth(lines: readonly string[]): number {
  return Math.max(0, ...lines.map((line) => line.length));
}

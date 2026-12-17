import { darkPalette, lightPalette, type RawPalette } from "./colors.js";

export type ColorMode = "dark" | "light";
export type ColorLevel = 0 | 1 | 2 | 3;

export interface Theme {
  readonly border: string;
  readonly brandTitle: {
    readonly primary: string;
    readonly secondary: string;
    readonly tertiary: string;
  };
  readonly cursor: string;
  readonly editing: string;
  readonly diff: {
    readonly add: string;
    readonly remove: string;
  };
  readonly message: {
    /** Undefined: no fill, only the gutter (unknown or low-color terminal). */
    readonly userBlockBg: string | undefined;
    readonly userGutter: string;
  };
  readonly mode: ColorMode;
  readonly reasoning: string;
  readonly role: {
    readonly assistant: string;
    readonly user: string;
  };
  readonly spinner: {
    readonly frames: readonly string[];
    readonly palette: readonly string[];
  };
  readonly workingSpinner: {
    readonly base: string;
    readonly highlight: string;
  };
  readonly status: {
    readonly accent: string;
    readonly error: string;
    readonly idle: string;
    /** The Auto-review level and its one-line "Auto-reviewing…" hint. */
    readonly review: string;
    readonly running: string;
    readonly success: string;
    readonly waiting: string;
    readonly warning: string;
  };
  readonly text: {
    readonly dim: string;
    readonly heading: string;
    readonly headingAccent: string;
    readonly link: string;
    readonly muted: string;
    readonly normal: string;
    readonly strong: string;
  };
  readonly tool: {
    readonly arg: string;
    readonly read: string;
    readonly edit: string;
    readonly failed: string;
    readonly name: string;
    readonly running: string;
    readonly success: string;
  };
}

export const BRAILLE_SPINNER_FRAMES = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏",
] as const;

export interface ThemeSurfaceOptions {
  /**
   * User message fill: a color derived from the real terminal background,
   * `null` for no fill, or undefined for the palette default.
   */
  readonly userBlockBg?: string | null;
}

export function createTheme(
  mode: ColorMode,
  colorLevel = 3,
  surface: ThemeSurfaceOptions = {},
): Theme {
  const palette = mode === "light" ? lightPalette : darkPalette;
  const color = createColorResolver(palette, colorLevel);

  return {
    border: color("border", "gray"),
    brandTitle: {
      primary: color("gold", "yellow"),
      secondary: color("purple", "magenta"),
      tertiary: color("skyBlue", "cyan"),
    },
    cursor: color("goldBright", "yellow"),
    editing: color("editing", "cyan"),
    diff: {
      add: color("green", "green"),
      remove: color("red", "red"),
    },
    message: {
      // 16-color "black"/"white" fills look like a hard black/white bar on
      // most themes; a fill is only used when it can stay low-contrast.
      userBlockBg:
        colorLevel < 2 || surface.userBlockBg === null
          ? undefined
          : (surface.userBlockBg ?? palette.userBlockBg),
      userGutter: color("textMuted", "gray"),
    },
    mode,
    reasoning: color("textMuted", "gray"),
    role: {
      assistant: color("text", "white"),
      user: color("text", mode === "dark" ? "white" : "black"),
    },
    spinner: {
      frames: BRAILLE_SPINNER_FRAMES,
      palette: [color("gold", "yellow")],
    },
    workingSpinner: {
      base: color("purple", "magenta"),
      highlight: color("purpleShimmer", "whiteBright"),
    },
    status: {
      accent: color("skyBlue", "cyan"),
      error: color("red", "red"),
      idle: color("textDim", "gray"),
      review: color("jasmine", "green"),
      running: color("gold", "yellow"),
      success: color("green", "green"),
      waiting: color("yellow", "yellow"),
      warning: color("yellow", "yellow"),
    },
    text: {
      dim: color("textDim", "gray"),
      heading: color("gold", "yellow"),
      headingAccent: color("skyBlue", "cyan"),
      link: color("link", mode === "dark" ? "white" : "black"),
      muted: color("textMuted", "gray"),
      normal: color("text", "white"),
      strong: color("textStrong", mode === "dark" ? "white" : "black"),
    },
    tool: {
      arg: color("text", mode === "dark" ? "white" : "black"),
      read: color("skyBlue", "cyan"),
      edit: color("purple", "magenta"),
      failed: color("red", "red"),
      name: color("gold", "yellow"),
      running: color("purple", "magenta"),
      success: color("green", "green"),
    },
  };
}

function createColorResolver(
  palette: RawPalette,
  colorLevel: number,
): (key: keyof RawPalette, ansiName: string) => string {
  const useTrueColor = colorLevel >= 2;
  return (key, ansiName) => (useTrueColor ? palette[key] : ansiName);
}

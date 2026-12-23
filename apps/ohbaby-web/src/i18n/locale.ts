export const languageNames = {
  en: "English",
  "zh-Hans": "简体中文",
  "zh-Hant": "繁體中文",
  ja: "日本語",
  ko: "한국어",
  es: "Español",
  "pt-BR": "Português (Brasil)",
  de: "Deutsch",
} as const;

export type Locale = keyof typeof languageNames;
export type LanguagePreference = Locale | "system";

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && Object.hasOwn(languageNames, value);
}

export function detectLocale(languages: readonly string[]): Locale {
  for (const language of languages) {
    try {
      const tag = new Intl.Locale(language.replaceAll("_", "-"));
      if (tag.language === "zh") {
        return tag.maximize().script === "Hant" ? "zh-Hant" : "zh-Hans";
      }
      if (tag.language === "pt") return "pt-BR";
      if (isLocale(tag.language)) return tag.language;
    } catch {
      // Ignore malformed tags and try the next preferred language.
    }
  }
  return "en";
}

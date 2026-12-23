import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
  type ReactElement,
} from "react";
import {
  detectLocale,
  isLocale,
  type LanguagePreference,
  type Locale,
} from "./locale.js";
import { en, type Dictionary } from "./locales/en.js";
import { zhHans } from "./locales/zh-Hans.js";
import { zhHant } from "./locales/zh-Hant.js";
import { ja } from "./locales/ja.js";
import { ko } from "./locales/ko.js";
import { es } from "./locales/es.js";
import { ptBR } from "./locales/pt-BR.js";
import { de } from "./locales/de.js";

export {
  languageNames,
  type Locale,
  type LanguagePreference,
} from "./locale.js";

export const dictionaries: Record<Locale, Dictionary> = {
  en,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
  ja,
  ko,
  es,
  "pt-BR": ptBR,
  de,
};

export type MessageKey = keyof typeof en;
type Params<S extends string> = S extends `${string}{${infer P}}${infer Rest}`
  ? P | Params<Rest>
  : never;
export type StaticKey = {
  [K in MessageKey]: Params<(typeof en)[K]> extends never ? K : never;
}[MessageKey];
type Args<K extends MessageKey> = [Params<(typeof en)[K]>] extends [never]
  ? []
  : [values: Record<Params<(typeof en)[K]>, string | number>];

export function translator(locale: Locale) {
  const messages: Partial<Dictionary> = dictionaries[locale];
  return function translate<K extends MessageKey>(
    key: K,
    ...args: Args<K>
  ): string {
    const template = messages[key] ?? en[key];
    const values: Record<string, string | number> | undefined = args[0];
    return values
      ? template.replace(/\{(\w+)\}/g, (match, name: string) =>
          String(values[name] ?? match),
        )
      : template;
  };
}

const storageKey = "ohbaby.language";
let preference: LanguagePreference = "system";
let locale: Locale = "en";

export function getLocale(): Locale {
  return locale;
}

// For non-React formatters, read the current dictionary at the point of use.
export const t: ReturnType<typeof translator> = (key, ...args) =>
  translator(locale)(key, ...args);

export function plural(count: number): "one" | "other" {
  return new Intl.PluralRules(locale).select(count) === "one" ? "one" : "other";
}

function apply(next: LanguagePreference): Locale {
  preference = next;
  locale =
    next === "system"
      ? (window.ohbabyDesktop?.language?.system ??
        detectLocale(navigator.languages))
      : next;
  document.documentElement.lang = locale;
  return locale;
}

export function initializeLanguage(): void {
  const desktop = window.ohbabyDesktop?.language;
  let saved: unknown;
  try {
    saved = desktop ? desktop.preference : localStorage.getItem(storageKey);
  } catch {
    // Storage can be disabled in private browser sessions.
  }
  apply(isLocale(saved) ? saved : "system");
}

interface LanguageContext {
  locale: Locale;
  preference: LanguagePreference;
  setPreference: (next: LanguagePreference) => void;
  t: typeof t;
}

const Context = createContext<LanguageContext>({
  locale,
  preference,
  setPreference: () => undefined,
  t,
});
export const useI18n = (): LanguageContext => useContext(Context);

export function LanguageProvider({
  children,
}: {
  children: ReactNode;
}): ReactElement {
  const [selected, setSelected] = useState(preference);
  const [active, setActive] = useState(locale);
  useEffect(() => {
    if (selected !== "system") return;
    const refresh = (): void => {
      setActive(apply("system"));
    };
    window.addEventListener("languagechange", refresh);
    return (): void => {
      window.removeEventListener("languagechange", refresh);
    };
  }, [selected]);
  const value = useMemo<LanguageContext>(
    () => ({
      locale: active,
      preference: selected,
      t: translator(active),
      setPreference(next): void {
        setSelected(next);
        setActive(apply(next));
        const desktop = window.ohbabyDesktop?.language;
        if (desktop) desktop.save(next);
        else {
          try {
            localStorage.setItem(storageKey, next);
          } catch {
            // Keep the choice for the lifetime of this page.
          }
        }
      },
    }),
    [selected, active],
  );
  return createElement(Context.Provider, { value }, children);
}

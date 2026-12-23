// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { detectLocale, languageNames } from "./locale.js";
import {
  dictionaries,
  initializeLanguage,
  LanguageProvider,
  plural,
  t,
  useI18n,
  type MessageKey,
} from "./index.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  initializeLanguage();
});

it("matches ordered preferences and explicit scripts before regions", () => {
  expect(detectLocale(["bad!", "fr", "zh_HK"])).toBe("zh-Hant");
  expect(detectLocale(["zh-Hans-TW"])).toBe("zh-Hans");
  expect(detectLocale(["zh-Hant-CN"])).toBe("zh-Hant");
  expect(detectLocale(["zh-CN", "zh-TW"])).toBe("zh-Hans");
  expect(detectLocale(["pt-BR"])).toBe("pt-BR");
  expect(detectLocale(["es-MX"])).toBe("es");
  expect(detectLocale(["fr"])).toBe("en");
});

it("keeps complete catalogs, matching placeholders and technical terms", () => {
  const names = (s: string): string[] => s.match(/\{\w+\}/g)?.sort() ?? [];
  const keys = Object.keys(dictionaries.en) as MessageKey[];
  const issues: string[] = [];
  for (const [language, messages] of Object.entries(dictionaries)) {
    expect(Object.keys(messages).sort()).toEqual([...keys].sort());
    for (const key of keys) {
      const value = messages[key];
      const original = dictionaries.en[key];
      if (!value.trim() || names(value).join() !== names(original).join())
        issues.push(language + " " + key + " missing text or parameter");
      for (const [, term] of original.matchAll(
        /\b(Agent|Subagent|Skill|Token|Provider|Prompt|Hook|MCP|SSH|API|SDK|CLI|TUI|URL|ohbaby)s?\b/g,
      )) {
        if (!value.includes(term))
          issues.push(language + " " + key + " dropped " + term);
      }
    }
  }
  expect(issues).toEqual([]);
});

it("uses the selected language for plurals and preserves inserted raw text", () => {
  for (const [language, zero, one] of [
    ["pt-BR", "one", "one"],
    ["de", "other", "one"],
    ["zh-Hans", "other", "other"],
  ] as const) {
    localStorage.setItem("ohbaby.language", language);
    initializeLanguage();
    expect(plural(0)).toBe(zero);
    expect(plural(1)).toBe(one);
    expect(plural(2)).toBe("other");
    const detail = "401 Unauthorized\n$& {detail} <b>Input</b>";
    expect(t("session.detail", { detail })).toContain(detail);
  }
});

function Probe(): React.ReactElement {
  const { t, setPreference } = useI18n();
  return (
    <>
      <input defaultValue="draft" />
      <button
        onClick={() => {
          setPreference("de");
        }}
      >
        {t("common.cancel")}
      </button>
    </>
  );
}
it("switches in place, persists, and isolates desktop preferences from Web", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["fr", "zh-TW"]);
  localStorage.setItem("ohbaby.language", "unsupported");
  initializeLanguage();
  expect(document.documentElement.lang).toBe("zh-Hant");
  for (const locale of Object.keys(languageNames)) {
    localStorage.setItem("ohbaby.language", locale);
    initializeLanguage();
    expect(document.documentElement.lang).toBe(locale);
    expect(t("permission.unknown", { level: "$& {level}" })).toContain(
      "$& {level}",
    );
  }
  localStorage.setItem("ohbaby.language", "ko");
  const save = vi.fn();
  vi.stubGlobal("ohbabyDesktop", {
    language: { preference: "system", system: "ja", save },
  });
  initializeLanguage();
  expect(document.documentElement.lang).toBe("ja");
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => {
    root.render(
      <LanguageProvider>
        <Probe />
      </LanguageProvider>,
    );
  });
  const input = host.querySelector("input");
  if (!input) throw new Error("missing input");
  input.value = "unfinished";
  act(() => host.querySelector("button")?.click());
  expect(save).toHaveBeenCalledWith("de");
  expect(localStorage.getItem("ohbaby.language")).toBe("ko");
  expect(host.textContent).toBe("Abbrechen");
  expect(host.querySelector("input")?.value).toBe("unfinished");
  act(() => {
    root.unmount();
  });
});

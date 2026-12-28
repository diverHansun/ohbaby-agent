"use strict";
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

// The update window must work even when the local Web service cannot start.
// Electron and the dev CLI both run Node 24 and can load these pure TS modules.
const root =
  process.type === "browser" && require("electron").app.isPackaged
    ? join(process.resourcesPath, "i18n")
    : join(__dirname, "../../ohbaby-web/src/i18n");
const { detectLocale, isLocale } = require(join(root, "locale.ts"));
function messages(locale) {
  const table = require(join(root, "locales", locale + ".ts"))[
    locale.replace("-", "")
  ];
  const result = { cancel: table["common.cancel"] };
  for (const [key, value] of Object.entries(table))
    if (key.startsWith("desktop.")) result[key.slice(8)] = value;
  return result;
}
const english = messages("en");
let copy = english;
let preference = "system",
  system = "en",
  file;

function active() {
  return preference === "system" ? system : preference;
}
function select(value) {
  preference = isLocale(value) ? value : "system";
  const locale = active();
  copy = locale === "en" ? english : { ...english, ...messages(locale) };
}
function initialize(app) {
  file = join(app.getPath("userData"), "language.txt");
  system = detectLocale(app.getPreferredSystemLanguages());
  let saved;
  try {
    saved = readFileSync(file, "utf8").trim();
  } catch {
    // First launch or an unreadable preference.
  }
  select(saved);
}
function save(value) {
  if (value !== "system" && !isLocale(value)) return;
  select(value);
  try {
    writeFileSync(file, preference, { mode: 0o600 });
  } catch {
    // Keep the in-memory choice for this run.
  }
}
function t(key, args) {
  return copy[key].replace(/\{(\w+)\}/g, (_, name) => args[name]);
}
function plural(key, count) {
  const one = new Intl.PluralRules(active()).select(count) === "one";
  return t(key + (one ? "One" : "Other"), { count });
}
function list(phrases) {
  // Chinese strings these phrases together with commas, not with 和.
  return active().startsWith("zh")
    ? phrases.join("，")
    : new Intl.ListFormat(active()).format(phrases);
}
function current() {
  return { system, preference };
}
function forPanel() {
  return { locale: active(), copy };
}
module.exports = { initialize, save, current, forPanel, t, plural, list };

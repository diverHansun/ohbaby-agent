import { t, getLocale } from "../../i18n/index.js";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Compact age for a sidebar row (03 §4.4, like Cursor): `now`, `5m`, `3h`,
 * `2d`, `3w`, `4mo`, `2y`. Unreadable or future times show `now`.
 */
export function relativeTime(iso: string, now: number): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const age = Math.max(0, now - time);
  if (age < MINUTE) return t("sidebar.now");
  const compact = (unit: string, duration: number, suffix: string): string => {
    const value = Math.floor(age / duration);
    const locale = getLocale();
    return locale === "en"
      ? `${String(value)}${suffix}`
      : value.toLocaleString(locale, {
          style: "unit",
          unit,
          unitDisplay: "narrow",
        });
  };
  if (age < HOUR) return compact("minute", MINUTE, "m");
  if (age < DAY) return compact("hour", HOUR, "h");
  if (age < 7 * DAY) return compact("day", DAY, "d");
  if (age < 30 * DAY) return compact("week", 7 * DAY, "w");
  if (age < 365 * DAY) return compact("month", 30 * DAY, "mo");
  return compact("year", 365 * DAY, "y");
}

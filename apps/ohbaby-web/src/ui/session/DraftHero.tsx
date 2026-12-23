import { t } from "../../i18n/index.js";
import { type ReactElement, useState } from "react";
import { LycheeMark } from "../shared/LycheeMark.js";

/**
 * Empty-state heading above the composer card: the Lychee mark and a greeting
 * for the time of day.
 */
export function DraftHero(): ReactElement {
  // Fixed for the mount so the line never changes under the user.
  const [hour] = useState(() => new Date().getHours());
  const greeting = greetingFor(hour);
  return (
    <div className="ohb-draft-hero">
      <LycheeMark size={56} />
      <p className="ohb-draft-greeting">{greeting}</p>
    </div>
  );
}

export function greetingFor(hour: number): string {
  if (hour >= 5 && hour < 12) return t("draft.morning");
  if (hour >= 12 && hour < 18) return t("draft.afternoon");
  if (hour >= 18 && hour < 23) return t("draft.evening");
  return t("draft.late");
}

export const en = {
  "common.add": "Add",
  "common.back": "Back",
  "common.cancel": "Cancel",
  "common.clear": "Clear",
  "common.close": "Close",
  "common.confirm": "Confirm",
  "common.copy": "Copy",
  "common.delete": "Delete",
  "common.done": "Done",
  "common.edit": "Edit",
  "common.loading": "Loading…",
  "common.open": "Open",
  "common.remove": "Remove",
  "common.rename": "Rename",
  "common.retry": "Retry",
  "common.save": "Save",
  "common.search": "Search",

  "permission.autoReview": "Auto-review",
  "permission.default": "Ask for approval",
  "permission.fullAccess": "Full access",
  "permission.unknown": "Unknown level ({level})",

  "status.auto": "Auto",
  "status.mode": "mode",
  "status.permission": "permission",
  "status.plan": "Plan",
  "status.unavailable": "Unavailable",
} as const;

export type Dictionary = Record<keyof typeof en, string>;

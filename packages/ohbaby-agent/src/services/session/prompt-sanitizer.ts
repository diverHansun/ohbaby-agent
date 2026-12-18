import { sliceHeadSafe } from "../../utils/truncate.js";
const DEFAULT_TITLE_PROMPT_MAX_LENGTH = 2_000;
const DEFAULT_TEMPORARY_TITLE_MAX_LENGTH = 48;
const REDACTION = "[redacted]";
const LEGACY_NEW_SESSION_TITLE_PATTERN = /^New session\s+-\s+.+$/u;

export interface SanitizePromptOptions {
  readonly maxLength?: number;
}

export function sanitizePromptForSessionTitle(
  prompt: string,
  options: SanitizePromptOptions = {},
): string {
  const maxLength = options.maxLength ?? DEFAULT_TITLE_PROMPT_MAX_LENGTH;
  return truncateText(
    normalizeWhitespace(redactPromptSecrets(prompt)),
    maxLength,
  );
}

export function sessionTitleIntent(
  text: string,
  namingSource?: import("ohbaby-sdk").UiPromptNamingSource,
  firstImageName?: string,
): string {
  return namingSource
    ? namingSource.request.trim() || namingSource.skillName
    : text.trim() || firstImageName || text;
}

export function createTemporarySessionTitle(
  firstUserMessage: string,
  maxLength = DEFAULT_TEMPORARY_TITLE_MAX_LENGTH,
): string {
  const title = sanitizePromptForSessionTitle(firstUserMessage, { maxLength });
  return title === "" ? "Untitled session" : title;
}

export function isDefaultSessionTitle(title: string): boolean {
  const normalized = normalizeWhitespace(title);
  return (
    normalized === "" ||
    normalized === "New session" ||
    normalized === "Untitled session" ||
    normalized === "(Empty response)" ||
    // A numbered fork title remains visible even when its base is a legacy default title.
    (LEGACY_NEW_SESSION_TITLE_PATTERN.test(normalized) &&
      !/ \(\d+\)$/u.test(normalized))
  );
}

const COOKIE_PAIR =
  /[!#$%&'*+\-.^_`|~0-9A-Za-z]+=(?:"(?:[^"\\\r\n]|\\[\s\S])*"|[\x21\x23-\x3A\x3C-\x7E])*/
    .source;
const COOKIE_HEADER = new RegExp(
  String.raw`\b((?:set-)?cookie[ \t]*:[ \t]*)${COOKIE_PAIR}(?:;[ \t]*${COOKIE_PAIR})*`,
  "gi",
);

const UNQUOTED_VALUE = /(?:(?!["',;}\]<>])[\x21-\x7E])+/.source;
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`\b([a-z0-9_]*(?:api[_-]?key|token|secret|password|passwd|pwd)[a-z0-9_]*["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|${UNQUOTED_VALUE})`,
  "gi",
);
const BARE_BEARER = new RegExp(
  String.raw`\b(bearer[ \t]+)(${UNQUOTED_VALUE})`,
  "gi",
);

function redactCredential(match: string, prefix: string, data: string): string {
  const quote = data[0];
  if (quote === '"' || quote === "'") return prefix + quote + REDACTION + quote;
  // Short words after a colon or Bearer may be prose, even in "password: hunter".
  if (!prefix.includes("=") && data.length < 16 && !/\d/u.test(data))
    return match;
  return prefix + REDACTION;
}

export function redactPromptSecrets(value: string): string {
  return value
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gu,
      REDACTION,
    )
    .replace(
      /\b(authorization[ \t]*:[ \t]*(?:bearer|basic)[ \t]+)(?:(?!["',;])[\x21-\x7E])+/gi,
      "$1" + REDACTION,
    )
    .replace(COOKIE_HEADER, "$1" + REDACTION)
    .replace(SECRET_ASSIGNMENT, redactCredential)
    .replace(BARE_BEARER, redactCredential)
    .replace(/\bsk-[a-z0-9_-]{8,}\b/giu, REDACTION)
    .replace(/\bgh[pousr]_[a-z0-9_]{8,}\b/giu, REDACTION);
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function truncateText(value: string, maxLength: number): string {
  const normalizedMaxLength = Math.max(0, Math.floor(maxLength));
  if (value.length <= normalizedMaxLength) {
    return sliceHeadSafe(value, value.length);
  }
  if (normalizedMaxLength <= 3) {
    return ".".repeat(normalizedMaxLength);
  }
  return `${sliceHeadSafe(value, normalizedMaxLength - 3).trimEnd()}...`;
}

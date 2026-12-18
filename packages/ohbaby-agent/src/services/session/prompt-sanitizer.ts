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

const COOKIE_NAME = /[!#$%&'*+\-.^_`|~0-9A-Za-z]+/.source;
const COOKIE_HEADER = new RegExp(
  String.raw`\b((?:set-)?cookie[ \t]*:[ \t]*)${COOKIE_NAME}=`,
  "gi",
);
const NEXT_COOKIE_PAIR = new RegExp(String.raw`;[ \t]*${COOKIE_NAME}=`, "y");

// A Cookie header may itself be quoted in a JSON log. Keep the two kinds of
// quotes separate so an unfinished cookie cannot consume the next log field.
const QUOTED_VALUE = /"(?:[^"\\\r\n]|\\[^\r\n])*"?/y;
const LOG_QUOTED_VALUE =
  /\\"(?:[^"\\\r\n]|\\[^"\\\r\nrn]|\\\\(?:\\["\\])?)*(?:\\")?/y;
const BARE_VALUE = /(?:\\\\|(?!\\[rn])[\x21\x23-\x3A\x3C-\x7E])*/y;

function cookieValueEnd(text: string, start: number): number {
  // Skip a quoted or structured prefix, then mask any attached bare suffix.
  let i = start;
  let depth = 0;
  let canQuote = true;
  do {
    const char = text[i];
    if (!char || char === "\n" || char === "\r") break;
    if (char === '"' || text.startsWith('\\"', i)) {
      // A quote after a JSON value closes the surrounding log field.
      if (!canQuote) break;
      const quote = char === '"' ? QUOTED_VALUE : LOG_QUOTED_VALUE;
      quote.lastIndex = i;
      quote.test(text);
      i = quote.lastIndex;
      canQuote = false;
      continue;
    }
    if (char === "{" || char === "[") depth++;
    else if (!depth || char === ";" || char === "\\" || char > "~") break;
    else if (char === "}" || char === "]") depth--;
    if (char !== " " && char !== "\t") canQuote = "{[,:".includes(char);
    i++;
  } while (depth > 0);
  BARE_VALUE.lastIndex = i;
  BARE_VALUE.test(text);
  return BARE_VALUE.lastIndex;
}

function redactCookies(text: string): string {
  let result = "";
  let end = 0;
  for (let match; (match = COOKIE_HEADER.exec(text)); ) {
    result += text.slice(end, match.index) + match[1] + REDACTION;
    NEXT_COOKIE_PAIR.lastIndex = COOKIE_HEADER.lastIndex;
    do {
      end = cookieValueEnd(text, NEXT_COOKIE_PAIR.lastIndex);
      NEXT_COOKIE_PAIR.lastIndex = end;
    } while (NEXT_COOKIE_PAIR.test(text));
    COOKIE_HEADER.lastIndex = end;
  }
  return result + text.slice(end);
}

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
  const sanitized = value
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gu,
      REDACTION,
    )
    .replace(
      /\b(authorization[ \t]*:[ \t]*(?:bearer|basic)[ \t]+)(?:(?!["',;])[\x21-\x7E])+/gi,
      "$1" + REDACTION,
    );
  return redactCookies(sanitized)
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

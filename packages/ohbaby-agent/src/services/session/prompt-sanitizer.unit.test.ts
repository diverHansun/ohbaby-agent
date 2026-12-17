import { describe, expect, it } from "vitest";
import {
  createTemporarySessionTitle,
  sessionTitleIntent,
  isDefaultSessionTitle,
  redactPromptSecrets,
  sanitizePromptForSessionTitle,
} from "./prompt-sanitizer.js";

describe("session prompt sanitizer", () => {
  it("uses skill args or the skill name for provisional titles without reading expansion", () => {
    expect(
      createTemporarySessionTitle(
        sessionTitleIntent("execution body", {
          skillName: "using-superpowers",
          request: "",
        }),
      ),
    ).toBe("using-superpowers");
    expect(
      createTemporarySessionTitle(
        sessionTitleIntent("execution body", {
          skillName: "review",
          request: "Fix switching // 中文注释",
        }),
      ),
    ).toBe("Fix switching // 中文注释");
    expect(sessionTitleIntent("plain user request")).toBe("plain user request");
  });

  it("redacts common secrets before sending prompt text to the title model", () => {
    const sanitized = sanitizePromptForSessionTitle(
      [
        "请帮我检查登录失败",
        "OPENAI_API_KEY=sk-ai-v1-secret-token",
        "Authorization: Bearer ghp_super_secret_token",
        "password: hunter2",
      ].join("\n"),
    );

    expect(sanitized).toContain("OPENAI_API_KEY=[redacted]");
    expect(sanitized).toContain("Authorization: Bearer [redacted]");
    expect(sanitized).toContain("password: [redacted]");
    expect(sanitized).not.toContain("sk-ai-v1-secret-token");
    expect(sanitized).not.toContain("ghp_super_secret_token");
    expect(sanitized).not.toContain("hunter2");
  });

  it("redacts cookie pairs while preserving prose and flag attributes", () => {
    const prose = "fix the cookie: banner bug";
    expect(redactPromptSecrets(prose)).toBe(prose);
    expect(redactPromptSecrets("Cookie: sid=secret123; a=1")).toBe(
      "Cookie: [redacted]",
    );
    expect(redactPromptSecrets("Set-Cookie: sid=secret123; Secure")).toBe(
      "Set-Cookie: [redacted]; Secure",
    );
  });

  it("redacts credential values from JSON-shaped prompt text", () => {
    const sanitized = sanitizePromptForSessionTitle(
      JSON.stringify({
        apiKey: "json-api-key-canary",
        nested: { password: "json-password-canary" },
      }),
    );

    expect(sanitized).toContain('"apiKey":"[redacted]"');
    expect(sanitized).toContain('"password":"[redacted]"');
    expect(sanitized).not.toContain("json-api-key-canary");
    expect(sanitized).not.toContain("json-password-canary");
  });

  it("preserves valid JSON while redacting quoted values with escapes", () => {
    const sanitized = redactPromptSecrets(
      JSON.stringify({
        apiKey: "prefix'json-apostrophe-canary",
        password: 'prefix "json-quote-canary',
        token: "prefix\\json-backslash-canary",
      }),
    );

    expect(JSON.parse(sanitized)).toEqual({
      apiKey: "[redacted]",
      password: "[redacted]",
      token: "[redacted]",
    });
    expect(sanitized).not.toContain("json-apostrophe-canary");
    expect(sanitized).not.toContain("json-quote-canary");
    expect(sanitized).not.toContain("json-backslash-canary");
  });

  it("collapses whitespace and truncates first-message prompt text", () => {
    const sanitized = sanitizePromptForSessionTitle(
      `  first line\n\nsecond line ${"x".repeat(200)}`,
      { maxLength: 40 },
    );

    expect(sanitized).toBe("first line second line xxxxxxxxxxxxxx...");
  });

  it("cuts a title before a supplementary character when only its first unit fits", () => {
    expect(sanitizePromptForSessionTitle("abcd🚀xyz", { maxLength: 8 })).toBe(
      "abcd...",
    );
  });

  it("creates a short temporary title from the first user message", () => {
    const title = createTemporarySessionTitle(
      `  请分析这个报错并修复 ${"很长".repeat(40)} TOKEN=secret-value  `,
    );

    expect(title).toContain("请分析这个报错并修复");
    expect(title).toContain("...");
    expect(title).not.toContain("secret-value");
    expect(title.length).toBeLessThanOrEqual(48);
  });

  it("recognizes placeholder titles as default session titles", () => {
    expect(isDefaultSessionTitle("")).toBe(true);
    expect(isDefaultSessionTitle("  New session  ")).toBe(true);
    expect(isDefaultSessionTitle("Untitled session")).toBe(true);
    expect(isDefaultSessionTitle("(Empty response)")).toBe(true);
    expect(
      isDefaultSessionTitle("New session - 2026-06-10T10:00:00.000Z"),
    ).toBe(true);
    expect(isDefaultSessionTitle("Fix session title generation")).toBe(false);
    expect(isDefaultSessionTitle("New session details")).toBe(false);
  });
});

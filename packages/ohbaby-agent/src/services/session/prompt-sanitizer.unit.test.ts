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

  it("does not consume the next line after an unclosed Cookie quote", () => {
    expect(
      redactPromptSecrets('Cookie: sid="unfinished\r\n禁止写文件 "report"'),
    ).toBe('Cookie: [redacted]\r\n禁止写文件 "report"');
  });

  it.each([
    "sid=demo-sid",
    'sid="demo sid"',
    'sid="a\\";b"',
    'user={"id": 1, "alias": "demo-sid"}',
    'user={"id": 1',
    "data=[1, 2",
    "sid=literal\\nmore",
    'sid="ends-in-\\\\"; k="private"',
  ])("keeps adjacent JSON fields intact when masking %s", (pair) => {
    const log = { log: "Cookie: " + pair, instruction: "NEVER WRITE" };
    expect(redactPromptSecrets(JSON.stringify(log))).toBe(
      JSON.stringify({ ...log, log: "Cookie: [redacted]" }),
    );
  });

  it.each(["sid=demo", 'sid="unfinished', 'sid="demo"', 'user={"id": 1'])(
    "preserves the next line inside JSON logs after %s",
    (pair) => {
      const log = (value: string): string =>
        JSON.stringify({ message: `Cookie: ${value}\r\nNEVER push` });
      expect(redactPromptSecrets(log(pair))).toBe(log("[redacted]"));
    },
  );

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

  it.each([
    "检查登录 Cookie:修复登录按钮，禁止写文件",
    "检查 token:修复按钮，禁止写文件",
    "排查 token=空值，禁止写文件",
    "检查 Bearer 认证，禁止写文件",
    "fix the cookie: banner bug",
    "Check token: never write outside workspace",
    "Check token: do-not-write outside",
    "Check Bearer never write outside",
    "password: hunter",
    "token: abcdefghijklmno",
    "Bearer abcdefghijklmno",
  ])("preserves prose in %s", (text) => {
    expect(redactPromptSecrets(text)).toBe(text);
  });

  it("keeps the prohibition after an apostrophe in an assignment", () => {
    expect(
      redactPromptSecrets("token=it's broken, don't write outside"),
    ).toContain("don't write outside");
  });

  it.each([
    [
      "Authorization: Basic YWxhZA==，禁止写文件",
      "Authorization: Basic [redacted]，禁止写文件",
    ],
    [
      "Authorization: Bearer ghp_xxx，禁止写文件",
      "Authorization: Bearer [redacted]，禁止写文件",
    ],
    ["token: abc123，禁止写文件", "token: [redacted]，禁止写文件"],
    ["OPENAI_API_KEY=sk-ai-v1-secret", "OPENAI_API_KEY=[redacted]"],
    ["token: abcdefghijklmnop", "token: [redacted]"],
    ["Bearer abc1，禁止写文件", "Bearer [redacted]，禁止写文件"],
    ["token: Bearer abc123", "token: Bearer [redacted]"],
    ["Bearer abcdefghijklmnop", "Bearer [redacted]"],
    [
      "-----BEGIN RSA PRIVATE KEY-----\nsecret\n-----END RSA PRIVATE KEY-----",
      "[redacted]",
    ],
  ])(
    "masks credentials without swallowing instructions in %s",
    (text, expected) => {
      expect(redactPromptSecrets(text)).toBe(expected);
    },
  );

  it.each([
    'sid="demo-sid"',
    'sid="unfinished',
    'sid="abc"secret2',
    'sid={"a":"b"}secret',
    'user={"meta":{"id":1}, "alias": "demo-sid"}',
    'data=["}", {"alias":"demo-sid"}]',
    'user={"id": 123, "alias": "demo-sid"}; k=private',
    'sid="a;b"; $Version=1; k="v"',
    'sid="a\\";b"; k=private',
    "sid=ab&cd; k=private",
    "sid=ab|cd'ef; k=private",
    'user={"id":1,"token":"s"}; k=private',
    "sid=secret123; a=1",
  ])("redacts all cookie pairs in %s", (pairs) => {
    expect(redactPromptSecrets("Cookie: " + pairs)).toBe("Cookie: [redacted]");
  });

  it("preserves cookie attributes and trailing instructions", () => {
    expect(redactPromptSecrets("Cookie: tok={abc，禁止写文件")).toBe(
      "Cookie: [redacted]，禁止写文件",
    );
    expect(redactPromptSecrets("Cookie: tok={abc; Secure")).toBe(
      "Cookie: [redacted]; Secure",
    );
    expect(
      redactPromptSecrets("Cookie: sid=\"demo-sid\"; a='b'，禁止写文件"),
    ).toBe("Cookie: [redacted]，禁止写文件");
    expect(redactPromptSecrets('Set-Cookie: sid="demo-sid"; Secure')).toBe(
      "Set-Cookie: [redacted]; Secure",
    );
  });

  it("keeps user restrictions in sanitized titles", () => {
    expect(
      sanitizePromptForSessionTitle(
        'Authorization: Basic YWxhZA==，禁止写文件\n检查 token:修复按钮，禁止写文件\nCheck token: never write outside\nCookie: sid="demo-sid"，禁止写文件',
      ),
    ).toBe(
      "Authorization: Basic [redacted]，禁止写文件 检查 token:修复按钮，禁止写文件 Check token: never write outside Cookie: [redacted]，禁止写文件",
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

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IrisError,
  checkEmptyContent,
  contains,
  containsOrEqual,
  formatError,
  formatWithLineNumbers,
  getErrorMessage,
  lazy,
  lazyAsync,
  normalizePath,
  overlaps,
  truncateIfTooLong,
} from "./index.js";

import {
  sanitizeToolText,
  sliceHeadSafe,
  sliceTailSafe,
  truncateHeadTailSafe,
} from "./truncate.js";

describe("IrisError", () => {
  it("stores code, message, metadata and serializes them", () => {
    const cause = new Error("cause");
    const error = new IrisError(
      "TEST_ERROR",
      "Test failed",
      { key: "value" },
      { cause },
    );

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("IrisError");
    expect(error.code).toBe("TEST_ERROR");
    expect(error.data).toEqual({ key: "value" });
    expect(error.cause).toBe(cause);
    expect(error.toObject()).toEqual({
      code: "TEST_ERROR",
      data: { key: "value" },
      message: "Test failed",
    });
    expect(IrisError.isInstance(error)).toBe(true);
  });

  it("formats unknown errors without losing useful messages", () => {
    expect(formatError(new IrisError("CODE", "A problem"))).toBe(
      "[CODE] A problem",
    );
    expect(
      formatError(
        Object.assign(new Error("Deserialized problem"), {
          code: "STABLE_CODE",
        }),
      ),
    ).toBe("[STABLE_CODE] Deserialized problem");
    expect(
      formatError(
        Object.assign(new Error("Unsafe code"), { code: "unsafe\ncode" }),
      ),
    ).toBe("Unsafe code");
    expect(formatError(new Error("Native problem"))).toBe("Native problem");
    expect(formatError("plain")).toBe("plain");
    expect(getErrorMessage({ message: "object message" })).toBe(
      "object message",
    );
  });
});

describe("path helpers", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-utils-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  it("normalizes paths and checks containment without treating equality as containment", () => {
    const root = path.resolve("workspace");
    const child = path.join(root, "src", "file.ts");

    expect(normalizePath(path.join(root, ".", "src", ".."))).toBe(root);
    expect(contains(root, child)).toBe(true);
    expect(contains(root, root)).toBe(false);
    expect(containsOrEqual(root, root)).toBe(true);
    expect(contains(root, path.resolve("workspace-other", "file.ts"))).toBe(
      false,
    );
    expect(contains(root, path.join(root, "..", "outside.ts"))).toBe(false);
  });

  it("detects overlapping path ranges", () => {
    const root = path.resolve("workspace");
    const child = path.join(root, "src");
    const other = path.resolve("other");

    expect(overlaps(root, child)).toBe(true);
    expect(overlaps(child, root)).toBe(true);
    expect(overlaps(root, root)).toBe(true);
    expect(overlaps(root, other)).toBe(false);
  });

  it("resolves existing symlink ancestors before checking missing descendants", async () => {
    const root = path.join(tempRoot, "root");
    const outside = path.join(tempRoot, "outside");
    const link = path.join(root, "linked-outside");
    const missingDescendant = path.join(link, "new-file.txt");
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, link, "junction");

    expect(contains(root, missingDescendant)).toBe(false);
    expect(containsOrEqual(root, missingDescendant)).toBe(false);
  });
});

describe("lazy helpers", () => {
  it("initializes sync values once", () => {
    const init = vi.fn(() => ({ value: Math.random() }));
    const getter = lazy(init);

    const first = getter();
    const second = getter();

    expect(first).toBe(second);
    expect(init).toHaveBeenCalledTimes(1);
  });

  it("reuses the same promise for async initialization", async () => {
    const init = vi.fn(() => Promise.resolve("ready"));
    const getter = lazyAsync(init);

    const first = getter();
    const second = getter();

    expect(first).toBe(second);
    await expect(first).resolves.toBe("ready");
    expect(init).toHaveBeenCalledTimes(1);
  });

  it("caches async initialization failures", async () => {
    const error = new Error("not ready");
    const init = vi.fn(() => Promise.reject(error));
    const getter = lazyAsync(init);

    const first = getter();
    const second = getter();

    expect(first).toBe(second);
    await expect(first).rejects.toBe(error);
    await expect(getter()).rejects.toBe(error);
    expect(init).toHaveBeenCalledTimes(1);
  });
});

describe("format helpers", () => {
  it("formats content with line numbers and split markers for long lines", () => {
    const result = formatWithLineNumbers(["ok", "abcdef"], {
      maxLineLength: 3,
      startLine: 10,
    });

    expect(result).toBe("10: ok\n11.1: abc\n11.2: def");
  });

  it("preserves supplementary characters across line splits, including width one", () => {
    const line = "a🚀𠮷b";
    for (const width of [1, 2, 3]) {
      const chunks = formatWithLineNumbers(line, { maxLineLength: width })
        .split("\n")
        .map((part) => part.split(": ")[1]);
      expect(chunks.join("")).toBe(line);
      for (const chunk of chunks)
        expect(JSON.stringify(chunk)).not.toMatch(/\\u[dD][89a-fA-F]/u);
    }
  });

  it("detects empty content", () => {
    expect(checkEmptyContent("  \n\t")).toBe("File is empty.");
    expect(checkEmptyContent("content")).toBeNull();
  });
});

describe("truncate helpers", () => {
  it("respects UTF-8 and UTF-16 cut boundaries and repairs pre-existing lone surrogates", () => {
    for (const slice of [sliceHeadSafe, sliceTailSafe]) {
      expect(slice("中", 1, 2)).toBe("");
      expect(slice("🚀", 1)).toBe("");
      expect(slice("🚀", 2, 3)).toBe("");
      expect(slice("🚀", 2, 4)).toBe("🚀");
      expect(slice("a\ud800b", 3)).toBe("a�b");
    }
    expect(sliceHeadSafe("a🚀b", 2)).toBe("a");
    expect(sliceTailSafe("a🚀b", 2)).toBe("b");
    expect(sanitizeToolText("a\x00\x03\x1b\uFFF9\uFFFA\uFFFB\t\n\r中🚀")).toBe(
      "a\t\n\r中🚀",
    );
  });

  it("counts the actual head, tail and omission notice against both limits", () => {
    const text = "头🚀".repeat(20_000) + "TAIL";
    const { text: clipped, truncated } = truncateHeadTailSafe(
      text,
      { maxUnits: 32_000, maxBytes: 65_536 },
      { marker: (n) => `[${String(n)}]` },
    );
    expect(truncated).toBe(true);
    const [, head, omitted, tail] = /^(.*)\[(\d+)\](.*)$/u.exec(clipped) ?? [];
    expect(text.startsWith(head) && text.endsWith(tail)).toBe(true);
    expect(Number(omitted)).toBe(text.length - head.length - tail.length);
    expect(clipped.length).toBeLessThanOrEqual(32_000);
    expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(65_536);
    expect(clipped.endsWith("TAIL")).toBe(true);
    const snapped = truncateHeadTailSafe(
      "abc\nx" + "z".repeat(16) + "a\n" + "y".repeat(9),
      { maxUnits: 22 },
      { headRatio: 0.5, marker: () => "#" },
    );
    expect(snapped.text).toMatch(/#y{9}$/u);
  });

  it("bounds displayed strings and complete path entries including newlines and the guidance marker", () => {
    const paths = Array.from(
      { length: 1000 },
      (_, i) => String(i) + "路".repeat(30),
    );
    const text = "中".repeat(30_000);
    const rows = truncateIfTooLong(paths);
    expect(rows.at(-1)).toBe("... [results truncated]");
    expect(rows.slice(0, -1)).toEqual(paths.slice(0, rows.length - 1));
    for (const output of [rows.join("\n"), truncateIfTooLong(text)]) {
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(65_536);
      expect(output).toContain("[results truncated]");
    }
  });

  it("does not truncate short values", () => {
    expect(truncateIfTooLong("short", 10)).toBe("short");
    expect(truncateIfTooLong(["a", "b"], 10)).toEqual(["a", "b"]);
  });

  it("truncates long strings and arrays with a guidance marker", () => {
    const stringResult = truncateIfTooLong("abcdefghij", 2);
    const arrayResult = truncateIfTooLong(["alpha", "beta", "gamma"], 3);

    expect(stringResult).toBe("abcdefgh\n\n... [results truncated]");
    expect(arrayResult).toEqual(["alpha", "beta", "... [results truncated]"]);
  });
});

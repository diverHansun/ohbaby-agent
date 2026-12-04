import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  detectImageMimeType,
  expandImagePath,
  loadUploadImages,
  pickImageFiles,
  splitUploadArgs,
} from "./image-upload.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

describe("image upload", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ohbaby-upload-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("detects the four image types from their bytes", () => {
    expect(detectImageMimeType(PNG)).toBe("image/png");
    expect(detectImageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0]))).toBe(
      "image/jpeg",
    );
    expect(detectImageMimeType(Buffer.from("GIF89a.."))).toBe("image/gif");
    expect(detectImageMimeType(Buffer.from("RIFF0000WEBPVP8 "))).toBe(
      "image/webp",
    );
    expect(detectImageMimeType(Buffer.from("%PDF-1.7"))).toBeUndefined();
  });

  it("keeps Windows backslashes and quoted spaces, and honours POSIX escapes", () => {
    expect(
      splitUploadArgs(
        String.raw`C:\Users\Me\x.png "C:\My Pics\y.png"`,
        "win32",
      ),
    ).toEqual([String.raw`C:\Users\Me\x.png`, String.raw`C:\My Pics\y.png`]);
    expect(
      splitUploadArgs(String.raw`My\ Pic.png 'a b.png' "c.png"`, "darwin"),
    ).toEqual(["My Pic.png", "a b.png", "c.png"]);
  });

  it("expands home and relative paths using the selected platform", () => {
    expect(expandImagePath("~/a.png", "/work", "/home/me", "linux")).toBe(
      "/home/me/a.png",
    );
    expect(expandImagePath("pics/a.png", "/work", "/home/me", "linux")).toBe(
      "/work/pics/a.png",
    );
    expect(expandImagePath("~/pics/a.png", "C:\\Work", "C:\\Me", "win32")).toBe(
      String.raw`C:\Me\pics\a.png`,
    );
    expect(
      expandImagePath(
        String.raw`x.png`,
        String.raw`C:\Work`,
        "C:\\Me",
        "win32",
      ),
    ).toBe(String.raw`C:\Work\x.png`);
  });

  it("reads several local files as raw base64, including an unquoted path with spaces", async () => {
    writeFileSync(join(dir, "my shot.png"), PNG);
    writeFileSync(join(dir, "b.png"), PNG);
    const spaced = await loadUploadImages("my shot.png", [], { cwd: dir });
    expect(spaced).toEqual([
      {
        name: "my shot.png",
        mimeType: "image/png",
        data: PNG.toString("base64"),
      },
    ]);
    const many = await loadUploadImages(`b.png "my shot.png"`, [], {
      cwd: dir,
    });
    expect(many.map((image) => image.name)).toEqual(["b.png", "my shot.png"]);
  });

  it("attaches nothing when one file is not a supported image", async () => {
    writeFileSync(join(dir, "a.png"), PNG);
    writeFileSync(join(dir, "doc.png"), "not an image");
    await expect(
      loadUploadImages("a.png doc.png", [], { cwd: dir }),
    ).rejects.toThrow("doc.png is not a PNG, JPEG, WebP or GIF image");
    await expect(
      loadUploadImages("missing.png", [], { cwd: dir }),
    ).rejects.toThrow("Cannot read image: missing.png");
  });

  it("enforces the per-image and total size limits", async () => {
    writeFileSync(
      join(dir, "big.png"),
      Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]),
    );
    await expect(loadUploadImages("big.png", [], { cwd: dir })).rejects.toThrow(
      "larger than 10 MiB",
    );
    writeFileSync(join(dir, "a.png"), PNG);
    const attached = [
      { name: "x", mimeType: "image/png", data: "A".repeat(28_000_000) },
    ];
    await expect(
      loadUploadImages("a.png", attached, { cwd: dir }),
    ).rejects.toThrow("Images must total 20 MiB or less");
  });

  it("checks the remaining total before reading a file and stops at the first that does not fit", async () => {
    writeFileSync(join(dir, "a.png"), PNG);
    // Unreadable: reaching readFile would report "Cannot read image" instead.
    writeFileSync(join(dir, "locked.png"), PNG);
    chmodSync(join(dir, "locked.png"), 0o000);
    const nearlyFull = [
      {
        name: "x",
        mimeType: "image/png",
        // 20 MiB minus 11 bytes: a.png (10 bytes) fits, then locked.png does not.
        data: "A".repeat(((20 * 1024 * 1024 - 11) / 3) * 4),
      },
    ];
    await expect(
      loadUploadImages("a.png locked.png missing.png", nearlyFull, {
        cwd: dir,
      }),
    ).rejects.toThrow("Images must total 20 MiB or less");
    chmodSync(join(dir, "locked.png"), 0o600);
  });

  it("opens the picker without arguments; cancel attaches nothing", async () => {
    writeFileSync(join(dir, "p.png"), PNG);
    const pick = vi.fn(() => Promise.resolve([join(dir, "p.png")]));
    expect(
      (await loadUploadImages("  ", [], { pick })).map((image) => image.name),
    ).toEqual(["p.png"]);
    const run = vi.fn(() => Promise.resolve({ code: 1, stdout: "" }));
    await expect(pickImageFiles("darwin", run)).resolves.toEqual([]);
    expect(run).toHaveBeenCalledWith("osascript", expect.any(Array));
    await expect(
      pickImageFiles("linux", () =>
        Promise.resolve({ code: 0, stdout: "/a b.png\n/c.png\n" }),
      ),
    ).resolves.toEqual(["/a b.png", "/c.png"]);
  });
});

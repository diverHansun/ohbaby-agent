// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildVisualFile, outlineVisual } from "./visual-file-page.js";
import {
  downloadVisual,
  prepareVisualFile,
  VISUAL_FILE_LIMIT,
  visualFailureText,
} from "./visual-file.js";

const loadThree = vi.hoisted(() => vi.fn(() => "var THREE = '$&';"));
vi.mock("./visual-three.js", () => ({ loadThreeSource: loadThree }));
const saved = vi.hoisted(() => vi.fn<(blob: Blob, name: string) => void>());
vi.mock("./download-file.js", () => ({ downloadBlob: saved }));

const META = '<meta name="ohbaby-visual" content="three">';
const page = (body: string, head = ""): string =>
  `<!doctype html>\n<html lang="zh">\n<head>${head}</head>\n<body>${body}</body>\n</html>`;

afterEach(() => {
  vi.clearAllMocks();
});

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (): void => {
      resolve(reader.result as string);
    };
    reader.onerror = (): void => {
      reject(new Error("cannot read blob"));
    };
    reader.readAsText(blob);
  });
}

describe("recognising a complete file", () => {
  it.each([
    "<p>fragment</p>",
    "<html><head></head><body></body></html>",
    "<!doctype html><head></head><body></body>",
    "<!doctype html><html><body></body></html>",
    "<!doctype html><html><head></head><p>x</p></html>",
    "<!doctype html><html><script>1</script><head></head><body></body></html>",
    "<!-- <!doctype html><html><head></head><body></body></html> -->",
  ])("rejects %j", async (text) => {
    await expect(prepareVisualFile(text)).rejects.toMatchObject({
      failure: { kind: "invalid" },
    });
  });

  it("reads the title, and the Three.js request only from the head", () => {
    expect(
      outlineVisual(page("", `<title> 弹簧 &amp; 斜坡 </title>${META}`)),
    ).toMatchObject({ title: "弹簧 & 斜坡", three: true });
    for (const text of [
      page(META),
      page("", `<!-- ${META} -->`),
      page("", `<script>const s = '${META}'</script>`),
      page("", '<meta name="ohbaby-visual" content="other">'),
    ])
      expect(outlineVisual(text)?.three).toBe(false);
  });

  it("counts the file's own characters", async () => {
    const empty = page("").length;
    const full = page("x".repeat(VISUAL_FILE_LIMIT - empty));
    await expect(prepareVisualFile(full)).resolves.toBeDefined();
    await expect(prepareVisualFile(`${full} `)).rejects.toMatchObject({
      failure: { kind: "tooLong" },
    });
  });
});

describe("the preview page", () => {
  it("puts the policy first and keeps the file in order", async () => {
    const text = `<!-- note -->${page("<script>for(;;) a()</script>", "<style>p{}</style><script>first()</script>")}`;
    const { html } = await prepareVisualFile(text);
    const order = [
      "<!-- note --><!doctype html><meta charset",
      "default-src 'none'",
      ":where(html)",
      "parent.postMessage",
      '<html lang="zh">',
      "<style>p{}</style>",
      "first()",
      "for(;;) {__ohbabyCheckLoop();a()}",
    ].map((part) => html.indexOf(part));
    expect(order).not.toContain(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).not.toContain("THREE");
    expect(loadThree).not.toHaveBeenCalled();

    const parsed = new DOMParser().parseFromString(html, "text/html");
    expect(parsed.compatMode).toBe("CSS1Compat");
    expect(parsed.documentElement.lang).toBe("zh");
    expect(parsed.head.firstElementChild?.getAttribute("charset")).toBe(
      "utf-8",
    );
  });

  it("loads Three.js untouched, before the file's own scripts", async () => {
    const { html } = await prepareVisualFile(
      page("", `<script>scene()</script>${META}`),
    );
    expect(html).toContain("<script>var THREE = '$&';</script>");
    expect(html.indexOf("var THREE")).toBeLessThan(html.indexOf("scene()"));
  });

  it("says when Three.js cannot load", async () => {
    loadThree.mockImplementationOnce(() => {
      throw new Error("offline");
    });
    await expect(prepareVisualFile(page("", META))).rejects.toMatchObject({
      failure: { kind: "three" },
    });
  });

  it("guards loops in templates", async () => {
    const { html } = await prepareVisualFile(
      page("<template><script>while(1);</script></template>"),
    );
    expect(html).toContain("while(1){__ohbabyCheckLoop();;}");
  });

  it("does not run a script it cannot check", async () => {
    await expect(
      prepareVisualFile(page("<script>while (</script>")),
    ).rejects.toThrow(SyntaxError);
  });
});

describe("the downloaded file", () => {
  it("wraps the page without changing it or talking to ohbaby", async () => {
    const script = `const s = "&quot; </scr" + 'ipt> "';`;
    await downloadVisual(
      page(
        `<p>"&amp;"</p><script>${script}</script>`,
        "<title>A</title><title>B</title>",
      ),
      "spring.html",
    );
    const [blob, name] = saved.mock.calls[0];
    expect(name).toBe("spring.html");
    const html = await readBlob(blob);
    expect(html).not.toContain("postMessage");
    expect(html).not.toContain("THREE");

    const outer = new DOMParser().parseFromString(html, "text/html");
    expect(outer.title).toBe("A");
    expect(outer.scripts).toHaveLength(0);
    const iframes = outer.querySelectorAll("iframe");
    expect(iframes).toHaveLength(1);
    expect(iframes[0].getAttribute("sandbox")).toBe("allow-scripts");
    const inner = new DOMParser().parseFromString(
      iframes[0].getAttribute("srcdoc") ?? "",
      "text/html",
    );
    expect(inner.querySelector("p")?.textContent).toBe('"&"');
    expect([...inner.scripts].at(-1)?.textContent).toBe(script);
  });

  it("falls back to the file name and includes Three.js on request", async () => {
    await downloadVisual(page("", META), 'a"<b>.html');
    const html = await readBlob(saved.mock.calls[0][0]);
    expect(new DOMParser().parseFromString(html, "text/html").title).toBe(
      'a"<b>.html',
    );
    expect(html).toContain("var THREE");
  });

  it("keeps the loop message out of the script's syntax", () => {
    const html = buildVisualFile(page(""), {
      start: "<!doctype html>".length,
      title: "t",
      loopMessage: '</script><b>"',
    });
    const inner =
      new DOMParser()
        .parseFromString(html, "text/html")
        .querySelector("iframe")
        ?.getAttribute("srcdoc") ?? "";
    expect(inner).toContain(String.raw`"\u003c/script>\u003cb>\""`);
  });

  it("refuses what the preview refuses", async () => {
    await expect(downloadVisual("<p>", "a.html")).rejects.toThrow();
    expect(saved).not.toHaveBeenCalled();
  });
});

it("words each failure", () => {
  expect(visualFailureText({ kind: "loop" })).toBe(
    "Drawing stopped because a loop ran too long.",
  );
  expect(visualFailureText({ kind: "error", detail: "x is not defined" })).toBe(
    "Couldn't show this drawing: x is not defined",
  );
  expect(visualFailureText({ kind: "timeout" })).toContain("5 seconds");
});

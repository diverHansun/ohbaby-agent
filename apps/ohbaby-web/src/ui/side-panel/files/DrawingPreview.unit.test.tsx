// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MermaidPreview, SvgPreview } from "./DrawingPreview.js";
import { renderedKind } from "./file-format.js";

const mermaid = vi.hoisted(() => ({
  draw: vi.fn<(source: string) => Promise<string | undefined>>(),
}));
vi.mock("../../shared/markdown-mermaid.js", async (original) => ({
  ...(await original<object>()),
  renderDiagram: mermaid.draw,
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let view: HTMLElement;
let root: Root;
const blobs: Blob[] = [];
const revoke = vi.fn();
const urls = ["createObjectURL", "revokeObjectURL"] as const;
const previous = urls.map((name) => Object.getOwnPropertyDescriptor(URL, name));

beforeEach(() => {
  blobs.length = 0;
  // jsdom has neither.
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: (blob: Blob) => `blob:svg-${String(blobs.push(blob))}`,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: revoke,
  });
  view = document.createElement("div");
  document.body.append(view);
  root = createRoot(view);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  view.remove();
  revoke.mockReset();
  mermaid.draw.mockReset();
  urls.forEach((name, index) => {
    const descriptor = previous[index];
    if (descriptor) Object.defineProperty(URL, name, descriptor);
    else Reflect.deleteProperty(URL, name);
  });
});

async function show(node: ReactElement): Promise<void> {
  await act(async () => {
    root.render(node);
    await Promise.resolve();
  });
}

const source = <code>the source</code>;
const svgFile = (text: string): ReactElement => (
  <SvgPreview text={text} name="logo.svg" source={source} />
);
const diagramFile = (text: string): ReactElement => (
  <MermaidPreview text={text} source={source} />
);

describe("renderedKind", () => {
  it.each([
    ["README.MD", "markdown"],
    ["logo.SVG", "svg"],
    ["flow.mmd", "mermaid"],
    ["flow.mermaid", "mermaid"],
    ["page.html", undefined],
    ["svg", undefined],
  ])("%s is %s", (name, kind) => {
    expect(renderedKind(name)).toBe(kind);
  });
});

describe("SvgPreview", () => {
  it("shows the file as an image, never as page markup, and frees each URL", async () => {
    await show(svgFile("<svg><script>1</script></svg>"));
    const image = view.querySelector("img");
    expect(image?.getAttribute("src")).toBe("blob:svg-1");
    expect(image?.alt).toBe("logo.svg");
    expect(blobs[0]?.type).toBe("image/svg+xml");
    expect(view.querySelector("svg, script")).toBeNull();

    // The same text again keeps the image as it is.
    await show(svgFile("<svg><script>1</script></svg>"));
    expect(blobs).toHaveLength(1);

    await show(svgFile("<svg/>"));
    expect(view.querySelector("img")?.getAttribute("src")).toBe("blob:svg-2");
    expect(revoke.mock.calls).toEqual([["blob:svg-1"]]);

    await show(<p />);
    expect(revoke.mock.calls).toEqual([["blob:svg-1"], ["blob:svg-2"]]);
  });

  it("falls back to the source when it can't decode, and recovers", async () => {
    await show(svgFile("<svg"));
    act(() => {
      view.querySelector("img")?.dispatchEvent(new Event("error"));
    });
    expect(view.querySelector("img")).toBeNull();
    expect(view.querySelector('[role="status"]')?.textContent).toBe(
      "Image load failed",
    );
    expect(view.querySelector("code")?.textContent).toBe("the source");

    await show(svgFile("<svg/>"));
    expect(view.querySelector("img")?.getAttribute("src")).toBe("blob:svg-2");
    expect(view.querySelector("code")).toBeNull();
  });
});

describe("MermaidPreview", () => {
  it("drops a result that arrives after a newer one", async () => {
    const finish = new Map<string, (svg: string) => void>();
    mermaid.draw.mockImplementation(
      (text) =>
        new Promise((resolve) => {
          finish.set(text, resolve);
        }),
    );
    await show(diagramFile("old"));
    await show(diagramFile("new"));
    await act(async () => {
      finish.get("new")?.('<svg id="new"></svg>');
      await Promise.resolve();
    });
    await act(async () => {
      finish.get("old")?.('<svg id="old"></svg>');
      await Promise.resolve();
    });
    const svg = view.querySelector(".ohb-mermaid-diagram > svg");
    expect(svg?.id).toBe("new");
    expect(svg?.getAttribute("role")).toBe("img");
    expect(svg?.getAttribute("aria-label")).toBe("Mermaid diagram");
  });

  it("explains an oversized file without drawing it", async () => {
    mermaid.draw.mockResolvedValue("<svg></svg>");
    await show(diagramFile("x".repeat(20_001)));
    expect(mermaid.draw).not.toHaveBeenCalled();
    expect(view.querySelector('[role="status"]')?.textContent).toBe(
      "This file is too large to preview.",
    );
    expect(view.querySelector("code")).not.toBeNull();

    // The closing newline does not count.
    await show(diagramFile(`${"x".repeat(20_000)}\n`));
    expect(view.querySelector(".ohb-mermaid-diagram > svg")).not.toBeNull();
  });
});

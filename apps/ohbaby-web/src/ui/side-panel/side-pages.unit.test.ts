import { expect, it } from "vitest";
import { type SidePanelTab, sideTabLabel } from "./side-pages.js";

const files = (id: string, path?: string): SidePanelTab => ({
  id,
  kind: "files",
  state: path ? { preview: { root: "workspace", path } } : {},
});

it("names each Files tab by its file only while several are open", () => {
  const one = files("a", "src/parser.ts");
  expect(sideTabLabel(one, [one])).toEqual({ title: "Files" });

  const other = files("b", "docs/README.md");
  const empty = files("c");
  const tabs = [one, other, empty];
  expect(sideTabLabel(one, tabs)).toEqual({
    title: "parser.ts",
    detail: "src/parser.ts",
  });
  expect(sideTabLabel(other, tabs).title).toBe("README.md");
  expect(sideTabLabel(empty, tabs)).toEqual({ title: "Files" });
});

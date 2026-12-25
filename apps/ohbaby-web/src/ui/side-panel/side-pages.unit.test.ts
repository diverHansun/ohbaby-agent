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

it.each([
  ["pi", "", "pi · /srv/app"],
  ["pi", "ssh", "pi · /srv/app · ssh"],
  [undefined, "", "/srv/app"],
  [undefined, "zsh", "/srv/app · zsh"],
])(
  "names a terminal's device, path and known shell (%s, %s)",
  (remoteLabel, shell, detail) => {
    const tab: SidePanelTab = {
      id: "t",
      kind: "terminal",
      state: {
        terminal: {
          id: "t1",
          remoteLabel,
          directory: "/srv/app",
          title: "app",
          shell,
          createdAt: 1,
          state: shell ? "running" : "starting",
        },
      },
    };
    expect(sideTabLabel(tab).detail).toBe(detail);
  },
);

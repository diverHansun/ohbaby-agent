import type { UiMessage } from "ohbaby-sdk";
import { markdownMessages } from "./mock-markdown.js";
import sample from "./mock-visual.md?raw";

/**
 * `?mock=visual` shows `visual` blocks: SVG, Canvas, 3D, the height limit and
 * every kind of failure. `&stream=1` replays the answer, as in `?mock=markdown`.
 * `?mock=visual-loop` has one that never starts; it is apart because all
 * visuals share a process, so it would freeze the others too.
 */
const visual = (html: string): string => `\`\`\`visual\n${html}\n\`\`\``;

// Keep the deliberately unfinished fence outside the Markdown fixture.
export const VISUAL_SAMPLE = [
  sample.trimEnd(),
  "没有写完的图：",
  "```visual\n<p>写到一半",
].join("\n\n");

export const VISUAL_LOOP_SAMPLE = [
  "这张图在启动前进入死循环，5 秒后显示源码和原因：",
  visual("<p>死循环</p>\n<script>\n  while (true) {}\n</script>"),
  "后面的文字照常可以选中和滚动。",
].join("\n\n");

/** A user's own `visual` block stays as typed, above the answer. */
export function visualMessages(): readonly UiMessage[] {
  return [
    {
      id: "visual_u0",
      role: "user",
      createdAt: new Date(Date.now() - 7 * 60_000).toISOString(),
      parts: [{ type: "text", text: visual("<p>用户写的不运行</p>") }],
    },
    ...markdownMessages(VISUAL_SAMPLE),
  ];
}

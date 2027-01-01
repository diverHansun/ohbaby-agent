import { isVisualFile } from "./file-format.js";
import { markdown } from "../../shared/markdown-renderer.js";
import {
  parseFileLinkTarget,
  resolveFileRefTarget,
  type FileRefScope,
} from "./file-ref-target.js";

// This is only a cheap filter before fetching the scope. It never grants access.
export function possibleVisualLink(raw: string): boolean {
  const parsed = parseFileLinkTarget(raw);
  return (
    !!parsed?.absolute &&
    parsed.segments.includes("visuals") &&
    parsed.path.endsWith(".html")
  );
}

export function answerVisualLinks(text: string): string[] {
  const links: string[] = [];
  void markdown.walkTokens(markdown.lexer(text), (token) => {
    if (
      token.type === "link" &&
      typeof token.href === "string" &&
      possibleVisualLink(token.href) &&
      parseFileLinkTarget(token.href)?.line === undefined
    )
      links.push(token.href);
  });
  return links;
}

export function sessionVisualTarget(
  raw: string,
  scope: FileRefScope,
): { path: string; line?: number } | undefined {
  if (!scope.sessionRootPath || !possibleVisualLink(raw)) return;
  const session = resolveFileRefTarget(raw, {
    workspaceDirectory: null,
    sessionRootPath: scope.sessionRootPath,
  });
  if (
    session?.kind !== "in-root" ||
    !isVisualFile({ root: "session", path: session.path })
  )
    return;
  // A workspace nested inside scratch wins. With identical roots only
  // visuals/ uses the session namespace, so ordinary file links keep their rules.
  const chosen = resolveFileRefTarget(raw, scope);
  if (chosen?.kind !== "in-root" || chosen.path !== session.path) return;
  return {
    path: session.path,
    ...(session.line === undefined ? {} : { line: session.line }),
  };
}

export function toolResultText(text: string): string {
  return text.trim() === "" ? "(no tool output)" : text;
}

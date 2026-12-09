import type { MessageWithParts, Part, TextPart } from "../message/types.js";
import {
  getMessageOrigin,
  SIDE_CHAT_BOUNDARY_MESSAGE_PREFIX,
  transcriptText,
} from "../message/origin.js";
import { formatEnvironmentDate } from "../system-prompt/layers/environment.js";
import { redactPromptSecrets } from "../../services/session/prompt-sanitizer.js";
import { slashSkillName } from "../../skill/usage.js";
import { sliceHeadSafe, sliceTailSafe } from "../../utils/truncate.js";

export interface UserTrail {
  readonly text: string;
  readonly messageCount: number;
  readonly omittedCount: number;
  readonly tokens: number;
}

interface Quote {
  readonly id: string;
  readonly created: number;
  readonly index: number;
  readonly header: string;
  readonly body: string;
}

export function userPartText(part: TextPart): string | undefined {
  const metadata = part.metadata;
  if (metadata?.skillMarker)
    return typeof metadata.displayText === "string"
      ? metadata.displayText
      : undefined;
  if (metadata?.skillUsage) {
    const name = slashSkillName(part);
    return name ? "/" + name : undefined;
  }
  // Goal prompts carry a display label. Image processing can also attach a
  // display label; in that case it is precisely the user's original caption.
  if (typeof metadata?.displayText === "string" && !part.media?.length)
    return undefined;
  return transcriptText(part);
}

function quoteFrom(
  message: MessageWithParts,
  index: number,
  selectedParts: ReadonlySet<string>,
  isSubagent: boolean,
): Quote | undefined {
  const { info } = message;
  if (
    info.role !== "user" ||
    info.id.startsWith(SIDE_CHAT_BOUNDARY_MESSAGE_PREFIX)
  )
    return undefined;
  const fromParent = info.runtimeInput?.kind === "subagent-message";
  if (!fromParent && getMessageOrigin(message) !== "user") return undefined;
  const texts: string[] = [];
  for (const part of message.parts) {
    if (part.type !== "text" || part.synthetic || part.ignored) continue;
    if (part.time?.compacted === undefined && !selectedParts.has(part.id))
      continue;
    const text = fromParent ? part.text : userPartText(part);
    if (text) texts.push(text);
  }
  const body = texts.join("\n");
  if (!body.trim()) return undefined;
  const source =
    fromParent || isSubagent
      ? "parent agent"
      : info.runtimeInput?.kind === "user-steer"
        ? "user (steer)"
        : "user";
  const date = new Date(info.time.created);
  const time = [date.getHours(), date.getMinutes()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
  return {
    id: info.id,
    created: info.time.created,
    index,
    header: `[${formatEnvironmentDate(date)} ${time}] ${source}:`,
    body: redactPromptSecrets(body),
  };
}

function chronological(a: Quote, b: Quote): number {
  return a.created - b.created || a.index - b.index;
}

function escapeTrailTags(text: string): string {
  return text.replace(
    /<(?=\/?(?:earlier_user_messages|context_summary))/giu,
    "&lt;",
  );
}

export function selectUserTrail(input: {
  readonly fullHistory: readonly MessageWithParts[];
  readonly compactedPartSnapshot: readonly Part[];
  readonly initiatingUserMessageId?: string;
  readonly isSubagent: boolean;
  readonly estimateTokens: (text: string) => number;
  readonly budget: number;
}): UserTrail | undefined {
  const budget = Math.min(20_000, Math.floor(input.budget));
  if (budget <= 0) return undefined;
  const selectedParts = new Set(
    input.compactedPartSnapshot.map((part) => part.id),
  );
  const quotes: Quote[] = [];
  for (const [index, message] of input.fullHistory.entries()) {
    const entry = quoteFrom(message, index, selectedParts, input.isSubagent);
    if (entry) quotes.push(entry);
  }
  if (!quotes.length) return undefined;
  const priority = quotes.sort((a, b) => chronological(b, a));
  const start = priority.findIndex(
    (entry) => entry.id === input.initiatingUserMessageId,
  );
  if (start > 0) priority.unshift(...priority.splice(start, 1));

  function render(count: number, clipped?: string): UserTrail {
    const entries = priority.slice(0, count);
    const last = entries[count - 1];
    const omittedCount = priority.length - count;
    const lines = ["<earlier_user_messages>"];
    if (omittedCount)
      lines.push(`[${String(omittedCount)} earlier user messages omitted]`);
    for (const entry of entries.sort(chronological)) {
      const body =
        entry === last && clipped !== undefined ? clipped : entry.body;
      lines.push(entry.header, escapeTrailTags(body));
    }
    lines.push("</earlier_user_messages>");
    const text = lines.join("\n");
    return {
      text,
      messageCount: count,
      omittedCount,
      tokens: input.estimateTokens(text),
    };
  }

  // Probe complete entries in growing batches. Long sessions usually have
  // far more retired messages than can fit in a single trail.
  let kept = 0;
  let best: UserTrail | undefined;
  let probe = 1;
  for (;;) {
    // The final quote can cost less than the omission notice it replaces.
    if (probe === priority.length - 1) probe++;
    const candidate = render(probe);
    if (candidate.tokens > budget) break;
    best = candidate;
    kept = probe;
    if (kept === priority.length) return best;
    probe = Math.min(kept * 2, priority.length);
  }
  let high = probe - 1;
  while (kept < high) {
    const mid = Math.ceil((kept + high) / 2);
    const candidate = render(mid);
    if (candidate.tokens <= budget) {
      best = candidate;
      kept = mid;
    } else high = mid - 1;
  }

  const next = priority[kept].body;
  let low = 1;
  high = next.length - 1;
  while (low <= high) {
    const units = Math.floor((low + high) / 2);
    const head = sliceHeadSafe(next, Math.ceil(units / 2));
    const tail = sliceTailSafe(next, Math.floor(units / 2));
    if (!head && !tail) {
      low = units + 1;
      continue;
    }
    const omitted = next.slice(head.length, next.length - tail.length);
    const clipped = `${head}[… ${String(input.estimateTokens(omitted))} tokens omitted …]${tail}`;
    const candidate = render(kept + 1, clipped);
    if (candidate.tokens <= budget) {
      best = candidate;
      low = units + 1;
    } else high = units - 1;
  }
  return best;
}

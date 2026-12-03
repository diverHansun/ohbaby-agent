import type {
  ConversationProjection,
  ConversationUpdate,
  ModelOrigin,
  ModelToolDefinition,
  PreparedRequestSettings,
} from "ohbaby-llm";
import type { ConversationChange, MessageWithParts } from "../message/types.js";
import { getMessageOrigin } from "../message/origin.js";
import { isSummaryMessage } from "./summary.js";

type Baseline = Extract<ConversationChange, { kind: "baseline" }>;
type Update = Extract<ConversationChange, { kind: "update" }>;
type Anchor = Pick<Update, "messageId" | "position">;
type Ranges = ReadonlyMap<string, { before: number; after: number }>;

function retainedChanges(
  history: readonly MessageWithParts[],
  ranges: Ranges,
): { baseline?: Baseline; changes: Update[] } {
  const changes: Update[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    if (message.info.role !== "assistant" || isSummaryMessage(message))
      continue;
    const requests = message.info.modelRequests;
    if (
      !requests?.length &&
      message.info.finish &&
      message.info.finish !== "error"
    )
      break;
    for (let j = (requests?.length ?? 0) - 1; j >= 0; j--) {
      const request = requests?.[j];
      if (request?.purpose !== "agent-step" || request.outcome !== "success")
        continue;
      const change = request.conversationChange;
      if (!change) return { changes: [] };
      if (change.kind === "baseline")
        return { baseline: change, changes: changes.reverse() };
      if (change.kind === "update") {
        if (!ranges.has(change.messageId)) return { changes: [] };
        changes.push(change);
      }
    }
  }
  return { changes: [] };
}

/** Replay the registry's original order. The wire always appends the same delta. */
function restoreTools(
  previous: ModelToolDefinition[],
  change: Update,
): boolean {
  const added = change.tools;
  if (!added) return !change.toolPositions;
  const positions = change.toolPositions;
  if (!positions) {
    previous.push(...added);
    return true;
  }
  if (positions.length !== added.length) return false;
  // Insert in ascending order. Tool registries and declaration batches are small.
  for (const [index, position] of positions.entries()) {
    const tool = added[index];
    if (position <= (positions[index - 1] ?? -1) || position > previous.length)
      return false;
    previous.splice(position, 0, tool);
  }
  return true;
}

/** Only new names may be inserted; existing definitions and relative order must survive. */
function toolAdditions(
  previous: readonly ModelToolDefinition[],
  current: readonly ModelToolDefinition[],
  removed: readonly string[],
): Pick<Update, "tools" | "toolPositions"> | undefined {
  if (current.length < previous.length) return undefined;
  const oldNames = new Set(previous.map((tool) => tool.name));
  if (
    oldNames.size !== previous.length ||
    new Set(current.map((tool) => tool.name)).size !== current.length
  )
    return undefined;
  const additions: ModelToolDefinition[] = [];
  const positions: number[] = [];
  let oldIndex = 0;
  for (const [index, tool] of current.entries()) {
    if (oldNames.has(tool.name)) {
      // The adapter emits these fields in its own order. Only the schema's
      // nested key order comes directly from the registry.
      const old = previous[oldIndex++];
      if (
        old.name !== tool.name ||
        old.description !== tool.description ||
        JSON.stringify(old.inputSchema) !== JSON.stringify(tool.inputSchema)
      )
        return undefined;
    } else {
      if (!previous.length || removed.includes(tool.name)) return undefined;
      additions.push(tool);
      positions.push(index);
    }
  }
  if (oldIndex !== previous.length) return undefined;
  if (!additions.length) return {};
  return {
    tools: additions,
    ...(positions[0] === previous.length ? {} : { toolPositions: positions }),
  };
}

/** Prefer the start of the fresh user input; immediately after a tool result is also
 * a valid boundary for tool additions. Reminder and summary messages are not turns. */
function changeAnchor(
  history: readonly MessageWithParts[],
  ranges: Ranges,
): (Anchor & { beforeMessage: number }) | undefined {
  let anchor: (Anchor & { beforeMessage: number }) | undefined;
  for (const message of history) {
    const origin = getMessageOrigin(message);
    if (origin === "runtime" || origin === "summary" || origin === "reminder")
      continue;
    const range = ranges.get(message.info.id);
    if (!range) {
      // Even an empty successful response consumed the preceding user message.
      if (
        message.info.role === "assistant" &&
        message.info.modelRequests?.some(
          (request) =>
            request.purpose === "agent-step" && request.outcome === "success",
        )
      )
        anchor = undefined;
      continue;
    }
    if (message.info.role === "assistant") {
      anchor = {
        messageId: message.info.id,
        position: "after",
        beforeMessage: range.after,
      };
    } else if (message.info.role === "user" && anchor?.position !== "before") {
      anchor = {
        messageId: message.info.id,
        position: "before",
        beforeMessage: range.before,
      };
    }
  }
  return anchor;
}

/** Stable identities are persisted. Only the request-local projection uses array indices. */
export function projectConversation(input: {
  entryId: string;
  origin?: ModelOrigin;
  settings?: PreparedRequestSettings;
  history: readonly MessageWithParts[];
  ranges: Ranges;
  pendingSteer?: { readonly messageId: string; readonly beforeMessage: number };
  tools?: readonly ModelToolDefinition[];
}):
  | { change: ConversationChange; projection: ConversationProjection }
  | undefined {
  const capabilities = input.settings?.conversationCapabilities;
  if (
    !capabilities ||
    !input.origin ||
    (!capabilities.effort && !capabilities.tools)
  )
    return undefined;
  const { origin } = input;
  const route = JSON.stringify([
    input.entryId,
    origin.protocol,
    origin.provider,
    origin.model,
    origin.endpoint.replace(/\/+$/, ""),
    capabilities.effort,
    capabilities.tools,
  ]);
  const reason = input.settings?.reasoning;
  const effort = capabilities.effort
    ? reason?.mode === "disabled" && origin.protocol === "openai-responses"
      ? "none"
      : reason?.effort
    : undefined;
  const tools = capabilities.tools ? (input.tools ?? []) : undefined;
  const summaryId = input.history.findLast(isSummaryMessage)?.info.id;
  const { baseline, changes } = retainedChanges(input.history, input.ranges);
  const sameRoute = baseline?.route === route;
  const previousTools = [...(sameRoute ? (baseline.tools ?? []) : [])];
  function rebuild(): { change: Baseline; projection: ConversationProjection } {
    const activeNames = new Set(tools?.map((tool) => tool.name));
    const removed = new Set(sameRoute ? baseline.removedToolNames : []);
    for (const tool of previousTools)
      if (!activeNames.has(tool.name)) removed.add(tool.name);
    for (const name of activeNames) removed.delete(name);
    const change: Baseline = {
      ...(removed.size ? { removedToolNames: [...removed] } : {}),
      kind: "baseline",
      route,
      ...(summaryId ? { summaryId } : {}),
      ...(effort === undefined ? {} : { effort }),
      ...(tools ? { tools } : {}),
    };
    return {
      change,
      projection: {
        ...(effort === undefined ? {} : { baseEffort: effort }),
        ...(tools ? { baseTools: tools } : {}),
        updates: [],
      },
    };
  }
  if (baseline?.route !== route || baseline.summaryId !== summaryId)
    return rebuild();

  const updates: ConversationUpdate[] = [];
  let previousEffort = baseline.effort;
  for (const change of changes) {
    const range = input.ranges.get(change.messageId);
    if (
      !range ||
      (updates.at(-1)?.beforeMessage ?? -1) >= range[change.position]
    )
      return rebuild();
    const { effort: changedEffort, tools: added } = change;
    if (changedEffort !== undefined) previousEffort = changedEffort;
    if (!restoreTools(previousTools, change)) return rebuild();
    updates.push({
      beforeMessage: range[change.position],
      ...(changedEffort === undefined ? {} : { effort: changedEffort }),
      ...(added ? { tools: added } : {}),
    });
  }

  const toolDelta = tools
    ? toolAdditions(previousTools, tools, baseline.removedToolNames ?? [])
    : {};
  if (!toolDelta) return rebuild();
  const additions = toolDelta.tools;
  const effortChanged = effort !== previousEffort;
  const projection = {
    ...(baseline.effort === undefined ? {} : { baseEffort: baseline.effort }),
    ...(baseline.tools ? { baseTools: baseline.tools } : {}),
    updates,
  };
  if (!effortChanged && !additions)
    return { change: { kind: "reuse" }, projection };
  const historyAnchor = changeAnchor(input.history, input.ranges);
  const anchor =
    historyAnchor?.position !== "before" && input.pendingSteer
      ? { ...input.pendingSteer, position: "before" as const }
      : historyAnchor;
  // Returning to an implicit default has no wire update. Don't insert a change
  // ahead of a user turn already processed when there is only a tool result.
  if (
    !anchor ||
    (effortChanged && (effort === undefined || anchor.position !== "before"))
  )
    return rebuild();
  const { beforeMessage, messageId, position } = anchor;
  if ((updates.at(-1)?.beforeMessage ?? -1) >= beforeMessage) return rebuild();
  const delta = {
    ...(effortChanged ? { effort } : {}),
    ...(additions ? { tools: additions } : {}),
  };
  updates.push({ beforeMessage, ...delta });
  return {
    change: { kind: "update", messageId, position, ...delta, ...toolDelta },
    projection,
  };
}

import type { Message, UpdateMessagePatch } from "./types.js";

/** Merge request facts under the store's existing message write owner. */
export function applyMessagePatch(
  message: Message,
  patch: UpdateMessagePatch,
): Message {
  const time = { ...message.time, ...patch.time };
  if (!patch.modelRequests || message.role !== "assistant")
    return { ...message, ...patch, time };
  const records = new Map(
    message.modelRequests?.map((request) => [request.requestId, request]),
  );
  for (const request of patch.modelRequests) {
    if (
      request.messageId !== message.id ||
      (request.purpose === "agent-step"
        ? request.runId !== message.runId
        : message.runId !== undefined)
    )
      throw new Error("Model request owner does not match assistant message");
    const previous = records.get(request.requestId);
    if (
      previous?.inputIds !== undefined &&
      request.inputIds !== undefined &&
      JSON.stringify(previous.inputIds) !== JSON.stringify(request.inputIds)
    )
      throw new Error("Model request input membership is immutable");
    if (previous?.endedAt !== undefined) continue;
    records.set(request.requestId, {
      ...previous,
      ...request,
      ...(previous?.inputIds === undefined
        ? {}
        : { inputIds: previous.inputIds }),
    });
  }
  return { ...message, ...patch, time, modelRequests: [...records.values()] };
}

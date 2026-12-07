import { renderReminderText } from "../../core/message/origin.js";
import type { SubagentExecutionStore } from "../../agents/subagents/execution-store.js";
import type { ShellJobRegistry } from "../../shell-jobs/registry.js";
import {
  pendingSample,
  recordEmptySample,
  type ReminderEmptySampleStore,
} from "./empty-sample-store.js";
import {
  sanitizeReminderLine,
  type ReminderBody,
  type ReminderProvider,
} from "./index.js";

function bounded(value: string, units: number, bytes = Infinity): string {
  const line = sanitizeReminderLine(value);
  if (line.length <= units && Buffer.byteLength(line) <= bytes) return line;
  let end = Math.min(line.length, units - 3);
  while (Buffer.byteLength(line.slice(0, end)) > bytes - 3) end--;
  return (
    line
      .slice(0, end)
      .replace(/[\uD800-\uDBFF]$/u, "")
      .replace(/&[a-z]*$/u, "") + "..."
  );
}
function counted(n: number, noun: string): string {
  return `${String(n)} ${noun}${n === 1 ? "" : "s"}`;
}

export function createActiveWorkReminderProvider(
  store: ReminderEmptySampleStore,
  executions: Pick<SubagentExecutionStore, "listActiveByRequester">,
  registry: Pick<ShellJobRegistry, "list">,
): ReminderProvider {
  return {
    type: "active-work",
    kind: "snapshot",
    audience: "both",
    async collect(context, previousKey): Promise<ReminderBody | undefined> {
      const key = pendingSample(context, "active-work", previousKey, store);
      if (!key) return;
      const [agents, shell] = await Promise.allSettled([
        Promise.resolve().then(() =>
          executions.listActiveByRequester({
            parentSessionId: context.sessionId,
            requesterScopeId: context.contextScopeId ?? "primary",
            limit: 10,
          }),
        ),
        registry.list(
          context.sessionId,
          { includeFinished: false },
          context.contextScopeId,
        ),
      ]);
      if (context.signal?.aborted) return;
      const agentPage =
        agents.status === "fulfilled" ? agents.value : undefined;
      const shellPage = shell.status === "fulfilled" ? shell.value : undefined;
      const agentLines =
        agentPage?.executions
          .slice(0, 10)
          .map(
            (a) =>
              `- [${a.status}] agent=${bounded(a.subagentId, 120, 180)} execution=${bounded(a.executionId, 120, 180)}`,
          ) ?? [];
      const jobLines =
        shellPage?.jobs.slice(0, 10).map((j) => {
          const status =
            j.status === "running"
              ? j.status
              : `${j.status}, cleanup=${j.cleanup === "unconfirmed" ? "unconfirmed" : j.cleanup === "confirmed" ? "confirmed" : "pending"}`;
          return `- [${status}] job=${bounded(j.jobId, 120, 180)}: ${bounded(j.description ?? j.command, 80)}`;
        }) ?? [];
      const pending = shellPage?.pendingStartCount ?? 0;
      const hasShell = jobLines.length > 0 || pending > 0;
      if (!agentLines.length && !hasShell) {
        if (agentPage && shellPage && !agentPage.hasMore && !shellPage.hasMore)
          await recordEmptySample(store, key, context);
        return;
      }
      function render(agentCount: number, jobCount: number): string {
        const sections = [
          "Observed while preparing this request, this scope still has active background work:",
        ];
        if (agentLines.length) {
          const omitted = agentLines.length - agentCount;
          sections.push(
            [
              "Subagents:",
              ...agentLines.slice(0, agentCount),
              ...(agentPage?.hasMore
                ? ["... more active subagents omitted."]
                : omitted
                  ? [`... ${counted(omitted, "more subagent")} omitted.`]
                  : []),
            ].join("\n"),
          );
        }
        if (hasShell) {
          const omitted =
            (shellPage?.filteredCount ?? jobLines.length) - jobCount;
          sections.push(
            [
              "Shell jobs:",
              ...jobLines.slice(0, jobCount),
              ...(omitted > 0
                ? [`... ${counted(omitted, "more shell job")} omitted.`]
                : shellPage?.hasMore
                  ? ["... more shell jobs omitted."]
                  : []),
              ...(pending
                ? [
                    `- ${counted(pending, jobCount ? "more shell job" : "shell job")} starting.`,
                  ]
                : []),
            ].join("\n"),
          );
        }
        sections.push(
          agentLines.length && hasShell
            ? "Results arrive automatically when background work finishes; do not poll. Use agent (list/monitor) or task (list/output) only if you need current details."
            : hasShell
              ? "Shell job completions are reported automatically; do not poll. Use task (list or output) only if you need status or output."
              : "Subagent results arrive automatically when finished; do not poll. Use agent (list or monitor) only if you need current details.",
        );
        return sections.join("\n\n");
      }
      let agentCount = Math.min(1, agentLines.length);
      let jobCount = Math.min(1, jobLines.length);
      const fits = (a: number, j: number): boolean =>
        Buffer.byteLength(renderReminderText(render(a, j))) <= 1536;
      // Reserve the first pointer from each scope and the pending count before filling the rest.
      while (agentCount < agentLines.length || jobCount < jobLines.length) {
        const addAgent =
          agentCount < agentLines.length && fits(agentCount + 1, jobCount);
        if (addAgent) agentCount++;
        const addJob =
          jobCount < jobLines.length && fits(agentCount, jobCount + 1);
        if (addJob) jobCount++;
        if (!addAgent && !addJob) break;
      }
      return { key: JSON.stringify(key), text: render(agentCount, jobCount) };
    },
  };
}

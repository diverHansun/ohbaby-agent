import {
  getUnconsumedSteers,
  type UiBackendClient,
  type UiSubagentInstanceReaderState,
} from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useMemo } from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import {
  CommandNoticeList,
  CommandResultModal,
} from "../commands/CommandResultModal.js";
import { createCommandResultModel } from "../commands/slashCommands.js";
import { ConversationPresentation } from "../conversation/ConversationPresentation.js";
import {
  ConversationStream,
  type PromptProjectionModel,
} from "../conversation/ConversationStream.js";
import { DurationSampleContext } from "../conversation/use-execution-duration.js";
import {
  findInstance,
  isClosedInstance,
} from "../shared/subagent-instances.js";
import {
  DelegationRow,
  delegationExecution,
  delegationNotStarted,
  isDelegationCall,
} from "./DelegationRow.js";
import { isConnectionAbnormal, type ViewModel } from "./selectors.js";
import { selectPromptProjection } from "./prompt-projection.js";
import type { SearchReading } from "./use-search-location.js";
import type { useSessionInteractions } from "./useSessionInteractions.js";

/** The web client's reader also takes an abort signal. */
type PromptImageReader = (
  ...args: [
    ...Parameters<NonNullable<UiBackendClient["readPromptImage"]>>,
    { readonly signal?: AbortSignal }?,
  ]
) => ReturnType<NonNullable<UiBackendClient["readPromptImage"]>>;

/** The message stream of the active conversation, with command results. */
export function SessionConversation(props: {
  readonly runtime: OhbabyWebRuntime;
  readonly client: UiBackendClient;
  readonly view: ViewModel;
  readonly storeSnapshot: ReturnType<OhbabyWebRuntime["store"]["getSnapshot"]>;
  readonly promptProjection: {
    readonly rows: readonly PromptProjectionModel[];
    readonly startupThinkingAt?: string;
  };
  readonly interactions: ReturnType<typeof useSessionInteractions>;
  readonly compacting: boolean;
  readonly compactNotice?: string;
  readonly onInsertSkill: (name: string) => void;
  /** Changes when the user sends, so the stream follows the new prompt. */
  readonly followToken?: number;
  readonly reading: SearchReading;
  readonly onLatest: () => void;
  /** The session's instance snapshot, shared with the right panel. */
  readonly subagentInstances?: UiSubagentInstanceReaderState;
  readonly onOpenSubagent?: (input: {
    readonly subagentId: string;
    readonly executionId: string;
  }) => void;
  readonly onAskInSideChat?: (selection: string) => void;
  readonly onFork?: (runId: string) => Promise<unknown>;
  readonly edit?: Parameters<typeof ConversationStream>[0]["edit"];
}): ReactElement {
  const { runtime, view, storeSnapshot, interactions } = props;
  const sessionId = view.activeSession?.id ?? null;
  const reading = props.reading.current;
  const page = reading?.page;
  const locating = !page && reading?.status === "loading";
  const promptRows =
    page && view.activeSession && view.snapshot
      ? selectPromptProjection({
          attempts: [],
          view: {
            ...view,
            activeSession: { ...view.activeSession, messages: page.messages },
            snapshot: {
              ...view.snapshot,
              prompts: page.prompts,
              runs: page.runs,
            },
          },
        }).rows
      : props.promptProjection.rows;
  // Rebuilt when the binding moves, so a read that failed under the old one
  // retries (MessageImages).
  const scope = storeSnapshot.sessionSync.scope;
  const bindingKey = `${scope?.runtimeEpoch ?? ""}:${String(scope?.bindingGeneration ?? "")}`;
  const client = props.client;
  const loadPromptImage = useMemo(() => {
    void bindingKey;
    if (!client.readPromptImage || sessionId === null) return undefined;
    const read: PromptImageReader = client.readPromptImage.bind(client);
    return async (
      messageId: string,
      imageId: string,
      signal: AbortSignal,
    ): Promise<Blob | undefined> => {
      const image = await read(sessionId, messageId, imageId, { signal });
      return image === undefined
        ? undefined
        : new Blob([image.bytes as BlobPart], { type: image.mimeType });
    };
  }, [bindingKey, client, sessionId]);
  const commandModalNotice = useMemo(
    () =>
      [...view.commandNotices]
        .reverse()
        .find((notice) => createCommandResultModel(notice) !== null) ?? null,
    [view.commandNotices],
  );
  return (
    <div className="ohb-root-conversation" tabIndex={-1}>
      <DurationSampleContext.Provider value={storeSnapshot.durationSample}>
        <ConversationPresentation.Provider
          value={{
            loadPromptImage,
            renderTool: (message, call, result) => {
              const execution = delegationExecution(
                message,
                call,
                interactions.subagentState.list?.executions ?? [],
                sessionId ?? "",
              );
              if (!isDelegationCall(call, execution)) return undefined;
              const instances = props.subagentInstances;
              const instance =
                execution && instances
                  ? findInstance(instances, execution.subagentId)
                  : undefined;
              return (
                <DelegationRow
                  call={call}
                  result={result}
                  execution={execution}
                  instanceName={instance?.displayName}
                  awaitingApproval={
                    instance?.approvalBlocked === true &&
                    instance.currentExecutionId === execution?.executionId
                  }
                  available={
                    !delegationNotStarted(message, call) &&
                    !(
                      execution &&
                      instances &&
                      isClosedInstance(instances, execution.subagentId)
                    )
                  }
                  onOpen={props.onOpenSubagent}
                />
              );
            },
          }}
        >
          <ConversationStream
            key={page ? "history" : "live"}
            anchorMessageId={
              reading && (page || reading.status === "ready")
                ? reading.location.messageId
                : undefined
            }
            anchorToken={String(reading?.location.ticket)}
            resultSources={(
              interactions.subagentState.list?.executions ?? []
            ).flatMap((execution) => {
              if (
                !execution.wakeupRunId ||
                execution.rootSessionId !== sessionId
              )
                return [];
              const instance = props.subagentInstances
                ? findInstance(props.subagentInstances, execution.subagentId)
                : undefined;
              return [
                {
                  runId: execution.wakeupRunId,
                  executionId: execution.executionId,
                  label: instance?.displayName ?? execution.subagentId,
                  onOpen:
                    instance && props.onOpenSubagent
                      ? (): void =>
                          props.onOpenSubagent?.({
                            subagentId: execution.subagentId,
                            executionId: execution.executionId,
                          })
                      : undefined,
                },
              ];
            })}
            unconsumedSteers={
              page ? undefined : getUnconsumedSteers(view.activeSession)
            }
            historyState={
              page
                ? reading.status === "error"
                  ? "error"
                  : reading.status === "loading"
                    ? "loading"
                    : "ready"
                : storeSnapshot.historyState
            }
            historyHasMore={
              !locating && (page?.hasMore ?? storeSnapshot.historyHasMore)
            }
            historyStale={!locating && !page && storeSnapshot.historyStale}
            onLoadHistory={
              page
                ? props.reading.loadEarlier
                : (): Promise<boolean> => runtime.loadEarlierHistory()
            }
            promptRows={promptRows}
            startupThinkingAt={
              page ? undefined : props.promptProjection.startupThinkingAt
            }
            messages={page?.messages ?? view.activeSession?.messages ?? []}
            sessionId={sessionId}
            prompts={
              page?.prompts ??
              (view.snapshot?.prompts ?? []).filter(
                (prompt) => prompt.sessionId === sessionId,
              )
            }
            runs={
              page?.runs ??
              (view.snapshot?.runs ?? []).filter(
                (run) => run.sessionId === sessionId,
              )
            }
            // A cached run is not live progress while the transport is down.
            activeRun={
              page || isConnectionAbnormal(view.header.connectionKind)
                ? undefined
                : view.snapshot?.runs.find(
                    (run) =>
                      run.sessionId === view.composer.activeSessionId &&
                      run.id === view.composer.activeRunId,
                  )
            }
            isRunning={
              !page &&
              view.composer.isRunning &&
              !interactions.subagentState.list?.waiting
            }
            reasoningByMessageId={page ? {} : view.reasoningByMessageId}
            compacting={!page && props.compacting}
            compactNotice={page ? undefined : props.compactNotice}
            followToken={props.followToken}
            onAskInSideChat={props.onAskInSideChat}
            onFork={props.onFork}
            edit={props.edit}
            commandNotices={
              page ? (
                <button
                  type="button"
                  className="ohb-banner-action"
                  onClick={props.onLatest}
                >
                  Back to latest
                </button>
              ) : (
                <CommandNoticeList
                  notices={view.commandNotices.filter(
                    (notice) => notice.kind === "success",
                  )}
                  onClose={(id) => {
                    runtime.store.consumeCommand(id);
                  }}
                />
              )
            }
          />
        </ConversationPresentation.Provider>
      </DurationSampleContext.Provider>
      {commandModalNotice ? (
        <CommandResultModal
          header={view.header}
          notice={commandModalNotice}
          onClose={() => {
            runtime.store.consumeCommand(commandModalNotice.id);
          }}
          onInsertSkill={(name) => {
            props.onInsertSkill(name);
            runtime.store.consumeCommand(commandModalNotice.id);
          }}
          view={{
            activeSession: view.activeSession
              ? { title: view.activeSession.title }
              : null,
            composer: {
              activeSessionId: view.composer.activeSessionId,
              mode: view.composer.mode,
              permissionLevel: view.composer.permissionLevel,
            },
          }}
        />
      ) : null}
    </div>
  );
}

import { useI18n } from "../../i18n/index.js";
import type { ReactElement } from "react";
import type {
  UiBackendClient,
  UiPromptSubmission,
  UiUnconsumedSteer,
} from "ohbaby-sdk";
import { PromptQueue } from "./PromptQueue.js";
import { UnconsumedSteers } from "./UnconsumedSteers.js";
import type { ComposerDraftState } from "./useComposerDraft.js";
import type { useSteerQueue } from "./useSteerQueue.js";

export function ComposerQueue(props: {
  readonly state: ComposerDraftState;
  readonly queue: ReturnType<typeof useSteerQueue>;
  readonly client: Pick<
    UiBackendClient,
    "steerQueuedPrompt" | "resendSteerInput"
  >;
  readonly queuedPrompts: readonly UiPromptSubmission[];
  readonly unconsumedSteers?: readonly UiUnconsumedSteer[];
  readonly draftScopeKey: string;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly recoveryDisabled?: boolean;
  readonly activeRunId?: string;
  readonly onResendAccepted?: () => void;
}): ReactElement {
  const { t } = useI18n();
  const { state, queue } = props;
  return (
    <>
      <div className="ohb-steer-recovery">
        <UnconsumedSteers
          inputs={props.unconsumedSteers ?? []}
          disabled={props.disabled || props.recoveryDisabled === true}
          scopeKey={props.draftScopeKey}
          resend={async (input) => {
            const generation = state.draftScopeGeneration.current;
            state.setResendError(null);
            let receipt: Awaited<
              ReturnType<typeof props.client.resendSteerInput>
            >;
            try {
              receipt = await props.client.resendSteerInput(input);
            } catch (caught: unknown) {
              // Kept here, not on the row: SSE may remove the row first.
              if (generation === state.draftScopeGeneration.current)
                state.setResendError(
                  caught instanceof Error ? caught.message : String(caught),
                );
              throw caught;
            }
            // Another session's late receipt must not move this stream.
            if (generation !== state.draftScopeGeneration.current)
              return receipt;
            props.onResendAccepted?.();
            if (receipt.steer?.status === "error") {
              state.setResendError(
                t("composer.acceptedError", {
                  error: receipt.steer.error.message,
                }),
              );
            }
            return receipt;
          }}
        />
        {state.resendError ? (
          <p
            className="ohb-unsent-steer ohb-resend-error ohb-slash-error"
            role="alert"
            tabIndex={0}
          >
            {state.resendError}
          </p>
        ) : null}
      </div>
      <PromptQueue
        prompts={props.queuedPrompts}
        expanded={state.queueExpanded}
        onToggleExpanded={() => {
          state.setQueueExpanded((expanded) => !expanded);
        }}
        editingPromptId={state.queuedEdit?.promptId}
        busy={props.busy || state.queueAcquirePending}
        disabled={props.disabled}
        activeRunId={props.activeRunId}
        steer={(input) => props.client.steerQueuedPrompt(input)}
        onEdit={queue.beginQueuedEdit}
        onCancel={queue.cancelQueuedPrompt}
      />
    </>
  );
}

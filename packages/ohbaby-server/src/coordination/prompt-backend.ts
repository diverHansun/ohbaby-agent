import type {
  SubmitPromptOptions,
  UiAcquirePromptEditLeaseInput,
  UiBackendClient,
  UiPromptCompletion,
  UiPromptEditLease,
  UiPromptReceipt,
  UiRenewPromptEditLeaseInput,
  UiEditQueuedPromptInput,
  UiResubmitRetainedPromptInput,
  UiPromptResubmissionReceipt,
  UiCancelQueuedPromptInput,
  UiReleasePromptEditLeaseInput,
  UiPromptSubmission,
} from "ohbaby-sdk";
import type { UiPromptQueueExecutionPort } from "ohbaby-agent";
import {
  DaemonForbiddenError,
  type DaemonClientViewCoordinator,
} from "./client-view.js";
import type { PermissionRouter } from "./permission-router.js";

export interface DaemonPromptItem {
  readonly clientId: string;
  readonly sessionId?: string;
  readonly text: string;
  readonly options?: SubmitPromptOptions;
}

export function acquirePromptEditLeaseForClient(
  backend: UiBackendClient & UiPromptQueueExecutionPort,
  input: UiAcquirePromptEditLeaseInput,
  trustedClientId: string,
): Promise<UiPromptEditLease> {
  return backend.acquirePromptEditLeaseForOwner(input, trustedClientId);
}

export function renewPromptEditLeaseForClient(
  backend: UiBackendClient & UiPromptQueueExecutionPort,
  input: UiRenewPromptEditLeaseInput,
  trustedClientId: string,
): Promise<UiPromptEditLease> {
  return backend.renewPromptEditLeaseForOwner(input, trustedClientId);
}

export function editQueuedPromptForClient(
  backend: UiBackendClient & UiPromptQueueExecutionPort,
  input: UiEditQueuedPromptInput,
  trustedClientId: string,
): Promise<UiPromptSubmission> {
  return backend.editQueuedPromptForOwner(input, trustedClientId);
}

export async function resubmitRetainedPromptForClient(
  backend: Pick<UiBackendClient, "getSnapshot" | "waitForPrompt"> &
    Pick<UiPromptQueueExecutionPort, "resubmitRetainedPromptForOwner">,
  input: UiResubmitRetainedPromptInput,
  trustedClientId: string,
  clientViews: Pick<
    DaemonClientViewCoordinator,
    "promptStarted" | "promptSettled"
  >,
): Promise<UiPromptResubmissionReceipt> {
  const prompt = (await backend.getSnapshot()).prompts?.find(
    (item) => item.promptId === input.promptId,
  );
  if (!prompt)
    throw Object.assign(new Error("Prompt not found"), {
      code: "PROMPT_NOT_FOUND",
    });
  const item: DaemonPromptItem = {
    clientId: trustedClientId,
    sessionId: prompt.sessionId,
    text: input.text,
  };
  // A re-admitted prompt can emit its first run event before returning a receipt.
  clientViews.promptStarted(item);
  try {
    const receipt = await backend.resubmitRetainedPromptForOwner(
      input,
      trustedClientId,
    );
    void backend
      .waitForPrompt(receipt.promptId)
      .finally(() => {
        clientViews.promptSettled(item);
      })
      .catch(() => undefined);
    return receipt;
  } catch (error) {
    clientViews.promptSettled(item);
    throw error;
  }
}

export function cancelQueuedPromptForClient(
  backend: UiBackendClient & UiPromptQueueExecutionPort,
  input: UiCancelQueuedPromptInput,
  trustedClientId: string,
): Promise<UiPromptSubmission> {
  return backend.cancelQueuedPromptForOwner(input, trustedClientId);
}

export function releasePromptEditLeaseForClient(
  backend: UiBackendClient & UiPromptQueueExecutionPort,
  input: UiReleasePromptEditLeaseInput,
  trustedClientId: string,
): Promise<UiPromptSubmission> {
  return backend.releasePromptEditLeaseForOwner(input, trustedClientId);
}

export interface AcceptedDaemonPrompt {
  readonly completion: Promise<UiPromptCompletion>;
  readonly receipt: UiPromptReceipt;
}

function beginPromptOwnership(input: {
  readonly clientId: string;
  readonly clientViews: DaemonClientViewCoordinator;
  readonly createSessionId: () => string;
  readonly options?: SubmitPromptOptions;
  readonly permissionRouter: PermissionRouter;
  readonly text: string;
}): {
  readonly options?: SubmitPromptOptions;
  readonly release: () => void;
  readonly finishAdmission: (accepted: boolean) => void;
} {
  const { clientViews } = input;
  const prepared = clientViews.preparePromptSubmit(
    input.clientId,
    input.options,
    input.createSessionId,
  );
  const item: DaemonPromptItem = {
    clientId: input.clientId,
    ...(prepared.sessionId === undefined
      ? {}
      : { sessionId: prepared.sessionId }),
    text: input.text,
  };
  clientViews.promptStarted(item);
  return {
    options: prepared.options,
    finishAdmission: prepared.finishAdmission,
    release: (): void => {
      clientViews.promptSettled(item);
    },
  };
}

/**
 * Establish routing ownership before admission because a newly accepted
 * prompt may start synchronously and emit run/permission events before the
 * receipt is returned to the caller.
 */
export async function acceptDaemonPrompt(input: {
  readonly backend: UiBackendClient;
  readonly clientId: string;
  readonly clientViews: DaemonClientViewCoordinator;
  readonly createSessionId: () => string;
  readonly options?: SubmitPromptOptions;
  readonly permissionRouter: PermissionRouter;
  readonly text: string;
}): Promise<AcceptedDaemonPrompt> {
  const target =
    input.options?.sessionId ??
    input.clientViews.binding(input.clientId, "prompt").rootSessionId ??
    undefined;
  const finishOperation = input.clientViews.beginSessionOperation(
    input.clientId,
    target,
  );
  try {
    if (input.options?.sessionId !== undefined) {
      const previous = input.clientViews.binding(input.clientId, "prompt");
      const sessions = await input.backend.getSessionIndex();
      const selected = sessions.find(
        (session) => session.id === input.options?.sessionId,
      );
      // A session moved to another directory reports where to resend.
      if (!selected)
        await input.backend.assertSessionRoutable?.(input.options.sessionId);
      if (!selected || selected.parentId || selected.isSubagent)
        throw new Error("Prompt requires an available root session");
      input.clientViews.assertBinding(input.clientId, previous, "prompt");
    }
    const started = beginPromptOwnership(input);
    try {
      const receipt = await input.backend.submitPromptAccepted(
        input.text,
        started.options,
      );
      started.finishAdmission(true);
      const completion = input.backend
        .waitForPrompt(receipt.promptId)
        .finally(started.release);
      // Accepted transports may intentionally not await completion. Attach a
      // rejection observer so a disposal/network failure cannot become an
      // unhandled rejection; submit-and-wait callers still receive the original
      // rejecting promise.
      void completion.catch(() => undefined);
      return { completion, receipt };
    } catch (error) {
      started.finishAdmission(false);
      started.release();
      throw error;
    }
  } finally {
    finishOperation();
  }
}

export async function resendSteerInputForClient(
  backend: UiBackendClient & UiPromptQueueExecutionPort,
  input: Parameters<UiBackendClient["resendSteerInput"]>[0],
  trustedClientId: string,
  clientViews: DaemonClientViewCoordinator,
): ReturnType<UiBackendClient["resendSteerInput"]> {
  const sessionId = clientViews.binding(
    trustedClientId,
    "prompt",
  ).rootSessionId;
  if (!sessionId)
    throw new DaemonForbiddenError("Resend requires a selected session");
  const finishOperation = clientViews.beginSessionOperation(
    trustedClientId,
    sessionId,
  );
  const item: DaemonPromptItem = {
    clientId: trustedClientId,
    sessionId,
    text: "",
  };
  clientViews.promptStarted(item);
  try {
    // Durable input identity is checked by the adapter, including idempotent retries
    // whose original input is no longer present in the recovery projection.
    const receipt = await backend.resendSteerInputForOwner(
      input,
      trustedClientId,
      sessionId,
    );
    void backend
      .waitForPrompt(receipt.promptId)
      .finally(() => {
        clientViews.promptSettled(item);
      })
      .catch(() => undefined);
    return receipt;
  } catch (error) {
    clientViews.promptSettled(item);
    throw error;
  } finally {
    finishOperation();
  }
}

export function steerQueuedPromptForClient(
  backend: UiBackendClient & UiPromptQueueExecutionPort,
  input: Parameters<UiBackendClient["steerQueuedPrompt"]>[0],
  trustedClientId: string,
): ReturnType<UiBackendClient["steerQueuedPrompt"]> {
  return backend.steerQueuedPromptForOwner(input, trustedClientId);
}

/** Skills use the same pre-admission owner reservation as ordinary prompts. */
export async function executeCommandForClient(input: {
  readonly backend: UiBackendClient;
  readonly clientId: string;
  readonly clientViews: DaemonClientViewCoordinator;
  readonly createSessionId: () => string;
  readonly permissionRouter: PermissionRouter;
  readonly invocation: Parameters<UiBackendClient["executeCommand"]>[0];
  readonly signal?: AbortSignal;
}): ReturnType<UiBackendClient["executeCommand"]> {
  const { invocation } = input;
  if (!invocation.commandId.startsWith("skill."))
    return input.signal === undefined
      ? input.backend.executeCommand(invocation)
      : input.backend.executeCommand(invocation, { signal: input.signal });
  const target =
    invocation.sessionId ??
    input.clientViews.binding(input.clientId, "prompt").rootSessionId ??
    undefined;
  const finishOperation = input.clientViews.beginSessionOperation(
    input.clientId,
    target,
  );
  try {
    if (invocation.sessionId !== undefined) {
      const previous = input.clientViews.binding(input.clientId, "prompt");
      const sessions = await input.backend.getSessionIndex();
      const selected = sessions.find(
        (session) => session.id === invocation.sessionId,
      );
      if (!selected)
        await input.backend.assertSessionRoutable?.(invocation.sessionId);
      if (!selected || selected.parentId || selected.isSubagent)
        throw new Error("Prompt requires an available root session");
      input.clientViews.assertBinding(input.clientId, previous, "prompt");
    }
    const started = beginPromptOwnership({
      ...input,
      options: {
        sessionId: invocation.sessionId,
        clientRequestId: invocation.clientRequestId,
        initialWorkspaces: invocation.initialWorkspaces,
        initialPermission: invocation.initialPermission,
      },
      text: invocation.raw,
    });
    try {
      const completion = await input.backend.executeCommand({
        ...invocation,
        sessionId: started.options?.sessionId,
        initialWorkspaces: started.options?.initialWorkspaces,
        initialPermission: started.options?.initialPermission,
      });
      const receipt = completion.promptReceipt;
      started.finishAdmission(receipt !== undefined);
      if (receipt) {
        void input.backend
          .waitForPrompt(receipt.promptId)
          .finally(started.release)
          .catch(() => undefined);
      } else started.release();
      return completion;
    } catch (error) {
      started.finishAdmission(false);
      started.release();
      throw error;
    }
  } finally {
    finishOperation();
  }
}

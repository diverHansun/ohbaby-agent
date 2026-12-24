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

/** Checks access to one prompt, then operates the session it belongs to. */
export async function operatePromptForClient<T>(input: {
  readonly backend: Pick<UiBackendClient, "getSnapshot">;
  readonly clientId: string;
  readonly clientViews: DaemonClientViewCoordinator;
  readonly promptId: string;
  readonly checkSshAccess?: (id: string) => void;
  readonly run: () => Promise<T>;
  readonly accepted?: (result: T) => boolean;
}): Promise<T> {
  const prompt = input.clientViews.accessiblePrompt(
    input.clientId,
    await input.backend.getSnapshot(),
    input.promptId,
  );
  if (!prompt)
    throw new DaemonForbiddenError("Prompt belongs to another session");
  input.checkSshAccess?.(prompt.sessionId);
  return input.clientViews.ownership.operate(
    input.clientId,
    prompt.sessionId,
    input.run,
    { accepted: input.accepted },
  );
}

/** Renewing keeps a queued prompt from running, so a former holder may not. */
export async function assertPromptAvailable(
  backend: Pick<UiBackendClient, "getSnapshot">,
  clientViews: DaemonClientViewCoordinator,
  clientId: string,
  promptId: string,
): Promise<void> {
  const prompt = (await backend.getSnapshot()).prompts?.find(
    (item) => item.promptId === promptId,
  );
  if (prompt) clientViews.ownership.assertAvailable(clientId, prompt.sessionId);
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
  readonly checkSshAccess?: (id: string) => void;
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
  if (target) input.checkSshAccess?.(target);
  const finishOperation = input.clientViews.beginSessionOperation(
    input.clientId,
    target,
  );
  const { ownership } = input.clientViews;
  const accept = async (): Promise<AcceptedDaemonPrompt> => {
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
      const submit = (): Promise<UiPromptReceipt> =>
        input.backend.submitPromptAccepted(input.text, started.options);
      // A draft only gets its session here.
      const created = target === undefined && started.options?.sessionId;
      const receipt = await (created
        ? ownership.operate(input.clientId, created, submit)
        : submit());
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
  };
  try {
    if (target === undefined || (await hasReceipt(input, target)))
      return await accept();
    return await ownership.operate(input.clientId, target, accept);
  } finally {
    finishOperation();
  }
}

/** Repeating an accepted request only reads its receipt, whoever operates now. */
async function hasReceipt(
  input: Pick<
    Parameters<typeof acceptDaemonPrompt>[0],
    "backend" | "clientId" | "clientViews" | "options"
  >,
  sessionId: string,
): Promise<boolean> {
  const clientRequestId = input.options?.clientRequestId;
  if (
    clientRequestId === undefined ||
    !input.clientViews.ownership.isOccupiedFor(input.clientId, sessionId)
  )
    return false;
  const result = await input.backend.getPromptReceipt?.({
    clientRequestId,
    sessionId,
  });
  return Boolean(result?.receipt);
}

export async function resendSteerInputForClient(
  backend: UiBackendClient & UiPromptQueueExecutionPort,
  input: Parameters<UiBackendClient["resendSteerInput"]>[0],
  trustedClientId: string,
  clientViews: DaemonClientViewCoordinator,
  checkSshAccess?: (id: string) => void,
): ReturnType<UiBackendClient["resendSteerInput"]> {
  const sessionId = clientViews.binding(
    trustedClientId,
    "prompt",
  ).rootSessionId;
  if (!sessionId)
    throw new DaemonForbiddenError("Resend requires a selected session");
  checkSshAccess?.(sessionId);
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
    const receipt = await clientViews.ownership.operate(
      trustedClientId,
      sessionId,
      () => backend.resendSteerInputForOwner(input, trustedClientId, sessionId),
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

type CommandInvocation = Parameters<UiBackendClient["executeCommand"]>[0];

/** Commands that change the session itself. Everything else only reads or navigates. */
function commandOperation(
  invocation: CommandInvocation,
): "check" | "operate" | "long" | undefined {
  switch (invocation.commandId) {
    case "compact":
      return "long";
    case "mode.toggle":
      return "operate";
    case "permission":
      // Opening the picker holds nothing; its answer is what operates.
      return "check";
    case "goal": {
      const head = invocation.argv.at(0);
      return head === "status" ||
        (head === undefined && !invocation.body?.trim())
        ? undefined
        : "operate";
    }
    default:
      return undefined;
  }
}

/** Skills use the same pre-admission owner reservation as ordinary prompts. */
export async function executeCommandForClient(input: {
  readonly checkSshAccess?: (id: string) => void;
  readonly backend: UiBackendClient;
  readonly clientId: string;
  readonly clientViews: DaemonClientViewCoordinator;
  readonly createSessionId: () => string;
  readonly permissionRouter: PermissionRouter;
  readonly invocation: CommandInvocation;
  readonly signal?: AbortSignal;
}): ReturnType<UiBackendClient["executeCommand"]> {
  const { invocation } = input;
  const { ownership } = input.clientViews;
  const isSkill = invocation.commandId.startsWith("skill.");
  const operation = commandOperation(invocation);
  const target =
    isSkill || operation
      ? (invocation.sessionId ??
        (input.clientViews.isRegistered(input.clientId)
          ? input.clientViews.binding(input.clientId, "prompt").rootSessionId
          : undefined) ??
        undefined)
      : undefined;
  if (target) input.checkSshAccess?.(target);
  if (!isSkill) {
    const execute = (): ReturnType<UiBackendClient["executeCommand"]> =>
      input.signal === undefined
        ? input.backend.executeCommand(invocation)
        : input.backend.executeCommand(invocation, { signal: input.signal });
    if (!operation || target === undefined) return execute();
    if (operation === "check") {
      ownership.assertAvailable(input.clientId, target);
      return execute();
    }
    return ownership.operate(input.clientId, target, execute, {
      long: operation === "long",
      accepted: (completion) => completion.status !== "failed",
    });
  }
  const finishOperation = input.clientViews.beginSessionOperation(
    input.clientId,
    target,
  );
  const accept = async (): Promise<
    Awaited<ReturnType<UiBackendClient["executeCommand"]>>
  > => {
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
      const execute = (): ReturnType<UiBackendClient["executeCommand"]> =>
        input.backend.executeCommand({
          ...invocation,
          sessionId: started.options?.sessionId,
          initialWorkspaces: started.options?.initialWorkspaces,
          initialPermission: started.options?.initialPermission,
        });
      const created = target === undefined && started.options?.sessionId;
      const completion = await (created
        ? ownership.operate(input.clientId, created, execute, {
            accepted: (result) => result.promptReceipt !== undefined,
          })
        : execute());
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
  };
  try {
    return await (target === undefined
      ? accept()
      : ownership.operate(input.clientId, target, accept, {
          accepted: (result) => result.promptReceipt !== undefined,
        }));
  } finally {
    finishOperation();
  }
}

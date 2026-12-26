import type {
  UiBackendClient,
  UiReasoningCapabilityView,
  UiReasoningConfig,
  UiSession,
  UiSettingsModel,
} from "ohbaby-sdk";
import { useEffect, useRef, useState } from "react";

/** No known levels yet: why, and a chosen level that is kept but not sent. */
interface PendingReasoning {
  readonly reason?: string;
  readonly inactive?: string;
}

export type ReasoningClient = Pick<
  UiBackendClient,
  "getCurrentModel" | "subscribeEvents" | "updateSessionReasoning"
>;

/**
 * What the Reasoning Effort control shows; one state feeds both the desktop
 * select and the phone More menu. Without known levels a chosen level is
 * kept but not sent (`inactive`), so it must not read as in effect.
 */
export type ReasoningState =
  | { readonly kind: "hidden" }
  | ({ readonly kind: "detecting" } & PendingReasoning)
  | ({ readonly kind: "unknown" } & PendingReasoning)
  | {
      readonly kind: "choice";
      readonly value: string;
      readonly options: readonly {
        readonly value: string;
        readonly label: string;
      }[];
      readonly error?: string;
      readonly select: (value: string) => void;
    };

/**
 * The chat's Reasoning Effort. Thinking itself is a model setting (D6): when
 * the model has it off, or only switches it on and off (D7), nothing shows
 * and a choice saves only `{ effort }`.
 *
 * The chat's model's reasoning capability (from `GET /v1/model?sessionId`,
 * reread on `model.invalidated`) and the session's preference, saved per
 * session. `entry` is the settings entry the chat resolves to: a draft reads
 * its capability there, and its `reasoningDefault` is what an unset
 * preference falls back to (session-model 02 P11).
 */
export function useReasoning(
  client: ReasoningClient,
  session: UiSession | null,
  onChange: (reasoning: UiReasoningConfig | undefined) => void,
  entry?: UiSettingsModel,
  saveReasoning: ReasoningClient["updateSessionReasoning"] = (input) =>
    client.updateSessionReasoning(input),
): ReasoningState {
  const sessionId = session?.id;
  const entryId = entry?.id;
  const [modelView, setView] = useState<{
    client: ReasoningClient;
    entryId: string | undefined;
    sessionId: string | undefined;
    view: UiReasoningCapabilityView | undefined;
  }>();
  const fetched =
    modelView?.client === client &&
    modelView.sessionId === sessionId &&
    modelView.entryId === entryId
      ? modelView.view
      : undefined;
  // A draft has no session to ask about, so its choice speaks for itself.
  const view = session === null && entry ? entry.reasoning : fetched;
  const localPreference = useRef<
    | {
        client: ReasoningClient;
        sessionId: string | undefined;
        reasoning: UiReasoningConfig;
      }
    | undefined
  >(undefined);
  const [preference, setPreference] = useState<UiReasoningConfig | undefined>(
    session?.reasoning,
  );
  const savedPreference = useRef(session?.reasoning);
  const [error, setError] = useState<string>();
  const viewGeneration = useRef(0);
  useEffect(() => {
    viewGeneration.current++;
    return (): void => {
      viewGeneration.current++;
    };
  }, [client, session?.id]);
  useEffect(() => {
    if (
      view?.status === "identified" &&
      preference &&
      (view.mode === "none" ||
        (preference.effort !== undefined &&
          !view.efforts.includes(preference.effort)))
    ) {
      // Clear the displayed preference as well as the submitted value. A
      // later switch back must not revive a level the previous model reset.
      localPreference.current = undefined;
      setPreference(undefined);
      onChange(undefined);
    }
  }, [view, preference, onChange]);
  useEffect(() => {
    const local = localPreference.current;
    if (
      local?.client === client &&
      local.sessionId === session?.id &&
      local.reasoning.effort !== session?.reasoning?.effort
    )
      return;
    localPreference.current = undefined;
    savedPreference.current = session?.reasoning;
    setPreference(session?.reasoning);
  }, [client, session?.id, session?.reasoning]);
  // A chat rereads when it switches entry, or when the list reloads that
  // entry's capability (after Detect again, which sends no model event).
  const entryReasoning = session ? entry?.reasoning : undefined;
  useEffect(() => {
    let closed = false;
    let generation = 0;
    const refresh = (): void => {
      const request = ++generation;
      void client
        .getCurrentModel(sessionId === undefined ? undefined : { sessionId })
        .then((model) => {
          if (!closed && request === generation)
            setView({ client, sessionId, entryId, view: model?.reasoning });
        })
        .catch(() => undefined);
    };
    refresh();
    const unsubscribe = client.subscribeEvents((event) => {
      // Session preferences arrive through props; token events do not change
      // model capabilities and must not trigger a metadata request per token.
      if (event.type === "model.invalidated") refresh();
    });
    const onVisible = (): void => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return (): void => {
      closed = true;
      generation++;
      unsubscribe();
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [client, sessionId, entryId, entryReasoning]);
  const update = (reasoning: UiReasoningConfig): void => {
    const local = { client, sessionId: session?.id, reasoning };
    localPreference.current = local;
    onChange(reasoning);
    setPreference(reasoning);
    setError(undefined);
    if (!session) return;
    const sessionId = session.id;
    const generation = viewGeneration.current;
    void saveReasoning({ sessionId, reasoning })
      .then((saved) => {
        if (viewGeneration.current !== generation) return;
        // A later choice may fail before the session stream echoes this one.
        savedPreference.current = saved.reasoning;
        if (localPreference.current === local) {
          // PATCH and session events travel independently. Keep the local
          // selection until the session stream echoes it, even after this ack.
          setPreference(saved.reasoning);
        }
      })
      .catch((failure: unknown) => {
        if (
          viewGeneration.current === generation &&
          localPreference.current === local
        ) {
          localPreference.current = undefined;
          setPreference(savedPreference.current);
          onChange(undefined);
          setError(
            failure instanceof Error ? failure.message : String(failure),
          );
        }
      });
  };
  // The entry's saved switch counts during detection and for drafts, where
  // `view.default` does not carry it yet (T28).
  const thinkingOff =
    { ...view?.default, ...entry?.reasoningDefault }.enabled === false;
  if (
    !view ||
    thinkingOff ||
    view.mode === "binary" ||
    (view.status !== "unknown" && view.mode === "none")
  )
    return { kind: "hidden" };
  // Levels already found stay in effect while detection runs again.
  if (view.status === "unknown" || view.mode === undefined) {
    const inactive = (preference ?? entry?.reasoningDefault)?.effort;
    const pending: PendingReasoning = {
      ...(view.reason === undefined ? {} : { reason: view.reason }),
      ...(inactive === undefined ? {} : { inactive }),
    };
    return view.status === "detecting"
      ? { kind: "detecting", ...pending }
      : { kind: "unknown", ...pending };
  }
  const compatible =
    preference?.effort === undefined ||
    view.efforts.includes(preference.effort);
  return {
    kind: "choice",
    value:
      (compatible ? preference?.effort : undefined) ??
      entry?.reasoningDefault?.effort ??
      view.default?.effort ??
      "",
    options: view.efforts.map((effort) => ({ value: effort, label: effort })),
    ...(error === undefined ? {} : { error }),
    select: (value): void => {
      update({ effort: value });
    },
  };
}

import type { UiBackendClient, UiContextWindowUsage } from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";
import {
  formatTokenCount,
  type OverlayStatus,
  OverlayStatusLine,
} from "./overlay-controls.js";

const IDLE_STATUS: OverlayStatus = { kind: "idle", message: "" };

export function CompactOverlayBody(props: {
  readonly client: Pick<UiBackendClient, "getContextWindowUsage">;
  readonly compacting: boolean;
  readonly onCompact: (sessionId: string, instructions?: string) => void;
  readonly sessionId: string | undefined;
}): ReactElement {
  const { sessionId } = props;
  const instructionsRef = useRef<HTMLInputElement>(null);
  const disabled = !sessionId || props.compacting;
  const [usage, setUsage] = useState<UiContextWindowUsage | null>(null);
  const [status, setStatus] = useState<OverlayStatus>(IDLE_STATUS);

  useEffect(() => {
    setUsage(null);
    setStatus(IDLE_STATUS);
    if (!sessionId) {
      return;
    }
    let cancelled = false;
    void props.client
      .getContextWindowUsage({ sessionId })
      .then((nextUsage) => {
        if (!cancelled) {
          setUsage(nextUsage);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setStatus({
            kind: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      });
    return (): void => {
      cancelled = true;
    };
  }, [props.client, sessionId]);

  return (
    <form
      aria-busy={props.compacting}
      className="ohb-structured-body ohb-compact-panel"
      onSubmit={(event) => {
        event.preventDefault();
        if (sessionId && !props.compacting) {
          props.onCompact(
            sessionId,
            instructionsRef.current?.value.trim() || undefined,
          );
        }
      }}
    >
      <p>
        {sessionId
          ? "Summarize earlier turns into a short brief so the conversation has room to continue."
          : "Open a session before compacting context."}
      </p>
      {sessionId && status.kind !== "error" ? (
        <ContextUsageSummary usage={usage} />
      ) : null}
      <OverlayStatusLine status={status} />
      <div className="ohb-compact-compose">
        <div className="ohb-structured-field">
          <input
            aria-label="What to keep (optional)"
            autoComplete="off"
            autoFocus
            disabled={disabled}
            enterKeyHint="go"
            placeholder="What to keep (optional)"
            ref={instructionsRef}
            type="text"
          />
        </div>
        <div className="ohb-structured-actions">
          <span aria-hidden="true" className="ohb-compact-hint">
            <kbd>Enter</kbd> to compact · <kbd>Esc</kbd> to close
          </span>
          <button
            className="ohb-button-primary"
            disabled={disabled}
            title="Compact session"
            type="submit"
          >
            {props.compacting ? "Compacting…" : "Compact session"}
          </button>
        </div>
      </div>
    </form>
  );
}

// One flat block: model and token figures on a line, a thin meter, and a
// quiet note. Rendered while loading too so the dialog does not jump.
function ContextUsageSummary(props: {
  readonly usage: UiContextWindowUsage | null;
}): ReactElement {
  const { usage } = props;
  if (!usage) {
    return (
      <section aria-label="Context usage" className="ohb-compact-usage">
        <div className="ohb-compact-usage-head">
          <span className="ohb-compact-model is-loading">Reading usage…</span>
        </div>
        <b aria-hidden="true" />
        <small>Token counts are local estimates.</small>
      </section>
    );
  }
  const ratio = Math.min(1, Math.max(0, usage.contextWindowRatio));
  const percent = Math.round(usage.contextWindowRatio * 100);
  return (
    <section aria-label="Context usage" className="ohb-compact-usage">
      <div className="ohb-compact-usage-head">
        <span className="ohb-compact-model" title={usage.modelId}>
          {usage.modelId}
        </span>
        <span className="ohb-compact-tokens">
          <strong>
            {formatTokenCount(usage.currentTokens)} /{" "}
            {formatTokenCount(usage.contextWindowTokens)}
          </strong>
          <em className={ratio >= 0.9 ? "is-high" : undefined}>
            {`${String(percent)}%`}
          </em>
        </span>
      </div>
      <b
        aria-label="Context used"
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={Math.round(ratio * 100)}
        aria-valuetext={`${String(percent)}% of context window`}
        role="meter"
      >
        <i
          className={ratio >= 0.9 ? "is-high" : undefined}
          style={{ width: `${String(ratio * 100)}%` }}
        />
      </b>
      <small>Token counts are local estimates.</small>
    </section>
  );
}

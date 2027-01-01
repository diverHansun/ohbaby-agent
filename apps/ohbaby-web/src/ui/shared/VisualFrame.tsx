import {
  useEffectEvent,
  useRef,
  useLayoutEffect,
  useState,
  type ReactElement,
} from "react";
import { t } from "../../i18n/index.js";
import { startVisual } from "./visual-file-runtime.js";
import { visualFailureText, type VisualFailure } from "./visual-file.js";

export function VisualFrame({
  text,
  title,
  onReady,
  onFail,
}: {
  readonly text: string;
  readonly title: string;
  readonly onReady: () => void;
  readonly onFail: (reason: string) => void;
}): ReactElement {
  const holder = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string>();
  const ready = useEffectEvent(onReady);
  const fail = useEffectEvent((failure: VisualFailure) => {
    onFail(visualFailureText(failure));
  });
  useLayoutEffect(() => {
    if (!holder.current) return;
    return startVisual(
      holder.current,
      { id: title, text, title },
      {
        onReady: () => {
          ready();
        },
        onFail: (_, error) => {
          fail(error);
        },
        onError: (_, message) => {
          setError(message);
        },
      },
    );
  }, [text, title]);
  return (
    <div
      ref={holder}
      style={{ position: "relative", width: "100%", height: "100%" }}
    >
      {error ? (
        <p
          className="ohb-visual-stage-note"
          role="status"
          style={{
            position: "absolute",
            inset: "auto 0 0",
            zIndex: 1,
            background: "var(--bg)",
            margin: 0,
          }}
        >
          {t("shared.visualError", { reason: error })}
        </p>
      ) : null}
    </div>
  );
}

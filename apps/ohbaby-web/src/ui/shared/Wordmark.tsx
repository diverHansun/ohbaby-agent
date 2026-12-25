import type { ReactElement } from "react";

/** The product wordmark: three-colour “oh/ba/by” and a light gray “agent” (sidebar and bootstrap error). */
export function Wordmark(props: { readonly size: "sm" | "md" }): ReactElement {
  return (
    <span
      className={`ohb-wordmark ohb-wordmark-${props.size}`}
      aria-label="ohbaby agent"
    >
      <span>oh</span>
      <span>ba</span>
      <span>by</span>
      <span>agent</span>
    </span>
  );
}

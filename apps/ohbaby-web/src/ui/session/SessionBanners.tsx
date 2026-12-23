import { t } from "../../i18n/index.js";
import type { ReactElement } from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import { Banner } from "../shared/Banner.js";
import { readableError } from "../shared/error-text.js";
import type { SessionSyncBanner } from "./use-session-sync-banner.js";

/**
 * Recovery and failure of the open conversation; silent when it is healthy.
 * A first read shows `SessionLoading` in the conversation area instead.
 */
export function SessionSyncNotice(props: {
  readonly state: SessionSyncBanner;
  readonly error?: string;
  readonly onRetry: () => void;
}): ReactElement | null {
  if (!props.state || props.state === "loading") return null;
  return props.state === "recovering" ? (
    <Banner tone="info" message={t("session.recovering")} />
  ) : (
    <Banner
      tone="error"
      message={t("session.unavailable", {
        reason: readableError(props.error ?? t("session.failed")),
      })}
      actions={[{ label: t("session.retry"), onClick: props.onRetry }]}
    />
  );
}

/** Banners that only appear when something needs the user's attention. */
export function SessionBanners(props: {
  readonly runtime: OhbabyWebRuntime;
  readonly promptRecoveryReminders: ReturnType<
    OhbabyWebRuntime["store"]["getSnapshot"]
  >["unknownPromptRequests"];
  readonly reasoningMissing: boolean;
}): ReactElement {
  const { runtime, promptRecoveryReminders } = props;
  return (
    <>
      {promptRecoveryReminders.length > 0 ? (
        <Banner
          tone="attention"
          message={
            promptRecoveryReminders.some(
              (request) => request.status === "epoch-changed",
            )
              ? t("session.restarted")
              : t("session.unknown")
          }
          actions={[
            {
              label: t("session.check"),
              onClick: (): void => {
                void runtime.retryUnknownPrompts();
              },
            },
            ...promptRecoveryReminders.map((request) => ({
              label: t("session.forget"),
              disabled: request.submitting,
              title: t("session.forgetHint"),
              onClick: (): void => {
                runtime.forgetUnknownPrompt(request.clientRequestId);
              },
            })),
          ]}
        />
      ) : null}
      <Banner
        tone="info"
        message={props.reasoningMissing ? t("session.thinkingLost") : null}
      />
    </>
  );
}

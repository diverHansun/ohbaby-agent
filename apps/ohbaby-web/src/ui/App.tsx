import { LanguageProvider, t } from "../i18n/index.js";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import type { OhbabyWebRuntime } from "../runtime/index.js";
import { migrateLegacyComposerKeys } from "./composer/draft-storage.js";
import { AppController } from "./shell/AppController.js";
import { Wordmark } from "./shared/Wordmark.js";

interface AppProps {
  readonly runtime: OhbabyWebRuntime;
}

let mountedRoot: Root | undefined;

export function mountOhbabyWebApp(runtime: OhbabyWebRuntime): void {
  const rootElement = document.getElementById("root");
  if (!rootElement) {
    throw new Error("Missing #root element");
  }
  mountedRoot?.unmount();
  // Before the first render, so the composer reads drafts at their new keys.
  const legacyDraftWorkspace = migrateLegacyComposerKeys();
  if (
    legacyDraftWorkspace !== null &&
    (runtime.store.getSnapshot().permissionSync.binding?.rootSessionId ??
      null) === null &&
    runtime.draft.getSnapshot().workspaceDirectory === null &&
    runtime.catalog
      .getSnapshot()
      .workspaces.some(
        (workspace) => workspace.directory === legacyDraftWorkspace,
      )
  )
    void runtime.openDraft(legacyDraftWorkspace).catch(() => undefined);
  mountedRoot = createRoot(rootElement);
  mountedRoot.render(<OhbabyWebApp runtime={runtime} />);
}

export function mountBootstrapError(error: unknown): void {
  const rootElement = document.getElementById("root");
  if (!rootElement) {
    return;
  }
  mountedRoot?.unmount();
  mountedRoot = createRoot(rootElement);
  mountedRoot.render(<BootstrapError error={error} />);
}

export function OhbabyWebApp({ runtime }: AppProps): ReactElement {
  return (
    <LanguageProvider>
      <AppController runtime={runtime} />
    </LanguageProvider>
  );
}

function BootstrapError(props: { readonly error: unknown }): ReactElement {
  const message =
    props.error instanceof Error ? props.error.message : String(props.error);
  return (
    <main className="ohb-bootstrap-error" role="alert">
      <Wordmark size="md" />
      <h1>{t("shell.startup")}</h1>
      <p>{message}</p>
    </main>
  );
}

export { visibleMessageText } from "./conversation/MessageRow.js";

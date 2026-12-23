import { t as translate, useI18n } from "../../i18n/index.js";
import { Archive, Trash2 } from "lucide-react";
import {
  SESSION_NOT_ARCHIVED_ERROR_CODE,
  type UiGlobalSession,
} from "ohbaby-sdk";
import type { ReactElement } from "react";
import {
  useMemo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { isDaemonRequestError } from "../../api/daemon/http.js";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import { DeleteSessionDialog } from "../shared/DeleteSessionDialog.js";
import { readableError } from "../shared/error-text.js";
import { IconButton } from "../shared/IconButton.js";
import { SettingsRow } from "../shared/SettingsRow.js";
import { Spinner } from "../shared/Spinner.js";
import { useDelayed } from "../shared/use-delayed.js";
import { relativeTime } from "../sidebar/relative-time.js";
import { sessionRemote } from "../../store/sidebar-groups.js";
import { workspaceLabel } from "../workspace/workspace-labels.js";
import { SectionHeader } from "./SectionFrame.js";
import { errorText } from "./useSettingsResource.js";

/** What Settings › Archived needs from the runtime. */
export type ArchivedSessionsApi = Pick<
  OhbabyWebRuntime,
  | "listArchivedSessions"
  | "unarchiveSession"
  | "deleteSession"
  | "archiveImpact"
>;

/** Reads answered within this time show no loading line (04 §2.6). */
const LOADING_DELAY_MS = 300;

/** How long a restored or deleted row takes to leave the list. */
const LEAVE_MS = 320;

interface ListState {
  readonly status: "loading" | "ready" | "error";
  readonly rows: readonly UiGlobalSession[];
  readonly nextCursor: string | undefined;
  readonly error: string | null;
  readonly loadingMore: boolean;
  readonly moreError: string | null;
}

interface RowState {
  readonly busy?: boolean;
  readonly error?: string;
}

const INITIAL: ListState = {
  status: "loading",
  rows: [],
  nextCursor: undefined,
  error: null,
  loadingMore: false,
  moreError: null,
};

function titleOf(session: UiGlobalSession): string {
  return session.title.trim() || translate("settings.untitled");
}

function rowElement(
  section: HTMLElement | null,
  id: string,
): HTMLElement | undefined {
  return [
    ...(section?.querySelectorAll<HTMLElement>("[data-session-id]") ?? []),
  ].find((row) => row.dataset.sessionId === id);
}

/** The row is gone on the server already: restored or deleted elsewhere. */
function alreadyGone(error: unknown): boolean {
  return (
    isDaemonRequestError(error) &&
    (error.status === 404 || error.code === SESSION_NOT_ARCHIVED_ERROR_CODE)
  );
}

/**
 * Settings › Archived (D9): archived chats, most recently archived first,
 * each with Restore and a confirmed permanent Delete. The list is paged
 * here rather than cached, and reread whenever the section is shown.
 */
export function ArchivedSection(props: {
  readonly archive: ArchivedSessionsApi;
  readonly visible: boolean;
}): ReactElement {
  const { t, locale } = useI18n();
  const absoluteTime = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    [locale],
  );
  const { archive, visible } = props;
  const [list, setList] = useState<ListState>(INITIAL);
  const [rowStates, setRowStates] = useState<
    Readonly<Partial<Record<string, RowState>>>
  >({});
  const [confirm, setConfirm] = useState<UiGlobalSession | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const sectionRef = useRef<HTMLElement>(null);
  // A later read wins; an earlier one answering late is dropped.
  const reads = useRef(0);
  // Reads started before a successful mutation must be refreshed.
  const mutations = useRef(0);
  // After a row leaves, focus goes to the next row, else the section.
  const focusNext = useRef<string | null | undefined>(undefined);

  const load = useCallback(async (): Promise<void> => {
    const read = ++reads.current;
    const mutation = mutations.current;
    setList((current) => ({ ...current, status: "loading", error: null }));
    try {
      const page = await archive.listArchivedSessions();
      if (read !== reads.current) return;
      if (mutation !== mutations.current) return void load();
      setNow(Date.now());
      setList({
        ...INITIAL,
        status: "ready",
        rows: page.sessions,
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      if (read !== reads.current) return;
      if (mutation !== mutations.current) return void load();
      setList((current) => ({
        ...current,
        status: "error",
        error: readableError(errorText(error)),
      }));
    }
  }, [archive]);

  useEffect(() => {
    if (visible) void load();
  }, [visible, load]);

  const loadMore = async (): Promise<void> => {
    const cursor = list.nextCursor;
    if (cursor === undefined || list.loadingMore) return;
    const read = reads.current;
    const mutation = mutations.current;
    setList((current) => ({ ...current, loadingMore: true, moreError: null }));
    try {
      const page = await archive.listArchivedSessions(cursor);
      if (read !== reads.current) return;
      if (mutation !== mutations.current) return void load();
      setList((current) => {
        const seen = new Set(current.rows.map((row) => row.id));
        return {
          ...current,
          rows: [
            ...current.rows,
            ...page.sessions.filter((row) => !seen.has(row.id)),
          ],
          nextCursor: page.nextCursor,
          loadingMore: false,
        };
      });
    } catch (error) {
      if (read !== reads.current) return;
      if (mutation !== mutations.current) return void load();
      setList((current) => ({
        ...current,
        loadingMore: false,
        moreError: readableError(errorText(error)),
      }));
    }
  };

  const setRow = (id: string, state: RowState | null): void => {
    setRowStates((current) => {
      const { [id]: _previous, ...rest } = current;
      return state === null ? rest : { ...rest, [id]: state };
    });
  };

  const removeRow = (id: string): void => {
    mutations.current += 1;
    const index = list.rows.findIndex((row) => row.id === id);
    const neighbour =
      list.rows.at(index + 1) ??
      (index > 0 ? list.rows.at(index - 1) : undefined);
    let removed = false;
    const remove = (): void => {
      if (removed) return;
      removed = true;
      focusNext.current = neighbour?.id ?? null;
      setRow(id, null);
      setList((current) => ({
        ...current,
        rows: current.rows.filter((row) => row.id !== id),
      }));
    };
    // The row leaves visibly, so it is clear which one went.
    const element = rowElement(sectionRef.current, id);
    if (
      !element ||
      typeof element.animate !== "function" ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      remove();
      return;
    }
    // A frozen timeline (a hidden page) must not keep the row forever.
    setTimeout(remove, LEAVE_MS + 200);
    element.inert = true;
    element.style.overflow = "hidden";
    const height = `${String(element.offsetHeight)}px`;
    // First it fades in place, then the gap closes.
    element
      .animate(
        [
          { height, opacity: 1, easing: "ease-out" },
          {
            height,
            opacity: 0,
            offset: 0.45,
            easing: "cubic-bezier(0.2, 0, 0, 1)",
          },
          { height: "0px", opacity: 0 },
        ],
        { duration: LEAVE_MS },
      )
      .finished.then(remove, remove);
  };

  useLayoutEffect(() => {
    const target = focusNext.current;
    if (target === undefined) return;
    focusNext.current = undefined;
    if (!visible || confirm !== null) return;
    const section = sectionRef.current;
    const restore =
      target === null
        ? null
        : rowElement(section, target)?.querySelector<HTMLElement>(
            ".ohb-archived-restore",
          );
    (restore ?? section)?.focus({ preventScroll: true });
  }, [list.rows, visible, confirm]);

  const restore = async (session: UiGlobalSession): Promise<void> => {
    setRow(session.id, { busy: true });
    try {
      await archive.unarchiveSession(session.id);
      setAnnouncement(t("settings.restored", { title: titleOf(session) }));
      removeRow(session.id);
    } catch (error) {
      if (alreadyGone(error)) removeRow(session.id);
      else
        setRow(session.id, {
          error: t("settings.restoreError", {
            error: readableError(errorText(error)),
          }),
        });
    }
  };

  const deleteConfirmed = async (session: UiGlobalSession): Promise<void> => {
    try {
      await archive.deleteSession(session.id);
      setAnnouncement(t("settings.deleted", { title: titleOf(session) }));
    } catch (error) {
      if (!alreadyGone(error)) throw error;
    }
    setConfirm(null);
    removeRow(session.id);
  };

  const loading = useDelayed(
    list.status === "loading" && list.rows.length === 0,
    LOADING_DELAY_MS,
  );

  return (
    <section
      ref={sectionRef}
      className="ohb-settings-section ohb-archived"
      aria-label={t("settings.archived")}
      tabIndex={-1}
    >
      <SectionHeader title={t("settings.archived")} />
      <p className="ohb-settings-lede">{t("settings.archivedHint")}</p>
      {list.status === "error" ? (
        <p className="ohb-settings-status is-error" role="alert">
          <span>
            {t("settings.archiveFailed")}{" "}
            <span className="ohb-settings-status-detail">{list.error}</span>
          </span>
          <button
            type="button"
            className="ohb-text-button"
            onClick={() => {
              void load();
            }}
          >
            {t("common.retry")}
          </button>
        </p>
      ) : loading ? (
        <p className="ohb-settings-status">{t("common.loading")}</p>
      ) : list.status === "ready" && list.rows.length === 0 ? (
        <div className="ohb-archived-empty">
          <span className="ohb-archived-empty-icon" aria-hidden="true">
            <Archive size={18} />
          </span>
          <p className="ohb-archived-empty-title">
            {t("settings.emptyArchive")}
          </p>
          <p className="ohb-archived-empty-hint">
            {t("settings.emptyArchiveHint")}
          </p>
        </div>
      ) : null}
      {list.rows.length > 0 ? (
        <div className="ohb-archived-list" role="list">
          {list.rows.map((session) => {
            const row = rowStates[session.id];
            const title = titleOf(session);
            const remote = sessionRemote(session);
            const directory = remote?.path ?? session.workspaceDirectory;
            const age = relativeTime(session.updatedAt, now);
            const archivedAt = Date.parse(session.updatedAt);
            return (
              <div
                key={session.id}
                role="listitem"
                className="ohb-archived-item"
                data-session-id={session.id}
              >
                <SettingsRow
                  muted={!session.title.trim()}
                  label={<span title={title}>{title}</span>}
                  description={
                    <>
                      <span
                        className="ohb-archived-workspace"
                        title={
                          remote
                            ? `${remote.label}\n${remote.path}`
                            : (directory ?? undefined)
                        }
                      >
                        {directory
                          ? workspaceLabel(directory)
                          : t("settings.noWorkspace")}
                        {remote ? (
                          <span className="ohb-device-name">
                            {remote.label}
                          </span>
                        ) : null}
                      </span>
                      <span aria-hidden="true"> · </span>
                      <time
                        dateTime={session.updatedAt}
                        title={
                          Number.isNaN(archivedAt)
                            ? undefined
                            : absoluteTime.format(archivedAt)
                        }
                      >
                        {age === t("sidebar.now")
                          ? t("settings.archivedNow")
                          : t("settings.archivedAgo", { age })}
                      </time>
                    </>
                  }
                  control={
                    <>
                      <IconButton
                        label={t("settings.deleteChat", { title })}
                        className="ohb-archived-delete"
                        disabled={row?.busy}
                        onClick={() => {
                          setConfirm(session);
                        }}
                      >
                        <Trash2 aria-hidden="true" size={15} />
                      </IconButton>
                      <button
                        type="button"
                        className="ohb-archived-restore"
                        aria-label={t("settings.restoreChat", { title })}
                        aria-busy={row?.busy}
                        disabled={row?.busy}
                        onClick={() => {
                          void restore(session);
                        }}
                      >
                        {row?.busy ? (
                          <Spinner size={11} label={t("settings.restoring")} />
                        ) : null}
                        {t("settings.restore")}
                      </button>
                    </>
                  }
                />
                {row?.error ? (
                  <p className="ohb-settings-row-error" role="alert">
                    {row.error}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {list.nextCursor !== undefined ? (
        <div className="ohb-archived-more">
          <button
            type="button"
            className="ohb-text-button"
            aria-busy={list.loadingMore}
            disabled={list.loadingMore}
            onClick={() => {
              void loadMore();
            }}
          >
            {list.loadingMore ? (
              <Spinner size={11} label={t("settings.loading")} />
            ) : null}
            {t("settings.showMore")}
          </button>
          {list.moreError ? (
            <p className="ohb-settings-row-error" role="alert">
              {t("settings.moreError")} {list.moreError}
            </p>
          ) : null}
        </div>
      ) : null}
      <p className="ohb-visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>
      {confirm ? (
        <DeleteSessionDialog
          sessionId={confirm.id}
          title={titleOf(confirm)}
          impact={archive}
          onDelete={() => deleteConfirmed(confirm)}
          onCancel={() => {
            setConfirm(null);
          }}
        />
      ) : null}
    </section>
  );
}

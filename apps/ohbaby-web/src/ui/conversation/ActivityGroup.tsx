import { ChevronRight } from "lucide-react";
import { Fragment, type ReactElement } from "react";
import { plural, useI18n } from "../../i18n/index.js";
import {
  activityFailures,
  activityKinds,
  activityStops,
  type ActivityGroup,
} from "./activity-groups.js";
import { shellCleanupUnknown, toolIcon, toolLimits } from "./tool-card.js";

/**
 * The one line a group of tool calls folds to: what is done, by kind. It never
 * moves; the run's status row says what is happening now.
 */
export function ActivityGroupTitle(props: {
  readonly group: ActivityGroup;
  readonly id: string;
  readonly open: boolean;
  readonly onToggle: () => void;
}): ReactElement {
  const { t } = useI18n();
  const { group } = props;
  const failed = activityFailures(group);
  const stopped = activityStops(group);
  const limits = props.open
    ? ""
    : toolLimits(
        group.finished.map((tool) => tool.result),
        t,
      );
  const cleanupUnknown =
    !props.open &&
    group.finished.some(({ call, result }) =>
      shellCleanupUnknown(call?.name, result, call?.execution),
    );
  // The icon goes with the words after it: the first kind of call.
  const Icon = toolIcon(group.finished[0].call?.name ?? "");
  return (
    <div className="ohb-tool-panel ohb-activity">
      <button
        aria-expanded={props.open}
        data-activity-title={group.id}
        id={props.id}
        onClick={props.onToggle}
        type="button"
      >
        <Icon aria-hidden="true" className="ohb-tool-icon" size={14} />
        <span className="ohb-activity-kinds">
          {activityKinds(group).map(([kind, count], index) => (
            <Fragment key={kind}>
              {index === 0 ? null : " · "}
              <span className="ohb-activity-kind">
                {t(`conversation.activity.${kind}.${plural(count)}`, { count })}
              </span>
            </Fragment>
          ))}
          {failed === 0 ? null : (
            <>
              {" · "}
              <span className="ohb-activity-kind ohb-activity-failed">
                {t(`conversation.activity.failed.${plural(failed)}`, {
                  count: failed,
                })}
              </span>
            </>
          )}
          {stopped === 0 ? null : (
            <>
              {" · "}
              <span className="ohb-activity-kind">
                {t(`conversation.activity.stopped.${plural(stopped)}`, {
                  count: stopped,
                })}
              </span>
            </>
          )}
          {limits ? (
            <span className="ohb-activity-kind"> · {limits}</span>
          ) : null}
          {cleanupUnknown ? (
            <span className="ohb-activity-kind ohb-activity-failed">
              {" "}
              · {t("panel.tasks.cleanupUnknown")}
            </span>
          ) : null}
        </span>
        <ChevronRight
          aria-hidden="true"
          className={`ohb-activity-chevron${props.open ? " ohb-chevron-open" : ""}`}
          size={14}
        />
      </button>
    </div>
  );
}

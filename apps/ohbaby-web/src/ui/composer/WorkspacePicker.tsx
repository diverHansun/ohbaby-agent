import { plural, useI18n } from "../../i18n/index.js";
import { Folder } from "lucide-react";
import type { UiWorkspaceSelection } from "ohbaby-sdk";
import type { ReactElement } from "react";
import { workspaceLabel } from "../workspace/workspace-labels.js";

export function WorkspacePicker(props: {
  /** Absent while an existing chat's folders are still unknown. */
  readonly selection: UiWorkspaceSelection | undefined;
  readonly disabled?: boolean;
  readonly onEdit: () => void;
}): ReactElement {
  const { t } = useI18n();
  const value = props.selection?.workspaceDirectory ?? null;
  const more = props.selection?.additionalWorkspaceDirectories ?? [];
  const label = !props.selection
    ? t("composer.workspace")
    : value === null
      ? t("composer.chooseWorkspace")
      : workspaceLabel(value);
  return (
    <button
      type="button"
      className="ohb-workspace-picker"
      aria-haspopup="dialog"
      aria-label={
        more.length === 0
          ? t("composer.workspaceName", { label })
          : t(`composer.folder.${plural(more.length)}`, {
              label,
              count: more.length,
            })
      }
      title={value === null ? label : [value, ...more].join("\n")}
      disabled={props.disabled === true || props.selection === undefined}
      onClick={props.onEdit}
    >
      <Folder aria-hidden="true" size={14} />
      <span className="ohb-workspace-picker-name">{label}</span>
    </button>
  );
}

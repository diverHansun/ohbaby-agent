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
  const value = props.selection?.workspaceDirectory ?? null;
  const more = props.selection?.additionalWorkspaceDirectories ?? [];
  const label = !props.selection
    ? "Workspace"
    : value === null
      ? "Choose workspaces"
      : workspaceLabel(value);
  return (
    <button
      type="button"
      className="ohb-workspace-picker"
      aria-haspopup="dialog"
      aria-label={`Workspace: ${label}${
        more.length === 0
          ? ""
          : `, ${String(more.length)} more ${more.length === 1 ? "folder" : "folders"}`
      }`}
      title={value === null ? label : [value, ...more].join("\n")}
      disabled={props.disabled === true || props.selection === undefined}
      onClick={props.onEdit}
    >
      <Folder aria-hidden="true" size={14} />
      <span className="ohb-workspace-picker-name">{label}</span>
      {more.length > 0 ? (
        <span className="ohb-workspace-picker-more">
          +{String(more.length)}
        </span>
      ) : null}
    </button>
  );
}

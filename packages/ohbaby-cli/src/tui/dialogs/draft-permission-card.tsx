import { useState, type ReactElement } from "react";
import type { UiPermissionLevel } from "ohbaby-sdk";
import { ConfirmDialog } from "./confirm.js";
import { SelectOneDialog } from "./select-one.js";

export function DraftPermissionCard({
  onClose,
  autoReviewSupported,
}: {
  readonly autoReviewSupported?: boolean;
  readonly onClose: (level?: UiPermissionLevel) => void;
}): ReactElement {
  const [confirm, setConfirm] = useState(false);
  if (confirm)
    return (
      <ConfirmDialog
        interaction={{
          interactionId: "confirm-draft-permission",
          kind: "confirm",
          subject: "permission",
          title: "Allow full access for this chat?",
          message:
            "Commands and scripts can run without approval and change files outside workspaces. System permissions and Shell restrictions still apply.",
        }}
        client={{
          respondInteraction: (_id, response) => {
            onClose(response.kind === "accepted" ? "full-access" : undefined);
            return Promise.resolve();
          },
        }}
      />
    );
  return (
    <SelectOneDialog
      title="Permission"
      autoReviewSupported={autoReviewSupported}
      interaction={{
        interactionId: "draft-permission",
        kind: "select-one",
        subject: "permission",
        title: "Permission level",
        options: [
          { id: "default", label: "Ask for approval" },
          { id: "auto-review", label: "Auto-review" },
          { id: "full-access", label: "Full access" },
        ],
      }}
      client={{
        respondInteraction: (_id, response) => {
          if (response.kind !== "accepted") onClose();
          else if (response.choiceId === "full-access") setConfirm(true);
          else if (
            response.choiceId === "default" ||
            response.choiceId === "auto-review"
          )
            onClose(response.choiceId);
          else onClose();
          return Promise.resolve();
        },
      }}
    />
  );
}

import { useState, type ReactElement } from "react";
import type { UiPermissionLevel } from "ohbaby-sdk";
import { ConfirmDialog } from "./confirm.js";
import { SelectOneDialog } from "./select-one.js";

export function DraftPermissionCard({
  onClose,
}: {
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
      interaction={{
        interactionId: "draft-permission",
        kind: "select-one",
        subject: "permission",
        title: "Permission level",
        options: [
          { id: "default", label: "Ask for approval" },
          { id: "full-access", label: "Full access" },
        ],
      }}
      client={{
        respondInteraction: (_id, response) => {
          if (
            response.kind === "accepted" &&
            response.choiceId === "full-access"
          )
            setConfirm(true);
          else onClose(response.kind === "accepted" ? "default" : undefined);
          return Promise.resolve();
        },
      }}
    />
  );
}

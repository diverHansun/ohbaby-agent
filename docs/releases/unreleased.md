# Unreleased

## Workspace permissions

Existing chats use these rules on their next tool call. Your selected folders and permission level stay in place. Disconnected chats stay disconnected.

On local and SSH devices, the agent can read ordinary files and search beyond your selected folders wherever the current account has access. Your primary workspace sets the starting directory. Ordinary edits in selected folders can run directly.

- **Ask for approval** asks you before edits outside those folders, access to sensitive files, and script execution, including project tests and builds.
- **Auto-review** sends those decisions to the reviewer. If the reviewer is unavailable, the operation stops.
- **Full access** allows these actions without approval, including changes outside your workspaces. System permissions, device identity checks and hard Shell restrictions still apply.

Scripts can use the account’s permissions beyond their starting folder. Review the command, resolved targets and outputs before granting access. **Always allow** for a project task can cover a changed task definition. Sensitive access requires a fresh decision under the first two levels.

If a remote write loses its receipt, keep the verification ID. Check the original target when available. Reconnecting does not repeat the write.

See [v0.1.25](v0.1.25.md) for the previous release.

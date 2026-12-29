# Unreleased

See [v0.1.27](v0.1.27.md) for the latest release.

## v0.1.28 preview

Desktop installers contain fewer files. On Windows, the built-in terminal can now start PowerShell and OpenSSH when their folders come last in `PATH`. It also releases the output worker when a shell exits or an SSH connection drops.

**Upgrading from v0.1.27?** The first update still uses the old updater. Removing the old files can take a while. Finish active tasks and close built-in terminals before restarting.

Starting with v0.1.28, the app can prepare a compatible CLI installed by the official script while you keep working. If preparation fails, retry or update just the app. For a global npm installation, update the CLI separately with `npm install -g ohbaby-cli`. Updating the CLI leaves the desktop app alone.

If the app is still waiting for the local service to stop, give it a moment and retry. After the update, run `ohbaby serve` again to reopen web access.

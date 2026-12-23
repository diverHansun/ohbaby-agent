<p align="center">
  <img src="https://raw.githubusercontent.com/diverHansun/ohbaby-agent/v0.1.25/assets/images/lychee-logo.png" alt="ohbaby-agent" width="120">
</p>

# ohbaby-agent

Backend runtime package for ohbaby-agent.

This package owns:

- persistent local backend composition
- command execution recording in `src/host/command-record.ts`, alongside the
  command gateway and structured recorder
- runtime adapters, built-in tools, sessions, policy, permissions, and provider
  wiring
- the `buildCoreAPIImpl` host factory consumed by the current CLI/TUI interface

The terminal, web UI, and desktop app use this runtime. It depends on
`ohbaby-sdk` for interface contracts, `ohbaby-llm` for model clients, and
`ohbaby-exec` for file operations and shell commands on SSH hosts. The runtime
selects the executable for the remote system and architecture.

Most users should install `ohbaby-cli`, which includes both the terminal and web interfaces:

```bash
npm install -g ohbaby-cli
ohbaby
```

See the [project installation guide](https://github.com/diverHansun/ohbaby-agent#install) for the script installers and maintenance commands.

Development remains in the pnpm workspace, while this package is published so
the CLI can resolve the backend runtime from npm.

Shell analysis migration: the synchronous `parseCommand` and lightweight parser
exports have been removed. Use async `analyzeShellCommand(command, shellKind)`
and its `completeness` result. Default Windows execution now selects PowerShell;
Git Bash requires an explicit available native path. Incomplete commands require
one-time approval under the default permission level and cannot be remembered.

Command recording helpers remain internal. The package root exports only the
`UiCommandCorrelation`, `UiCommandRecord`, and `UiCommandRecorder` types from
that module for the server. The colocated `command-record.unit.test.ts` preserves
the recording behavior and redaction assertions; gateway, recorder, core API,
in-process adapter, and server create-app tests cover its composition.

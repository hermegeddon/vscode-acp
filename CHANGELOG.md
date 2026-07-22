# Change Log

All notable changes to the "vscode-acp" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [0.3.2] - 2026-07-22

### Fixed
- **Terminal output cleaning (remote backend)**: `terminal/output` from shell-integration terminals no longer contains raw terminal data — OSC 633 shell-integration markers, title/hyperlink OSC sequences, CSI styling/cursor codes, zsh's inverse-video `%` partial-line marker, and prompt padding are stripped; line endings are normalized.
- **Typed filesystem errors**: `fs/read_text_file` on a missing file now returns ACP `Resource not found` instead of a generic `Internal error`; permission errors and missing-parent-directory writes get descriptive messages.

## [0.3.1] - 2026-07-22

### Fixed
- **Local agent mode**: spawning the agent no longer fails with `spawn cmd.exe ENOENT` (Windows) in remote windows. The remote workspace path was being passed as the *local* child-process cwd; the agent is now spawned without a cwd when the workspace path does not exist locally, while the ACP session cwd still carries the remote path.

## [0.3.0] - 2026-07-22

### Added
- **Remote Development support ("local agent mode")**: the extension now declares `extensionKind: ["ui", "workspace"]`. When installed locally in a remote window (Remote-SSH, Dev Containers, attached Kubernetes containers, WSL — including chained setups like Remote-SSH → Attach to Running Kubernetes Container), the agent process is spawned on the local machine while all workspace effects land on the remote:
  - `fs/read_text_file` / `fs/write_text_file` are resolved against the remote workspace authority (`vscode-remote://`) via `vscode.workspace.fs`.
  - `terminal/*` requests run in real integrated terminals on the remote through the terminal shell integration API, with output capture and exit codes.
  - Session `cwd` is reported as the remote POSIX path (no more `fsPath` backslash mangling on Windows).

### Changed
- Minimum VS Code version is now 1.93 (terminal shell integration API).

## [0.2.0] - 2026-05-16

### Added
- **Session list in the Agents view**: each agent row is now expandable, revealing previous sessions for that agent. Clicking a session restores its history in the chat view.
  - Uses `session/list` when the agent supports it (full source of truth, with cursor pagination).
  - Falls back to a local, per-workspace session cache for agents that support `session/load` / `session/resume` but not `session/list` — captures `sessionId`, title (from `session_info_update`), first prompt, and timestamps.
  - Opening a session uses `session/load` (replays history into the chat) when supported, otherwise `session/resume`.
  - Right-click on a session: **Copy Session ID**. On a locally-cached session: **Forget Session**. On an agent: **Refresh Sessions**.
  - Agents that advertise none of `list` / `load` / `resume` show as a non-expandable leaf, matching prior behavior.
- **Session Config Options** (ACP): generic per-session selector(s) advertised by the agent (e.g. modes, models, thought levels). Pickers are rendered dynamically in the chat composer; the legacy Mode / Model pickers remain as a fallback for agents that haven't migrated yet.
- New command `ACP: Refresh Sessions` (also available via right-click on an agent).

### Changed
- Mode / Model picker dropdowns now show option descriptions in a floating hover tooltip on the side, instead of stacking them inline. Long names display in full, and the dropdown grows responsively with the panel width.
- Bumped `@agentclientprotocol/sdk` from `^0.14.1` to `^0.21.1`. Migrated `unstable_listSessions` / `unstable_resumeSession` to their stable equivalents.

### Fixed
- Agent / model picker labels no longer truncate at 140 px — names display fully and pickers wrap to a second row when the panel is narrow ([#36](https://github.com/formulahendry/vscode-acp/issues/36)).
- Slash-command autocomplete now appears reliably when the agent advertises commands. Notifications like `available_commands_update` that arrive during session creation are persisted on the session even before `activeSessionId` is set.
- Per-session state (config options, available commands, title) carries forward correctly when the active session is set after the notification arrives.

## [0.1.7] - 2026-05-10

### Changed
- **Claude Code**: Updated default package from `@zed-industries/claude-code-acp` to `@agentclientprotocol/claude-agent-acp` (the package was renamed upstream).

## [0.1.6] - 2026-04-20

### Added
- **Kiro CLI**: Added [Kiro CLI](https://kiro.dev/docs/cli/acp/) as a pre-configured agent (`kiro-cli acp`).

## [0.1.5] - 2026-04-19

### Added
- **Hermes Agent**: Added [Hermes Agent](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp) from Nous Research as a pre-configured agent (`hermes acp`).

## [0.1.4] - 2026-04-18

### Added
- GitHub Actions workflow to publish the extension to both Visual Studio Marketplace and Open VSX Registry

### Fixed
- Pass workspace `cwd` when spawning agent processes, with a fallback to the process working directory

## [0.1.3] - 2026-03-01

### Added
- **OpenClaw**: Added OpenClaw as a pre-configured agent (`npx openclaw acp`)

## [0.1.2] - 2026-02-12

### Added
- **Thinking display**: Show agent thought chunks in a collapsible block with streaming animation and elapsed time
- **Slash commands**: Autocomplete popup for agent-provided commands with keyboard navigation (Arrow/Tab/Enter/Escape)
- Dynamic input placeholder hint when slash commands are available

## [0.1.1] - 2026-02-10

### Added
- Login shell resolution on macOS/Linux to fix `spawn npx ENOENT` errors

### Fixed
- Fixed `autoApprovePermissions` setting: the `allowAll` option was not working due to a value mismatch
- Removed unimplemented `allowRead` option from `autoApprovePermissions` enum

## [0.1.0] - 2026-02-08

### Added
- Initial release of ACP Client for VS Code
- **8 pre-configured agents**: GitHub Copilot, Claude Code, Gemini CLI, Qwen Code, Auggie CLI, Qoder CLI, Codex CLI, OpenCode
- Interactive chat panel with webview UI
- Markdown rendering in assistant messages (via `marked`)
- Inline tool call display with collapsible sections per turn
- Mode and model picker dropdowns in the chat input toolbar
- Single-agent model — one agent active at a time with auto-disconnect
- New conversation confirmation dialog to prevent accidental history loss
- Session management with tree view (connect/disconnect inline icons)
- File system handler for agent file operations
- Terminal handler for agent command execution
- Permission management with configurable auto-approve policies
- ACP protocol traffic logging (enabled by default) with message classification (request/response/notification)
- Client log output channel for debugging
- ACP agent registry browser
- Custom ACP logo for activity bar and extension icon
- Chat state persistence with `retainContextWhenHidden`
- Keyboard shortcuts: `Ctrl+Shift+A` to open chat, `Escape` to cancel turn

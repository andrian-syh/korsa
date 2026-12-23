# Changelog

All notable changes to this project are documented in this file. Changes that affect only tests or maintenance scripts are left out.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

The first public release.

### Added

- Added a plain-text vault for rules, skills, custom agents, MCP servers, hooks, and memory.
- Added `AGENTS.md`, `.agents/skills/`, and `.mcp.json` output for any agent that reads them.
- Added native output for Claude Code, Antigravity, Codex, OpenCode, Cursor, and GitHub Copilot.
- Added merging into shared configuration files that keeps your own entries.
- Added size checks against the limits of each agent, and on-demand loading of Antigravity rules when the total is over the limit.
- Added checks for broken links, stale handoffs, oversized topics, and paths tied to one device.
- Added `korsa connect` with plugins for Claude Code, Antigravity, Codex, and OpenCode.
- Added memory for facts, decisions, handoffs, and logs, with search in the terminal and over MCP.
- Added tools and commands for agents to read, save, and delete rules, skills, agents, and invariants, only from the version they read.
- Added taking a wrong fact back, in the dashboard, with `korsa mem retract`, and for agents.
- Added a warning for facts typed by hand without an ID, which agents cannot see.
- Added an MCP server for protocol `2026-07-28` and the earlier versions from `2025-03-26` on.
- Added `korsa config` to list, check, and change every setting.
- Added sync as a choice: a new vault stays on this device until you turn on Google Drive, Git, or both.
- Added sharing of the vault by folder when both sync providers are on.
- Added Google Drive sync with merging of topics and logs, and a choice between versions for other conflicts.
- Added sign-in to Google Drive from a browser or from a machine without one.
- Added Git sync that commits, merges, and pushes the vault, and merges memory by itself.
- Added optional Git hooks that check commits.
- Added a Sync page to connect Google Drive and Git, test them, share the folders, and set a schedule.
- Added a local dashboard to review problems, edit files, search memory, and resolve conflicts.
- Added writing to the dashboard: facts, corrections, decisions, handoffs, and log entries.
- Added creating, renaming, deleting, and restoring files, in the dashboard and with `korsa file`.
- Added a history of the last 20 versions of each file, with a comparison and a way back.
- Added `korsa export` and `korsa import` for folders, ZIP, Markdown, and JSON, also in the dashboard.
- Added import of `CLAUDE.md`, `AGENTS.md`, and the rules, skills, and agents of other tools.
- Added a settings page for the project, device, agents, plugins, and size limits.
- Added light, dark, and system themes, five accent colors, three text sizes, and compact spacing to the dashboard.
- Added short transitions to the dashboard, without movement when your system asks for reduced motion.
- Added error messages beside the required fields of a form, and stronger lines and text when your system asks for more contrast.
- Added an optional start of the dashboard at login, off by default, in the dashboard and with `korsa ui autostart`.
- Added `korsa ui stop`, and a new sign-in link when `korsa ui` finds the dashboard already running.
- Added a setup guide on the first visit, and an offer to restart the dashboard after an update.
- Added an inspector panel for Antigravity.
- Added `--claude-native-memory`, which keeps a pointer to the vault in Claude Code auto memory.

### Security

- Blocked known credential formats when files are loaded, saved, compiled, or uploaded.
- Blocked symbolic links and paths that leave the vault or workspace.
- Refused to overwrite or delete files that korsa did not write.
- Kept agents from editing vault files directly, and from changing settings, hooks, and MCP servers.
- Marked recalled memory as reference data to lower the risk of prompt injection.
- Limited the dashboard to browsers that opened a link from `korsa ui`, which works once.
- Limited the dashboard to this device, with a token for every change and a strict Content Security Policy.
- Stored the Google sign-in outside the vault, readable only by your user on Linux and macOS.

[Unreleased]: https://github.com/andrian-syh/korsa/commits/main

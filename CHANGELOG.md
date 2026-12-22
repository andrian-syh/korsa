# Changelog

All notable changes to this project are documented in this file. Changes that affect only internal tests or maintenance tooling are left out.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Added zero-setup native Antigravity plugin generator (`korsa connect antigravity --plugin`) bundling `plugin.json`, `mcp_config.json` (`korsa_vault`), fast `SessionStart` and `PreToolUse` hooks, lean `rules/AGENTS.md`, `korsa-memory` skill, and `korsa-curator` subagent.
- Added native Claude Code plugin generator (`korsa connect claude-code --plugin`) bundling `.claude-plugin/{plugin.json,marketplace.json}`, `.mcp.json`, `scripts/` launchers (no top-level `bin/`), sync `SessionStart` and `PreToolUse` secret hooks, forked `korsa-audit` skill, and read-only `korsa-curator` agent.
- Added opt-in `--claude-native-memory` on `korsa sync` to maintain a non-destructive 3-line pointer inside Claude Auto Memory (`MEMORY.md`), plus `CLAUDE_CONFIG_DIR` support and full Claude skill/agent frontmatter pass-through.
- Added SEP-1865 MCP App inspector (`ui://korsa/inspector.html`) exposed via `korsa_inspector` (`aux_pane` and `global` entrypoints) and app-only hidden vault tools costing zero model tokens.
- Added Antigravity `globs` brace expansion and `**/` prefixing, subagent model/tool translation, reserved built-in agent name guards, global hooks and skills emission, and `2025-03-26` MCP protocol negotiation.

### Changed

- Changed `korsa sync` to refuse overwriting files Korsa did not generate, such as a hand-written `AGENTS.md` or `~/.claude/CLAUDE.md`, unless `--force` is passed.
- Changed commands to fail with a clear message when the vault folder has no `korsa.yaml` instead of writing into the wrong folder.
- Changed `korsa build` to reject the global scope, which wrote into the home folder instead of the output folder.
- Changed `.mcp.json` to omit MCP servers limited to harnesses that have their own MCP file, such as `harnesses: [codex]`.
- Changed `korsa.lock.json` to record the values Korsa merges into shared config files. Existing locks keep working.
- Changed MCP tool failures to return `isError` results that agents can read, and wrapped `structuredContent` hit text in Spotlighting.

### Fixed

- Fixed Drive sync overwriting the other device's version when a conflict was still unresolved, and creating duplicate files for first-sync conflicts.
- Fixed Drive sync deleting every file on one side after the other side was emptied, replaced, or signed in to another account.
- Fixed Drive sync losing edits made during a transfer, trashing local files when a stale duplicate was trashed, and uploading an old version when keeping the remote side.
- Fixed `korsa cloud sync --dry-run` creating a Drive folder, single network errors aborting a sync, and the sync lock being released while transfers still ran.
- Fixed hooks and MCP servers changed or removed in the vault staying active in `.claude/settings.json`, `.mcp.json`, and other merged configs.
- Fixed Codex `config.toml` comments being lost without a copy; the original is now saved as `config.toml.bak` first.
- Fixed memory writes from parallel processes overwriting each other, and facts being dropped on a short id collision.
- Fixed `korsa mem compact` deleting prose lines and letting superseded facts return after a merge.
- Fixed `korsa git install-hooks` replacing existing hooks, and the pre-commit hook checking the default vault instead of its own repository.
- Fixed Codex config merges lowering a larger `project_doc_max_bytes`, and added a warning for `always_on` rules that Codex, Cursor, and Copilot do not receive.
- Fixed `server/discover` and `2026-07-28` results missing required fields, and unknown `initialize` versions negotiating a version without `initialize`.
- Fixed the Web UI library staying unusable after opening a binary file, and failed conflict actions showing no message.
- Fixed Antigravity MCP config emitting invalid server-level `eager` instead of per-tool `tools.<name>.eager: true` and server-side `_meta["antigravity/alwaysLoad"]`.
- Fixed Antigravity budget checks to preserve rule bodies when demoting `always_on` rules to `model_decision` and to separate the 24 KB skill preload warning from the 46,080 B per-read cap.
- Fixed brace-glob comma splitting in loader (`normalizeStringList`), non-destructive `.claude/settings.json` and `.mcp.json` merges, `--global` private scope isolation, resolved `.claude/skills/` rendering, Claude `countLines`/skill-listing/expanded-glob budgets, and filtering Antigravity `korsa_app_*` tools when connected from Claude Code.
- Fixed Windows OAuth browser launch breaking on query-string `&` separators by using `rundll32.exe` instead of `cmd /c start`, plus realpath entrypoint checks in `src/cli.ts` for symlinked global installs.
- Fixed Google Drive sync excluding derived `projects/*/catalog.yaml` files (regenerating them post-sync), respecting `hybrid` tier ownership, blocking sync in `local`/`git` modes, persisting partial progress on mid-sync failure, acquiring the sync lock and cleaning up quarantined snapshots in `resolveDriveConflict`, and adding request timeouts, 401 forced refresh retry, single-flight token refresh deduplication, jittered `Retry-After` handling, and upload/download size caps.
- Fixed targeted and `--global` `applyPlannedWrites`/`checkDrift` pruning untouched harness files, preserved existing `vault.id` in `initVault` without `--force`, skipped redundant `.bak` overwrites in `connectHarnessMcp`, and enforced non-destructive merges on Antigravity and Cursor hooks/MCP configs.
- Fixed memory CRDT `mergeTopicMarkdown` to abort instead of dropping non-itemized prose or conflicting frontmatter scalars, strict `parseFrontmatter` on bare or trailing-whitespace `---`, actor/title/summary/recall-timestamp sanitization, and `$&` substitution corruption in `syncClaudeNativeMemoryPointer`.
- Fixed optional Git `installGitHooks` directory check and kept default `syncOptionalGit` commit messages within 50 characters while validating against secret patterns and commit hygiene rules.

### Security

- Enforced secret scanning on every file type and on UTF-16 text; files such as `.env` and `.ps1` were uploaded and compiled unscanned.
- Enforced that replaced config and token files keep private POSIX permissions.
- Enforced rejection of dangling symlinks, directories, and ASCII control characters across path confinement and atomic writes, plus private-scope isolation on Antigravity and Codex `--global` compiles and case-insensitive relative-path matching in plugin `PreToolUse` secret guards.
- Enforced missing `Host` rejection, SSE connection caps with heartbeats, binary/derived-file rejections, and strict request payload validation across the local Web UI and MCP Inspector tools, plus opening-tag escaping in Spotlighting wrappers and `timingSafeEqual` OAuth state checks.
- Validated `vault.id`, `globalReserveTokens`, and `tokenEstimator` bounds in `korsa.yaml`.

## [1.0.0] - 2026-12-18

Initial public release of Korsa, a plain-text AI agent context and memory compiler with Google Drive sync and Layer 0 plus Tier-1 harness adapters.

### Added

- Added Three-Plane storage architecture separating canonical plain-text Plane A, OS-native Plane B, and compiled Plane C outputs.
- Added Layer 0 AAIF adapter (`AGENTS.md`, `.agents/skills/`, `.mcp.json`) and Tier-1 adapters for Claude Code, Google Antigravity, OpenAI Codex, Cursor, and GitHub Copilot.
- Added cross-harness budget enforcement and vault linter covering token and byte caps, deterministic Antigravity auto-demotion, typed link checks (`LINK_UNRESOLVED`), and machine path checks (`DEVICE_PATH`).
- Added ACE append-only topic memory with compaction (`korsa mem compact`), immutable MADR decisions, single-writer working handoffs, episodic recall logs, pure-JS BM25 recall, and Spotlighting framing.
- Added Dual-Era stdio MCP server (`korsa mcp`) supporting stateless `2026-07-28` (`server/discover` and `_meta`) and legacy `2025-11-25`/`2025-06-18` (`initialize`), plus `korsa connect` and `korsa setup`.
- Added Google Drive sync v2 engine (`korsa cloud`) with loopback PKCE and headless `--device` OAuth, flat `vaultId` queries, 4x bounded concurrency, CRDT topic and recall merge, conflict quarantine, and recoverable soft-trash.
- Added local loopback-only Web UI (`korsa ui`) with zero-inline CSP, `Host`/`Origin`/CSRF guards, validated rollback saves, live SSE refresh, and side-by-side conflict resolver.
- Added optional Git and hybrid tier ownership commands (`korsa git status`, `install-hooks`, `check-commit`, `sync`).

### Security

- Enforced zero-symlink policy, 19-pattern secret scanning, fail-closed `<private>` redaction, and path confinement across all local, UI, and cloud operations.

[Unreleased]: https://github.com/andrian-syh/korsa/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/andrian-syh/korsa/releases/tag/v1.0.0

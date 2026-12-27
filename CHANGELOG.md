# Changelog

All notable changes to korsa are documented in this file. Changes that affect only tests or maintenance scripts are left out.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0.0, a beta can change the vault format, a command, or an MCP tool. Such a change is marked **Breaking** and comes with the steps to update.

## [Unreleased]

### Added

- Antigravity Inspector (`korsa_inspector`) gains `Changes` and `Links` tabs sharing `korsa_app_overview` so file changes and 1-hop memory connections are browsable without adding model-visible tool tokens.
- Memory live search highlights matched words using `CSS.highlights` (`::highlight(korsa-match)`) with a `<mark>` fallback when unsupported.
- Pressing `/` outside form controls focuses the active search or file filter input.
- Overview hero and empty states echo the stem-and-nodes mark using monochrome theme tokens.
- `korsa sync --gitignore` maintains a `# korsa:start` .. `# korsa:end` block in `<workspace>/.gitignore` with non-merged generated files while keeping surrounding user rules intact.
- `korsa check --workspace <dir>` warns (`CODE_REF_MISSING`) when a current memory entry cites a backticked path that exists neither in the workspace nor in the vault.
- `korsa mem normalize [--topic <slug>] [--shared]`, `POST /api/memory/normalize`, and the dashboard topic notice turn plain Markdown bullets (`-` or `*`) into stamped facts and drop exact duplicates while preserving earlier file history. Code blocks, nested bullets, and bullets of several lines stay as they are.
- Recall search matches common English inflected and derived word forms (`expiry` / `expires`, `implement` / `implementation`, `cache` / `cached`), where an exact word counts double, and records local per-vault recall statistics in Plane B shown by `korsa budget`.
- `korsa import` accepts chat/MCP memory exports (`memories.json`, `{ "memories": [...] }`, `@modelcontextprotocol/server-memory` entities JSON/JSONL) as mergeable topic files, along with `.windsurfrules`, `.clinerules`, `.windsurf/rules/`, `.agents/rules/`, `.opencode/rules/`, `.github/agents/`, and the `.toml` agents of Codex.
- Written 1.0 compatibility contract in [Reference](docs/reference.md#compatibility) covering Plane A vault files, format 1 exports, CLI commands, and model-visible MCP tools.
- `agentsMd.includeWorking` setting (`false` by default) to control whether active working handoffs are rendered inside `AGENTS.md`.
- Reproducible A/B recall benchmark script (`scripts/benchmark-recall.mjs`) comparing full memory dumps, uncapped recall, and the 0.4 relative cutoff.

### Changed

- **Breaking:** korsa now requires Node.js 22 or later (Node.js 20 reached end of life).
- `AGENTS.md` omits active working handoffs by default so handoff updates do not change `AGENTS.md` or bust prompt caches; MCP and plugin hooks still load active handoffs. Set `agentsMd.includeWorking` to `true` to keep them in `AGENTS.md`.
- Confirmation `<dialog>` uses `closedby="closerequest"` and resets `returnValue` after close without a redundant `role="alertdialog"`.

### Security

- When `agentsMd.includeWorking` is enabled, handoff summaries rendered inside `AGENTS.md` are wrapped in `<korsa_memory_data>` reference-data markers with embedded closing tags escaped.
- Global sync checks parent directories for symbolic links and rejects targets outside the home folder or configured agent roots (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_CONFIG_HOME`). Files that an earlier sync wrote to another folder are named and left alone.
- The Claude Code plugin guard now intercepts `MultiEdit` and `NotebookEdit`, including `notebook_path`.
- The Codex plugin guard now checks direct `file_path` and `path` arguments alongside patch headers.
- The Antigravity plugin guard now asks before `korsa_file_change` runs, including calls through `call_mcp_tool`.

### Fixed

- Parallel memory writes no longer fail on Windows with early Node.js 22 versions.
- `changeSetting` holds the vault lock while modifying `korsa.yaml`, preventing lost updates during concurrent writes.
- Google Drive sync lets you delete the sole tracked file instead of treating it as a lost vault, matching Git sync.
- Restoring a deleted file inside a skill folder also restores `SKILL.md` and its deletion batch, and restoring an older version of a deleted `SKILL.md` keeps the files deleted with it.
- Undoing a newly added multi-file skill on the Changes page removes the new sibling files created with it instead of rolling back.
- Antigravity rule auto-demotion checks `description:` only inside YAML frontmatter and re-checks the 24,000-byte file limit after adding a description.
- In the dashboard file editor, a failed **Keep mine** save keeps the **Use disk** and **Keep mine** actions visible.
- Deleting or renaming a skill in the dashboard also warns about, clears, or moves unsaved drafts of sibling files in that skill folder.
- Running the dashboard or building the Antigravity plugin directly from `src/` falls back to `assets/logo.svg` when `favicon.svg` has not been copied yet.
- MCP tools reject non-string `project` arguments even when only one project is open.

## [1.0.0-beta.10] - 2026-12-26

### Added

- The **Changes** page shows what agents, other devices, and other programs changed in the vault since you last looked, with the writer, the time, and the differences. A change of a rule, skill, or other file can be undone there. `korsa changes` lists the same in a terminal.
- **Connections** on the Memory page shows what an entry mentions, what mentions it, and what it replaced, as a small map and as a list. Select an entry to go on from there. The links come from references in the text, such as `auth#a1b2c3`, the ID of a decision, or a file path.
- Overview and `korsa budget` show how many tokens korsa adds to the start of a session of each agent, and what a memory search adds.
- A new device joins a vault with a copy of `korsa.yaml`, for Google Drive, Git, and both. [Add another device](https://github.com/andrian-syh/korsa/blob/main/INSTALL.md#add-another-device) lists the steps.
- `korsa git connect` and Git sync accept a repository that already holds this vault, or only files such as a README. Files that differ become conflicts. A repository of another vault is still refused.

### Changed

- A memory search for an agent leaves out weak hits, which match only a common word. The search on the Memory page still shows them.
- With several projects open to agents, only `korsa_recall` lists their names. Six tools did, which cost about 760 tokens in a session with 11 projects. The other tools take the same names as before.
- The memory guide asks agents to name related entries by their reference. Run `korsa connect <agent> --plugin` again to pass it on.
- When `korsa.yaml` gets a new sync provider, it goes to the earlier one a last time, even if that one is turned off now, so that the other devices find the new settings.
- The `pre-commit` hook lets the commits of a sync pass. Run `korsa git install-hooks` again to get it. Before, every Git sync failed after a change until `korsa sync` ran.
- A commit by a Git sync names the ID of the vault in a `Korsa-Vault` line.

### Fixed

- In the lists of the dashboard, a hovered row no longer runs into the current one, which now has a bar in the accent color.
- The Agent files page names each skill after its folder. Before, every skill was listed as `SKILL.md`.
- The Memory page marks decisions that a later one replaced, shows code in facts as code, and folds long lists after ten rows.
- The summary of a long handoff ends between two words, with an ellipsis.
- Moving a folder from Google Drive to Git, or turning Drive off while both were on, could put the older files of another device over newer ones and delete new files, on every device and without a conflict. Update all devices before you move a folder.
- Moving `core` to another provider, or adding or replacing one, no longer leaves the other devices on the old settings. They reported a clean sync and no longer got the changes.
- With Google Drive and Git both on, a second device can sync. Before, Git refused it.
- A device that lost every file that Git syncs gets them back. Before, the sync deleted them on the other devices.
- When such a restore stops halfway, also with Google Drive, the next sync goes on with it. Before, it deleted the missing rest on Drive.
- With Git sync, a script keeps its executable bit on macOS and Linux.
- With Git sync, a name that is a file on one device and a folder on another is explained. Before, it became a conflict that no choice could settle.
- Messages of Git sync name the cause: a commit that could not be signed, a folder that belongs to another user, and a sign-in that is missing, with a command that works.

## [1.0.0-beta.9] - 2026-12-25

### Added

- Memory search finds words in text without spaces, such as Japanese, Chinese, and Thai. It also finds the words inside a name of code, so `atomic write` finds `atomicWriteFileSync`, and it ignores accents of Latin letters.
- **Discard edits** in the file view of the Antigravity panel loads the saved text again.

### Changed

- **Breaking:** an MCP tool refuses an argument it does not know, and names the ones it takes. Before, it dropped the argument and reported success, so `supersedes` on `korsa_memory_add` left the old fact in force. To update, remove such arguments from your own prompts and scripts, and correct facts with `korsa_memory_patch`.
- `korsa git install-hooks` refuses a repository that sets `core.hooksPath`. Git never runs hooks in `.git/hooks` there, so the guard was reported as installed and did nothing.

### Security

- Text in the memory can no longer close the block that marks it as data for an agent, also when it nests one marker in another.

### Fixed

- A memory write that succeeded is no longer reported as failed when another file in the vault is broken. Agents repeated such a write and made a second decision. The answer now names the broken file.
- A line break in an active file of a handoff no longer hides its blockers.
- MCP servers for Cursor and VS Code get `${env:NAME}` in every field. Before, Cursor received `${NAME}`, and VS Code did in the address and the arguments, which neither of them replaces.
- `korsa connect claude-code` and `korsa sync --global` write to the `.claude.json` in the folder that `CLAUDE_CONFIG_DIR` names, where Claude Code reads it.
- A dry run of `korsa git sync` or `korsa cloud sync` says that nothing was changed, and no longer suggests to resolve a conflict that is not recorded.
- An import keeps accented letters in file names as plain letters, and files with names without Latin letters no longer take the place of each other.
- The dashboard keeps working with seven or more tabs open.
- Turning a sync provider or the start at login on or off keeps the keyboard focus.
- A form names the field when a title has no letter from a to z and no number, or holds only spaces.
- Long names no longer make a page of the dashboard scroll sideways on a small screen.
- Text that is not saved yet stays in the Antigravity panel while another file is open.

## [1.0.0-beta.8] - 2026-12-25

### Added

- The Files page shows the reports in the `research` folder of a project, or of the shared files, in a group of their own.

### Fixed

- The MCP server refuses a request for a protocol version it does not support, and names the versions it does. Before, it answered as if it supported the version.
- The MCP server refuses a request of MCP 2026-07-28 that leaves out the protocol version or the client capabilities, as the specification demands.
- A call to an unknown MCP tool returns the error code `-32602` of the specification instead of `-32601`.

## [1.0.0-beta.7] - 2026-12-24

### Fixed

- With Git sync, a new file of another device no longer shows as deleted here while it waits for a conflict to be settled.
- With Git sync, a new repository address no longer shows files as synced before the first sync with it.
- Files that a sync never sends, because Git ignores them or they are larger than 5 MB, are listed as such on the Sync and Files pages. Before, they showed as synced or as waiting for good.
- Opening the Sync or Files page no longer writes to the Git index, so it cannot stop another Git command.
- Screen readers hear when the state of a sync changes, and the keyboard focus stays on the list of files when the page updates.

## [1.0.0-beta.6] - 2026-12-24

### Added

- The Sync page shows whether a sync is running, also one that the schedule, another tab, or a terminal started, and which files wait for the next sync.
- The Files page marks each file that is not synced yet or has a conflict. An open file says which provider holds it.

### Changed

- The install guide and the Sync page create the Google client in Personal mode, where a sign-in does not end after 7 days.

### Fixed

- The Google sign-in on the Sync page asks for the client secret. Before, the field looked optional, and Google refused the sign-in without it.
- **Sync now** no longer starts a second sync or reports an error while another one runs.
- A scheduled sync that meets a running one no longer waits twice as long before the next try.

## [1.0.0-beta.5] - 2026-12-24

### Added

- The Memory page shows the memory of any project. Before, it showed only the default one. The choice does not change the project that agents and commands use.
- The list on the Files page shows the title of each file above its name, and the filter finds both. It takes several words in any order.
- `Ctrl+K`, or `Cmd+K` on a Mac, goes to the file filter from every page. Enter opens the first match.
- **New project** on the Memory page adds a project to the vault.
- The setup guide installs the plugins of your agents, so that they can use the memory.
- `korsa file list` shows the projects, folders, and files of the vault with their titles.
- `korsa <command> --help` explains one command.
- `korsa check` and the Overview page warn about a key in `korsa.yaml` that korsa does not know, such as a misspelled one.
- A new file, an export, and an import on the Files page name the project they are for.

### Changed

- **Breaking:** a command with `--project` refuses a project that the vault does not have. Before, a typo started a new project and saved facts there. To add a project, run `korsa init <vault> --project <name>`.
- A search finds the singular and the plural of an English word, single digits, and words of the topic summary. This holds for agents, the command line, and the dashboard.
- `korsa_get` and `korsa recall --refs` say for each entry that no longer holds what replaced it. Before, they left it out without a word.
- The Files page groups each project by rules, topics, decisions, and other folders. In a vault with several projects, a project starts closed.
- On the Settings page you check the projects that agents may use, and choose the default project from a list. Before, you typed the names.
- `korsa check` and `korsa doctor` say how to update files that differ. `korsa doctor` reports a broken `korsa.yaml` together with its other checks, and errors name the file to fix.
- The search on the Memory page finds a word by its start, so results appear while you type.

### Fixed

- A copy of a vault in another folder of the same device no longer replaces newer files on Google Drive or deletes new ones. Files that differ become conflicts. This starts to work after the first sync with this version.
- A project decision and a shared one no longer get the same number, and replacing one of two that already share it keeps the other.
- A process that needs more than 20 seconds for a change to the vault keeps its lock. Before, another process could write at the same time, and one of the two changes was lost.
- A skill deleted on one device no longer stops korsa on the other. Its empty folder is removed, and one that is left over is ignored.
- Google Drive sync takes paths of more than 115 bytes. An earlier beta does not see these files, so update korsa on every device.
- Git sync no longer fails when only line ends changed, or when a new file was staged and then deleted.
- `korsa import` creates the folder of `--vault`, so a backup can start a vault on another computer.
- After an update of the agent files that failed halfway, the next one no longer refuses the files that korsa had written.
- The korsa panel in Antigravity compares and updates the folder the agent works in. Before, it always used the vault, reported it as out of date, and wrote agent files into it. When korsa has written to neither folder, the panel says so.
- A fact for a topic whose status is not `active` is refused with the reason. Before, it was saved where no agent could find it.
- Topics, rules, skills, and agents open as fast as other files. Before, korsa read the whole vault for each one.
- A rename or delete no longer names files of other projects that link to a topic with the same name.
- The search on the Memory page shows all of its 20 results. Before, long results could push others out without a word.
- A file opened from another page is always visible in the list on the Files page, also when a filter was left there.
- A new vault no longer starts with a warning about a link in its own `memory-hygiene` skill.

## [1.0.0-beta.4] - 2026-12-23

### Added

- Agents can choose the project for each memory call. Name the projects they may use with `korsa connect <agent> --projects a,b`, or as `agentProjects` on the Settings page.
- `korsa_memory_add` accepts `aliases`, the other words a search finds a topic by.

### Changed

- **Breaking:** the tools of an agent refuse files and memory of projects that are not open to it. Before, `korsa_file_read` could read every project. To update, add the projects it needs with `korsa config set agentProjects a,b`.
- A new vault declares its memory server in `projects/<project>/mcp.yaml`. In `shared/mcp.yaml` it sent the memory of every project to the first one. In an existing vault with several projects, move the `korsa` entry to each project with its own name.

### Fixed

- `korsa mem add` with `--tags` or `--aliases` adds them to a topic that already exists. Before, they were ignored.

## [1.0.0-beta.3] - 2026-12-23

### Changed

- A tool call from an agent with a missing or wrong argument is refused with the reason. Before, korsa left that part out and reported success.
- `korsa mem decide` and the matching tool refuse to replace a decision that does not exist.
- A flag that takes a value can be given only once. Before, the last one won without a word.
- `korsa setup --vault` refuses a folder without a vault, `korsa connect` and `korsa mcp` refuse an invalid project name, and `korsa connect --plugin` refuses to run from the temporary folder of `npx`.

### Fixed

#### Sync

- Git sync no longer deletes a file on every device after it was renamed only in upper or lower case.
- Git sync started from a Git hook or alias of another repository no longer commits the vault into that repository.
- After a change of Google account or of the Drive space, the whole vault is uploaded to the new place.
- A file that two devices created at the same time no longer returns after it was deleted.
- Deleting a file no longer discards a version that another device uploaded to Drive at the same moment.
- A fact that was edited by hand on one device becomes a conflict instead of two facts with one ID.
- One file over 5 MB no longer stops Drive sync for the rest of the vault. korsa names it after the others are synced.
- Files such as `desktop.ini` and leftovers of an interrupted write are no longer synced.

#### Vault, memory, and agents

- Imported rules of Cursor, Claude Code, and Copilot keep globs that are written without quotes. A rule that cannot be read is refused instead of imported without its settings.
- Two agents that create the same file at the same time no longer overwrite each other.
- A skill with a `.DS_Store` or `Thumbs.db` in its folder can be deleted and renamed, and such files no longer reach the agents.
- Search finds words in scripts with combining marks, such as Hindi and Thai, and accented letters typed in another form.
- Search results no longer cut an emoji in half, which could make an agent refuse the whole answer.
- A handoff with a heading in its objective or a step of several lines is complete when you edit it.
- `korsa init --force` keeps the replaced files in the history.
- `korsa sync --global` removes the files of an agent that you removed from `targets`.
- MCP servers for Copilot get environment variables in the form VS Code reads, `${env:NAME}`.
- A device name that is cut to 48 characters no longer ends in a hyphen that every command refuses.
- The inspector in Antigravity keeps unsaved text when you sync or change tabs, and shows why a search failed.
- `korsa file read` ends quietly when the reader closes the pipe, as in `| head`.

### Security

- An agent can no longer accept the remote version of settings, hooks, or MCP servers through the inspector.
- On macOS, an agent can no longer reach hooks or MCP servers through a file name with look-alike letters.
- The guard of the Codex and OpenCode plugins sees patch headers that start with spaces.
- A Google refresh token at the start of a line in an unpublished commit stops the push.
- A `<private>` block inside another one no longer ends the outer one early.
- Markers of recalled memory are escaped in every spelling.

## [1.0.0-beta.2] - 2026-12-23

### Changed

- The inspector panel in Antigravity no longer saves memory, `korsa.yaml`, hooks, or MCP servers. Change those in the dashboard or an editor.

### Fixed

- Facts are no longer lost when several agents write while `korsa mem compact`, a save, an import, or a sync rewrites the same file. In beta 1, avoid `korsa mem compact` while an agent is working.
- Undoing a save that breaks the vault no longer removes what someone else wrote in the meantime.
- A sync keeps an MCP server or hook group that you already had under the same name as one in the vault, and warns about it.
- Renaming a file only in upper or lower case no longer deletes its copies for agents on Windows and macOS.
- Running `korsa connect` again no longer replaces the backup that still has your comments.
- Files kept with `--no-prune` are removed again by a later sync.
- Google Drive sync no longer overwrites a version that another device uploaded at the same moment, that was edited in Drive itself, or that arrived while the folder belonged to Git.
- A conflict in Google Drive is no longer forgotten when korsa stops while saving it.
- Two devices that create the same topic at the same time keep the facts of both.
- A Git sync that runs out of time now ends instead of waiting for good.
- Two syncs of one vault can no longer start in the same instant.

### Security

- Agents can no longer reach settings, hooks, MCP servers, or memory files through the tools of the inspector, or through another Windows name of the file, such as a short name.
- A crafted text can no longer stall the secret scan.

## [1.0.0-beta.1] - 2026-12-23

The first public release. [Beta status](README.md#beta-status) lists what has not been tested yet.

### Added

#### Vault and agent files

- A plain-text vault for rules, skills, custom agents, MCP servers, hooks, and memory, shared by any number of projects.
- Native output for Claude Code, Antigravity, Codex, OpenCode, Cursor, and GitHub Copilot, and `AGENTS.md`, `.agents/skills/`, and `.mcp.json` for any other agent that reads them.
- Merging into shared configuration files that keeps your own entries.
- Size checks against the limits of each agent. Antigravity rules move to on-demand loading when the always-on total is over the limit.
- Checks for broken links, stale handoffs, oversized topics, facts without an ID, and paths tied to one device.
- `korsa config` to list, check, and change every setting.

#### Memory and agents

- Facts, corrections, decisions, handoffs, and logs, with search in the terminal and over MCP.
- `korsa mem retract` to take a wrong fact back without a new one, also for agents and in the dashboard.
- An MCP server for protocol `2026-07-28` and the earlier versions from `2025-03-26` on.
- Tools and commands to read, save, and delete rules, skills, agents, and invariants. A save is refused when the file changed since it was read.
- `korsa connect` with plugins for Claude Code, Antigravity, Codex, and OpenCode, and an inspector panel for Antigravity.
- `--claude-native-memory`, which keeps a pointer to the vault in Claude Code auto memory.

#### Sync, import, and export

- Sync through Google Drive, Git, or both, with the vault folders shared between them. A new vault stays on one device until you turn sync on.
- Line-by-line merging of topics and logs, and a choice between both versions for every other conflict.
- Google sign-in from a browser, or from a machine without one.
- Optional Git hooks that check the vault and the commit message.
- `korsa export` and `korsa import` for folders, ZIP, Markdown, and JSON. An import also reads `CLAUDE.md`, `AGENTS.md`, and the rules, skills, and agents of other tools.

#### Dashboard

- A local dashboard to review problems, edit files, write and search memory, preview agent files, and change settings.
- Creating, renaming, deleting, and restoring files, also with `korsa file`, and a history of the last 20 versions of each file.
- A Sync page to connect Google Drive and Git, test them, share the folders, set a schedule, and resolve conflicts.
- Light, dark, and system themes, five accent colors, three text sizes, and compact spacing. Reduced motion and increased contrast follow your system.
- A setup guide on the first visit, and an offer to restart the dashboard after an update.
- An optional start at login with `korsa ui autostart`, off by default, and `korsa ui stop`.

### Security

- Known credential formats are blocked when a file is loaded, saved, compiled, or uploaded.
- Symbolic links, and paths that leave the vault or workspace, are refused.
- Files that korsa did not write are never overwritten or deleted without `--force`.
- Agents cannot change settings, hooks, or MCP servers through korsa, and the plugins block direct edits of vault files.
- Recalled memory is marked as reference data to lower the risk of prompt injection.
- The dashboard answers only on this device, to browsers that opened a one-time link, with a token for every change and a strict Content Security Policy.
- The Google sign-in is stored outside the vault, readable only by your user on Linux and macOS.

[1.0.0-beta.10]: https://github.com/andrian-syh/korsa/compare/v1.0.0-beta.9...v1.0.0-beta.10
[1.0.0-beta.9]: https://github.com/andrian-syh/korsa/compare/v1.0.0-beta.8...v1.0.0-beta.9
[1.0.0-beta.8]: https://github.com/andrian-syh/korsa/compare/v1.0.0-beta.7...v1.0.0-beta.8
[1.0.0-beta.7]: https://github.com/andrian-syh/korsa/compare/v1.0.0-beta.6...v1.0.0-beta.7
[1.0.0-beta.6]: https://github.com/andrian-syh/korsa/compare/v1.0.0-beta.5...v1.0.0-beta.6
[1.0.0-beta.5]: https://github.com/andrian-syh/korsa/compare/v1.0.0-beta.4...v1.0.0-beta.5
[1.0.0-beta.4]: https://github.com/andrian-syh/korsa/compare/v1.0.0-beta.3...v1.0.0-beta.4
[1.0.0-beta.3]: https://github.com/andrian-syh/korsa/compare/v1.0.0-beta.2...v1.0.0-beta.3
[1.0.0-beta.2]: https://github.com/andrian-syh/korsa/compare/v1.0.0-beta.1...v1.0.0-beta.2
[1.0.0-beta.1]: https://github.com/andrian-syh/korsa/releases/tag/v1.0.0-beta.1

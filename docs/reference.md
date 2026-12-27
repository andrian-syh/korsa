# Reference

Commands, vault files, and settings. For setup steps, see [How to install](../INSTALL.md).

## Options every command accepts

| Option | Meaning |
| :--- | :--- |
| `--vault <dir>` | The vault. Default: the one saved by `korsa setup`, then the current folder |
| `--project <slug>`, `-p` | The project inside the vault. Default: `defaultProject` in `korsa.yaml`. The project must exist; `korsa init <vault> --project <name>` adds one |
| `--home <dir>` | Another home folder for device settings |
| `--json` | Print the result as JSON. Not available for `mcp` and `ui` |
| `--help`, `-h` and `--version`, `-v` | Print the commands, or the version. After a command, `--help` explains that command |

Commands exit `0` on success and `1` on an error or a failed check.

## Set up

| Command | What it does |
| :--- | :--- |
| `korsa init [dir]` | Creates a vault. `--sync gdrive,git` to turn on sync, `--project`, `--name`, `--targets a,b`, `--force` to rewrite the starter files, never `korsa.yaml` |
| `korsa setup` | Saves the device name, author, and default vault. `--device-id`, `--by`, `--sync gdrive,git\|none`, `--connect a,b`, `--yes` to skip the questions |
| `korsa connect <agent>` | Adds the MCP server to an agent: `claude-code`, `antigravity`, `codex`, or `opencode`. `--plugin` installs the plugin, `--out <dir>` changes its folder. `--project` is the project the agent uses by default, and `--projects a,b` saves in `agentProjects` which others it may use |
| `korsa config list` | Shows every setting, its value, and what it does |
| `korsa config get <key>` | Prints one value |
| `korsa config set <key> <value>` | Changes one. Lists use commas; switches take `on` or `off` |
| `korsa config unset <key>` | Restores the default |

## Compile

| Command | What it does |
| :--- | :--- |
| `korsa sync` | Writes the agent files and removes outdated ones |
| `korsa build` | Writes them to `.korsa-build`, or to `--out <dir>`, for inspection |
| `korsa check` | Compares the files on disk with the vault, warns about a key in `korsa.yaml` that korsa does not know, and when `--workspace` points to another folder warns about files that current memory names in backticks and that exist neither there nor in the vault. Exits `1` on a difference or an error |
| `korsa budget` | Prints the measured sizes and the limits, estimates the tokens that korsa adds to the start of a session of each agent, and shows the searches on this device and those that found nothing |
| `korsa doctor` | Checks the configuration and prints the storage folders |

These options apply to all five unless noted:

| Option | Meaning |
| :--- | :--- |
| `--workspace <dir>` | The repository to write into or compare with. Default: the vault |
| `--target <agent>`, `-t`, `--targets a,b` | Limit the run to some agents |
| `--global`, `--scope global` | Use the home folder instead of a repository. Not for `build` |
| `--strict` | Treat warnings as errors |
| `--dry-run` | `sync` only: list the count and problems, write nothing |
| `--force`, `-f` | `sync` and `build`: replace files korsa did not write |
| `--no-prune` | `sync` and `build`: keep outdated files |
| `--claude-native-memory` | `sync` only: add a pointer to the vault in Claude Code auto memory |
| `--gitignore` | `sync` only (project scope): update the `# korsa:start` .. `# korsa:end` block in `.gitignore` with non-merged generated files |

## Memory

| Command | What it does |
| :--- | :--- |
| `korsa mem add --topic <slug> "<fact>"` | Adds one fact. `--tags a,b`, `--shared` for all projects, `--supersedes <id>`. `--aliases a,b` for other words to find the topic by. For a new topic: `--title`, `--summary` |
| `korsa mem patch --topic <slug> --supersedes <id> "<fact>"` | Adds a correction and marks the old entry as superseded |
| `korsa mem retract --topic <slug> --supersedes <id> "<reason>"` | Takes a wrong fact back without a new one |
| `korsa mem compact --topic <slug>` | Removes superseded entries |
| `korsa mem normalize [--topic <slug>]` | Turns plain `-` or `*` bullets in active topics into facts with ids, dropping exact duplicates. Code blocks, comments, private text of several lines, nested bullets, and bullets of several lines stay as they are. `--shared` for shared topics |
| `korsa mem decide <slug> --context "..." --decision "..."` | Records a numbered decision. `--title`, `--summary`, `--options`, `--consequences`, `--supersedes`, `--tags`, `--shared` |
| `korsa mem handoff "<objective>"` | Replaces the handoff of this device. `--next a,b`, `--files a,b`, `--blockers a,b`, `--branch`, `--status active\|paused\|completed` |
| `korsa mem log "<text>"` | Adds a log entry. `--kind fact\|gotcha\|decision\|todo`, `--tags`, `--branch` |
| `korsa recall "<query>"` | Searches memory, and leaves out weak hits: those below 40 percent of the best score, or less for a query of more than three words. `--limit` (5), `--max-tokens` (2000), `--branch`, `--compact` |
| `korsa recall --refs a,b` | Prints exact entries, such as `auth#a1b2c3` |
| `korsa mcp` | Runs the MCP server on stdio. Agents start it themselves |

The `mem` commands and `mcp` sign what they write with `--harness`, `--device-id`, and, for `mem`, `--by`. Without `--harness`, `mcp` signs with the name the agent gave when it connected.

## Files

Each command works on one device and takes a path inside the vault, such as `shared/rules/style.md`.

| Command | What it does |
| :--- | :--- |
| `korsa file list [folder]` | Shows the folders and files of the vault, or of one folder, with their titles. `korsa file list projects` shows the projects |
| `korsa file read <path>` | Prints a file. `--json` adds the `sha256` that `--base` takes |
| `korsa file write <path>` | Saves the text from stdin or `--from <file>`. `--base <sha256>` is required to replace a file, and the save is refused when the file changed since |
| `korsa file new <rule\|skill\|agent> <name> --description "..."` | Creates the file in the current project. `--shared` for every project |
| `korsa file rename <path> <new-name>` | Renames a rule, skill, agent, or topic, and lists the files that still link to the old name |
| `korsa file delete <path>` | Deletes a file. A `SKILL.md` takes its whole folder with it. `--base <sha256>` refuses when the file changed since |
| `korsa file history [path]` | Lists the earlier versions of a file, or without a path the deleted files |
| `korsa file restore <path> [version]` | Brings back a deleted file or an earlier version. Default: the newest |

While korsa writes to a vault it keeps a file named `.korsa.lock` there for a moment. A crash can leave one behind, and korsa removes it by itself.

korsa keeps the last 20 versions of each file that the dashboard, `korsa file`, an agent through `korsa_file_change`, an import, a new handoff, `korsa mem compact`, or `korsa mem normalize` replaces. They stay on this device. A change made in another editor is not recorded, and neither is one from `korsa config`. A sync keeps the local version it replaces or removes.

## Changes

| Command | What it does |
| :--- | :--- |
| `korsa changes` | Lists the files, facts, and log entries that changed since you last looked, with the writer and the time |
| `korsa changes --seen` | Lists them and marks them as seen |

The first call takes the vault as it is for seen. The command and the Changes page of the dashboard share one record for each vault on this device. A file that something other than korsa wrote, such as an editor, is listed without a writer. Undo is on the Changes page: it puts back the version you last saw. Memory has no undo, because a fact is corrected or taken back with a new entry.

## Import and export

| Command | What it does |
| :--- | :--- |
| `korsa export <target>` | Writes a copy of the vault to a new folder, or to a file that ends in `.zip`, `.md`, or `.json` |
| `korsa import <source> ...` | Imports files, folders, ZIP files, and exports |

| Option | Meaning |
| :--- | :--- |
| `--scope vault\|project\|memory` | `export`: everything (default), one project, or its memory with the shared memory |
| `--files a,b` | `export`: only these vault files. A `SKILL.md` brings its folder |
| `--force` | `export`: replace an existing file |
| `--dry-run` | `import`: show what would happen and write nothing |
| `--replace` | `import`: replace vault files that differ. Their earlier version stays in the history |

`korsa import` exits `1` while a conflict or a rejected file is left. [Vault and export format](format.md) describes what it accepts. To copy a vault to another computer once, export a ZIP and import it into an empty folder with `--vault <dir>`. To keep both the same, [add the other device](../INSTALL.md#add-another-device) to the sync.

## Sync between devices

These commands exchange the vault. `korsa sync`, which writes the agent files, is under [Compile](#compile).

| Command | What it does |
| :--- | :--- |
| `korsa cloud sync` | Syncs with every provider that is on. `--dry-run` changes nothing. Exits `1` when a provider failed or a conflict is waiting |
| `korsa cloud login` | Signs in to Google. `--client-id`, `--client-secret`, `--device` for a machine without a browser |
| `korsa cloud status` | Shows the Google sign-in, the last Drive sync, and the number of conflicts |
| `korsa cloud conflicts` | Lists the conflicts of every provider |
| `korsa cloud resolve <path> --keep local\|remote` | Resolves one |
| `korsa cloud logout` | Revokes and deletes the Google sign-in |
| `korsa git connect <address>` | Makes the vault a Git repository when it is none, and points it at a remote one that is empty or holds this vault |
| `korsa git status` | Shows which folders belong to Git and which to Google Drive |
| `korsa git sync` | Syncs with Git only: commit, fetch, merge, and push. `--summary "<message>"`, `--dry-run` |
| `korsa git install-hooks` | Installs the `pre-commit` and `commit-msg` hooks |
| `korsa git check-commit <file>` | Checks a commit message |

## Dashboard

| Command | What it does |
| :--- | :--- |
| `korsa ui` | Serves the dashboard on `127.0.0.1` until you press Ctrl+C. `--port 4377`, `--workspace <dir>`, `--no-open` |
| `korsa ui stop` | Ends the dashboard on this port, also one in the background |
| `korsa ui autostart on` | Starts the dashboard at every login, from the next one on. Takes the options of `korsa ui` |
| `korsa ui autostart off` | Undoes that. A running dashboard keeps running |
| `korsa ui autostart status` | Shows whether it is on. Exits `1` when Node.js, korsa, or the vault has moved |

`korsa ui` prints a link that gives one browser access. The link works once, for 10 minutes. On Windows it also opens the link. The browser stays signed in for 400 days after the last visit, so you can bookmark `http://127.0.0.1:4377`. To let in another browser, run `korsa ui` again: it finds the running dashboard and prints a new link.

The start at login is off until you turn it on. It uses Task Scheduler on Windows, a launch agent on macOS, and a systemd user service on Linux, and needs no administrator rights. One vault starts for each user. korsa refuses to turn it on from the temporary folder of `npx`.

After an update, the Overview page offers to restart a dashboard that still runs the earlier version.

## Vault files

| Path | Holds |
| :--- | :--- |
| `korsa.yaml` | Settings |
| `core/profile.md`, `core/invariants.md` | Text for every project |
| `projects/<project>/invariants.md` | Text that every agent always reads in this project |
| `projects/<project>/rules/*.md`, `shared/rules/*.md` | Rules |
| `projects/<project>/agents/*.md`, `shared/agents/*.md` | Custom agents |
| `projects/<project>/topics/*.md`, `shared/topics/*.md` | Facts, one per line |
| `projects/<project>/decisions/*.md`, `shared/decisions/*.md` | Decisions |
| `projects/<project>/research/*.md`, `shared/research/*.md` | Research reports. Search finds them only through a fact that names the file |
| `projects/<project>/working/<device>.md` | The handoff of one device |
| `projects/<project>/recall/*.jsonl` | Logs |
| `projects/<project>/catalog.yaml` | Generated index. Do not edit |
| `projects/<project>/mcp.yaml`, `shared/mcp.yaml` | MCP servers |
| `projects/<project>/hooks.yaml`, `shared/hooks.yaml` | Hooks, one section for each agent |
| `skills/<name>/SKILL.md` | Skills, with their extra files beside them |

File and folder names use lowercase letters, digits, and hyphens. A line `{{include: path}}` inserts another vault file.

### References

A reference in the text of a fact, decision, handoff, rule, skill, or report connects it to another entry on the Connections page of the dashboard:

| Reference | Leads to |
| :--- | :--- |
| `auth#a1b2c3` | A fact |
| `0007-storage` | A decision |
| ``skill `start-task` ``, also with rule, agent, or topic | That item |
| `projects/app/research/db.md`, in backticks | A vault file |
| `src/auth.ts`, in backticks and in memory | Every entry that names the same code |

### Rule fields

| Field | Meaning |
| :--- | :--- |
| `description` | What the rule covers. Required for `model_decision` |
| `trigger` | `glob` (default): when a matching file is open. `model_decision`: when the agent decides it applies. `always_on`: in every session. `manual`: when you ask for it |
| `globs` | File patterns. Required for `glob` |
| `priority` | `0` to `3`. Rules above `0` can load on demand when Antigravity is over its limit |
| `subdir` | Folder of the repository the rule belongs to |
| `harnesses` | Agents that receive the rule. Default: all |

## Settings

`korsa config list` prints every setting with its current value. `korsa config set` checks the value and keeps the comments in the file. You can also edit `korsa.yaml` yourself.

These live in `korsa.yaml` and travel with the vault:

| Setting | Meaning |
| :--- | :--- |
| `vault.name` | Name shown in the dashboard and in Google Drive |
| `defaultProject` | The project used without `--project` |
| `targets` | Agents to write files for: `claude-code`, `antigravity`, `codex`, `opencode`, `cursor`, `copilot` |
| `globalReserveTokens` | Antigravity tokens set aside for your global rules. Default: 4000 |
| `agentsMd.includeWorking` | Include active working handoffs in `AGENTS.md`. Default: `false` (keep off for stable prompt caching) |
| `storage.providers.gdrive.enabled`, `storage.providers.git.enabled` | Sync providers. Both start off. One that is not ready pauses its folders |
| `storage.providers.git.remote`, `storage.providers.git.branch` | Where Git syncs. Default: `origin` and `main` |
| `storage.providers.gdrive.space` | `drive` for a visible folder, `appDataFolder` for hidden app storage |
| `storage.folders.<folder>` | Owner of `core`, `projects`, `shared`, or `skills` when both providers are on. Default: `gdrive` for the first two, `git` for the others |
| `budgets.*`, `lint.*` | Your own size limits and warning levels |

`vault.id` identifies the vault in Google Drive and in the commits of a Git sync. Do not change it after the first sync.

The sync mode follows from the providers: none keeps the vault on this device, one syncs every folder, and two share the vault by folder. No file has two owners, and `korsa.yaml` belongs to the owner of `core`. When that owner changes, the earlier one gets `korsa.yaml` a last time, even if it is turned off, so that the other devices learn about it. Memory is saved locally in every mode and has no switch.

These live outside the vault and apply to this device only: `deviceId`, `author`, `defaultVaultDir`, `agentProjects` (more projects that agents may use, separated by commas), `autoSyncMinutes` (how often a running dashboard syncs, `0` for never), and the look of the dashboard: `ui.theme`, `ui.accent`, `ui.textSize`, and `ui.density`. `ui.guide` shows the setup guide on the Overview page; `korsa config unset ui.guide` brings it back.

## Size limits

| Measured | Limit |
| :--- | :--- |
| `AGENTS.md` | 180 lines and 6,144 bytes. Aim for 80 lines |
| Codex `AGENTS.md` chain | 32,768 bytes, with a warning from 28,672 |
| Codex skill list | 8,000 characters |
| Antigravity rule file | 24,000 bytes |
| Antigravity always-on context | 18,000 tokens, which is 90 percent of 20,000 |
| Claude Code agent descriptions | 13,500 tokens, which is 90 percent of 15,000 |

Token counts are estimates.

## Environment variables

| Variable | Meaning |
| :--- | :--- |
| `KORSA_DEVICE` | Device name for this session |
| `KORSA_GDRIVE_CLIENT_ID`, `KORSA_GDRIVE_CLIENT_SECRET` | OAuth client for Google Drive |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | Followed when set, like the agents do. After a change, `korsa sync --global` leaves the files in the earlier folder alone and names them |
| `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` | Move the device folders of korsa. Ignored with `--home` |

## Compatibility

From `1.0.0` onward, korsa follows Semantic Versioning across these public contracts. Breaking any item in the first list requires a new major version (`2.0.0`).

### Stable in 1.x

- **Plane A vault layout**: `korsa.yaml` (`version: 1`), `core/`, `projects/`, `shared/`, `skills/`, topic entry lines (`[id:][ts:][by:]`), numbered decisions, working handoffs, and recall `.jsonl` logs.
- **Export and import format 1**: The folder, `.zip`, `.json`, and `.md` export layouts described in [Vault and export format](format.md).
- **CLI surface**: Top-level commands, documented options, exit codes (`0` on success, `1` on error or failed check), and top-level keys of `--json` outputs.
- **Model-visible MCP tools**: `korsa_recall`, `korsa_get`, `korsa_memory_add`, `korsa_memory_patch`, `korsa_decision_add`, `korsa_handoff_set`, `korsa_file_read`, `korsa_file_change`, and `korsa_inspector`, their required arguments, and JSON-RPC framing for MCP `2026-07-28` and `2025-11-25`.

### May change in minor or patch releases

- **Plane B device files**: Local caches, sync state, lock files, history storage layout, and conflict queues.
- **Plane C generated files**: Output paths and formats under workspaces and agent folders, which track upstream agent tools, and `korsa.lock.json` internals.
- **Dashboard and inspector internals**: Local HTTP routes, HTML and CSS structure, and `korsa_app_*` tools for the Antigravity panel.
- **Human-readable text and estimates**: Non-JSON terminal wording, lint remarks, and estimated token counts.

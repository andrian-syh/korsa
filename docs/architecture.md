# Architecture

korsa turns one plain-text vault into the files that each AI coding agent reads. It runs on Node.js 20 or later with two runtime dependencies.

## Three planes

Data is kept in three places with different owners. The code uses these names.

| Plane | Holds | Owner |
| :--- | :--- | :--- |
| A | The vault: rules, skills, agents, and memory | The user edits it, and it syncs between devices |
| B | Sign-in, caches, sync state, conflicts | One device, in the folders of its operating system |
| C | The generated agent files | korsa writes them, and a sync can rebuild them |

A sync key or cache never enters Plane A, and a generated file is never read back as a source.

## Layers

| Layer | Responsibility | Location |
| :--- | :--- | :--- |
| Core | Loading, validation, limits, memory, search, and file writes | `src/core/` |
| Adapters | One module for each agent, from vault content to planned files | `src/adapters/` |
| Plugins | One module for each agent that has an installable plugin | `src/plugins/` |
| Sync | Google Drive and Git behind one contract | `src/sync/` |
| MCP server | Tools and the inspector panel | `src/mcp/`, `src/ui/mcp-app.ts` |
| Dashboard | Local HTTP server and browser client | `src/ui/` |
| Command line | Argument parsing and one module for each command group | `src/cli.ts`, `src/cli/` |

The core never imports an adapter, a plugin, or a user interface.

## How a sync runs

`runCompilePipeline` in `src/cli/pipeline.ts` is the only path from the vault to agent files. The command line, the dashboard, and the MCP server all use it.

1. **Load.** Read the vault, reject unsafe paths, and scan for secrets.
2. **Plan.** Each adapter returns the files it wants. Nothing is written yet.
3. **Merge.** Combine planned values with files the user also edits, such as `.claude/settings.json`.
4. **Limit.** Measure the result. Antigravity rules above priority `0` can move from always-on to on-demand.
5. **Check.** Look for broken links, stale handoffs, and paths tied to one device.
6. **Write.** Replace each file atomically and record it in `korsa.lock.json`.

An error in steps 1 to 5 stops the run before step 6.

## Ownership of files

`korsa.lock.json` records the project, the hash of each file korsa wrote, and each value it added to a shared file. That record answers three questions:

- **May korsa overwrite this file?** Only if the record lists it, or the user passes `--force`. A run that fails halfway still records what it wrote.
- **May korsa delete it?** Only if it still has the recorded hash.
- **Which entries in a shared file belong to korsa?** Those listed in the record. Everything else is the user's.

## Settings

`src/core/settings.ts` lists every setting with its type, default, and scope. Validation of `korsa.yaml` and `korsa config` both read that table, so a new setting is one new row. `settings-store.ts` changes a value in place and keeps the comments of the user.

`src/core/sync-plan.ts` derives the sync mode and the owner of each folder from the providers that are on. Local storage is not a provider, so nothing can turn memory off.

## Changes to vault files

`changeVaultFiles` in `src/core/vault-doc.ts` is the one way a change to a rule, skill, or other file reaches the vault, from the dashboard, `korsa file`, or an agent. It applies every file of a change or none, scans for secrets, and undoes the change when the vault stops compiling. When the vault was already broken elsewhere, the change stays, so two broken files can be repaired one at a time.

Before it writes, `src/core/history.ts` keeps the bytes that are about to be replaced. A deleted file is one with history that the vault no longer has, so there is no separate trash. `src/core/vault-files.ts` builds create, write, rename, delete, and restore on these two.

`writeVaultFile` refuses to replace a file without the hash the writer read, so two writers never overwrite each other. `assertAgentMayChange` adds what holds only for agents: memory goes through the append-only functions in `memory.ts`, and settings, hooks, and MCP servers belong to the person. `vaultWriteReason` in `src/plugins/hook-core.ts` blocks the edit tools of an agent from going around this path.

Several agents, the dashboard, and a sync can write to one vault at the same moment. `withVaultLock` in `src/core/vault-lock.ts` lets one process at a time read a file and write it back, through a short-lived `.korsa.lock` in the vault. The lock names its process, so a slow writer keeps it and a crashed one loses it. It is never held while the vault compiles or a network answers. When a save has to be undone, only files that nobody changed since then go back.

`src/core/memory-guide.ts` is the one text that tells agents how to do all this. The starter skill and every plugin carry it.

## Import and export

`src/core/export.ts` collects vault files and packs them, and `src/core/import.ts` reads them back. `planImport` gives every file one result and writes nothing. `applyImport` builds the same plan again from the current vault and hands it to `changeVaultFiles`. Topics and logs merge through `mergeMemoryFile` in `memory.ts`, which Drive sync also uses. `src/core/zip.ts` reads and writes ZIP on `node:zlib`. [Vault and export format](format.md) owns the rules.

## Memory

A topic is a Markdown file with one fact per line. Each line has an ID, a time, and an author. A correction is a new line that names the old one, and so is a fact taken back, so two devices can add lines and merge without losing either. Decisions are separate files, and each device writes only its own handoff.

Search uses BM25 over those files. There is no index to build or keep current. `stem` in `src/core/recall.ts` gives the singular and the plural of a word one form, and an exact word counts double.

## Sync providers

`src/sync/provider.ts` lists every provider with three functions: `check`, `sync`, and `resolve`. A new provider is one entry there, one ID in `sync-plan.ts`, and its settings. `syncProviders` runs those that are on. When one fails, its folders pause, and no other provider takes them over, because two devices could then disagree about the owner.

`sync-store.ts` holds what they share: a lock for each vault, the queue of conflicts, and the outcome of the last run. `auto-sync.ts` repeats a sync while the dashboard runs, waits longer after each failure, and skips a provider with open conflicts.

Topics and logs merge line by line in every provider. Any other double change becomes a conflict, and both versions are kept until the user picks one.

### Google Drive

The engine compares three versions of a file: the local one, the remote one, and the one from the last sync. A change on one side is copied to the other. The hash that Drive computes shows edits made in Drive itself. Drive cannot refuse an outdated update, so the engine looks at a file again right before it replaces it. A property of a Drive file holds 124 bytes, so a longer path is split over several. When one side has lost every synced file, it is restored from the other side. An empty folder is never read as a request to delete the vault. The remembered state belongs to one vault folder: a copy of the vault starts like a first sync, because its files can be older than that state.

### Git

`git-engine.ts` commits only the folders Git owns, and leaves other staged files alone. It merges with `git merge-tree`, which works on commits and touches no file. Only when every path is decided does it check that the working files are unchanged, write them, move the branch, and push. When another device pushed first, it fetches and merges again, up to three times.

## Running dashboard

`src/ui/access.ts` signs every code and proof with the device key, for one purpose and one port. That lets a second `korsa ui` recognize the running one, make a link for it, or stop it, without sending the key. `src/ui/running.ts` holds that client side.

`src/core/autostart.ts` plans the start at login for each platform as data, so all three are tested everywhere, and keeps a record in Plane B to notice when Node.js, korsa, or the vault has moved.

## MCP server

`korsa mcp` speaks the stateless `2026-07-28` protocol and the earlier versions that start with `initialize`. Agents that cannot show the inspector panel do not receive its tools.

## Add an agent

1. Write an adapter in `src/adapters/` that returns planned files, and register it in `src/adapters/index.ts`.
2. List every value it adds to a shared file in `owned`.
3. For an installable plugin, add a builder in `src/plugins/` and a row to `CONNECTORS` in `src/cli/connect.ts`.
4. Write a contract test in `tests/`, and check the output against the real agent CLI.

Shared helpers exist for rule delivery, tool names, environment placeholders, and hook scripts: `rule-delivery.ts`, `agent-tools.ts`, and `env-placeholders.ts` in `src/adapters/`, and `shared.ts` and `hook-core.ts` in `src/plugins/`.

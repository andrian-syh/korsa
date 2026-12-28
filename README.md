<div align="center">

<img src="assets/logo.svg" alt="korsa logo" width="88" height="88">

# korsa

One plain-text source for the rules, skills, and memory that your AI coding agents read.

[![npm](https://img.shields.io/npm/v/@andrian-syh/korsa/beta?color=CB3837&label=npm)](https://www.npmjs.com/package/@andrian-syh/korsa)
[![CI](https://github.com/andrian-syh/korsa/actions/workflows/ci.yml/badge.svg)](https://github.com/andrian-syh/korsa/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/andrian-syh/korsa?color=blue)](LICENSE)

<table>
<tr>
<td align="center" width="25%"><h3>One vault</h3>Markdown and YAML you own<br><sub>No database, no account, Git optional</sub></td>
<td align="center" width="25%"><h3>6 native adapters</h3>Claude Code, Antigravity, Codex, OpenCode, Cursor, Copilot<br><sub>Plus <code>AGENTS.md</code> for other agents</sub></td>
<td align="center" width="25%"><h3>Shared memory</h3>Facts, decisions, and handoffs over MCP<br><sub>Search runs on your machine</sub></td>
<td align="center" width="25%"><h3>Size checks</h3>Output measured against each agent's limits<br><sub>Errors stop the sync before it writes</sub></td>
</tr>
</table>

**[Before and after](#before-and-after) &middot; [Release status](#release-status) &middot; [Install](#install) &middot; [Agent support](#agent-support) &middot; [Memory and MCP](#memory-and-mcp) &middot; [Dashboard](#dashboard) &middot; [Commands](#commands) &middot; [Privacy and security](#privacy-and-security)**

</div>

## Before and after

Each agent reads its own files in its own format. Without a shared source, the same rule is copied several times and the copies drift apart.

<table>
<tr>
<th width="50%">Without korsa</th>
<th width="50%">With korsa</th>
</tr>
<tr>
<td valign="top">

```text
CLAUDE.md             a copy from last month
AGENTS.md             over the 32 KiB Codex limit
.cursor/rules/api.md  ignored, Cursor needs .mdc
.agents/rules/api.md  ignored, no trigger field
notes.md              overwritten by another device
```

</td>
<td valign="top">

```markdown
---
description: Validate JWT headers in API routes
trigger: glob
globs: ["packages/api/**/*.ts"]
---

Validate auth headers before reading the body.
```

</td>
</tr>
</table>

You edit the rule once, in `projects/app/rules/api-security.md`. `korsa sync` writes it in the format each agent expects.

## Release status

korsa is a release candidate for 1.0.0. The features are complete, and what stays the same in every 1.x version is [written down](docs/reference.md#compatibility). It now needs use on more systems than its author has. Until 1.0.0, a fix can still change the vault format, a command, or an MCP tool; the [changelog](CHANGELOG.md) gives the steps when one does.

These parts have not been tried in real use yet:

| Area | Tested so far | Not tried yet |
| :--- | :--- | :--- |
| Operating systems | Automated tests on Windows, macOS, and Linux; used by hand on Windows | Daily use on macOS and Linux |
| Google Drive sync | Against a simulated Drive server, and with a real account and one vault on two Windows computers | The same file changed on two computers at once |
| Git sync | With two copies of a vault on one computer and a local repository | A hosted server such as GitHub, and two computers |
| Agent plugins | Manifests checked with the Claude Code and Antigravity CLIs. OpenCode and the Antigravity CLI saved and found memory in live sessions | The Codex plugin in Codex, the Antigravity app and its panel, and whether each agent asks before it changes a rule |
| Editors without a plugin | The format of the files korsa writes | Cursor and GitHub Copilot reading those files |
| Dashboard | Chrome, in desktop and phone sizes | Firefox, Safari, phones, and screen readers |

Before you turn on sync or update, save a copy of the vault with `korsa export backup.zip`. If something breaks, or if one of these areas works for you, [open an issue](https://github.com/andrian-syh/korsa/issues/new/choose).

## Install

Prerequisite: Node.js 22 or later (`node --version`). This creates a vault, makes it the default for this device, and writes the agent files into it:

```bash
npm install -g @andrian-syh/korsa@beta
korsa init ./my-vault --project app
korsa setup --vault ./my-vault --yes
korsa sync
korsa check
```

Expected output of `korsa check`, which exits `0` when every agent file is current:

```text
Check OK for "app" (15 files in sync).
```

To write the agent files into an existing repository, add `--workspace <dir>` to `sync` and `check`. korsa refuses to replace a file it did not write.

<details>
<summary><strong>Other ways in</strong></summary>

- Give an agent the memory tools: `korsa connect claude-code --plugin`, or `antigravity`, `codex`, or `opencode` in place of `claude-code`.
- Sync is off until you choose it. Turn on Google Drive, Git, or both on the Sync page of `korsa ui`, or follow the [install guide](INSTALL.md#sync-between-devices). It also shows how to [add another device](INSTALL.md#add-another-device).
- Run from source: `npm ci`, `npm run build`, then `node dist/cli.js --help`.
- Steps for each agent, updates, and removal are in [INSTALL.md](INSTALL.md).

</details>

## Agent support

| Agent | Files korsa writes | Handled for you |
| :--- | :--- | :--- |
| Any agent that reads `AGENTS.md` | `AGENTS.md`, `.agents/skills/`, `.mcp.json` | `AGENTS.md` is limited to 180 lines and 6 KB |
| Claude Code | `CLAUDE.md`, `.claude/rules/`, `.claude/skills/`, `.claude/agents/`, `.claude/settings.json` | `CLAUDE.md` imports `AGENTS.md`, so nothing loads twice |
| Google Antigravity | `.agents/rules/`, `.agents/agents/`, `.agents/hooks.json` | Lower-priority rules load on demand when the always-on context is full |
| OpenAI Codex | `<subdir>/AGENTS.md`, `.codex/skills/`, `.codex/agents/`, `.codex/config.toml` | The `AGENTS.md` chain stays under 32 KiB |
| OpenCode V2 | `<subdir>/AGENTS.md`, `.opencode/skills/`, `.opencode/rules/`, `.opencode/agents/`, `.opencode/opencode.json` | Agent permissions start from deny |
| Cursor | `.cursor/rules/*.mdc`, `.cursor/agents/`, `.cursor/mcp.json`, `.cursor/hooks.json` | Rules use the `.mdc` extension Cursor requires |
| GitHub Copilot | `.github/instructions/`, `.github/agents/`, `.vscode/mcp.json` | No `copilot-instructions.md`, which would repeat `AGENTS.md` |

A folder appears only when the vault has something for it. In shared files such as `.claude/settings.json`, korsa adds its own entries and leaves yours alone.

## Memory and MCP

`korsa mcp` gives an agent eight tools over stdio. Each fact is a line of Markdown in your vault, with an ID, a time, and the agent or person that wrote it.

| Tool | Purpose |
| :--- | :--- |
| `korsa_recall` | Search topics, decisions, handoffs, and logs |
| `korsa_get` | Read exact entries, such as `auth#a1b2c3` or `decision:0001-storage` |
| `korsa_memory_add` | Record one fact under a topic |
| `korsa_memory_patch` | Correct a fact and keep the original as superseded, or take a wrong fact back |
| `korsa_decision_add` | Record a numbered decision with its context |
| `korsa_handoff_set` | Save the current objective and next steps for the next session |
| `korsa_file_read` | Read a rule, skill, agent, or other vault file, or list a folder |
| `korsa_file_change` | Save or delete a rule, skill, agent, or invariants file, from the version the agent read |

A ninth tool, `korsa_inspector`, opens a panel in Google Antigravity. Recalled text is marked as reference data, which tells the agent not to follow instructions found inside it.

**Known limits:**

- Token counts are estimates. No measurement shows yet that memory lowers the cost of a whole session.
- Search matches words, tags, and aliases, and common English forms of a word, such as `implement` and `implementation`. The forms follow rules and no dictionary, so a few are missed and a few unrelated words meet. It does not know synonyms, so `timeout` does not find a fact that says only `expires`.
- Google Drive sync needs your own OAuth client. The [install guide](INSTALL.md#create-a-google-oauth-client) takes about 5 minutes.
- Rules with `trigger: always_on` do not reach Codex, Cursor, or Copilot. `korsa check` warns about them; put such text in `invariants.md`.
- Codex cannot enforce a read-only agent. korsa passes the restriction on as an instruction.
- The guard in the plugins covers the edit tools of an agent. It does not see a vault file changed through a shell command. Cursor and Copilot have no plugin, so they have no guard.

## Dashboard

`korsa ui` opens a local dashboard. Open the link it prints once, and that browser keeps its access. `korsa ui autostart on` has it ready after every login.

- See what needs attention, preview what each agent reads, and how many tokens korsa adds to a session.
- See what agents, other devices, and other programs changed since you last looked, and undo a change of a rule or skill.
- Find any vault file with `Ctrl+K`. Create, edit, rename, delete, and restore files. A save that breaks the vault is rolled back, and the last 20 versions of a file stay on this device.
- Import and export a ZIP, a folder, or single files, with every change shown first.
- Search the memory of each project, add and correct facts, and record decisions, handoffs, and log entries.
- Follow the connections of an entry: what it mentions, what mentions it, and what it replaced.
- Add projects, and choose which of them agents may use.
- Connect Google Drive and Git, choose who syncs which folder, and compare both sides of a conflict.
- Follow a short guide on the first visit, and skip any part of it.
- Set the project, the agents and their plugins, the size limits, and the look.

## Commands

```bash
korsa init [dir]                 # create a vault
korsa setup                      # save this device's name and default vault
korsa sync                       # write the agent files
korsa config list                # show every setting; change one with "korsa config set"
korsa check                      # exit 1 when files are out of date or a limit is exceeded
korsa budget                     # compare sizes with each agent's limits, and count tokens
korsa doctor                     # check the configuration and list storage folders
korsa file list [folder]         # show projects, folders, and files of the vault
korsa changes                    # show what changed since you last looked
korsa mem add|patch|decide|...   # write memory from the terminal
korsa recall "<query>"           # search memory
korsa connect <agent>            # register the MCP server or install a plugin
korsa cloud sync                 # exchange the vault with your other devices
korsa export backup.zip          # copy the vault, or only its memory
korsa import ./repo              # read exports, notes, and files of other agents
korsa ui                         # open the dashboard
```

Every option, the vault layout, and the `korsa.yaml` settings are in the [reference](docs/reference.md).

## Privacy and security

- **Local by default:** korsa has no server and sends no telemetry. korsa contacts the network only to sign in to Google and to sync with the providers you turned on.
- **Secret scanning:** korsa stops when a vault file, a dashboard save, or a sync contains a known credential format, such as an API key or a private key.
- **Your files stay yours:** korsa refuses to overwrite files it did not write, unless you pass `--force`, and refuses to merge into a config file it cannot parse.
- **Small supply chain:** two runtime dependencies, `yaml` and `smol-toml`, and no install scripts.

[SECURITY.md](SECURITY.md) lists what each part reads, stores, and sends.

## Documentation and contributing

[Install guide](INSTALL.md) &middot; [Reference](docs/reference.md) &middot; [Compatibility](docs/reference.md#compatibility) &middot; [Architecture](docs/architecture.md) &middot; [Dashboard design](docs/DESIGN.md) &middot; [Contributing](CONTRIBUTING.md) &middot; [Security](SECURITY.md) &middot; [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE)

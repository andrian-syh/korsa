# How to install

## Prerequisites

- **Node.js 20 or later** on `PATH` (`node --version`).
- **A Google account**, optional, only for syncing a vault between devices through Google Drive.
- **Git**, optional, only for a vault that you keep in a repository.

Start with [the CLI](#the-cli), then open the section for each agent you use.

## The CLI

### Install

```bash
npm install -g korsa
korsa init ./my-vault --project app
korsa setup --vault ./my-vault --yes
```

`korsa init` creates the vault. `korsa setup` saves the vault as the default for this device, so later commands need no `--vault`. The default takes precedence over the current folder; pass `--vault <dir>` to use another vault.

Write the agent files into the repository you work in:

```bash
cd path/to/your/repository
korsa sync --workspace .
```

Without `--workspace`, korsa writes them into the vault folder.

### Verify

```bash
korsa check --workspace .
```

Expected output, with exit code `0`:

```text
Check OK for "app" (15 files in sync).
```

### Update

```bash
npm update -g korsa
```

Run `korsa sync` afterwards. For each installed plugin, run its `korsa connect` command again.

### Uninstall

```bash
npm uninstall -g korsa
```

Your vault and the files korsa wrote stay on disk, and so do the settings and caches of this device. `korsa doctor` prints those folders; run it before you uninstall if you want to delete them.

## Agents

`korsa sync` writes the files an agent reads in a repository. `korsa connect` adds the memory tools for every repository on this device. With `--plugin` you also get a memory skill and a guard that stops an agent from writing secrets into the vault. The sections below use the plugin.

The new vault also declares the memory server in `shared/mcp.yaml`. Once every agent you use has the plugin, delete the `korsa` entry there, so the server is not registered twice.

<details>
<summary><strong>Claude Code</strong></summary>

Works in the Claude Code CLI, Desktop, the VS Code extension, and the JetBrains plugin.

### Install the Claude Code plugin

The plugin needs Claude Code 2.1.295 or later (`claude --version`).

```bash
korsa connect claude-code --plugin
```

korsa writes the plugin and prints two commands. Run them:

```text
Next:
  claude plugin marketplace add "<plugin folder>"
  claude plugin install korsa@korsa-local
```

To register only the MCP server in `~/.claude.json`, leave out `--plugin`.

### Verify the Claude Code plugin

```bash
claude plugin list
```

The list shows `korsa@korsa-local` as enabled.

### Update the Claude Code plugin

Run `korsa connect claude-code --plugin` again, then `/reload-plugins` in open sessions. Claude Code reads the plugin from the folder korsa writes.

### Remove the Claude Code plugin

```bash
claude plugin uninstall korsa@korsa-local
claude plugin marketplace remove korsa-local
```

### Point Claude auto memory at the vault

`korsa sync --claude-native-memory` keeps a three-line pointer to the vault in the `MEMORY.md` file of Claude Code. The rest of that file is left as it is.

</details>

<details>
<summary><strong>Google Antigravity</strong></summary>

Works in the Antigravity app, the `agy` CLI, the IDE, and the editor extensions.

### Install the Antigravity plugin

```bash
korsa connect antigravity --plugin
```

korsa installs the plugin in `~/.gemini/config/plugins/korsa/`. Restart Antigravity or `agy` to load it. The plugin also adds the korsa inspector panel to the app.

To register only the MCP server in `~/.gemini/config/mcp_config.json`, leave out `--plugin`.

### Verify the Antigravity plugin

```bash
agy plugin list
```

The list shows `korsa` as enabled.

### Update the Antigravity plugin

Run the install command again, then restart Antigravity.

### Remove the Antigravity plugin

```bash
agy plugin uninstall korsa
```

</details>

<details>
<summary><strong>OpenAI Codex</strong></summary>

Works in the Codex CLI and the desktop app. Codex reads the `.codex/` folder of a repository only after you trust that repository.

### Install the Codex plugin

```bash
korsa connect codex --plugin
```

korsa writes the plugin and prints the next steps:

```text
Next:
  codex plugin marketplace add "<plugin folder>"
  codex plugin add korsa@korsa-local
  Start codex and trust the Korsa hooks with /hooks (Codex 0.175.0 or later).
```

Until you trust the hooks, the memory tools work and the secret guard does not run.

To register only the MCP server in `~/.codex/config.toml`, leave out `--plugin`. korsa follows `CODEX_HOME` when it is set.

### Verify the Codex plugin

```bash
codex plugin list
```

The list shows `korsa@korsa-local` as enabled.

### Update the Codex plugin

Codex keeps its own copy of the plugin, so add it again after korsa rebuilds it, then restart Codex:

```bash
korsa connect codex --plugin
codex plugin add korsa@korsa-local
```

### Remove the Codex plugin

```bash
codex plugin remove korsa@korsa-local
codex plugin marketplace remove korsa-local
```

</details>

<details>
<summary><strong>OpenCode V2</strong></summary>

Works in the OpenCode CLI, TUI, and desktop app.

### Install the OpenCode plugin

```bash
korsa connect opencode --plugin
opencode service restart
```

korsa writes one file, `~/.config/opencode/plugins/korsa.js`.

To register only the MCP server in `~/.config/opencode/opencode.json`, leave out `--plugin`. korsa does not edit an `opencode.jsonc` file, because its comments would be lost.

### Verify the OpenCode plugin

```bash
opencode mcp list
```

The list shows `korsa` as connected. Open the memory skill with `@korsa-memory` or the `/skills` dialog.

### Update the OpenCode plugin

Run the install commands again.

### Remove the OpenCode plugin

Delete `~/.config/opencode/plugins/korsa.js`, then restart OpenCode.

</details>

<details>
<summary><strong>Cursor, GitHub Copilot, and other agents</strong></summary>

These agents need no plugin. `korsa sync` writes their rules and MCP configuration into the repository. Agents that read `AGENTS.md` and `.agents/skills/` work without an adapter of their own.

### Verify the agent files

```bash
korsa check --workspace .
```

### Stop writing files for an agent

Delete the agent from `targets` in `korsa.yaml`, then run `korsa sync`. korsa deletes the files it wrote for that agent and takes its entries out of shared configuration files.

</details>

## Google Drive sync

Memory is always saved in the vault on this device. Sync is a separate choice and starts turned off. Google Drive sync keeps one vault on several devices:

```bash
korsa setup --sync gdrive
```

`korsa setup --sync none` turns every sync provider off again. With both `gdrive` and `git` on, each vault folder belongs to one of them; see `storage.folders` in the [reference](docs/reference.md#settings).

### Sign in

korsa does not include an OAuth client yet. Create one of type **Desktop app** in the Google Cloud console, in a project with the Google Drive API enabled. Then sign in once on each device:

```bash
korsa cloud login --client-id <your-client-id>
```

On a machine without a browser, add `--device` and enter the code on another device. That needs a client of type **TVs and Limited Input devices**, and its secret passed with `--client-secret`. You can set `KORSA_GDRIVE_CLIENT_ID` and `KORSA_GDRIVE_CLIENT_SECRET` instead of passing the options.

### Sync and verify

```bash
korsa cloud sync --dry-run
korsa cloud sync
korsa cloud status
```

`--dry-run` lists the changes without making them. `korsa cloud status` prints `Signed in:     yes` and the time of the last sync. Sync runs only when you start it.

### Resolve conflicts

Topic and log files that changed on two devices are merged. For other files, korsa keeps both versions and asks you to choose, in the dashboard or here:

```bash
korsa cloud conflicts
korsa cloud resolve <path> --keep local
```

### Sign out

```bash
korsa cloud logout
```

This revokes the token and deletes it from the device. Files in Google Drive stay there.

## Git hooks and CI

For a vault in a Git repository, two hooks check each commit. `pre-commit` runs `korsa check`. `commit-msg` checks the message against Conventional Commits and rejects AI attribution lines. An existing hook is not replaced.

```bash
korsa git install-hooks --vault ./my-vault
```

The same check in GitHub Actions:

```yaml
- name: Check the korsa vault
  run: npx korsa check --vault . --strict
```

`--strict` treats warnings as errors.

## How activation works

1. `korsa sync` reads the vault, scans it for secrets, and checks the result against the size limits of each agent. When a check reports an error, nothing is written.
2. It writes the agent files and records them in `korsa.lock.json`. Later syncs use that record to delete outdated files and to leave yours alone.
3. An agent loads `AGENTS.md` at the start of a session. Rules load when a matching file is opened, or when the agent needs them.
4. The agent searches memory through the MCP server when it needs a fact, so memory does not fill the context of every session.

## Troubleshooting

- **`No korsa.yaml at ...`:** the command found no vault. Pass `--vault <dir>`, or save a default with `korsa setup --vault <dir>`.
- **`Refusing to overwrite file(s) Korsa did not generate`:** the repository already has a file at that path, such as `AGENTS.md`. Move its content into the vault, then run the command again with `--force`.
- **`Refusing to prune hand-modified orphan`:** a file korsa no longer needs was edited by hand. Copy the edits into the vault, then run the command again with `--force`.
- **`Refusing to overwrite corrupt config`:** the named configuration file is not valid JSON or TOML. Fix the syntax error and try again.
- **`Blocked literal secret in ...`:** the file contains a credential. Replace it with a reference such as `${API_KEY}`, and revoke the credential if it was shared.
- **The korsa server appears twice or does not start:** `shared/mcp.yaml` declares the same server as the plugin. Delete the `korsa` entry there and run `korsa sync`.
- **Antigravity does not list the korsa server:** Antigravity does not read workspace MCP files on every surface. Run `korsa connect antigravity --plugin`.
- **`Missing Google Drive OAuth Client ID`:** pass `--client-id`, or set `KORSA_GDRIVE_CLIENT_ID`.
- **`invalid_grant` during Drive sync:** the sign-in expired or was revoked. Run `korsa cloud login` again.

# How to install

korsa is in beta, so every command here installs the `beta` release. [Beta status](README.md#beta-status) lists what has not been tested yet.

## Prerequisites

- **Node.js 20 or later** on `PATH` (`node --version`).
- **A Google account**, optional, only for syncing a vault between devices through Google Drive.
- **Git**, optional, only for a vault that you keep in a repository.

Start with [the CLI](#the-cli), then open the section for each agent you use.

## The CLI

### Install

```bash
npm install -g @andrian-syh/korsa@beta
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

A beta can change the vault format. Save a copy of the vault, then install the newest beta:

```bash
korsa export backup.zip
npm install -g @andrian-syh/korsa@beta
korsa --version
```

Read the entries marked **Breaking** in the [changelog](CHANGELOG.md), then run `korsa sync`. For each installed plugin, run its `korsa connect` command again.

To go back, install the earlier version by number, such as `npm install -g @andrian-syh/korsa@1.0.0-beta.1`, and import the copy into an empty folder with `korsa import backup.zip --vault <dir>`.

### Uninstall

```bash
npm uninstall -g @andrian-syh/korsa
```

Your vault and the files korsa wrote stay on disk, and so do the settings and caches of this device. `korsa doctor` prints those folders; run it before you uninstall if you want to delete them.

## Agents

`korsa sync` writes the files an agent reads in a repository. `korsa connect` adds the memory tools for every repository on this device. With `--plugin` you also get a memory skill and a guard that sends an agent to these tools when it tries to edit a vault file directly. The sections below use the plugin.

An agent works with one project of the vault, by default `defaultProject`. Pass `--project <name>` to connect it to another one. To let agents on this device choose among several, name the others once, then start a new session:

```bash
korsa connect claude-code --plugin --project app --projects website,notes
```

The list is the setting `agentProjects`. On the Settings page you check the projects instead. The tools of korsa refuse every other project.

The new vault also declares the memory server in `projects/<project>/mcp.yaml`, and `korsa init <vault> --project <name>` or **New project** on the Memory page does the same for each further project. Once every agent you use has the plugin, delete the `korsa` entry there, so the server is not registered twice.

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

Until you trust the hooks, the korsa tools work and the guard for vault files does not run.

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

## Start the dashboard at login

This is off until you turn it on, here or on the Settings page. korsa must be installed, not run through `npx`:

```bash
korsa ui autostart on
```

From the next login on, the dashboard is ready at `http://127.0.0.1:4377`, without a window. To start it now, run `korsa ui`.

### Verify the start at login

```bash
korsa ui autostart status
```

If Node.js, korsa, or the vault moves, this command and `korsa doctor` say so. Run `korsa ui autostart on` again to repair it.

### Turn the start at login off

```bash
korsa ui autostart off
korsa ui stop
```

## Sync between devices

Google Drive sync has been tested on one real account from one computer, and Git sync against local repositories only. Run `korsa export backup.zip` before you turn it on.

Memory is always saved in the vault on this device. Sync is a separate choice and starts turned off. You can use Google Drive, Git, or both. With both on, each vault folder belongs to one of them; see [Settings](docs/reference.md#settings).

The Sync page of `korsa ui` does everything below without a terminal. It tests the connection before it turns a provider on.

### Create a Google OAuth client

korsa does not include an OAuth client, because Google does not allow one inside an open source project. You create your own once and use it on all your devices:

1. Sign in to Google with the account whose Drive you want to use, and open [Personal mode](https://console.cloud.google.com/auth/overview/personal). Google creates a new project for it.
2. Choose the application type **Desktop app**, accept the terms, and select **Continue**.
3. Copy the client ID and the client secret before you close the dialog. Google shows the whole secret only once.
4. Open the [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com), choose the same project at the top, and select **Enable**.

In [Personal mode](https://support.google.com/cloud/answer/15544987) only the account that created the project can sign in. The sign-in does not end after 7 days, and Google asks for no homepage, test users, or verification.

A project of the type **External** cannot be switched to Personal mode. While it has the status **Testing**, Google ends each sign-in after 7 days, and **Publish app** needs a homepage and a privacy policy. If you move to a new client, the next sync uploads the vault again into a new folder: files in Drive belong to the client that created them.

korsa asks only for files it created itself, which Google lists as a non-sensitive permission.

### Sync with Google Drive

```bash
korsa cloud login --client-id <your-client-id> --client-secret <your-client-secret>
korsa setup --sync gdrive
korsa cloud sync
```

A command line can end up in the history of your shell. To avoid that, set `KORSA_GDRIVE_CLIENT_ID` and `KORSA_GDRIVE_CLIENT_SECRET`, or sign in on the Sync page.

On a machine without a browser, add `--device` and enter the code on another device. That needs a client of type **TVs and Limited Input devices**.

### Sync with Git

You need Git 2.38 or later and an empty, private repository. Git signs in by itself, so push to that server once by hand if you never did.

```bash
korsa git connect <repository-address>
korsa setup --sync git
korsa cloud sync
```

A sync commits the vault folders, fetches, merges, and pushes. It never forces a push, and leaves your other files and staged changes alone.

On a second device, clone the repository and make the clone the vault:

```bash
git clone <repository-address> my-vault
korsa setup --vault ./my-vault
```

### Verify

```bash
korsa cloud sync
```

korsa prints one line for each provider, such as:

```text
Git: 0 sent, 0 received, 0 merged, 0 conflict(s).
```

Sync runs when you start it. To repeat it while `korsa ui` is running, choose an interval on the Sync page.

### Resolve conflicts

Topic and log files that changed on two devices are merged. For other files, korsa keeps both versions and asks you to choose, on the Sync page or here:

```bash
korsa cloud conflicts
korsa cloud resolve <path> --keep local
```

A Git sync with a conflict merges and pushes nothing until you have chosen.

### Turn sync off

```bash
korsa setup --sync none
korsa cloud logout
```

The second command revokes the Google sign-in and deletes it from the device. Files in Google Drive and in the repository stay there.

## Git hooks and CI

For a vault in a Git repository, two hooks check each commit. `pre-commit` runs `korsa check`. `commit-msg` checks the message against Conventional Commits and rejects AI attribution lines. An existing hook is not replaced.

```bash
korsa git install-hooks --vault ./my-vault
```

The same check in GitHub Actions:

```yaml
- name: Check the korsa vault
  run: npx --yes @andrian-syh/korsa@beta check --vault . --strict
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
- **The korsa server appears twice or does not start:** `projects/<project>/mcp.yaml`, or `shared/mcp.yaml` in a vault made before 1.0.0-beta.4, declares the same server as the plugin. Delete the `korsa` entry there and run `korsa sync`.
- **Antigravity does not list the korsa server:** Antigravity does not read workspace MCP files on every surface. Run `korsa connect antigravity --plugin`.
- **`Missing Google Drive OAuth Client ID`:** pass `--client-id`, or set `KORSA_GDRIVE_CLIENT_ID`.
- **`invalid_grant` during Drive sync:** the sign-in expired or was revoked. Sign in again. A Google project with the status Testing ends each sign-in after 7 days; one in [Personal mode](#create-a-google-oauth-client) does not.
- **`The provided client secret is invalid`:** the secret is cut off or belongs to another client. Google never shows a secret again, so select **Add secret** on the page of the client and copy the new one.
- **`This vault and the repository were started separately`:** the repository already holds another vault. Clone it, and run `korsa setup --vault <folder>`.

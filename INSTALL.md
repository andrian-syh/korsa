# How to install

## Prerequisites

- **Node.js 20 or later** on `PATH` (`node --version`).
- **Google account**, optional, only needed for cross-device Google Drive sync (`korsa cloud`).
- **Git**, optional, only needed if you opt in to `storage.sync: git` or `hybrid` (`korsa git`).

<details>
<summary><strong>Direct CLI install</strong> (npm global or local checkout)</summary>

### Install

Install globally from npm:

```bash
npm install -g korsa
```

Or build from a cloned repository:

```bash
git clone https://github.com/andrian-syh/korsa.git
cd korsa
npm ci
npm run build
```

### Verify

```bash
korsa --version
korsa init ./my-vault --project app --sync local
korsa setup --vault ./my-vault --yes
korsa sync --vault ./my-vault
korsa doctor --vault ./my-vault
```

Expected output from `korsa doctor` ends with all `[OK]` lines and exits `0`:

```text
[OK] vault-config: ./my-vault/korsa.yaml
[OK] storage-mode: sync=local, targets=[claude-code, antigravity, codex, cursor, copilot], gitRequired=false
[OK] compile-and-budget: 12 planned writes, 0 error(s), 0 warning(s)
[OK] workspace-drift: All generated projections match lock
```

### Update

```bash
npm update -g korsa
```

### Uninstall or disable

```bash
npm uninstall -g korsa
```

Plane B machine files under `~/.config/korsa`, `~/.cache/korsa`, `~/.local/state/korsa` (or `%APPDATA%\korsa` and `%LOCALAPPDATA%\korsa` on Windows, `~/Library/*/korsa` on macOS) remain on disk until removed manually.

</details>

<details>
<summary><strong>Claude Code</strong> (CLI, Desktop, VS Code, and JetBrains)</summary>

### Install

Run `korsa sync` inside your workspace to emit the 1-line `CLAUDE.md` (`@AGENTS.md`), `.claude/rules/*.md`, `.claude/skills/`, `.claude/agents/`, and merged `.claude/settings.json` hooks. Then install the native Claude Code plugin bundle (MCP + fast hooks + forked `korsa-audit` skill) or register standalone MCP in `~/.claude.json`:

```bash
korsa sync --vault ./my-vault --workspace .
# Recommended: native plugin bundle (passes `claude plugin validate --strict`)
korsa connect claude-code --plugin --vault ./my-vault
# Or standalone user-scope MCP in ~/.claude.json
korsa connect claude-code --vault ./my-vault
```

Pass `--claude-native-memory` on `korsa sync` to keep a non-destructive 3-line pointer inside Claude Auto Memory (`MEMORY.md`) without overwriting your notes.

### Verify

```bash
korsa check --vault ./my-vault --workspace .
```

Expected output:

```text
Check OK for "app" (12 files in sync).
```

### Update

Re-run `korsa sync --vault ./my-vault --workspace .` after editing Plane A sources. Orphaned compiled files are pruned automatically unless hand-modified.

### Uninstall or disable

Remove the `korsa` entry under `mcpServers` in `~/.claude.json` (a `.bak` backup is created before edits) and delete `claude-code` from `targets` in `korsa.yaml`, then run `korsa sync`.

</details>

<details>
<summary><strong>Google Antigravity</strong> (App 2.0, CLI <code>agy</code>, IDE, and extensions)</summary>

### Install

Antigravity reads root `AGENTS.md`, `.agents/rules/*.md`, `.agents/skills/`, `.agents/agents/`, and `.agents/hooks.json` in the workspace. Install the zero-setup native Antigravity plugin (`~/.gemini/config/plugins/korsa/`, auto-enabled across App 2.0, CLI `agy`, IDE, and `agy acp`) or register standalone MCP in `~/.gemini/config/mcp_config.json`:

```bash
korsa sync --vault ./my-vault --workspace .
# Recommended: native plugin (MCP korsa_vault + SEP-1865 Inspector UI + fast secret/handoff hooks)
korsa connect antigravity --plugin --vault ./my-vault
# Or standalone MCP entry only
korsa connect antigravity --vault ./my-vault
```

### Verify

Check `~/.gemini/config/mcp_config.json` contains the `korsa` stdio server entry and run:

```bash
korsa budget --vault ./my-vault --workspace .
```

Expected output prints `PASS` with Antigravity token usage under the effective 20,000-token cap.

### Update

Run `korsa sync --vault ./my-vault --workspace .` after updating rules, skills, or memory.

### Uninstall or disable

Remove the `korsa` entry from `~/.gemini/config/mcp_config.json` (restore `~/.gemini/config/mcp_config.json.bak` if desired) and remove `antigravity` from `targets` in `korsa.yaml`.

</details>

<details>
<summary><strong>OpenAI Codex</strong> (CLI, VS Code extension, and App)</summary>

### Install

Run `korsa sync` to emit root `AGENTS.md`, nested `<subdir>/AGENTS.md` files, `.agents/skills/<name>/agents/openai.yaml` sidecars, and `.codex/config.toml`. For global MCP access across repositories, run `korsa connect codex`:

```bash
korsa sync --vault ./my-vault --workspace .
korsa connect codex --vault ./my-vault
```

`korsa` honors `CODEX_HOME` when set and otherwise writes to `~/.codex/config.toml` after creating a `.bak` backup.

### Verify

```bash
korsa budget --vault ./my-vault --workspace .
```

Confirm `Codex chain` stays below `32768 B` and `Skill catalog` stays below `8000 chars`.

### Update

Run `korsa sync --vault ./my-vault --workspace .` and restart Codex so updated `AGENTS.md` chains reload.

### Uninstall or disable

Remove `[mcp_servers.korsa]` from `$CODEX_HOME/config.toml` (or `~/.codex/config.toml`) and remove `codex` from `targets` in `korsa.yaml`.

</details>

<details>
<summary><strong>Cursor, GitHub Copilot, and portable AAIF hosts</strong></summary>

### Install

Run `korsa sync --vault ./my-vault --workspace .`. Korsa emits:

- Layer 0 AAIF (`AGENTS.md`, `.agents/skills/`, `.mcp.json`) for Windsurf, OpenCode, Cline, Roo Code, Kiro, Gemini CLI, and any AAIF-compatible agent.
- Cursor `.cursor/rules/*.mdc`, `.cursor/agents/*.md`, `.cursor/mcp.json`, and `.cursor/hooks.json`.
- GitHub Copilot `.github/instructions/*.instructions.md`, `.github/agents/*.agent.md`, and merged `.vscode/mcp.json`.

### Verify

```bash
korsa check --vault ./my-vault --workspace .
```

### Update

Edit Plane A files and re-run `korsa sync --vault ./my-vault --workspace .`.

### Uninstall or disable

Remove `cursor` or `copilot` from `targets` in `korsa.yaml` and run `korsa sync` to prune their compiled files.

</details>

<details>
<summary><strong>Google Drive cloud sync</strong> (loopback PKCE and headless <code>--device</code>)</summary>

### Install

Configure a Google Cloud Desktop OAuth Client ID enabled for the Google Drive API (`drive.file` scope), then sign in once per device:

```bash
# Desktop with local browser (loopback 127.0.0.1 + PKCE S256)
korsa cloud login --client-id YOUR_DESKTOP_CLIENT_ID

# Headless SSH, WSL, or remote container (Device Authorization Grant)
korsa cloud login --device --client-id YOUR_DESKTOP_CLIENT_ID
```

You can also export `KORSA_GDRIVE_CLIENT_ID` (and optional `KORSA_GDRIVE_CLIENT_SECRET`) in your shell environment.

### Verify

```bash
korsa cloud status --vault ./my-vault
korsa cloud sync --vault ./my-vault --dry-run
```

Expected output shows `Signed in: yes` and lists planned uploads or downloads without mutating files.

### Update

Run `korsa cloud sync --vault ./my-vault` whenever you switch machines. If two devices edited the same unmergeable file, inspect and resolve with:

```bash
korsa cloud conflicts --vault ./my-vault
korsa cloud resolve <relPath> --keep local
```

### Uninstall or disable

Revoke OAuth tokens and remove local credentials:

```bash
korsa cloud logout
```

</details>

## Optional Git hooks and CI

To guard an optional Git-tracked vault against drift, secrets, and non-conforming commit messages, install Korsa's local hooks inside the repository:

```bash
korsa git install-hooks --vault ./my-vault
```

In GitHub Actions, verify context budgets and workspace drift without modifying files:

```yaml
- name: Verify Korsa vault
  run: npx korsa check --vault ./my-vault --strict
```

## How activation works

1. `korsa init` scaffolds a clean Plane A vault (`korsa.yaml`, `core/`, `projects/`, `shared/`, `skills/`) with no Git repository required.
2. `korsa setup` saves your device slug, author, and default vault path into OS-native Plane B `config.yaml` so CLI and MCP commands need no repetitive flags.
3. `korsa sync` loads Plane A, validates paths and secrets, runs Layer 0 plus configured Tier-1 adapters, enforces harness budgets, and writes Plane C atomically with SHA-256 tracking in `korsa.lock.json`.
4. Agents load lean always-on invariants from `AGENTS.md`, trigger path-scoped rules on file edits, and query durable memory on demand through `korsa mcp` (`korsa_recall` and `korsa_get`).

## Troubleshooting

- **`Missing Google Drive OAuth Client ID` on `korsa cloud login`:** Pass `--client-id <id>` or set `KORSA_GDRIVE_CLIENT_ID` before running `korsa cloud login`.
- **`Refusing to overwrite corrupt config` during `korsa sync` or `korsa connect`:** An existing user config (`.claude.json`, `mcp_config.json`, `config.toml`, or `.vscode/mcp.json`) failed JSON/TOML parsing. Fix the syntax error in that file and re-run.
- **`Refusing to overwrite file(s) Korsa did not generate` during `korsa sync`:** The workspace already has a hand-written file at an output path, such as `AGENTS.md`. Move its content into the vault, then re-run with `--force`.
- **An old hook or MCP server remains after upgrading from 1.0.0:** That version did not record what it merged. Delete the entry by hand once; later changes are removed by `korsa sync`.
- **`No korsa.yaml at ...`:** The command ran outside a vault. Pass `--vault <dir>` or save a default vault with `korsa setup --vault <dir>`.
- **`Refusing to prune hand-modified orphan` during `korsa sync`:** A previously generated Plane C file was edited by hand and is no longer planned. Move changes into Plane A, or re-run with `--force`.
- **Antigravity does not show the `korsa` MCP server:** Workspace `.agents/mcp_config.json` is not read reliably across all surfaces. Run `korsa connect antigravity --vault ./my-vault` to register it in `~/.gemini/config/mcp_config.json`.
- **Expired Drive refresh token (`invalid_grant`):** Run `korsa cloud login` (or `korsa cloud login --device`) to issue a fresh token in Plane B.

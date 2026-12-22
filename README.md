<div align="center">

<img src="assets/logo.svg" alt="Korsa logo" width="88" height="88">

# korsa

Plain-text AI agent context and memory compiler for AAIF harnesses with optional Google Drive sync.

[![npm](https://img.shields.io/npm/v/korsa?color=CB3837&label=npm)](https://www.npmjs.com/package/korsa)
[![CI](https://github.com/andrian-syh/korsa/actions/workflows/ci.yml/badge.svg)](https://github.com/andrian-syh/korsa/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/andrian-syh/korsa?color=blue)](LICENSE)

<table>
<tr>
<td align="center" width="25%"><h3>Three-plane layout</h3>Plain-text Plane A canonical vault<br><sub>OS-native Plane B state; compiled Plane C outputs</sub></td>
<td align="center" width="25%"><h3>AAIF + 5 Tier-1</h3>Layer 0 AAIF + 5 native adapters<br><sub>Claude Code, Antigravity, Codex, Cursor, Copilot</sub></td>
<td align="center" width="25%"><h3>Local + Drive sync</h3>PKCE loopback and headless <code>--device</code><br><sub>CRDT topic merge, conflict queue, Git optional</sub></td>
<td align="center" width="25%"><h3>Dual-era MCP + UI</h3><code>2026-07-28</code> and <code>2025-11-25</code> stdio<br><sub>BM25 recall with Spotlighting and loopback Web UI</sub></td>
</tr>
</table>

**[Before and after](#before-and-after) &middot; [Install](#install) &middot; [Harness support](#harness-support) &middot; [Deterministic MCP and budgets](#deterministic-mcp-and-budgets) &middot; [Commands](#commands) &middot; [Privacy and security](#privacy-and-security)**

</div>

## Before and after

Without one canonical source, teams duplicate rules across `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/`, and `.github/instructions/`, overrun harness token ceilings, or overwrite notes across devices.

<table>
<tr>
<th width="50%">Without korsa</th>
<th width="50%">With korsa</th>
</tr>
<tr>
<td valign="top">

```text
# Duplicated across 5 folders; drifts every week
CLAUDE.md                (400 lines, stale copy)
AGENTS.md                (exceeds 32 KiB Codex cap)
.cursor/rules/api.md     (wrong ext, Cursor ignores)
.agents/rules/api.md     (missing trigger, dropped)
memory-notes.md          (overwritten on sync conflict)
```

</td>
<td valign="top">

```yaml
# Edit Plane A once: projects/app/rules/api.md
---
id: api-security
description: Validate JWT headers in API routes
trigger: glob
globs: ["packages/api/**/*.ts"]
subdir: packages/api
priority: 0
---
Validate auth headers before reading request bodies.
```

</td>
</tr>
</table>

Run `korsa sync` to emit deterministic, budget-checked projections for every target harness without symlinks, and use `korsa cloud sync` to reconcile Plane A across devices via Google Drive.

## Install

Prerequisite: Node.js 20 or later (`node --version`). Initialize a vault and compile projections locally with zero Git requirement:

```bash
npm install -g korsa
korsa init ./my-vault --project app --sync local
korsa setup --vault ./my-vault --yes
korsa sync --vault ./my-vault
korsa doctor --vault ./my-vault
```

Expected output from `korsa doctor` (exits `0` when all checks pass):

```text
[OK] vault-config: ./my-vault/korsa.yaml
[OK] storage-mode: sync=local, targets=[claude-code, antigravity, codex, cursor, copilot], gitRequired=false
[OK] compile-and-budget: 12 planned writes, 0 error(s), 0 warning(s)
[OK] workspace-drift: All generated projections match lock
```

<details>
<summary><strong>Other ways in</strong>: run from source, connect harness MCP servers, Google Drive OAuth, update, and uninstall</summary>

- Run from a local checkout: `npm ci && npm run build && node dist/cli.js --help`.
- Register the Dual-Era MCP server globally in one command: `korsa connect antigravity`, `korsa connect claude-code`, or `korsa connect codex` (creates a `.bak` backup before merging).
- Connect Google Drive sync via loopback PKCE (`korsa cloud login --client-id <id>`) or headless terminals (`korsa cloud login --device --client-id <id>`).
- Per-harness setup, Google Drive OAuth, optional Git hooks, upgrades, and uninstall commands are in [INSTALL.md](INSTALL.md).

</details>

## Harness support

Every build emits the Layer 0 AAIF files first, then compiles native Tier-1 projections without duplicating always-on context.

| Layer or harness | Generated outputs | Key guardrails |
| :--- | :--- | :--- |
| Layer 0 AAIF (any agent) | `AGENTS.md`, `.agents/skills/<name>/SKILL.md`, `.mcp.json` | Plain Markdown without frontmatter; 80-line target and 180-line hard cap; stdio and HTTP MCP only |
| Claude Code | 1-line `CLAUDE.md` (`@AGENTS.md`), `.claude/rules/*.md`, `.claude/skills/`, `.claude/agents/`, `.claude/settings.json` | `paths:`-only rules; deterministic file copies without symlinks; non-destructive settings merge |
| Google Antigravity | `.agents/rules/*.md`, `.agents/agents/*.md`, `.agents/hooks.json`, `~/.gemini/config/mcp_config.json` | Mandatory `trigger:` field; 24 KB file cap and 20,000-token deterministic auto-demotion |
| OpenAI Codex | `<subdir>/AGENTS.md`, `.agents/skills/<name>/agents/openai.yaml`, `.codex/config.toml` | 32 KiB cumulative chain cap; never writes `AGENTS.override.md`; non-destructive TOML merge |
| Cursor | `.cursor/rules/*.mdc`, `.cursor/agents/*.md`, `.cursor/mcp.json`, `.cursor/hooks.json` | `.mdc` extension only with `alwaysApply: false` |
| GitHub Copilot | `.github/instructions/*.instructions.md`, `.github/agents/*.agent.md`, `.vscode/mcp.json` | Omits `copilot-instructions.md` to avoid double-injection; merges `"servers"` root key |

## Deterministic MCP and budgets

`korsa mcp` runs a Dual-Era stdio JSON-RPC 2.0 server supporting stateless `2026-07-28` (`server/discover` and per-request `_meta`) alongside legacy `2025-11-25` and `2025-06-18` (`initialize`). All retrieved memory is wrapped in Spotlighting `<korsa_memory_data trust="historical-data">` delimiters.

| MCP tool | Input | Purpose |
| :--- | :--- | :--- |
| `korsa_recall` | `query`, optional `limit`, `maxTokens`, `branch`, `kinds` | Pure-JS BM25 search over live topics, ADRs, working handoffs, and episodic recall logs |
| `korsa_get` | `refs` array | Fetch exact entries by canonical reference (for example `auth#a1b2c3` or `decision:0001-storage`) |
| `korsa_memory_add` | `topic`, `text`, optional `tags`, `shared` | Append one atomic ACE fact line without rewriting prior lines; warns on similar entries |
| `korsa_memory_patch` | `topic`, `supersedes`, `text` | Append a replacement fact referencing superseded 6-char hex IDs |
| `korsa_decision_add` | `slug`, `title`, `summary`, `context`, `decision` | Create an immutable numbered MADR decision record under `decisions/` |
| `korsa_handoff_set` | `objective`, optional `branch`, `status`, `nextSteps` | Update the single-writer device working handoff snapshot |

**Honest limits:** Live Google Drive sync requires an OAuth Desktop Client ID (`KORSA_GDRIVE_CLIENT_ID` or `--client-id`) until a verified public client ID is registered for npm releases. Recall uses deterministic BM25 lexical scoring with tags and aliases rather than vector embeddings. Tier-2 hosts (Windsurf, OpenCode, Cline, Roo Code, Kiro, Gemini CLI) currently operate through Layer 0 AAIF files rather than vendor-specific adapters.

## Commands

```bash
korsa setup [--vault <dir>] [--connect antigravity,claude-code,codex] [--yes]
korsa init [dir] [--project <slug>] [--sync gdrive|local|git|hybrid]
korsa sync | build | check | budget | doctor [--vault <dir>] [--claude-native-memory] [--strict] [--json]
korsa mem add|patch|compact|decide|handoff|log ...
korsa recall "<query>" [--compact] [--limit 5] [--json]
korsa mcp [--vault <dir>] [--project <slug>]
korsa connect <antigravity|claude-code|codex> [--plugin] [--vault <dir>]
korsa cloud login|logout|status|sync|conflicts|resolve ...
korsa git status|install-hooks|check-commit|sync ...
korsa ui [--port 4377] [--vault <dir>]
```

## Privacy and security

- **Local storage and zero telemetry:** Korsa runs no backend server and collects no analytics. Credentials, stat-caches, base snapshots, conflict copies, and soft-trashed files live only in OS-native Plane B folders (`XDG_*`, `%APPDATA%`, or `~/Library`).
- **Fail-closed secret and path gates:** A 19-pattern scanner and `<private>` redactor gate every load, edit, UI save, and cloud upload. Symlinks, non-NFC Unicode paths, case collisions, and Windows reserved filenames are rejected.
- **Loopback-only Web UI:** `korsa ui` binds to `127.0.0.1` only with `default-src 'none'; script-src 'self'; style-src 'self'` CSP, `Host` DNS-rebinding checks, `Origin` checks, `X-Korsa-Token` CSRF guards, and automatic rollback on invalid edits.
- **Minimal dependencies:** Runtime dependencies are limited to pure-JS `yaml` and `smol-toml` with zero install scripts. Read [SECURITY.md](SECURITY.md) for the data-flow table and vulnerability reporting.

## Documentation and contributing

[Install guide](INSTALL.md) &middot; [Contributing](CONTRIBUTING.md) &middot; [Security](SECURITY.md) &middot; [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE)

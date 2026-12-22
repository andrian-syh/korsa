# Security and privacy

This document describes current repository behavior. Published npm releases can lag `main`; verify the tag or version you install when policy depends on an exact build.

## Supported versions

| Component | Supported line | Security fixes |
| :--- | :--- | :--- |
| `korsa` CLI, adapters, and Dual-Era MCP server | `1.x` | Yes |
| Google Drive sync v2 engine and `korsa ui` server | `1.x` | Yes |
| Pre-release builds | `< 1.0.0` | No. Upgrade to `1.x`. |

Target response policy for private security reports:

- Acknowledgment within 3 business days.
- Triage update within 7 days.
- Fix or mitigation for a confirmed critical issue targeted within 30 days, followed by a published GitHub security advisory once released.

These timelines are targets for a small maintainer team rather than a contractual SLA.

## Report a vulnerability

Do not open a public GitHub issue for suspected path traversal, symlink escape, secret scanner bypass, OAuth token leakage, CSRF or DNS rebinding in `korsa ui`, or Spotlighting prompt-injection escapes.

1. Open [GitHub private vulnerability reporting](https://github.com/andrian-syh/korsa/security/advisories/new).
2. Include the `korsa` version or commit SHA, your OS and Node.js version, and minimal reproduction steps.

### In scope

- Core loader, `{{include}}` resolution, atomic writer, lockfile drift, and 19-pattern secret scanner.
- Dual-Era MCP server (`korsa mcp`) and Spotlighting framing (`<korsa_memory_data>`).
- Google Drive OAuth (`loopback PKCE`, `--device` grant), sync engine, conflict quarantine, and soft-trash.
- Local Web UI (`korsa ui`) loopback binding, CSP, `Host`/`Origin`/CSRF gates, and validated saves.

### Out of scope

- Missing harness features or lint heuristics without a security or data-loss impact (open a regular [GitHub issue](https://github.com/andrian-syh/korsa/issues)).
- Vulnerabilities inside Node.js, Google Drive infrastructure, or third-party AI harnesses.
- Unofficial forks or repackaged copies outside official distribution channels.

## Data-flow summary

Korsa operates locally with zero telemetry and runs no Korsa backend server or user accounts.

| Surface | Account required | Network calls | Where content goes |
| :--- | :--- | :--- | :--- |
| Local CLI (`init`, `setup`, `sync`, `check`, `budget`, `doctor`, `mem`, `recall`) | No | None | Local filesystem only (Plane A vault, Plane B state, Plane C projections) |
| Dual-Era MCP server (`korsa mcp`) | No | None | Local stdin/stdout JSON-RPC with the host AI harness; reads and writes inside the configured vault root only |
| Local Web UI (`korsa ui`) | No | Loopback `127.0.0.1` only | Local browser tab; refuses non-loopback `Host` headers and cross-origin mutations |
| Google Drive sync (`korsa cloud *`) | Google account (opt-in) | HTTPS to `accounts.google.com`, `oauth2.googleapis.com`, and `www.googleapis.com/drive/v3` | User's own Google Drive under `drive.file` (default) or `drive.appdata`; zero third-party proxy |
| Optional Git (`korsa git *`) | User's Git remote (opt-in) | Only when user invokes Git | User-configured Git repository |

Your AI model provider and Google account remain separate data processors under your own host configuration.

## Local storage and lifecycle

- **Plane B machine directories:** Config, OAuth credentials (`gdrive-auth.json`, mode `0600` on POSIX), Drive stat-caches (`indexes/`), 3-way ancestor snapshots (`base/`), conflict copies (`conflicts/`), and soft-trashed files (`trash/`) live in OS-native directories (`XDG_*`, `%APPDATA%`/`%LOCALAPPDATA%`, or `~/Library`), never inside synced Plane A folders.
- **Revoking cloud access:** Running `korsa cloud logout` attempts token revocation at `oauth2.googleapis.com/revoke` and deletes `gdrive-auth.json`.
- **Uninstall note:** Uninstalling `korsa` via npm removes the CLI package; Plane B state folders and Plane A vaults remain on disk until removed manually.

## Policy gates and least privilege

- **Non-sensitive OAuth scope:** Google Drive sync defaults to `drive.file` so Korsa can access only files it creates or opens, never unrelated Drive files.
- **Fail-closed secret and `<private>` gates:** Literal API keys, OAuth tokens, PEM blocks, and URL passwords abort reads, writes, UI saves, and Drive uploads. Unclosed `<private>` blocks redact to the end of the text fail-closed.
- **Non-destructive config merges:** `readMergeBase` refuses to overwrite corrupt user configs (`settings.json`, `.claude.json`, `mcp_config.json`, `config.toml`, `.vscode/mcp.json`), and `korsa connect` writes a `.bak` backup before editing.
- **Loopback-only Web UI:** `korsa ui` enforces `default-src 'none'; script-src 'self'; style-src 'self'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Host` DNS-rebinding checks, `Origin` checks, `X-Korsa-Token` CSRF validation, and rollback on broken saves.
- **Spotlighting:** Every recalled memory response escapes closing tags and wraps historical facts inside `<korsa_memory_data trust="historical-data">`.

## Install, update, and supply-chain verification

- **Minimal pure-JS runtime:** `package.json` declares only `yaml` and `smol-toml`, zero native addons, and zero `preinstall`/`postinstall` lifecycle scripts.
- **Official channels:** Releases ship through [andrian-syh/korsa](https://github.com/andrian-syh/korsa) on GitHub and [korsa](https://www.npmjs.com/package/korsa) on npm. Verify npm package signatures locally:

```bash
npm audit signatures
```

## Scanner warnings

Automated security scanners can raise informational alerts on three legitimate mechanisms:

- **Loopback HTTP server (`src/ui/server.ts`, `src/sync/gdrive-oauth.ts`):** Binds strictly to `127.0.0.1` for the opt-in local Web UI and ephemeral OAuth PKCE callback.
- **Outbound Google OAuth and Drive endpoints (`src/sync/gdrive-oauth.ts`, `src/sync/gdrive-api.ts`):** Contacted only when the user explicitly runs `korsa cloud` commands.
- **Secret pattern definitions (`src/core/secrets.ts`, `tests/`):** Regexes and synthetic non-live token prefixes exist to detect and block accidental credential leaks.

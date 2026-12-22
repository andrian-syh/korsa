# Contributing to Korsa

Maintenance status: Maintained.

Contributions from human developers and coding agents are welcome. Keep every change reviewable, narrowly scoped, verified by tests, and compatible with existing vaults.

## Authorship and provenance

Select one authorship category in every pull request description:

- **Human-authored**: a human wrote the substantive code, rules, and prose. Autocomplete, formatting, and small lookups do not change this category.
- **Hybrid**: both a human and one or more coding agents made substantive changes or design decisions.
- **Autonomous agent-authored**: a coding agent produced the main implementation and tests while a human specified the task and reviewed the diff.

For hybrid or autonomous agent pull requests, disclose the agent tool and model when known, what the agent changed, what a human verified directly, and any checks not run. Never present automated output reviewed only by its own generator as independently human-verified. The submitting human remains accountable for every changed line in the diff.

## Scope and reviewability

Open a GitHub issue before adding a new harness adapter, changing Plane A schemas (`korsa.yaml`, frontmatter, topic line format), adding MCP tools, or changing Google Drive sync metadata keys (`korsaVault`, `korsaPath`, `korsaSha256`). Keep pull requests focused on one change without unrelated formatting or drive-by rewrites.

Include four items in every pull request description:

1. What changed and why, including official documentation links for any harness limit or protocol behavior.
2. Observable behavior before and after the change.
3. Safety, compatibility, and token or file-size budget effects.
4. Exact verification commands run and their observed results.

Use [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/) subject lines (50 characters or fewer, body wrapped at 72) with no AI co-author trailers.

## Safety and side effects

Contributions must preserve every repository safety boundary:

- Keep runtime dependencies minimal and pure JS (`yaml` and `smol-toml` only); never add native C++ addons or install lifecycle scripts.
- Keep zero-symlink enforcement across Plane A reads, Plane C atomic writes, and Google Drive sync.
- Keep the 19-pattern secret scanner (`src/core/secrets.ts`) active on every Plane A load, memory write, UI save, and cloud upload.
- Keep `readMergeBase` (`src/adapters/shared.ts`) fail-closed whenever merging user-owned configs (`settings.json`, `.claude.json`, `mcp_config.json`, `config.toml`, `.vscode/mcp.json`).
- Keep `korsa ui` bound strictly to `127.0.0.1` with zero-inline CSP (`default-src 'none'; script-src 'self'; style-src 'self'`), `Host`/`Origin`/CSRF checks, serialized mutations, and rollback on invalid saves.
- Never write personal paths, device names, or live credentials into source files, test fixtures, or documentation.

## Compatibility and breaking changes

- Canonical Plane A formats, CLI flags, and MCP tool schemas follow Semantic Versioning 2.0.0.
- Changes to `src/` or released behavior require one user-facing entry under `Unreleased` in [CHANGELOG.md](CHANGELOG.md).
- Breaking changes to `korsa.yaml`, CLI commands, or MCP tools require a GitHub issue, a migration section in [CHANGELOG.md](CHANGELOG.md), and updated steps in [INSTALL.md](INSTALL.md).

## Development setup and verification

Clone the repository with Node.js 20 or newer on `PATH`:

```bash
git clone https://github.com/andrian-syh/korsa.git
cd korsa
npm ci
npm run build
```

Run the full deterministic verification suite before opening a pull request:

```bash
npm run typecheck
npm run build
npm test
npm pack --dry-run --json
```

Inspect `npm pack --dry-run --json` to confirm no `tests/`, `dist-test/`, or local scratch files ship in the npm tarball. Report skipped checks explicitly and never extrapolate unrun commands as passes.

## Documentation and pull request checklist

Keep documentation examples safe to copy with neutral fixtures and verified commands. A pull request is ready for review when:

- Authorship is disclosed accurately and a human reviewed the full diff.
- `npm run typecheck`, `npm run build`, and `npm test` exit `0`.
- `tests/docs-audit.test.ts` reports zero broken links, zero invisible Unicode characters, and zero prose violations.
- User-visible changes appear under `Unreleased` in [CHANGELOG.md](CHANGELOG.md), and affected sections in [README.md](README.md), [INSTALL.md](INSTALL.md), or [SECURITY.md](SECURITY.md) are updated in the same pull request.

# Korsa Engineering Instructions

## Verification commands

Run all three before reporting work done:

```bash
npm run typecheck
npm run build
npm test
```

Every command must exit 0.

## Invariants

- Keep Plane A pure plain text (UTF-8 LF, ASCII kebab-case slugs, zero symlinks) and keep tokens, caches, locks, and conflicts strictly in OS-native Plane B.
- Never write symlinks in source, tests, or generated harness projections.
- Keep compiler outputs, lockfile hashes, and sort order deterministic across Windows, macOS, and Linux (`compareAscii`, LF normalization, no wall-clock timestamps inside hashed files).
- Always load user-owned configs (`settings.json`, `.claude.json`, `mcp_config.json`, `config.toml`, `.vscode/mcp.json`) through `readMergeBase` in `src/adapters/shared.ts` before merging; never overwrite corrupt user configs.
- Run every Plane A load, write, UI save, and Drive upload through `assertNoSecrets` in `src/core/secrets.ts`.
- Keep `korsa ui` bound to `127.0.0.1` with strict zero-inline CSP (`default-src 'none'; script-src 'self'; style-src 'self'`), `Host`/`Origin`/CSRF guards, serialized mutations, and rollback on invalid saves.
- Wrap all memory returned to agents in `spotlightWrap` (`src/core/recall.ts`) so recalled text stays reference data.

## Boundaries

- Always: validate external inputs at module boundaries, add targeted tests in `tests/` for non-trivial logic or bug fixes, and update `CHANGELOG.md` (`Unreleased`) when changing `src/` or CLI behavior.
- Ask first: breaking changes to `korsa.yaml` schema, Plane A directory layout, or MCP tool signatures.
- Never: add native C++ dependencies, commit personal paths or credentials, add AI attribution trailers, or run `git` commands unless explicitly asked.

## Gotchas

- `npm test` runs `node --test` from inside `dist-test` with no shell glob because `cmd.exe` does not expand globs.
- Never add inline `style="..."` or `on*=""` attributes in `src/ui/assets.ts`; strict CSP (`style-src 'self'`) blocks them at runtime.
- `korsa` targets public multi-user distribution: keep tests and fixtures free of personal identifiers and run Drive sync tests against the in-memory fake Drive server in `tests/helpers/fake-drive.ts`.

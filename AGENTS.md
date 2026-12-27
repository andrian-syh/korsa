# korsa engineering instructions

## Verification

Run both before you report work as done. Each must exit 0:

```bash
npm run typecheck
npm test
```

`npm test` builds first and takes a few minutes. While you work, run `npx tsc -p tsconfig.test.json` and then one file in `dist-test`, such as `node --test tests/git-sync.test.js`. Read `docs/architecture.md` to find where code belongs, and `docs/DESIGN.md` before you change the dashboard.

## Terms

- Plane A: the vault, plain text that the user edits.
- Plane B: state of one device, in the operating system's own folders.
- Plane C: the generated files that agents read.

## Invariants

- Keep Plane A plain text (UTF-8, LF, ASCII kebab-case names). Keep tokens, caches, locks, and conflicts in Plane B.
- Never create or follow symbolic links.
- Keep output, hashes, and sort order identical across Windows, macOS, and Linux: `compareAscii`, LF, and no timestamps in generated files.
- Load a user-owned configuration file through `readMergeBase` in `src/adapters/shared.ts` before you merge into it. List each value an adapter adds in `owned`, or later syncs cannot remove it.
- Change vault files for a person only through `changeVaultFiles` or `saveVaultDoc` in `src/core/vault-doc.ts`, which keep the earlier version. Scan every other load, write, and upload with `src/core/secrets.ts`.
- Let an agent change a vault file only after `assertAgentMayChange`, and through `writeVaultFile` or `deleteVaultItem` with the hash it read.
- Read a vault file and write it back inside one `withVaultLock` from `src/core/vault-lock.ts`, without an `await` in between. Other agents write at the same time.
- Let a sync replace or delete a vault file only when it knows the last version both sides had. Without one, merge the file or record a conflict.
- Wrap memory returned to an agent in `spotlightWrap` from `src/core/recall.ts`.
- A guard hook that fails must deny or ask.
- Keep `korsa ui` on `127.0.0.1` with its Content Security Policy, browser key, `Host`, `Origin`, and token checks, queued writes, and rollback of invalid saves.

## Release state

korsa is a release candidate for 1.0.0, published under the npm tag `beta`. Install commands in documents and messages say `@andrian-syh/korsa@beta`. `README.md` lists what is not tested yet; take a row out only after that test ran.

## Boundaries

- Always: validate external input at module boundaries, add a test for each bug fix and each new branch, and add a line to `CHANGELOG.md` under `Unreleased` for a change users can notice, and add that heading when it is missing.
- Ask first: breaking changes to `korsa.yaml`, the vault layout, or an MCP tool.
- Never: add a runtime dependency or an install script, commit personal paths or credentials, add AI attribution, or run a `git` write that was not requested.

## Gotchas

- Check agent behavior against the real CLI. OpenCode ignores `.mjs` files in its plugins folder, Codex runs a tool when a hook answers `ask`, and Codex hooks on Windows never expand `%VAR%`.
- When you test in a separate home folder, also set `APPDATA` and `LOCALAPPDATA` on Windows and the `XDG_*` variables on Linux. Otherwise korsa writes to the real folders.
- A command without `--vault` uses the default vault from `korsa setup`, even when the current folder is a vault. Pass `--vault` in scripts.
- `npm test` starts `node --test` inside `dist-test` without a glob, because `cmd.exe` does not expand one.
- Inline `style` and `on*` attributes in `src/ui/web/` do nothing: the Content Security Policy blocks them.
- A request to `korsa ui` in a test needs a browser key: use `signIn` from `tests/helpers/sign-in.ts`.
- Pass `homeDir` to every operation that keeps history. Without it, a test writes to the real home folder.
- Test Drive sync against `tests/helpers/fake-drive.ts`, never a real account, and Git sync with the devices of `tests/helpers/git-devices.ts`. Keep fixtures free of personal data.

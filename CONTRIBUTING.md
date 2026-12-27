# Contributing to korsa

korsa is a release candidate for 1.0.0, and reports from real use help most right now. Pull requests from people and from coding agents are welcome too.

## Report a problem

Open a [bug report](https://github.com/andrian-syh/korsa/issues/new?template=bug_report.yml). Reports about the untested areas in [Release status](README.md#release-status) are the most useful, also when everything worked. Remove credentials and private memory from what you paste.

Report a vulnerability [privately](SECURITY.md#report-a-vulnerability), never in an issue.

## Before you start

Open an issue first when you want to:

- add an adapter, a plugin, or an MCP tool,
- change `korsa.yaml`, the vault layout, or the export format,
- change the metadata korsa stores in Google Drive or in Git commits.

Everything else can go straight to a pull request. Keep it small enough to review, and leave out unrelated formatting and refactoring.

## Set up

You need Node.js 22 or later and Git 2.38 or later.

```bash
git clone https://github.com/andrian-syh/korsa.git
cd korsa
npm ci
npm test
```

The whole suite takes a few minutes, most of it for the Git tests. After `npm test` has built it once, run one file with:

```bash
npx tsc -p tsconfig.test.json
cd dist-test
node --test tests/git-sync.test.js
```

To try your build on a vault, run `node dist/cli.js ui --vault <dir>`. Use a copy of a vault, not your only one.

[Architecture](docs/architecture.md) shows where each kind of code belongs. Read [Dashboard design](docs/DESIGN.md) before you change `src/ui/web/`.

## Code standards

- Look for an existing helper before you write one. Code that two agents need goes into a shared module.
- Give each agent one adapter in `src/adapters/` and, when it has a plugin, one builder in `src/plugins/`.
- Keep output identical on Windows, macOS, and Linux: LF line endings, `compareAscii` for sorting, and no timestamps in generated files.
- Reproduce a bug in a test before you fix it, and keep the test.
- Check an adapter or plugin change against the real agent CLI in a separate home folder. A test of the file format does not prove that the agent loads the file.

## Safety rules

A change that breaks one of these is not merged:

- Runtime dependencies stay at `yaml` and `smol-toml`. Native addons and install scripts are not accepted.
- korsa never writes or follows a symbolic link.
- Every path that loads, saves, or uploads a vault file runs the secret scanner in `src/core/secrets.ts`.
- A file, hook, or configuration value that korsa did not write is merged around or refused by name. Only `--force` replaces it.
- An agent changes a vault file only after `assertAgentMayChange`, from the version it read.
- A sync never replaces or deletes a file because of a difference it cannot explain. It merges, or it asks as a conflict.
- Code that reads a vault file and writes it back does both inside `withVaultLock` from `src/core/vault-lock.ts`.
- A guard hook that fails must deny or ask. It must not let the tool call through.
- Memory returned to an agent goes through `spotlightWrap` in `src/core/recall.ts`.
- `korsa ui` listens on `127.0.0.1` only and keeps its Content Security Policy, its browser key, its `Host`, `Origin`, and token checks, and the rollback of invalid saves.
- Source files, fixtures, and documents contain no personal paths, device names, or live credentials.

## Open a pull request

Each of these commands must exit `0`:

```bash
npm run typecheck
npm test
npm pack --dry-run --json
```

The `npm pack` list must not contain `src/`, `tests/`, or `dist-test/`. After a change to a document, also run `npx markdownlint-cli2`, which must report no issues.

In the description, cover:

1. What changed and why. Link the official documentation for any claim about an agent's limits or file formats.
2. The behavior before and after.
3. Effects on safety, compatibility, and the size of generated files.
4. The commands you ran and their results, with skipped checks named as skipped.
5. The authorship category below.

Update the document that owns each fact you change: [INSTALL.md](INSTALL.md) for setup, the [reference](docs/reference.md) for commands and settings, [SECURITY.md](SECURITY.md) for data flow. Add a line under `## [Unreleased]` at the top of [CHANGELOG.md](CHANGELOG.md) for each change that users can notice, and add that heading when it is missing.

Write commit subjects as [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/), at most 50 characters, with the body wrapped at 72. Leave out AI co-author trailers; the pull request states authorship instead.

### Authorship

- **Human-authored**: a person wrote the code and prose. Autocomplete, formatting, and small lookups do not change this category.
- **Hybrid**: a person and one or more coding agents both made substantive changes or design decisions.
- **Autonomous agent-authored**: a coding agent wrote the main implementation and tests, and a person specified the task and reviewed the diff.

For the last two, name the agent and model if you know them, and say what the agent changed and what a person checked. A person must review the full diff before you open the pull request, and the person who opens it answers for every line.

## Compatibility

Versions follow Semantic Versioning. Until 1.0.0, a new version can break the vault format, the command-line options, or the MCP tool schemas. Every breaking change needs an issue, a **Breaking** entry with migration steps in [CHANGELOG.md](CHANGELOG.md), and updated steps in [INSTALL.md](INSTALL.md). From 1.0.0 on, the [compatibility contract](docs/reference.md#compatibility) applies and breaking changes need a new major version.

## Release

For maintainers. Release candidates follow the betas and are numbered `1.0.0-rc.1`, `1.0.0-rc.2`, and so on. After `1.0.0-rc.1`, a release candidate holds only fixes and documents, and no new features.

1. Set the version in `package.json`, `package-lock.json`, and `src/core/version.ts`. A test fails when they differ.
2. In [CHANGELOG.md](CHANGELOG.md), replace the `[Unreleased]` heading with the version and the date, and add its link at the end of the file.
3. Let a person or agent that did not write the changes review the diff since the last tag, and review the fixes for its findings too.
4. Commit, push, and wait until CI passes on every system.
5. Tag that commit `v<version>` and push the tag. The [release workflow](.github/workflows/release.yml) runs every check again, publishes to npm, points `beta` and `latest` to the new version, also for a release candidate, and creates the GitHub release from the changelog section.
6. Run `npm dist-tag ls @andrian-syh/korsa` to see that both tags point to the new version.

Never move the tag of a published version. If the workflow stops before npm has the version, fix the cause and run it again. If npm already has it, publish the next version.

npm accepts the workflow through [trusted publishing](https://docs.npmjs.com/trusted-publishers), so no token is stored anywhere. The package settings on npmjs.com name the repository and the file `release.yml`, and allow `npm publish` and `npm dist-tag`. Renaming the file breaks the release until that setting is changed too.

For 1.0.0, remove `@beta` from the install commands in the documents and in `src/`. A version without a hyphen goes to `latest` by itself.

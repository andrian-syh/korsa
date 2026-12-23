# Contributing to korsa

Maintenance status: Maintained.

Contributions from people and coding agents are welcome. Keep each change small enough to review, cover it with tests, and keep existing vaults working.

## Authorship and provenance

State one category in every pull request description:

- **Human-authored**: a person wrote the code and prose. Autocomplete, formatting, and small lookups do not change this category.
- **Hybrid**: a person and one or more coding agents both made substantive changes or design decisions.
- **Autonomous agent-authored**: a coding agent wrote the main implementation and tests, and a person specified the task and reviewed the diff.

For the last two, name the agent and model if you know them, say what the agent changed and what a person checked, and list the checks that did not run. Output reviewed only by the agent that wrote it is not human-verified. The person who opens the pull request answers for every line in it.

## Scope and reviewability

Open an issue before you add an adapter or an MCP tool, change the `korsa.yaml` or vault file formats, or change the metadata korsa stores in Google Drive. Leave unrelated formatting and refactoring out of the pull request.

Describe four things:

1. What changed and why. Link the official documentation for any claim about an agent's limits or file formats.
2. The behavior before and after.
3. Effects on safety, compatibility, and the size of generated files.
4. The commands you ran and their results.

Write commit subjects as [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/), at most 50 characters, with the body wrapped at 72. Leave out AI co-author trailers.

## Safety and side effects

These boundaries hold for every change:

- Runtime dependencies stay at `yaml` and `smol-toml`. Native addons and install scripts are not accepted.
- korsa never writes or follows a symbolic link.
- Every path that loads, saves, or uploads a vault file runs the secret scanner in `src/core/secrets.ts`.
- A file, hook, or configuration value that korsa did not write is merged around or refused by name. It is never overwritten or deleted.
- A guard hook that fails must deny or ask. It must not let the tool call through.
- Memory returned to an agent goes through `spotlightWrap` in `src/core/recall.ts`.
- `korsa ui` listens on `127.0.0.1` only and keeps its Content Security Policy, its browser key, its `Host`, `Origin`, and token checks, and the rollback of invalid saves.
- Source files, fixtures, and documents contain no personal paths, device names, or live credentials.

## Code standards

[Architecture](docs/architecture.md) shows where each kind of code belongs. Before you write a helper, look for an existing one there.

- Give each agent one adapter in `src/adapters/` and one plugin builder in `src/plugins/`. Code that two agents need goes into a shared module.
- Keep output identical on Windows, macOS, and Linux: LF line endings, `compareAscii` for sorting, and no timestamps in generated files.
- Reproduce a bug in a test before you fix it, and keep the test.
- Check an adapter or plugin change against the real agent CLI in a separate home folder. A test of the file format does not prove that the agent loads the file.
- Read [Dashboard design](docs/DESIGN.md) before you change `src/ui/web/`.

## Compatibility and breaking changes

The vault format, the command-line options, and the MCP tool schemas follow Semantic Versioning. A breaking change needs an issue, migration steps in [CHANGELOG.md](CHANGELOG.md), and updated steps in [INSTALL.md](INSTALL.md).

Add a line under `Unreleased` in [CHANGELOG.md](CHANGELOG.md) for each change that users can notice.

## Development setup and verification

```bash
git clone https://github.com/andrian-syh/korsa.git
cd korsa
npm ci
```

Run these before you open a pull request. Each must exit `0`:

```bash
npm run typecheck
npm test
npm pack --dry-run --json
```

`npm test` builds the project first. The `npm pack` list must not contain `src/`, `tests/`, or `dist-test/`. To try the dashboard on a real vault, run `node dist/cli.js ui --vault <dir>`.

## Pull request checklist

- The authorship category is stated, and a person reviewed the full diff.
- The three commands above exit `0`, and skipped checks are listed as skipped.
- [CHANGELOG.md](CHANGELOG.md) describes the change if users can notice it.
- [README.md](README.md), [INSTALL.md](INSTALL.md), [SECURITY.md](SECURITY.md), and `docs/` match the new behavior.

# Vault and export format

How a vault is laid out, what an export holds, and what an import accepts. This describes format 1.

## Vault

[Reference](reference.md#vault-files) lists every path of a vault. These rules hold for all of them:

- Text is UTF-8 with LF line endings.
- Names are ASCII lowercase letters, digits, and single hyphens, up to 64 characters. The name of a file is the name of the rule, agent, or topic in it. A skill takes the name of its folder.
- Settings of a file stand in YAML between two `---` lines at the top.
- `projects/<project>/catalog.yaml` is generated and is never exported or imported.

A fact in a topic is one line:

```text
- [id:a1b2c3][ts:2026-01-31T09:00:00Z][by:cli:laptop][supersedes:d4e5f6] Tokens expire after an hour.
```

The `id` is the start of the SHA-256 hash of the text. `supersedes` names the entries that this one replaces, and is left out when there are none. A line with `retracts` instead takes those entries back: its text is the reason and not a fact, and its `id` is the hash of the named ids and the text. It stays when a topic is compacted, so another device cannot bring the fact back. A line without an `id` is no fact, and `korsa check` warns about it. A log in `recall/` holds one JSON object per line with `id`, `timestamp`, `device`, `harness`, `kind`, `topics`, and `text`.

## Exports

An export holds vault files unchanged, and a manifest:

```json
{
  "format": 1,
  "scope": "memory",
  "project": "demo",
  "files": [{ "path": "projects/demo/topics/auth.md", "sha256": "..." }]
}
```

`scope` is `vault`, `project`, `memory`, or `files`. The same vault always gives the same bytes. Sign-ins, device settings, history, and conflicts live outside the vault, so no export holds them. A file with a known secret stops the export.

| Shape | Layout |
| :--- | :--- |
| Folder | The files at their vault paths, and `korsa-export.json` with the manifest |
| `.zip` | The same as a folder |
| `.json` | `{ "korsaExport": <manifest> }`, where each file also has `text`, or `base64` when it is not text |
| `.md` | A first line `<!-- korsa-export:<token> <manifest> -->`. Each file follows a line `<!-- <token> <path> -->` and ends with one added line break. Text files only |

The token of a Markdown export appears in none of its files, so their content cannot be mistaken for a separator.

## Imports

An import takes files, folders, ZIP files, and exports. korsa first removes a folder that holds everything else, then places each file:

| Source | Becomes |
| :--- | :--- |
| A path inside a vault, such as `shared/rules/style.md` | The same path |
| A folder with `SKILL.md`, or `skills/` of an agent folder such as `.claude` | A skill with all its files |
| `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md` | An `always_on` rule in the current project |
| `.cursor/rules/`, `.claude/rules/`, `.windsurf/rules/`, `.clinerules/`, `.agents/rules/`, `.opencode/rules/`, `.github/instructions/` | Rules with the same file patterns |
| `.claude/agents/`, `.agents/agents/`, `.cursor/agents/`, `.codex/agents/`, `.opencode/agents/`, `.github/agents/` | Custom agents, also from the `.toml` files of Codex |
| Chat or MCP memory `.json` or `.jsonl` (`{ "memories": [...] }`, `memories.json`, `{ "entities": [...] }`) | Topic files in the current project, merged with existing entries |
| A single Markdown file | What its frontmatter says it is, or else a rule that agents read on demand |

Other files are left out and counted, such as the workflows and hooks of Cline, which run only when someone calls them. `README.md`, `CHANGELOG.md`, and similar repository documents are not read as notes, and files that korsa generated are skipped when their `korsa.lock.json` is part of the import.

Each file then gets one result:

| Result | Meaning |
| :--- | :--- |
| Create | The vault does not have it |
| Merge | A topic or a log. Lines of both sides are kept |
| Skip | The vault has the same content, or the file is `korsa.yaml`, `catalog.yaml`, or generated |
| Conflict | The vault has a different file. It stays unless you choose to replace it |
| Reject | An unsafe name, a known secret, a fact whose ID belongs to another fact in the same file, a name that differs only in case, an empty Markdown file, or a file the export lists but does not hold |

All accepted files are written together. When the vault would not compile with them, none is written. A replaced file stays in the history.

`korsa.yaml` is written only where no vault exists yet, so an import never changes the settings or the identity of a vault.

An import holds at most 5,000 files, 8 MB for each file, and 32 MB in total after unpacking. Encrypted ZIP files, ZIP64, and links inside a ZIP are refused.

## Compatibility

korsa reads exports of its own format and earlier ones. It refuses a newer format and asks for an update. The format number changes only when an older korsa could misread an export. Until 1.0.0, a new version can change the layout of the vault itself, and the [changelog](../CHANGELOG.md) then gives the steps.

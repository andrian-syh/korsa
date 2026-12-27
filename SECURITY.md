# Security and privacy

What korsa reads, stores, and sends, how it limits agents, and how to report a vulnerability. This describes the code in the same commit or package, so read the copy that came with your version.

## Supported versions

| Version | Security fixes |
| :--- | :--- |
| The newest `1.0.0` release candidate | Yes |
| Earlier versions | No. Install `@andrian-syh/korsa@beta`. |

No one outside the project has audited korsa. Whether each agent asks before it changes a rule has not been confirmed in live sessions yet; [Release status](README.md#release-status) lists every untested area.

## Report a vulnerability

Do not open a public issue. Use [GitHub private vulnerability reporting](https://github.com/andrian-syh/korsa/security/advisories/new) and include the korsa version or commit, your operating system and Node.js version, and the steps to reproduce the problem.

Targets for private reports:

- Acknowledgment within 3 business days.
- First assessment within 7 days.
- A fix or mitigation for a confirmed critical issue within 30 days, followed by a GitHub security advisory.

korsa is maintained by a small project without paid support. These are targets, not a service agreement.

### In scope

- Reading or writing outside the vault or workspace, including through symbolic links.
- A secret that passes the scanner in a format it claims to cover.
- Leaked Google credentials, or access to Drive files that korsa did not create.
- Requests from another website, device, or user of the same computer that reach `korsa ui`.
- Recalled memory that escapes its reference-data markers.
- A guard hook that lets a blocked write through.

### Out of scope

- Missing features and lint findings without a security effect. Open a regular [issue](https://github.com/andrian-syh/korsa/issues).
- Vulnerabilities in Node.js, Google Drive, or an AI agent.
- Forks and repackaged copies.

## Data-flow summary

korsa has no server, no accounts, and no telemetry. When you move `korsa.yaml` to another sync provider, the earlier one receives that file a last time, even if you turned it off, so that your other devices find the new settings. To prevent this, sign out of Google or remove the Git remote first.

| Surface | Account required | Network calls | Where content goes |
| :--- | :--- | :--- | :--- |
| Vault and compile commands | No | None | Files in the vault and workspace |
| `korsa connect` | No | None | The agent's configuration or plugin folder in your home folder |
| `korsa mcp` and plugin hooks | No | None | The agent that started them, over stdio |
| `korsa ui` | No | `127.0.0.1`, and the sync providers you turned on | Your browser |
| Google Drive sync, opt-in | Google | HTTPS to `accounts.google.com`, `oauth2.googleapis.com`, and `www.googleapis.com` | Your own Google Drive |
| Git sync, opt-in | That of your Git server | The remote of your repository, through your own Git | Your own repository |

An agent sends what it reads, including recalled memory, to its model provider. That provider and Google process data under your agreements with them.

## Local storage and lifecycle

korsa keeps device state outside the vault, so it is never synced. The `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, and `XDG_STATE_HOME` variables override these folders on every system:

| System | Settings, sign-in, and dashboard key | Caches | Conflicts, history, deleted files, and search log |
| :--- | :--- | :--- | :--- |
| Linux | `~/.config/korsa` | `~/.cache/korsa` | `~/.local/state/korsa` |
| macOS | `~/Library/Application Support/korsa` | `~/Library/Caches/korsa` | `~/Library/Logs/korsa` |
| Windows | `%APPDATA%\korsa` | `%LOCALAPPDATA%\korsa\cache` | `%LOCALAPPDATA%\korsa\state` |

- The Google sign-in is stored in `gdrive-auth.json`. On Linux and macOS only your user can read it.
- Earlier versions of vault files, and files you delete with korsa, stay in the `history` folder, at most 20 versions of each. The folder also holds a copy of the text files as you last saw them on the Changes page, and the name of the last writer of each file. Delete that folder to erase all of this. If a file held something private, its earlier versions hold it too.
- Each memory search by an agent or with `korsa recall` adds a line to `recall-<vault>.jsonl` in the `logs` folder, for `korsa budget`: the time, project, agent, up to 80 characters of the query, and the number of hits and tokens. Private blocks and known secrets are replaced first, and the oldest half goes when the file reaches 256 KB. Delete the file to erase it. It never leaves this device.
- Before a sync replaces or removes a local file, its version goes to the same history. A file removed in Google Drive goes to the Drive trash.
- `korsa cloud logout` revokes the token at Google and deletes the file.
- Uninstalling korsa leaves these folders and your vaults in place. `korsa doctor` prints their exact location.

## What an agent can change

| Content | Through korsa |
| :--- | :--- |
| Memory | Added, corrected, and taken back without approval. Earlier entries stay until you compact the topic |
| Rules, skills, agents, and invariants | Changed with `korsa_file_change`, from the version the agent read |
| `korsa.yaml`, hooks, and MCP servers | Refused |

Through the tools, an agent reaches the files of the project it was connected to, those of the projects in `agentProjects`, and the files that all projects share. This prevents mix-ups and is no barrier: an agent that may read files or run commands on your computer can open the vault itself.

`korsa_file_change` is marked as destructive, so that the application of the agent can ask you first. The Claude Code, OpenCode, and Antigravity plugins are set to ask every time. OpenCode with `--auto`, and any application set to approve everything, does not ask.

The plugins also block direct edits of vault files with the edit tools of an agent. They do not see a write through a shell command, and an agent without a plugin has no such guard. A change made through korsa keeps the earlier version in the history; a write around it does not.

The inspector panel in Antigravity has the same rights as `korsa_file_change`, because korsa cannot tell whether a person or the model used it. Antigravity decides whether to ask first.

## Policy gates and least privilege

- **Secret scanner:** 19 patterns cover common API keys, access tokens, private keys, and passwords in URLs. A match stops the load, save, or upload. The scanner recognizes known formats only, so an unusual secret can pass.
- **Private text in memory:** `korsa mem` and the MCP tools replace `<private>...</private>` with `[REDACTED]` before they write. Files you edit yourself are not changed.
- **Google access:** korsa asks for the `drive.file` scope, which covers only files it created, or for `drive.appdata` when `storage.providers.gdrive.space` is `appDataFolder`.
- **Git:** a sync scans the files it commits, every unpublished commit before it pushes, and vault files that arrive. korsa refuses a remote address with a password, never stores Git credentials, and never forces a push. The commits of a sync carry the ID of the vault. It writes no link from a repository.
- **Google client:** the client secret and the tokens stay in `gdrive-auth.json`. The dashboard learns only that they exist.
- **Configuration files:** korsa refuses to merge into a file it cannot parse. The first time `korsa connect` changes a file, it saves your version as `.bak`, and later runs keep that copy.
- **Imports:** an import shows or prints every file it adds, and marks files that let an agent run commands: `hooks` and `mcp` configuration. Agents follow imported rules and skills, so import only from sources you trust. ZIP files are read with limits on count and unpacked size, and paths outside the vault are refused.
- **Exports:** an export holds no sign-in and no device settings, and stops at a known secret. It does hold your memory in plain text.
- **Dashboard access:** a browser needs a link from `korsa ui` that works once, for 10 minutes. It then holds a cookie that scripts cannot read and other websites cannot use. The key behind it is in the `ui-key` file of the settings folder; to sign out every browser, run `korsa ui stop`, delete that file, and start `korsa ui` again. A program that can read the key can make such a link and stop the dashboard. Browsers send a cookie to every port of `127.0.0.1`, so do not open a local server you do not trust in the same browser.
- **Start at login:** off by default. It adds one entry for your own user, without administrator rights: a scheduled task, a launch agent, or a systemd user service. A second `korsa ui` asks the program on the port for proof that it holds the key before it sends anything.
- **Dashboard requests:** `korsa ui` checks the `Host` and `Origin` headers, requires a token for every change, and serves its pages under a Content Security Policy that blocks inline and third-party code.
- **Recalled memory:** each response is wrapped in `<korsa_memory_data trust="historical-data">`, and matching tags in the content are escaped. This lowers the risk of prompt injection and cannot remove it.

By default, `AGENTS.md` omits active working handoffs so they reach agents through MCP and plugin hooks with `<korsa_memory_data>` markers; enabling `agentsMd.includeWorking` includes the summary inside those same markers. A Git server keeps every version it ever received, so a secret that reached it has to be revoked.

## Install and supply-chain verification

- korsa has two runtime dependencies, `yaml` and `smol-toml`, no native addons, and no install scripts.
- Official releases come from [andrian-syh/korsa](https://github.com/andrian-syh/korsa) on GitHub and [@andrian-syh/korsa](https://www.npmjs.com/package/@andrian-syh/korsa) on npm. A package named `korsa` without that scope is not from this project. From `1.0.0-beta.3` on, GitHub Actions publishes each release from its tag, and npm shows the commit it was built from.
- The dashboard loads nothing from other servers. Its font ships in the package with its license, and its icons are part of korsa.

Verify the registry signatures and the origin of installed packages:

```bash
npm audit signatures
```

## Scanner warnings

Security scanners can flag three parts of korsa that work as intended:

- **Local HTTP servers** in `src/ui/server.ts` and `src/sync/gdrive-oauth.ts`. Both listen on `127.0.0.1`, for the dashboard and for the Google sign-in callback.
- **Requests to Google** in `src/sync/`. They happen only for a sign-in to Google and while Google Drive sync is on.
- **Credential patterns** in `src/core/secrets.ts` and `tests/`. They are the scanner's own rules and made-up test values.

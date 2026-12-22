import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMachineConfig } from '../core/config.js';
import { getOptionalGitStatus, installGitHooks, syncOptionalGit, validateCommitMessage } from '../sync/git-layer.js';
import { boolFlag, stringFlag, type ParsedArgs } from './args.js';

export async function cmdGit(args: ParsedArgs): Promise<number> {
  const sub = args.positional[0];
  const asJson = boolFlag(args.flags, 'json');

  if (!sub || sub === 'help') {
    console.log(
      [
        'Usage (optional Git layer):',
        '  korsa git status [--json]',
        '  korsa git install-hooks',
        '  korsa git check-commit <msg-file>',
        '  korsa git sync [--summary "<commit message>"] [--dry-run] [--json]',
      ].join('\n'),
    );
    return 0;
  }

  const homeDir = path.resolve(stringFlag(args.flags, 'home') ?? os.homedir());
  const machine = loadMachineConfig(homeDir);
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? machine.defaultVaultDir ?? process.cwd());

  if (sub === 'status') {
    const status = await getOptionalGitStatus(vaultDir);
    if (asJson) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log(`Git repo present: ${status.hasGitDir ? 'yes' : 'no (optional)'}`);
      console.log(`Sync mode:        ${status.ownership.syncMode} (gitEnabled=${status.ownership.gitEnabled})`);
      console.log(`Git tiers:        ${status.ownership.gitTiers.join(', ') || 'none'}`);
      console.log(`Drive tiers:      ${status.ownership.gdriveTiers.join(', ') || 'none'}`);
      if (status.branch) console.log(`Branch:           ${status.branch} (${status.dirtyFiles?.length ?? 0} changed)`);
    }
    return 0;
  }

  if (sub === 'install-hooks') {
    const installed = installGitHooks(vaultDir);
    if (asJson) console.log(JSON.stringify(installed, null, 2));
    else console.log(`Installed Git hooks: ${installed.preCommit}, ${installed.commitMsg}`);
    return 0;
  }

  if (sub === 'sync') {
    const res = await syncOptionalGit({
      vaultDir,
      message: stringFlag(args.flags, 'summary'),
      dryRun: boolFlag(args.flags, 'dry-run'),
    });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(res.committed ? `Committed [${res.staged.join(', ')}]: ${res.message}` : `No staged changes (${res.staged.join(', ')})`);
    return 0;
  }

  if (sub === 'check-commit') {
    const filePath = args.positional[1];
    if (!filePath) throw new Error('korsa git check-commit requires <msg-file>');
    const raw = fs.readFileSync(path.resolve(filePath), 'utf8');
    const errors = validateCommitMessage(raw);
    if (errors.length > 0) {
      for (const e of errors) console.error(`commit-msg: ${e}`);
      return 1;
    }
    return 0;
  }

  throw new Error(`Unknown git subcommand "${sub}". Expected: status | install-hooks | check-commit | sync`);
}

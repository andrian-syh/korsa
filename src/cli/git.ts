import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMachineConfig } from '../core/config.js';
import { defaultDeviceSlug } from '../core/paths.js';
import { connectGit } from '../sync/git-engine.js';
import { getOptionalGitStatus, installGitHooks, validateCommitMessage } from '../sync/git-layer.js';
import { printRuns } from './cloud.js';
import { syncProviders } from '../sync/provider.js';
import { boolFlag, stringFlag, type ParsedArgs } from './args.js';

export async function cmdGit(args: ParsedArgs): Promise<number> {
  const sub = args.positional[0];
  const asJson = boolFlag(args.flags, 'json');

  if (!sub || sub === 'help') {
    console.log(
      [
        'Usage (optional Git layer):',
        '  korsa git connect <repository-url>',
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
      console.log(`Sync mode:        ${status.plan.mode}`);
      console.log(`Git folders:      ${status.plan.folders.git.join(', ') || 'none'}`);
      console.log(`Drive folders:    ${status.plan.folders.gdrive.join(', ') || 'none'}`);
      if (status.branch) console.log(`Branch:           ${status.branch} (${status.dirtyFiles?.length ?? 0} changed)`);
    }
    return 0;
  }

  if (sub === 'connect') {
    const url = args.positional[1];
    if (!url) throw new Error('korsa git connect requires the address of a repository');
    const res = await connectGit(vaultDir, url);
    console.log(asJson ? JSON.stringify(res, null, 2) : `Remote "${res.remote}" is ${res.url}. Turn sync on with: korsa config set storage.providers.git.enabled true`);
    return 0;
  }

  if (sub === 'install-hooks') {
    const installed = installGitHooks(vaultDir);
    if (asJson) console.log(JSON.stringify(installed, null, 2));
    else console.log(`Installed Git hooks: ${installed.preCommit}, ${installed.commitMsg}`);
    return 0;
  }

  if (sub === 'sync') {
    const dryRun = boolFlag(args.flags, 'dry-run');
    const runs = await syncProviders({
      vaultDir,
      homeDir,
      device: defaultDeviceSlug(stringFlag(args.flags, 'device-id'), machine.deviceId),
      message: stringFlag(args.flags, 'summary'),
      dryRun,
    }, 'git');
    return printRuns(runs, asJson, dryRun);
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

  throw new Error(`Unknown git subcommand "${sub}". Expected: connect | status | install-hooks | check-commit | sync`);
}

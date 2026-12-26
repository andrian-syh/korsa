import os from 'node:os';
import path from 'node:path';
import { listChanges, markSeen, type EntryChange, type VaultChange } from '../core/changes.js';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { boolFlag, stringFlag, type ParsedArgs } from './args.js';

const SIGNS: Record<VaultChange['state'], string> = { added: '+', changed: '~', deleted: '-' };
const WORDS: Record<EntryChange['kind'], string> = { added: 'new', corrected: 'corrected', retracted: 'taken back', removed: 'removed' };

const details = (at: string | null, by: string | null) => [at?.slice(0, 16).replace('T', ' '), by ? `by ${by}` : 'not written through korsa'].filter(Boolean).join(', ');

/** Lists what changed since the last `--seen`, on this device or in the dashboard. */
export function cmdChanges(args: ParsedArgs): number {
  if (args.positional.length > 0) throw new Error('korsa changes takes no arguments. Use --seen to mark everything as seen');
  const homeDir = path.resolve(stringFlag(args.flags, 'home') ?? os.homedir());
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? loadMachineConfig(homeDir).defaultVaultDir ?? process.cwd());
  // Fails outside a vault, before anything is remembered about the folder.
  loadVaultConfig(vaultDir);
  const ctx = { vaultDir, homeDir };
  const { since, changes } = listChanges(ctx);
  // Marks the versions listed here, so that a change made meanwhile stays new.
  if (boolFlag(args.flags, 'seen')) markSeen(ctx, new Map(changes.map((c) => [c.path, c.sha256])));
  if (boolFlag(args.flags, 'json')) {
    console.log(JSON.stringify({ since, changes }, null, 2));
    return 0;
  }
  if (changes.length === 0) {
    console.log(`Nothing changed in the vault since ${since}.`);
    return 0;
  }
  console.log(`${changes.length} ${changes.length === 1 ? 'file' : 'files'} changed since ${since}:`);
  for (const c of changes) {
    console.log(`${SIGNS[c.state]} ${c.path}${c.entries ? '' : `  (${details(c.at, c.by)})`}`);
    if (c.hasMore) console.log('    other lines of this file changed too');
    for (const e of c.entries ?? []) console.log(`    ${WORDS[e.kind]}: ${e.text}  (${details(e.at, e.by)})${e.before.map((text) => `\n      before: ${text}`).join('')}`);
  }
  return 0;
}

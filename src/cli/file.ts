import os from 'node:os';
import path from 'node:path';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { listDeleted, listVersions } from '../core/history.js';
import { createVaultItem, deleteVaultItem, NEW_ITEM_KINDS, renameVaultItem, restoreVaultItem, type NewItemKind } from '../core/vault-files.js';
import { boolFlag, stringFlag, type ParsedArgs } from './args.js';
import { vaultValidator } from './pipeline.js';

const USAGE = [
  'Usage:',
  '  korsa file new <rule|skill|agent> <name> --description "..." [--shared]',
  '  korsa file rename <path> <new-name>',
  '  korsa file delete <path>',
  '  korsa file history [path]            without a path: files deleted on this device',
  '  korsa file restore <path> [version]',
].join('\n');

export async function cmdFile(args: ParsedArgs): Promise<number> {
  const [sub, target, extra] = args.positional;
  if (!sub || sub === 'help') {
    console.log(USAGE);
    return 0;
  }
  const homeDir = path.resolve(stringFlag(args.flags, 'home') ?? os.homedir());
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? loadMachineConfig(homeDir).defaultVaultDir ?? process.cwd());
  const project = stringFlag(args.flags, 'project');
  const print = (result: unknown, text: string) => console.log(boolFlag(args.flags, 'json') ? JSON.stringify(result, null, 2) : text);
  const warnLinks = (links: string[]) => {
    if (links.length > 0) console.warn(`WARN: these files still link to the old name: ${links.join(', ')}`);
  };

  if (sub === 'history' && !target) {
    const deleted = listDeleted({ vaultDir, homeDir });
    print(deleted, deleted.map((d) => `${d.version.replacedAt}  ${d.path}`).join('\n') || 'No deleted files on this device.');
    return 0;
  }
  if (!target) throw new Error(`korsa file ${sub} needs more arguments.\n${USAGE}`);
  const ctx = { vaultDir, homeDir, validate: vaultValidator({ vaultDir, homeDir, project }, target) };

  switch (sub) {
    case 'new': {
      if (!NEW_ITEM_KINDS.includes(target as NewItemKind) || !extra) throw new Error(USAGE);
      const owner = boolFlag(args.flags, 'shared') ? undefined : (project ?? loadVaultConfig(vaultDir).defaultProject);
      const res = await createVaultItem({ ...ctx, validate: vaultValidator({ vaultDir, homeDir, project: owner }, '') }, {
        kind: target as NewItemKind,
        slug: extra,
        description: stringFlag(args.flags, 'description') ?? '',
        project: owner,
      });
      print(res, `created ${res.path}`);
      return 0;
    }
    case 'rename': {
      if (!extra) throw new Error('korsa file rename requires <path> <new-name>');
      const res = await renameVaultItem(ctx, target, extra);
      print(res, `renamed to ${res.path}`);
      warnLinks(res.linkedFrom);
      return 0;
    }
    case 'delete': {
      const res = await deleteVaultItem(ctx, target);
      print(res, `deleted ${res.deleted.join(', ')}. Bring it back with: korsa file restore ${target}`);
      warnLinks(res.linkedFrom);
      return 0;
    }
    case 'history': {
      const versions = listVersions(ctx, target);
      print(versions, versions.map((v) => `${v.id}  replaced ${v.replacedAt}  ${v.bytes} B`).join('\n') || `No earlier versions of ${target} on this device.`);
      return 0;
    }
    case 'restore': {
      const res = await restoreVaultItem(ctx, target, extra);
      print(res, `restored ${res.restored.join(', ')}`);
      return 0;
    }
    default:
      throw new Error(`Unknown file subcommand "${sub}".\n${USAGE}`);
  }
}
